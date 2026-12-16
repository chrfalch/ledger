import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { canonicalJson } from './capture.js';
import { captureV1Inventory, V1_LIVE_ROUTES } from './inventory.js';
import { captureRealMeterReportBaseline } from './meter-report.js';
import { captureV1BaselineReport, formatB1Summary } from './report.js';
import { V1_BASELINE_REVISION, type CapturedWorkflowOutcome } from './types.js';
import { captureLocalWorkflowBaseline } from './workflows.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');

function byScenarioId(scenarios: readonly CapturedWorkflowOutcome[], id: string): CapturedWorkflowOutcome {
  const found = scenarios.find((item) => item.scenarioId === id);
  assert.ok(found !== undefined, `missing workflow scenario ${id}`);
  return found;
}

function stripTiming<T extends { durationMs: number }>(value: T): Omit<T, 'durationMs'> {
  const { durationMs: _durationMs, ...rest } = value;
  return rest;
}

test('captures read-only v1 contract inventory matching repo manifests and serve.ts live routes', () => {
  const inventory = captureV1Inventory();
  assert.equal(inventory.designBaselineRevision, V1_BASELINE_REVISION);
  assert.equal(inventory.externalBinariesProbed, false);
  assert.ok(inventory.runtime.nodeVersion.startsWith('v'));
  assert.ok(inventory.limitations.length >= 4);

  const ledgerPkg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'mods/ledger/.claude-plugin/plugin.json'), 'utf8')) as {
    name: string;
    version: string;
  };
  const ledgerT3Pkg = JSON.parse(
    readFileSync(path.join(REPO_ROOT, 'mods/ledger-t3/.claude-plugin/plugin.json'), 'utf8'),
  ) as { name: string; version: string };

  const ledgerAdapter = inventory.adapters.find((a) => a.name === ledgerPkg.name);
  const ledgerT3Adapter = inventory.adapters.find((a) => a.name === ledgerT3Pkg.name);
  assert.equal(ledgerAdapter?.version, ledgerPkg.version);
  assert.equal(ledgerT3Adapter?.version, ledgerT3Pkg.version);
  assert.ok((ledgerAdapter?.commands?.length ?? 0) > 0);
  assert.deepEqual(ledgerT3Adapter?.dependencies, ['ledger']);

  // Verify every frozen HTTP task-write action in V1_LIVE_ROUTES exists in tools/ledger/serve.ts.
  const serveSource = readFileSync(path.join(REPO_ROOT, 'tools/ledger/serve.ts'), 'utf8');
  const httpRoutes = V1_LIVE_ROUTES.filter((r) => r.surface === 'http-serve');
  assert.ok(httpRoutes.length >= 20);
  for (const route of httpRoutes) {
    if (route.route.startsWith('/tasks/:repo/:slug/')) {
      const action = route.route.slice('/tasks/:repo/:slug/'.length);
      assert.ok(
        serveSource.includes(`'${action}'`),
        `expected tools/ledger/serve.ts to declare route action ${action}`,
      );
    }
  }
  assert.ok(serveSource.includes("route !== 'health'"));
  assert.ok(serveSource.includes("route !== 'events'"));
});

test('captures real v1 routingReport metrics and coverage gaps deterministically on disposable fixtures', () => {
  const first = captureRealMeterReportBaseline();
  const second = captureRealMeterReportBaseline();

  assert.equal(first.baselineRevision, V1_BASELINE_REVISION);
  assert.equal(first.paceIncluded, false);
  assert.equal(first.taskCount, 2);
  assert.equal(first.rejectionSource, 'transcripts');
  assert.deepEqual(first.unpricedModels, ['gpt-6-luna']);
  assert.ok(first.durationMs > 0);
  assert.equal(canonicalJson(stripTiming(first)), canonicalJson(stripTiming(second)));

  const metered = first.tasks.find((task) => task.slug === 'metered-feature');
  assert.ok(metered !== undefined);
  assert.equal(metered.source.sessions, 'meter');
  assert.equal(metered.source.questions, 'meter');
  assert.equal(metered.clearPoints, 1);
  assert.equal(metered.questions, 1);
  assert.equal(metered.unpricedTokens, 0);

  const legacy = first.tasks.find((task) => task.slug === 'legacy-worktree');
  assert.ok(legacy !== undefined);
  assert.equal(legacy.source.sessions, 'transcripts');
  assert.equal(legacy.source.questions, 'transcripts');
  assert.equal(legacy.clearPoints, null);
  assert.equal(legacy.questions, 1);
  assert.equal(legacy.unpricedTokens, 50_000);

  // Unattributed main-checkout session ($2.00) creates visible lane-vs-task attribution gap.
  assert.ok(Math.abs(first.unattributedSpendUsd - 2.0) < 1e-6, `expected $2.00 unattributed, got ${first.unattributedSpendUsd}`);
  assert.deepEqual(
    first.gaps.map((g) => g.code),
    [
      'worktree-fallback-attribution',
      'unknown-clear-points',
      'unpriced-models',
      'unattributed-session-spend',
      'transcript-only-rejections',
      'missing-codex-transcripts',
      'pace-probe-skipped',
    ],
  );
});

