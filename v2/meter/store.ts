import { randomUUID } from 'node:crypto';
import { closeSync, openSync } from 'node:fs';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import {
  compareUsageSnapshot,
  normalizeSourceEvent,
  optionalId,
  parseTimestampMs,
  requireId,
  roundUsd,
  usageDedupKey,
  supportedProvider,
  ZERO_USAGE,
  type AttemptStatus,
  type CostStatus,
  type ExtractedUsageRecord,
  type ObservationKind,
  type SourceEventKind,
  type SourceMeterEvent,
  type Usage,
  type UsageStatus,
} from './extract.js';

export type MeterUploadBatch = Readonly<{
  batchId: string;
  installation: string;
  usage: readonly ExtractedUsageRecord[];
  events: readonly SourceMeterEvent[];
  pendingRemainingByTask?: Readonly<Record<string, number>>;
}>;

export type MeterUploadAck = Readonly<{
  ackId: string;
  batchId: string;
  acceptedUsageKeys: readonly string[];
  acceptedEventIds: readonly string[];
  insertedUsage: number;
  updatedUsage: number;
  deduplicatedUsage: number;
  insertedEvents: number;
  updatedEvents: number;
  deduplicatedEvents: number;
}>;

export interface MeterUploadTransport {
  upload(batch: MeterUploadBatch): Promise<MeterUploadAck> | MeterUploadAck;
}

export type UploadResult = Readonly<{
  uploadedUsage: number;
  uploadedEvents: number;
  pendingUsage: number;
  pendingEvents: number;
  ackId: string | null;
}>;

export type OfflineGapInput = Readonly<{
  installation: string;
  taskId: string;
  parentTaskId?: string | null;
  pendingRecords: number;
  reason: string;
  observedAt: number | string;
}>;

export type OfflineGapRecord = Readonly<{
  installation: string;
  taskId: string;
  parentTaskId: string | null;
  pendingRecords: number;
  reason: string;
  observedAt: number;
}>;

export type CoverageLabel =
  | 'ambiguous-parent'
  | 'unknown-price'
  | 'missing-usage'
  | 'unfinished-stream'
  | 'unsupported-provider'
  | 'unmetered-attempt'
  | 'unuploaded-offline-gap'
  | 'failed-attempt'
  | 'unresolved-attempt'
  | 'no-observed-usage';

export type UsageBucketSummary = Readonly<{
  messages: number;
  usage: Usage;
  totalTokens: number;
  pricedTokens: number;
  unpricedTokens: number;
  usdCost: number;
}>;

export type CostCoverage = Readonly<{
  status: 'complete' | 'partial' | 'unavailable';
  pricedTokens: number;
  unpricedTokens: number;
  totalObservedTokens: number;
  pricedTokenRatio: number | null;
  unpricedModels: readonly string[];
  missingUsageCount: number;
  unuploadedOfflineGaps: readonly OfflineGapRecord[];
  failedAttempts: readonly string[];
  unresolvedAttempts: readonly string[];
  labels: readonly CoverageLabel[];
}>;

export type TaskMeterReport = Readonly<{
  taskId: string;
  includedTaskIds: readonly string[];
  observed: UsageBucketSummary;
  estimated: UsageBucketSummary;
  byModel: Readonly<Record<string, UsageBucketSummary>>;
  byDelegateRole: Readonly<Record<string, UsageBucketSummary>>;
  bySession: Readonly<Record<string, UsageBucketSummary>>;
  byAttempt: Readonly<Record<string, UsageBucketSummary>>;
  workflowVersions: readonly string[];
  firstExecutionAt: number | null;
  lastObservedAt: number | null;
  activeDurationMs: number;
  events: Readonly<{
    stages: number;
    questions: number;
    answeredQuestions: number;
    clearPoints: number;
    answeredClearPoints: number;
    sessions: number;
    attempts: number;
  }>;
  coverage: CostCoverage;
}>;

