import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  ExecutionJournal,
  FixtureWitness,
  type Inspection,
  type Operation,
  type Settings,
  type Start,
} from '../execution/journal.js';
import {
  evaluateTaskBudget,
  extractUsageRecord,
  HubMeterStore,
  LocalMeterJournal,
  normalizeSourceEvent,
  type TaskBudgetDecision,
  type TaskBudgetPolicy,
  type TaskMeterReport,
  type UploadResult,
} from '../meter/index.js';
import {
  SubscriptionRegistry,
  type Binding,
  type Reservation,
} from '../subscriptions/index.js';
import {
  startDropReplyRelay,
  startUsageHttpFixture,
  UsageHttpClient,
  UsageReportClient,
} from './http.js';

export type TargetBindingEvidence = Readonly<Binding>;

export type TargetPickupCheckInput = Readonly<{
  registry: SubscriptionRegistry;
  observedBinding: TargetBindingEvidence | null;
  policyRevision: string;
  validUntil: number;
  hostLimit: number;
  outside: number;
  parentLimit?: number;
  meter?: HubMeterStore;
  budgetPolicy?: TaskBudgetPolicy;
  now?: number;
}>;

/**
 * Synchronous target-side pickup inspection used inside `ExecutionJournal.pickup`.
 * Verifies independent target binding evidence against `op.pin`, performs the read-only
 * `SubscriptionRegistry.isPinned(op.pin)` check, and optionally rechecks task budgets.
 */
export function inspectTargetPickup(op: Operation, input: TargetPickupCheckInput): Inspection {
  if (op.pin) {
    const observed = input.observedBinding;
    if (!observed) {
      return { kind: 'refused', reason: 'Target subscription binding unavailable' };
    }
    if (
      observed.machine !== op.pin.machine ||
      observed.instance !== op.pin.instance ||
      observed.subscription !== op.pin.subscription ||
      observed.provider !== op.pin.provider
    ) {
      return { kind: 'refused', reason: 'Target subscription binding changed' };
    }
    if (!input.registry.isPinned(op.pin)) {
      return { kind: 'refused', reason: 'Registry subscription pin invalidated' };
    }
  }

  if (input.meter && input.budgetPolicy) {
    const decision = evaluateTaskBudget({
      policy: input.budgetPolicy,
      report: input.meter.report(op.start.task),
      now: input.now,
    });
    if (!decision.dispatchAllowed) {
      return { kind: 'deferred', reason: decision.reasons[0] ?? decision.action };
    }
  }

  return {
    kind: 'ready',
    policyRevision: input.policyRevision,
    validUntil: input.validUntil,
    hostLimit: input.hostLimit,
    outside: input.outside,
    ...(input.parentLimit !== undefined ? { parentLimit: input.parentLimit } : {}),
  };
}

export type PickupRecord = Readonly<{
  operation: string;
  installation: string;
  expectedPin: Reservation | null;
  observedBinding: TargetBindingEvidence | null;
  registryPinned: boolean | null;
  picked: boolean;
  state: Operation['state'];
  reason: string | null;
  launchesAttempted: 0;
  simulatedOnly: true;
  arrivalProven: false;
}>;

/**
 * Recording adapter for the LLP 0011 two-machine rehearsal.
 * Explicitly cannot launch any process or provider thread; a simulated pickup never counts as arrival.
 */
export class RecordingPickupAdapter {
  readonly #records: PickupRecord[] = [];

  attemptPickup(
    params: TargetPickupCheckInput & Readonly<{
      hub: ExecutionJournal;
      operation: string;
      installation: string;
    }>,
  ): Readonly<{ picked: boolean; op: Operation; record: PickupRecord }> {
    let observedRegistryPinned: boolean | null = null;
    const result = params.hub.pickup(params.operation, params.installation, (op) => {
      observedRegistryPinned = op.pin ? params.registry.isPinned(op.pin) : null;
      return inspectTargetPickup(op, params);
    });
    const record: PickupRecord = Object.freeze({
      operation: params.operation,
      installation: params.installation,
      expectedPin: result.op.pin ? Object.freeze({ ...result.op.pin }) : null,
      observedBinding: params.observedBinding ? Object.freeze({ ...params.observedBinding }) : null,
      registryPinned: observedRegistryPinned,
      picked: result.picked,
      state: result.op.state,
      reason: result.op.detail,
      launchesAttempted: 0,
      simulatedOnly: true,
      arrivalProven: false,
    });
    this.#records.push(record);
    return Object.freeze({ picked: result.picked, op: result.op, record });
  }

