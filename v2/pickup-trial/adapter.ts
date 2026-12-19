import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { closeSync, openSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { LaunchRequest } from '../arrival/index.js';
import type { FixtureAuthorities } from '../arrival/t3.js';

const requestFields = [
  'operationId', 'taskId', 'sessionId', 'target', 'model', 'provider',
  'runtimeMode', 'reasoningEffort', 'providerInstance', 'subscriptionId', 'projectId', 'firstMessageDigest',
] as const;
const bindingFields = ['clientRequestId', 'environmentId', 'projectRoot', 'callerId'] as const;

export interface AcceptOptions {
  dropReply?: boolean;
  delayCreation?: boolean;
  delayRuntime?: boolean;
}

export interface DecoyRecord {
  environmentId: string;
  threadId: string;
  runId: string;
  title: string;
  quotedMarker: string;
  clientRequestId?: string;
}

export interface AdapterEvidence {
  invocations: number;
  accepted: number;
  authorityReads: { lookup: number; runtime: number };
  launches: ReadonlyArray<{
    operationId: string;
    clientRequestId: string;
    environmentId: string;
    target: string;
    threadId: string;
    runId: string;
  }>;
  decoys: ReadonlyArray<{
    environmentId: string;
    threadId: string;
    runId: string;
  }>;
}

export class LostAcceptanceReplyError extends Error {
  constructor(
    readonly operationId: string,
    readonly clientRequestId: string,
  ) {
    super(`Launch reply lost after synthetic acceptance (${operationId})`);
    this.name = 'LostAcceptanceReplyError';
  }
}

export class DuplicateEffectError extends Error {
  constructor(
    readonly operationId: string,
    readonly clientRequestId: string,
  ) {
    super(`Duplicate synthetic acceptance refused (${operationId})`);
    this.name = 'DuplicateEffectError';
  }
}

const schema = `
  CREATE TABLE adapter_meta (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    schema_version INTEGER NOT NULL,
    creation_pub TEXT NOT NULL,
    creation_priv TEXT NOT NULL,
    runtime_pub TEXT NOT NULL,
    runtime_priv TEXT NOT NULL,
    next_seq INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE invocations (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    operation_id TEXT NOT NULL,
    client_request_id TEXT NOT NULL,
    environment_id TEXT NOT NULL,
    target TEXT NOT NULL,
    outcome TEXT NOT NULL
  ) STRICT;
  CREATE TABLE launches (
    client_request_id TEXT PRIMARY KEY,
    environment_id TEXT NOT NULL,
    operation_id TEXT UNIQUE NOT NULL,
    target TEXT NOT NULL,
    thread_id TEXT UNIQUE NOT NULL,
    run_id TEXT UNIQUE NOT NULL,
    request_json TEXT NOT NULL,
    creation_visible INTEGER NOT NULL DEFAULT 1 CHECK (creation_visible IN (0, 1)),
    runtime_visible INTEGER NOT NULL DEFAULT 1 CHECK (runtime_visible IN (0, 1)),
    creation_override TEXT,
    runtime_override TEXT,
    creation_wrong_signer INTEGER NOT NULL DEFAULT 0 CHECK (creation_wrong_signer IN (0, 1)),
    runtime_wrong_signer INTEGER NOT NULL DEFAULT 0 CHECK (runtime_wrong_signer IN (0, 1)),
    served_decoy_thread TEXT
  ) STRICT;
  CREATE TABLE decoys (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    environment_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    title TEXT NOT NULL,
    quoted_marker TEXT NOT NULL,
    client_request_id TEXT,
    UNIQUE(environment_id, thread_id)
  ) STRICT;
  CREATE TABLE read_faults (
    kind TEXT PRIMARY KEY CHECK (kind IN ('lookup', 'runtime')),
    message TEXT NOT NULL
  ) STRICT;
  CREATE TABLE read_counts (
    kind TEXT PRIMARY KEY CHECK (kind IN ('lookup', 'runtime')),
    total INTEGER NOT NULL
  ) STRICT;
`;

function check(value: string) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') ||
      Buffer.from(value).toString() !== value) {
    throw new Error('Invalid adapter field');
  }
  return value;
}

