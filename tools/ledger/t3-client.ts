import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { startMarker } from './start-marker.js';

export { startMarker };
// A start on another machine is a request in the store; t3Client stays the one module every start goes through.
export { checkMcpLaunch, claimMcpLaunch, dropRelay, requestMayBeOut, requestStart, type McpCheck, type McpClaim, type RequestedStart, type StartRequestInput } from './start-request.js';
// So is a send, which t3Client delivers at once when it is for this machine.
export { requestSend, type DeliveredSend, type RequestedSend, type SendRequestInput, type SendT3 } from './send-request.js';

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

/**
 * How a `t3 thread send` ended: `failed` only on an error that proves T3 delivered nothing, so the send may be tried
 * again; `unknown` whenever it may have been delivered, so it never is. `delivery` says how the thread took it, such as
 * `answered`: as the answer to the one question it waited on.
 */
export type MessageDelivery = { kind: 'sent'; delivery?: string } | { kind: 'failed'; error: string } | { kind: 'unknown'; reason: string };

/** A send that times out may have been delivered and is never tried again, so it gets as long as a thread start. */
const SEND_TIMEOUT_MS = START_TIMEOUT_MS;

const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The hints T3 may add to a thread it did not find (`threadNotFound`, apps/server/src/mcp/threadAccess.ts:113-128). */
const NOT_FOUND_HINTS = '( Did you mean `[^`]+`\\?)?( Thread ids belong to one environment: for a thread on a linked one, find it with `t3_environment_links` and pass its `environmentId` to a tool that takes one\\.)?';

/** T3's refusal of a send to `thread`, which it does not know (apps/server/src/mcp/threadAccess.ts:336-341 and 350-354). */
const notFound = (thread: string): RegExp => new RegExp(`^(The thread|Thread ${escaped(thread)}) was not found\\.${NOT_FOUND_HINTS}$`);

/** Whether `error`, the error of a `failed` delivery to `thread`, says T3 has no such thread. */
export const isThreadNotFound = (thread: string, error: string): boolean => notFound(thread).test(error);

/**
 * The stderr, but for its trailing newlines, with which `t3 thread send` exits 1 when it provably delivered nothing to
 * `thread`: the CLI stopped before it called a tool, or the server refused the call before it dispatched anything. Each
 * is all of it, as pingdotgg/t3code words it.
 */
function refusals(thread: string): RegExp[] {
  const id = escaped(thread);
  return [
    // apps/server/src/cli/thread.ts:61-69, 312, 966, 1119-1133, 92-101 and 205-212
    /^No running T3 Code server uses .+\. Start T3 Code, then retry\.$/,
    /^The message is empty\.$/,
    new RegExp(`^'${id}' is not a thread id\\.$`),
    // T3 takes a send to a thread that waits on one question as its answer, so it raises this only from two on.
    new RegExp(`^Thread ${id} is waiting on ([2-9]|[1-9]\\d+) questions\\. Answer them in T3 Code\\.$`),
    /^This T3 Code server has no (t3_thread_send|t3_pending_request) tool\. Update T3 Code, then retry\.$/,
    /^The server refused the arguments: .*$/,
    // t3_pending_request's readThread and t3_thread_send's loadTargetThread, before any dispatch:
    // apps/server/src/mcp/threadAccess.ts:336-341 and 350-354, OrchestratorMcpService.ts:1620-1634
    notFound(thread),
    // The caller's access, checked before the tool runs: McpToolAccess.ts:124-135, threadAccess.ts:168-176,
    // OrchestratorMcpService.ts:1538-1546
    /^This tool changes the environment, and this MCP client was approved for read-only access\.$/,
    /^This credential cannot control threads\.$/,
    /^This MCP credential does not grant orchestration capabilities\.$/,
  ];
}

/**
 * Sends `text` to `thread` once, on stdin. A t3 that cannot be run, or one that exits 1 with one of `refusals` as its
 * whole stderr, has sent nothing: `failed`. Exit 0 is `sent`, with the delivery its JSON names when it prints one.
 * Anything else may have been delivered: `unknown`.
 */
export function deliverMessage(thread: string, text: string, { timeoutMs = SEND_TIMEOUT_MS }: TimeoutOptions = {}): MessageDelivery {
  const ran = runT3(['thread', 'send', '--json', thread, '-'], timeoutMs, text);
  const error = ran.error as NodeJS.ErrnoException | undefined;
  if (error?.code === 'EACCES') return { kind: 'failed', error: `t3 cannot be run: ${error.message}` };
  const result = t3Result(ran);
  if (result.kind === 'missing') return { kind: 'failed', error: 't3 is not on the PATH of this machine' };
  if (result.kind === 'ok') {
    const data = parseJson(result.stdout);
    const delivery = isRecord(data) && typeof data.delivery === 'string' && /^\S+$/.test(data.delivery) ? data.delivery : undefined;
    return { kind: 'sent', ...(delivery === undefined ? {} : { delivery }) };
  }
  if (result.kind === 'unknown') return { kind: 'unknown', reason: result.message };
  // t3Result keeps the first line only, and more after a refusal may tell of a send that went on.
  const stderr = (ran.stderr ?? '').replace(/(\r?\n)+$/, '');
  if (result.exitCode === 1 && refusals(thread).some((refusal) => refusal.test(stderr))) return { kind: 'failed', error: stderr };
  return { kind: 'unknown', reason: `t3 exited ${result.exitCode}${stderr === '' ? ' with no error text' : `: ${stderr}`}` };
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
