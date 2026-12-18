import { randomBytes } from 'node:crypto';
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  normalizeSourceEvent,
  parseTimestampMs,
  usageDedupKey,
  type ExtractedUsageRecord,
  type HubMeterStore,
  type MeterUploadAck,
  type MeterUploadBatch,
  type MeterUploadTransport,
  type OfflineGapInput,
  type SourceMeterEvent,
  type TaskMeterReport,
  type Usage,
} from '../meter/index.js';

const LOOPBACK = '127.0.0.1';
const UPLOAD_PATH = '/usage/upload';
const OFFLINE_GAP_PATH = '/usage/offline-gap';
const TASK_REPORT_RE = /^\/usage\/tasks\/([^/]+)$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const LOOPBACK_URL_RE = /^http:\/\/127\.0\.0\.1:[0-9]+\/?$/;
const MAX_UPLOAD_BYTES = 256_000;
const MAX_GAP_BYTES = 8_192;

const ALLOWED_USAGE_KEYS = new Set([
  'dedupKey', 'provider', 'installation', 'transcriptId', 'messageId', 'model',
  'observedAt', 'streamSeq', 'isFinal', 'observationKind', 'usageStatus', 'costStatus',
  'usage', 'totalTokens', 'usdCost', 'taskId', 'parentTaskId', 'runId', 'attemptId',
  'sessionId', 'delegateRole', 'workflowVersion',
]);

const ALLOWED_BUCKET_KEYS = new Set(['input', 'output', 'cacheRead', 'cacheWrite5m', 'cacheWrite1h']);

const ALLOWED_EVENT_KEYS = new Set([
  'sourceEventId', 'taskId', 'parentTaskId', 'kind', 'at', 'answered', 'startedAt',
  'endedAt', 'sessionId', 'runId', 'attemptId', 'delegateRole', 'workflowVersion',
  'stage', 'outcome', 'attemptStatus',
]);

const ALLOWED_BATCH_KEYS = new Set(['batchId', 'installation', 'usage', 'events', 'pendingRemainingByTask']);
const ALLOWED_GAP_KEYS = new Set(['installation', 'taskId', 'parentTaskId', 'pendingRecords', 'reason', 'observedAt']);

class RequestError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export class UsageHttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function checkId(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || Buffer.from(value).toString() !== value) {
    throw new RequestError(400, `Invalid ${label}`);
  }
  return value;
}

function checkOptionalId(value: unknown, label: string): string | null {
  if (value === null || value === undefined) return null;
  return checkId(value, label);
}

function checkAllowedKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>, label: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new RequestError(400, `Unexpected ${label} field: ${key}`);
    }
  }
}

function checkCount(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new RequestError(400, `Invalid ${label}`);
  }
  return value;
}

function parseUsageBucket(raw: unknown): Usage {
  if (!isPlainObject(raw)) throw new RequestError(400, 'Invalid usage bucket');
  checkAllowedKeys(raw, ALLOWED_BUCKET_KEYS, 'usage bucket');
  return Object.freeze({
    input: checkCount(raw.input, 'usage.input'),
    output: checkCount(raw.output, 'usage.output'),
    cacheRead: checkCount(raw.cacheRead, 'usage.cacheRead'),
    cacheWrite5m: checkCount(raw.cacheWrite5m, 'usage.cacheWrite5m'),
    cacheWrite1h: checkCount(raw.cacheWrite1h, 'usage.cacheWrite1h'),
  });
}

