import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { LaunchRequest } from '../arrival/index.js';
import { Unconfirmed, type Settings, type Start } from '../execution/journal.js';
import {
  buildLaunchRequest,
  DuplicateEffectError,
  LostAcceptanceReplyError,
  PickupTrial,
  RecordingAdapter,
  type TrialPaths,
} from './index.js';

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

const INSTALLATION = 'mac-worker-2';
const HOST = 'm5-pro-2';
const CALLER = 'operator-cli';
const PROMPT_MARKER = 'Rehearse read-only task [op-1]';
const PROMPT_DIGEST = sha256(PROMPT_MARKER);

const defaults: Settings = {
  provider: 'codex',
  model: 'fixture-small',
  runtime: 'approval-required',
  policyRevision: 'policy-1',
};

const baseStart: Start = {
  operation: 'op-1',
  caller: CALLER,
  task: 'task-1',
  repo: 'ledger/disposable',
  host: HOST,
  installation: INSTALLATION,
  parentRun: null,
  session: 'session-1',
  provider: null,
  model: null,
  runtime: null,
};

const ready = () => ({
  kind: 'ready' as const,
  policyRevision: 'policy-1',
  validUntil: Date.now() + 60_000,
  hostLimit: 1,
  outside: 0,
});

const subClock = { now: 1_000, maxAgeMs: 60_000 };

function createFixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-pickup-trial-'));
  const paths: TrialPaths = {
    hub: join(dir, 'hub.sqlite'),
    witness: join(dir, 'witness.sqlite'),
    worker: join(dir, 'worker.sqlite'),
    adapter: join(dir, 'adapter.sqlite'),
  };
  let current: PickupTrial | undefined = PickupTrial.create(paths, INSTALLATION);
  const binding = { machine: HOST, provider: 'codex', instance: 'inst-a', subscription: 'sub-shared' };
  current.subscriptions.register({ id: 'sub-shared', provider: 'codex', slots: 1 });
  current.subscriptions.bind(binding);
  current.subscriptions.report({ ...binding, at: 1_000, remaining: 85 }, 1_000);

  const open = (options?: { offline?: boolean }) => {
    current?.close();
    current = PickupTrial.open(paths, INSTALLATION, options);
    return current;
  };
  t.after(() => {
    current?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { paths, trial: current, open, binding };
}

function makeRequest(op: ReturnType<PickupTrial['reserve']>, overrides?: Partial<LaunchRequest>): LaunchRequest {
  const built = buildLaunchRequest(op, {
    projectId: 'disposable-project',
    reasoningEffort: 'high',
    firstMessageDigest: PROMPT_DIGEST,
    binding: {
      clientRequestId: 'req-key-1',
      environmentId: 'env-m5-2',
      projectRoot: '/disposable/checkout',
    },
  });
  return overrides ? { ...built, ...overrides } : built;
}

test('interrupt before pickup, reopen from disk, then verify one synthetic arrival with no duplicate effects', t => {
  const { trial, open } = createFixture(t);
  trial.register(baseStart, defaults);
  const reserved = trial.reserve(baseStart, ready, subClock);
  assert.equal(reserved.state, 'queued');
  assert.equal(reserved.pin?.subscription, 'sub-shared');
  assert.equal(trial.adapter!.evidence().invocations, 0);

  // Simulate process stop before pickup, then reopen all durable stores from disk.
  const reopened = open();
  assert.deepEqual(reopened.hub.status(baseStart.operation, CALLER), reserved);
  assert.equal(reopened.subscriptions.isPinned(reserved.pin!), true);
  assert.equal(reopened.recover(baseStart.operation, CALLER).status, 'queued');
  assert.equal(reopened.adapter!.evidence().invocations, 0);

  const request = makeRequest(reserved);
  const picked = reopened.pickup(request, ready);
  assert.equal(picked.status, 'arrived');
  assert.equal(picked.operation.state, 'uncertain');
  assert.equal(picked.evidence.operationId, 'op-1');
  assert.equal(picked.evidence.installation, INSTALLATION);
  assert.equal(picked.evidence.clientRequestId, 'req-key-1');
  assert.deepEqual(picked.evidence.verifiedBy, { creationKey: true, runtimeKey: true });
  assert.equal(reopened.adapter!.evidence().invocations, 1);
  assert.equal(reopened.adapter!.evidence().accepted, 1);

  // Replaying pickup or recover never invokes the adapter a second time.
  assert.deepEqual(reopened.pickup(request, ready), picked);
  assert.deepEqual(reopened.recover(baseStart.operation, CALLER), picked);
  assert.equal(reopened.adapter!.evidence().invocations, 1);

  // Reopen offline and verify arrival replays from disk without any adapter call.
  const offline = open({ offline: true });
  assert.deepEqual(offline.recover(baseStart.operation, CALLER), picked);
  assert.deepEqual(offline.pickup(request, ready), picked);

  // Reopen online and complete, releasing the subscription pin for a follow-up task.
  const online = open();
  assert.equal(online.adapter!.evidence().invocations, 1);
  const finished = online.complete(baseStart.operation, CALLER);
  assert.equal(finished.state, 'finished');
  assert.equal(finished.detail, `arrived:${picked.evidence.receiptId}`);
  assert.equal(online.subscriptions.isPinned(reserved.pin!), false);

  const nextStart: Start = { ...baseStart, operation: 'op-2', task: 'task-2', session: 'session-2' };
  online.register(nextStart, defaults);
  assert.equal(online.reserve(nextStart, ready, subClock).state, 'queued');
});

test('lost acceptance reply, reopen, delayed visibility, then one verified synthetic arrival and no duplicate launch', t => {
  const { trial, open } = createFixture(t);
  trial.register(baseStart, defaults);
  const reserved = trial.reserve(baseStart, ready, subClock);
  const request = makeRequest(reserved);

  assert.throws(
    () => trial.pickup(request, ready, { dropReply: true, delayCreation: true, delayRuntime: true }),
    LostAcceptanceReplyError,
  );
  assert.equal(trial.adapter!.evidence().invocations, 1);
  assert.equal(trial.adapter!.evidence().accepted, 1);

  // Reopen all stores after the lost acceptance reply.
  const afterCrash = open();
  assert.equal(afterCrash.hub.status('op-1', CALLER).state, 'uncertain');
  assert.equal(afterCrash.subscriptions.isPinned(reserved.pin!), true);

  // Claims stay held while uncertain: task, host and subscription slots all remain reserved.
  const competitor: Start = { ...baseStart, operation: 'op-canvas', caller: 'canvas', session: 'session-canvas' };
  afterCrash.register(competitor, defaults);
  assert.equal(afterCrash.reserve(competitor, ready, subClock).detail, 'Task reserved');
  const otherTask: Start = { ...baseStart, operation: 'op-other', task: 'task-other', session: 'session-other' };
  afterCrash.register(otherTask, defaults);
  assert.equal(afterCrash.reserve(otherTask, ready, subClock).detail, 'Host full');
  assert.throws(
    () => afterCrash.reserve(otherTask, () => ({ ...ready(), hostLimit: 2 }), subClock),
    /available slots/,
  );

  // Retrying pickup never invokes the adapter a second time and never clears uncertainty.
  assert.equal(afterCrash.pickup(request, ready).status, 'uncertain');
  assert.throws(() => afterCrash.complete('op-1', CALLER), /unverified/);
  assert.equal(afterCrash.adapter!.evidence().invocations, 1);

  // Offline reopen holds uncertainty without launching.
  const offline = open({ offline: true });
  assert.equal(offline.recover('op-1', CALLER).status, 'uncertain');
  assert.equal(offline.pickup(request, ready).status, 'uncertain');

  // Online reopen with delayed creation & runtime holds uncertainty.
  const delayed = open();
  assert.equal(delayed.recover('op-1', CALLER).status, 'uncertain');
  // Creation visible alone is insufficient without effective runtime proof.
  delayed.adapter!.setVisibility('req-key-1', { creation: true, runtime: false });
  assert.equal(delayed.recover('op-1', CALLER).status, 'uncertain');
  assert.throws(() => delayed.complete('op-1', CALLER), /unverified/);

  // Once both authenticated authorities confirm the launch, recover records one verified arrival.
  delayed.adapter!.setVisibility('req-key-1', { runtime: true });
  const recovered = delayed.recover('op-1', CALLER);
  assert.equal(recovered.status, 'arrived');
  assert.equal(recovered.receipt.threadId, 'synthetic-thread-1');
  assert.equal(recovered.receipt.runId, 'synthetic-run-1');
  assert.equal(delayed.adapter!.evidence().invocations, 1);
  assert.equal(delayed.adapter!.evidence().accepted, 1);

  // Reopen offline after verified arrival: replays from disk with zero adapter reads.
  const readsBeforeOffline = delayed.adapter!.evidence().authorityReads;
  const offlineAfter = open({ offline: true });
  assert.deepEqual(offlineAfter.recover('op-1', CALLER), recovered);
  assert.deepEqual(offlineAfter.pickup(request, ready), recovered);

  const final = open();
  assert.deepEqual(final.adapter!.evidence().authorityReads, readsBeforeOffline);
  assert.equal(final.adapter!.evidence().invocations, 1);
  assert.equal(final.complete('op-1', CALLER).state, 'finished');
  assert.equal(final.subscriptions.isPinned(reserved.pin!), false);
});

test('reject decoys, incomplete or ambiguous records, wrong signers and runtime mismatches while holding uncertainty', t => {
  const { trial, open } = createFixture(t);
  trial.register(baseStart, defaults);
  const reserved = trial.reserve(baseStart, ready, subClock);
  const request = makeRequest(reserved);

  assert.throws(() => trial.pickup(request, ready, { dropReply: true }), LostAcceptanceReplyError);

  const after = open();
  const adapter = after.adapter!;
  const launch = {
    request,
    threadId: 'synthetic-thread-1',
    firstRunId: 'synthetic-run-1',
    firstMessageDigest: PROMPT_DIGEST,
  };
  const validCreation = { kind: 'w1a.creation', complete: true, launches: [launch] };
  const validRuntime = {
    kind: 'w1a.effective',
    environmentId: 'env-m5-2',
    clientRequestId: 'req-key-1',
    threadId: 'synthetic-thread-1',
    runId: 'synthetic-run-1',
    target: INSTALLATION,
    projectId: 'disposable-project',
    projectRoot: '/disposable/checkout',
    provider: 'codex',
    providerInstanceId: 'inst-a',
    subscriptionId: 'sub-shared',
    executedModel: 'fixture-small',
    reasoningEffort: 'high',
    runtimeMode: 'approval-required',
    sandbox: 'read-only',
    network: 'restricted',
  };

  // Record a decoy thread quoting the marker in title and body.
  adapter.recordDecoy({
    environmentId: 'env-m5-2',
    threadId: 'decoy-thread-1',
    runId: 'decoy-run-1',
    title: PROMPT_MARKER,
    quotedMarker: `> ${PROMPT_MARKER}`,
  });
  const decoyReceipt = { request, threadId: 'decoy-thread-1', runId: 'decoy-run-1' };

  // 1. Served decoy lookup record cannot prove creation.
  adapter.serveDecoy('req-key-1', 'decoy-thread-1');
  assert.equal(after.recover('op-1', CALLER).status, 'uncertain');
  assert.throws(() => after.reconcileReceipt(decoyReceipt), /Unverified/);
  adapter.serveDecoy('req-key-1', null);

  // 2. Incomplete, empty, ambiguous, quoted-digest, or wrong-key creation records hold uncertainty.
  const badCreations = [
    { ...validCreation, complete: false },
    { ...validCreation, launches: [] },
    { ...validCreation, launches: [{ ...launch, threadId: 'decoy-thread-1' }, launch] },
    { ...validCreation, launches: [{ ...launch, firstMessageDigest: sha256(`> ${PROMPT_MARKER}`) }] },
  ];
  for (const record of badCreations) {
    adapter.setCreationOverride('req-key-1', record);
    assert.equal(after.recover('op-1', CALLER).status, 'uncertain');
  }
  adapter.setCreationOverride('req-key-1', validCreation, { wrongSigner: true });
  assert.equal(after.recover('op-1', CALLER).status, 'uncertain');
  adapter.setCreationOverride('req-key-1', null);

  // 3. Wrong-key or weakened/mismatched effective runtime records hold uncertainty.
  adapter.setRuntimeOverride('req-key-1', validRuntime, { wrongSigner: true });
  assert.equal(after.recover('op-1', CALLER).status, 'uncertain');
  for (const record of [
    { ...validRuntime, sandbox: 'workspace-write' },
    { ...validRuntime, network: 'enabled' },
    { ...validRuntime, sandbox: undefined },
    { ...validRuntime, executedModel: 'different-model' },
    { ...validRuntime, subscriptionId: 'other-sub' },
    { ...validRuntime, providerInstanceId: 'other-inst' },
    { ...validRuntime, projectRoot: '/other/checkout' },
  ]) {
    adapter.setRuntimeOverride('req-key-1', record);
    assert.equal(after.recover('op-1', CALLER).status, 'uncertain');
  }
  adapter.setRuntimeOverride('req-key-1', null);

  // 4. Lookup/runtime read faults hold uncertainty cleanly.
  adapter.setReadFaults({ lookupError: 'lookup unavailable' });
  assert.equal(after.recover('op-1', CALLER).status, 'uncertain');
  adapter.setReadFaults({ lookupError: null, runtimeError: 'runtime unavailable' });
  assert.equal(after.recover('op-1', CALLER).status, 'uncertain');
  adapter.setReadFaults({ runtimeError: null });

  // Claim stayed held and no second launch ever ran.
  assert.throws(() => after.complete('op-1', CALLER), /unverified/);
  assert.equal(adapter.evidence().invocations, 1);

  // 5. Even with decoy thread still present in the adapter, decoy receipt is rejected and real arrival recovers once.
  assert.equal(adapter.evidence().decoys.length, 1);
  assert.throws(() => after.reconcileReceipt(decoyReceipt), /Unverified/);
  const recovered = after.recover('op-1', CALLER);
  assert.equal(recovered.status, 'arrived');
  assert.equal(recovered.receipt.threadId, 'synthetic-thread-1');
  assert.equal(recovered.receipt.runId, 'synthetic-run-1');
  assert.equal(adapter.evidence().invocations, 1);
});

test('reject changed requests across hub registration, pickup boundary, retries after reopen and creation proof', t => {
  const { trial, open } = createFixture(t);
  trial.register(baseStart, defaults);
  assert.throws(() => trial.register({ ...baseStart, task: 'changed-task' }, defaults), /Conflicting/);
  assert.throws(() => trial.register({ ...baseStart, caller: 'other-caller' }, defaults), /Conflicting/);
  const reserved = trial.reserve(baseStart, ready, subClock);
  const request = makeRequest(reserved);

  // Mismatches against the hub's pinned operation are rejected before crossing pickup.
  for (const mismatched of [
    { ...request, taskId: 'changed-task' },
    { ...request, target: 'other-installation' },
    { ...request, provider: 'other-provider' },
    { ...request, model: 'other-model' },
    { ...request, runtimeMode: 'full-access' },
    { ...request, sessionId: 'other-session' },
    { ...request, providerInstance: 'other-instance' },
    { ...request, subscriptionId: 'other-subscription' },
    { ...request, binding: { ...request.binding!, callerId: 'other-caller' } },
    { ...request, binding: undefined },
    { ...request, binding: { ...request.binding!, projectRoot: 'relative/path' } },
  ]) {
    assert.throws(() => trial.pickup(mismatched, ready));
  }
  // Hub is still queued and adapter saw zero invocations.
  assert.equal(trial.hub.status('op-1', CALLER).state, 'queued');
  assert.equal(trial.adapter!.evidence().invocations, 0);

  // Now lose acceptance reply and reopen.
  assert.throws(() => trial.pickup(request, ready, { dropReply: true }), LostAcceptanceReplyError);
  const after = open();

  // Retrying pickup with any changed LaunchRequest or binding field throws without invoking adapter.
  for (const changed of [
    { ...request, firstMessageDigest: '0'.repeat(64) },
    { ...request, projectId: 'changed-project' },
    { ...request, reasoningEffort: 'low' },
    { ...request, binding: { ...request.binding!, clientRequestId: 'req-key-changed' } },
    { ...request, binding: { ...request.binding!, environmentId: 'env-changed' } },
    { ...request, binding: { ...request.binding!, projectRoot: '/changed/root' } },
  ]) {
    assert.throws(() => after.pickup(changed, ready), /conflict/i);
    // Tampered creation proof carrying a changed request also holds uncertainty.
    after.adapter!.setCreationOverride('req-key-1', {
      kind: 'w1a.creation',
      complete: true,
      launches: [{
        request: changed,
        threadId: 'synthetic-thread-1',
        firstRunId: 'synthetic-run-1',
        firstMessageDigest: changed.firstMessageDigest,
      }],
    });
    assert.equal(after.recover('op-1', CALLER).status, 'uncertain');
  }
  after.adapter!.setCreationOverride('req-key-1', null);
  assert.equal(after.adapter!.evidence().invocations, 1);

  // Recover and finish op-1, then verify a second operation cannot reuse op-1's clientRequestId.
  assert.equal(after.recover('op-1', CALLER).status, 'arrived');
  after.complete('op-1', CALLER);

  const secondStart: Start = { ...baseStart, operation: 'op-2', task: 'task-2', session: 'session-2' };
  after.register(secondStart, defaults);
  const secondOp = after.reserve(secondStart, ready, subClock);
  const duplicateKeyRequest = makeRequest(secondOp); // reuses clientRequestId: 'req-key-1'
  assert.throws(() => after.pickup(duplicateKeyRequest, ready), /UNIQUE/);
  assert.equal(after.adapter!.evidence().invocations, 1);
});

test('interrupted witness barrier at hub pickup holds uncertainty after reopen with zero adapter effects', t => {
  const { trial, open } = createFixture(t);
  trial.register(baseStart, defaults);
  const reserved = trial.reserve(baseStart, ready, subClock);
  const request = makeRequest(reserved);

  // Fail witness publication during hub.pickup; worker and adapter must not run.
  trial.witness.append = () => { throw new Error('Witness offline'); };
  assert.throws(() => trial.pickup(request, ready), Unconfirmed);
  assert.equal(trial.adapter!.evidence().invocations, 0);

  // Reopen repairs the unpublished hub tail to 'uncertain' with no worker pickup row.
  const after = open();
  assert.equal(after.hub.status('op-1', CALLER).state, 'uncertain');
  assert.equal(after.pickup(request, ready).status, 'uncertain');
  assert.equal(after.recover('op-1', CALLER).status, 'uncertain');
  assert.throws(() => after.complete('op-1', CALLER), /unverified/);
  assert.equal(after.adapter!.evidence().invocations, 0);
});

test('deferred pickup stays queued and cancelBeforePickup releases pin cleanly with zero effects', t => {
  const { trial } = createFixture(t);
  trial.register(baseStart, defaults);
  const reserved = trial.reserve(baseStart, ready, subClock);
  const request = makeRequest(reserved);

  const deferred = trial.pickup(request, () => ({ ...ready(), outside: 1 }));
  assert.equal(deferred.status, 'deferred');
  assert.equal(deferred.reason, 'Host full');
  assert.equal(trial.hub.status('op-1', CALLER).state, 'queued');
  assert.equal(trial.subscriptions.isPinned(reserved.pin!), true);
  assert.equal(trial.adapter!.evidence().invocations, 0);

  const cancelled = trial.cancelBeforePickup('op-1', CALLER, 'operator-cancelled');
  assert.equal(cancelled.state, 'unused');
  assert.equal(trial.subscriptions.isPinned(reserved.pin!), false);
  assert.equal(trial.adapter!.evidence().invocations, 0);
});

test('durable recording adapter enforces single acceptance across reopen and keeps evidence non-sensitive', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-adapter-'));
  const path = join(dir, 'adapter.sqlite');
  let adapter: RecordingAdapter | undefined;
  t.after(() => {
    adapter?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const request: LaunchRequest = {
    operationId: 'op-1',
    taskId: 'task-1',
    sessionId: 'session-1',
    target: INSTALLATION,
    provider: 'codex',
    model: 'fixture-small',
    runtimeMode: 'approval-required',
    reasoningEffort: 'high',
    providerInstance: 'inst-a',
    subscriptionId: 'sub-shared',
    projectId: 'disposable-project',
    firstMessageDigest: PROMPT_DIGEST,
    binding: {
      clientRequestId: 'req-key-1',
      environmentId: 'env-m5-2',
      projectRoot: '/disposable/checkout',
      callerId: CALLER,
    },
  };

  adapter = RecordingAdapter.create(path);
  const first = adapter.accept(request);
  assert.deepEqual(first, { threadId: 'synthetic-thread-1', runId: 'synthetic-run-1' });
  adapter.recordDecoy({
    environmentId: 'env-m5-2',
    threadId: 'decoy-1',
    runId: 'decoy-run-1',
    title: PROMPT_MARKER,
    quotedMarker: `> ${PROMPT_MARKER}`,
  });
  adapter.close();

  adapter = RecordingAdapter.open(path);
  assert.throws(() => adapter!.accept(request), DuplicateEffectError);

  const evidence = adapter.evidence();
  assert.equal(evidence.accepted, 1);
  assert.equal(evidence.invocations, 2);
  assert.equal(evidence.launches.length, 1);
  assert.equal(evidence.decoys.length, 1);

  const serialized = JSON.stringify(evidence);
  assert.equal(serialized.includes('PRIVATE KEY'), false);
  assert.equal(serialized.includes(PROMPT_MARKER), false);
});
