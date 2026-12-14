import { execFile, spawn, spawnSync } from 'node:child_process';
import { mkdirSync, watch } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { activityLogFile, readActivityAfter, type ActivityEntry, type ActivityPosition } from './activity-log.js';
import { boardRows, buildBoards, liveRepos, repoKeyOf, type RepoSources, type TaskBoard } from './board.js';
import { localBoardSources, type BoardSources } from './board-sources.js';
import { clonePaths } from './clone.js';
import { fail, Failure, NEEDS_OPERATOR } from './failure.js';
import { fileStoreRoots } from './file-store.js';
import { parsePrFacts, pinnedPrFactsArgs, prQuery } from './git.js';
import { parseHostRecord, type HostRecord } from './hosts.js';
import { isRepoKeyShape } from './format.js';
import { isLabel } from './labels.js';
import { holdLock, lockHolder } from './lock.js';
import { ledgerBin, ledgerPaths, samePath } from './paths.js';
import { reviewStateOf } from './review-state.js';
import { HTTPS_PORT, hubHost, readHubPort, readServeHub, readStorage, validHost, type ServeHub } from './settings.js';
import { sqliteFile } from './sqlite-store.js';
import { byCodeUnit } from './store.js';
import { pageBuilder, pageCache, type PageBuild } from './web-build.js';

export const DEFAULT_PORT = 7420;
const HOST = '127.0.0.1';
const KEEP_ALIVE_MS = 15_000;
const STDERR_TAIL_LINES = 20;
const MAX_CLI_RUNS = 4;
const MAX_GH_RUNS = 2;
const PULL_EVERY_MS = 60_000;
const PR_EVERY_MS = 180_000;
const DEBOUNCE_MS = 500;
/** Shorter than DEBOUNCE_MS: an append reads one file, and the console should feel live. */
const ACTIVITY_DELAY_MS = 150;
const ACTIVITY_HELD = 200;
/** A gh that hangs would hold one of the two gh slots, and with it every later PR poll. */
const GH_TIMEOUT_MS = 30_000;
const MAX_BODY_BYTES = 16 * 1024;
const LIST_ARGS = ['list', '--archived', '--json', '--no-pr-check'];
const PULL_ARGS = ['store', 'pull', '--json'];
const HOSTS_ARGS = ['hosts', '--json'];
const PICKUP_ARGS = ['mailbox', 'pickup', '--json'];
const REPORT_ARGS = ['mailbox', 'report', '--json'];
/** The read that says what the folder `folder` holds now: the main checkout there and the key of its repo. */
const sessionArgs = (folder: string): string[] => ['session', '--json', '--', folder];

export type CliRun = { code: number; stdout: string; stderr: string };
/** A `read` only reads, such as `ledger list`, and so must not push; any other command is a `write`. */
export type CliKind = 'read' | 'write';
/** What a command gets besides its words: text on stdin, and the folder it runs in, for a command that takes its repo from that alone. */
export type CliInput = { stdin?: string; cwd?: string };
/** Runs the ledger command line with `args`, without `ledger` itself, and gives what it printed; stops it once `signal` aborts. */
export type CliRunner = (args: string[], signal: AbortSignal, kind: CliKind, input?: CliInput) => Promise<CliRun>;

/** What GitHub says of a PR; a PR whose draft flag is left out gets no review state, and one whose thread count is left out is ready. */
export type PrState = { state: string; mergedAt: string | null; isDraft?: boolean; unresolvedThreads?: number };
/**
 * Asks GitHub about the PR `pr`, a URL, or else one the checkout `main` names, such as a number: with the GraphQL query
 * of `prFactsArgs`, or with `stateOnly`, for a PR that query cannot name, with gh pr view for its state and merge time
 * alone. Stops once `signal` aborts.
 */
export type GhRunner = (task: { pr: string; main?: string; stateOnly?: boolean }, signal: AbortSignal) => Promise<PrState>;
export type PrChange = { repo: string; slug: string; url: string; state: string; previous: string; mergedAt: string | null };

/** Calls `callback` once after `ms`, unless the function it gives back is called first. */
export type Schedule = (callback: () => void, ms: number) => () => void;
/**
 * Watches `target` and everything under it, or with `recursive` false the folder `target` and its own entries alone;
 * `file` is the changed path relative to it, when the platform says.
 */
export type PathWatcher = (target: string, onChange: (file?: string) => void, onError: (error: Error) => void, recursive?: boolean) => { close(): void };

export type ChangeOptions = {
  /** What the store keeps its tasks in: `storePaths` of the server's home. */
  storePaths: readonly string[];
  print: (text: string) => void;
  gh: GhRunner;
  /** Called when a PR's state differs from the one the poll before saw. */
  onPrChange?: (change: PrChange) => void;
  pullEveryMs?: number;
  prEveryMs?: number;
  /** How long after the first load of the list the first PR poll runs, `prEveryMs` by default; 0 runs it at once, as ledger serve does. */
  firstPrPollMs?: number;
  debounceMs?: number;
  watchPath?: PathWatcher;
  schedule?: Schedule;
  /**
   * Reads what the board of a repo is built from, for each repo with a live task, at each load of the list and each PR poll.
   * With it, hello and snapshot carry `boards`, the task board of each of those repos by its key, beside `tasks`.
   */
  boardSources?: BoardSources;
  /** With it, hello carries the last 200 entries of this home's activity log, and each entry added later is sent as `activity`. */
  activityHome?: string;
  /** With it, hello and snapshot carry `machines`, the host record of each machine, read with ledger hosts --json at each load of the list. */
  machines?: boolean;
  /**
   * With it, the server asks it at its start and after each store pull that works, and while it gives true runs ledger
   * mailbox pickup, then ledger mailbox report, one at a time, and prints what they did.
   */
  mailboxOn?: () => boolean;
};

/**
 * How ledger serve keeps this machine's host record for the mailbox (LLP 0004 "No mailbox", "Rollout"): `noteCommit`
 * writes the commit it runs from, `writersOn` says whether the mailbox writers are on as of the last pull, and `open`
 * and `close` write and remove the field that says it takes requests.
 */
export type ServeMailbox = { noteCommit(): void; writersOn(): boolean; open(): void; close(): void };

export type LedgerServer = {
  /** http://127.0.0.1:<port> */
  url: string;
  address: AddressInfo;
  /** Where the hub port listens; undefined without `hub`. */
  hubAddress?: AddressInfo;
  /** Sends `event`, with `data` as JSON, to every open /events stream. */
  broadcast(event: string, data: unknown): void;
  /** Ends the event streams, stops listening and gives the lock back; safe to call again. */
  close(): Promise<void>;
};

export type ServerOptions = {
  /** 0 for any free port. */
  port: number;
  lockPath: string;
  run: CliRunner;
  keepAliveMs?: number;
  /**
   * Keeps the task list `ledger list` prints, reads it again when the store changes, and sends each new version and each
   * PR state change to the open streams, and marks a waiting task done once GitHub says its PR is merged. Without it, the server
   * only answers requests.
   */
  changes?: ChangeOptions;
  /** The folder of the built page that GET / gives, or what builds it and gives that folder; without it, / is no route. */
  webDist?: string | PageBuild;
  /** With it, the server listens on a second port, the hub port, for Tailscale Serve. */
  hub?: HubListener;
  /**
   * The host label of this machine. The boards name it as the machine of each running task not on another machine, and
   * its host record names the checkout of a repo that no live task of it names here, where a task of it is written.
   */
  thisHost?: string;
};

/**
 * The hub of "serve.hub": the port the server listens on for Tailscale Serve, besides its own, and what reads the
 * setting. That port serves only what `read` allows, and `read` runs for each request, so that a change of the logins
 * needs no restart.
 */
export type HubListener = { port: number; read: () => ServeHub | undefined };

/** What `read` gives; undefined for a setting it finds broken, which costs only the hub. */
function hubOrNone(read: () => ServeHub | undefined): ServeHub | undefined {
  try {
    return read();
  } catch (error) {
    if (error instanceof Failure) return undefined;
    throw error;
  }
}

/**
 * The hub that ledger serve on `port` listens for: on "serve.hubPort", else on the port after `port`; undefined while
 * "serve.hub" is not set, or not valid. Fails for a hub port that is no port.
 */
export function hubListener(home: string, port: number): HubListener | undefined {
  const read = (): ServeHub | undefined => readServeHub(home);
  return hubOrNone(read) === undefined ? undefined : { port: readHubPort(home, port), read };
}

export const serverLockPath = (home: string): string => path.join(home, '.claude', 'ledger-server.lock');

/** The ids of the processes that listen on TCP `port`, on any address; or why they could not be told. */
export type PortListeners = (port: number) => { pids: number[] } | { error: string };

const LSOF_TIMEOUT_MS = 2_000;

/** The process ids `lsof -t` printed, one a line, each once; undefined when a line that is not blank is no process id. */
function lsofPids(stdout: string): number[] | undefined {
  const lines = stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
  if (!lines.every((line) => /^\d+$/.test(line) && Number(line) > 0)) return undefined;
  return [...new Set(lines.map(Number))];
}