function parseUsageRecord(raw: unknown, actorInstallation: string): ExtractedUsageRecord {
  if (!isPlainObject(raw)) throw new RequestError(400, 'Invalid usage record');
  checkAllowedKeys(raw, ALLOWED_USAGE_KEYS, 'usage record');

  const provider = checkId(raw.provider, 'provider');
  const installation = checkId(raw.installation, 'installation');
  if (installation !== actorInstallation) {
    throw new RequestError(403, 'Usage record installation does not match authenticated worker');
  }
  const transcriptId = checkId(raw.transcriptId, 'transcriptId');
  const messageId = checkId(raw.messageId, 'messageId');
  const dedupKey = checkId(raw.dedupKey, 'dedupKey');
  const expectedKey = usageDedupKey(provider, installation, transcriptId, messageId);
  if (dedupKey !== expectedKey) {
    throw new RequestError(400, 'Usage dedupKey mismatch');
  }

  const model = checkId(raw.model, 'model');
  const observedAt = checkCount(raw.observedAt, 'observedAt');
  const streamSeq = checkCount(raw.streamSeq, 'streamSeq');
  if (typeof raw.isFinal !== 'boolean') throw new RequestError(400, 'Invalid isFinal');
  if (raw.observationKind !== 'observed' && raw.observationKind !== 'estimated') {
    throw new RequestError(400, 'Invalid observationKind');
  }
  if (raw.usageStatus !== 'observed' && raw.usageStatus !== 'missing') {
    throw new RequestError(400, 'Invalid usageStatus');
  }
  if (raw.costStatus !== 'priced' && raw.costStatus !== 'unpriced' && raw.costStatus !== 'missing-usage') {
    throw new RequestError(400, 'Invalid costStatus');
  }
  const usage = parseUsageBucket(raw.usage);
  const totalTokens = checkCount(raw.totalTokens, 'totalTokens');
  const summed = usage.input + usage.output + usage.cacheRead + usage.cacheWrite5m + usage.cacheWrite1h;
  if (totalTokens !== summed) throw new RequestError(400, 'totalTokens mismatch');
  if (raw.usageStatus === 'missing' && (raw.costStatus !== 'missing-usage' || totalTokens !== 0)) {
    throw new RequestError(400, 'Missing usage record must have zero tokens and missing-usage costStatus');
  }
  if (raw.costStatus === 'priced') {
    if (typeof raw.usdCost !== 'number' || !Number.isFinite(raw.usdCost) || raw.usdCost < 0) {
      throw new RequestError(400, 'Priced usage record requires non-negative usdCost');
    }
  } else if (raw.usdCost !== null) {
    throw new RequestError(400, 'Unpriced or missing-usage record must have null usdCost');
  }
  const taskId = checkId(raw.taskId, 'taskId');
  const parentTaskId = checkOptionalId(raw.parentTaskId, 'parentTaskId');
  if (parentTaskId === taskId) throw new RequestError(400, 'Task cannot be its own parent');

  return Object.freeze({
    dedupKey,
    provider,
    installation,
    transcriptId,
    messageId,
    model,
    observedAt,
    streamSeq,
    isFinal: raw.isFinal,
    observationKind: raw.observationKind,
    usageStatus: raw.usageStatus,
    costStatus: raw.costStatus,
    usage,
    totalTokens,
    usdCost: raw.usdCost,
    taskId,
    parentTaskId,
    runId: checkId(raw.runId, 'runId'),
    attemptId: checkId(raw.attemptId, 'attemptId'),
    sessionId: checkId(raw.sessionId, 'sessionId'),
    delegateRole: checkOptionalId(raw.delegateRole, 'delegateRole'),
    workflowVersion: checkId(raw.workflowVersion, 'workflowVersion'),
  });
}

function parseSourceEvent(raw: unknown): SourceMeterEvent {
  if (!isPlainObject(raw)) throw new RequestError(400, 'Invalid meter event');
  checkAllowedKeys(raw, ALLOWED_EVENT_KEYS, 'meter event');
  try {
    return normalizeSourceEvent(raw as Parameters<typeof normalizeSourceEvent>[0]);
  } catch (error) {
    throw new RequestError(400, error instanceof Error ? error.message : 'Invalid meter event');
  }
}

export function parseUploadBatch(raw: unknown, actorInstallation: string): MeterUploadBatch {
  if (!isPlainObject(raw)) throw new RequestError(400, 'Invalid upload batch');
  checkAllowedKeys(raw, ALLOWED_BATCH_KEYS, 'upload batch');
  const batchId = checkId(raw.batchId, 'batchId');
  const installation = checkId(raw.installation, 'installation');
  if (installation !== actorInstallation) {
    throw new RequestError(403, 'Batch installation does not match authenticated worker');
  }
  if (!Array.isArray(raw.usage) || !Array.isArray(raw.events)) {
    throw new RequestError(400, 'Batch requires usage and events arrays');
  }
  const usage = raw.usage.map((entry) => parseUsageRecord(entry, actorInstallation));
  const events = raw.events.map(parseSourceEvent);

  let pendingRemainingByTask: Record<string, number> | undefined;
  if (raw.pendingRemainingByTask !== undefined) {
    if (!isPlainObject(raw.pendingRemainingByTask)) {
      throw new RequestError(400, 'Invalid pendingRemainingByTask');
    }
    pendingRemainingByTask = {};
    for (const [taskId, remaining] of Object.entries(raw.pendingRemainingByTask)) {
      pendingRemainingByTask[checkId(taskId, 'taskId')] = checkCount(remaining, 'pendingRemainingByTask');
    }
  }

  return Object.freeze({
    batchId,
    installation,
    usage,
    events,
    ...(pendingRemainingByTask ? { pendingRemainingByTask } : {}),
  });
}