function openSqlite(filePath: string, markerTable: string, schemaSql: string): DatabaseSync {
  let fresh = filePath === ':memory:';
  if (!fresh) {
    try {
      closeSync(openSync(filePath, 'wx', 0o600));
      fresh = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const reader = new DatabaseSync(filePath, { readOnly: true });
      try {
        reader.prepare(`SELECT 1 FROM ${markerTable} LIMIT 1`).get();
      } catch {
        throw new Error(`Refusing to open unrelated or incompatible SQLite store: ${filePath}`);
      } finally {
        reader.close();
      }
    }
  }
  const db = new DatabaseSync(filePath);
  try {
    db.exec('PRAGMA busy_timeout = 3000; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON');
    if (fresh) {
      db.exec(`BEGIN IMMEDIATE;\n${schemaSql}\nCOMMIT;`);
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function runTransaction<T>(db: DatabaseSync, work: () => T): T {
  if (db.isTransaction) return work(); // Inner inserts share the enclosing packet rollback.
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function verifyUsageKey(record: ExtractedUsageRecord): void {
  const expected = usageDedupKey(record.provider, record.installation, record.transcriptId, record.messageId);
  if (record.dedupKey !== expected) throw new Error('Usage dedupKey does not match immutable identity');
}

function rowToUsage(row: Record<string, SQLOutputValue>): ExtractedUsageRecord {
  const usage: Usage = Object.freeze({
    input: row.input_tokens as number,
    output: row.output_tokens as number,
    cacheRead: row.cache_read_tokens as number,
    cacheWrite5m: row.cache_write_5m_tokens as number,
    cacheWrite1h: row.cache_write_1h_tokens as number,
  });
  return Object.freeze({
    dedupKey: row.dedup_key as string,
    provider: row.provider as string,
    installation: row.installation as string,
    transcriptId: row.transcript_id as string,
    messageId: row.message_id as string,
    model: row.model as string,
    observedAt: row.observed_at as number,
    streamSeq: row.stream_seq as number,
    isFinal: row.is_final === 1,
    observationKind: row.observation_kind as ObservationKind,
    usageStatus: row.usage_status as UsageStatus,
    costStatus: row.cost_status as CostStatus,
    usage,
    totalTokens: row.total_tokens as number,
    usdCost: row.usd_cost === null ? null : (row.usd_cost as number),
    taskId: row.task_id as string,
    parentTaskId: row.parent_task_id as string | null,
    runId: row.run_id as string,
    attemptId: row.attempt_id as string,
    sessionId: row.session_id as string,
    delegateRole: row.delegate_role as string | null,
    workflowVersion: row.workflow_version as string,
  });
}

function rowToEvent(row: Record<string, SQLOutputValue>): SourceMeterEvent {
  return Object.freeze({
    sourceEventId: row.source_event_id as string,
    taskId: row.task_id as string,
    parentTaskId: row.parent_task_id as string | null,
    kind: row.kind as SourceEventKind,
    at: row.at as number,
    answered: row.answered as number | null,
    startedAt: row.started_at as number | null,
    endedAt: row.ended_at as number | null,
    sessionId: row.session_id as string | null,
    runId: row.run_id as string | null,
    attemptId: row.attempt_id as string | null,
    delegateRole: row.delegate_role as string | null,
    workflowVersion: row.workflow_version as string | null,
    stage: row.stage as string | null,
    outcome: row.outcome as string | null,
    attemptStatus: row.attempt_status as AttemptStatus | null,
  });
}

const ATTEMPT_RANK: Record<AttemptStatus, number> = {
  running: 0,
  unresolved: 1,
  completed: 2,
  failed: 2,
};

function compareSourceEvent(existing: SourceMeterEvent, incoming: SourceMeterEvent): 'replace' | 'keep' {
  if (
    existing.sourceEventId !== incoming.sourceEventId ||
    existing.taskId !== incoming.taskId ||
    existing.parentTaskId !== incoming.parentTaskId ||
    existing.kind !== incoming.kind ||
    existing.at !== incoming.at ||
    existing.sessionId !== incoming.sessionId ||
    existing.runId !== incoming.runId ||
    existing.attemptId !== incoming.attemptId ||
    existing.delegateRole !== incoming.delegateRole ||
    existing.workflowVersion !== incoming.workflowVersion ||
    existing.stage !== incoming.stage ||
    existing.outcome !== incoming.outcome ||
    existing.startedAt !== incoming.startedAt
  ) {
    throw new Error(`Conflicting source meter event for ${existing.sourceEventId}`);
  }

  if (existing.kind === 'question' || existing.kind === 'clear-point') {
    if (incoming.answered === existing.answered) return 'keep';
    if (incoming.answered === null) return 'keep';
    if (existing.answered === null || incoming.answered < existing.answered) return 'replace';
    return 'keep';
  }

  if (existing.kind === 'attempt') {
    const oldStatus = existing.attemptStatus!;
    const newStatus = incoming.attemptStatus!;
    if (oldStatus !== newStatus) {
      if (ATTEMPT_RANK[oldStatus] === 2 && ATTEMPT_RANK[newStatus] === 2) {
        throw new Error(`Conflicting terminal attempt status for ${existing.sourceEventId}`);
      }
      if (ATTEMPT_RANK[newStatus] > ATTEMPT_RANK[oldStatus]) return 'replace';
      return 'keep';
    }
    if (existing.endedAt === null && incoming.endedAt !== null) return 'replace';
    if (existing.endedAt !== null && incoming.endedAt !== null && existing.endedAt !== incoming.endedAt) {
      throw new Error(`Conflicting attempt endedAt for ${existing.sourceEventId}`);
    }
    return 'keep';
  }

  if (existing.answered !== incoming.answered || existing.endedAt !== incoming.endedAt) {
    throw new Error(`Conflicting source meter event for ${existing.sourceEventId}`);
  }
  return 'keep';
}

const USAGE_COLUMNS = `
  dedup_key TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  installation TEXT NOT NULL,
  transcript_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  model TEXT NOT NULL,
  observed_at INTEGER NOT NULL,
  stream_seq INTEGER NOT NULL,
  is_final INTEGER NOT NULL,
  observation_kind TEXT NOT NULL,
  usage_status TEXT NOT NULL,
  cost_status TEXT NOT NULL,
  input_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  cache_read_tokens INTEGER NOT NULL,
  cache_write_5m_tokens INTEGER NOT NULL,
  cache_write_1h_tokens INTEGER NOT NULL,
  total_tokens INTEGER NOT NULL,
  usd_cost REAL,
  task_id TEXT NOT NULL,
  parent_task_id TEXT,
  run_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  delegate_role TEXT,
  workflow_version TEXT NOT NULL
`;

const EVENT_COLUMNS = `
  source_event_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  parent_task_id TEXT,
  kind TEXT NOT NULL,
  at INTEGER NOT NULL,
  answered INTEGER,
  started_at INTEGER,
  ended_at INTEGER,
  session_id TEXT,
  run_id TEXT,
  attempt_id TEXT,
  delegate_role TEXT,
  workflow_version TEXT,
  stage TEXT,
  outcome TEXT,
  attempt_status TEXT
`;

const LOCAL_SCHEMA = `
CREATE TABLE meter_local_v1 (
  schema_version INTEGER PRIMARY KEY,
  installation TEXT NOT NULL
) STRICT;
CREATE TABLE local_usage (
  ${USAGE_COLUMNS},
  local_version INTEGER NOT NULL DEFAULT 1,
  ack_id TEXT,
  uploaded_at INTEGER
) STRICT;
CREATE TABLE local_events (
  ${EVENT_COLUMNS},
  local_version INTEGER NOT NULL DEFAULT 1,
  ack_id TEXT,
  uploaded_at INTEGER
) STRICT;
CREATE INDEX local_usage_pending ON local_usage(uploaded_at, observed_at);
CREATE INDEX local_events_pending ON local_events(uploaded_at, at);
`;

const HUB_SCHEMA = `
CREATE TABLE meter_hub_v1 (
  schema_version INTEGER PRIMARY KEY
) STRICT;
INSERT INTO meter_hub_v1(schema_version) VALUES (1);
CREATE TABLE usage_records (
  ${USAGE_COLUMNS},
  ingested_at INTEGER NOT NULL
) STRICT;
CREATE TABLE meter_events (
  ${EVENT_COLUMNS},
  installation TEXT,
  ingested_at INTEGER NOT NULL
) STRICT;
CREATE TABLE offline_gaps (
  installation TEXT NOT NULL,
  task_id TEXT NOT NULL,
  parent_task_id TEXT,
  pending_records INTEGER NOT NULL,
  reason TEXT NOT NULL,
  observed_at INTEGER NOT NULL,
  PRIMARY KEY (installation, task_id)
) STRICT;
CREATE INDEX usage_by_task ON usage_records(task_id);
CREATE INDEX usage_by_parent ON usage_records(parent_task_id);
CREATE INDEX events_by_task ON meter_events(task_id);
CREATE INDEX events_by_parent ON meter_events(parent_task_id);
CREATE INDEX gaps_by_task ON offline_gaps(task_id);
`;

/**
 * Durable worker-side SQLite outbox. Journals structured usage and source events locally before
 * upload, deduplicates streamed updates, and retries idempotently until hub acknowledgement.
 */
export class LocalMeterJournal {
  readonly #db: DatabaseSync;
  readonly installation: string;

  private constructor(db: DatabaseSync, installation: string) {
    this.#db = db;
    this.installation = installation;
  }

  static memory(installation: string): LocalMeterJournal {
    const id = requireId(installation, 'installation');
    const db = openSqlite(':memory:', 'meter_local_v1', LOCAL_SCHEMA);
    db.prepare('INSERT INTO meter_local_v1(schema_version, installation) VALUES (1, ?)').run(id);
    return new LocalMeterJournal(db, id);
  }

  static open(filePath: string, installation: string): LocalMeterJournal {
    const id = requireId(installation, 'installation');
    const db = openSqlite(filePath, 'meter_local_v1', LOCAL_SCHEMA);
    const meta = db.prepare('SELECT installation FROM meter_local_v1 WHERE schema_version = 1').get();
    if (!meta) {
      db.prepare('INSERT INTO meter_local_v1(schema_version, installation) VALUES (1, ?)').run(id);
    } else if (meta.installation !== id) {
      db.close();
      throw new Error(`Installation mismatch for local journal: expected ${meta.installation}, got ${id}`);
    }
    return new LocalMeterJournal(db, id);
  }

  close(): void {
    this.#db.close();
  }

  recordAttempt(event: SourceMeterEvent, rows: readonly ExtractedUsageRecord[]) {
    return runTransaction(this.#db, () => {
      if (event.kind !== 'attempt') throw Error('Expected attempt event');
      const result = this.recordEvent(event);
      for (const row of rows) {
        for (const key of ['taskId','parentTaskId','attemptId','sessionId','runId','workflowVersion','delegateRole'] as const)
          if (event[key] !== row[key]) throw Error('Mismatched attempt');
        this.recordUsage(row, { pinAttribution: true });
      }
      return result;
    });
  }

  recordUsage(record: ExtractedUsageRecord, options: { pinAttribution?: boolean } = {}): 'inserted' | 'updated' | 'duplicate' {
    verifyUsageKey(record);
    if (record.installation !== this.installation) {
      throw new Error(`Usage installation ${record.installation} does not match journal ${this.installation}`);
    }
    return runTransaction(this.#db, () => {
      const existingRow = this.#db
        .prepare('SELECT * FROM local_usage WHERE dedup_key = ?')
        .get(record.dedupKey) as Record<string, SQLOutputValue> | undefined;

      if (!existingRow) {
        this.#db
          .prepare(`
            INSERT INTO local_usage (
              dedup_key, provider, installation, transcript_id, message_id, model,
              observed_at, stream_seq, is_final, observation_kind, usage_status, cost_status,
              input_tokens, output_tokens, cache_read_tokens, cache_write_5m_tokens, cache_write_1h_tokens,
              total_tokens, usd_cost, task_id, parent_task_id, run_id, attempt_id, session_id,
              delegate_role, workflow_version, local_version, ack_id, uploaded_at
            ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,NULL,NULL)
          `)
          .run(
            record.dedupKey, record.provider, record.installation, record.transcriptId, record.messageId,
            record.model, record.observedAt, record.streamSeq, record.isFinal ? 1 : 0, record.observationKind,
            record.usageStatus, record.costStatus, record.usage.input, record.usage.output,
            record.usage.cacheRead, record.usage.cacheWrite5m, record.usage.cacheWrite1h,
            record.totalTokens, record.usdCost, record.taskId, record.parentTaskId, record.runId,
            record.attemptId, record.sessionId, record.delegateRole, record.workflowVersion,
          );
        return 'inserted';
      }

      const previous = rowToUsage(existingRow);
      if (options.pinAttribution) {
        for (const key of ['taskId', 'parentTaskId', 'sessionId', 'runId', 'attemptId', 'workflowVersion', 'delegateRole'] as const) {
          if (previous[key] !== record[key]) throw Error('Conflicting usage attribution');
        }
      }
      const decision = compareUsageSnapshot(previous, record);
      if (decision === 'keep') return 'duplicate';

      // A newer/final snapshot supersedes an earlier snapshot and must be re-uploaded.
      this.#db
        .prepare(`
          UPDATE local_usage SET
            observed_at = ?, stream_seq = ?, is_final = ?, usage_status = ?, cost_status = ?,
            input_tokens = ?, output_tokens = ?, cache_read_tokens = ?, cache_write_5m_tokens = ?,
            cache_write_1h_tokens = ?, total_tokens = ?, usd_cost = ?,
            local_version = local_version + 1, ack_id = NULL, uploaded_at = NULL
          WHERE dedup_key = ?
        `)
        .run(
          record.observedAt, record.streamSeq, record.isFinal ? 1 : 0, record.usageStatus,
          record.costStatus, record.usage.input, record.usage.output, record.usage.cacheRead,
          record.usage.cacheWrite5m, record.usage.cacheWrite1h, record.totalTokens, record.usdCost,
          record.dedupKey,
        );
      return 'updated';
    });
  }

  recordEvent(input: SourceMeterEvent): 'inserted' | 'updated' | 'duplicate' {
    const event = normalizeSourceEvent(input);
    return runTransaction(this.#db, () => {
      const existingRow = this.#db
        .prepare('SELECT * FROM local_events WHERE source_event_id = ?')
        .get(event.sourceEventId) as Record<string, SQLOutputValue> | undefined;

      if (!existingRow) {
        this.#db
          .prepare(`
            INSERT INTO local_events (
              source_event_id, task_id, parent_task_id, kind, at, answered, started_at, ended_at,
              session_id, run_id, attempt_id, delegate_role, workflow_version, stage, outcome,
              attempt_status, local_version, ack_id, uploaded_at
            ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,NULL,NULL)
          `)
          .run(
            event.sourceEventId, event.taskId, event.parentTaskId, event.kind, event.at,
            event.answered, event.startedAt, event.endedAt, event.sessionId, event.runId,
            event.attemptId, event.delegateRole, event.workflowVersion, event.stage, event.outcome,
            event.attemptStatus,
          );
        return 'inserted';
      }

      const decision = compareSourceEvent(rowToEvent(existingRow), event);
      if (decision === 'keep') return 'duplicate';

      this.#db
        .prepare(`
          UPDATE local_events SET
            answered = ?, ended_at = ?, attempt_status = ?,
            local_version = local_version + 1, ack_id = NULL, uploaded_at = NULL
          WHERE source_event_id = ?
        `)
        .run(event.answered, event.endedAt, event.attemptStatus, event.sourceEventId);
      return 'updated';
    });
  }

  pending(): { usage: ExtractedUsageRecord[]; events: SourceMeterEvent[] } {
    const usageRows = this.#db
      .prepare('SELECT * FROM local_usage WHERE uploaded_at IS NULL ORDER BY observed_at, rowid')
      .all() as Record<string, SQLOutputValue>[];
    const eventRows = this.#db
      .prepare('SELECT * FROM local_events WHERE uploaded_at IS NULL ORDER BY at, rowid')
      .all() as Record<string, SQLOutputValue>[];
    return {
      usage: usageRows.map(rowToUsage),
      events: eventRows.map(rowToEvent),
    };
  }

  async uploadPending(
    transport: MeterUploadTransport,
    options: { batchSize?: number; now?: () => number } = {},
  ): Promise<UploadResult> {
    const now = options.now ?? Date.now;
    const limit = options.batchSize ?? Number.MAX_SAFE_INTEGER;
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Invalid batchSize');

    const usageRows = this.#db
      .prepare('SELECT * FROM local_usage WHERE uploaded_at IS NULL ORDER BY observed_at, rowid')
      .all() as Record<string, SQLOutputValue>[];
    const eventRows = this.#db
      .prepare('SELECT * FROM local_events WHERE uploaded_at IS NULL ORDER BY at, rowid')
      .all() as Record<string, SQLOutputValue>[];

    if (usageRows.length === 0 && eventRows.length === 0) {
      return { uploadedUsage: 0, uploadedEvents: 0, pendingUsage: 0, pendingEvents: 0, ackId: null };
    }

    const selectedUsage = usageRows.slice(0, limit);
    const remainingBudget = Math.max(0, limit - selectedUsage.length);
    const selectedEvents = remainingBudget > 0 ? eventRows.slice(0, remainingBudget) : [];

    // Compute remaining local pending count per task touched by this batch so the hub can
    // clear or retain offline-gap markers accurately.
    const remainingByTask: Record<string, number> = {};
    const touchedTasks = new Set<string>();
    for (const row of selectedUsage) touchedTasks.add(row.task_id as string);
    for (const row of selectedEvents) touchedTasks.add(row.task_id as string);
    for (const taskId of touchedTasks) remainingByTask[taskId] = 0;
    for (const row of usageRows.slice(selectedUsage.length)) {
      const taskId = row.task_id as string;
      if (touchedTasks.has(taskId)) remainingByTask[taskId] = (remainingByTask[taskId] ?? 0) + 1;
    }
    for (const row of eventRows.slice(selectedEvents.length)) {
      const taskId = row.task_id as string;
      if (touchedTasks.has(taskId)) remainingByTask[taskId] = (remainingByTask[taskId] ?? 0) + 1;
    }

    const usageVersions = new Map<string, number>(
      selectedUsage.map((row) => [row.dedup_key as string, row.local_version as number]),
    );
    const eventVersions = new Map<string, number>(
      selectedEvents.map((row) => [row.source_event_id as string, row.local_version as number]),
    );

    const batchId = randomUUID();
    const ack = await transport.upload({
      batchId,
      installation: this.installation,
      usage: selectedUsage.map(rowToUsage),
      events: selectedEvents.map(rowToEvent),
      pendingRemainingByTask: remainingByTask,
    });

    if (ack.batchId !== batchId) {
      throw new Error(`Upload acknowledgement batch mismatch: expected ${batchId}, got ${ack.batchId}`);
    }
    const ackId = requireId(ack.ackId, 'ackId');
    const uploadedAt = now();

    runTransaction(this.#db, () => {
      const markUsage = this.#db.prepare(
        'UPDATE local_usage SET ack_id = ?, uploaded_at = ? WHERE dedup_key = ? AND local_version = ?',
      );
      for (const key of ack.acceptedUsageKeys) {
        const version = usageVersions.get(key);
        if (version !== undefined) markUsage.run(ackId, uploadedAt, key, version);
      }
      const markEvent = this.#db.prepare(
        'UPDATE local_events SET ack_id = ?, uploaded_at = ? WHERE source_event_id = ? AND local_version = ?',
      );
      for (const id of ack.acceptedEventIds) {
        const version = eventVersions.get(id);
        if (version !== undefined) markEvent.run(ackId, uploadedAt, id, version);
      }
    });

    const stillPending = this.pending();
    return {
      uploadedUsage: ack.acceptedUsageKeys.length,
      uploadedEvents: ack.acceptedEventIds.length,
      pendingUsage: stillPending.usage.length,
      pendingEvents: stillPending.events.length,
      ackId,
    };
  }
}

