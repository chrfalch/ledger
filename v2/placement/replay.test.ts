import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import test from 'node:test';
import { fakeT3, inside, recordCheckout, SESSION, world } from '../../tests/ledger-task-start-shared.js';
import { settingsFile } from '../../tools/ledger/settings.js';
import { registry } from '../../tools/models.js';
import { captureMeterCoverage, capturePlacementSuite } from '../baseline/capture.js';
import { V1_METER_COVERAGE_FIXTURES, V1_PLACEMENT_FIXTURES } from '../baseline/fixtures.js';
import { captureV1Inventory } from '../baseline/inventory.js';
import { captureRealMeterReportBaseline } from '../baseline/meter-report.js';
import { computeB1ContractDigest } from '../baseline/report.js';
import {
  V1_BASELINE_REVISION,
  type B1BaselineReport,
  type CapturedWorkflowOutcome,
  type WorkflowBaselineReport,
} from '../baseline/types.js';
import {
  formatR1ReplaySummary,
  replayB1Baseline,
  runNarrowerV1LocalTrials,
  startTaskWithEarlyLocalSettingsCheck,
  type NarrowerV1WorkflowTrial,
} from './replay.js';
import { resolvePlacement } from './resolve.js';

const PINNED_B1_CONTRACT_DIGEST = 'dffa7e506b9c9209b3785196f4422a1047e25e0367c37f699daace7645541586';

const ZERO_CALLS = { addProject: 0, startThread: 0, findStartThread: 0, sendMessage: 0, deliverMessage: 0 } as const;