function parseOfflineGap(raw: unknown, actorInstallation: string): OfflineGapInput {
  if (!isPlainObject(raw)) throw new RequestError(400, 'Invalid offline gap payload');
  checkAllowedKeys(raw, ALLOWED_GAP_KEYS, 'offline gap');
  const installation = checkId(raw.installation, 'installation');
  if (installation !== actorInstallation) {
    throw new RequestError(403, 'Offline gap installation does not match authenticated worker');
  }
  const taskId = checkId(raw.taskId, 'taskId');
  const parentTaskId = checkOptionalId(raw.parentTaskId, 'parentTaskId');
  const pendingRecords = checkCount(raw.pendingRecords, 'pendingRecords');
  if (pendingRecords < 1) throw new RequestError(400, 'pendingRecords must be >= 1');
  const reason = checkId(raw.reason, 'reason');
  let observedAt: number;
  try {
    observedAt = parseTimestampMs(raw.observedAt as number | string, 'observedAt');
  } catch {
    throw new RequestError(400, 'Invalid observedAt');
  }
  return Object.freeze({ installation, taskId, parentTaskId, pendingRecords, reason, observedAt });
}

function reply(response: ServerResponse, status: number, body: unknown): void {
  if (response.destroyed) return;
  response.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    ...(status >= 400 ? { Connection: 'close' } : {}),
    ...(status === 401 ? { 'WWW-Authenticate': 'Bearer' } : {}),
  });
  response.end(JSON.stringify(body));
}

async function readJson(request: IncomingMessage, limit: number): Promise<unknown> {
  if (Number(request.headers['content-length']) > limit) {
    throw new RequestError(413, 'Request body too large');
  }
  const encoding = request.headers['content-encoding'];
  if (encoding !== undefined && encoding.toLowerCase() !== 'identity') {
    throw new RequestError(415, 'Unsupported content encoding');
  }
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers['content-type'] ?? '')) {
    throw new RequestError(415, 'Expected UTF-8 JSON');
  }

  let bytes = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (bytes > limit) throw new RequestError(413, 'Request body too large');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes)));
  } catch {
    throw new RequestError(400, 'Invalid JSON');
  }
}

function checkQuery(query: URLSearchParams, allowed: readonly string[]): void {
  for (const key of query.keys()) {
    if (!allowed.includes(key) || query.getAll(key).length !== 1) {
      throw new RequestError(400, 'Invalid query parameter');
    }
  }
}

type Principal =
  | { role: 'worker'; id: string }
  | { role: 'reader'; id: string };

export type UsageHttpFixtureOptions = Readonly<{
  workers: readonly string[];
  readers: readonly string[];
  now?: () => number;
}>;

export type UsageHttpFixture = Readonly<{
  url: string;
  workerCredentials: ReadonlyMap<string, string>;
  readerCredentials: ReadonlyMap<string, string>;
  close: () => Promise<void>;
}>;

/**
 * Starts a disposable loopback-only authenticated HTTP server backed by an actual `HubMeterStore`.
 * Workers may only upload usage and offline gaps for their own enrolled installation.
 * Second-device readers may only query read-only task reports.
 */
