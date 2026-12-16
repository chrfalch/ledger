import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canonicalJson,
  captureMeterCoverage,
  capturePlacement,
  capturePlacementSuite,
} from './capture.js';
import {
  comparePlacement,
  comparePlacementSuite,
  formatComparisonSummary,
} from './compare.js';
import {
  V1_METER_COVERAGE_FIXTURES,
  V1_PLACEMENT_FIXTURES,
} from './fixtures.js';
import { V1_BASELINE_REVISION, type CapturedPlacement, type PlacementDecision } from './types.js';

function byId(captures: readonly CapturedPlacement[], id: string): CapturedPlacement {
  const found = captures.find((item) => item.scenarioId === id);
  assert.ok(found !== undefined, `missing scenario ${id}`);
  return found;
}

test('captures deterministic v1 placement decisions across the fixture suite without live writes', () => {
  const first = capturePlacementSuite(V1_PLACEMENT_FIXTURES);
  const second = capturePlacementSuite(V1_PLACEMENT_FIXTURES);

  // Pin the original decisions as well as the inputs. Two fresh runs alone miss v1 drift.
  assert.equal(createHash('sha256').update(canonicalJson(first.captures)).digest('hex'),
    'ccd57e560bab9cf58b46adc8cdee7d13f663136c3124c7c007b0e4464a12387f');
  assert.equal(first.baselineRevision, V1_BASELINE_REVISION);
  assert.equal(first.scenarioCount, V1_PLACEMENT_FIXTURES.length);
  assert.equal(canonicalJson(first.captures), canonicalJson(second.captures));

  // 1. Local host with lowest load picks roomier local Claude account.
  const localPick = byId(first.captures, 'local-lowest-load-with-account-pool').decision;
  assert.equal(localPick.status, 'picked');
  assert.equal(localPick.host, 'alpha');
  assert.equal(localPick.here, true);
  assert.equal(localPick.ask, false);
  assert.equal(localPick.heavy, false);
  assert.equal(localPick.account.kind, 'picked');
  assert.equal(localPick.account.instanceId, 'acct-roomy');
  assert.equal(localPick.account.reason, 'most weekly quota per hour left');
  assert.deepEqual(
    localPick.account.ranked.map(({ instanceId }) => instanceId),
    ['acct-roomy', 'acct-tight'],
  );

  // 2. Idle remote without checkout clones repo, copies live look, and defers account choice.
  const remotePick = byId(first.captures, 'remote-lower-load-clone-and-deferred-account').decision;
  assert.equal(remotePick.status, 'picked');
  assert.equal(remotePick.host, 'beta');
  assert.equal(remotePick.here, false);
  assert.equal(remotePick.environmentId, 'env-beta');
  assert.equal(remotePick.ask, false);
  assert.equal(remotePick.setup?.clone, true);
  assert.equal(remotePick.setup?.cloneUrl, 'https://github.com/example/app.git');
  assert.equal(remotePick.setup?.workspaceRoot, '/synthetic/beta/repos/example/app');
  assert.equal(remotePick.setup?.title, 'Example App');
  assert.equal(remotePick.setup?.faviconPath, 'assets/favicon.svg');
  assert.deepEqual(remotePick.account, {
    kind: 'deferred',
    host: 'beta',
    reason: 'picked on beta',
    fallback: { instanceId: 'acct-tight', reason: 'no readings' },
  });

  // 3. Heavy task picks 64 GB remote over 16 GB local host.
  const heavyRemote = byId(first.captures, 'heavy-task-picks-large-remote').decision;
  assert.equal(heavyRemote.status, 'picked');
  assert.equal(heavyRemote.heavy, true);
  assert.equal(heavyRemote.host, 'beta');
  assert.equal(heavyRemote.ask, false);

  // 4. Heavy task falls back to undersized local host and asks when no remote qualifies.
  const heavyFallback = byId(first.captures, 'heavy-task-local-fallback-asks').decision;
  assert.equal(heavyFallback.status, 'picked');
  assert.equal(heavyFallback.heavy, true);
  assert.equal(heavyFallback.host, 'alpha');
  assert.equal(heavyFallback.ask, true);
  assert.match(heavyFallback.askReason ?? '', /needs 32 GB of memory/);
  assert.deepEqual(
    heavyFallback.overridable.map(({ pick: { host } }) => host),
    ['beta'],
  );

  // 5. Xcode requirement picks meeting remote and records unknown-Xcode remote as advice.
  const xcodeMet = byId(first.captures, 'xcode-requirement-met-and-unknown-advised').decision;
  assert.equal(xcodeMet.status, 'picked');
  assert.equal(xcodeMet.host, 'beta');
  assert.deepEqual(
    xcodeMet.overridable.map(({ pick: { host }, reason }) => ({ host, reason })),
    [{ host: 'gamma', reason: 'xcode unknown' }],
  );

  // 6. Unmet hard requirement on all hosts yields no-machine with all hosts excluded.
  const xcodeNone = byId(first.captures, 'xcode-requirement-no-machine').decision;
  assert.equal(xcodeNone.status, 'no-machine');
  assert.deepEqual(
    xcodeNone.excluded.map(({ host, kind }) => ({ host, kind })),
    [
      { host: 'beta', kind: 'requirement' },
      { host: 'alpha', kind: 'requirement' },
    ],
  );

  // 7. Child task parent mailbox guards.
  const childLocal = byId(first.captures, 'child-task-parent-mailbox-guard').decision;
  assert.equal(childLocal.status, 'picked');
  assert.equal(childLocal.host, 'alpha');
  assert.equal(childLocal.excluded.length, 1);
  assert.equal(childLocal.excluded[0]?.host, 'beta');
  assert.match(childLocal.excluded[0]?.reason ?? '', /has no mailbox/);

  const childNone = byId(first.captures, 'child-task-unreachable-parent-no-machine').decision;
  assert.equal(childNone.status, 'no-machine');
  assert.match(childNone.reason, /has no mailbox/);

  // 8. Advisory exclusions stay overridable rather than hard requirement exclusions.
  const advised = byId(first.captures, 'advisory-exclusions-are-overridable').decision;
  assert.equal(advised.status, 'picked');
  assert.equal(advised.host, 'alpha');
  assert.deepEqual(advised.excluded, []);
  const adviceByHost = new Map(advised.overridable.map(({ pick: { host }, reason }) => [host, reason]));
  assert.equal(adviceByHost.get('beta'), 'disabled by the operator');
  assert.equal(adviceByHost.get('gamma'), 'away until 12:00');
  assert.match(adviceByHost.get('delta') ?? '', /^low disk:/);
  assert.match(adviceByHost.get('epsilon') ?? '', /^at capacity: 2 claimed tasks of 2$/);

  // 9. Hard requirement exclusions cover stale, missing env, unlisted, missing runtimeMode, and noRemote clone failure.
  const hard = byId(first.captures, 'requirement-exclusions-hard').decision;
  assert.equal(hard.status, 'picked');
  assert.equal(hard.host, 'alpha');
  assert.deepEqual(hard.overridable, []);
  const excludedByHost = new Map(hard.excluded.map(({ host, reason }) => [host, reason]));
  assert.match(excludedByHost.get('stale') ?? '', /^stale record:/);
  assert.equal(excludedByHost.get('no-env'), 'no T3 environment id');
  assert.equal(excludedByHost.get('unlisted'), 'not in dispatch.hosts');
  assert.equal(excludedByHost.get('no-mode'), 'no runtimeMode in dispatch.hosts');
  assert.match(excludedByHost.get('no-checkout') ?? '', /has no remote to clone/);

  // 10. Local account pool skips and unused fallback.
  const skips = byId(first.captures, 'local-account-pool-with-skips').decision;
  assert.equal(skips.status, 'picked');
  assert.equal(skips.account.kind, 'picked');
  assert.equal(skips.account.instanceId, 'acct-roomy');
  assert.deepEqual(
    skips.account.skipped.map(({ instanceId }) => instanceId),
    ['codex-1', 'claude-gone', 'claude-off'],
  );

  const unused = byId(first.captures, 'local-account-pool-unused').decision;
  assert.equal(unused.status, 'picked');
  assert.equal(unused.account.kind, 'unused');
  assert.match(unused.account.reason, /^pool not used:/);

  // 11. Non-Claude model skips account pool.
  const nonClaude = byId(first.captures, 'non-claude-model-no-account-pool').decision;
  assert.equal(nonClaude.status, 'picked');
  assert.deepEqual(nonClaude.account, { kind: 'none' });

  // 12. Bad requires always asks.
  const badReq = byId(first.captures, 'bad-requires-always-asks').decision;
  assert.equal(badReq.status, 'picked');
  assert.equal(badReq.ask, true);
  assert.match(badReq.askReason ?? '', /python>=3\.12/);
});