type MutableBucket = {
  messages: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  pricedTokens: number;
  unpricedTokens: number;
  usdCost: number;
};

function emptyBucket(): MutableBucket {
  return {
    messages: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    pricedTokens: 0,
    unpricedTokens: 0,
    usdCost: 0,
  };
}

function addToBucket(bucket: MutableBucket, record: ExtractedUsageRecord): void {
  bucket.messages += 1;
  bucket.input += record.usage.input;
  bucket.output += record.usage.output;
  bucket.cacheRead += record.usage.cacheRead;
  bucket.cacheWrite5m += record.usage.cacheWrite5m;
  bucket.cacheWrite1h += record.usage.cacheWrite1h;
  if (record.costStatus === 'priced' && record.usdCost !== null) {
    bucket.pricedTokens += record.totalTokens;
    bucket.usdCost += record.usdCost;
  } else if (record.costStatus === 'unpriced') {
    bucket.unpricedTokens += record.totalTokens;
  }
}

function freezeBucket(bucket: MutableBucket): UsageBucketSummary {
  const usage: Usage = Object.freeze({
    input: bucket.input,
    output: bucket.output,
    cacheRead: bucket.cacheRead,
    cacheWrite5m: bucket.cacheWrite5m,
    cacheWrite1h: bucket.cacheWrite1h,
  });
  return Object.freeze({
    messages: bucket.messages,
    usage,
    totalTokens: bucket.input + bucket.output + bucket.cacheRead + bucket.cacheWrite5m + bucket.cacheWrite1h,
    pricedTokens: bucket.pricedTokens,
    unpricedTokens: bucket.unpricedTokens,
    usdCost: roundUsd(bucket.usdCost),
  });
}