  records(): readonly PickupRecord[] {
    return Object.freeze([...this.#records]);
  }
}

export type AccountUsageRehearsalEvidence = Readonly<{
  authorityHost: string;
  workerHost: string;
  workerInstallation: string;
  secondDeviceId: string;
  taskId: string;
  bindingTrack: Readonly<{
    mismatchOperation: string;
    expectedPin: Reservation;
    observedChangedBinding: TargetBindingEvidence;
    mismatchPickup: PickupRecord;
    pinRetainedBeforeReconcile: boolean;
    reconciledState: Operation['state'];
    pinReleasedAfterReconcile: boolean;
    retiredSessionBlocked: boolean;
    matchedOperation: string;
    matchedPickup: PickupRecord;
    totalLaunchesAttempted: 0;
  }>;
  uploadTrack: Readonly<{
    droppedReplyDetected: boolean;
    droppedReplyUpstreamStatus: number | null;
    pendingAfterDrop: Readonly<{ usage: number; events: number }>;
    retryResult: UploadResult;
    pendingAfterRetry: Readonly<{ usage: number; events: number }>;
    reopenedWorkerOutbox: true;
  }>;
  offlineSecondDeviceTrack: Readonly<{
    workerOfflineDuringQuery: true;
    offlineReport: TaskMeterReport;
    hardCostBudgetWhileOffline: TaskBudgetDecision;
    subscriptionUsdBudgetDecision: TaskBudgetDecision;
    reconnectUploadResult: UploadResult;
    reconnectedReport: TaskMeterReport;
  }>;
}>;

/**
 * Executes the complete LLP 0011 "Account and usage" rehearsal track on disposable on-disk
 * SQLite fixtures and loopback authenticated HTTP with zero live data, credentials, or launches.
 */
export async function runAccountUsageRehearsal(
  options: { baseTimeMs?: number } = {},
): Promise<AccountUsageRehearsalEvidence> {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-usage-trial-'));
  let time = options.baseTimeMs ?? Date.UTC(2026, 11, 16, 18, 0, 0);
  const now = () => time;

  const authorityHost = 'm5-pro-1';
  const workerHost = 'm5-pro-2';
  const workerInstallation = 'inst-m5-pro-2';
  const secondDeviceId = 'device-second';
  const taskId = 'task-rehearsal-account-usage';
  const policyRevision = 'policy-rehearsal-v1';
  const defaults: Settings = {
    provider: 'anthropic',
    model: 'claude-opus-5-5-20261101',
    runtime: 'approval-required',
    policyRevision,
  };

  let authorityExecDb: DatabaseSync | undefined;
  let hubMeter: HubMeterStore | undefined;
  let workerMeter: LocalMeterJournal | undefined;
  let httpFixture: Awaited<ReturnType<typeof startUsageHttpFixture>> | undefined;
  let relay: Awaited<ReturnType<typeof startDropReplyRelay>> | undefined;

  try {
    // --- Phase 1: Changed target binding at pickup ---
    const execPath = join(dir, 'authority-execution.sqlite');
    const witnessPath = join(dir, 'authority-witness.sqlite');
    const hubMeterPath = join(dir, 'authority-meter.sqlite');
    const workerMeterPath = join(dir, 'worker-meter.sqlite');

    authorityExecDb = new DatabaseSync(execPath);
    const witness = new FixtureWitness(witnessPath);
    const hub = ExecutionJournal.create(authorityExecDb, witness);
    const registry = SubscriptionRegistry.create(authorityExecDb);

    const primaryBinding: Binding = {
      machine: workerHost,
      instance: 'alias-primary',
      subscription: 'sub-shared-primary',
      provider: 'anthropic',
    };
    const backupBinding: Binding = {
      machine: workerHost,
      instance: 'alias-backup',
      subscription: 'sub-backup-secondary',
      provider: 'anthropic',
    };

    registry.register({ id: 'sub-shared-primary', provider: 'anthropic', slots: 1 });
    registry.register({ id: 'sub-backup-secondary', provider: 'anthropic', slots: 1 });
    registry.bind(primaryBinding);
    registry.bind(backupBinding);
    registry.report({ ...primaryBinding, at: time, remaining: 80 }, time);
    registry.report({ ...backupBinding, at: time, remaining: 40 }, time);

    const readyInspect = (): Inspection => ({
      kind: 'ready',
      policyRevision,
      validUntil: Date.now() + 60_000,
      hostLimit: 2,
      outside: 0,
    });

    const firstStart: Start = {
      operation: 'op-rehearsal-mismatch',
      caller: 'canvas-rehearsal',
      task: taskId,
      repo: 'disposable-repo',
      host: workerHost,
      installation: workerInstallation,
      parentRun: null,
      session: 'sess-rehearsal-1',
      provider: null,
      model: null,
      runtime: null,
    };
    hub.register(firstStart, defaults);
    const reserved = hub.reserve(firstStart, readyInspect, (tx, req, settings) =>
      new SubscriptionRegistry(tx).reserveNew({
        machine: req.host,
        provider: settings.provider,
        session: req.session!,
        now: time,
        maxAgeMs: 60_000,
      }),
    );
    const expectedPin = reserved.pin!;

    const adapter = new RecordingPickupAdapter();
    // Fault 1: Change the worker's verified local target binding before pickup.
    const mismatchPickupResult = adapter.attemptPickup({
      hub,
      registry,
      operation: firstStart.operation,
      installation: workerInstallation,
      observedBinding: backupBinding,
      policyRevision,
      validUntil: Date.now() + 60_000,
      hostLimit: 2,
      outside: 0,
    });

    const pinRetainedBeforeReconcile = registry.isPinned(expectedPin);
    const reconciled = hub.reconcile(
      firstStart.operation,
      workerInstallation,
      'unused',
      'target-binding-changed',
      (tx, pin) => new SubscriptionRegistry(tx).release(pin),
    );
    const pinReleasedAfterReconcile = !registry.isPinned(expectedPin);
    const retiredSessionBlocked =
      registry.reserve({
        machine: workerHost,
        provider: 'anthropic',
        session: firstStart.session!,
        now: time,
        maxAgeMs: 60_000,
      }).kind === 'blocked';

    // Fresh start with matching verified target binding succeeds through the recording adapter.
    const secondStart: Start = {
      ...firstStart,
      operation: 'op-rehearsal-matched',
      session: 'sess-rehearsal-2',
    };
    hub.register(secondStart, defaults);
    hub.reserve(secondStart, readyInspect, (tx, req, settings) =>
      new SubscriptionRegistry(tx).reserveNew({
        machine: req.host,
        provider: settings.provider,
        session: req.session!,
        now: time,
        maxAgeMs: 60_000,
      }),
    );
    const matchedPickupResult = adapter.attemptPickup({
      hub,
      registry,
      operation: secondStart.operation,
      installation: workerInstallation,
      observedBinding: primaryBinding,
      policyRevision,
      validUntil: Date.now() + 60_000,
      hostLimit: 2,
      outside: 0,
    });

    // --- Phase 2: Loopback authenticated disposable usage upload with dropped reply ---
    hubMeter = HubMeterStore.open(hubMeterPath);
    workerMeter = LocalMeterJournal.open(workerMeterPath, workerInstallation);

    httpFixture = await startUsageHttpFixture(hubMeter, {
      workers: [workerInstallation],
      readers: [secondDeviceId],
      now,
    });
    const workerToken = httpFixture.workerCredentials.get(workerInstallation)!;
    const readerToken = httpFixture.readerCredentials.get(secondDeviceId)!;

    const attribution = {
      taskId,
      runId: 'run-rehearsal-1',
      attemptId: 'att-rehearsal-1',
      sessionId: secondStart.session!,
      workflowVersion: 'wf-rehearsal-v1',
      installation: workerInstallation,
    };

    // Streamed partial snapshot superseded by final snapshot (with raw transcript canary stripped).
    const partialOpus = extractUsageRecord({
      provider: 'anthropic',
      transcriptId: 'tx-rehearsal-1',
      messageId: 'msg-opus-1',
      model: 'claude-opus-5-5-20261101',
      observedAt: time + 1_000,
      streamSeq: 1,
      isFinal: false,
      attribution,
      usage: { input_tokens: 4_000, output_tokens: 500, cache_read_input_tokens: 2_000 },
      // Canary raw fields that must never survive extraction or leave the worker:
      prompt: 'DO_NOT_UPLOAD_RAW_PROMPT',
    } as Parameters<typeof extractUsageRecord>[0]);
    const finalOpus = extractUsageRecord({
      provider: 'anthropic',
      transcriptId: 'tx-rehearsal-1',
      messageId: 'msg-opus-1',
      model: 'claude-opus-5-5-20261101',
      observedAt: time + 2_000,
      streamSeq: 2,
      isFinal: true,
      attribution,
      usage: {
        input_tokens: 10_000,
        output_tokens: 2_000,
        cache_read_input_tokens: 5_000,
        cache_creation_input_tokens: 1_000,
      },
      prompt: 'DO_NOT_UPLOAD_RAW_PROMPT',
    } as Parameters<typeof extractUsageRecord>[0]);

    // Unpriced delegate model -> triggers unknown-price coverage gap.
    const unpricedCodex = extractUsageRecord({
      provider: 'openai',
      transcriptId: 'tx-rehearsal-delegate',
      messageId: 'msg-codex-1',
      model: 'gpt-6.3-astra',
      observedAt: time + 3_000,
      attribution: { ...attribution, delegateRole: 'researcher' },
      usage: { input_tokens: 8_000, output_tokens: 1_500, cached_input_tokens: 3_000 },
    });

    // Missing usage payload -> triggers missing-usage coverage gap.
    const missingUsage = extractUsageRecord({
      provider: 'anthropic',
      transcriptId: 'tx-rehearsal-1',
      messageId: 'msg-missing-1',
      model: 'claude-opus-5-5-20261101',
      observedAt: time + 4_000,
      attribution,
      usage: null,
    });

    workerMeter.recordUsage(partialOpus);
    workerMeter.recordUsage(finalOpus);
    workerMeter.recordUsage(unpricedCodex);
    workerMeter.recordUsage(missingUsage);
    workerMeter.recordEvent(
      normalizeSourceEvent({
        sourceEventId: 'evt-session-1',
        taskId,
        kind: 'session',
        at: time + 1_000,
        startedAt: time + 1_000,
        endedAt: time + 5_000,
        sessionId: secondStart.session!,
        runId: attribution.runId,
        workflowVersion: attribution.workflowVersion,
      }),
    );
    workerMeter.recordEvent(
      normalizeSourceEvent({
        sourceEventId: 'evt-attempt-1',
        taskId,
        kind: 'attempt',
        at: time + 1_000,
        startedAt: time + 1_000,
        sessionId: secondStart.session!,
        runId: attribution.runId,
        attemptId: attribution.attemptId,
        workflowVersion: attribution.workflowVersion,
        attemptStatus: 'unresolved',
      }),
    );

    // Fault 2: Drop the HTTP reply after the authenticated hub commits the batch.
    relay = await startDropReplyRelay(httpFixture.url, { dropNextPosts: 1 });
    const droppedClient = new UsageHttpClient(relay.url, workerInstallation, workerToken);
    let droppedReplyDetected = false;
    try {
      await workerMeter.uploadPending(droppedClient, { now });
    } catch {
      droppedReplyDetected = true;
    }
    const relayStats = relay.stats();
    const pendingAfterDropRaw = workerMeter.pending();
    const pendingAfterDrop = Object.freeze({
      usage: pendingAfterDropRaw.usage.length,
      events: pendingAfterDropRaw.events.length,
    });

    // Close and reopen worker SQLite outbox to prove durable retry after lost reply.
    workerMeter.close();
    workerMeter = LocalMeterJournal.open(workerMeterPath, workerInstallation);

    const directWorkerClient = new UsageHttpClient(httpFixture.url, workerInstallation, workerToken);
    time += 10_000;
    const retryResult = await workerMeter.uploadPending(directWorkerClient, { now });
    const pendingAfterRetryRaw = workerMeter.pending();
    const pendingAfterRetry = Object.freeze({
      usage: pendingAfterRetryRaw.usage.length,
      events: pendingAfterRetryRaw.events.length,
    });

    // --- Phase 3: Offline worker and second-device report with gaps ---
    // Worker records additional local usage while disconnected from the hub, then goes offline.
    time += 5_000;
    const offlineMessage = extractUsageRecord({
      provider: 'anthropic',
      transcriptId: 'tx-rehearsal-1',
      messageId: 'msg-offline-1',
      model: 'claude-haiku-5-5',
      observedAt: time,
      attribution,
      usage: { input_tokens: 6_000, output_tokens: 1_000, cache_read_input_tokens: 0 },
    });
    workerMeter.recordUsage(offlineMessage);
    // Authority marks the offline worker's unuploaded gap; worker closes and goes offline.
    hubMeter.recordOfflineGap({
      installation: workerInstallation,
      taskId,
      pendingRecords: 1,
      reason: 'worker-disconnected',
      observedAt: time,
    });
    workerMeter.close();
    workerMeter = undefined;

    // Second device queries the hub over authenticated loopback HTTP while worker is offline.
    const secondDeviceClient = new UsageReportClient(httpFixture.url, secondDeviceId, readerToken);
    const offlineReport = await secondDeviceClient.report(taskId);

    const hardCostBudgetWhileOffline = evaluateTaskBudget({
      policy: { cost: { limitUsd: 10, enforcement: 'hard', purpose: 'spend-limit' } },
      report: offlineReport,
      now: time,
    });
    const subscriptionUsdBudgetDecision = evaluateTaskBudget({
      policy: { cost: { limitUsd: 10, enforcement: 'advisory', purpose: 'subscription-capacity' } },
      report: offlineReport,
      now: time,
    });

    // Worker comes back online, reopens its SQLite outbox, and drains pending usage.
    workerMeter = LocalMeterJournal.open(workerMeterPath, workerInstallation);
    time += 5_000;
    const reconnectUploadResult = await workerMeter.uploadPending(directWorkerClient, { now });
    const reconnectedReport = await secondDeviceClient.report(taskId);

    return Object.freeze({
      authorityHost,
      workerHost,
      workerInstallation,
      secondDeviceId,
      taskId,
      bindingTrack: Object.freeze({
        mismatchOperation: firstStart.operation,
        expectedPin,
        observedChangedBinding: backupBinding,
        mismatchPickup: mismatchPickupResult.record,
        pinRetainedBeforeReconcile,
        reconciledState: reconciled.state,
        pinReleasedAfterReconcile,
        retiredSessionBlocked,
        matchedOperation: secondStart.operation,
        matchedPickup: matchedPickupResult.record,
        totalLaunchesAttempted: 0 as const,
      }),
      uploadTrack: Object.freeze({
        droppedReplyDetected,
        droppedReplyUpstreamStatus: relayStats.upstreamStatuses[0] ?? null,
        pendingAfterDrop,
        retryResult,
        pendingAfterRetry,
        reopenedWorkerOutbox: true as const,
      }),
      offlineSecondDeviceTrack: Object.freeze({
        workerOfflineDuringQuery: true as const,
        offlineReport,
        hardCostBudgetWhileOffline,
        subscriptionUsdBudgetDecision,
        reconnectUploadResult,
        reconnectedReport,
      }),
    });
  } finally {
    if (relay) await relay.close();
    if (httpFixture) await httpFixture.close();
    workerMeter?.close();
    hubMeter?.close();
    authorityExecDb?.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