test('refuses unsafe usageFile paths so isolated capture can never read or write live host files', () => {
  const base = V1_PLACEMENT_FIXTURES[0];
  assert.throws(
    () =>
      capturePlacement({
        ...base,
        id: 'unsafe-absolute-usage-file',
        settings: {
          ...base.settings,
          accounts: { pool: ['acct-tight', 'acct-roomy'], usageFile: '/etc/hosts' },
        },
      }),
    /requires a ~\/ usageFile/,
  );
  assert.throws(
    () =>
      capturePlacement({
        ...base,
        id: 'unsafe-traversal-usage-file',
        settings: {
          ...base.settings,
          accounts: { pool: ['acct-tight', 'acct-roomy'], usageFile: '~/../outside.json' },
        },
      }),
    /escapes temporary home/,
  );
});

test('captures v1 meter attribution, pricing semantics, and missing coverage gaps', () => {
  const [fullScenario, partialScenario, transcriptOnlyScenario] = V1_METER_COVERAGE_FIXTURES;

  const full = captureMeterCoverage(fullScenario);
  assert.equal(full.events.rawCount, 4);
  assert.equal(full.events.validUniqueCount, 4);
  assert.equal(full.events.droppedOrCollapsedCount, 0);
  assert.equal(full.attribution.sessionsSource, 'meter');
  assert.equal(full.attribution.questionsSource, 'meter');
  assert.equal(full.attribution.clearPointsKnown, true);
  assert.equal(full.usage.pricedMessages, 1);
  assert.equal(full.usage.unpricedTokens, 0);
  // 0.5M * $4 + 0.1M * $20 + 1M * $0.2 = $2 + $2 + $0.2 = $4.20
  assert.ok(Math.abs(full.usage.costUsd - 4.2) < 1e-9, `expected $4.20, got ${full.usage.costUsd}`);
  assert.deepEqual(full.gaps, []);

  const partial = captureMeterCoverage(partialScenario);
  assert.equal(partial.events.droppedOrCollapsedCount, 2);
  assert.equal(partial.events.unansweredQuestions, 1);
  assert.equal(partial.attribution.sessionsSource, 'meter+worktree');
  assert.deepEqual(partial.attribution.meteredSessionIds, ['sess-metered']);
  assert.deepEqual(partial.attribution.worktreeFallbackSessionIds, ['sess-worktree-only']);
  assert.deepEqual(partial.attribution.unattributedSessionIds, ['sess-outside']);
  assert.equal(partial.usage.pricedMessages, 1);
  assert.equal(partial.usage.unpricedMessages, 1);
  assert.equal(partial.usage.missingUsageMessages, 1);
  assert.equal(partial.usage.unpricedTokens, 50_000);
  assert.deepEqual(partial.usage.unpricedModels, ['gpt-6-luna']);
  assert.deepEqual(
    partial.gaps.map(({ code }) => code),
    [
      'dropped-meter-events',
      'worktree-fallback-session',
      'unattributed-session',
      'unanswered-question',
      'missing-usage',
      'unpriced-model',
    ],
  );

  const transcriptOnly = captureMeterCoverage(transcriptOnlyScenario);
  assert.equal(transcriptOnly.attribution.sessionsSource, 'transcripts');
  assert.equal(transcriptOnly.attribution.questionsSource, 'transcripts');
  assert.equal(transcriptOnly.attribution.clearPointsKnown, false);
  assert.deepEqual(
    transcriptOnly.gaps.map(({ code }) => code),
    ['worktree-fallback-session', 'transcript-only-questions'],
  );
});