/** PortListeners by lsof, which sees the processes of this user only: a port that another user's process holds looks free. */
const lsofListeners: PortListeners = (port) => {
  const args = ['-nP', '-w', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'];
  // SIGKILL, as an lsof stuck on a hung file system may not end on SIGTERM, and spawnSync waits for it to end.
  const ran = spawnSync('lsof', args, { encoding: 'utf8', timeout: LSOF_TIMEOUT_MS, killSignal: 'SIGKILL' });
  if (ran.error !== undefined) return { error: `lsof could not run: ${ran.error.message}` };
  const pids = lsofPids(ran.stdout);
  // lsof exits 1, and prints nothing, when no process listens.
  if (ran.status === 1 && pids?.length === 0 && ran.stderr.trim() === '') return { pids: [] };
  if (ran.status !== 0 || pids === undefined) return { error: `lsof ${args.join(' ')} failed with exit ${ran.status ?? ran.signal}: ${(ran.stderr || ran.stdout).trim()}` };
  return { pids };
};

/** Who listens on a TCP port, as the OS tells: nobody, the ledger serve of the home asked about, another program, or unknown when that cannot be told. */
export type PortHolder = { kind: 'nobody' } | { kind: 'ledger serve' } | { kind: 'another program'; pids: number[] } | { kind: 'unknown'; error: string };

/** The ports a server writes in its lock as it starts, as it was asked to listen on them: 0 for one the OS picks. */
type ServerPorts = { port: number; hubPort?: number };

const isTcpPort = (value: unknown): value is number => Number.isInteger(value) && Number(value) >= 1 && Number(value) <= 65_535;

/** Whether `about`, from a server lock, names `port` as the server's hub port, and a port of its own that is another one. */
const namesHubPort = (about: unknown, port: number): boolean =>
  isRecord(about) && isTcpPort(about.port) && isTcpPort(about.hubPort) && about.hubPort === port && about.port !== port;

/**
 * Who listens on `port`, as `listeners` tells: the ledger serve of `home` only while the one process that does is the
 * running process its server lock names, and that lock names `port` as its hub port. Nothing the port answers counts, as
 * any program could answer as ledger serve does.
 */
export function hubPortHolder(home: string, port: number, listeners: PortListeners = lsofListeners): PortHolder {
  const listening = listeners(port);
  if ('error' in listening) return { kind: 'unknown', error: listening.error };
  const { pids } = listening;
  if (pids.length === 0) return { kind: 'nobody' };
  const server = lockHolder(serverLockPath(home));
  const ours = pids.length === 1 && server !== undefined && pids[0] === server.pid && namesHubPort(server.about, port);
  return ours ? { kind: 'ledger serve' } : { kind: 'another program', pids };
}

/** The folders, or the SQLite file, that the storage `home`'s settings name keeps its tasks in. */
export function storePaths(home: string): string[] {
  const paths = ledgerPaths(home);
  switch (readStorage(home)) {
    case 'file': {
      const { backlog, active, archive, labels } = fileStoreRoots(paths);
      return [backlog, active, archive, labels];
    }
    case 'sqlite':
      return [sqliteFile(home)];
    case 'git':
      return [clonePaths(paths).clone];
  }
}

/**
 * Runs this checkout's bin/ledger as a child process. A read runs with LEDGER_NO_BACKGROUND_SYNC: with git storage, any
 * command would otherwise push the commits the clone holds, and a read that the server runs on a timer must not.
 */
export function cliRunner({ cwd, env }: { cwd: string; env: NodeJS.ProcessEnv }): CliRunner {
  const readEnv = { ...env, LEDGER_NO_BACKGROUND_SYNC: '1' };
  return (args, signal, kind, { stdin, cwd: folder = cwd } = {}) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [ledgerBin, ...args], { cwd: folder, env: kind === 'read' ? readEnv : env, signal, stdio: ['pipe', 'pipe', 'pipe'] });
      // A command that exits before it reads its stdin breaks the pipe; its exit code, not the write, says what went wrong.
      child.stdin.on('error', () => {}).end(stdin);
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
      child.on('error', reject);
      child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
    });
}

const isAddress = (pr: string): boolean => /^https?:\/\//i.test(pr);

/** The state and merge time in what `gh pr view --json state,mergedAt` printed. */
function viewedState(stdout: string): PrState | { error: string } {
  try {
    const view: unknown = JSON.parse(stdout);
    if (isRecord(view) && typeof view.state === 'string') return { state: view.state, mergedAt: typeof view.mergedAt === 'string' ? view.mergedAt : null };
  } catch {
    // Not JSON: the same answer as JSON without a state.
  }
  return { error: 'gh pr view printed no PR state' };
}

/** Runs gh with `env`: in the task's checkout for a PR that is no address, which names a PR only there. */
export function ghRunner(env: NodeJS.ProcessEnv): GhRunner {
  return ({ pr, main, stateOnly = false }, signal) =>
    new Promise((resolve, reject) => {
      const args = stateOnly ? ['pr', 'view', pr, '--json', 'state,mergedAt'] : pinnedPrFactsArgs(pr);
      if (args === undefined) return reject(new Error(`${pr} names no GitHub PR.`));
      const address = isAddress(pr);
      if (!address && main === undefined) return reject(new Error(`${pr} names a PR only in the task's own checkout, and the task has none.`));
      const cwd = address ? undefined : main;
      execFile('gh', args, { cwd, env, signal, timeout: GH_TIMEOUT_MS }, (error, stdout, stderr) => {
        if (error) return reject(new Error(stderr.trim() || error.message));
        const answer = stateOnly ? viewedState(stdout) : parsePrFacts(stdout);
        if ('error' in answer) reject(new Error(`${answer.error}.`));
        else resolve(answer);
      });
    });
}

const scheduleTimeout: Schedule = (callback, ms) => {
  const timer = setTimeout(callback, ms);
  return () => clearTimeout(timer);
};

const watchPaths: PathWatcher = (target, onChange, onError, recursive = true) => watch(target, { recursive }, (_event, file) => onChange(file ?? undefined)).on('error', onError);

/** Runs at most `max` pieces of work at once, and the rest in the order they came; once `signal` aborts, it refuses those waiting and any new. */
function limiter(max: number, signal: AbortSignal): <T>(work: () => Promise<T>) => Promise<T> {
  let running = 0;
  const waiting: { start: () => void; refuse: (reason: unknown) => void }[] = [];
  signal.addEventListener('abort', () => waiting.splice(0).forEach(({ refuse }) => refuse(signal.reason)), { once: true });
  return async <T>(work: () => Promise<T>): Promise<T> => {
    signal.throwIfAborted();
    if (running < max) running += 1;
    else await new Promise<void>((start, refuse) => waiting.push({ start, refuse }));
    try {
      return await work();
    } finally {
      // The slot passes straight to the next in line, so a newcomer cannot take it in between.
      const next = waiting.shift();
      if (next === undefined) running -= 1;
      else next.start();
    }
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** `value` as JSON with the keys of every object sorted, so that two equal values give the same text. */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, field: unknown) => (isRecord(field) ? Object.fromEntries(Object.entries(field).sort(([a], [b]) => byCodeUnit(a, b))) : field));

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** `ledger <subcommands>` of a command line, without its options. */
const commandOf = (args: string[]): string => `ledger ${args.slice(0, args.findIndex((arg) => arg.startsWith('-'))).join(' ')}`;

function exitText(args: string[], { code, stdout, stderr }: CliRun): string {
  const reason = jsonError(stdout) ?? tail(stderr);
  return `${commandOf(args)} exited ${code}${reason === '' ? '.' : `: ${reason}`}`;
}

type Listing = { tasks: unknown[]; labelColours: Record<string, { hex: string }> };

const hexColours = (colours: unknown): Listing['labelColours'] =>
  isRecord(colours) ? Object.fromEntries(Object.entries(colours).flatMap(([label, colour]) => (isRecord(colour) && typeof colour.hex === 'string' ? [[label, { hex: colour.hex }]] : []))) : {};

/** The tasks and label colours of what `ledger list --json` printed; throws why there are no tasks. */
function listingOf(ran: CliRun): Listing {
  if (ran.code !== 0) throw new Error(exitText(LIST_ARGS, ran));
  let listing: unknown;
  try {
    listing = JSON.parse(ran.stdout);
  } catch {
    throw new Error(`${commandOf(LIST_ARGS)} printed no JSON.`);
  }
  if (!isRecord(listing) || !Array.isArray(listing.tasks)) throw new Error(`${commandOf(LIST_ARGS)} printed no task list.`);
  return { tasks: listing.tasks as unknown[], labelColours: hexColours(listing.labelColours) };
}

const tasksOf = (ran: CliRun): unknown[] => listingOf(ran).tasks;

/** The line of each request that ledger mailbox pickup --json says it picked up. */
function pickedLines(stdout: string): string[] {
  let printed: unknown;
  try {
    printed = JSON.parse(stdout);
  } catch {
    return [];
  }
  return isRecord(printed) && Array.isArray(printed.picked) ? printed.picked.flatMap((picked: unknown) => (isRecord(picked) && typeof picked.text === 'string' ? [picked.text] : [])) : [];
}

/** The lines ledger mailbox report --json gives. */
function reportedLines(stdout: string): string[] {
  let printed: unknown;
  try {
    printed = JSON.parse(stdout);
  } catch {
    return [];
  }
  return isRecord(printed) && Array.isArray(printed.lines) ? printed.lines.filter((line: unknown): line is string => typeof line === 'string') : [];
}

/**
 * The records of what `ledger hosts --json` printed, each rebuilt from the fields a host record has, since a page on
 * another device gets them; a record that breaks the rules of one is left out. Throws why there are none.
 */
function machinesOf(ran: CliRun): HostRecord[] {
  if (ran.code !== 0) throw new Error(exitText(HOSTS_ARGS, ran));
  let listed: unknown;
  try {
    listed = JSON.parse(ran.stdout);
  } catch {
    throw new Error(`${commandOf(HOSTS_ARGS)} printed no JSON.`);
  }
  if (!isRecord(listed) || !Array.isArray(listed.hosts)) throw new Error(`${commandOf(HOSTS_ARGS)} printed no host list.`);
  return listed.hosts.flatMap((host: unknown) => parseHostRecord(JSON.stringify(host)) ?? []);
}

type PolledTask = { repo: string; slug: string; pr: string; waiting: boolean; elsewhere: boolean; main?: string; kind?: string; stage?: string };

/**
 * The listed tasks whose PR state can still change what the task is: those with a PR that are neither done nor retired.
 * An `elsewhere` one, with no worktree on this machine, is polled for its review state alone: as markMergedDone does,
 * the server writes nothing for it.
 */
const polledTasks = (tasks: unknown[]): PolledTask[] =>
  tasks.flatMap((task) => {
    if (!isRecord(task)) return [];
    const { repo, slug, pr, main, kind, stage, status, place, elsewhere } = task;
    if (typeof repo !== 'string' || typeof slug !== 'string' || typeof pr !== 'string' || status === 'done' || place === 'archive') return [];
    const known = { ...(typeof main === 'string' ? { main } : {}), ...(typeof kind === 'string' ? { kind } : {}), ...(typeof stage === 'string' ? { stage } : {}) };
    return [{ repo, slug, pr, waiting: status === 'waiting', elsewhere: elsewhere === true, ...known }];
  });