function mergeIntervalsMs(intervals: readonly [number, number][]): number {
  if (intervals.length === 0) return 0;
  const sorted = [...intervals].sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]));
  let total = 0;
  let [curStart, curEnd] = sorted[0];
  for (let i = 1; i < sorted.length; i += 1) {
    const [start, end] = sorted[i];
    if (start <= curEnd) {
      if (end > curEnd) curEnd = end;
    } else {
      total += curEnd - curStart;
      curStart = start;
      curEnd = end;
    }
  }
  total += curEnd - curStart;
  return total;
}

/**
 * Hub-side SQLite metering store and offline-capable second-device reporter.
 */
export class HubMeterStore {
  readonly #db: DatabaseSync;

  private constructor(db: DatabaseSync) {
    this.#db = db;
  }

  static memory(): HubMeterStore {
    return new HubMeterStore(openSqlite(':memory:', 'meter_hub_v1', HUB_SCHEMA));
  }

  static open(filePath: string): HubMeterStore {
    return new HubMeterStore(openSqlite(filePath, 'meter_hub_v1', HUB_SCHEMA));
  }

  /** Both scopes see one SQLite snapshot, even if a worker uploads mid-report. */
  static readReports(filePath: string, taskId: string) {
    if (!filePath || filePath === ':memory:') throw new Error('Expected an existing hub file');
    const db = new DatabaseSync(filePath, { readOnly: true });
    try {
      db.exec('BEGIN');
      db.prepare('SELECT 1 FROM meter_hub_v1 LIMIT 1').get();
      const hub = new HubMeterStore(db);
      return {
        task: hub.report(taskId, { includeTree: false }),
        tree: hub.report(taskId, { includeTree: true }),
      };
    } finally {
      db.close();
    }
  }

