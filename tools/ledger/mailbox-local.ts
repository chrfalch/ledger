// @ref LLP 0004 "At most once per start id": this machine's lock and launch log for each start id, outside git.
import { createHash } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fail } from './failure.js';
import { withLockIfFree } from './lock.js';
import { isMailboxId, isTime } from './mailbox.js';
import { runClock } from './run-io.js';

/** The folder of this machine's locks and launch logs: outside git, so a rewrite of the store's history cannot make it forget an attempt. */
export const localMailboxFolder = (home: string): string => path.join(home, '.claude', 'ledger-mailbox');

const checkedId = (id: string): string => (isMailboxId(id) ? id : fail(`"${id}" is not a mailbox id, so it names no lock or launch log.`));

export const launchLogFile = (home: string, id: string): string => path.join(localMailboxFolder(home), `${checkedId(id)}.jsonl`);

/** Which way an id goes: a request through the store's mailbox, or a launch through T3's MCP tools on this machine. */
export type LaunchPath = 'mailbox' | 'mcp';

/**
 * What an attempt launches: the project root and the SHA-256 of the message, so a restart looks for its thread where it
 * was started, and never takes a request that changed since for the one it launched.
 */
export type LaunchTarget = { root: string; messageSha256: string };

/**
 * `attempt` is when the launch began; `thread` the thread t3 gave back for it, and `projectId` the project t3 said it
 * opened in; `dropped` that t3 never ran for it.
 */
export type LaunchAttempt = { attempt: string; thread?: string; projectId?: string; dropped?: true } & Partial<LaunchTarget>;

export const messageSha256 = (message: string): string => createHash('sha256').update(message).digest('hex');

/** `requestPushTried`: a push of a request for the id was tried, so the remote may hold one, whatever that try returned. */
export type LaunchHistory = { path?: LaunchPath; requestPushTried?: true; attempts: LaunchAttempt[] };

/** The launch log of one id, as its lock's holder reads and writes it. Each write is on disk before it returns. */
export type LaunchLog = {
  read(): LaunchHistory;
  /** Records the path once: the same path again changes nothing, and another is refused. */
  recordPath(path: LaunchPath): void;
  /** Before a push of a request for an id that goes by the mailbox: a push that fails may have landed all the same. */
  recordRequestPushTried(): void;
  /** `target` is what a mailbox launch launches; an MCP launch logs none. */
  recordAttempt(attempt: string, target?: LaunchTarget): void;
  recordThread(attempt: string, thread: string, projectId?: string): void;
  /** Only for an attempt t3 provably never ran for, so it holds no later launch back. */
  recordDropped(attempt: string): void;
};

type Entry =
  | { path: LaunchPath; at: string }
  | { requestPush: 'tried'; at: string }
  | ({ attempt: string; at: string } & Partial<LaunchTarget>)
  | { attempt: string; thread: string; projectId?: string; at: string }
  | { attempt: string; dropped: true; at: string };

function entryOf(line: string): Entry | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const { path: way, requestPush, attempt, thread, projectId, dropped, root, messageSha256: sha, at } = value as Record<string, unknown>;
  if (!isTime(at)) return undefined;
  if (way !== undefined) return way === 'mailbox' || way === 'mcp' ? { path: way, at } : undefined;
  if (requestPush !== undefined) return requestPush === 'tried' ? { requestPush, at } : undefined;
  if (!isTime(attempt) || (thread !== undefined && dropped !== undefined)) return undefined;
  if (dropped !== undefined) return dropped === true ? { attempt, dropped, at } : undefined;
  if (thread === undefined) {
    // An attempt logged before attempts named their target has neither; a restart then launches nothing for it.
    if (root === undefined && sha === undefined) return { attempt, at };
    return typeof root === 'string' && root !== '' && typeof sha === 'string' && /^[0-9a-f]{64}$/.test(sha) ? { attempt, root, messageSha256: sha, at } : undefined;
  }
  if (typeof thread !== 'string' || thread === '') return undefined;
  if (projectId === undefined) return { attempt, thread, at };
  return typeof projectId === 'string' && projectId !== '' ? { attempt, thread, projectId, at } : undefined;
}

/** Adds `entry` to `history`; the reason it cannot follow the entries before it, if it cannot. */
function add(history: LaunchHistory, entry: Entry): string | undefined {
  if ('path' in entry) {
    if (history.path !== undefined && history.path !== entry.path) return `the id goes by ${history.path}, so it cannot go by ${entry.path} too`;
    history.path = entry.path;
    return undefined;
  }
  if ('requestPush' in entry) {
    if (history.path !== 'mailbox') return 'a request is pushed only for an id that goes by the mailbox';
    history.requestPushTried = true;
    return undefined;
  }
  const logged = history.attempts.find(({ attempt }) => attempt === entry.attempt);
  if (!('thread' in entry) && !('dropped' in entry)) {
    if (logged !== undefined) return `the attempt of ${entry.attempt} is logged already`;
    history.attempts.push({ attempt: entry.attempt, ...('root' in entry && entry.root !== undefined ? { root: entry.root, messageSha256: entry.messageSha256 } : {}) });
    return undefined;
  }
  if (logged === undefined) return `no attempt of ${entry.attempt} is logged`;
  if (logged.thread !== undefined) return `the attempt of ${entry.attempt} has the thread ${logged.thread} already`;
  if (logged.dropped) return `the attempt of ${entry.attempt} was dropped`;
  if ('thread' in entry) Object.assign(logged, { thread: entry.thread }, entry.projectId === undefined ? {} : { projectId: entry.projectId });
  else logged.dropped = true;
  return undefined;
}