type TaskName = { repo: string; slug: string };

const taskKey = ({ repo, slug }: TaskName): string => `${repo}\n${slug}`;

/** The `write` event of one write the server ran for a task; `error` says why it failed. */
const writeEvent = ({ repo, slug }: TaskName, command: string[], error?: string) => ({ repo, slug, command, ok: error === undefined, ...(error === undefined ? {} : { error }) });

/** What the server writes for a task whose PR is merged: the stage first, which it passes only while the task is at pr. */
function mergedWrites({ slug, main, stage }: PolledTask & { main: string }): string[][] {
  const ref = `${slug}@${main}`;
  return [...(stage === 'pr' ? [['notes', 'stage', 'pr', 'pass', `--task=${ref}`, '--json']] : []), ['task', 'done', '--json', '--', ref]];
}

type Background = { cli: (args: string[], kind: CliKind) => Promise<CliRun>; broadcast: (event: string, data: unknown) => void; signal: AbortSignal; thisHost?: string };

type Shown = { tasks: unknown[]; boards?: Record<string, TaskBoard>; machines?: HostRecord[] };
type Snapshot = Shown & { version: number };
type Followed = {
  /** The task list held now, with the boards when there are board sources, which each later `snapshot` is compared with; undefined while no load has worked. */
  snapshot: () => Snapshot | undefined;
  /** Resolves at once while a list is held; else once a load has run, which may fail. */
  loaded: () => Promise<void>;
  /** Listed tasks with the review state that the last PR poll gives each, as the held list carries them. */
  withReviewStates: (tasks: unknown[]) => unknown[];
  /** The last entries of the activity log, oldest first; undefined when the server follows no log. */
  activity?: () => ActivityEntry[];
};

const unfollowed: Followed = { snapshot: () => undefined, loaded: () => Promise.resolve(), withReviewStates: (tasks) => tasks };

/**
 * Loads the task list at once, and again after the store changes, after each store pull and after a PR changes state;
 * sends each list, with the review state each PR poll gives a task, that differs from the one before as `snapshot`. The
 * first PR poll runs `firstPrPollMs` after the first load ends, and the next ones every `prEveryMs`. For
 * a polled task of this machine that waits and whose PR is merged, it tries at each PR poll to pass the pr stage and mark
 * the task done, until done goes through, and sends each try as `write`. Stops every timer, watcher and write once `signal` aborts.
 */
function followChanges(
  { storePaths, print, gh, onPrChange, pullEveryMs = PULL_EVERY_MS, prEveryMs = PR_EVERY_MS, firstPrPollMs = prEveryMs, debounceMs = DEBOUNCE_MS, watchPath = watchPaths, schedule = scheduleTimeout, boardSources, activityHome, machines: readsMachines = false, mailboxOn }: ChangeOptions,
  { cli, broadcast, signal, thisHost }: Background,
): Followed {
  const timers = new Set<() => void>();
  const watchers: { close(): void }[] = [];
  signal.addEventListener(
    'abort',
    () => {
      timers.forEach((cancel) => cancel());
      timers.clear();
      watchers.forEach((watcher) => watcher.close());
    },
    { once: true },
  );
  const report = (what: string, error: unknown): void => {
    if (!signal.aborted) print(`${what}: ${messageOf(error)}`);
  };

  const after = (ms: number, callback: () => void): (() => void) => {
    if (signal.aborted) return () => {};
    const cancel = schedule(() => {
      timers.delete(cancel);
      callback();
    }, ms);
    timers.add(cancel);
    return () => {
      timers.delete(cancel);
      cancel();
    };
  };
  /** Runs `tick` first after `firstMs`, at once for 0, then every `ms`, and skips a turn while the one before still runs; `tick` must not throw. */
  const every = (ms: number, tick: () => Promise<void>, firstMs = ms): void => {
    let ticking = false;
    const turn = (): void => {
      after(ms, turn);
      if (ticking) return;
      ticking = true;
      void tick().finally(() => (ticking = false));
    };
    if (firstMs === 0) turn();
    else after(firstMs, turn);
  };

  /** The PR answers, by `prQuery` key, that the review states of the held list come from; a poll replaces them once it ends. */
  let published = new Map<string, PrState>();
  const prKeyOf = ({ pr, repo, main }: PolledTask): string | undefined => prQuery(pr, repo, main)?.key;
  const reviewStateOfRow = (row: unknown) => {
    const [task] = polledTasks([row]);
    if (task === undefined) return undefined;
    const key = prKeyOf(task);
    return key === undefined ? undefined : reviewStateOf(task.kind, task.stage, published.get(key));
  };
  const withReviewStates = (tasks: unknown[]): unknown[] =>
    tasks.map((row) => {
      const reviewState = reviewStateOfRow(row);
      return reviewState === undefined || !isRecord(row) ? row : { ...row, reviewState };
    });

  let listed: (Listing & { polled: PolledTask[] }) | undefined;

  let sources: Record<string, RepoSources> = {};
  /** Reads the board sources of each repo with a live task; a repo whose read fails keeps the sources it had. */
  const readSources = async (refreshPrList: boolean): Promise<void> => {
    if (boardSources === undefined || listed === undefined) return;
    const rows = boardRows(listed.tasks);
    const read = await Promise.all(
      liveRepos(rows).map(async (repo) => {
        try {
          return [repo, await boardSources(repo, rows.filter((row) => repoKeyOf(row) === repo), { signal, refreshPrList })] as const;
        } catch (error) {
          report(`Could not read the board sources of ${repo}`, error);
          return [repo, sources[repo] ?? { defaultBranch: 'main' }] as const;
        }
      }),
    );
    sources = Object.fromEntries(read);
  };
  let reading = Promise.resolve();
  /** One read at a time, each of the list held when it starts, so that an older read cannot end last. */
  const collectSources = (refreshPrList: boolean): Promise<void> => (reading = reading.then(() => readSources(refreshPrList)));
  /** What the PR poll last heard of each polled task's PR, by the PR as the task records it. */
  const polledPrs = (polled: PolledTask[]): Record<string, PrState> =>
    Object.fromEntries(
      polled.flatMap((task) => {
        const key = prKeyOf(task);
        const answer = key === undefined ? undefined : published.get(key);
        return answer === undefined ? [] : [[task.pr, answer]];
      }),
    );
  /** The board of each repo, each built with the poll's answers for its own tasks alone, as "7" in two repos is two PRs. */
  const boardsOf = (tasks: unknown[], { labelColours, polled }: Listing & { polled: PolledTask[] }): Record<string, TaskBoard> => {
    const rows = boardRows(tasks);
    return Object.fromEntries(
      liveRepos(rows).flatMap((repo) => {
        const repoSources = sources[repo];
        if (repoSources === undefined) return [];
        const theirs = new Set(rows.filter((row) => repoKeyOf(row) === repo).map(taskKey));
        const prs = polledPrs(polled.filter((task) => theirs.has(taskKey(task))));
        return Object.entries(buildBoards({ tasks: rows, labelColours, repos: { [repo]: repoSources }, prs, thisHost }));
      }),
    );
  };

  let machines: HostRecord[] = [];
  let held: { version: number; shown: Shown; text: string } | undefined;
  /** Sends the listed tasks, with their review states, and the boards built of them, as `snapshot` when they differ from those held. */
  const publish = (): void => {
    if (listed === undefined || signal.aborted) return;
    const tasks = withReviewStates(listed.tasks);
    const shown: Shown = { tasks, ...(boardSources === undefined ? {} : { boards: boardsOf(tasks, listed) }), ...(readsMachines ? { machines } : {}) };
    const text = canonical(shown);
    if (held?.text === text) return;
    held = { version: (held?.version ?? 0) + 1, shown, text };
    broadcast('snapshot', { version: held.version, ...shown });
  };
  /** None when ledger hosts fails, so that the tasks still go out. */
  const readMachines = async (): Promise<HostRecord[]> => {
    try {
      return machinesOf(await cli(HOSTS_ARGS, 'read'));
    } catch (error) {
      report('Could not read the machines', error);
      return [];
    }
  };
  const load = async (): Promise<void> => {
    const machinesRead = readsMachines ? readMachines() : undefined;
    let listing: Listing;
    try {
      listing = listingOf(await cli(LIST_ARGS, 'read'));
    } catch (error) {
      return report('Could not read the task list', error);
    }
    if (machinesRead !== undefined) machines = await machinesRead;
    if (signal.aborted) return;
    listed = { ...listing, polled: polledTasks(listing.tasks) };
    if (boardSources !== undefined) await collectSources(false);
    publish();
  };

  let refreshing: Promise<void> | undefined;
  let again = false;
  const refresh = (): Promise<void> => {
    if (refreshing !== undefined) {
      again = true;
      return refreshing;
    }
    const loads = async (): Promise<void> => {
      try {
        do {
          again = false;
          await load();
        } while (again && !signal.aborted);
      } finally {
        // Cleared in the same microtask as the last `again` check, so no refresh() call is dropped between them.
        refreshing = undefined;
      }
    };
    refreshing = loads();
    return refreshing;
  };

  let cancelDebounce = (): void => {};
  const storeChanged = (file?: string): void => {
    if (file?.split(/[\\/]/).includes('.git')) return;
    cancelDebounce();
    cancelDebounce = after(debounceMs, () => {
      void refresh();
      // A pull another process made may have brought a request in.
      void pickUp();
    });
  };
  for (const target of storePaths) {
    try {
      const watcher = watchPath(target, storeChanged, (error) => {
        report(`Stopped watching ${target}`, error);
        watcher.close();
      });
      watchers.push(watcher);
    } catch (error) {
      report(`Not watching ${target}`, error);
    }
  }

  let pickingUp = false;
  /**
   * Skipped while the one before still runs, as a pickup may wait a minute on t3; the next pull or change starts one
   * again. A pickup that ran is followed by the report on this machine's own requests (LLP 0004 "Deadlines and
   * reports"), under the same guard, so the two never run at once.
   */
  const pickUp = async (): Promise<void> => {
    if (mailboxOn === undefined || pickingUp || signal.aborted) return;
    pickingUp = true;
    try {
      if (!mailboxOn()) return;
      const ran = await cli(PICKUP_ARGS, 'write');
      if (ran.code !== 0) report('Could not pick up the start requests', exitText(PICKUP_ARGS, ran));
      else if (!signal.aborted) {
        pickedLines(ran.stdout).forEach(print);
        await reportOwnRequests();
      }
    } catch (error) {
      report('Could not pick up the start requests', error);
    } finally {
      pickingUp = false;
    }
  };

  const reportOwnRequests = async (): Promise<void> => {
    const what = "Could not report on this machine's mailbox requests";
    try {
      const ran = await cli(REPORT_ARGS, 'write');
      if (ran.code !== 0) report(what, exitText(REPORT_ARGS, ran));
      else if (!signal.aborted) reportedLines(ran.stdout).forEach(print);
    } catch (error) {
      report(what, error);
    }
  };

  const pull = async (): Promise<void> => {
    try {
      const ran = await cli(PULL_ARGS, 'write');
      if (ran.code !== 0) report('Could not pull the store', exitText(PULL_ARGS, ran));
      else void pickUp();
    } catch (error) {
      report(`Could not run ${commandOf(PULL_ARGS)}`, error);
    }
    await refresh();
  };

  /** Gives whether the write went through. Silent once the server stops: a write that ends after close is neither printed nor sent. */
  const write = async (task: PolledTask, command: string[]): Promise<boolean> => {
    let error: string | undefined;
    try {
      const ran = await cli(command, 'write');
      if (ran.code !== 0) error = exitText(command, ran);
    } catch (caught) {
      error = `Could not run ${commandOf(command)}: ${messageOf(caught)}`;
    }
    if (!signal.aborted) {
      print(`${task.slug} in ${task.repo}: ledger ${command.join(' ')}: ${error === undefined ? 'ok' : `failed. ${error}`}`);
      broadcast('write', writeEvent(task, command, error));
    }
    return error === undefined;
  };
  /** Gives whether the last write, done, went through. */
  const recordMerged = async (task: PolledTask & { main: string }): Promise<boolean> => {
    let wrote = false;
    // The done write runs also after a failed stage write: the stage in the list can be stale, and done is what matters.
    for (const command of mergedWrites(task)) {
      if (signal.aborted) return false;
      wrote = await write(task, command);
    }
    return wrote;
  };
  const unnamed = new Set<string>();
  /** `task` with the checkout its writes name it by; undefined while the list gives none, which is printed once a run. */
  const withMain = (task: PolledTask): (PolledTask & { main: string }) | undefined => {
    const { main } = task;
    if (main !== undefined) return { ...task, main };
    const key = taskKey(task);
    if (!unnamed.has(key)) report(`Not marking ${task.slug} in ${task.repo} done`, 'the task list gives no checkout of its repo to name it by');
    unnamed.add(key);
    return undefined;
  };

  /** The last state seen of each polled task's PR, and whether the server has marked the task done for that PR in this run. */
  const prStates = new Map<string, { url: string; state: string; recorded: boolean }>();
  const ghSlot = limiter(MAX_GH_RUNS, signal);
  /** Sends a change of the state of `task`'s PR as `pr`, and marks the task done once the PR is merged and the task waits. */
  const settlePr = async (task: PolledTask, seen: PrState): Promise<void> => {
    const { repo, slug, pr } = task;
    const key = taskKey(task);
    const before = prStates.get(key);
    const known = before !== undefined && before.url === pr ? before : undefined;
    // Only a waiting task of this machine is marked done, as ledger list does (markMergedDone); one that waits later is tried then.
    const merged = seen.state === 'MERGED' && known?.recorded !== true && task.waiting && !task.elsewhere ? withMain(task) : undefined;
    const latest = { url: pr, state: seen.state, recorded: known?.recorded === true };
    prStates.set(key, latest);
    if (signal.aborted) return;
    const changed = known !== undefined && known.state !== seen.state;
    if (changed) {
      const change: PrChange = { repo, slug, url: pr, state: seen.state, previous: known.state, mergedAt: seen.mergedAt };
      broadcast('pr', change);
      try {
        onPrChange?.(change);
      } catch (error) {
        report(`Could not act on the ${change.state} state of PR ${pr} of ${slug}`, error);
      }
    }
    if (merged !== undefined) latest.recorded = await recordMerged(merged);
    if (changed || merged !== undefined) void refresh();
  };
  /**
   * How a poll asks about the PR of `task`, under a key that every task naming that PR shares: with the GraphQL query
   * when `prQuery` names the PR; else with gh pr view for its state alone, such as for a PR on GitHub Enterprise, so
   * that a merged one still marks its waiting task done. A PR that is no address is asked only in the task's checkout,
   * so not at all for a task with none. A task elsewhere, which is never marked done here, is asked only for a review state.
   */
  const pollOf = (task: PolledTask): { key: string; stateOnly: boolean } | undefined => {
    const { pr, main } = task;
    const key = prKeyOf(task);
    if (key !== undefined) return { key, stateOnly: false };
    if (task.elsewhere) return undefined;
    if (isAddress(pr)) return { key: `gh pr view ${pr}`, stateOnly: true };
    return main === undefined ? undefined : { key: `gh pr view ${pr} in ${main}`, stateOnly: true };
  };
  /** Asks once about each PR the polled tasks name; an answer that fails keeps the one the poll before published. */
  const pollPrs = async (): Promise<void> => {
    const byPr = new Map<string, { stateOnly: boolean; tasks: PolledTask[] }>();
    for (const task of listed?.polled ?? []) {
      const poll = pollOf(task);
      if (poll !== undefined) byPr.set(poll.key, { stateOnly: poll.stateOnly, tasks: [...(byPr.get(poll.key)?.tasks ?? []), task] });
    }
    const answers = new Map(published);
    await Promise.all(
      [...byPr].map(async ([key, { stateOnly, tasks }]) => {
        // An address names the PR wherever gh runs, a number only in the repo that gh finds for the checkout.
        const { slug, pr, main } = tasks.find((task) => isAddress(task.pr)) ?? tasks[0];
        let seen: PrState;
        try {
          seen = await ghSlot(() => gh({ pr, main, stateOnly }, signal));
        } catch (error) {
          return report(`Could not read the state of PR ${pr} of ${slug}`, error);
        }
        if (!stateOnly) answers.set(key, seen);
        for (const task of tasks) await settlePr(task, seen);
      }),
    );
    const polled = listed?.polled ?? [];
    const tasks = new Set(polled.map(taskKey));
    for (const key of prStates.keys()) if (!tasks.has(key)) prStates.delete(key);
    const prs = new Set(polled.flatMap((task) => prKeyOf(task) ?? []));
    published = new Map([...answers].filter(([key]) => prs.has(key)));
    if (boardSources !== undefined) await collectSources(true);
    publish();
  };

  void refresh().then(() => every(prEveryMs, pollPrs, firstPrPollMs));
  every(pullEveryMs, pull);
  void pickUp();
  return {
    snapshot: () => held && { version: held.version, ...held.shown },
    loaded: () => (held === undefined ? (refreshing ?? refresh()) : Promise.resolve()),
    withReviewStates,
    activity: activityHome === undefined ? undefined : followActivity(activityHome, { watchPath, schedule, report }, { broadcast, signal }),
  };
}

