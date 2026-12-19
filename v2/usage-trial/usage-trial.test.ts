import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { ExecutionJournal, FixtureWitness, type Inspection, type Settings, type Start } from '../execution/journal.js';
import {
  evaluateTaskBudget,
  extractUsageRecord,
  HubMeterStore,
  LocalMeterJournal,
  normalizeSourceEvent,
} from '../meter/index.js';
import { SubscriptionRegistry, type Binding } from '../subscriptions/index.js';
import {
  RecordingPickupAdapter,
  runAccountUsageRehearsal,
  startDropReplyRelay,
  startUsageHttpFixture,
  UsageHttpClient,
  UsageHttpError,
  UsageReportClient,
} from './index.js';

const BASE_TIME = Date.UTC(2026, 11, 16, 18, 0, 0);

test('changed target binding at pickup refuses mismatch without substituting accounts or leaking pins', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-usage-binding-'));
  const execFile = join(dir, 'authority-exec.sqlite');
  const witness = new FixtureWitness(join(dir, 'authority-witness.sqlite'));
  let db = new DatabaseSync(execFile);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  let hub = ExecutionJournal.create(db, witness);
  let registry = SubscriptionRegistry.create(db);

  const primary: Binding = {
    machine: 'm5-pro-2',
    instance: 'alias-primary',
    subscription: 'sub-primary',
    provider: 'anthropic',
  };
  const backup: Binding = {
    machine: 'm5-pro-2',
    instance: 'alias-backup',
    subscription: 'sub-backup',
    provider: 'anthropic',
  };
  registry.register({ id: 'sub-primary', provider: 'anthropic', slots: 1 });
  registry.register({ id: 'sub-backup', provider: 'anthropic', slots: 1 });
  registry.bind(primary);
  registry.bind(backup);
  registry.report({ ...primary, at: BASE_TIME, remaining: 90 }, BASE_TIME);
  registry.report({ ...backup, at: BASE_TIME, remaining: 50 }, BASE_TIME);

  const defaults: Settings = {
    provider: 'anthropic',
    model: 'claude-opus-5-5-20261101',
    runtime: 'approval-required',
    policyRevision: 'policy-1',
  };
  const ready = (): Inspection => ({
    kind: 'ready',
    policyRevision: 'policy-1',
    validUntil: Date.now() + 60_000,
    hostLimit: 2,
    outside: 0,
  });

  const start1: Start = {
    operation: 'op-1',
    caller: 'cli-rehearsal',
    task: 'task-bind-1',
    repo: 'fixture-repo',
    host: 'm5-pro-2',
    installation: 'inst-worker-2',
    parentRun: null,
    session: 'sess-1',
    provider: null,
    model: null,
    runtime: null,
  };
  hub.register(start1, defaults);
  const queued = hub.reserve(start1, ready, (tx, req, settings) =>
    new SubscriptionRegistry(tx).reserveNew({
      machine: req.host,
      provider: settings.provider,
      session: req.session!,
      now: BASE_TIME,
      maxAgeMs: 60_000,
    }),
  );
  assert.equal(queued.state, 'queued');
  assert.deepEqual(queued.pin, { ...primary, session: 'sess-1' });

  const adapter = new RecordingPickupAdapter();

  // 1) Independent local target binding switched to backup before pickup -> refused.
  const localMismatch = adapter.attemptPickup({
    hub,
    registry,
    operation: start1.operation,
    installation: start1.installation,
    observedBinding: backup,
    policyRevision: 'policy-1',
    validUntil: Date.now() + 60_000,
    hostLimit: 2,
    outside: 0,
  });
  assert.equal(localMismatch.picked, false);
  assert.equal(localMismatch.op.state, 'queued');
  assert.equal(localMismatch.op.detail, 'Target subscription binding changed');
  assert.equal(localMismatch.record.launchesAttempted, 0);
  assert.equal(localMismatch.record.arrivalProven, false);
  assert.equal(registry.isPinned(queued.pin!), true);
  // Backup slot was never silently substituted.
  assert.equal(registry.isPinned({ ...backup, session: 'sess-1' }), false);

  // Reopen authority DB from disk: queued state and pin survive refusal.
  db.close();
  db = new DatabaseSync(execFile);
  hub = ExecutionJournal.open(db, witness);
  registry = new SubscriptionRegistry(db);
  assert.equal(hub.status(start1.operation, start1.caller).state, 'queued');
  assert.equal(registry.isPinned(queued.pin!), true);

  // 2) Registry binding itself changes underneath the active pin -> read-only isPinned check rejects it.
  db.prepare('UPDATE subscription_bindings SET instance = ? WHERE machine = ? AND instance = ?')
    .run('alias-drifted', primary.machine, primary.instance);
  const registryMismatch = adapter.attemptPickup({
    hub,
    registry,
    operation: start1.operation,
    installation: start1.installation,
    observedBinding: primary,
    policyRevision: 'policy-1',
    validUntil: Date.now() + 60_000,
    hostLimit: 2,
    outside: 0,
  });
  assert.equal(registryMismatch.picked, false);
  assert.equal(registryMismatch.op.detail, 'Registry subscription pin invalidated');
  assert.equal(registryMismatch.record.registryPinned, false);

  // Explicit reconciliation frees the pin and retires the session ID.
  const unused = hub.reconcile(
    start1.operation,
    start1.installation,
    'unused',
    'target-binding-mismatch',
    (tx, pin) => new SubscriptionRegistry(tx).release(pin),
  );
  assert.equal(unused.state, 'unused');
  assert.equal(
    registry.reserve({
      machine: 'm5-pro-2',
      provider: 'anthropic',
      session: 'sess-1',
      now: BASE_TIME,
      maxAgeMs: 60_000,
    }).kind,
    'blocked',
  );

  // Restore verified binding for a fresh start; matching target evidence picks up in recording mode only.
  db.prepare('UPDATE subscription_bindings SET instance = ? WHERE machine = ? AND instance = ?')
    .run(primary.instance, primary.machine, 'alias-drifted');
  const start2: Start = { ...start1, operation: 'op-2', session: 'sess-2' };
  hub.register(start2, defaults);
  hub.reserve(start2, ready, (tx, req, settings) =>
    new SubscriptionRegistry(tx).reserveNew({
      machine: req.host,
      provider: settings.provider,
      session: req.session!,
      now: BASE_TIME,
      maxAgeMs: 60_000,
    }),
  );
  const matched = adapter.attemptPickup({
    hub,
    registry,
    operation: start2.operation,
    installation: start2.installation,
    observedBinding: primary,
    policyRevision: 'policy-1',
    validUntil: Date.now() + 60_000,
    hostLimit: 2,
    outside: 0,
  });
  assert.equal(matched.picked, true);
  assert.equal(matched.op.state, 'uncertain');
  assert.equal(matched.record.simulatedOnly, true);
  assert.equal(matched.record.arrivalProven, false);
  assert.equal(matched.record.launchesAttempted, 0);
  assert.equal(adapter.records().length, 3);
});