  close(): void {
    this.#db.close();
  }

  ingest(batch: MeterUploadBatch, options: { now?: () => number } = {}): MeterUploadAck {
    const batchId = requireId(batch.batchId, 'batchId');
    const installation = requireId(batch.installation, 'installation');
    const ingestedAt = (options.now ?? Date.now)();

    return runTransaction(this.#db, () => {
      const acceptedUsageKeys: string[] = [];
      const acceptedEventIds: string[] = [];
      let insertedUsage = 0;
      let updatedUsage = 0;
      let deduplicatedUsage = 0;
      let insertedEvents = 0;
      let updatedEvents = 0;
      let deduplicatedEvents = 0;

      for (const record of batch.usage) {
        verifyUsageKey(record);
        if (record.installation !== installation) {
          throw new Error(`Batch installation mismatch: ${record.installation} vs ${installation}`);
        }
        const existingRow = this.#db
          .prepare('SELECT * FROM usage_records WHERE dedup_key = ?')
          .get(record.dedupKey) as Record<string, SQLOutputValue> | undefined;

        if (!existingRow) {
          this.#db
            .prepare(`
              INSERT INTO usage_records (
                dedup_key, provider, installation, transcript_id, message_id, model,
                observed_at, stream_seq, is_final, observation_kind, usage_status, cost_status,
                input_tokens, output_tokens, cache_read_tokens, cache_write_5m_tokens, cache_write_1h_tokens,
                total_tokens, usd_cost, task_id, parent_task_id, run_id, attempt_id, session_id,
                delegate_role, workflow_version, ingested_at
              ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
            `)
            .run(
              record.dedupKey, record.provider, record.installation, record.transcriptId, record.messageId,
              record.model, record.observedAt, record.streamSeq, record.isFinal ? 1 : 0, record.observationKind,
              record.usageStatus, record.costStatus, record.usage.input, record.usage.output,
              record.usage.cacheRead, record.usage.cacheWrite5m, record.usage.cacheWrite1h,
              record.totalTokens, record.usdCost, record.taskId, record.parentTaskId, record.runId,
              record.attemptId, record.sessionId, record.delegateRole, record.workflowVersion, ingestedAt,
            );
          insertedUsage += 1;
        } else {
          const decision = compareUsageSnapshot(rowToUsage(existingRow), record);
          if (decision === 'replace') {
            this.#db
              .prepare(`
                UPDATE usage_records SET
                  observed_at = ?, stream_seq = ?, is_final = ?, usage_status = ?, cost_status = ?,
                  input_tokens = ?, output_tokens = ?, cache_read_tokens = ?, cache_write_5m_tokens = ?,
                  cache_write_1h_tokens = ?, total_tokens = ?, usd_cost = ?, ingested_at = ?
                WHERE dedup_key = ?
              `)
              .run(
                record.observedAt, record.streamSeq, record.isFinal ? 1 : 0, record.usageStatus,
                record.costStatus, record.usage.input, record.usage.output, record.usage.cacheRead,
                record.usage.cacheWrite5m, record.usage.cacheWrite1h, record.totalTokens, record.usdCost,
                ingestedAt, record.dedupKey,
              );
            updatedUsage += 1;
          } else {
            deduplicatedUsage += 1;
          }
        }
        acceptedUsageKeys.push(record.dedupKey);
      }

      // Old hubs did not retain the uploader. Leave those rows unknown, even on replay.
      if ((batch.events.length || batch.pendingRemainingByTask) && !this.#db.prepare(
        "SELECT 1 FROM pragma_table_info('meter_events') WHERE name='installation'"
      ).get()) this.#db.exec('ALTER TABLE meter_events ADD COLUMN installation TEXT');

      for (const rawEvent of batch.events) {
        const event = normalizeSourceEvent(rawEvent);
        const existingRow = this.#db
          .prepare('SELECT * FROM meter_events WHERE source_event_id = ?')
          .get(event.sourceEventId) as Record<string, SQLOutputValue> | undefined;

        if (!existingRow) {
          this.#db
            .prepare(`
              INSERT INTO meter_events (
                source_event_id, task_id, parent_task_id, kind, at, answered, started_at, ended_at,
                session_id, run_id, attempt_id, delegate_role, workflow_version, stage, outcome,
                attempt_status, ingested_at, installation
              ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
            `)
            .run(
              event.sourceEventId, event.taskId, event.parentTaskId, event.kind, event.at,
              event.answered, event.startedAt, event.endedAt, event.sessionId, event.runId,
              event.attemptId, event.delegateRole, event.workflowVersion, event.stage, event.outcome,
              event.attemptStatus, ingestedAt, installation,
            );
          insertedEvents += 1;
        } else {
          if (existingRow.installation != null && existingRow.installation !== installation)
            throw new Error('Event installation mismatch');
          const decision = compareSourceEvent(rowToEvent(existingRow), event);
          if (decision === 'replace') {
            this.#db
              .prepare(`
                UPDATE meter_events SET
                  answered = ?, ended_at = ?, attempt_status = ?, ingested_at = ?
                WHERE source_event_id = ?
              `)
              .run(event.answered, event.endedAt, event.attemptStatus, ingestedAt, event.sourceEventId);
            updatedEvents += 1;
          } else {
            deduplicatedEvents += 1;
          }
        }
        acceptedEventIds.push(event.sourceEventId);
      }

      if (batch.pendingRemainingByTask) {
        for (const [taskId, remaining] of Object.entries(batch.pendingRemainingByTask)) {
          const validTaskId = requireId(taskId, 'taskId');
          if (!Number.isSafeInteger(remaining) || remaining < 0) {
            throw new Error('Invalid pendingRemainingByTask count');
          }
          if (remaining === 0) {
            this.#db
              .prepare('DELETE FROM offline_gaps WHERE installation = ? AND task_id = ?')
              .run(installation, validTaskId);
          } else {
            // Pending counts carry no attempt identity. Never pick the first of
            // several historical parents for this installation's task.
            const parents = this.#db.prepare(`
              SELECT parent_task_id FROM usage_records WHERE task_id = ? AND installation = ?
              UNION
              SELECT parent_task_id FROM meter_events WHERE task_id = ? AND installation = ?
            `).all(validTaskId, installation, validTaskId, installation);
            const parent = parents.length === 1 ? parents[0]!.parent_task_id as string | null : null;
            this.#db
              .prepare(`
                INSERT INTO offline_gaps (installation, task_id, parent_task_id, pending_records, reason, observed_at)
                VALUES (?,?,?,?,?,?)
                ON CONFLICT(installation, task_id) DO UPDATE SET
                  parent_task_id = excluded.parent_task_id,
                  pending_records = excluded.pending_records,
                  reason = excluded.reason,
                  observed_at = excluded.observed_at
              `)
              .run(installation, validTaskId, parent, remaining, 'partial-batch-pending', ingestedAt);
          }
        }
      }

      return Object.freeze({
        ackId: randomUUID(),
        batchId,
        acceptedUsageKeys,
        acceptedEventIds,
        insertedUsage,
        updatedUsage,
        deduplicatedUsage,
        insertedEvents,
        updatedEvents,
        deduplicatedEvents,
      });
    });
  }

  recordOfflineGap(input: OfflineGapInput): void {
    const installation = requireId(input.installation, 'installation');
    const taskId = requireId(input.taskId, 'taskId');
    const parentTaskId = optionalId(input.parentTaskId, 'parentTaskId');
    if (!Number.isSafeInteger(input.pendingRecords) || input.pendingRecords < 1) {
      throw new Error('Offline gap requires pendingRecords >= 1');
    }
    const reason = requireId(input.reason, 'reason');
    const observedAt = parseTimestampMs(input.observedAt, 'observedAt');

    runTransaction(this.#db, () => {
      this.#db
        .prepare(`
          INSERT INTO offline_gaps (installation, task_id, parent_task_id, pending_records, reason, observed_at)
          VALUES (?,?,?,?,?,?)
          ON CONFLICT(installation, task_id) DO UPDATE SET
            parent_task_id = excluded.parent_task_id,
            pending_records = excluded.pending_records,
            reason = excluded.reason,
            observed_at = excluded.observed_at
        `)
        .run(installation, taskId, parentTaskId, input.pendingRecords, reason, observedAt);
    });
  }

  clearOfflineGap(installation: string, taskId: string): void {
    this.#db
      .prepare('DELETE FROM offline_gaps WHERE installation = ? AND task_id = ?')
      .run(requireId(installation, 'installation'), requireId(taskId, 'taskId'));
  }

  #collectTaskTree(rootTaskId: string, includeTree: boolean) {
    const included = new Set([rootTaskId]);
    const expanded = new Set([rootTaskId]);
    if (!includeTree) return { included, expanded, ambiguous: false };

    const children = this.#db.prepare(`
      SELECT task_id FROM usage_records WHERE parent_task_id = ?
      UNION SELECT task_id FROM meter_events WHERE parent_task_id = ?
      UNION SELECT task_id FROM offline_gaps WHERE parent_task_id = ?
    `);
    const parents = this.#db.prepare(`
      SELECT parent_task_id FROM usage_records WHERE task_id = ?
      UNION SELECT parent_task_id FROM meter_events WHERE task_id = ?
      UNION SELECT parent_task_id FROM offline_gaps WHERE task_id = ?
    `);

    // Each row identifies its immediate parent but not the parent's attempt.
    // Traverse beyond a child only when its entire history belongs to this
    // tree. Revisit it as each additional parent becomes fully attributable.
    for (const parent of expanded) {
      for (const row of children.all(parent, parent, parent)) {
        const id = row.task_id as string;
        if (expanded.has(id)) continue;
        included.add(id);
        if (parents.all(id, id, id).every(p =>
          typeof p.parent_task_id === 'string' && expanded.has(p.parent_task_id)
        )) expanded.add(id);
      }
    }
    const ambiguous = [...included].some(id =>
      !expanded.has(id) && children.get(id, id, id) !== undefined
    );
    return { included, expanded, ambiguous };
  }

  /**
   * Produces a deduplicated SQLite report for `taskId` (and optionally its descendant tree).
   * Pure hub-store read: succeeds even while executing workers are offline or retired.
   */
  report(taskId: string, options: { includeTree?: boolean } = {}): TaskMeterReport {
    const rootId = requireId(taskId, 'taskId');
    const tree = this.#collectTaskTree(rootId, options.includeTree ?? true);
    const includedTaskIds = [...tree.included];
    const belongs = (row: Record<string, SQLOutputValue>) =>
      row.task_id === rootId || (typeof row.parent_task_id === 'string' && tree.expanded.has(row.parent_task_id));
    const placeholders = includedTaskIds.map(() => '?').join(', ');

    const usageRows = this.#db
      .prepare(`SELECT * FROM usage_records WHERE task_id IN (${placeholders}) ORDER BY observed_at, dedup_key`)
      .all(...includedTaskIds).filter(belongs);
    const eventRows = this.#db
      .prepare(`SELECT * FROM meter_events WHERE task_id IN (${placeholders}) ORDER BY at, source_event_id`)
      .all(...includedTaskIds).filter(belongs);
    const gapRows = this.#db
      .prepare(`SELECT * FROM offline_gaps WHERE task_id IN (${placeholders}) ORDER BY task_id, installation`)
      .all(...includedTaskIds) as Record<string, SQLOutputValue>[];

    const observed = emptyBucket();
    const estimated = emptyBucket();
    const byModel = new Map<string, MutableBucket>();
    const byDelegateRole = new Map<string, MutableBucket>();
    const bySession = new Map<string, MutableBucket>();
    const byAttempt = new Map<string, MutableBucket>();
    const workflowVersions = new Set<string>();
    const unpricedModels = new Set<string>();
    let missingUsageCount = 0;
    let unfinished = false;
    const metered = new Set<string>();
    let unmeteredAttempt = false;
    let unsupported = false;
    let firstExecutionAt: number | null = null;
    let lastObservedAt: number | null = null;

    const noteTime = (ts: number): void => {
      if (firstExecutionAt === null || ts < firstExecutionAt) firstExecutionAt = ts;
      if (lastObservedAt === null || ts > lastObservedAt) lastObservedAt = ts;
    };

    const bump = (map: Map<string, MutableBucket>, key: string, rec: ExtractedUsageRecord): void => {
      let bucket = map.get(key);
      if (!bucket) {
        bucket = emptyBucket();
        map.set(key, bucket);
      }
      addToBucket(bucket, rec);
    };

    for (const row of usageRows) {
      const rec = rowToUsage(row);
      workflowVersions.add(rec.workflowVersion);
      noteTime(rec.observedAt);

      // Older journals could have guessed a decoder from a familiar field name.
      if (!supportedProvider(rec.provider)) {
        unsupported = true;
        if (rec.observationKind === 'observed') missingUsageCount++;
        continue;
      }
      if (rec.observationKind === 'estimated') {
        addToBucket(estimated, rec);
        continue;
      }

      if (!rec.isFinal) unfinished = true;
      if (rec.usageStatus === 'missing') {
        missingUsageCount += 1;
        continue;
      }

      if (rec.isFinal) {
        // Legacy events can omit run or workflow. Honour every supplied dimension.
        for (const run of [rec.runId, null]) {
          for (const version of [rec.workflowVersion, null]) {
            for (const session of [rec.sessionId, null])
              metered.add(JSON.stringify([rec.installation, rec.taskId, run, version, rec.attemptId, session]));
          }
        }
      }
      addToBucket(observed, rec);
      bump(byModel, rec.model, rec);
      bump(byDelegateRole, rec.delegateRole ?? 'main', rec);
      bump(bySession, rec.sessionId, rec);
      bump(byAttempt, rec.attemptId, rec);

      if (rec.costStatus === 'unpriced') {
        unpricedModels.add(rec.model);
      }
    }

    let stages = 0;
    let questions = 0;
    let answeredQuestions = 0;
    let clearPoints = 0;
    let answeredClearPoints = 0;
    let sessions = 0;
    let attempts = 0;
    const failedAttempts = new Map<string, string>();
    const unresolvedAttempts = new Map<string, string>();
    const activeIntervals: [number, number][] = [];

    for (const row of eventRows) {
      const event = rowToEvent(row);
      if (event.workflowVersion) workflowVersions.add(event.workflowVersion);
      noteTime(event.startedAt ?? event.at);
      if (event.endedAt !== null) noteTime(event.endedAt);

      switch (event.kind) {
        case 'stage':
          stages += 1;
          break;
        case 'question':
          questions += 1;
          if (event.answered !== null) answeredQuestions += 1;
          break;
        case 'clear-point':
          clearPoints += 1;
          if (event.answered !== null) answeredClearPoints += 1;
          break;
        case 'session':
          sessions += 1;
          if (event.startedAt !== null && event.endedAt !== null) {
            activeIntervals.push([event.startedAt, event.endedAt]);
          }
          break;
        case 'attempt': {
          attempts += 1;
          const identity = JSON.stringify([row.installation, event.taskId, event.runId, event.workflowVersion,
            event.attemptId, event.sessionId]);
          if (!metered.has(identity)) unmeteredAttempt = true;
          if (event.attemptStatus === 'failed' && event.attemptId) failedAttempts.set(identity, event.attemptId);
          if (event.attemptStatus === 'unresolved' && event.attemptId) unresolvedAttempts.set(identity, event.attemptId);
          if (event.startedAt !== null && event.endedAt !== null) {
            activeIntervals.push([event.startedAt, event.endedAt]);
          }
          break;
        }
      }
    }

    const ambiguous = tree.ambiguous || gapRows.some(row => !belongs(row) && row.parent_task_id === null);
    const unuploadedOfflineGaps: OfflineGapRecord[] = gapRows.filter(belongs).map((row) =>
      Object.freeze({
        installation: row.installation as string,
        taskId: row.task_id as string,
        parentTaskId: row.parent_task_id as string | null,
        pendingRecords: row.pending_records as number,
        reason: row.reason as string,
        observedAt: row.observed_at as number,
      }),
    );

    const observedSummary = freezeBucket(observed);
    const estimatedSummary = freezeBucket(estimated);

    const labels: CoverageLabel[] = [];
    if (ambiguous) labels.push('ambiguous-parent');
    if (unpricedModels.size > 0) labels.push('unknown-price');
    if (unsupported) labels.push('unsupported-provider');
    if (unmeteredAttempt) labels.push('unmetered-attempt');
    if (unfinished) labels.push('unfinished-stream');
    if (missingUsageCount > 0) labels.push('missing-usage');
    if (unuploadedOfflineGaps.length > 0) labels.push('unuploaded-offline-gap');
    if (failedAttempts.size > 0) labels.push('failed-attempt');
    if (unresolvedAttempts.size > 0) labels.push('unresolved-attempt');
    if (observedSummary.messages === 0) labels.push('no-observed-usage');

    const hasCostGap =
      ambiguous || unsupported || unfinished || unmeteredAttempt || observedSummary.messages === 0 ||
      unpricedModels.size > 0 ||
      missingUsageCount > 0 ||
      unuploadedOfflineGaps.length > 0 ||
      unresolvedAttempts.size > 0;

    let coverageStatus: CostCoverage['status'];
    if (observedSummary.pricedTokens === 0 && (observedSummary.totalTokens === 0 || hasCostGap)) {
      coverageStatus = observedSummary.totalTokens === 0 && !hasCostGap ? 'complete' : 'unavailable';
    } else if (hasCostGap) {
      coverageStatus = 'partial';
    } else {
      coverageStatus = 'complete';
    }

    const pricedTokenRatio =
      observedSummary.totalTokens === 0
        ? null
        : Number((observedSummary.pricedTokens / observedSummary.totalTokens).toFixed(6));

    const toRecord = (map: Map<string, MutableBucket>): Record<string, UsageBucketSummary> => {
      const out: Record<string, UsageBucketSummary> = {};
      for (const key of [...map.keys()].sort()) out[key] = freezeBucket(map.get(key)!);
      return Object.freeze(out);
    };

    return Object.freeze({
      taskId: rootId,
      includedTaskIds,
      observed: observedSummary,
      estimated: estimatedSummary,
      byModel: toRecord(byModel),
      byDelegateRole: toRecord(byDelegateRole),
      bySession: toRecord(bySession),
      byAttempt: toRecord(byAttempt),
      workflowVersions: [...workflowVersions].sort(),
      firstExecutionAt,
      lastObservedAt,
      activeDurationMs: mergeIntervalsMs(activeIntervals),
      events: Object.freeze({
        stages,
        questions,
        answeredQuestions,
        clearPoints,
        answeredClearPoints,
        sessions,
        attempts,
      }),
      coverage: Object.freeze({
        status: coverageStatus,
        pricedTokens: observedSummary.pricedTokens,
        unpricedTokens: observedSummary.unpricedTokens,
        totalObservedTokens: observedSummary.totalTokens,
        pricedTokenRatio,
        unpricedModels: [...unpricedModels].sort(),
        missingUsageCount,
        unuploadedOfflineGaps,
        failedAttempts: [...failedAttempts.values()].sort(),
        unresolvedAttempts: [...unresolvedAttempts.values()].sort(),
        labels,
      }),
    });
  }
}

export function createInProcessTransport(hub: HubMeterStore, options?: { now?: () => number }): MeterUploadTransport {
  return {
    upload(batch: MeterUploadBatch): MeterUploadAck {
      return hub.ingest(batch, options);
    },
  };
}

export { ZERO_USAGE };