function validateRequest(input: LaunchRequest): LaunchRequest & { binding: NonNullable<LaunchRequest['binding']> } {
  const allowed = new Set<string>([...requestFields, 'binding']);
  if (Object.keys(input).some(key => !allowed.has(key))) {
    throw new Error('Unexpected launch request field');
  }
  const copy = Object.fromEntries(
    requestFields.map(key => [key, check(input[key])]),
  ) as Record<typeof requestFields[number], string>;
  if (!/^[a-f0-9]{64}$/.test(copy.firstMessageDigest)) {
    throw new Error('Expected SHA-256 digest');
  }
  if (!input.binding) throw new Error('Missing launch binding');
  const allowedBinding = new Set<string>(bindingFields);
  if (Object.keys(input.binding).some(key => !allowedBinding.has(key))) {
    throw new Error('Unexpected launch binding field');
  }
  const binding = Object.freeze(Object.fromEntries(
    bindingFields.map(key => [key, check(input.binding![key])]),
  ) as Record<typeof bindingFields[number], string>);
  if (!isAbsolute(binding.projectRoot)) throw new Error('Expected absolute project root');
  if (copy.runtimeMode !== 'approval-required') throw new Error('Unsupported runtime mode');
  return Object.freeze({ ...copy, binding });
}

function writeTx<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction !== false) db.exec('ROLLBACK');
    throw error;
  }
}

function signJson(key: KeyObject, value: unknown) {
  const body = JSON.stringify(value);
  return Object.freeze({ body, signature: sign(null, Buffer.from(body), key) });
}

type MetaRow = {
  schema_version: number;
  creation_pub: string;
  creation_priv: string;
  runtime_pub: string;
  runtime_priv: string;
};

type LaunchRow = {
  client_request_id: string;
  environment_id: string;
  operation_id: string;
  target: string;
  thread_id: string;
  run_id: string;
  request_json: string;
  creation_visible: number;
  runtime_visible: number;
  creation_override: string | null;
  runtime_override: string | null;
  creation_wrong_signer: number;
  runtime_wrong_signer: number;
  served_decoy_thread: string | null;
};

// Durable synthetic recording adapter for LLP 0011 rehearsal tracks.
// Cannot spawn processes, invoke CLIs, or contact live services.
export class RecordingAdapter {
  readonly #db: DatabaseSync;
  readonly #creationPub: KeyObject;
  readonly #creationPriv: KeyObject;
  readonly #runtimePub: KeyObject;
  readonly #runtimePriv: KeyObject;

  private constructor(db: DatabaseSync, meta: MetaRow) {
    this.#db = db;
    this.#creationPub = createPublicKey(meta.creation_pub);
    this.#creationPriv = createPrivateKey(meta.creation_priv);
    this.#runtimePub = createPublicKey(meta.runtime_pub);
    this.#runtimePriv = createPrivateKey(meta.runtime_priv);
    if (this.#creationPub.equals(this.#runtimePub)) {
      throw new Error('Expected independent Ed25519 keys');
    }
  }

  static create(path: string) {
    closeSync(openSync(check(path), 'wx', 0o600));
    const db = new DatabaseSync(path);
    try {
      db.exec('PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL');
      const creation = generateKeyPairSync('ed25519');
      const runtime = generateKeyPairSync('ed25519');
      const meta: MetaRow = {
        schema_version: 1,
        creation_pub: creation.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
        creation_priv: creation.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
        runtime_pub: runtime.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
        runtime_priv: runtime.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      };
      writeTx(db, () => {
        db.exec(schema);
        db.prepare(`INSERT INTO adapter_meta
          (id, schema_version, creation_pub, creation_priv, runtime_pub, runtime_priv, next_seq)
          VALUES (1, ?, ?, ?, ?, ?, 1)`)
          .run(meta.schema_version, meta.creation_pub, meta.creation_priv, meta.runtime_pub, meta.runtime_priv);
        db.prepare("INSERT INTO read_counts VALUES ('lookup', 0), ('runtime', 0)").run();
      });
      return new RecordingAdapter(db, meta);
    } catch (error) {
      db.close();
      throw error;
    }
  }