/** Frozen deterministic workflow outcomes from the B1 baseline (avoids rerunning the ~14s remote git suite in fast tests). */
function frozenB1Workflows(): WorkflowBaselineReport {
  const scenarios: CapturedWorkflowOutcome[] = [
    {
      scenarioId: 'local-new-task-start-and-arrive',
      category: 'successful-start',
      description: 'Creates a new backlog task, reserves and launches a local thread, and arrives in a real git worktree.',
      v1Modules: ['tools/ledger/start-task.ts', 'tools/ledger/start-reservation.ts', 'tools/ledger/file-store.ts'],
      outcomeStatus: 'started->arrived',
      detail: 'thread thread-1 arrived in worktree',
      externalCalls: { ...ZERO_CALLS, addProject: 1, startThread: 1 },
      store: {
        backlogSlugs: [],
        activeSlugs: ['b1-local-ok'],
        startState: 'arrived',
        startThread: 'thread-1',
        claimSession: 'session-worker',
        worktreeCreated: true,
      },
      metrics: { arrivals: 1, threadsLaunched: 1, duplicateThread: false, strandedState: false, manualRepairRequired: false, observedGaps: [] },
      durationMs: 1,
    },
    {
      scenarioId: 'local-in-place-start',
      category: 'successful-start',
      description: 'Starts a new task in-place from inside its checkout without launching an extra T3 thread.',
      v1Modules: ['tools/ledger/start-task.ts', 'tools/ledger/start-reservation.ts', 'tools/ledger/file-store.ts'],
      outcomeStatus: 'in-place',
      externalCalls: { ...ZERO_CALLS },
      store: {
        backlogSlugs: [],
        activeSlugs: ['b1-local-inplace'],
        startState: 'arrived',
        claimSession: 'session-inplace',
        worktreeCreated: true,
      },
      metrics: { arrivals: 1, threadsLaunched: 0, duplicateThread: false, strandedState: false, manualRepairRequired: false, observedGaps: [] },
      durationMs: 1,
    },
    {
      scenarioId: 'refused-start-already-claimed',
      category: 'refused-start',
      description: 'Refuses starting a task held by another live session without opening a thread or overwriting the claim.',
      v1Modules: ['tools/ledger/start-task.ts', 'tools/ledger/claims.ts'],
      outcomeStatus: 'refused',
      detail:
        'b1-claimed is held by session session-owner, active 2026-12-16T10:00:00Z. Only the operator takes it over: ledger task claim b1-claimed --take-over --session <their session>, in <tmp>/home/repos/app, then go b1-claimed@github.com/example/b1-app resumes it there.',
      externalCalls: { ...ZERO_CALLS },
      store: {
        backlogSlugs: [],
        activeSlugs: ['b1-claimed'],
        startState: 'arrived',
        claimSession: 'session-owner',
        worktreeCreated: true,
      },
      metrics: { arrivals: 0, threadsLaunched: 0, duplicateThread: false, strandedState: false, manualRepairRequired: false, observedGaps: [] },
      durationMs: 1,
    },
    {
      scenarioId: 'refused-start-local-runtime-mode',
      category: 'refused-start',
      description: 'Refuses local start with runtimeMode because v1 CLI t3 thread start cannot enforce runtimeMode.',
      v1Modules: ['tools/ledger/start-task.ts'],
      outcomeStatus: 'refused',
      detail:
        'A start of b1-local-mode on this machine with a runtime mode launches through T3\'s tool, not ledger task start. Name another machine with --on, or start it with no runtime mode.',
      externalCalls: { ...ZERO_CALLS },
      store: { backlogSlugs: [], activeSlugs: [], worktreeCreated: false },
      metrics: {
        arrivals: 0,
        threadsLaunched: 0,
        duplicateThread: false,
        strandedState: false,
        manualRepairRequired: false,
        observedGaps: ['local-runtime-mode-unsupported-by-cli-start'],
      },
      durationMs: 1,
    },
    {
      scenarioId: 'refused-start-invalid-account-pool-backlog-gap',
      category: 'refused-start',
      description: 'Invalid dispatch.accounts.pool throws during startTask after createBacklogTask already persisted the backlog task (known LLP 0009 v1 gap).',
      v1Modules: ['tools/ledger/start-task.ts', 'tools/ledger/accounts.ts', 'tools/ledger/settings.ts'],
      outcomeStatus: 'thrown',
      detail: '"dispatch.accounts.pool[1]" in ~/.claude/ledger-settings.json must be an instance id the pool names once, not "dup-acct" again.',
      externalCalls: { ...ZERO_CALLS },
      store: { backlogSlugs: ['b1-bad-pool'], activeSlugs: [], worktreeCreated: false },
      metrics: {
        arrivals: 0,
        threadsLaunched: 0,
        duplicateThread: false,
        strandedState: true,
        manualRepairRequired: true,
        observedGaps: ['new-task-persisted-before-account-settings-validation'],
      },
      durationMs: 1,
    },
    {
      scenarioId: 'refused-start-no-t3-outside-checkout',
      category: 'refused-start',
      description: 'Refuses starting outside checkout when no T3 environment is present, writing no backlog task or reservation.',
      v1Modules: ['tools/ledger/start-task.ts', 'tools/ledger/claims.ts'],
      outcomeStatus: 'refused',
      detail: 'No T3 runs on this machine to open a thread for b1-no-t3. Open a session in <tmp>/home/repos/app and run go b1-no-t3@github.com/example/b1-app there.',
      externalCalls: { ...ZERO_CALLS },
      store: { backlogSlugs: [], activeSlugs: [], worktreeCreated: false },
      metrics: { arrivals: 0, threadsLaunched: 0, duplicateThread: false, strandedState: false, manualRepairRequired: false, observedGaps: [] },
      durationMs: 1,
    },
    {
      scenarioId: 'remote-mailbox-start-pickup-report-arrive',
      category: 'successful-start',
      description: 'End-to-end two-host v1 mailbox start: startTask(--on), pickUpStarts, idempotent repeat pickup, reportRequests, and arriveTask.',
      v1Modules: [
        'tools/ledger/start-task.ts',
        'tools/ledger/start-request.ts',
        'tools/ledger/mailbox-pickup.ts',
        'tools/ledger/mailbox-report.ts',
        'tools/ledger/git-store.ts',
      ],
      outcomeStatus: 'requested->launched->arrived',
      detail: 'report lines: 1',
      externalCalls: { ...ZERO_CALLS, addProject: 1, startThread: 1 },
      store: {
        backlogSlugs: [],
        activeSlugs: ['remote-fix'],
        startState: 'arrived',
        startThread: 'thread-1',
        claimSession: 'session-b',
        worktreeCreated: true,
        mailboxResultState: 'launched',
        mailboxResultThread: 'thread-1',
        launchLogAttempts: 1,
      },
      metrics: {
        arrivals: 1,
        threadsLaunched: 1,
        duplicateThread: false,
        strandedState: false,
        manualRepairRequired: false,
        observedGaps: ['unrecorded-requester-thread-report-falls-back-from-t3-delivery'],
      },
      durationMs: 1,
    },
    {
      scenarioId: 'remote-mailbox-refused-denied-root',
      category: 'refused-start',
      description: 'Target mailbox pickup denies a start request whose checkout root does not match the target host record (check=root) with zero T3 calls.',
      v1Modules: ['tools/ledger/mailbox-pickup.ts', 'tools/ledger/mailbox-store.ts', 'tools/ledger/start-reservation.ts'],
      outcomeStatus: 'denied',
      detail: '<tmp>/host-a/repos/app is not the checkout of github.com/example/b1-app on host-b, <tmp>/host-b/repos/app',
      externalCalls: { ...ZERO_CALLS },
      store: {
        backlogSlugs: ['remote-fix'],
        activeSlugs: [],
        startState: 'reserved',
        worktreeCreated: false,
        mailboxResultState: 'denied',
        mailboxResultCheck: 'root',
        launchLogAttempts: 0,
      },
      metrics: { arrivals: 0, threadsLaunched: 0, duplicateThread: false, strandedState: false, manualRepairRequired: false, observedGaps: [] },
      durationMs: 1,
    },
    {
      scenarioId: 'remote-mailbox-refused-expired-releases',
      category: 'refused-start',
      description: 'Late mailbox pickup inside the 2-minute claim margin writes expired with zero launches and immediately releases the reservation for a new caller.',
      v1Modules: ['tools/ledger/mailbox-pickup.ts', 'tools/ledger/start-reservation.ts', 'tools/ledger/start-request.ts'],
      outcomeStatus: 'expired->released',
      detail: 'less than 2 minutes were left before its deadline, 2026-12-16T10:10:00.000Z',
      externalCalls: { ...ZERO_CALLS },
      store: {
        backlogSlugs: ['remote-fix'],
        activeSlugs: [],
        startState: 'reserved',
        worktreeCreated: false,
        mailboxResultState: 'expired',
        launchLogAttempts: 0,
      },
      metrics: { arrivals: 0, threadsLaunched: 0, duplicateThread: false, strandedState: false, manualRepairRequired: false, observedGaps: [] },
      durationMs: 1,
    },
    {
      scenarioId: 'remote-mailbox-interrupted-crash-after-launch',
      category: 'interrupted-pickup',
      description: 'Crash after startThread leaves launching claim; subsequent pickup recovers thread-1 via findStartThread without launching a duplicate thread.',
      v1Modules: ['tools/ledger/mailbox-pickup.ts', 'tools/ledger/mailbox-local.ts', 'tools/ledger/mailbox-store.ts'],
      outcomeStatus: 'launching->launched',
      detail: 'recovered thread-1 after crash',
      externalCalls: { ...ZERO_CALLS, addProject: 1, startThread: 1, findStartThread: 1 },
      store: {
        backlogSlugs: ['remote-fix'],
        activeSlugs: [],
        startState: 'reserved',
        worktreeCreated: false,
        mailboxResultState: 'launched',
        mailboxResultThread: 'thread-1',
        launchLogAttempts: 1,
      },
      metrics: {
        arrivals: 0,
        threadsLaunched: 1,
        duplicateThread: false,
        strandedState: false,
        manualRepairRequired: false,
        observedGaps: ['recovery-relies-on-marker-search-rather-than-adapter-correlation-id'],
      },
      durationMs: 1,
    },
    {
      scenarioId: 'remote-mailbox-interrupted-crash-before-launch-relaunch',
      category: 'interrupted-pickup',
      description: 'Crash after claim before startThread holds back relaunch for 2 minutes (RELAUNCH_MS), then relaunches once on the existing claim.',
      v1Modules: ['tools/ledger/mailbox-pickup.ts', 'tools/ledger/mailbox-local.ts', 'tools/ledger/mailbox-store.ts'],
      outcomeStatus: 'held-2m->launched',
      detail: 'heldBackThreads=0, attempts=2',
      externalCalls: { ...ZERO_CALLS, addProject: 1, startThread: 1, findStartThread: 2 },
      store: {
        backlogSlugs: ['remote-fix'],
        activeSlugs: [],
        startState: 'reserved',
        worktreeCreated: false,
        mailboxResultState: 'launched',
        mailboxResultThread: 'thread-1',
        launchLogAttempts: 2,
      },
      metrics: {
        arrivals: 0,
        threadsLaunched: 1,
        duplicateThread: false,
        strandedState: false,
        manualRepairRequired: false,
        observedGaps: ['2-minute-relaunch-holdback-on-unlogged-claim'],
      },
      durationMs: 1,
    },
    {
      scenarioId: 'remote-mailbox-interrupted-deadline-unknown',
      category: 'interrupted-pickup',
      description: 'Interrupted pickup that reaches the claim margin with no thread found writes terminal unknown and holds the reservation past expiry until manual check.',
      v1Modules: ['tools/ledger/mailbox-pickup.ts', 'tools/ledger/start-reservation.ts', 'tools/ledger/mailbox-store.ts'],
      outcomeStatus: 'unknown',
      detail: 'no thread of it was found, and less than 2 minutes were left before its deadline, 2026-12-16T10:10:00.000Z to launch it again',
      externalCalls: { ...ZERO_CALLS, findStartThread: 1 },
      store: {
        backlogSlugs: ['remote-fix'],
        activeSlugs: [],
        startState: 'reserved',
        worktreeCreated: false,
        mailboxResultState: 'unknown',
        launchLogAttempts: 1,
      },
      metrics: {
        arrivals: 0,
        threadsLaunched: 0,
        duplicateThread: false,
        strandedState: true,
        manualRepairRequired: true,
        observedGaps: ['unknown-pickup-holds-reservation-past-expiry-requiring-manual-check'],
      },
      durationMs: 1,
    },
  ];
  return {
    baselineRevision: V1_BASELINE_REVISION,
    scenarioCount: scenarios.length,
    durationMs: 12,
    counts: {
      successfulStarts: 3,
      refusedStarts: 6,
      interruptedPickups: 3,
      duplicateThreads: 0,
      strandedOutcomes: 2,
      manualRepairCases: 2,
    },
    scenarios,
  };
}

