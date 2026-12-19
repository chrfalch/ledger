import { closeSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const fields = [
  'operationId', 'taskId', 'sessionId', 'target', 'model', 'provider',
  'runtimeMode', 'reasoningEffort', 'providerInstance', 'subscriptionId', 'projectId', 'firstMessageDigest',
] as const;
const bindingFields = ['clientRequestId', 'environmentId', 'projectRoot', 'callerId'] as const;
type Binding = Readonly<Record<typeof bindingFields[number], string>>;
export type LaunchRequest = Readonly<Record<typeof fields[number], string> & { binding?: Binding }>;
export type LaunchReceipt = Readonly<{ request: LaunchRequest; threadId: string; runId: string }>;
export interface ArrivalAdapter {
  supports(request: LaunchRequest): boolean;
  resolve(request: LaunchRequest): Pick<LaunchReceipt, 'threadId' | 'runId'> | undefined;
}
type Arrival = { status: 'arrived'; receipt: LaunchReceipt };
type Recovery = { status: 'uncertain'; request: LaunchRequest } | Arrival;
type Pickup = { status: 'launch'; request: LaunchRequest } | Recovery;

function check(value: string) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') ||
      Buffer.from(value).toString() !== value) throw new Error('Invalid launch field');
  return value;
}

function checkedFields<K extends string>(keys: readonly K[], input: Readonly<Record<K, string>>) {
  return Object.freeze(Object.fromEntries(keys.map(key => [key, check(input[key])])) as Record<K, string>);
}

function snapshot(input: LaunchRequest, target: string): LaunchRequest {
  const copy = checkedFields(fields, input);
  if (copy.target !== target) throw new Error('Wrong installation');
  if (!/^[a-f0-9]{64}$/.test(copy.firstMessageDigest)) throw new Error('Expected SHA-256 digest');
  const binding = input.binding;
  if (binding === undefined) return copy;
  return Object.freeze({ ...copy, binding: checkedFields(bindingFields, binding) });
}

function openJournal(path: string, target: string) {
  let fresh = path === ':memory:';
  if (!fresh) {
    try {
      closeSync(openSync(path, 'wx', 0o600));
      fresh = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const reader = new DatabaseSync(path, { readOnly: true });
      try {
        if (reader.prepare('SELECT target FROM arrival_fixture_v2').get()?.target !== target)
          throw new Error('Wrong journal installation');
      } finally { reader.close(); }
    }
  }
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL');
    if (fresh) {
      db.exec(`BEGIN IMMEDIATE;
        CREATE TABLE arrival_fixture_v2 (target TEXT PRIMARY KEY) STRICT;
        CREATE TABLE pickups (
          operation TEXT PRIMARY KEY, session TEXT UNIQUE NOT NULL, request TEXT NOT NULL,
          thread TEXT UNIQUE, run TEXT UNIQUE, CHECK ((thread IS NULL) = (run IS NULL))
        ) STRICT;
        CREATE UNIQUE INDEX adapter_request ON pickups(json_extract(request, '$.binding.clientRequestId'));`);
      db.prepare('INSERT INTO arrival_fixture_v2 VALUES (?)').run(target);
      db.exec('COMMIT');
    }
    return db;
  } catch (error) { db.close(); throw error; }
}

// Disposable worker fixture. The trusted adapter verifies actual launch provenance,
// effective settings and arrival against independent evidence for this exact receipt.
export class ArrivalJournal {
  readonly #db: DatabaseSync;
  constructor(path: string, private readonly target: string,
    private readonly verifier: ArrivalAdapter | ((receipt: LaunchReceipt) => boolean)) {
    this.#db = openJournal(path, check(target));
  }

  close() { this.#db.close(); }

  pickup(input: LaunchRequest): Pickup {
    const request = snapshot(input, this.target);
    const encoded = JSON.stringify(request);
    const supported = typeof this.verifier === 'function'
      ? request.binding === undefined
      : this.verifier.supports(request);
    if (supported !== true) {
      // Losing a capability after restart must not hide an earlier attempt.
      const previous = this.#read(request.operationId, encoded);
      if (!previous) throw new Error('Unsupported launch');
      return previous;
    }
    // Commit before returning the sole launch permit. A crash even before the
    // adapter call leaves uncertainty. No timeout reissues that permit.
    const { changes } = this.#db.prepare(`INSERT INTO pickups(operation, session, request)
      VALUES (?, ?, ?) ON CONFLICT(operation) DO NOTHING`)
      .run(request.operationId, request.sessionId, encoded);
    if (changes) return { status: 'launch', request };
    return this.#read(request.operationId, encoded)!;
  }

  #read(operationId: string, expected?: string): Recovery | undefined {
    const row = this.#db.prepare('SELECT * FROM pickups WHERE operation=?').get(check(operationId));
    if (!row) return;
    if (expected !== undefined && row.request !== expected) throw new Error('Operation conflict');
    const request = snapshot(JSON.parse(row.request as string), this.target);
    if (request.operationId !== operationId || JSON.stringify(request) !== row.request)
      throw new Error('Invalid journal request');
    if (row.thread === null) return { status: 'uncertain', request };
    return { status: 'arrived', receipt: { request, threadId: row.thread as string, runId: row.run as string } };
  }

  // Read only the saved attempt. Recovery never acquires a launch permit.
  recover(operationId: string): Recovery {
    const previous = this.#read(operationId);
    if (!previous) throw new Error('Unknown operation');
    if (previous.status === 'arrived' || typeof this.verifier === 'function') return previous;
    const { request } = previous;
    const match = this.verifier.resolve(request);
    if (!match) return previous;
    return this.#record(Object.freeze({ request, threadId: check(match.threadId), runId: check(match.runId) }));
  }

  reconcile(input: LaunchReceipt): Arrival {
    const request = snapshot(input.request, this.target);
    const receipt = Object.freeze({ request, threadId: check(input.threadId), runId: check(input.runId) });
    // An arrival claim must never choose which remote key to query.
    if (!this.#read(request.operationId, JSON.stringify(request))) throw new Error('Unknown operation');
    if (typeof this.verifier === 'function') {
      if (request.binding || this.verifier(receipt) !== true) throw new Error('Unverified arrival');
    } else {
      const match = this.verifier.resolve(request);
      if (!match || match.threadId !== receipt.threadId || match.runId !== receipt.runId)
        throw new Error('Unverified arrival');
    }
    return this.#record(receipt);
  }

  #record(receipt: LaunchReceipt): Arrival {
    const { request } = receipt;
    const encoded = JSON.stringify(request);
    const { changes } = this.#db.prepare(`UPDATE pickups SET thread=?, run=?
      WHERE operation=? AND request=? AND thread IS NULL`)
      .run(receipt.threadId, receipt.runId, request.operationId, encoded);
    if (!changes && !this.#db.prepare(`SELECT 1 FROM pickups
      WHERE operation=? AND request=? AND thread=? AND run=?`)
      .get(request.operationId, encoded, receipt.threadId, receipt.runId))
      throw new Error('Unknown or conflicting arrival');
    return { status: 'arrived', receipt };
  }
}
