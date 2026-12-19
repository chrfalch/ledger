import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { captureV1BaselineReport } from '../baseline/report.js';
import { replayB1Baseline, type R1BaselineReplay } from '../placement/replay.js';
import { buildLaunchRequest, LostAcceptanceReplyError, PickupTrial } from '../pickup-trial/index.js';

const probes = {
  'refused-start-already-claimed': 'claimed',
  'remote-mailbox-start-pickup-report-arrive': 'pickup',
  'remote-mailbox-refused-denied-root': 'denied',
  'remote-mailbox-refused-expired-releases': 'expired',
  'remote-mailbox-interrupted-crash-after-launch': 'lost',
  'remote-mailbox-interrupted-crash-before-launch-relaunch': 'restart',
  'remote-mailbox-interrupted-deadline-unknown': 'unknown',
} as const;
type Probe = typeof probes[keyof typeof probes];

export function rehearse(probe: Probe) {
  const dir = mkdtempSync(join(tmpdir(), 'm1-outcome-'));
  const paths = { hub: join(dir, 'hub'), witness: join(dir, 'witness'),
    worker: join(dir, 'worker'), adapter: join(dir, 'adapter') };
  const start = { operation: 'op', caller: 'parent', task: 'task', repo: 'fixture/ledger',
    host: 'target', installation: 'worker', parentRun: null, session: 'session',
    provider: null, model: null, runtime: null };
  const settings = { provider: 'codex', model: 'fixture', runtime: 'approval-required', policyRevision: 'p1' };
  const ready = () => ({ kind: 'ready' as const, policyRevision: 'p1', validUntil: Date.now() + 60000,
    hostLimit: 1, outside: 0 });
  const clock = { now: 1000, maxAgeMs: 60000 };
  let trial: PickupTrial | undefined;
  try {
    trial = PickupTrial.create(paths, start.installation);
    const binding = { machine: start.host, provider: settings.provider, instance: 'provider', subscription: 'sub' };
    trial.subscriptions.register({ id: 'sub', provider: settings.provider, slots: 1 });
    trial.subscriptions.bind(binding);
    trial.subscriptions.report({ ...binding, at: clock.now, remaining: 80 }, clock.now);
    trial.register(start, settings);
    const op = trial.reserve(start, probe === 'denied' ? () => ({ kind: 'refused', reason: 'root denied' }) : ready, clock);
    if (probe === 'denied') {
      assert.equal(op.state, 'refused');
      assert.equal(trial.reserve(start, ready, clock).state, 'refused');
      assert.equal(trial.adapter!.evidence().invocations, 0);
      return 'refusal persisted (injected root decision)';
    }
    assert.equal(op.state, 'queued');
    if (probe === 'claimed') {
      const rival = { ...start, operation: 'rival', session: 'other' };
      trial.register(rival, settings);
      assert.equal(trial.reserve(rival, ready, clock).detail, 'Task reserved');
      assert.equal(trial.adapter!.evidence().invocations, 0);
      return 'second start deferred while reserved';
    }
    if (probe === 'expired') {
      assert.equal(trial.cancelBeforePickup('op', 'parent', 'expired').state, 'unused');
      assert.equal(trial.subscriptions.isPinned(op.pin!), false);
      assert.equal(trial.adapter!.evidence().invocations, 0);
      return 'pin released (explicit pre-pickup cancellation)';
    }
    const request = buildLaunchRequest(op, { projectId: 'fixture', reasoningEffort: 'medium',
      firstMessageDigest: createHash('sha256').update('fixture').digest('hex'),
      binding: { clientRequestId: 'request', environmentId: 'target', projectRoot: '/fixture' } });
    if (probe === 'lost' || probe === 'unknown') {
      const worker = trial;
      assert.throws(() => worker.pickup(request, ready, { dropReply: true, delayCreation: true, delayRuntime: true }),
        LostAcceptanceReplyError);
    } else if (probe === 'pickup') {
      assert.equal(trial.pickup(request, ready).status, 'arrived');
    }
    trial.close();
    trial = PickupTrial.open(paths, start.installation);
    if (probe === 'lost' || probe === 'unknown') {
      assert.equal(trial.recover('op', 'parent').status, 'uncertain');
      if (probe === 'lost') trial.adapter!.setVisibility('request', { creation: true, runtime: true });
    }
    const expected = probe === 'unknown' ? 'uncertain' : 'arrived';
    if (probe === 'lost') assert.equal(trial.recover('op', 'parent').status, 'arrived');
    assert.equal(trial.pickup(request, ready).status, expected);
    assert.equal(trial.recover('op', 'parent').status, expected);
    assert.equal(trial.adapter!.evidence().invocations, 1);
    assert.equal(trial.adapter!.evidence().accepted, 1);
    assert.ok(trial.subscriptions.isPinned(op.pin!));
    return expected === 'uncertain' ? 'uncertain with pin held (proof withheld)' : 'one synthetic arrival across restart';
  } finally {
    trial?.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

export function compareOutcomes(replay: R1BaselineReplay) {
  assert.ok(replay.ok && replay.digestVerified, 'Baseline drift');
  assert.equal(replay.contractDigest, 'dffa7e506b9c9209b3785196f4422a1047e25e0367c37f699daace7645541586');
  const rows = replay.workflows.rows;
  assert.equal(rows.length, 12);
  assert.equal(new Set(rows.map(r => r.scenarioId)).size, 12);
  return rows.map(({ scenarioId, baselineStatus, baselineManualRepair, narrowerV1, v2ShadowPreflight }) => {
    const result = { scenarioId, baselineStatus, baselineManualRepair, narrowerV1: narrowerV1.status };
    if (Object.hasOwn(probes, scenarioId)) {
      return { ...result, coverage: 'fixture', outcome: rehearse(probes[scenarioId as keyof typeof probes]) };
    }
    if (scenarioId === 'refused-start-invalid-account-pool-backlog-gap') {
      assert.equal(v2ShadowPreflight?.status, 'rejected-before-placement');
      return { ...result, coverage: 'placement only', outcome: v2ShadowPreflight.status };
    }
    return { ...result, coverage: 'missing', outcome: 'local adapter route unproven' };
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const rows = compareOutcomes(replayB1Baseline(captureV1BaselineReport()));
  console.log(JSON.stringify({ liveParityProven: false, rows }, null, 2));
}
