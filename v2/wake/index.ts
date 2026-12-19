import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { closeSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';

export type Binding = Readonly<{
  runId: string;
  revision: number;
  installation: string;
  environment: string;
  threadId: string;
  generation: number;
}>;

export type Question = Readonly<{
  target: Binding;
  requestId: string;
  questionId: string;
  offerDigest: string;
}>;

export type Decision = Readonly<{ question: Question; decisionId: string; digest: string }>;
export type Notification = Readonly<{
  kind: 'parent.resume';
  operationId: string;
  deliveryId: string;
  target: Binding;
  mode: 'queue';
}>;
export type Consumption = Readonly<{ kind: 'answer.consumed'; decision: Decision }>;
export type Acceptance = Readonly<{ kind: 'wake.accepted'; notification: Notification }>;

// Trusted fixture ports only. Both writes must atomically check the target.
// Lookup results represent independent durable receiver evidence, never prompt text.
export interface Adapter {
  inspect(runId: string): { target: Binding; pending: readonly Question[] };
  queueOnly?: {
    enqueue(notification: Notification): void;
    accepted(deliveryId: string): Acceptance | undefined;
  };
  exactAnswer?: {
    respond(decision: Decision, bytes: Buffer): void;
    consumed(decisionId: string): Consumption | undefined;
  };
}

function id(value: string) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') ||
      Buffer.from(value).toString() !== value) throw new Error('Invalid identifier');
  return value;
}

function binding(value: Binding): Binding {
  const { runId, revision, installation, environment, threadId, generation } = value;
  if (!Number.isSafeInteger(revision) || revision < 0 ||
      !Number.isSafeInteger(generation) || generation < 1) throw new Error('Invalid revision or generation');
  return Object.freeze({ runId: id(runId), revision, installation: id(installation),
    environment: id(environment), threadId: id(threadId), generation });
}

function question(value: Question): Question {
  if (!/^[0-9a-f]{64}$/.test(id(value.offerDigest))) throw new Error('Invalid offer digest');
  return Object.freeze({ target: binding(value.target), requestId: id(value.requestId),
    questionId: id(value.questionId), offerDigest: value.offerDigest });
}