  static open(path: string) {
    const target = check(path);
    const probe = new DatabaseSync(target, { readOnly: true });
    let meta: MetaRow | undefined;
    try {
      meta = probe.prepare(`SELECT schema_version, creation_pub, creation_priv, runtime_pub, runtime_priv
        FROM adapter_meta WHERE id = 1`).get() as MetaRow | undefined;
    } finally {
      probe.close();
    }
    if (!meta || meta.schema_version !== 1) throw new Error('Invalid recording adapter fixture');
    const db = new DatabaseSync(target);
    try {
      db.exec('PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL');
      return new RecordingAdapter(db, meta);
    } catch (error) {
      db.close();
      throw error;
    }
  }

  close() {
    if (this.#db.isOpen) this.#db.close();
  }

  accept(input: LaunchRequest, options: AcceptOptions = {}) {
    const request = validateRequest(input);
    const { clientRequestId, environmentId } = request.binding;
    const dropReply = options.dropReply === true;
    const result = writeTx(this.#db, () => {
      const existing = this.#db.prepare(
        'SELECT operation_id, client_request_id FROM launches WHERE client_request_id = ? OR operation_id = ?',
      ).get(clientRequestId, request.operationId);
      if (existing) {
        this.#db.prepare(`INSERT INTO invocations(operation_id, client_request_id, environment_id, target, outcome)
          VALUES (?, ?, ?, ?, 'duplicate-refused')`)
          .run(request.operationId, clientRequestId, environmentId, request.target);
        return { duplicate: true as const };
      }
      const seq = Number(this.#db.prepare('SELECT next_seq FROM adapter_meta WHERE id = 1').get()!.next_seq);
      const threadId = `synthetic-thread-${seq}`;
      const runId = `synthetic-run-${seq}`;
      this.#db.prepare('UPDATE adapter_meta SET next_seq = ? WHERE id = 1').run(seq + 1);
      this.#db.prepare(`INSERT INTO launches(
        client_request_id, environment_id, operation_id, target, thread_id, run_id,
        request_json, creation_visible, runtime_visible
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        clientRequestId, environmentId, request.operationId, request.target, threadId, runId,
        JSON.stringify(request), options.delayCreation ? 0 : 1, options.delayRuntime ? 0 : 1,
      );
      this.#db.prepare(`INSERT INTO invocations(operation_id, client_request_id, environment_id, target, outcome)
        VALUES (?, ?, ?, ?, ?)`)
        .run(request.operationId, clientRequestId, environmentId, request.target,
          dropReply ? 'accepted-reply-lost' : 'accepted');
      return { duplicate: false as const, threadId, runId };
    });
    if (result.duplicate) throw new DuplicateEffectError(request.operationId, clientRequestId);
    if (dropReply) throw new LostAcceptanceReplyError(request.operationId, clientRequestId);
    return { threadId: result.threadId, runId: result.runId };
  }

  setVisibility(clientRequestId: string, visibility: { creation?: boolean; runtime?: boolean }) {
    const key = check(clientRequestId);
    writeTx(this.#db, () => {
      const row = this.#db.prepare('SELECT creation_visible, runtime_visible FROM launches WHERE client_request_id = ?')
        .get(key) as { creation_visible: number; runtime_visible: number } | undefined;
      if (!row) throw new Error('Unknown synthetic launch');
      const creation = visibility.creation === undefined ? row.creation_visible : (visibility.creation ? 1 : 0);
      const runtime = visibility.runtime === undefined ? row.runtime_visible : (visibility.runtime ? 1 : 0);
      this.#db.prepare('UPDATE launches SET creation_visible = ?, runtime_visible = ? WHERE client_request_id = ?')
        .run(creation, runtime, key);
    });
  }

  setCreationOverride(clientRequestId: string, record: unknown | null, options: { wrongSigner?: boolean } = {}) {
    const key = check(clientRequestId);
    const serialized = record === null ? null : JSON.stringify(record);
    const wrongSigner = options.wrongSigner ? 1 : 0;
    const { changes } = this.#db.prepare(
      'UPDATE launches SET creation_override = ?, creation_wrong_signer = ? WHERE client_request_id = ?',
    ).run(serialized, wrongSigner, key);
    if (!changes) throw new Error('Unknown synthetic launch');
  }

  setRuntimeOverride(clientRequestId: string, record: unknown | null, options: { wrongSigner?: boolean } = {}) {
    const key = check(clientRequestId);
    const serialized = record === null ? null : JSON.stringify(record);
    const wrongSigner = options.wrongSigner ? 1 : 0;
    const { changes } = this.#db.prepare(
      'UPDATE launches SET runtime_override = ?, runtime_wrong_signer = ? WHERE client_request_id = ?',
    ).run(serialized, wrongSigner, key);
    if (!changes) throw new Error('Unknown synthetic launch');
  }

  setReadFaults(faults: { lookupError?: string | null; runtimeError?: string | null }) {
    writeTx(this.#db, () => {
      if (faults.lookupError !== undefined) {
        if (faults.lookupError === null) {
          this.#db.prepare("DELETE FROM read_faults WHERE kind = 'lookup'").run();
        } else {
          this.#db.prepare("INSERT INTO read_faults VALUES ('lookup', ?) ON CONFLICT(kind) DO UPDATE SET message = excluded.message")
            .run(check(faults.lookupError));
        }
      }
      if (faults.runtimeError !== undefined) {
        if (faults.runtimeError === null) {
          this.#db.prepare("DELETE FROM read_faults WHERE kind = 'runtime'").run();
        } else {
          this.#db.prepare("INSERT INTO read_faults VALUES ('runtime', ?) ON CONFLICT(kind) DO UPDATE SET message = excluded.message")
            .run(check(faults.runtimeError));
        }
      }
    });
  }

  recordDecoy(decoy: DecoyRecord) {
    this.#db.prepare(`INSERT INTO decoys(environment_id, thread_id, run_id, title, quoted_marker, client_request_id)
      VALUES (?, ?, ?, ?, ?, ?)`).run(
      check(decoy.environmentId), check(decoy.threadId), check(decoy.runId),
      check(decoy.title), check(decoy.quotedMarker),
      decoy.clientRequestId === undefined ? null : check(decoy.clientRequestId),
    );
  }

  serveDecoy(clientRequestId: string, decoyThreadId: string | null) {
    const key = check(clientRequestId);
    writeTx(this.#db, () => {
      const launch = this.#db.prepare('SELECT environment_id FROM launches WHERE client_request_id = ?')
        .get(key) as { environment_id: string } | undefined;
      if (!launch) throw new Error('Unknown synthetic launch');
      if (decoyThreadId !== null) {
        const decoy = this.#db.prepare('SELECT 1 FROM decoys WHERE environment_id = ? AND thread_id = ?')
          .get(launch.environment_id, check(decoyThreadId));
        if (!decoy) throw new Error('Unknown synthetic decoy');
      }
      this.#db.prepare('UPDATE launches SET served_decoy_thread = ? WHERE client_request_id = ?')
        .run(decoyThreadId, key);
    });
  }

  authorities(): FixtureAuthorities {
    return {
      creationKey: this.#creationPub,
      runtimeKey: this.#runtimePub,
      lookup: (environmentId: string, clientRequestId: string) => this.#lookup(environmentId, clientRequestId),
      runtime: (environmentId: string, threadId: string, runId: string) => this.#runtime(environmentId, threadId, runId),
    };
  }

  #lookup(environmentId: string, clientRequestId: string) {
    this.#db.prepare("UPDATE read_counts SET total = total + 1 WHERE kind = 'lookup'").run();
    const fault = this.#db.prepare("SELECT message FROM read_faults WHERE kind = 'lookup'").get() as { message: string } | undefined;
    if (fault) throw new Error(fault.message);

    const row = this.#db.prepare('SELECT * FROM launches WHERE environment_id = ? AND client_request_id = ?')
      .get(environmentId, clientRequestId) as LaunchRow | undefined;
    if (!row) {
      // If no real launch exists yet, a decoy quoting the prompt still cannot look like a valid creation record.
      const decoy = this.#db.prepare('SELECT * FROM decoys WHERE environment_id = ? AND client_request_id = ?')
        .get(environmentId, clientRequestId) as { thread_id: string; title: string; quoted_marker: string } | undefined;
      if (decoy) {
        return signJson(this.#creationPriv, {
          threadId: decoy.thread_id, title: decoy.title, items: [{ text: decoy.quoted_marker }],
        });
      }
      return undefined;
    }

    if (row.served_decoy_thread !== null) {
      const decoy = this.#db.prepare('SELECT thread_id, title, quoted_marker FROM decoys WHERE environment_id = ? AND thread_id = ?')
        .get(environmentId, row.served_decoy_thread) as { thread_id: string; title: string; quoted_marker: string } | undefined;
      if (decoy) {
        return signJson(this.#creationPriv, {
          threadId: decoy.thread_id, title: decoy.title, items: [{ text: decoy.quoted_marker }],
        });
      }
    }

    if (!row.creation_visible) return undefined;
    const signer = row.creation_wrong_signer ? this.#runtimePriv : this.#creationPriv;
    if (row.creation_override !== null) {
      return signJson(signer, JSON.parse(row.creation_override));
    }
    const request = JSON.parse(row.request_json) as LaunchRequest;
    return signJson(signer, {
      kind: 'w1a.creation',
      complete: true,
      launches: [{
        request,
        threadId: row.thread_id,
        firstRunId: row.run_id,
        firstMessageDigest: request.firstMessageDigest,
      }],
    });
  }

  #runtime(environmentId: string, threadId: string, runId: string) {
    this.#db.prepare("UPDATE read_counts SET total = total + 1 WHERE kind = 'runtime'").run();
    const fault = this.#db.prepare("SELECT message FROM read_faults WHERE kind = 'runtime'").get() as { message: string } | undefined;
    if (fault) throw new Error(fault.message);

    const row = this.#db.prepare('SELECT * FROM launches WHERE environment_id = ? AND thread_id = ? AND run_id = ?')
      .get(environmentId, threadId, runId) as LaunchRow | undefined;
    if (!row || !row.runtime_visible) return undefined;

    const signer = row.runtime_wrong_signer ? this.#creationPriv : this.#runtimePriv;
    if (row.runtime_override !== null) {
      return signJson(signer, JSON.parse(row.runtime_override));
    }
    const request = JSON.parse(row.request_json) as LaunchRequest & { binding: NonNullable<LaunchRequest['binding']> };
    return signJson(signer, {
      kind: 'w1a.effective',
      environmentId,
      clientRequestId: request.binding.clientRequestId,
      threadId: row.thread_id,
      runId: row.run_id,
      target: request.target,
      projectId: request.projectId,
      projectRoot: request.binding.projectRoot,
      provider: request.provider,
      providerInstanceId: request.providerInstance,
      subscriptionId: request.subscriptionId,
      executedModel: request.model,
      reasoningEffort: request.reasoningEffort,
      runtimeMode: request.runtimeMode,
      sandbox: 'read-only',
      network: 'restricted',
    });
  }

  evidence(): AdapterEvidence {
    const invocations = Number(this.#db.prepare('SELECT count(*) AS n FROM invocations').get()!.n);
    const accepted = Number(this.#db.prepare('SELECT count(*) AS n FROM launches').get()!.n);
    const lookupReads = Number(this.#db.prepare("SELECT total FROM read_counts WHERE kind = 'lookup'").get()!.total);
    const runtimeReads = Number(this.#db.prepare("SELECT total FROM read_counts WHERE kind = 'runtime'").get()!.total);
    const launches = (this.#db.prepare(
      'SELECT operation_id, client_request_id, environment_id, target, thread_id, run_id FROM launches ORDER BY rowid',
    ).all() as Array<{
      operation_id: string;
      client_request_id: string;
      environment_id: string;
      target: string;
      thread_id: string;
      run_id: string;
    }>).map(row => ({
      operationId: row.operation_id,
      clientRequestId: row.client_request_id,
      environmentId: row.environment_id,
      target: row.target,
      threadId: row.thread_id,
      runId: row.run_id,
    }));
    const decoys = (this.#db.prepare(
      'SELECT environment_id, thread_id, run_id FROM decoys ORDER BY id',
    ).all() as Array<{ environment_id: string; thread_id: string; run_id: string }>).map(row => ({
      environmentId: row.environment_id,
      threadId: row.thread_id,
      runId: row.run_id,
    }));
    return {
      invocations,
      accepted,
      authorityReads: { lookup: lookupReads, runtime: runtimeReads },
      launches,
      decoys,
    };
  }
}