test('shadow placement comparator passes on parity, flags unexplained diffs, and accepts explained divergences', () => {
  const baseline = capturePlacementSuite(V1_PLACEMENT_FIXTURES);

  // 1. Identity comparison (v1 vs v1) produces zero divergences.
  const identity = comparePlacementSuite(
    baseline.captures,
    V1_PLACEMENT_FIXTURES,
    (scenario) => capturePlacement(scenario).decision,
  );
  assert.equal(identity.ok, true);
  assert.equal(identity.exactMatches, V1_PLACEMENT_FIXTURES.length);
  assert.equal(identity.withExpectedDivergences, 0);
  assert.equal(identity.withUnexplainedDivergences, 0);

  // 2. Unexplained divergence fails comparison.
  const localBaseline = byId(baseline.captures, 'local-lowest-load-with-account-pool').decision;
  assert.equal(localBaseline.status, 'picked');
  const altered: PlacementDecision = {
    ...localBaseline,
    host: 'beta',
    here: false,
  };
  const unexplained = comparePlacement(localBaseline, altered);
  assert.equal(unexplained.ok, false);
  assert.equal(unexplained.matched, false);
  assert.equal(unexplained.unexplainedCount, 2);
  assert.deepEqual(
    unexplained.divergences.map(({ field, classification }) => ({ field, classification })),
    [
      { field: 'host', classification: 'unexpected' },
      { field: 'here', classification: 'unexpected' },
    ],
  );

  // 3. Explicit expected-divergence rules classify intentional changes and pass suite check.
  const explainedSuite = comparePlacementSuite(
    baseline.captures,
    V1_PLACEMENT_FIXTURES,
    (scenario) => {
      const decision = capturePlacement(scenario).decision;
      if (scenario.id === 'local-account-pool-unused' && decision.status === 'picked') {
        return {
          ...decision,
          account: { kind: 'none' },
        };
      }
      return decision;
    },
    {
      'local-account-pool-unused': [
        {
          field: 'account',
          explanation: 'LLP 0009 preflight refuses invalid local account settings before reservation.',
          matches: (left, right) =>
            (left as { kind?: string }).kind === 'unused' && (right as { kind?: string }).kind === 'none',
        },
      ],
    },
  );
  assert.equal(explainedSuite.ok, true);
  assert.equal(explainedSuite.exactMatches, V1_PLACEMENT_FIXTURES.length - 1);
  assert.equal(explainedSuite.withExpectedDivergences, 1);
  assert.equal(explainedSuite.withUnexplainedDivergences, 0);
  const summary = formatComparisonSummary(explainedSuite);
  assert.match(summary, /1 expected divergence\(s\), 0 unexplained divergence\(s\)/);
  assert.match(summary, /local-account-pool-unused\.account \[expected: LLP 0009 preflight/);

  // 4. Status divergence (picked vs no-machine) surfaces status and shared fields.
  const noMachineBaseline = byId(baseline.captures, 'xcode-requirement-no-machine').decision;
  const statusDiff = comparePlacement(localBaseline, noMachineBaseline);
  assert.equal(statusDiff.ok, false);
  assert.ok(statusDiff.divergences.some(({ field, classification }) => field === 'status' && classification === 'unexpected'));
});

test('shadow comparison refuses empty, duplicate, partial and modified fixture sets', () => {
  const [one, two] = V1_PLACEMENT_FIXTURES;
  const capture = capturePlacement(one);
  const evaluate = () => capture.decision;
  assert.throws(() => comparePlacementSuite([], [], evaluate), /nonempty/);
  assert.throws(() => comparePlacementSuite([capture], [one, two], evaluate), /unique/);
  assert.throws(() => comparePlacementSuite([capture, capture], [one, two], evaluate), /unique/);
  assert.throws(() => comparePlacementSuite([capture], [{ ...one, thisHost: 'changed' }], evaluate), /Inputs changed/);
});