/**
 * Holds the last 200 entries of the activity log of `home` and sends each entry added later as `activity`, a short
 * while after the log changes. It watches the log's folder alone rather than the log: the log may not exist yet, and a
 * rotation renames it. The store watch never sees the log, so an append reads no task list.
 */
function followActivity(
  home: string,
  { watchPath, schedule, report }: { watchPath: PathWatcher; schedule: Schedule; report: (what: string, error: unknown) => void },
  { broadcast, signal }: Pick<Background, 'broadcast' | 'signal'>,
): () => ActivityEntry[] {
  const file = activityLogFile(home);
  const folder = path.dirname(file);
  const names = new Set([path.basename(file), `${path.basename(file)}.1`]);
  let recent: ActivityEntry[] = [];
  let position: ActivityPosition | undefined;
  let cancelRead: (() => void) | undefined;
  const hold = (): ActivityEntry[] => {
    const { entries, position: next } = readActivityAfter(home, position);
    position = next;
    recent = [...recent, ...entries].slice(-ACTIVITY_HELD);
    return entries;
  };
  // Holding and sending in one step, so that a stream gets each entry either in its hello or as an event, never both.
  const read = (): void => {
    cancelRead = undefined;
    if (!signal.aborted) for (const entry of hold()) broadcast('activity', entry);
  };
  const changed = (name?: string): void => {
    if (name === undefined || names.has(name)) cancelRead ??= schedule(read, ACTIVITY_DELAY_MS);
  };
  try {
    const watcher = watchPath(
      folder,
      changed,
      (error) => {
        report(`Stopped watching ${folder}`, error);
        watcher.close();
      },
      false,
    );
    signal.addEventListener('abort', () => watcher.close(), { once: true });
  } catch (error) {
    report(`Not watching ${folder}`, error);
  }
  signal.addEventListener('abort', () => cancelRead?.(), { once: true });
  // After the watch starts, so that an append between the two is read now or after its change.
  hold();
  return () => recent;
}

const showArgs = ({ repo, slug }: TaskName): string[] => ['show', `--repo=${repo}`, '--no-pr-check', '--json', '--', slug];

/** The command line a read route runs; undefined for a path that names no read. */
function readArgs([route, first, second, ...more]: string[]): string[] | undefined {
  if (more.length > 0) return undefined;
  if (route === 'tasks' && first === undefined) return ['list', '--archived', '--json', '--no-pr-check'];
  if (route === 'tasks' && first !== undefined && second !== undefined) return showArgs({ repo: first, slug: second });
  if (route === 'trees' && first !== undefined && second === undefined) return ['tree', 'show', '--json', '--', first];
  return undefined;
}

/** Why a request is refused; `needsOperator` for what only a person can settle, such as a command that exited 6, not a retry. */
type Refusal = { status: number; error: string; needsOperator?: true };

const operatorRefusal = (args: string[], ran: CliRun): Refusal => ({ status: 409, error: exitText(args, ran), needsOperator: true });
type LabelEdit = { add: string[]; remove: string[] };