export async function startUsageHttpFixture(
  hub: HubMeterStore,
  options: UsageHttpFixtureOptions,
): Promise<UsageHttpFixture> {
  const workerCredentials = new Map<string, string>();
  const readerCredentials = new Map<string, string>();
  const principals = new Map<string, Principal>();

  for (const installation of options.workers) {
    const id = checkId(installation, 'worker installation');
    if (workerCredentials.has(id)) throw new Error(`Duplicate worker installation: ${id}`);
    const token = randomBytes(32).toString('base64url');
    workerCredentials.set(id, token);
    principals.set(token, { role: 'worker', id });
  }
  for (const reader of options.readers) {
    const id = checkId(reader, 'reader device');
    if (readerCredentials.has(id)) throw new Error(`Duplicate reader device: ${id}`);
    const token = randomBytes(32).toString('base64url');
    readerCredentials.set(id, token);
    principals.set(token, { role: 'reader', id });
  }

  const server = createServer(
    {
      maxHeaderSize: 8_192,
      headersTimeout: 5_000,
      requestTimeout: 10_000,
      connectionsCheckingInterval: 1_000,
    },
    async (request, response) => {
      try {
        const authHeader = request.headersDistinct.authorization;
        const token = authHeader?.length === 1 ? /^Bearer ([A-Za-z0-9_-]{43})$/.exec(authHeader[0])?.[1] : undefined;
        const principal = token ? principals.get(token) : undefined;
        if (!principal) throw new RequestError(401, 'Invalid fixture credential');

        const target = request.url ?? '';
        const queryIndex = target.indexOf('?');
        const path = queryIndex === -1 ? target : target.slice(0, queryIndex);
        const query = new URLSearchParams(queryIndex === -1 ? '' : target.slice(queryIndex + 1));

        if (path === UPLOAD_PATH) {
          if (request.method !== 'POST') throw new RequestError(405, 'Method not allowed');
          if (principal.role !== 'worker') throw new RequestError(403, 'Reader credential cannot upload usage');
          checkQuery(query, []);
          const batch = parseUploadBatch(await readJson(request, MAX_UPLOAD_BYTES), principal.id);
          try {
            const ack = hub.ingest(batch, { now: options.now });
            return reply(response, 200, ack);
          } catch (error) {
            const message = error instanceof Error ? error.message : 'Usage ingest failed';
            if (message.startsWith('Conflicting ')) throw new RequestError(409, message);
            throw new RequestError(400, message);
          }
        }

        if (path === OFFLINE_GAP_PATH) {
          if (request.method !== 'POST') throw new RequestError(405, 'Method not allowed');
          if (principal.role !== 'worker') throw new RequestError(403, 'Reader credential cannot record offline gaps');
          checkQuery(query, []);
          const gap = parseOfflineGap(await readJson(request, MAX_GAP_BYTES), principal.id);
          hub.recordOfflineGap(gap);
          return reply(response, 200, { recorded: true, installation: gap.installation, taskId: gap.taskId });
        }

        const taskMatch = TASK_REPORT_RE.exec(path);
        if (taskMatch) {
          if (request.method !== 'GET') throw new RequestError(405, 'Method not allowed');
          if (principal.role !== 'reader') throw new RequestError(403, 'Worker credential cannot read reports');
          if (request.headers['transfer-encoding'] || Number(request.headers['content-length']) > 0) {
            throw new RequestError(400, 'Unexpected request body');
          }
          checkQuery(query, ['includeTree']);
          let taskId: string;
          try {
            taskId = checkId(decodeURIComponent(taskMatch[1]), 'taskId');
          } catch {
            throw new RequestError(400, 'Invalid taskId');
          }
          const rawIncludeTree = query.get('includeTree');
          let includeTree = true;
          if (rawIncludeTree !== null) {
            if (rawIncludeTree !== 'true' && rawIncludeTree !== 'false') {
              throw new RequestError(400, 'Invalid includeTree');
            }
            includeTree = rawIncludeTree === 'true';
          }
          return reply(response, 200, hub.report(taskId, { includeTree }));
        }

        throw new RequestError(404, 'Unknown usage fixture route');
      } catch (error) {
        if (error instanceof RequestError) {
          reply(response, error.status, { error: error.message });
        } else {
          reply(response, 500, { error: 'Usage fixture request failed' });
        }
      }
    },
  );
  server.setTimeout(10_000);

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, LOOPBACK, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const { port } = server.address() as AddressInfo;
  return Object.freeze({
    url: `http://${LOOPBACK}:${port}`,
    workerCredentials,
    readerCredentials,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  });
}

function loopbackOrigin(url: string): URL {
  if (!LOOPBACK_URL_RE.test(url)) {
    throw new Error('Expected a loopback usage fixture URL (http://127.0.0.1:<port>)');
  }
  return new URL(url);
}

