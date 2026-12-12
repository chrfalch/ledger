import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { startMarker } from './start-marker.js';

export { startMarker };
// A start on another machine is a request in the store; t3Client stays the one module every start goes through.
export { checkMcpLaunch, requestStart, type McpCheck, type RequestedStart, type StartRequestInput } from './start-request.js';

export type T3Failure =
  | { kind: 'missing' }
  | { kind: 'failed'; exitCode: number; message: string }
  | { kind: 'unknown'; message: string };

type TimeoutOptions = { timeoutMs?: number };
/** `itemCount` is how many messages the thread holds, when t3 says. */
type Thread = { threadId: string; title: string; createdAt: string; itemCount?: number };
type Message = { role: string; text: string };
type T3Result = { kind: 'ok'; stdout: string; stderr: string } | T3Failure;

const TIMEOUT_MS = 15_000;
const START_TIMEOUT_MS = 60_000;
/** How much earlier than the reservation the target's clock may stamp a thread it made for it. */
const CLOCK_MARGIN_MS = 5 * 60_000;
/** `thread show --messages <n>` gives the latest n, so a thread whose count t3 does not give is shown up to this many. */
const ALL_MESSAGES = 10_000;
/** Messages that may land between the list and the show, which would push the first message out of the latest n. */
const LANDED_MEANWHILE = 100;

function t3Result(result: SpawnSyncReturns<string>): T3Result {
  const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ENOENT') return { kind: 'missing' };
  if (code === 'ETIMEDOUT') return { kind: 'unknown', message: 't3 timed out' };
  if (result.error) return { kind: 'unknown', message: result.error.message };
  if (result.status === null) return { kind: 'unknown', message: `t3 stopped (${result.signal ?? 'no exit status'})` };
  const stderr = result.stderr ?? '';
  if (result.status !== 0) return { kind: 'failed', exitCode: result.status, message: stderr.split(/\r?\n/, 1)[0] };
  return { kind: 'ok', stdout: result.stdout ?? '', stderr };
}

const runT3 = (args: string[], timeout: number, input?: string): SpawnSyncReturns<string> =>
  spawnSync('t3', args, { encoding: 'utf8', stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], timeout, input, maxBuffer: 64 * 1024 * 1024 });

function t3(args: string[], timeout: number, input?: string): T3Result {
  return t3Result(runT3(args, timeout, input));
}