/** Who may write: the pages of `origins`, and with `originless`, a command such as curl, which sends no Origin. */
type Writers = { origins: string[]; originless: boolean };

/** Why a write is refused before its body is read; undefined for one that `writers` may have sent. */
function writeRefusal({ headers }: IncomingMessage, { origins, originless }: Writers): Refusal | undefined {
  // A page of another site can send this header only after a CORS preflight, which this server never grants.
  if (!headers['x-ledger-request']) return { status: 403, error: 'A write needs the header X-Ledger-Request.' };
  const { origin } = headers;
  if (origin === undefined && !originless) return { status: 403, error: `A write here needs the header Origin: ${origins.join(' or ')}, which the task page sends.` };
  if (origin !== undefined && !origins.includes(origin)) return { status: 403, error: `A page of ${origin} may not write; only ${origins.join(' or ')} may.` };
  if (headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') return { status: 415, error: 'A write takes Content-Type: application/json.' };
  return undefined;
}

/** The request body as text; undefined once it passes `max` bytes, and the rest is then dropped unread into memory. */
function bodyOf(request: IncomingMessage, max: number): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    if (Number(request.headers['content-length']) > max) return resolve(undefined);
    const chunks: Buffer[] = [];
    let size = 0;
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= max) chunks.push(chunk);
      else resolve(undefined);
    });
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

const labelList = (value: unknown): string[] | undefined =>
  value === undefined ? [] : Array.isArray(value) && value.every((label): label is string => typeof label === 'string') ? value.map((label) => label.toLowerCase()) : undefined;

/** The labels a body {"add":[...],"remove":[...]} asks to add and remove, lowered; a string says why it is no such body. */
function labelEdit(text: string): LabelEdit | string {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return 'The body is not JSON.';
  }
  if (!isRecord(body)) return 'The body is not a JSON object such as {"add":["sdk-59"],"remove":["ios"]}.';
  const unknownKeys = Object.keys(body).filter((key) => key !== 'add' && key !== 'remove');
  if (unknownKeys.length > 0) return `The body takes add and remove only, not ${unknownKeys.join(', ')}.`;
  const add = labelList(body.add);
  const remove = labelList(body.remove);
  if (add === undefined || remove === undefined) return 'add and remove are each a list of labels.';
  const notLabel = [...add, ...remove].find((label) => !isLabel(label));
  if (notLabel !== undefined) return `${JSON.stringify(notLabel)} is no label. A label is 1 to 40 lowercase letters, digits, dots, underscores and hyphens, and starts with a letter or digit.`;
  if (add.length + remove.length === 0) return 'The body names no label to add or remove.';
  const both = add.filter((label) => remove.includes(label));
  if (both.length > 0) return `${both.join(', ')} cannot be both added and removed.`;
  return { add, remove };
}

/** A field of a write's body: the values it takes, and how a refusal names them. */
type Field<T> = { fits: (value: unknown) => value is T; what: string };
type Shape = Record<string, Field<unknown>>;
type BodyOf<S extends Shape> = { [K in keyof S]: S[K] extends Field<infer T> ? T : never };

const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === 'string');
const TEXT: Field<string> = { fits: (value): value is string => typeof value === 'string', what: 'a string' };
const TEXTS: Field<string[]> = { fits: isStrings, what: 'a list of strings' };
const ITEMS: Field<string[][]> = {
  fits: (value): value is string[][] => Array.isArray(value) && value.every((item) => isStrings(item) && item.length > 0),
  what: 'a list of notes items, each a list of strings with at least one',
};
const optional = <T>({ fits, what }: Field<T>): Field<T | undefined> => ({ fits: (value): value is T | undefined => value === undefined || fits(value), what });

const holdsNul = (value: unknown): boolean => (typeof value === 'string' ? value.includes('\u0000') : Array.isArray(value) && value.some(holdsNul));

/** The body `text` as `shape` reads it; a string says why it is no such body. */
function bodyAs<S extends Shape>(shape: S, text: string): BodyOf<S> | string {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return 'The body is not JSON.';
  }
  if (!isRecord(body)) return 'The body is not a JSON object.';
  const keys = Object.keys(shape);
  const unknownKeys = Object.keys(body).filter((key) => !keys.includes(key));
  if (unknownKeys.length > 0) return `The body takes ${keys.length === 0 ? 'no key' : `${keys.join(', ')} only`}, not ${unknownKeys.join(', ')}.`;
  const misfit = Object.entries(shape).find(([key, { fits }]) => !fits(body[key]));
  if (misfit !== undefined) return `${misfit[0]} must be ${misfit[1].what}.`;
  // A command line cannot carry a NUL: Node refuses to start the command, which would give 502 instead of saying why.
  const withNul = keys.find((key) => holdsNul(body[key]));
  if (withNul !== undefined) return `${withNul} holds a NUL character (\\u0000), which a command cannot take.`;
  return body as BodyOf<S>;
}

/** `places`: the place of each live ledger with the task's slug in its repo, under the repo's key or an old key of it. */
type Target = TaskName & { main: string; places: unknown[] };
/** What a write runs: its command line, with its stdin and folder. */
type Run = { args: string[] } & CliInput;
/**
 * A write a page may ask of a task: `parse` gives what it runs on the task, or why the body is refused, before any command
 * runs; `conflict`, why the task as it is now refuses it.
 */
type TaskWrite = { parse: (text: string) => ((task: Target) => Run) | string; conflict?: (task: Target) => Refusal | undefined };

function taskWrite<S extends Shape>(
  shape: S,
  run: (body: BodyOf<S>, task: Target) => Run,
  { refusal, conflict }: { refusal?: (body: BodyOf<S>) => string | undefined; conflict?: TaskWrite['conflict'] } = {},
): TaskWrite {
  return {
    conflict,
    parse: (text) => {
      const body = bodyAs(shape, text);
      if (typeof body === 'string') return body;
      return refusal?.(body) ?? ((task) => run(body, task));
    },
  };
}

const refOf = ({ slug, main }: Target): string => `${slug}@${main}`;
const valued = (option: string, value: string | undefined): string[] => (value === undefined ? [] : [`${option}=${value}`]);
/** Tree add, remove and order read a bare child slug in the folder they run in, so each child is named by its parent's checkout. */
const childOf = (child: string, task: Target): string => `${child}@${task.main}`;
const otherRepo = (children: string[]): string | undefined => {
  const named = children.find((child) => child.includes('@'));
  return named && `${named} names a repo, and a child here is a task of its parent's repo, named by its slug alone.`;
};

/**
 * Why a task that `names` holds is refused: tree depends reads the text after @ as a folder first, from the folder the
 * server runs in, so only an absolute path or an address, whose host has a dot, names the same repo wherever it runs.
 */
function relativeRepo(names: string[]): string | undefined {
  const named = names.find((name) => {
    const at = name.indexOf('@');
    if (at === -1) return false;
    const where = name.slice(at + 1);
    return !path.isAbsolute(where) && !(isRepoKeyShape(where) && where.split('/')[0].includes('.'));
  });
  return named && `${named} names its repo by a path that is not absolute. Name it by an absolute path or an address, such as api@github.com/acme/api.`;
}

const NOTE_WORDS = ['decide', 'constraint', 'question', 'note', 'next', 'remove'];
const REMOVABLE = ['decision', 'constraint', 'question', 'note'];
const MAX_NOTES = 50;

/** Why a page may not write `items`: plan, step, report, stage, autonomy and label items stay with the agent and the operator. */
function notesRefusal(items: string[][]): string | undefined {
  if (items.length === 0) return 'items names no notes item.';
  if (items.length > MAX_NOTES) return `items holds ${items.length} notes items, and one write takes at most ${MAX_NOTES}.`;
  const refused = items.find(([word, kind]) => !NOTE_WORDS.includes(word) || (word === 'remove' && !REMOVABLE.includes(kind)));
  return refused && `${JSON.stringify(refused)} is refused: a page writes only ${NOTE_WORDS.join(', ')} items, and removes only a ${REMOVABLE.join(', ')}.`;
}

/**
 * Why task discard may not run on `task`. It takes the first backlog ledger with the slug that it finds under any key of
 * the repo, so while two have the slug, it may delete one the page did not mean.
 */
function discardConflict({ slug, repo, places }: Target): Refusal | undefined {
  if (places.some((place) => place !== 'backlog')) return { status: 409, error: `${slug} in the repo ${repo} is not in the backlog, and only a backlog task is discarded.` };
  if (places.length > 1) {
    return { status: 409, error: `${places.length} backlog ledgers of the repo ${repo} have the slug ${slug}, and which one to discard is unclear. Nothing was deleted.`, needsOperator: true };
  }
  return undefined;
}

/**
 * The writes a page may ask of a task, by the words after /tasks/<repo>/<slug>/. Each puts a user's text only after -- or in
 * --option=value, but notes: notes batch reads each item as the words of a command, options too, so notesRefusal guards it.
 */