function sendLoopbackJson<T>(
  origin: URL,
  credential: string,
  method: 'GET' | 'POST',
  path: string,
  payload?: unknown,
): Promise<T> {
  const body = payload === undefined ? undefined : JSON.stringify(payload);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      origin,
      {
        path,
        method,
        agent: false,
        signal: AbortSignal.timeout(10_000),
        headers: {
          Authorization: `Bearer ${credential}`,
          ...(body === undefined
            ? {}
            : {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(body),
              }),
        },
      },
      async (response) => {
        try {
          const chunks: Buffer[] = [];
          for await (const chunk of response as AsyncIterable<Buffer>) chunks.push(chunk);
          if (chunks.length === 0) {
            throw new UsageHttpError(response.statusCode ?? 0, 'Empty or dropped reply');
          }
          const json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
          if (response.statusCode !== 200) {
            throw new UsageHttpError(response.statusCode ?? 0, json?.error ?? 'Usage request failed');
          }
          resolve(json as T);
        } catch (error) {
          reject(error);
        }
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

/**
 * Authenticated loopback `MeterUploadTransport` used by a disposable worker's `LocalMeterJournal`.
 */
export class UsageHttpClient implements MeterUploadTransport {
  readonly #origin: URL;
  readonly installation: string;
  readonly #credential: string;

  constructor(url: string, installation: string, credential: string) {
    this.#origin = loopbackOrigin(url);
    this.installation = checkId(installation, 'installation');
    if (!TOKEN_RE.test(credential)) throw new Error('Invalid fixture credential');
    this.#credential = credential;
  }

  async upload(batch: MeterUploadBatch): Promise<MeterUploadAck> {
    if (batch.installation !== this.installation) {
      throw new Error(`Client installation ${this.installation} cannot upload for ${batch.installation}`);
    }
    return sendLoopbackJson<MeterUploadAck>(this.#origin, this.#credential, 'POST', UPLOAD_PATH, batch);
  }

  async reportOfflineGap(gap: OfflineGapInput): Promise<void> {
    if (gap.installation !== this.installation) {
      throw new Error(`Client installation ${this.installation} cannot report gap for ${gap.installation}`);
    }
    await sendLoopbackJson(this.#origin, this.#credential, 'POST', OFFLINE_GAP_PATH, gap);
  }
}

/**
 * Authenticated loopback read-only client representing a second device querying the hub
 * independently of any worker.
 */
export class UsageReportClient {
  readonly #origin: URL;
  readonly deviceId: string;
  readonly #credential: string;

  constructor(url: string, deviceId: string, credential: string) {
    this.#origin = loopbackOrigin(url);
    this.deviceId = checkId(deviceId, 'deviceId');
    if (!TOKEN_RE.test(credential)) throw new Error('Invalid fixture credential');
    this.#credential = credential;
  }

  report(taskId: string, options: { includeTree?: boolean } = {}): Promise<TaskMeterReport> {
    const id = checkId(taskId, 'taskId');
    const suffix = options.includeTree === undefined ? '' : `?includeTree=${String(options.includeTree)}`;
    return sendLoopbackJson<TaskMeterReport>(
      this.#origin,
      this.#credential,
      'GET',
      `/usage/tasks/${encodeURIComponent(id)}${suffix}`,
    );
  }
}

export type DropReplyRelay = Readonly<{
  url: string;
  stats: () => Readonly<{ forwarded: number; dropped: number; upstreamStatuses: readonly number[] }>;
  close: () => Promise<void>;
}>;

/**
 * Loopback fault-injecting relay that forwards authenticated POST uploads to the hub,
 * waits for the hub's committed HTTP response, and destroys the downstream socket before
 * the worker receives the reply.
 */
export async function startDropReplyRelay(
  upstreamUrl: string,
  options: { dropNextPosts?: number } = {},
): Promise<DropReplyRelay> {
  const upstreamOrigin = loopbackOrigin(upstreamUrl);
  let remainingDrops = options.dropNextPosts ?? 1;
  if (!Number.isSafeInteger(remainingDrops) || remainingDrops < 0) {
    throw new Error('Invalid dropNextPosts');
  }
  let forwarded = 0;
  let dropped = 0;
  const upstreamStatuses: number[] = [];

  const relay = createServer((incoming, outgoing) => {
    forwarded += 1;
    const shouldDrop = incoming.method === 'POST' && remainingDrops > 0;
    if (shouldDrop) remainingDrops -= 1;

    const upstream = httpRequest(
      upstreamOrigin,
      {
        path: incoming.url,
        method: incoming.method,
        headers: incoming.headers,
        agent: false,
      },
      (response) => {
        if (typeof response.statusCode === 'number') {
          upstreamStatuses.push(response.statusCode);
        }
        if (shouldDrop) {
          dropped += 1;
          response.resume();
          response.once('end', () => {
            outgoing.destroy();
          });
          response.once('error', () => {
            outgoing.destroy();
          });
          return;
        }
        outgoing.writeHead(response.statusCode ?? 502, response.headers);
        response.pipe(outgoing);
      },
    );
    upstream.on('error', () => outgoing.destroy());
    incoming.pipe(upstream);
  });

  await new Promise<void>((resolve, reject) => {
    relay.once('error', reject);
    relay.listen(0, LOOPBACK, () => {
      relay.off('error', reject);
      resolve();
    });
  });

  const { port } = relay.address() as AddressInfo;
  return Object.freeze({
    url: `http://${LOOPBACK}:${port}`,
    stats: () =>
      Object.freeze({
        forwarded,
        dropped,
        upstreamStatuses: Object.freeze([...upstreamStatuses]),
      }),
    close: () =>
      new Promise<void>((resolve, reject) => {
        relay.close((error) => (error ? reject(error) : resolve()));
        relay.closeAllConnections();
      }),
  });
}