/** The history the log of `id` holds, and the length in bytes of the entries that make it up. */
function readLog(file: string, id: string): { history: LaunchHistory; intact: number } {
  const bytes = existsSync(file) ? readFileSync(file) : Buffer.alloc(0);
  // Each entry is written with its newline last and is on disk before its write returns, so text after the last
  // newline is a write a crash cut short, which nothing acted on.
  const intact = bytes.lastIndexOf(0x0a) + 1;
  const history: LaunchHistory = { attempts: [] };
  bytes.subarray(0, intact).toString('utf8').split('\n').slice(0, -1).forEach((line, index) => {
    const entry = entryOf(line);
    const problem = entry === undefined ? 'it is not a log entry' : add(history, entry);
    if (problem !== undefined) {
      fail(
        `Line ${index + 1} of the launch log ${file} cannot be read: ${problem}. No launch of this start goes on until the log is fixed or removed. ` +
          `Removing it forgets the start's attempts, so first check with \`t3 thread list\` that no thread whose first message names #start:${id} is running.`,
      );
    }
  });
  return { history, intact };
}

function syncFolder(folder: string): void {
  const descriptor = openSync(folder, 'r');
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

/**
 * Appends `entry` after the first `intact` bytes of the log, dropping a torn write past them, and flushes it to disk. A
 * new log flushes its folder, and the folder's own entry in its parent, as the lock may have made the folder just before.
 */
function append(file: string, intact: number, entry: Entry): void {
  const folder = path.dirname(file);
  mkdirSync(folder, { recursive: true });
  const isNew = !existsSync(file);
  const descriptor = openSync(file, 'a');
  try {
    ftruncateSync(descriptor, intact);
    writeFileSync(descriptor, `${JSON.stringify(entry)}\n`);
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  if (isNew) {
    syncFolder(folder);
    syncFolder(path.dirname(folder));
  }
}

/** The log of `id` in `file`, which takes calls only while `isOpen`: while the work it was given to runs, under the lock. */
function launchLog(file: string, id: string, isOpen: () => boolean): LaunchLog {
  const current = (): { history: LaunchHistory; intact: number } => (isOpen() ? readLog(file, id) : fail(`The launch log ${file} was used once its lock was released.`));
  const write = (entry: Entry): void => {
    const { history, intact } = current();
    const problem = add(history, entry);
    if (problem !== undefined) fail(`Nothing was written to the launch log ${file}: ${problem}.`);
    append(file, intact, entry);
  };
  const at = (): string => runClock().now().toISOString();
  return {
    read: () => current().history,
    recordPath: (way) => {
      if (current().history.path !== way) write({ path: way, at: at() });
    },
    recordRequestPushTried: () => write({ requestPush: 'tried', at: at() }),
    recordAttempt: (attempt, target) => write({ attempt, ...target, at: at() }),
    recordThread: (attempt, thread, projectId) => write({ attempt, thread, ...(projectId === undefined ? {} : { projectId }), at: at() }),
    recordDropped: (attempt) => write({ attempt, dropped: true, at: at() }),
  };
}

const isThenable = (value: unknown): boolean => typeof value === 'object' && value !== null && typeof (value as { then?: unknown }).then === 'function';

/**
 * The launch logs whose lock this process holds. Launches run synchronously, so another take of one in this process is
 * nested in the work of the first, such as a launch a t3 call of the first runs; it goes on, where a wait would wait for itself.
 */
const held = new Set<string>();

/**
 * Runs `work` with the launch log of `id` while this process holds its lock; 'busy' at once while another process holds
 * it. The lock is kept for as long as its process runs, however long a launch takes; one whose process is gone is taken
 * over. `work` must be synchronous: the lock is released when it returns.
 */
export function withLaunchLog<T>(home: string, id: string, work: (log: LaunchLog) => T): { value: T } | 'busy' {
  const file = launchLogFile(home, id);
  let released = false;
  const run = (): T => {
    try {
      const value = work(launchLog(file, id, () => !released));
      if (isThenable(value)) fail(`The work under the lock of ${id} returned a promise, which would go on once the lock is released.`);
      return value;
    } finally {
      released = true;
    }
  };
  if (held.has(file)) return { value: run() };
  const target = path.join(localMailboxFolder(home), id);
  return withLockIfFree(target, () => {
    held.add(file);
    try {
      return run();
    } finally {
      held.delete(file);
    }
  }, { keepWhileRunning: true });
}