const TASK_WRITES = new Map<string, TaskWrite>([
  [
    'edit',
    taskWrite({ goal: optional(TEXT), kind: optional(TEXT) }, ({ goal, kind }, task) => ({ args: ['task', 'edit', ...valued('--goal', goal), ...valued('--kind', kind), '--json', '--', refOf(task)] }), {
      refusal: ({ goal, kind }) => (goal === undefined && kind === undefined ? 'The body names no goal or kind to change.' : undefined),
    }),
  ],
  // task discard takes its repo from the folder it runs in alone: it has no <slug>@<path>.
  ['discard', taskWrite({}, (_body, { slug, main }) => ({ args: ['task', 'discard', '--json', '--', slug], cwd: main }), { conflict: discardConflict })],
  ['park', taskWrite({ reason: TEXT }, ({ reason }, task) => ({ args: ['task', 'park', `--reason=${reason}`, '--json', '--', refOf(task)] }))],
  ['unpark', taskWrite({}, (_body, task) => ({ args: ['task', 'unpark', '--json', '--', refOf(task)] }))],
  ['block', taskWrite({ on: TEXT }, ({ on }, task) => ({ args: ['task', 'block', `--on=${on}`, '--json', '--', refOf(task)] }))],
  ['unblock', taskWrite({}, (_body, task) => ({ args: ['task', 'unblock', '--json', '--', refOf(task)] }))],
  ['requires', taskWrite({ requirements: TEXTS }, ({ requirements }, task) => ({ args: ['task', 'requires', '--json', '--', refOf(task), ...requirements] }))],
  ['tree/add', taskWrite({ child: TEXT }, ({ child }, task) => ({ args: ['tree', 'add', '--json', '--', refOf(task), childOf(child, task)] }), { refusal: ({ child }) => otherRepo([child]) })],
  ['tree/remove', taskWrite({ child: TEXT }, ({ child }, task) => ({ args: ['tree', 'remove', '--json', '--', refOf(task), childOf(child, task)] }), { refusal: ({ child }) => otherRepo([child]) })],
  [
    'tree/order',
    taskWrite({ children: TEXTS }, ({ children }, task) => ({ args: ['tree', 'order', '--json', '--', refOf(task), ...children.map((child) => childOf(child, task))] }), {
      refusal: ({ children }) => (children.length === 0 ? 'children names no child.' : otherRepo(children)),
    }),
  ],
  // Unlike a child, a task the child waits for may be in another repo: tree depends reads a bare slug in the child's repo.
  ['tree/depends', taskWrite({ on: TEXTS }, ({ on }, task) => ({ args: ['tree', 'depends', '--json', '--', refOf(task), ...on] }), { refusal: ({ on }) => relativeRepo(on) })],
  ['notes', taskWrite({ items: ITEMS }, ({ items }, task) => ({ args: ['notes', 'batch', `--task=${refOf(task)}`, '--json'], stdin: JSON.stringify(items) }), { refusal: ({ items }) => notesRefusal(items) })],
]);

const NEW_TASK = { slug: TEXT, goal: TEXT, kind: optional(TEXT), labels: optional(TEXTS), requires: optional(TEXTS) };

function jsonObject(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : {};
  } catch {
    return {};
  }
}

const stringsIn = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);

/** The segments of a request path, as sent and decoded. */
type Segments = { raw: string[]; decoded: string[] };

/** Undefined for an empty or badly encoded path. */
function segmentsOf(url = '/'): Segments | undefined {
  try {
    const raw = new URL(url, `http://${HOST}`).pathname.slice(1).split('/');
    return raw.includes('') ? undefined : { raw, decoded: raw.map(decodeURIComponent) };
  } catch {
    return undefined;
  }
}

/** Headers that a proxy such as Tailscale Serve adds, which no request from this machine itself has. */
const PROXY_HEADER = /^(?:tailscale-user-|x-forwarded-)/;

/**
 * Whether a request on the server's own port is served: one for 127.0.0.1 or localhost on `port` that came through no
 * proxy, as that port serves this machine only. Any other Host is a DNS-rebinding page reaching 127.0.0.1 under its own name.
 */
function localAccess({ headers }: IncomingMessage, port: number): Writers | Refusal {
  const proxied = Object.keys(headers).find((name) => PROXY_HEADER.test(name));
  if (proxied !== undefined) return { status: 403, error: `${HOST}:${port} serves this machine only, and the header ${proxied} says this request came through a proxy such as Tailscale Serve.` };
  const host = headers.host?.toLowerCase();
  if (host !== `${HOST}:${port}` && host !== `localhost:${port}`) return { status: 403, error: `Host ${headers.host ?? '(none)'} is not served; only ${HOST}:${port} or localhost:${port} is.` };
  return { origins: [`http://${HOST}:${port}`, `http://localhost:${port}`], originless: true };
}

/**
 * Whether a request on the hub port is served: one for the host of serve.hub, its name with its https port, from a
 * tailnet user its logins name, as Tailscale Serve gives it in Tailscale-User-Login. On https 443 the name alone counts
 * too. A write must come from the page of https://<host>.
 */
function hubAccess({ headers }: IncomingMessage, read: () => ServeHub | undefined): Writers | Refusal {
  const hub = hubOrNone(read);
  if (hub === undefined) return { status: 403, error: '"serve.hub" in the settings of this machine is not set, or not valid, so the hub port serves no one.' };
  const served = hubHost(hub);
  const host = headers.host?.toLowerCase();
  if (host !== served && host !== `${hub.name}:${hub.httpsPort ?? HTTPS_PORT}`) return { status: 403, error: `Host ${headers.host ?? '(none)'} is not served on the hub port; only ${served} is.` };
  const login = headers['tailscale-user-login'];
  if (typeof login !== 'string' || login === '') return { status: 403, error: `${served} is served only through Tailscale Serve, which names the tailnet user in Tailscale-User-Login, and this request has none.` };
  if (!hub.logins.includes(login)) return { status: 403, error: `The tailnet user ${login} is not served: "serve.hub.logins" in the settings of this machine does not name them.` };
  return { origins: [`https://${served}`], originless: false };
}

/** Has `server` listen on 127.0.0.1:`port`, and gives where it listens. */
function listen(server: Server, port: number): Promise<AddressInfo> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, HOST, () => {
      server.off('error', reject);
      resolve(server.address() as AddressInfo);
    });
  });
}

function sendJson(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers }).end(JSON.stringify(body));
}

const tail = (text: string): string => text.trimEnd().split('\n').slice(-STDERR_TAIL_LINES).join('\n');

/** The error a failed command printed as {"ok":false,"error":...}, as most commands do with --json. */
function jsonError(stdout: string): string | undefined {
  try {
    const { error } = JSON.parse(stdout) as { error?: unknown };
    return typeof error === 'string' ? error : undefined;
  } catch {
    return undefined;
  }
}

const eventText = (event: string, data: unknown): string => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

/** Whether a request path names the page; the path is only compared, never joined to a folder. */
function isPagePath(url = '/'): boolean {
  try {
    const { pathname } = new URL(url, `http://${HOST}`);
    return pathname === '/' || pathname === '/index.html';
  } catch {
    return false;
  }
}

async function sendPage(response: ServerResponse, page: PageBuild): Promise<void> {
  let html: string;
  try {
    html = await readFile(path.join(await page(), 'index.html'), 'utf8');
  } catch (error) {
    const reason = messageOf(error).split('\n')[0];
    return void response.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }).end(`${reason}\n`);
  }
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }).end(html);
}

/**
 * Takes the lock at `lockPath` and serves the tasks over HTTP on 127.0.0.1, each read through `run`, at most four at once;
 * with `hub`, on its port too. Fails, with the lock left as it was, while another live process holds it.
 */