function open(path: string) {
  let fresh = path === ':memory:';
  if (!fresh) {
    try {
      closeSync(openSync(path, 'wx', 0o600));
      fresh = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const reader = new DatabaseSync(path, { readOnly: true });
      try { reader.prepare('SELECT 1 FROM wake_fixture_v1').get(); }
      finally { reader.close(); }
    }
  }
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON');
    if (fresh) db.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE wake_fixture_v1 (
        operation TEXT PRIMARY KEY, original TEXT NOT NULL, target TEXT NOT NULL,
        result TEXT
      ) STRICT;
      CREATE TABLE notifications (
        delivery TEXT PRIMARY KEY, operation TEXT NOT NULL REFERENCES wake_fixture_v1,
        target TEXT NOT NULL, retry_at INTEGER NOT NULL, accepted INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE INDEX by_operation ON notifications(operation);
      CREATE TABLE answers (
        decision TEXT PRIMARY KEY, slot TEXT UNIQUE NOT NULL, request TEXT UNIQUE NOT NULL,
        intent TEXT NOT NULL, sealed BLOB, attempted INTEGER NOT NULL DEFAULT 0,
        receipt TEXT, CHECK((sealed IS NOT NULL AND receipt IS NULL)
          OR (sealed IS NULL AND receipt IS NOT NULL AND attempted=1))
      ) STRICT;
      COMMIT;`);
    return db;
  } catch (error) { db.close(); throw error; }
}

function seal(key: Buffer, intent: string, bytes: Buffer) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(intent));
  return Buffer.concat([nonce, cipher.update(bytes), cipher.final(), cipher.getAuthTag()]);
}

function unseal(key: Buffer, intent: string, sealed: Uint8Array) {
  const cipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, 12));
  cipher.setAAD(Buffer.from(intent));
  cipher.setAuthTag(sealed.subarray(-16));
  return Buffer.concat([cipher.update(sealed.subarray(12, -16)), cipher.final()]);
}

// Synthetic hub and worker share a single SQLite journal. External writes always
// happen AFTER commit. Only the two fixture ports above can perform them.
export class WakeJournal {
  readonly #db: DatabaseSync;
  readonly #key: Buffer;

  constructor(path: string, key: Buffer, private readonly adapter: Adapter,
    private readonly now: () => number = Date.now) {
    if (key.length !== 32) throw new Error('Expected a 256-bit fixture key');
    this.#key = Buffer.from(key);
    this.#db = open(path);
  }

  close() { this.#db.close(); this.#key.fill(0); }

  #transaction<T>(work: () => T) {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  outstanding() {
    return {
      wakes: this.#db.prepare('SELECT operation FROM wake_fixture_v1 WHERE result IS NULL')
        .all().map(row => row.operation as string),
      answers: this.#db.prepare('SELECT decision FROM answers WHERE sealed IS NOT NULL')
        .all().map(row => row.decision as string),
    };
  }

  #inspect(target: Binding) {
    const observed = this.adapter.inspect(target.runId);
    if (!isDeepStrictEqual(observed.target, target)) throw new Error('Stale session or revision');
    return observed.pending;
  }

  #blocked(target: Binding) {
    // A missing adapter request does not clear an accepted or uncertain answer.
    return this.#inspect(target).length > 0 || !!this.#db.prepare(`SELECT 1 FROM answers
      WHERE sealed IS NOT NULL AND json_extract(intent, '$.question.target.runId')=?`).get(target.runId);
  }

  record(operationId: string, input: Binding) {
    const encoded = JSON.stringify(binding(input));
    const { changes } = this.#db.prepare(`INSERT INTO wake_fixture_v1(operation,original,target)
      VALUES (?,?,?) ON CONFLICT(operation) DO NOTHING`).run(id(operationId), encoded, encoded);
    if (!changes && this.#wake(operationId).original !== encoded) throw new Error('Wake conflict');
  }

  #wake(operationId: string) {
    const row = this.#db.prepare('SELECT * FROM wake_fixture_v1 WHERE operation=?').get(id(operationId));
    if (!row) throw new Error('Unknown wake');
    return { original: row.original, target: binding(JSON.parse(row.target as string)),
      result: row.result as string | null };
  }

  #attempts(operationId: string) {
    return this.#db.prepare(`SELECT * FROM notifications WHERE operation=? ORDER BY rowid`)
      .all(operationId).map(row => ({
        notification: Object.freeze({ kind: 'parent.resume', operationId, mode: 'queue',
          deliveryId: row.delivery as string, target: binding(JSON.parse(row.target as string)) } as const),
        accepted: row.accepted === 1, retryAt: row.retry_at as number,
      }));
  }

  #reconcile(operationId: string) {
    for (const { notification, accepted } of this.#attempts(operationId)) {
      if (accepted) continue;
      const receipt = this.adapter.queueOnly?.accepted(notification.deliveryId);
      if (!receipt) continue;
      if (!isDeepStrictEqual(receipt, { kind: 'wake.accepted', notification }))
        throw new Error('Conflicting queue receipt');
      this.#db.prepare('UPDATE notifications SET accepted=1 WHERE delivery=?').run(notification.deliveryId);
    }
  }

  status(operationId: string) {
    const { result, target } = this.#wake(operationId);
    return { result, target, attempts: this.#attempts(operationId) };
  }

  notify(operationId: string) {
    const queue = this.adapter.queueOnly;
    const pickup = this.#transaction(() => {
      const { target, result } = this.#wake(operationId);
      if (result !== null) return 'processed';
      this.#reconcile(operationId);
      if (this.#blocked(target)) return 'question-pending';
      if (!queue) return 'unsupported';
      const attempts = this.#attempts(operationId)
        .filter(a => a.notification.target.generation === target.generation);
      const last = attempts.at(-1);
      const now = this.now();
      if (last && now < last.retryAt) return last.accepted ? 'accepted' : 'unresolved';
      const delay = Math.min(300_000, 30_000 * 2 ** attempts.length);
      const deliveryId = randomUUID();
      this.#db.prepare(`INSERT INTO notifications(delivery,operation,target,retry_at)
        VALUES (?,?,?,?)`).run(deliveryId, operationId, JSON.stringify(target), now + delay);
      return Object.freeze({ kind: 'parent.resume', mode: 'queue', operationId, deliveryId, target } as const);
    });
    if (typeof pickup === 'string') return pickup;
    queue!.enqueue(pickup);
    this.#reconcile(operationId);
    return this.#attempts(operationId).find(a => a.notification.deliveryId === pickup.deliveryId)!
      .accepted ? 'accepted' : 'unresolved';
  }

  // Manual resume and all delivery generations meet here. The synchronous,
  // side-effect-free readiness calculation and its result share one claim.
  process(operationId: string, caller: Binding, readiness: () => string) {
    return this.#transaction(() => {
      const { target, result } = this.#wake(operationId);
      if (!isDeepStrictEqual(target, binding(caller))) throw new Error('Wrong parent');
      if (this.#blocked(target)) throw new Error('Question pending');
      if (result !== null) return result;
      const decision = id(readiness());
      this.#db.prepare('UPDATE wake_fixture_v1 SET result=? WHERE operation=?').run(decision, operationId);
      return decision;
    });
  }

  rebind(operationId: string, successor: Binding) {
    this.#transaction(() => {
      const { target, result } = this.#wake(operationId);
      const next = binding(successor);
      if (result !== null || next.runId !== target.runId || next.revision !== target.revision ||
          next.generation <= target.generation) throw new Error('Invalid successor');
      if (this.#blocked(next)) throw new Error('Question pending');
      this.#reconcile(operationId);
      if (this.#attempts(operationId).some(a => !a.accepted)) throw new Error('Unresolved delivery');
      this.#db.prepare('UPDATE wake_fixture_v1 SET target=? WHERE operation=?')
        .run(JSON.stringify(next), operationId);
    });
  }

  #pending(expected: Question) {
    const matches = this.#inspect(expected.target).filter(q => q.requestId === expected.requestId);
    if (matches.length !== 1 || !isDeepStrictEqual(matches[0], expected))
      throw new Error('Missing or changed pending request');
  }

  // Inputs stand for authorised ballots against a trusted, exact offer.
  accept(input: Question, decisionId: string, payload: Buffer) {
    const q = question(input);
    const bytes = Buffer.from(payload);
    const digest = createHash('sha256').update(bytes).digest('hex');
    const intent = JSON.stringify({ question: q, decisionId: id(decisionId), digest });
    return this.#transaction(() => {
      const existing = this.#db.prepare('SELECT intent FROM answers WHERE decision=?').get(decisionId);
      if (existing) {
        if (existing.intent !== intent) throw new Error('Decision conflict');
        return this.answerStatus(decisionId);
      }
      this.#pending(q);
      const { runId, generation } = q.target;
      const slot = JSON.stringify([runId, generation, q.questionId]);
      const request = JSON.stringify([runId, generation, q.requestId]);
      const { changes } = this.#db.prepare(`INSERT INTO answers(decision,slot,request,intent,sealed)
        VALUES (?,?,?,?,?) ON CONFLICT DO NOTHING`)
        .run(decisionId, slot, request, intent, seal(this.#key, intent, bytes));
      if (!changes) throw new Error('Answer already accepted');
      return 'accepted';
    });
  }

  #answer(decisionId: string) {
    const row = this.#db.prepare('SELECT * FROM answers WHERE decision=?').get(id(decisionId));
    if (!row) throw new Error('Unknown decision');
    const intent = row.intent as string;
    const decision: Decision = JSON.parse(intent);
    return { intent, decision: Object.freeze({ ...decision, question: question(decision.question) }),
      sealed: row.sealed as Uint8Array | null, attempted: row.attempted === 1 };
  }

  answerStatus(decisionId: string) {
    const row = this.#answer(decisionId);
    if (!row.sealed) return 'applied';
    return row.attempted ? 'unresolved' : 'accepted';
  }

  apply(decisionId: string) {
    const port = this.adapter.exactAnswer;
    const row = this.#answer(decisionId);
    if (!row.sealed) return 'applied';
    if (!port) return 'unsupported';
    if (!row.attempted) {
      this.#pending(row.decision.question);
      const bytes = unseal(this.#key, row.intent, row.sealed);
      const { changes } = this.#db.prepare(`UPDATE answers SET attempted=1
        WHERE decision=? AND attempted=0`).run(decisionId);
      if (changes) port.respond(row.decision, bytes);
    }
    // Even after a reset only evidence for the original session can settle
    // an attempt. A dispatch sequence or a vanished question proves nothing.
    const receipt = port.consumed(decisionId);
    if (!receipt) return this.answerStatus(decisionId);
    if (!isDeepStrictEqual(receipt, { kind: 'answer.consumed', decision: row.decision }))
      throw new Error('Conflicting consumption receipt');
    this.#db.prepare('UPDATE answers SET sealed=NULL, receipt=? WHERE decision=? AND attempted=1')
      .run(JSON.stringify(receipt), decisionId);
    return 'applied';
  }
}