function buildFastB1Report(): B1BaselineReport {
  const inventory = captureV1Inventory();
  const placement = capturePlacementSuite(V1_PLACEMENT_FIXTURES);
  const syntheticMeter = V1_METER_COVERAGE_FIXTURES.map((scenario) => captureMeterCoverage(scenario));
  const realMeterReport = captureRealMeterReportBaseline();
  const workflows = frozenB1Workflows();
  const body: Omit<B1BaselineReport, 'contractDigest'> = {
    baselineRevision: V1_BASELINE_REVISION,
    timings: {
      totalMs: placement.durationMs + realMeterReport.durationMs,
      placementSuiteMs: placement.durationMs,
      syntheticMeterMs: 1,
      workflowsMs: workflows.durationMs,
      realMeterReportMs: realMeterReport.durationMs,
      inventoryMs: 1,
    },
    inventory,
    placement,
    syntheticMeter,
    realMeterReport,
    workflows,
  };
  return { ...body, contractDigest: computeB1ContractDigest(body) };
}

function withRecomputedDigest(report: B1BaselineReport): B1BaselineReport {
  const { contractDigest: _old, ...body } = report;
  return { ...body, contractDigest: computeB1ContractDigest(body) };
}

const fastReport = buildFastB1Report();
let cachedLocalTrials: Record<string, NarrowerV1WorkflowTrial> | undefined;
const getLocalTrials = (): Record<string, NarrowerV1WorkflowTrial> =>
  (cachedLocalTrials ??= runNarrowerV1LocalTrials());