export async function startServer({ port, lockPath, run, keepAliveMs = KEEP_ALIVE_MS, changes, webDist, hub, thisHost }: ServerOptions): Promise<LedgerServer> {
  mkdirSync(path.dirname(lockPath), { recursive: true });
  const lock = holdLock(lockPath, { port, hubPort: hub?.port } satisfies ServerPorts);
  if (!('release' in lock)) {
    const by = lock.holder === undefined ? 'by another process' : `as process ${lock.holder.pid} since ${lock.holder.since}`;
    fail(`ledger serve is already running ${by}: ${lockPath} holds its process id. Stop that one first.`);
  }

  const startedAt = new Date().toISOString();
  const streams = new Set<ServerResponse>();
  const stopping = new AbortController();
  const cliSlot = limiter(MAX_CLI_RUNS, stopping.signal);
  const cli = (args: string[], kind: CliKind, input?: CliInput): Promise<CliRun> => cliSlot(() => run(args, stopping.signal, kind, input));
  let followed = unfollowed;

  const broadcast = (event: string, data: unknown): void => {
    const text = eventText(event, data);
    for (const stream of streams) stream.write(text);
  };

  /** Sends what `args` printed, as `shape` gives it; with `operatorExit`, an exit 6 gets 409 with needsOperator, as a write's does. */
  const read = async (
    response: ServerResponse,
    args: string[],
    { shape = (output) => output, operatorExit = false }: { shape?: (output: unknown) => unknown; operatorExit?: boolean } = {},
  ): Promise<void> => {
    const command = commandOf(args);
    let ran: CliRun;
    try {
      ran = await cli(args, 'read');
    } catch (error) {
      return sendJson(response, 502, { ok: false, error: `Could not run ${command}: ${error instanceof Error ? error.message : String(error)}` });
    }
    if (operatorExit && ran.code === NEEDS_OPERATOR) return refuse(response, operatorRefusal(args, ran));
    if (ran.code !== 0) {
      const reason = jsonError(ran.stdout);
      return sendJson(response, 502, { ok: false, error: `${command} exited ${ran.code}${reason === undefined ? '.' : `: ${reason}`}`, stderr: tail(ran.stderr) });
    }
    try {
      sendJson(response, 200, shape(JSON.parse(ran.stdout)));
    } catch {
      sendJson(response, 502, { ok: false, error: `${command} printed no JSON.`, stderr: tail(ran.stderr) });
    }
  };

  /** The listing GET /tasks gives: ledger list asks GitHub nothing, so the review states come from the last PR poll, as in hello and snapshot. */
  const listingWithReviewStates = (listing: unknown): unknown =>
    isRecord(listing) && Array.isArray(listing.tasks) ? { ...listing, tasks: followed.withReviewStates(listing.tasks) } : listing;

  /** The task list of `ledger list`, or why it could not be read. */
  const listed = async (): Promise<unknown[] | Refusal> => {
    try {
      const ran = await cli(LIST_ARGS, 'read');
      return ran.code === NEEDS_OPERATOR ? operatorRefusal(LIST_ARGS, ran) : tasksOf(ran);
    } catch (error) {
      return { status: 502, error: messageOf(error) };
    }
  };
  const liveRows = (tasks: unknown[], matches: (row: Record<string, unknown>) => boolean): Record<string, unknown>[] =>
    tasks.filter((task): task is Record<string, unknown> => isRecord(task) && task.place !== 'archive' && matches(task));
  const mainsOf = (rows: Record<string, unknown>[]): string[] => [...new Set(rows.flatMap(({ main }) => (typeof main === 'string' ? [main] : [])))];
  /** The key a row's repo has now: a renamed repo's rows keep their old key as `repo`. */
  const currentKey = ({ repo, currentRepo }: Record<string, unknown>): unknown => currentRepo ?? repo;

  /** Every key the rows of `tasks` show the repo with the key `repo` by: that key, the key it is an old key of, and each old key of that one. */
  const keysOfRepo = (tasks: unknown[], repo: string): Set<unknown> => {
    const rows = tasks.filter(isRecord);
    const now = currentKey(rows.find((row) => row.repo === repo) ?? { repo });
    return new Set([repo, now, ...rows.filter((row) => currentKey(row) === now).map((row) => row.repo)]);
  };

  /**
   * The checkout this machine's host record names for the repo with the key `repo`; undefined without one, or without the
   * host label of this machine. A record can be older than what its folder holds now, so the folder counts only while
   * ledger session finds a main checkout there whose key is one the rows of `tasks` show that repo by; else 409.
   */
  const recordedMain = async (repo: string, tasks: unknown[]): Promise<string | undefined | Refusal> => {
    if (thisHost === undefined) return undefined;
    let folder: string | undefined;
    try {
      const repos = machinesOf(await cli(HOSTS_ARGS, 'read')).find(({ host }) => host === thisHost)?.repos;
      folder = repos !== undefined && Object.hasOwn(repos, repo) ? repos[repo] : undefined;
    } catch (error) {
      return { status: 502, error: messageOf(error) };
    }
    if (folder === undefined) return undefined;
    const args = sessionArgs(folder);
    let ran: CliRun;
    try {
      ran = await cli(args, 'read');
    } catch (error) {
      return { status: 502, error: `Could not run ${commandOf(args)}: ${messageOf(error)}` };
    }
    if (ran.code === NEEDS_OPERATOR) return operatorRefusal(args, ran);
    if (ran.code !== 0) return { status: 502, error: exitText(args, ran) };
    const { main, repo: held } = jsonObject(ran.stdout);
    if (typeof main === 'string' && samePath(main, folder) && keysOfRepo(tasks, repo).has(held)) return folder;
    return { status: 409, error: `This machine's host record names ${folder} as its checkout of the repo ${repo}, but that folder is no main checkout of that repo now, so no task of it is written there.` };
  };

  /**
   * The task as its writes name it: by its main checkout, the `main` of its live row in `ledger list`, as followChanges
   * names it; for a task whose rows name none, as a task written by repo name names none, the checkout this machine's
   * host record names for its repo, while it is one of that repo (recordedMain).
   */
  const writeTarget = async (named: TaskName): Promise<Target | Refusal> => {
    const args = showArgs(named);
    let shown: CliRun;
    try {
      shown = await cli(args, 'read');
    } catch (error) {
      return { status: 502, error: `Could not run ${commandOf(args)}: ${messageOf(error)}` };
    }
    // Not 404: show exits non-zero for a missing task and for other failures alike, and says which only in its text.
    if (shown.code === NEEDS_OPERATOR) return operatorRefusal(args, shown);
    if (shown.code !== 0) return { status: 502, error: exitText(args, shown) };
    const { repo } = jsonObject(shown.stdout);
    if (typeof repo !== 'string') return { status: 502, error: `${commandOf(args)} printed no repo.` };
    const tasks = await listed();
    if (!Array.isArray(tasks)) return tasks;
    const { slug } = named;
    const live = liveRows(tasks, (task) => task.repo === repo && task.slug === slug);
    if (live.length === 0) return { status: 404, error: `${slug} in the repo ${repo} is retired, and a retired task does not change.` };
    if (live.some((task) => task.elsewhere === true)) {
      return { status: 409, error: `${slug} in the repo ${repo} is active in a worktree that is not on this machine, so it cannot be changed here.` };
    }
    const mains = mainsOf(live);
    const [main, other] = mains;
    if (other !== undefined) return { status: 409, error: `${slug} in the repo ${repo} is listed with the checkouts ${mains.join(' and ')}, so which one to write is unclear.` };
    const checkout = main ?? (await recordedMain(repo, tasks));
    if (checkout === undefined) return { status: 409, error: `${slug} in the repo ${repo} has no checkout on this machine, nor does this machine's host record name one, so it cannot be changed here.` };
    if (typeof checkout !== 'string') return checkout;
    // Under the old keys too: task discard looks for the slug under every key of the repo.
    const keys = new Set(live.map(currentKey));
    const places = liveRows(tasks, (task) => task.slug === slug && keys.has(currentKey(task))).map((task) => task.place);
    return { repo, slug, main: checkout, places };
  };

  /**
   * The one main checkout on this machine that the live tasks of the repo with the key `repo` name, where a new task of it
   * is written; when they name none here, as a task written by repo name names none, the one this machine's host record
   * names for the key, while it is one of that repo (recordedMain).
   */
  const repoMain = async (repo: string): Promise<string | Refusal> => {
    const tasks = await listed();
    if (!Array.isArray(tasks)) return tasks;
    // A renamed repo's board goes by the key it moved to, its rows' currentRepo.
    const rows = liveRows(tasks, (task) => task.repo === repo || task.currentRepo === repo);
    // The main of a task on another machine is a path there.
    const mains = mainsOf(rows.filter((task) => task.elsewhere !== true));
    const [main, other] = mains;
    const recorded = main === undefined ? await recordedMain(repo, tasks) : undefined;
    if (recorded !== undefined) return recorded;
    if (main === undefined && mainsOf(rows).length > 0) {
      return { status: 409, error: `The live tasks of the repo ${repo} that name a checkout are on other machines, and this machine's host record names none, so a task of it cannot be made here.` };
    }
    if (main === undefined) return { status: 409, error: `No live task of the repo ${repo} names a checkout on this machine, nor does its host record, so a task of it cannot be made here.` };
    if (other !== undefined) return { status: 409, error: `The live tasks of the repo ${repo} name the checkouts ${mains.join(' and ')}, so which one to write is unclear.` };
    return main;
  };

  type Written = { ok: true; output: Record<string, unknown> } | ({ ok: false } & Refusal);
  const writtenOf = (command: string[], ran: CliRun): Written => {
    if (ran.code === NEEDS_OPERATOR) return { ok: false, ...operatorRefusal(command, ran) };
    if (ran.code !== 0) return { ok: false, status: 422, error: exitText(command, ran) };
    const output = jsonObject(ran.stdout);
    return output.ok === true ? { ok: true, output } : { ok: false, status: 422, error: `${commandOf(command)} printed no result: it exited 0 without printing {"ok":true,...}.` };
  };
  /** Runs `args`, one write to `task`, and sends the try as `write`; gives what it printed as JSON, or why it failed. */
  const write = async (task: TaskName, { args, ...input }: Run): Promise<Written> => {
    const written = await cli(args, 'write', input).then(
      (ran) => writtenOf(args, ran),
      (error: unknown): Written => ({ ok: false, status: 502, error: `Could not run ${commandOf(args)}: ${messageOf(error)}` }),
    );
    if (!stopping.signal.aborted) broadcast('write', writeEvent(task, args, written.ok ? undefined : written.error));
    return written;
  };

  const refuse = (response: ServerResponse, { status, error, needsOperator }: Refusal, more: Record<string, unknown> = {}): void =>
    sendJson(response, status, { ok: false, error, ...(needsOperator ? { needsOperator } : {}), ...more });
  const sendWritten = (response: ServerResponse, written: Written): void => (written.ok ? sendJson(response, 200, written.output) : refuse(response, written));

  /** The body of a write, once its headers show a page that may write sent it; or why it is refused. */
  const writeBody = async (request: IncomingMessage, writers: Writers): Promise<string | Refusal> => {
    const refused = writeRefusal(request, writers);
    if (refused !== undefined) return refused;
    return (await bodyOf(request, MAX_BODY_BYTES)) ?? { status: 413, error: `The body is over ${MAX_BODY_BYTES} bytes.` };
  };

  /** Adds the labels the body names to the task, then removes those it names; the remove runs only after an add that went through. */
  const editLabels = async (request: IncomingMessage, response: ServerResponse, named: TaskName, writers: Writers): Promise<void> => {
    const text = await writeBody(request, writers);
    if (typeof text !== 'string') return refuse(response, text);
    const edit = labelEdit(text);
    if (typeof edit === 'string') return refuse(response, { status: 400, error: edit });
    const task = await writeTarget(named);
    if ('error' in task) return refuse(response, task);

    const outputs: Partial<Record<'add' | 'remove', Record<string, unknown>>> = {};
    for (const verb of ['add', 'remove'] as const) {
      const labels = edit[verb];
      if (labels.length === 0) continue;
      const written = await write(task, { args: ['notes', 'label', verb, `--task=${refOf(task)}`, '--json', '--', ...labels] });
      if (!written.ok) {
        const { add } = outputs;
        return add === undefined ? refuse(response, written) : refuse(response, { ...written, error: `${written.error} The add before it went through.` }, { added: stringsIn(add.added) });
      }
      outputs[verb] = written.output;
    }
    const { add, remove } = outputs;
    sendJson(response, 200, { ok: true, added: stringsIn(add?.added), removed: stringsIn(remove?.removed), labels: stringsIn((remove ?? add)?.labels) });
  };

  const changeTask = async (request: IncomingMessage, response: ServerResponse, named: TaskName, change: TaskWrite, writers: Writers): Promise<void> => {
    const text = await writeBody(request, writers);
    if (typeof text !== 'string') return refuse(response, text);
    const run = change.parse(text);
    if (typeof run === 'string') return refuse(response, { status: 400, error: run });
    const task = await writeTarget(named);
    if ('error' in task) return refuse(response, task);
    const conflict = change.conflict?.(task);
    if (conflict !== undefined) return refuse(response, conflict);
    sendWritten(response, await write(task, run(task)));
  };

  /** Writes a backlog task of the repo with the key `repo`, in the one checkout of it on this machine; task new refuses a bad slug itself. */
  const newTask = async (request: IncomingMessage, response: ServerResponse, repo: string, writers: Writers): Promise<void> => {
    const text = await writeBody(request, writers);
    if (typeof text !== 'string') return refuse(response, text);
    const body = bodyAs(NEW_TASK, text);
    if (typeof body === 'string') return refuse(response, { status: 400, error: body });
    const main = await repoMain(repo);
    if (typeof main !== 'string') return refuse(response, main);
    const { slug, goal, kind, labels = [], requires = [] } = body;
    const options = [...valued('--kind', kind), ...labels.map((label) => `--label=${label}`), ...requires.map((requirement) => `--requires=${requirement}`)];
    // Run in the main checkout: run in a task's worktree, task new notes the new task as a decision of that task.
    sendWritten(response, await write({ repo, slug }, { args: ['task', 'new', `--repo=${main}`, `--goal=${goal}`, ...options, '--json', '--', slug], cwd: main }));
  };

  /** dispatch pick opens the store to read and writes nothing, so it is a read, with no write checks. */
  const pickMachine = async (response: ServerResponse, named: TaskName): Promise<void> => {
    const task = await writeTarget(named);
    if ('error' in task) return refuse(response, task);
    await read(response, ['dispatch', 'pick', '--json', `--repo=${task.main}`, '--', task.slug], { operatorExit: true });
  };

  type Route = { method: 'GET' | 'POST'; serve: (request: IncomingMessage, response: ServerResponse, writers: Writers) => Promise<void> };
  /**
   * The route of a task write or a task's dispatch pick, `repo` as ledger show --repo takes it, or a repo key for a new task;
   * undefined for any other path. The route words are matched as sent, so that an encoded slash cannot join two words into one.
   */
  const taskRoute = ({ raw: [root, , , ...words], decoded: [, repo, slug] }: Segments): Route | undefined => {
    if (root !== 'tasks' || repo === undefined) return undefined;
    if (slug === undefined) return { method: 'POST', serve: (request, response, writers) => newTask(request, response, repo, writers) };
    const named = { repo, slug };
    const word = words.join('/');
    if (word === 'labels') return { method: 'POST', serve: (request, response, writers) => editLabels(request, response, named, writers) };
    if (word === 'dispatch') return { method: 'GET', serve: (_request, response) => pickMachine(response, named) };
    const change = TASK_WRITES.get(word);
    return change && { method: 'POST', serve: (request, response, writers) => changeTask(request, response, named, change, writers) };
  };

  /** Sends hello with the task list each later snapshot is compared with, and the activity each later `activity` event follows, so a page needs no GET /tasks before it. */
  const openStream = async (response: ServerResponse): Promise<void> => {
    response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store' }).flushHeaders();
    let open = true;
    response.on('close', () => {
      open = false;
      streams.delete(response);
    });
    await followed.loaded();
    if (!open || stopping.signal.aborted) return;
    // In one step with the read of the list, so that no snapshot can be sent between hello and the stream's first event.
    streams.add(response);
    const activity = followed.activity?.();
    response.write(eventText('hello', { pid: process.pid, startedAt, version: 0, ...followed.snapshot(), ...(activity === undefined ? {} : { activity }) }));
  };

  const page: PageBuild | undefined = typeof webDist === 'string' ? () => Promise.resolve(webDist) : webDist;

  /** Answers a request that its port let through, where `writers` may write. */
  const answer = (request: IncomingMessage, response: ServerResponse, writers: Writers): void => {
    if (page !== undefined && isPagePath(request.url)) {
      if (request.method !== 'GET') return sendJson(response, 405, { ok: false, error: `${request.url} takes GET only.` }, { Allow: 'GET' });
      return void sendPage(response, page).catch(() => response.destroy());
    }
    const segments = segmentsOf(request.url);
    const routed = segments && taskRoute(segments);
    if (routed !== undefined) {
      if (request.method !== routed.method) return sendJson(response, 405, { ok: false, error: `${request.url} takes ${routed.method} only.` }, { Allow: routed.method });
      return void routed.serve(request, response, writers).catch(() => response.destroy());
    }
    const args = segments && readArgs(segments.decoded);
    const route = segments?.decoded.join('/');
    if (args === undefined && route !== 'health' && route !== 'events') return sendJson(response, 404, { ok: false, error: `No route ${request.url}.` });
    if (request.method !== 'GET') return sendJson(response, 405, { ok: false, error: `${request.url} takes GET only.` }, { Allow: 'GET' });
    if (args !== undefined) return void read(response, args, { shape: route === 'tasks' ? listingWithReviewStates : undefined });
    if (route === 'health') return sendJson(response, 200, { ok: true, pid: process.pid, startedAt, clients: streams.size });
    void openStream(response).catch(() => response.destroy());
  };
  /** A server that answers each request `access` lets through, and refuses the rest. */
  const serverFor = (access: (request: IncomingMessage) => Writers | Refusal): Server =>
    createServer({ requireHostHeader: false }, (request, response) => {
      const writers = access(request);
      if ('error' in writers) return refuse(response, writers);
      answer(request, response, writers);
    });

  let own = 0;
  const server = serverFor((request) => localAccess(request, own));
  const hubServer = hub === undefined ? undefined : serverFor((request) => hubAccess(request, hub.read));
  const servers = hubServer === undefined ? [server] : [server, hubServer];
  const closeAll = async (): Promise<void> => {
    await Promise.all(
      servers.map(
        (each) =>
          new Promise<void>((closed) => {
            each.close(() => closed());
            each.closeAllConnections();
          }),
      ),
    );
  };

  let address: AddressInfo;
  try {
    address = await listen(server, port);
  } catch (error) {
    lock.release();
    fail(`ledger serve cannot listen on ${HOST}:${port}: ${error instanceof Error ? error.message : String(error)}`);
  }
  own = address.port;
  let hubAddress: AddressInfo | undefined;
  if (hub !== undefined && hubServer !== undefined) {
    try {
      hubAddress = await listen(hubServer, hub.port);
    } catch (error) {
      await closeAll();
      lock.release();
      fail(`ledger serve cannot listen on ${HOST}:${hub.port}, the hub port of "serve.hub", for Tailscale Serve: ${messageOf(error)}. Free that port, or set "serve.hubPort" to another one.`);
    }
  }

  const keepAlive = setInterval(() => {
    for (const stream of streams) stream.write(': keep-alive\n\n');
  }, keepAliveMs);
  if (changes !== undefined) followed = followChanges(changes, { cli, broadcast, signal: stopping.signal, thisHost });

  let closing: Promise<void> | undefined;
  return {
    url: `http://${HOST}:${address.port}`,
    address,
    hubAddress,
    broadcast,
    close: () =>
      (closing ??= (async () => {
        stopping.abort(new Error('ledger serve stopped.'));
        clearInterval(keepAlive);
        for (const stream of streams) stream.end();
        await closeAll();
        lock.release();
      })()),
  };
}

