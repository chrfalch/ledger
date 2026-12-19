import { closeSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { ArrivalJournal, type LaunchReceipt, type LaunchRequest } from '../arrival/index.js';
import { T3ArrivalVerifier } from '../arrival/t3.js';
import {
  ExecutionJournal,
  FixtureWitness,
  type Inspection,
  type Operation,
  type Settings,
  type Start,
} from '../execution/journal.js';
import { SubscriptionRegistry } from '../subscriptions/index.js';
import { RecordingAdapter, type AcceptOptions } from './adapter.js';

export interface TrialPaths {
  hub: string;
  witness: string;
  worker: string;
  adapter: string;
}

export interface ArrivalEvidence {
  readonly operationId: string;
  readonly taskId: string;
  readonly sessionId: string;
  readonly installation: string;
  readonly clientRequestId: string;
  readonly environmentId: string;
  readonly threadId: string;
  readonly runId: string;
  readonly receiptId: string;
  readonly verifiedBy: Readonly<{ creationKey: true; runtimeKey: true }>;
}

export type ArrivalResult = {
  status: 'arrived';
  operation: Operation;
  receipt: LaunchReceipt;
  evidence: ArrivalEvidence;
};

export type PickupOutcome =
  | ArrivalResult
  | { status: 'uncertain'; operation: Operation; request?: LaunchRequest; reason: string }
  | { status: 'deferred'; operation: Operation; reason: string }
  | { status: 'not-queued'; operation: Operation; reason: string };

export type RecoveryOutcome =
  | ArrivalResult
  | { status: 'uncertain'; operation: Operation; request?: LaunchRequest; reason: string }
  | { status: 'queued'; operation: Operation }
  | { status: 'not-active'; operation: Operation };

type Inspect = (operation: Operation) => Inspection;

export interface BuildLaunchRequestInput {
  projectId: string;
  reasoningEffort: string;
  firstMessageDigest: string;
  binding: {
    clientRequestId: string;
    environmentId: string;
    projectRoot: string;
  };
  sessionId?: string;
  providerInstance?: string;
  subscriptionId?: string;
}

function buildEvidence(op: Operation, receipt: LaunchReceipt): ArrivalEvidence {
  const binding = receipt.request.binding;
  if (!binding) throw new Error('Missing launch binding');
  return Object.freeze({
    operationId: op.start.operation,
    taskId: op.start.task,
    sessionId: receipt.request.sessionId,
    installation: op.start.installation,
    clientRequestId: binding.clientRequestId,
    environmentId: binding.environmentId,
    threadId: receipt.threadId,
    runId: receipt.runId,
    receiptId: `${binding.clientRequestId}:${receipt.threadId}:${receipt.runId}`,
    verifiedBy: Object.freeze({ creationKey: true as const, runtimeKey: true as const }),
  });
}

function assertRequestMatchesOperation(request: LaunchRequest, op: Operation) {
  const binding = request.binding;
  if (!binding) throw new Error('Unsupported launch');
  if (
    request.operationId !== op.start.operation ||
    request.taskId !== op.start.task ||
    request.target !== op.start.installation ||
    binding.callerId !== op.start.caller ||
    request.provider !== op.settings.provider ||
    request.model !== op.settings.model ||
    request.runtimeMode !== op.settings.runtime
  ) {
    throw new Error('Launch request conflicts with hub operation');
  }
  if (op.start.session !== null && request.sessionId !== op.start.session) {
    throw new Error('Launch request conflicts with hub operation');
  }
  if (op.pin !== null && (
    request.providerInstance !== op.pin.instance ||
    request.subscriptionId !== op.pin.subscription ||
    request.provider !== op.pin.provider
  )) {
    throw new Error('Launch request conflicts with hub operation');
  }
}

export function buildLaunchRequest(op: Operation, extra: BuildLaunchRequestInput): LaunchRequest {
  const sessionId = op.start.session ?? extra.sessionId;
  const providerInstance = op.pin?.instance ?? extra.providerInstance;
  const subscriptionId = op.pin?.subscription ?? extra.subscriptionId;
  if (!sessionId || !providerInstance || !subscriptionId) {
    throw new Error('Missing session or subscription binding for launch request');
  }
  return Object.freeze({
    operationId: op.start.operation,
    taskId: op.start.task,
    sessionId,
    target: op.start.installation,
    provider: op.settings.provider,
    model: op.settings.model,
    runtimeMode: op.settings.runtime,
    reasoningEffort: extra.reasoningEffort,
    providerInstance,
    subscriptionId,
    projectId: extra.projectId,
    firstMessageDigest: extra.firstMessageDigest,
    binding: Object.freeze({
      clientRequestId: extra.binding.clientRequestId,
      environmentId: extra.binding.environmentId,
      projectRoot: extra.binding.projectRoot,
      callerId: op.start.caller,
    }),
  });
}

// Rehearsal coordinator for the LLP 0011 interrupted pickup track.
// Combines hub ExecutionJournal (+ FixtureWitness & SubscriptionRegistry),
// worker ArrivalJournal (+ T3ArrivalVerifier), and the durable RecordingAdapter.
export class PickupTrial {
  readonly #hubDb: DatabaseSync;
  readonly #verifier: T3ArrivalVerifier;
  readonly #inspector: ArrivalJournal;

  readonly installation: string;
  readonly hub: ExecutionJournal;
  readonly witness: FixtureWitness;
  readonly subscriptions: SubscriptionRegistry;
  readonly worker: ArrivalJournal;
  readonly adapter: RecordingAdapter | null;

  private constructor(parts: {
    installation: string;
    hubDb: DatabaseSync;
    hub: ExecutionJournal;
    witness: FixtureWitness;
    subscriptions: SubscriptionRegistry;
    verifier: T3ArrivalVerifier;
    worker: ArrivalJournal;
    inspector: ArrivalJournal;
    adapter: RecordingAdapter | null;
  }) {
    this.installation = parts.installation;
    this.#hubDb = parts.hubDb;
    this.hub = parts.hub;
    this.witness = parts.witness;
    this.subscriptions = parts.subscriptions;
    this.#verifier = parts.verifier;
    this.worker = parts.worker;
    this.#inspector = parts.inspector;
    this.adapter = parts.adapter;
  }

  static create(paths: TrialPaths, installation: string) {
    let hubDb: DatabaseSync | undefined;
    let adapter: RecordingAdapter | undefined;
    let worker: ArrivalJournal | undefined;
    let inspector: ArrivalJournal | undefined;
    try {
      closeSync(openSync(paths.hub, 'wx', 0o600));
      hubDb = new DatabaseSync(paths.hub);
      const witness = new FixtureWitness(paths.witness);
      const hub = ExecutionJournal.create(hubDb, witness);
      const subscriptions = SubscriptionRegistry.create(hubDb);
      adapter = RecordingAdapter.create(paths.adapter);
      const verifier = new T3ArrivalVerifier(adapter.authorities());
      worker = new ArrivalJournal(paths.worker, installation, verifier);
      inspector = new ArrivalJournal(paths.worker, installation, new T3ArrivalVerifier());
      return new PickupTrial({
        installation, hubDb, hub, witness, subscriptions, verifier, worker, inspector, adapter,
      });
    } catch (error) {
      inspector?.close();
      worker?.close();
      adapter?.close();
      if (hubDb?.isOpen) hubDb.close();
      throw error;
    }
  }

  static open(paths: TrialPaths, installation: string, options: { offline?: boolean } = {}) {
    let hubDb: DatabaseSync | undefined;
    let adapter: RecordingAdapter | null = null;
    let worker: ArrivalJournal | undefined;
    let inspector: ArrivalJournal | undefined;
    try {
      hubDb = new DatabaseSync(paths.hub);
      const witness = new FixtureWitness(paths.witness);
      const hub = ExecutionJournal.open(hubDb, witness);
      const subscriptions = new SubscriptionRegistry(hubDb);
      if (!options.offline) {
        adapter = RecordingAdapter.open(paths.adapter);
      }
      const verifier = adapter ? new T3ArrivalVerifier(adapter.authorities()) : new T3ArrivalVerifier();
      worker = new ArrivalJournal(paths.worker, installation, verifier);
      inspector = new ArrivalJournal(paths.worker, installation, new T3ArrivalVerifier());
      return new PickupTrial({
        installation, hubDb, hub, witness, subscriptions, verifier, worker, inspector, adapter,
      });
    } catch (error) {
      inspector?.close();
      worker?.close();
      adapter?.close();
      if (hubDb?.isOpen) hubDb.close();
      throw error;
    }
  }

  close() {
    try { this.#inspector.close(); } catch { /* already closed */ }
    try { this.worker.close(); } catch { /* already closed */ }
    try { this.adapter?.close(); } catch { /* already closed */ }
    if (this.#hubDb.isOpen) this.#hubDb.close();
  }

  register(start: Start, defaults: Settings) {
    return this.hub.register(start, defaults);
  }

  reserve(start: Start, inspect: Inspect, subscription?: { now: number; maxAgeMs: number }) {
    if (start.session !== null) {
      if (!subscription) throw new Error('Subscription reservation clock required');
      return this.hub.reserve(start, inspect, (tx, request, settings) =>
        new SubscriptionRegistry(tx).reserveNew({
          session: request.session!,
          machine: request.host,
          provider: settings.provider,
          now: subscription.now,
          maxAgeMs: subscription.maxAgeMs,
        }));
    }
    return this.hub.reserve(start, inspect);
  }

  #inspectWorkerPickup(request: LaunchRequest) {
    try {
      const prior = this.#inspector.pickup(request);
      if (prior.status === 'launch') throw new Error('Unexpected launch permit from offline inspector');
      return prior;
    } catch (error) {
      if (error instanceof Error && error.message === 'Unsupported launch') return undefined;
      throw error;
    }
  }

  #inspectWorkerState(operationId: string) {
    try {
      return this.#inspector.recover(operationId);
    } catch (error) {
      if (error instanceof Error && error.message === 'Unknown operation') return undefined;
      throw error;
    }
  }

  pickup(request: LaunchRequest, inspect: Inspect, acceptOptions?: AcceptOptions): PickupOutcome {
    if (!request.binding) throw new Error('Unsupported launch');
    if (request.target !== this.installation) throw new Error('Wrong installation');
    const op = this.hub.status(request.operationId, request.binding.callerId);
    assertRequestMatchesOperation(request, op);

    // Check existing worker record without inserting or issuing a launch permit.
    // Any changed request field conflicts here before touching the hub or adapter.
    const existing = this.#inspectWorkerPickup(request);
    if (existing?.status === 'arrived') {
      return { status: 'arrived', operation: op, receipt: existing.receipt, evidence: buildEvidence(op, existing.receipt) };
    }
    if (existing?.status === 'uncertain') {
      return { status: 'uncertain', operation: op, request: existing.request, reason: 'Prior pickup awaits verified arrival' };
    }

    if (op.state === 'uncertain') {
      // Hub already crossed the effect boundary while no worker pickup exists on disk.
      // Never issue a new launch permit or invoke the adapter.
      return { status: 'uncertain', operation: op, reason: 'Hub pickup uncertain without local worker record' };
    }
    if (op.state !== 'queued') {
      return { status: 'not-queued', operation: op, reason: `Operation is ${op.state}` };
    }
    if (!this.adapter || !this.#verifier.supports(request)) {
      throw new Error('Unsupported launch');
    }

    const picked = this.hub.pickup(op.start.operation, this.installation, inspect);
    if (!picked.picked) {
      if (picked.op.state === 'queued') {
        return { status: 'deferred', operation: picked.op, reason: picked.op.detail ?? 'Pickup deferred' };
      }
      return { status: 'uncertain', operation: picked.op, reason: 'Operation already picked up' };
    }

    const permit = this.worker.pickup(request);
    if (permit.status === 'arrived') {
      return { status: 'arrived', operation: picked.op, receipt: permit.receipt, evidence: buildEvidence(picked.op, permit.receipt) };
    }
    if (permit.status === 'uncertain') {
      return { status: 'uncertain', operation: picked.op, request: permit.request, reason: 'Prior pickup awaits verified arrival' };
    }

    // Sole launch permit: invoke the synthetic recording adapter exactly once.
    const accepted = this.adapter.accept(permit.request, acceptOptions);
    try {
      const arrived = this.worker.reconcile({
        request: permit.request,
        threadId: accepted.threadId,
        runId: accepted.runId,
      });
      return { status: 'arrived', operation: picked.op, receipt: arrived.receipt, evidence: buildEvidence(picked.op, arrived.receipt) };
    } catch (error) {
      if (error instanceof Error && error.message === 'Unverified arrival') {
        return { status: 'uncertain', operation: picked.op, request: permit.request, reason: 'Arrival evidence unverified' };
      }
      throw error;
    }
  }

  recover(operationId: string, caller: string): RecoveryOutcome {
    const op = this.hub.status(operationId, caller);
    if (op.start.installation !== this.installation) throw new Error('Wrong installation');
    if (op.state === 'queued') return { status: 'queued', operation: op };
    if (op.state !== 'uncertain' && op.state !== 'finished') {
      return { status: 'not-active', operation: op };
    }
    let recovered: ReturnType<ArrivalJournal['recover']>;
    try {
      recovered = this.worker.recover(operationId);
    } catch (error) {
      if (error instanceof Error && error.message === 'Unknown operation') {
        return { status: 'uncertain', operation: op, reason: 'Hub pickup uncertain without local worker record' };
      }
      throw error;
    }
    if (recovered.status === 'arrived') {
      assertRequestMatchesOperation(recovered.receipt.request, op);
      return {
        status: 'arrived',
        operation: op,
        receipt: recovered.receipt,
        evidence: buildEvidence(op, recovered.receipt),
      };
    }
    return { status: 'uncertain', operation: op, request: recovered.request, reason: 'Provenance inconclusive' };
  }

  reconcileReceipt(receipt: LaunchReceipt): ArrivalResult {
    if (!receipt.request.binding) throw new Error('Unsupported launch');
    if (receipt.request.target !== this.installation) throw new Error('Wrong installation');
    const op = this.hub.status(receipt.request.operationId, receipt.request.binding.callerId);
    assertRequestMatchesOperation(receipt.request, op);
    const arrived = this.worker.reconcile(receipt);
    return { status: 'arrived', operation: op, receipt: arrived.receipt, evidence: buildEvidence(op, arrived.receipt) };
  }

  complete(operationId: string, caller: string): Operation {
    const op = this.hub.status(operationId, caller);
    if (op.start.installation !== this.installation) throw new Error('Wrong installation');
    const workerState = this.#inspectWorkerState(operationId);
    if (!workerState || workerState.status !== 'arrived') {
      throw new Error('Cannot complete unverified pickup');
    }
    const evidence = buildEvidence(op, workerState.receipt);
    return this.hub.reconcile(
      operationId,
      this.installation,
      'finished',
      `arrived:${evidence.receiptId}`,
      (tx, pin) => new SubscriptionRegistry(tx).release(pin),
    );
  }

  cancelBeforePickup(operationId: string, caller: string, reason: string): Operation {
    const op = this.hub.status(operationId, caller);
    if (op.start.installation !== this.installation) throw new Error('Wrong installation');
    if (op.state !== 'queued') throw new Error('Cannot cancel after pickup');
    if (this.#inspectWorkerState(operationId) !== undefined) {
      throw new Error('Cannot cancel recorded pickup');
    }
    return this.hub.reconcile(
      operationId,
      this.installation,
      'unused',
      reason,
      (tx, pin) => new SubscriptionRegistry(tx).release(pin),
    );
  }
}