test('captures full B1 baseline across real v1 starts, refusals, and interrupted pickups without leaks', () => {
  const tmpBefore = new Set(readdirSync(os.tmpdir()).filter((name) => name.startsWith('ledger-v2-b1-')));

  const report = captureV1BaselineReport();
  const localRepeat = captureLocalWorkflowBaseline();

  // Verify no disposable B1 temp directories were left behind.
  const tmpAfter = readdirSync(os.tmpdir()).filter((name) => name.startsWith('ledger-v2-b1-'));
  const leaked = tmpAfter.filter((name) => !tmpBefore.has(name));
  assert.deepEqual(leaked, [], `leaked disposable temp dirs: ${leaked.join(', ')}`);

  // Pin deterministic B1 contract digest so any drift in real v1 behavior surfaces immediately.
  assert.equal(
    report.contractDigest,
    'dffa7e506b9c9209b3785196f4422a1047e25e0367c37f699daace7645541586',
  );
  assert.equal(report.baselineRevision, V1_BASELINE_REVISION);
  assert.ok(report.timings.totalMs > 0);
  assert.ok(report.timings.workflowsMs > 0);
  assert.ok(report.timings.placementSuiteMs > 0);
  assert.ok(report.timings.realMeterReportMs > 0);

  // Verify local workflow outcomes are reproducible across independent runs.
  assert.equal(
    canonicalJson(report.workflows.scenarios.slice(0, localRepeat.scenarioCount).map(stripTiming)),
    canonicalJson(localRepeat.scenarios.map(stripTiming)),
  );

  // Verify aggregate workflow counts.
  assert.deepEqual(report.workflows.counts, {
    successfulStarts: 3,
    refusedStarts: 6,
    interruptedPickups: 3,
    duplicateThreads: 0,
    strandedOutcomes: 2,
    manualRepairCases: 2,
  });

  // 1. Successful local start + arrival in worktree.
  const localOk = byScenarioId(report.workflows.scenarios, 'local-new-task-start-and-arrive');
  assert.equal(localOk.outcomeStatus, 'started->arrived');
  assert.equal(localOk.externalCalls.addProject, 1);
  assert.equal(localOk.externalCalls.startThread, 1);
  assert.equal(localOk.store.worktreeCreated, true);
  assert.equal(localOk.store.startState, 'arrived');
  assert.equal(localOk.store.claimSession, 'session-worker');
  assert.deepEqual(localOk.store.activeSlugs, ['b1-local-ok']);
  assert.deepEqual(localOk.store.backlogSlugs, []);

  // 2. Successful local in-place start (zero extra T3 threads).
  const inPlace = byScenarioId(report.workflows.scenarios, 'local-in-place-start');
  assert.equal(inPlace.outcomeStatus, 'in-place');
  assert.equal(inPlace.externalCalls.startThread, 0);
  assert.equal(inPlace.store.worktreeCreated, true);
  assert.equal(inPlace.store.claimSession, 'session-inplace');

  // 3. Refused start when already claimed.
  const alreadyClaimed = byScenarioId(report.workflows.scenarios, 'refused-start-already-claimed');
  assert.equal(alreadyClaimed.outcomeStatus, 'refused');
  assert.equal(alreadyClaimed.externalCalls.startThread, 0);
  assert.equal(alreadyClaimed.store.claimSession, 'session-owner');

  // 4. Refused local runtimeMode start.
  const localMode = byScenarioId(report.workflows.scenarios, 'refused-start-local-runtime-mode');
  assert.equal(localMode.outcomeStatus, 'refused');
  assert.deepEqual(localMode.store.backlogSlugs, []);
  assert.deepEqual(localMode.metrics.observedGaps, ['local-runtime-mode-unsupported-by-cli-start']);

  // 5. Invalid account pool throws AFTER createBacklogTask persisted the backlog task (known v1 gap).
  const badPool = byScenarioId(report.workflows.scenarios, 'refused-start-invalid-account-pool-backlog-gap');
  assert.equal(badPool.outcomeStatus, 'thrown');
  assert.equal(badPool.externalCalls.startThread, 0);
  assert.deepEqual(badPool.store.backlogSlugs, ['b1-bad-pool']);
  assert.equal(badPool.metrics.strandedState, true);
  assert.equal(badPool.metrics.manualRepairRequired, true);
  assert.deepEqual(badPool.metrics.observedGaps, ['new-task-persisted-before-account-settings-validation']);

  // 6. Refused start with no T3 outside checkout.
  const noT3 = byScenarioId(report.workflows.scenarios, 'refused-start-no-t3-outside-checkout');
  assert.equal(noT3.outcomeStatus, 'refused');
  assert.deepEqual(noT3.store.backlogSlugs, []);

  // 7. End-to-end two-host remote mailbox start -> pickup -> report -> arrive.
  const remoteOk = byScenarioId(report.workflows.scenarios, 'remote-mailbox-start-pickup-report-arrive');
  assert.equal(remoteOk.outcomeStatus, 'requested->launched->arrived');
  assert.equal(remoteOk.externalCalls.startThread, 1);
  assert.equal(remoteOk.externalCalls.findStartThread, 0);
  // Real v1 trust rule: requester thread-a is not recorded on any task ledger, so deliverSend refuses T3 delivery
  // and reportRequests falls back to a mailbox message instead of delivering directly to thread-a.
  assert.equal(remoteOk.externalCalls.deliverMessage, 0);
  assert.deepEqual(remoteOk.metrics.observedGaps, [
    'unrecorded-requester-thread-report-falls-back-from-t3-delivery',
  ]);
  assert.equal(remoteOk.store.mailboxResultState, 'launched');
  assert.equal(remoteOk.store.mailboxResultThread, 'thread-1');
  assert.equal(remoteOk.store.startState, 'arrived');
  assert.equal(remoteOk.store.worktreeCreated, true);
  assert.equal(remoteOk.store.claimSession, 'session-b');

  // 8. Remote mailbox pickup denies mismatched checkout root.
  const deniedRoot = byScenarioId(report.workflows.scenarios, 'remote-mailbox-refused-denied-root');
  assert.equal(deniedRoot.outcomeStatus, 'denied');
  assert.equal(deniedRoot.store.mailboxResultCheck, 'root');
  assert.equal(deniedRoot.externalCalls.startThread, 0);
  assert.equal(deniedRoot.store.launchLogAttempts, 0);

  // 9. Remote mailbox pickup expires late request and releases reservation immediately.
  const expired = byScenarioId(report.workflows.scenarios, 'remote-mailbox-refused-expired-releases');
  assert.equal(expired.outcomeStatus, 'expired->released');
  assert.equal(expired.externalCalls.startThread, 0);
  assert.equal(expired.externalCalls.addProject, 0);
  assert.equal(expired.metrics.strandedState, false);

  // 10. Interrupted pickup: crash after startThread recovers thread-1 via lookup with 0 duplicates.
  const crashAfter = byScenarioId(report.workflows.scenarios, 'remote-mailbox-interrupted-crash-after-launch');
  assert.equal(crashAfter.outcomeStatus, 'launching->launched');
  assert.equal(crashAfter.externalCalls.startThread, 1);
  assert.equal(crashAfter.externalCalls.findStartThread, 1);
  assert.equal(crashAfter.store.mailboxResultThread, 'thread-1');
  assert.equal(crashAfter.metrics.duplicateThread, false);
  assert.equal(crashAfter.metrics.strandedState, false);

  // 11. Interrupted pickup: crash after claim before startThread holds back 2m then relaunches once.
  const crashBefore = byScenarioId(report.workflows.scenarios, 'remote-mailbox-interrupted-crash-before-launch-relaunch');
  assert.equal(crashBefore.outcomeStatus, 'held-2m->launched');
  assert.equal(crashBefore.externalCalls.startThread, 1);
  assert.equal(crashBefore.store.mailboxResultState, 'launched');
  assert.equal(crashBefore.store.launchLogAttempts, 2);
  assert.equal(crashBefore.metrics.duplicateThread, false);

  // 12. Interrupted pickup: deadline reached with no thread found -> terminal unknown holding reservation past expiry.
  const deadlineUnknown = byScenarioId(report.workflows.scenarios, 'remote-mailbox-interrupted-deadline-unknown');
  assert.equal(deadlineUnknown.outcomeStatus, 'unknown');
  assert.equal(deadlineUnknown.externalCalls.startThread, 0);
  assert.equal(deadlineUnknown.metrics.strandedState, true);
  assert.equal(deadlineUnknown.metrics.manualRepairRequired, true);
  assert.deepEqual(deadlineUnknown.metrics.observedGaps, [
    'unknown-pickup-holds-reservation-past-expiry-requiring-manual-check',
  ]);

  const summary = formatB1Summary(report);
  assert.match(summary, /Ledger v1 Baseline \(B1\)/);
  assert.match(summary, /Real v1 workflows: 12/);
  assert.match(summary, /Real v1 meter report: 2 tasks/);
});