test('loopback usage HTTP fixture enforces bearer authentication, role separation and payload hygiene', async (t) => {
  const hubMeter = HubMeterStore.memory();
  const fixture = await startUsageHttpFixture(hubMeter, {
    workers: ['inst-worker-a', 'inst-worker-b'],
    readers: ['device-reader'],
    now: () => BASE_TIME,
  });
  t.after(async () => {
    await fixture.close();
    hubMeter.close();
  });

  const workerAToken = fixture.workerCredentials.get('inst-worker-a')!;
  const readerToken = fixture.readerCredentials.get('device-reader')!;

  // Non-loopback URLs are refused by both clients.
  assert.throws(() => new UsageHttpClient('https://example.com:8443', 'inst-worker-a', workerAToken), /loopback/);
  assert.throws(() => new UsageReportClient('http://10.0.0.5:8080', 'device-reader', readerToken), /loopback/);

  // Missing and invalid credentials -> 401 with WWW-Authenticate: Bearer.
  const unauth = await fetch(`${fixture.url}/usage/tasks/task-1`);
  assert.equal(unauth.status, 401);
  assert.equal(unauth.headers.get('www-authenticate'), 'Bearer');

  const badAuth = await fetch(`${fixture.url}/usage/tasks/task-1`, {
    headers: { Authorization: 'Bearer invalid-token' },
  });
  assert.equal(badAuth.status, 401);

  // Reader cannot upload usage or post offline gaps -> 403.
  const readerUpload = await fetch(`${fixture.url}/usage/upload`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${readerToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ batchId: 'b1', installation: 'inst-worker-a', usage: [], events: [] }),
  });
  assert.equal(readerUpload.status, 403);

  // Worker cannot read second-device report route -> 403.
  const workerRead = await fetch(`${fixture.url}/usage/tasks/task-1`, {
    headers: { Authorization: `Bearer ${workerAToken}` },
  });
  assert.equal(workerRead.status, 403);

  // Worker A cannot upload a batch or usage record claiming Worker B -> 403.
  const spoofBatch = await fetch(`${fixture.url}/usage/upload`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${workerAToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ batchId: 'b2', installation: 'inst-worker-b', usage: [], events: [] }),
  });
  assert.equal(spoofBatch.status, 403);

  const workerBRecord = extractUsageRecord({
    provider: 'anthropic',
    transcriptId: 'tx-b',
    messageId: 'msg-b',
    model: 'claude-haiku-5-5',
    observedAt: BASE_TIME,
    attribution: {
      taskId: 'task-1',
      runId: 'run-1',
      attemptId: 'att-1',
      sessionId: 'sess-1',
      workflowVersion: 'wf-1',
      installation: 'inst-worker-b',
    },
    usage: { input_tokens: 100, output_tokens: 50 },
  });
  const spoofRecord = await fetch(`${fixture.url}/usage/upload`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${workerAToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ batchId: 'b3', installation: 'inst-worker-a', usage: [workerBRecord], events: [] }),
  });
  assert.equal(spoofRecord.status, 403);

  // Unexpected raw transcript fields in upload payload -> 400.
  const validRecord = extractUsageRecord({
    provider: 'anthropic',
    transcriptId: 'tx-a',
    messageId: 'msg-a',
    model: 'claude-haiku-5-5',
    observedAt: BASE_TIME,
    attribution: {
      taskId: 'task-1',
      runId: 'run-1',
      attemptId: 'att-1',
      sessionId: 'sess-1',
      workflowVersion: 'wf-1',
      installation: 'inst-worker-a',
    },
    usage: { input_tokens: 100, output_tokens: 50 },
  });
  const rawTranscriptAttempt = await fetch(`${fixture.url}/usage/upload`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${workerAToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      batchId: 'b4',
      installation: 'inst-worker-a',
      usage: [{ ...validRecord, prompt: 'RAW_TRANSCRIPT_SHOULD_FAIL' }],
      events: [],
    }),
  });
  assert.equal(rawTranscriptAttempt.status, 400);

  // Unsupported content-type / content-encoding -> 415; oversized upload -> 413.
  const wrongType = await fetch(`${fixture.url}/usage/upload`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${workerAToken}`, 'Content-Type': 'text/plain' },
    body: '{}',
  });
  assert.equal(wrongType.status, 415);

  const oversized = await fetch(`${fixture.url}/usage/upload`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${workerAToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ batchId: 'b5', installation: 'inst-worker-a', pad: 'x'.repeat(260_000) }),
  });
  assert.equal(oversized.status, 413);

  // Client surfaces UsageHttpError cleanly for server errors.
  const readerClient = new UsageReportClient(fixture.url, 'device-reader', readerToken);
  const report = await readerClient.report('task-empty');
  assert.equal(report.observed.messages, 0);
  await assert.rejects(
    new UsageHttpClient(fixture.url, 'inst-worker-a', workerAToken).reportOfflineGap({
      installation: 'inst-worker-a',
      taskId: 'task-1',
      pendingRecords: 0,
      reason: 'invalid-zero',
      observedAt: BASE_TIME,
    }),
    (err: unknown) => err instanceof UsageHttpError && err.status === 400,
  );
});

test('loopback authenticated usage upload drops reply after commit and retries without double-counting', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-usage-drop-'));
  const hubPath = join(dir, 'hub-meter.sqlite');
  const workerPath = join(dir, 'worker-meter.sqlite');
  let nowMs = BASE_TIME;

  const hubMeter = HubMeterStore.open(hubPath);
  let worker = LocalMeterJournal.open(workerPath, 'inst-m5-pro-2');
  const fixture = await startUsageHttpFixture(hubMeter, {
    workers: ['inst-m5-pro-2'],
    readers: ['device-macbook'],
    now: () => nowMs,
  });
  const relay = await startDropReplyRelay(fixture.url, { dropNextPosts: 1 });
  t.after(async () => {
    await relay.close();
    await fixture.close();
    worker.close();
    hubMeter.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const workerToken = fixture.workerCredentials.get('inst-m5-pro-2')!;
  const readerToken = fixture.readerCredentials.get('device-macbook')!;
  const directClient = new UsageHttpClient(fixture.url, 'inst-m5-pro-2', workerToken);
  const droppedClient = new UsageHttpClient(relay.url, 'inst-m5-pro-2', workerToken);
  const secondDevice = new UsageReportClient(fixture.url, 'device-macbook', readerToken);

  const attribution = {
    taskId: 'task-drop-1',
    runId: 'run-1',
    attemptId: 'att-1',
    sessionId: 'sess-1',
    workflowVersion: 'wf-v1',
    installation: 'inst-m5-pro-2',
  };

  // First upload a partial streamed snapshot cleanly, then supersede it with final snapshot.
  worker.recordUsage(
    extractUsageRecord({
      provider: 'anthropic',
      transcriptId: 'tx-1',
      messageId: 'msg-streamed',
      model: 'claude-opus-5-5-20261101',
      observedAt: nowMs,
      streamSeq: 1,
      isFinal: false,
      attribution,
      usage: { input_tokens: 1_000, output_tokens: 100 },
    }),
  );
  const firstUpload = await worker.uploadPending(directClient, { now: () => nowMs });
  assert.equal(firstUpload.uploadedUsage, 1);

  // Supersede msg-streamed with its final snapshot and add a second message.
  nowMs += 1_000;
  worker.recordUsage(
    extractUsageRecord({
      provider: 'anthropic',
      transcriptId: 'tx-1',
      messageId: 'msg-streamed',
      model: 'claude-opus-5-5-20261101',
      observedAt: nowMs,
      streamSeq: 2,
      isFinal: true,
      attribution,
      usage: { input_tokens: 1_000, output_tokens: 600, cache_read_input_tokens: 400 },
    }),
  );
  worker.recordUsage(
    extractUsageRecord({
      provider: 'openai',
      transcriptId: 'tx-2',
      messageId: 'msg-codex',
      model: 'gpt-6.3-astra',
      observedAt: nowMs + 500,
      attribution: { ...attribution, delegateRole: 'reviewer' },
      usage: { input_tokens: 5_000, output_tokens: 500, cached_input_tokens: 2_000 },
    }),
  );
  assert.equal(worker.pending().usage.length, 2);

  // Upload through the fault-injecting relay: hub commits (HTTP 200), then relay drops reply.
  await assert.rejects(() => worker.uploadPending(droppedClient, { now: () => nowMs }));
  assert.deepEqual(relay.stats(), { forwarded: 1, dropped: 1, upstreamStatuses: [200] });
  // Hub already committed the batch before the reply was dropped; worker outbox stays pending.
  assert.equal(hubMeter.report('task-drop-1').observed.messages, 2);
  assert.equal(worker.pending().usage.length, 2);

  // Reopen worker SQLite outbox from disk and retry against the hub directly.
  worker.close();
  worker = LocalMeterJournal.open(workerPath, 'inst-m5-pro-2');
  assert.equal(worker.pending().usage.length, 2);

  nowMs += 2_000;
  let retryAck: Awaited<ReturnType<UsageHttpClient['upload']>> | undefined;
  const retry = await worker.uploadPending(
    {
      async upload(batch) {
        retryAck = await directClient.upload(batch);
        return retryAck;
      },
    },
    { now: () => nowMs },
  );
  assert.equal(retry.uploadedUsage, 2);
  assert.equal(retry.pendingUsage, 0);
  assert.equal(retryAck?.insertedUsage, 0);
  assert.equal(retryAck?.updatedUsage, 0);
  assert.equal(retryAck?.deduplicatedUsage, 2);

  // Second device sees exactly one count per message (2 total, final streamed tokens only).
  const report = await secondDevice.report('task-drop-1');
  assert.equal(report.observed.messages, 2);
  assert.equal(report.observed.totalTokens, 2_000 + 5_500);
  assert.equal(report.byModel['claude-opus-5-5-20261101'].messages, 1);
  assert.equal(report.byModel['claude-opus-5-5-20261101'].totalTokens, 2_000);
  assert.equal(report.byModel['gpt-6.3-astra'].messages, 1);
  assert.equal(report.byModel['gpt-6.3-astra'].totalTokens, 5_500);
});

test('offline worker leaves visible coverage gaps on second-device report until reconnect drains outbox', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-usage-offline-'));
  const hubPath = join(dir, 'hub.sqlite');
  const workerPath = join(dir, 'worker.sqlite');
  let nowMs = BASE_TIME;

  const hubMeter = HubMeterStore.open(hubPath);
  let worker: LocalMeterJournal | undefined = LocalMeterJournal.open(workerPath, 'inst-worker-2');
  const fixture = await startUsageHttpFixture(hubMeter, {
    workers: ['inst-worker-2'],
    readers: ['device-second'],
    now: () => nowMs,
  });
  t.after(async () => {
    await fixture.close();
    worker?.close();
    hubMeter.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const workerClient = new UsageHttpClient(
    fixture.url,
    'inst-worker-2',
    fixture.workerCredentials.get('inst-worker-2')!,
  );
  const secondDevice = new UsageReportClient(
    fixture.url,
    'device-second',
    fixture.readerCredentials.get('device-second')!,
  );

  const baseAttr = {
    taskId: 'task-offline-tree',
    runId: 'run-1',
    attemptId: 'att-1',
    sessionId: 'sess-1',
    workflowVersion: 'wf-v1',
    installation: 'inst-worker-2',
  };

  worker.recordUsage(
    extractUsageRecord({
      provider: 'anthropic',
      transcriptId: 'tx-main',
      messageId: 'msg-1',
      model: 'claude-opus-5-5-20261101',
      observedAt: nowMs,
      attribution: baseAttr,
      usage: { input_tokens: 10_000, output_tokens: 1_000 },
    }),
  );
  worker.recordUsage(
    extractUsageRecord({
      provider: 'openai',
      transcriptId: 'tx-child',
      messageId: 'msg-2',
      model: 'gpt-6.3-astra',
      observedAt: nowMs + 1_000,
      attribution: { ...baseAttr, delegateRole: 'researcher' },
      usage: { input_tokens: 4_000, output_tokens: 500 },
    }),
  );
  worker.recordUsage(
    extractUsageRecord({
      provider: 'anthropic',
      transcriptId: 'tx-main',
      messageId: 'msg-3-missing',
      model: 'claude-opus-5-5-20261101',
      observedAt: nowMs + 2_000,
      attribution: baseAttr,
      usage: null,
    }),
  );
  worker.recordEvent(
    normalizeSourceEvent({
      sourceEventId: 'evt-att-1',
      taskId: 'task-offline-tree',
      kind: 'attempt',
      at: nowMs,
      startedAt: nowMs,
      sessionId: 'sess-1',
      runId: 'run-1',
      attemptId: 'att-1',
      workflowVersion: 'wf-v1',
      attemptStatus: 'unresolved',
    }),
  );

  // Partial upload (batchSize: 2) leaves 2 records pending on the worker -> hub marks unuploaded-offline-gap.
  const partial = await worker.uploadPending(workerClient, { batchSize: 2, now: () => nowMs });
  assert.equal(partial.uploadedUsage, 2);
  assert.equal(partial.pendingUsage, 1);
  assert.equal(partial.pendingEvents, 1);

  // Disconnect worker completely (close local SQLite store).
  worker.close();
  worker = undefined;

  // Second device queries the hub while the worker is offline.
  const offlineReport = await secondDevice.report('task-offline-tree');
  assert.equal(offlineReport.observed.messages, 2);
  assert.equal(offlineReport.coverage.status, 'partial');
  assert.ok(offlineReport.coverage.labels.includes('unuploaded-offline-gap'));
  assert.ok(offlineReport.coverage.labels.includes('unknown-price'));
  assert.equal(offlineReport.coverage.unuploadedOfflineGaps.length, 1);
  assert.equal(offlineReport.coverage.unuploadedOfflineGaps[0].pendingRecords, 2);

  // Budgets fail closed while coverage is incomplete.
  const budget = evaluateTaskBudget({
    policy: {
      tokens: { limitTokens: 1_000_000, enforcement: 'hard', providerEnforceable: true },
      cost: { limitUsd: 50, enforcement: 'hard', purpose: 'spend-limit' },
    },
    report: offlineReport,
    now: nowMs,
  });
  assert.equal(budget.dispatchAllowed, false);
  assert.equal(budget.action, 'block');
  assert.equal(budget.tokens?.status, 'incomplete-coverage');
  assert.equal(budget.cost?.status, 'incomplete-cost-coverage');

  // Worker reconnects from disk and drains the remaining outbox entries.
  worker = LocalMeterJournal.open(workerPath, 'inst-worker-2');
  nowMs += 5_000;
  const drain = await worker.uploadPending(workerClient, { now: () => nowMs });
  assert.equal(drain.uploadedUsage, 1);
  assert.equal(drain.uploadedEvents, 1);
  assert.equal(drain.pendingUsage, 0);
  assert.equal(drain.pendingEvents, 0);

  const afterReconnect = await secondDevice.report('task-offline-tree');
  assert.equal(afterReconnect.observed.messages, 2);
  assert.equal(afterReconnect.coverage.missingUsageCount, 1);
  assert.equal(afterReconnect.coverage.unuploadedOfflineGaps.length, 0);
  assert.equal(afterReconnect.coverage.labels.includes('unuploaded-offline-gap'), false);
  assert.ok(afterReconnect.coverage.labels.includes('unknown-price'));
  assert.ok(afterReconnect.coverage.labels.includes('missing-usage'));
  assert.ok(afterReconnect.coverage.labels.includes('unresolved-attempt'));
});

test('end-to-end LLP 0011 account and usage track produces required evidence without credentials or transcripts', async () => {
  const evidence = await runAccountUsageRehearsal({ baseTimeMs: BASE_TIME });

  // 1. Refused target binding mismatch, pin preserved until reconcile, zero launches.
  assert.equal(evidence.bindingTrack.mismatchPickup.picked, false);
  assert.equal(evidence.bindingTrack.mismatchPickup.reason, 'Target subscription binding changed');
  assert.equal(evidence.bindingTrack.pinRetainedBeforeReconcile, true);
  assert.equal(evidence.bindingTrack.reconciledState, 'unused');
  assert.equal(evidence.bindingTrack.pinReleasedAfterReconcile, true);
  assert.equal(evidence.bindingTrack.retiredSessionBlocked, true);
  assert.equal(evidence.bindingTrack.matchedPickup.picked, true);
  assert.equal(evidence.bindingTrack.matchedPickup.simulatedOnly, true);
  assert.equal(evidence.bindingTrack.matchedPickup.arrivalProven, false);
  assert.equal(evidence.bindingTrack.totalLaunchesAttempted, 0);

  // 2. Dropped reply after hub commit + durable retry -> one count per message.
  assert.equal(evidence.uploadTrack.droppedReplyDetected, true);
  assert.equal(evidence.uploadTrack.droppedReplyUpstreamStatus, 200);
  assert.deepEqual(evidence.uploadTrack.pendingAfterDrop, { usage: 3, events: 2 });
  assert.deepEqual(evidence.uploadTrack.pendingAfterRetry, { usage: 0, events: 0 });

  // 3. Offline worker -> second device sees deduplicated usage and explicit missing coverage.
  const offline = evidence.offlineSecondDeviceTrack.offlineReport;
  assert.equal(offline.observed.messages, 2); // final msg-opus-1 + msg-codex-1 (each counted once)
  assert.equal(offline.observed.totalTokens, 18_000 + 9_500);
  assert.equal(offline.coverage.status, 'partial');
  assert.deepEqual(offline.coverage.labels, [
    'unknown-price',
    'missing-usage',
    'unuploaded-offline-gap',
    'unresolved-attempt',
  ]);
  assert.equal(evidence.offlineSecondDeviceTrack.hardCostBudgetWhileOffline.dispatchAllowed, false);
  assert.equal(evidence.offlineSecondDeviceTrack.hardCostBudgetWhileOffline.action, 'block');
  assert.equal(evidence.offlineSecondDeviceTrack.subscriptionUsdBudgetDecision.action, 'refuse');

  // Reconnect flushes the offline message once and clears unuploaded-offline-gap.
  const reconnected = evidence.offlineSecondDeviceTrack.reconnectedReport;
  assert.equal(reconnected.observed.messages, 3);
  assert.equal(reconnected.observed.totalTokens, 18_000 + 9_500 + 7_000);
  assert.equal(reconnected.coverage.unuploadedOfflineGaps.length, 0);
  assert.deepEqual(reconnected.coverage.labels, ['unknown-price', 'missing-usage', 'unresolved-attempt']);

  // No raw transcript canary or credentials appear in the retained evidence.
  const serialized = JSON.stringify(evidence);
  assert.equal(serialized.includes('DO_NOT_UPLOAD_RAW_PROMPT'), false);
  assert.equal(serialized.includes('Bearer '), false);
});
