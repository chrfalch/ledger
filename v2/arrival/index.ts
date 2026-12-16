import { closeSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const fields = [
  'operationId', 'taskId', 'sessionId', 'target', 'model', 'provider',
  'runtimeMode', 'reasoningEffort', 'providerInstance', 'subscriptionId', 'projectId', 'firstMessageDigest',
] as const;
export type LaunchRequest = Readonly<Record<typeof fields[number], string>>;
export type LaunchReceipt = Readonly<{ request: LaunchRequest; threadId: string; runId: string }>;
type Arrival = { status: 'arrived'; receipt: LaunchReceipt };
type Pickup = { status: 'launch' | 'uncertain'; request: LaunchRequest } | Arrival;

function check(value: string) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') ||
      Buffer.from(value).toString() !== value) throw new Error('Invalid launch field');
  return value;
}

function snapshot(input: LaunchRequest, target: string): LaunchRequest {
  const copy = Object.fromEntries(fields.map(key => [key, check(input[key])])) as LaunchRequest;
  if (copy.target !== target) throw new Error('Wrong installation');
  if (!/^[a-f0-9]{64}$/.test(copy.firstMessageDigest)) throw new Error('Expected SHA-256 digest');
  return Object.freeze(copy);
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
        if (reader.prepare('SELECT target FROM arrival_fixture_v1').get()?.target !== target)
          throw new Error('Wrong journal installation');
      } finally { reader.close(); }
    }
  }
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL');
    if (fresh) {
      db.exec(`BEGIN IMMEDIATE;
        CREATE TABLE arrival_fixture_v1 (target TEXT PRIMARY KEY) STRICT;
        CREATE TABLE pickups (
          operation TEXT PRIMARY KEY, session TEXT UNIQUE NOT NULL, request TEXT NOT NULL,
          thread TEXT UNIQUE, run TEXT UNIQUE, CHECK ((thread IS NULL) = (run IS NULL))
        ) STRICT;`);
      db.prepare('INSERT INTO arrival_fixture_v1 VALUES (?)').run(target);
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
    private readonly verify: (receipt: LaunchReceipt) => boolean) {
    this.#db = openJournal(path, check(target));
  }

  close() { this.#db.close(); }

  pickup(input: LaunchRequest): Pickup {
    const request = snapshot(input, this.target);
    const encoded = JSON.stringify(request);
    // Commit before returning the sole launch permit. A crash even before the
    // adapter call leaves uncertainty. No timeout reissues that permit.
    const { changes } = this.#db.prepare(`INSERT INTO pickups(operation, session, request)
      VALUES (?, ?, ?) ON CONFLICT(operation) DO NOTHING`)
      .run(request.operationId, request.sessionId, encoded);
    if (changes) return { status: 'launch', request };
    const previous = this.#db.prepare('SELECT * FROM pickups WHERE operation=?').get(request.operationId);
    if (previous?.request !== encoded) throw new Error('Operation conflict');
    if (previous.thread === null) return { status: 'uncertain', request };
    return { status: 'arrived', receipt: {
      request, threadId: previous.thread as string, runId: previous.run as string,
    } };
  }

  reconcile(input: LaunchReceipt): Arrival {
    const request = snapshot(input.request, this.target);
    const receipt = Object.freeze({ request, threadId: check(input.threadId), runId: check(input.runId) });
    if (this.verify(receipt) !== true) throw new Error('Unverified arrival');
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