function parseJson(stdout: string): unknown {
  try {
    return JSON.parse(stdout);
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

let idempotencyKeySupported: boolean | undefined;

export function supportsIdempotencyKey({ timeoutMs = TIMEOUT_MS }: TimeoutOptions = {}): boolean {
  if (idempotencyKeySupported !== undefined) return idempotencyKeySupported;
  const result = t3(['thread', 'start', '--help'], timeoutMs);
  if (result.kind !== 'ok') return false;
  idempotencyKeySupported = /(?:^|[^\w-])--idempotency-key(?![\w-])/.test(`${result.stdout}\n${result.stderr}`);
  return idempotencyKeySupported;
}

/** The provider instance and model a thread runs with, as `t3 thread start --provider --model` take them. */
export type ThreadModel = { provider: string; model: string };

/** `projectId` is the project t3 started the thread in, when it says. */
export function startThread(project: string, message: string, opts: TimeoutOptions & { idempotencyKey?: string; title?: string; model?: ThreadModel } = {}): { kind: 'started'; threadId: string; projectId?: string } | T3Failure {
  const args = ['thread', 'start', '--json'];
  if (opts.title !== undefined) args.push('--title', opts.title);
  if (opts.model !== undefined) args.push('--provider', opts.model.provider, '--model', opts.model.model);
  if (opts.idempotencyKey !== undefined && supportsIdempotencyKey(opts)) args.push('--idempotency-key', opts.idempotencyKey);
  const result = t3([...args, project, '-'], opts.timeoutMs ?? START_TIMEOUT_MS, message);
  // Until t3 has exit codes for a refusal, a failed start may still have made the thread.
  if (result.kind === 'failed') return { kind: 'unknown', message: `t3 exited ${result.exitCode}: ${result.message}` };
  if (result.kind !== 'ok') return result;
  const data = parseJson(result.stdout);
  if (isRecord(data)) {
    const projectId = typeof data.projectId === 'string' && data.projectId ? { projectId: data.projectId } : {};
    if (typeof data.threadId === 'string' && data.threadId) return { kind: 'started', threadId: data.threadId, ...projectId };
    if (typeof data.id === 'string' && data.id) return { kind: 'started', threadId: data.id, ...projectId };
  }
  return { kind: 'unknown', message: 't3 thread start did not return a thread ID' };
}

/**
 * Gives the folder `root` a project of its own, so a thread started by that path opens there rather than in a project of
 * a folder around it. An active project already at the root counts as added; t3 restores an archived one.
 */
export function addProject(root: string, { timeoutMs = TIMEOUT_MS }: TimeoutOptions = {}): { kind: 'added' } | T3Failure {
  const ran = runT3(['project', 'add', root], timeoutMs);
  const result = t3Result(ran);
  // t3 has no exit code of its own for it, so its words tell (project.ts:544-549 at tag v0.1.10).
  if (result.kind === 'failed' && /An active project already exists/.test(ran.stderr ?? '')) return { kind: 'added' };
  return result.kind === 'ok' ? { kind: 'added' } : result;
}

export function listThreads(project: string, { timeoutMs = TIMEOUT_MS }: TimeoutOptions = {}): { kind: 'ok'; threads: Thread[] } | T3Failure {
  const result = t3(['thread', 'list', '--project', project, '--json'], timeoutMs);
  if (result.kind !== 'ok') return result;
  const data = parseJson(result.stdout);
  const invalid = { kind: 'unknown', message: 't3 thread list returned an invalid thread list' } as const;
  if (!Array.isArray(data)) return invalid;
  const threads: Thread[] = [];
  for (const thread of data as unknown[]) {
    if (!isRecord(thread)) return invalid;
    const { threadId, title, createdAt, itemCount } = thread;
    if (typeof threadId !== 'string' || !threadId || typeof title !== 'string' || typeof createdAt !== 'string' || !Number.isFinite(Date.parse(createdAt))) return invalid;
    threads.push({ threadId, title, createdAt, ...(typeof itemCount === 'number' && Number.isSafeInteger(itemCount) && itemCount >= 0 ? { itemCount } : {}) });
  }
  return { kind: 'ok', threads };
}

export function threadMessages(thread: string, count: number, { timeoutMs = TIMEOUT_MS }: TimeoutOptions = {}): { kind: 'ok'; messages: Message[] } | T3Failure {
  const result = t3(['thread', 'show', thread, '--messages', String(count), '--json'], timeoutMs);
  if (result.kind !== 'ok') return result;
  const data = parseJson(result.stdout);
  const invalid = { kind: 'unknown', message: 't3 thread show returned an invalid message list' } as const;
  if (!isRecord(data) || !Array.isArray(data.messages)) return invalid;
  const messages: Message[] = [];
  for (const message of data.messages as unknown[]) {
    if (!isRecord(message) || typeof message.role !== 'string' || typeof message.text !== 'string') return invalid;
    messages.push({ role: message.role, text: message.text });
  }
  return { kind: 'ok', messages };
}

export function sendMessage(thread: string, message: string, { timeoutMs = TIMEOUT_MS }: TimeoutOptions = {}): { kind: 'sent' } | T3Failure {
  const result = t3(['thread', 'send', thread, '-'], timeoutMs, message);
  return result.kind === 'ok' ? { kind: 'sent' } : result;
}

export function findStartThread(project: string, startId: string, since: string, opts: TimeoutOptions = {}): { kind: 'found'; threadId: string } | { kind: 'none' } | T3Failure {
  if (!/^[A-Za-z0-9_-]+$/.test(startId)) throw new Error(`not a start id: ${startId}`);
  const sinceTime = Date.parse(since);
  if (!Number.isFinite(sinceTime)) throw new Error(`not a time: ${since}`);
  const listed = listThreads(project, opts);
  if (listed.kind !== 'ok') return listed;
  const marker = startMarker(startId);
  for (const { threadId, createdAt, itemCount } of listed.threads) {
    if (Date.parse(createdAt) < sinceTime - CLOCK_MARGIN_MS) continue;
    const shown = threadMessages(threadId, itemCount === undefined ? ALL_MESSAGES : itemCount + LANDED_MEANWHILE, opts);
    if (shown.kind !== 'ok') return shown;
    if (shown.messages.some(({ text }) => marker.test(text))) return { kind: 'found', threadId };
  }
  return { kind: 'none' };
}