test('fast B1 report fixture matches the pinned full B1 contract digest without running remote git suites', () => {
  assert.equal(fastReport.contractDigest, PINNED_B1_CONTRACT_DIGEST);
});

test('replays full B1 output against actual shadow placement and narrower v1 fix without temp leaks', t => {
  // Concurrent baseline captures can own other directories in the system temp root.
  const root = mkdtempSync(os.tmpdir() + '/ledger-test-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  t.mock.method(os, 'tmpdir', () => root);
  const replay = replayB1Baseline(fastReport);
  assert.deepEqual(readdirSync(root), []);

  // Reuse the measured local trials in subsequent drift tests so fast tests run local git setup once.
  cachedLocalTrials = Object.fromEntries(
    replay.workflows.rows.flatMap((row) =>
      row.narrowerV1.status === 'not-applicable' ? [] : [[row.scenarioId, row.narrowerV1.trial]],
    ),
  );

  assert.equal(replay.ok, true, replay.unexplainedDrift.join('\n'));
  assert.equal(replay.digestVerified, true);
  assert.deepEqual(replay.unexplainedDrift, []);
  assert.equal(replay.placement.v2Shadow.exactMatches, V1_PLACEMENT_FIXTURES.length);
  assert.equal(replay.placement.narrowerV1.exactMatches, V1_PLACEMENT_FIXTURES.length);
  assert.equal(replay.placement.shadowInvalidPoolPreflight.status, 'rejected-before-placement');

  assert.equal(replay.workflows.total, 12);
  assert.equal(replay.workflows.narrowerV1Measured, 6);
  assert.equal(replay.workflows.narrowerV1Exact, 5);
  assert.equal(replay.workflows.narrowerV1ExpectedDifferences, 1);
  assert.equal(replay.workflows.narrowerV1NotApplicable, 6);
  assert.equal(replay.workflows.v2ExecutionUnavailable, 12);

  // Every workflow explicitly marks v2 execution unavailable with no invented v2 outcomes.
  for (const row of replay.workflows.rows) {
    assert.deepEqual(Object.keys(row.v2Execution).sort(), ['reason', 'status', 'trackedBy']);
    assert.equal(row.v2Execution.status, 'unavailable');
  }

  // The invalid-account-pool workflow shows both the measured narrower-v1 fix and shadow preflight rejection.
  const badPool = replay.workflows.rows.find((r) => r.scenarioId === 'refused-start-invalid-account-pool-backlog-gap');
  assert.ok(badPool !== undefined);
  assert.equal(badPool.narrowerV1.status, 'expected-difference');
  assert.equal(badPool.narrowerV1.trial.outcomeStatus, 'thrown');
  assert.deepEqual(badPool.narrowerV1.trial.store.backlogSlugs, []);
  assert.equal(badPool.narrowerV1.trial.metrics.strandedState, false);
  assert.equal(badPool.narrowerV1.trial.metrics.manualRepairRequired, false);
  assert.deepEqual(badPool.narrowerV1.trial.metrics.observedGaps, []);
  assert.equal(badPool.v2ShadowPreflight?.status, 'rejected-before-placement');
  assert.equal(badPool.v2Execution.status, 'unavailable');

  // Meter sections explicitly mark v2 comparisons unavailable and narrower-v1 not-applicable.
  assert.equal(replay.meter.synthetic.scenarioCount, 3);
  assert.equal(replay.meter.synthetic.v2Comparison.status, 'unavailable');
  assert.equal(replay.meter.synthetic.narrowerV1Comparison.status, 'not-applicable');
  assert.equal(replay.meter.realReport.taskCount, 2);
  assert.equal(replay.meter.realReport.gapCodes.length, 7);
  assert.equal(replay.meter.realReport.v2Comparison.status, 'unavailable');
  assert.equal(replay.meter.realReport.narrowerV1Comparison.status, 'not-applicable');

  const summary = formatR1ReplaySummary(replay);
  assert.match(summary, /LLP 0011 R1 Replay — PASS/);
  assert.match(summary, /14\/14 exact/);
  assert.match(summary, /v2 execution: 12\/12 unavailable/);
  assert.match(summary, /v2=unavailable \(LLP 0011 R2 \/ O1\)/);
  assert.match(summary, /Unexplained drift \(0\):/);
});

test('narrower v1 fix only validates early on implicit-provider local new-thread starts', (t) => {
  const [local] = V1_PLACEMENT_FIXTURES;
  const badSettings = { ...local.settings, accounts: { pool: ['duplicate', 'duplicate'] } };
  const invalidPool = /dispatch\.accounts\.pool\[1\].*names once/;

  const w = world(t);
  recordCheckout(w, w.key, w.app);
  writeFileSync(settingsFile(w.h), JSON.stringify({ dispatch: badSettings }));
  const t3 = fakeT3();
  const options = { session: SESSION };

  inside(w, {}, (context) => {
    // Implicit-provider local new-thread start fails before persisting backlog task.
    assert.throws(
      () =>
        startTaskWithEarlyLocalSettingsCheck(
          context,
          { new: { slug: 'early-reject', repo: 'app', goal: 'Should fail before create' } },
          options,
          t3,
        ),
      invalidPool,
    );
    assert.equal(context.store.backlog.has(w.key, 'early-reject'), false);

    // Local runtimeMode refusal is preserved before settings validation.
    const modeRefused = startTaskWithEarlyLocalSettingsCheck(
      context,
      { new: { slug: 'mode-refused', repo: 'app', goal: 'Mode refusal' } },
      { ...options, runtimeMode: 'auto-accept-edits' },
      t3,
    );
    assert.equal(modeRefused.status, 'refused');
    assert.equal(context.store.backlog.has(w.key, 'mode-refused'), false);

    // Explicit provider/model bypasses the account pool validation, matching v1.
    const explicit = startTaskWithEarlyLocalSettingsCheck(
      context,
      { new: { slug: 'explicit-model', repo: 'app', goal: 'Explicit model start' } },
      { ...options, model: { provider: 'codex', model: 'gpt-6-luna' } },
      t3,
    );
    assert.equal(explicit.status, 'started');
  });

  // In-place start inside the checkout bypasses account pool validation, matching v1.
  inside(w, { cwd: w.app }, (context) => {
    const inPlace = startTaskWithEarlyLocalSettingsCheck(
      context,
      { new: { slug: 'inplace-ok', repo: 'app', goal: 'In-place start' } },
      options,
      t3,
    );
    assert.equal(inPlace.status, 'in-place');
  });
});

test('accepts explicitly ruled placement differences and fails unexplained placement or preflight drift', () => {
  const models = registry();

  // 1. Intentional divergence matched by an explicit expected rule passes and is documented.
  const explained = replayB1Baseline(fastReport, {
    narrowerV1Trials: getLocalTrials(),
    evaluateShadow: (scenario) => {
      const decision = resolvePlacement(scenario, models);
      if (scenario.id === 'local-account-pool-unused' && decision.status === 'picked') {
        return { ...decision, account: { kind: 'none' } };
      }
      return decision;
    },
    expectedShadowRules: {
      'local-account-pool-unused': [
        {
          field: 'account',
          explanation: 'Documented intentional difference for unused local pool.',
          matches: (left, right) =>
            (left as { kind?: string }).kind === 'unused' && (right as { kind?: string }).kind === 'none',
        },
      ],
    },
  });
  assert.equal(explained.ok, true);
  assert.equal(explained.placement.v2Shadow.withExpectedDivergences, 1);
  assert.ok(explained.expectedDifferences.some((line) => line.includes('local-account-pool-unused.account')));

  // 2. Same divergence without an expected rule fails with unexplained drift.
  const unexplained = replayB1Baseline(fastReport, {
    narrowerV1Trials: getLocalTrials(),
    evaluateShadow: (scenario) => {
      const decision = resolvePlacement(scenario, models);
      if (scenario.id === 'local-account-pool-unused' && decision.status === 'picked') {
        return { ...decision, account: { kind: 'none' } };
      }
      return decision;
    },
  });
  assert.equal(unexplained.ok, false);
  assert.equal(unexplained.placement.v2Shadow.withUnexplainedDivergences, 1);
  assert.ok(unexplained.unexplainedDrift.some((line) => line.includes('placement.v2Shadow.local-account-pool-unused.account')));

  // 3. Failing to reject malformed dispatch.accounts.pool in shadow preflight fails replay.
  const missedPreflight = replayB1Baseline(fastReport, {
    narrowerV1Trials: getLocalTrials(),
    evaluateShadow: (scenario) => {
      if (scenario.id === 'b1-invalid-account-pool-preflight') {
        return fastReport.placement.captures[0].decision;
      }
      return resolvePlacement(scenario, models);
    },
  });
  assert.equal(missedPreflight.ok, false);
  assert.equal(missedPreflight.placement.shadowInvalidPoolPreflight.status, 'unexpected-drift');
  assert.ok(missedPreflight.unexplainedDrift.some((line) => line.includes('shadowInvalidPoolPreflight')));
});

test('fails unexplained drift across B1 digest, workflows, narrower v1 fix, meter reports and inventory', () => {
  const localTrials = getLocalTrials();

  // 1. Contract digest mismatch.
  const badDigest = replayB1Baseline(
    { ...fastReport, contractDigest: '0'.repeat(64) },
    { narrowerV1Trials: localTrials },
  );
  assert.equal(badDigest.ok, false);
  assert.equal(badDigest.digestVerified, false);
  assert.ok(badDigest.unexplainedDrift.some((line) => line.includes('contractDigest')));

  // 2. Workflow baseline drift (changed outcome + missing scenario).
  const mutatedWorkflows = withRecomputedDigest({
    ...fastReport,
    workflows: {
      ...fastReport.workflows,
      scenarios: fastReport.workflows.scenarios.map((s) =>
        s.scenarioId === 'local-in-place-start' ? { ...s, outcomeStatus: 'started' } : s,
      ),
    },
  });
  const wfDrift = replayB1Baseline(mutatedWorkflows, { narrowerV1Trials: localTrials });
  assert.equal(wfDrift.ok, false);
  assert.ok(wfDrift.unexplainedDrift.some((line) => line.includes('workflows.local-in-place-start')));

  const missingWorkflow = withRecomputedDigest({
    ...fastReport,
    workflows: {
      ...fastReport.workflows,
      scenarioCount: fastReport.workflows.scenarios.length - 1,
      counts: { ...fastReport.workflows.counts, interruptedPickups: 2, strandedOutcomes: 1, manualRepairCases: 1 },
      scenarios: fastReport.workflows.scenarios.slice(0, -1),
    },
  });
  const missingWfDrift = replayB1Baseline(missingWorkflow, { narrowerV1Trials: localTrials });
  assert.equal(missingWfDrift.ok, false);
  assert.ok(missingWfDrift.unexplainedDrift.some((line) => line.includes('missing expected B1 workflow scenario')));

  // 3. Narrower v1 fix failing to close the stranded backlog gap fails replay.
  const brokenNarrower: Record<string, NarrowerV1WorkflowTrial> = {
    ...localTrials,
    'refused-start-invalid-account-pool-backlog-gap': {
      ...localTrials['refused-start-invalid-account-pool-backlog-gap'],
      store: { backlogSlugs: ['b1-bad-pool'], activeSlugs: [], worktreeCreated: false },
      metrics: {
        arrivals: 0,
        threadsLaunched: 0,
        duplicateThread: false,
        strandedState: true,
        manualRepairRequired: true,
        observedGaps: ['new-task-persisted-before-account-settings-validation'],
      },
    },
  };
  const unfixed = replayB1Baseline(fastReport, { narrowerV1Trials: brokenNarrower });
  assert.equal(unfixed.ok, false);
  assert.ok(
    unfixed.unexplainedDrift.some((line) =>
      line.includes('workflows.refused-start-invalid-account-pool-backlog-gap (narrower-v1)'),
    ),
  );

  // 4. Real meter report gap drift fails replay.
  const meterDriftReport = withRecomputedDigest({
    ...fastReport,
    realMeterReport: {
      ...fastReport.realMeterReport,
      gaps: fastReport.realMeterReport.gaps.slice(1),
    },
  });
  const meterDrift = replayB1Baseline(meterDriftReport, { narrowerV1Trials: localTrials });
  assert.equal(meterDrift.ok, false);
  assert.ok(meterDrift.unexplainedDrift.some((line) => line.includes('meter.realReport.gaps')));

  // 5. Inventory revision drift fails replay.
  const invDriftReport = withRecomputedDigest({
    ...fastReport,
    inventory: { ...fastReport.inventory, designBaselineRevision: 'deadbeef' },
  });
  const invDrift = replayB1Baseline(invDriftReport, { narrowerV1Trials: localTrials });
  assert.equal(invDrift.ok, false);
  assert.ok(invDrift.unexplainedDrift.some((line) => line.includes('inventory.designBaselineRevision')));
});