const STOP_SIGNALS = ['SIGINT', 'SIGTERM'] as const;

/** Runs `work`, and prints why it failed rather than stop the server; gives whether it went through. */
function reportFailure(print: (text: string) => void, what: string, work: () => void): boolean {
  try {
    work();
    return true;
  } catch (error) {
    print(`${what}: ${messageOf(error)}`);
    return false;
  }
}

/**
 * Whether the mailbox writers are on, asked before each pickup. The first check notes the commit this machine runs
 * from, so that it counts at that commit. The first answer, and each change of it, writes or removes the mailbox field
 * to match, so a field a serve that stopped uncleanly left is removed while the writers are off. After a write that
 * failed, the field may be on the remote or not, so the next check acts whatever it finds. A pickup runs only once the
 * server holds its lock, so a second server that is refused writes nothing.
 */
export function mailboxSwitch(mailbox: ServeMailbox, print: (text: string) => void): () => boolean {
  let noted = false;
  let published: boolean | undefined;
  return () => {
    if (!noted) {
      noted = true;
      reportFailure(print, 'Could not write the ledger commit this machine runs from on its record', () => mailbox.noteCommit());
    }
    const on = mailbox.writersOn();
    if (on !== published) {
      const what = on ? 'Could not say in the record of this machine, on the remote, that it takes start requests' : 'Could not remove the mailbox field from the record of this machine on the remote';
      published = reportFailure(print, what, () => (on ? mailbox.open() : mailbox.close())) ? on : undefined;
    }
    return on;
  };
}

/**
 * `ledger serve`: serves until SIGINT or SIGTERM, reading through this checkout's bin/ledger in `cwd` with `env`. With
 * `mailbox`, once it holds its lock, it writes the commit it runs from on this machine's record, and takes start
 * requests while the mailbox writers are on: it checks them before each pickup, writes the mailbox field when they turn
 * on and removes it when they turn off, picks the requests up while they are on, and removes the field when it stops.
 */
export async function serve({ port, home, cwd, env, print, mailbox }: { port: number; home: string; cwd: string; env: NodeJS.ProcessEnv; print: (text: string) => void; mailbox?: ServeMailbox }): Promise<void> {
  let stop = (): void => {};
  const stopped = new Promise<void>((resolve) => (stop = resolve));
  // Before the start, so that a signal during it still stops the server, which then gives the lock back.
  for (const signal of STOP_SIGNALS) process.on(signal, stop);
  try {
    const server = await startServer({
      port,
      lockPath: serverLockPath(home),
      run: cliRunner({ cwd, env }),
      changes: {
        storePaths: storePaths(home),
        print,
        gh: ghRunner(env),
        firstPrPollMs: 0,
        boardSources: localBoardSources(env),
        activityHome: home,
        machines: true,
        ...(mailbox === undefined ? {} : { mailboxOn: mailboxSwitch(mailbox, print) }),
      },
      thisHost: validHost(home),
      webDist: pageBuilder({ cache: pageCache(home), print, env }),
      hub: hubListener(home, port),
    });
    try {
      const toHub = server.hubAddress === undefined ? '' : `, and to Tailscale Serve for "serve.hub" on http://${HOST}:${server.hubAddress.port}`;
      print(`Serving the tasks on ${server.url}${toHub}. Press Ctrl-C to stop.`);
      await stopped;
    } finally {
      // Also after an open that failed, which may have written the field before its push failed. Before the close gives
      // the lock back: a server that takes it next writes its own field, which this removal must never undo.
      if (mailbox !== undefined) reportFailure(print, 'Could not remove the mailbox field from the record of this machine on the remote; other machines may send it start requests until its next start', () => mailbox.close());
      await server.close();
    }
  } finally {
    for (const signal of STOP_SIGNALS) process.off(signal, stop);
  }
}
