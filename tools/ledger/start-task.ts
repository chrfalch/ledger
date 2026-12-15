// @ref LLP 0004#starttask-and-its-inputs — the one code that starts a task, and the arrival that carries a start on.
import { accountText, launchModelHere, type AccountNote } from './accounts.js';
import { claimClock, claimLedger, Held, inThread, knownSession, liveClaim, readT3Environment, requiredSession } from './claims.js';
import { parentUnreachable, readLiveData } from './dispatch.js';
import { fail, Failure, firstLine, needsOperator } from './failure.js';
import { isLiveStart, isReadableSlug, mayHaveThread, type Start, type StartParent } from './format.js';
import { mainCheckout } from './git.js';
import { checkoutNamedBy, hasMailbox, type HostRecord } from './hosts.js';
import type { StartClone } from './mailbox.js';
import { noMailboxWriter, requestsFor, resultOf, type Off, type Unsupported } from './mailbox-store.js';
import { childOf, parseThreadAt, type T3Thread } from './parent-thread.js';
import { samePath } from './paths.js';
import { checkoutForGo, cloneFolder, cloneOn } from './repo-clone.js';
import { isRepoKey } from './repo-key.js';
import { isRepoPath, knownRepos, knownReposText, reposNamed, repoList, t3Titles, titleOnlyText, titleToConfirm, type T3Titles } from './repo-name.js';
import { badRequiresText, hostFit } from './requires.js';
import { runClock, runEnv } from './run-io.js';
import { hostProblem, readReposFolder, type RuntimeMode } from './settings.js';
import { dropReservedBlock, dropStart, expireStart, holdsTask, isThisMachine, launchStart, markArrived, parentRunCaller, putBack, recordThread, RELAUNCH_MS, reserveStart, reserveStartWithChange, startResult, undoReservation, type StartT3, type StartTask } from './start-reservation.js';
import type { LedgerStore } from './store.js';
import { pullAfterMiss, pullForSession } from './sync.js';
import * as t3Client from './t3-client.js';
import { addRepoToThisHost } from './this-host.js';
import { checkoutHere, findTasks, isCheckoutOf, keyOf, namedChildren, notASlug, notOnThisMachine, storedRepo, storedRepoOf, type StoredRepo, type Task } from './tasks.js';
import { sleep } from './wait.js';
import { createBacklogTask, currentTask, goPick, goPicked, goTask, noteNewTask, otherMachineRecord, taskFields, updateLedger, type Context, type GoRepo, type GoResult, type TaskOptions } from './write.js';

/** The t3 calls a start makes; tests give fakes. */
export type StartTaskT3 = StartT3 & Pick<typeof t3Client, 'sendMessage'>;

/** A task `ledger task start --new` writes to the store before it starts it: its slug, its content, and the repo `repo` names. */
export type NewTask = { slug: string } & Pick<TaskOptions, 'goal' | 'designRefs' | 'kind' | 'label' | 'repo'>;

/** What a start starts: a new task, or the task or parent that `<slug>[@<repo>]` names. */
export type StartTarget = { new: NewTask } | { name: string };

/**
 * `parentRun` is the parent run that starts a child, whose session stays on the parent; its link goes on the
 * reservation. `startedBy` is the thread a relayed `ledger go --from` names, written as `started by` when the task has
 * none and the start goes on in place. `model` is what a thread this start opens runs with, as the dispatch pick chose it;
 * without one, a pool of Claude accounts in the dispatch settings may give one (LLP 0007, "Thread launch"), else
 * `defaultModel` when given. `on` is the host label of the machine the operator named for the start; this machine
 * without it. `runtimeMode` is the mode a thread on that machine runs in, which only T3's launch tool sets, so the start
 * goes over MCP, never through the mailbox (LLP 0004, "The MCP fallback").
 */
export type StartOptions = { session?: string; parentRun?: StartParent; startedBy?: Required<T3Thread>; model?: t3Client.ThreadModel; defaultModel?: t3Client.ThreadModel; on?: string; runtimeMode?: RuntimeMode };

/** The machine a start goes to, and the runtime mode of a thread it opens there. */
type Where = Pick<StartOptions, 'on' | 'runtimeMode'>;

/** A task by its slug and the current key of its repo, as `<slug>@<key>` names it from any folder. */
type Named = { slug: string; repo: string };

type Asks = { status: 'asks'; question: string; options: string[] };
type Refused = { status: 'refused'; reason: string };

/** Where a start on another machine opens its thread there: its checkout of the repo, or the clone it asks that machine to make. */
type Place = { root: string } | { clone: StartClone };

/**
 * The one outcome of a start (LLP 0004, "startTask and its inputs"): `started`, a thread opened or was sent the start
 * again; `in-place`, this session goes on in `worktree`, which a parent has none of; `starting`, another live start
 * holds the task on `host`; `requested`, the start waits in the mailbox of `host`, whose ledger serve opens its thread,
 * and this machine's serve reports the outcome to the requesting thread; `relay`, `host` takes no requests, so the
 * caller, a T3 thread, launches `line` there over MCP, at the place given, while its reservation holds the task until
 * `expires`; `asks`, one question with its options;
 * `refused`, a reason the operator can act on. `noted` is the ledger of the task the caller runs in, whose Decisions got
 * a line for the new task a start wrote.
 */
type Outcome =
  | (Named & { status: 'started'; host: string; project: string; thread: string; start: string; account?: AccountNote })
  | (Named & { status: 'in-place'; worktree?: string; parent?: true; start: string; warning?: string })
  | (Named & { status: 'starting'; host: string })
  | (Named & { status: 'requested'; host: string; start: string; note?: string })
  | (Named & { status: 'relay'; host: string; start: string; expires: string; line: string } & Place)
  | Asks
  | Refused;
export type StartResult = Outcome & { noted?: string };

/** `--start` carries a reservation on; `--resume` goes on with an active task this session holds or is handed by `from`. */
export type ArriveHow = { start: string } | { resume: true; from?: string };

/**
 * `pause` waits between the pulls for a start that has not reached this machine yet, and `pull` pulls the store within
 * the milliseconds it is given; tests give fakes of both.
 */
export type ArriveOptions = { session?: string; pause?: (ms: number) => void; pull?: (ms: number) => void };

/** `warning` says that the start was taken over while it arrived: the session holds the task all the same. */
export type ArriveResult = (Named & { status: 'arrived'; worktree?: string; parent?: true; warning?: string }) | Refused;

/** How long an arrival pulls for a start id another machine may not have pushed yet, the pulls included. */
const ARRIVAL_WAIT_MS = 30_000;
const GO_FROM_PULL_MS = 15_000;
const PULL_EVERY_MS = 1_000;

const refused = (reason: string): Refused => ({ status: 'refused', reason });

/** The first message of the start `id` of `slug` of the repo `key`, as a start sends it and a mailbox target requires it. */
export const startLine = (slug: string, key: string, id: string): string => `go ${slug}@${key} #start:${id}`;
const isResult = <T extends object>(value: T | Outcome): value is Outcome => 'status' in value;

/** The T3 thread this command runs in, as T3 Code names it; undefined outside one. */
function ownThread(): string | undefined {
  const thread = runEnv().T3CODE_THREAD_ID;
  return thread !== undefined && /^\S+$/.test(thread) ? thread : undefined;
}

/** The repo the operator's `name` names (repo-name.ts): its current key, or the question of which one, or why none. */
function namedRepo(store: LedgerStore, name: string, typed: string, t3?: T3Titles): { key: string } | Asks | Refused {
  const keys = isRepoKey(name) ? reposNamed(store, name, t3) : [];
  const toConfirm = t3 === undefined ? undefined : titleToConfirm(store, name, t3, keys);
  if (toConfirm !== undefined) return { status: 'asks', question: `${titleOnlyText(typed, toConfirm)} Is ${toConfirm} meant?`, options: [toConfirm] };
  if (keys.length === 1) return { key: keys[0] };
  if (keys.length === 0) return refused(`${typed} names no repo: no key, alias, label or last segment of a key is ${name}, ignoring case. ${knownReposText(store)}`);
  return { status: 'asks', question: `${typed} names ${keys.length} repos: ${repoList(keys)}. Which one is meant?`, options: keys };
}

/** The live ledgers of `slug` in the repo `key`, or in any repo, active ones before backlog ones, out of `tasks`. */
function liveOf(tasks: Task[], slug: string, key: string | undefined): Task[] {
  const live = tasks.filter((task) => task.slug === slug && task.place !== 'archive' && (key === undefined || task.repoKeys.includes(key)));
  return [...live.filter(({ place }) => place === 'active'), ...live.filter(({ place }) => place !== 'active')];
}

/** The task `<slug>[@<repo>]` names, after one pull when the store has none yet, as another machine may have pushed it. */
function namedTask({ store, paths }: Context, name: string): { task: Task; tasks: Task[] } | Asks | Refused {
  const at = name.indexOf('@');
  const slug = at === -1 ? name : name.slice(0, at);
  if (!isReadableSlug(slug)) fail(notASlug(slug), 2);
  let key: string | undefined;
  if (at !== -1) {
    const repo = namedRepo(store, name.slice(at + 1), name);
    if (isResult(repo)) return repo;
    key = repo.key;
  }
  let tasks = findTasks(store);
  if (liveOf(tasks, slug, key).length === 0) {
    pullAfterMiss(paths);
    tasks = findTasks(store);
  }
  const live = liveOf(tasks, slug, key);
  const repos = [...new Set(live.map(keyOf))];
  if (repos.length === 0) return refused(`No live task ${slug}${key === undefined ? '' : ` in ${key}`}. ledger task start --new --slug ${slug} writes a new one.`);
  if (repos.length > 1) return { status: 'asks', question: `${slug} is a task of ${repos.length} repos: ${repoList(repos)}. Which one is meant?`, options: repos.map((repo) => `${slug}@${repo}`) };
  return { task: live[0], tasks };
}

/** This machine's checkout of the repo `key`: the one its host record names, else `main`, the one a ledger names (LLP 0004, "Project and checkout"). */
export const checkoutOf = (store: LedgerStore, tasks: Task[], key: string, main: string | undefined): string | undefined => checkoutHere(store, storedRepo(store, tasks, key), main, []);

/** Why an active task cannot start here: its record names another machine, which alone changes it. */
function activeElsewhere(store: LedgerStore, task: Task): string | undefined {
  const stored = task.place === 'active' ? store.active.read(task.repo, task.name) : undefined;
  return stored === undefined ? undefined : otherMachineRecord(store, task.slug, stored.text);
}

/**
 * The task the caller holds besides `slug` of `key`, which keeps it from going on in place: an active task of this
 * machine its session claims live, or a parent whose `- thread:` is its thread, as a parent claims nothing.
 */
function heldBesides({ paths }: Context, tasks: Task[], slug: string, key: string, session: string | undefined, thread: string | undefined): Task | undefined {
  const clock = claimClock(paths.home);
  const others = tasks.filter((task) => task.place !== 'archive' && !(task.slug === slug && keyOf(task) === key));
  const claimed = session === undefined ? undefined : others.find((task) => task.place === 'active' && !task.elsewhere && liveClaim(task.ledger.location.claim, clock)?.session === session);
  if (claimed !== undefined || thread === undefined) return claimed;
  return others.find((task) => task.ledger.location.thread === thread && namedChildren(task, tasks).length > 0);
}

/** Who starts: the session and thread of the caller, the id its reservation names it by, and the parent run it is, if any. */
type Caller = { session: string | undefined; thread: string | undefined; caller: string; parentRun: StartParent | undefined };

/**
 * Where a start goes on, as known before it writes or clones anything: `checkout` is undefined when only a clone gives
 * one. `parentThread` is the thread a parent's start arrived in, on this machine, which gets this start as a message.
 */
type Plan = { host: string; checkout: string | undefined; inPlace: boolean; parentThread?: string };

/**
 * A start on the machine `host`, which is not this one: its thread opens at `place` there, through its mailbox when
 * `mailbox`, else by this T3 thread's launch over MCP (LLP 0004, "The MCP fallback").
 */
type Elsewhere = { host: string; place: Place; mailbox: boolean };

/**
 * The thread of the parent `task` that a start from another thread messages, as a parent runs its tree only in its own
 * thread (LLP 0004, "Parent run"): its `- thread:`, with the `- environment:` it runs in.
 */
function parentThreadOf(task: Task, tasks: Task[], thread: string | undefined): { thread: string; environment?: string } | undefined {
  const { thread: recorded, environment } = task.ledger.location;
  if (recorded === undefined || recorded === thread || namedChildren(task, tasks).length === 0) return undefined;
  return environment === undefined ? { thread: recorded } : { thread: recorded, environment };
}

/**
 * What the start of `slug` of `key` will do, or the result it already has, from the store and this machine alone, so
 * that a start it can tell will be refused, or will find another start under way, writes and clones nothing. `task` is
 * undefined for a task not written yet.
 */
function plan(context: Context, tasks: Task[], { slug, key, task }: { slug: string; key: string; task?: Task }, { session, thread, caller, parentRun }: Caller, { on, runtimeMode }: Where = {}): Plan | Elsewhere | StartResult {
  const { store, paths, cwd } = context;
  const go = `go ${slug}@${key}`;
  const there = on === undefined ? undefined : machineNamed(store, slug, on);
  if (there !== undefined && isResult(there)) return there;
  // `t3 thread start` has no flag for a runtime mode, so the hook launches such a start here through T3's tool itself.
  if (there === undefined && runtimeMode !== undefined) return refused(`A start of ${slug} on this machine with a runtime mode launches through T3's tool, not ledger task start. Name another machine with --on, or start it with no runtime mode.`);
  if (task !== undefined) {
    const elsewhere = activeElsewhere(store, task);
    if (elsewhere !== undefined) return refused(elsewhere);
    const claim = liveClaim(task.ledger.location.claim, claimClock(paths.home));
    if (claim !== undefined && claim.session !== session) {
      return refused(`${slug} is held by session ${claim.session}, active ${claim.active}. Only the operator takes it over: ledger task claim ${slug} --take-over --session <their session>, in ${task.main ?? `a checkout of ${key}`}, then ${go} resumes it there.`);
    }
    const { start } = task.ledger.location;
    // As reserveStart decides it, so a start that a target's expired result released is not taken as under way here.
    if (start !== undefined && holdsTask(start, startResult(context, start), runClock().now()) && start.caller !== caller) return { status: 'starting', slug, repo: key, host: start.host };
    // A takeover keeps the host of a start that may have opened a thread, and only that machine can look for it.
    if (mayHaveThread(start) && !isLiveStart(start, runClock().now())) {
      if (there === undefined ? !isThisMachine(store, start.host) : start.host !== there.host) {
        return refused(
          there !== undefined && isThisMachine(store, start.host)
            ? `The start ${start.id} of ${slug} may have opened a thread on ${start.host}, this machine, and only this machine can look for it, so ${slug} does not start on ${there.host}. Run ${go} here, which looks for that thread first.`
            : `The start ${start.id} of ${slug} may have opened a thread on ${start.host}, and only that machine can look for it. Start ${slug} there.`,
        );
      }
    }
  }
  if (there !== undefined) return elsewhere(context, tasks, { slug, key, task }, there, { thread, runtimeMode });
  const parentThread = task === undefined ? undefined : parentThreadOf(task, tasks, thread);
  if (parentThread !== undefined) {
    const here = readT3Environment();
    if (parentThread.environment === undefined) {
      return refused(`The thread ${parentThread.thread} of ${slug} names no T3 environment, so this machine cannot tell where it runs, and a second thread would split the tree. Start ${slug} in that thread.`);
    }
    if (!('environment' in here) || here.environment !== parentThread.environment) {
      return refused(`The thread of ${slug} runs in the T3 environment ${parentThread.environment}, not on this machine. Start ${slug} there.`);
    }
  }
  const host = store.host;
  if (host === undefined) return refused(hostProblem(paths.home) ?? 'This machine has no host label, so no start can be reserved for it.');
  const checkout = checkoutOf(store, tasks, key, task?.main);
  const cwdMain = mainCheckout(cwd);
  const inCheckout = checkout !== undefined && cwdMain !== undefined && samePath(cwdMain, checkout);
  const held = heldBesides(context, tasks, slug, key, session, thread);
  const t3Here = 'environment' in readT3Environment();
  // A session claims what it starts in place, so a caller with none can only open a thread. With no T3 to open one, a
  // session that holds another task switches to this one, as a clear point does (LLP 0004, "Where the work runs").
  const inPlace = parentRun === undefined && parentThread === undefined && session !== undefined && inCheckout && (held === undefined || !t3Here);
  if (!inPlace && !t3Here) {
    const noT3 = `No T3 runs on this machine to open a thread for ${slug}`;
    if (checkout === undefined) return refused(`${noT3}, and this machine has no checkout of ${key}. Clone it, open a session in that checkout and run ${go} there.`);
    return refused(
      inCheckout && held !== undefined
        ? `${noT3}, and this session holds ${held.slug}. Open a new session in ${checkout} and run ${go} there.`
        : `${noT3}. Open a session in ${checkout} and run ${go} there.`,
    );
  }
  return { host, checkout, inPlace, ...(parentThread === undefined ? {} : { parentThread: parentThread.thread }) };
}

/** The host record of the machine `--on <host>` names; undefined for this machine, and a refusal for a label no record has. */
function machineNamed(store: LedgerStore, slug: string, on: string): HostRecord | undefined | Refused {
  const host = on.toLowerCase();
  if (isThisMachine(store, host)) return undefined;
  const records = store.hosts.list();
  const record = records.find((each) => each.host === host);
  if (record !== undefined) return record;
  const known = records.length === 0 ? 'No machine has written a host record yet; each writes one when a session starts there.' : `Known hosts: ${records.map((each) => each.host).join(', ')}.`;
  return refused(`No machine has the host label "${on}", so ${slug} was not started. ${known}`);
}

/**
 * The plan of a start on the machine of `record`, not this one, from the store alone: never in place, and with nothing of
 * this machine's checkout, clone or T3 to check. A task active here moves there instead. A requirement that `ledger
 * dispatch pick` enforces refuses it though the operator named the machine (LLP 0004, "Machine"). With no mailbox to
 * take it, or a runtime mode that only T3's launch tool sets, only a T3 thread can launch it there.
 */
function elsewhere(context: Context, tasks: Task[], { slug, key, task }: { slug: string; key: string; task?: Task }, record: HostRecord, { thread, runtimeMode }: { thread: string | undefined; runtimeMode: RuntimeMode | undefined }): Elsewhere | Refused {
  const { store } = context;
  const { host } = record;
  if (task !== undefined) {
    if (task.place === 'active') return refused(`${slug} is active on this machine, so it does not start again on ${host}. Hand it there with ledger task move ${slug} --to ${host}.`);
    const parentThread = parentThreadOf(task, tasks, thread);
    if (parentThread !== undefined) return refused(`The thread ${parentThread.thread} of ${slug} runs its tree, and a second thread on ${host} would split it. Start ${slug} in that thread.`);
    const requirement = requirementOn(store, tasks, task, record);
    if (requirement !== undefined) return refused(requirement);
  }
  const place = placeOn(record, storedRepo(store, tasks, key));
  if ('problem' in place) return refused(`${host} has no checkout of ${key} in its host record, and cannot clone it: ${place.problem}.`);
  const unserved = runtimeMode === undefined ? noMailboxTo(context, record) : `a thread with the runtime mode ${runtimeMode} needs T3's launch tool, which the mailbox does not run`;
  if (unserved === undefined) return { host, place, mailbox: true };
  if (thread === undefined) return refused(noRelay(slug, key, host, unserved));
  const start = task?.ledger.location.start;
  if (mayHaveThread(start) && !isLiveStart(start, runClock().now())) return refused(noTakeoverOverMcp(slug, start));
  return { host, place, mailbox: false };
}

/** Only the machine that launched a thread can look for it, and over MCP this one cannot. */
const noTakeoverOverMcp = (slug: string, start: Start): string =>
  `The start ${start.id} of ${slug} may have opened a thread on ${start.host}, and with no mailbox to look for it there, a launch over MCP could open a second one. Look for that thread on ${start.host} first.`;

/** Why a start for `host` does not go on with `start`, the block it holds for another machine, by that block's state. */
const heldForAnother = (slug: string, start: Start, host: string): string =>
  start.state === 'reserved'
    ? `${slug} is reserved for ${start.host} by an earlier start of this caller, ${start.id}, so it does not start on ${host} as well. Start it on ${start.host}, or again once that start expires at ${start.expires}.`
    : `The start ${start.id} of ${slug} may have opened a thread on ${start.host}, and only that machine can look for it. Start ${slug} there.`;

/** Why `task` cannot start on the machine of `record` though the operator named it: a requirement `ledger dispatch pick` enforces there. */
function requirementOn(store: LedgerStore, tasks: Task[], task: Task, record: HostRecord): string | undefined {
  const { requires = [], badRequires } = task.ledger.location;
  // As ledger go there refuses such a task, a start would only hold it until its reservation expired.
  if (badRequires !== undefined) return `${task.slug} cannot start on ${record.host}: ${badRequiresText(badRequires, task.slug)}`;
  const fit = hostFit(requires, record.xcode);
  if (fit.status === 'unmet') return `${task.slug} cannot start on ${record.host}: by its host record, it does not meet what ${task.slug} requires (${fit.reason}).`;
  const child = childOf(store, task, storedRepoOf(tasks));
  return child === undefined ? undefined : parentUnreachable(store.hosts.list(), child, record.host);
}

/** Where the machine of `record` opens a thread of the repo: the checkout its record names, else a clone in its repos folder; else why it cannot. */
function placeOn(record: HostRecord, { keys, noRemote }: StoredRepo): Place | { problem: string } {
  const root = checkoutNamedBy(record, keys);
  if (root !== undefined) return { root };
  const clone = cloneOn(record, keys[0], noRemote);
  return 'problem' in clone ? clone : { clone };
}

/** Why a start on the machine of `record` cannot go through the mailbox (LLP 0004, "No mailbox"); undefined when it can. */
function noMailboxTo(context: Context, record: HostRecord): string | undefined {
  const { store } = context;
  if (!hasMailbox(store.host === undefined ? undefined : store.hosts.read(store.host))) return 'this machine has no mailbox';
  if (!hasMailbox(record)) return `${record.host} has no mailbox`;
  const off = noMailboxWriter(context);
  return off === undefined ? undefined : writersOff(off);
}

const writersOff = (off: Off | Unsupported): string => (off.kind === 'unsupported' ? 'the store of this machine is not git, so it has no mailbox' : 'this machine writes no mailbox records yet');

const noRelay = (slug: string, key: string, host: string, why: string): string =>
  `${slug} cannot be requested of ${host}, as ${why}, so only a T3 thread can start it there, by a launch over MCP. Start it from a T3 thread: /ledger:go ${slug}@${key} --on ${host}.`;

/**
 * Whether a thread this start found or launched before gets its first message again: it never arrived, and its launch
 * is no longer under way, as the block was taken over once it expired or its last attempt began over 2 minutes ago.
 */
function sendsAgain(before: Start | undefined, start: Start): boolean {
  const now = runClock().now();
  const takenOver = before?.id === start.id && !isLiveStart(before, now);
  return takenOver || now.getTime() - Date.parse(start.attempt ?? start.since) >= RELAUNCH_MS;
}

/**
 * Starts a task, the only code that does (LLP 0004): a new task is written to the store first. The target is this
 * machine, unless `on` names another. The start reserves the task, then goes on in place when the caller's session sits
 * in the task's checkout and holds no other task, else opens one thread there whose first message carries the start id.
 * On another machine, it asks that machine's mailbox to open the thread, or gives the start line for the caller's T3
 * thread to launch there. A start refused for what the store and this machine already tell, such as a task another
 * session holds or no T3 here, writes and clones nothing.
 */
export const startTask = (context: Context, target: StartTarget, options: StartOptions = {}, t3: StartTaskT3 = t3Client): StartResult => start(context, target, options, t3).result;

/** startTask, with what `ledger go` did for a task that goes on in place. */
type Begun = { result: StartResult; gone?: GoResult };

function start(context: Context, target: StartTarget, options: StartOptions, t3: StartTaskT3): Begun {
  const begun = begin(context, target, options, t3);
  return 'result' in begun ? begun : { result: begun };
}

function begin(context: Context, target: StartTarget, { session: given, parentRun, startedBy, model, defaultModel, on, runtimeMode }: StartOptions, t3: StartTaskT3): StartResult | Begun {
  const session = knownSession(given);
  const thread = ownThread();
  const caller: Caller = { session, thread, caller: thread ?? session ?? fail('No caller: run this in a T3 thread or a Claude Code session, or pass --session <id>.', 2), parentRun };
  const where: Where = { on, runtimeMode };
  const opens = { startedBy, model, defaultModel, ...where };
  if (!('new' in target)) return beginNamed(context, target.name, caller, opens, t3);
  const written = writeNew(context, target.new, caller, where);
  if (isResult(written)) return written;
  const begun = beginNamed(context, written.name, caller, opens, t3);
  if (written.noted === undefined) return begun;
  return 'result' in begun ? { ...begun, result: { ...begun.result, noted: written.noted } } : { ...begun, noted: written.noted };
}

/**
 * Writes the new task to the store, as `ledger task new` does, once its repo is known and nothing the store tells
 * refuses its start. A repo comes by name only, never from the caller's folder (LLP 0004, "Repo by name"); without one,
 * the start asks which of the known repos.
 */
function writeNew(context: Context, { slug, repo, ...options }: NewTask, caller: Caller, where: Where): { name: string; noted?: string } | StartResult {
  const { store, cwd, paths } = context;
  const fields = taskFields(options);
  const named = newTaskRepo(store, paths.home, slug, repo);
  if (isResult(named)) return named;
  const planned = plan(context, findTasks(store), { slug, key: named.key }, caller, where);
  if (isResult(planned)) return planned;
  const current = currentTask(store, cwd);
  createBacklogTask(context, slug, { key: named.key }, fields);
  const { noted } = noteNewTask(context, current, slug, { key: named.key });
  return { name: `${slug}@${named.key}`, ...(noted === undefined ? {} : { noted }) };
}

/**
 * The repo `repo` names for the new task `slug`, T3 project titles of the live file in HOME `home` included. A name that
 * matches nothing, or none given, asks which of every known repo (LLP 0004, "Repo by name"); a path is refused, as
 * nothing comes from a folder.
 */
function newTaskRepo(store: LedgerStore, home: string, slug: string, repo: string | undefined): { key: string } | Asks | Refused {
  if (repo !== undefined && isRepoPath(repo)) return namedRepo(store, repo, `--repo ${repo}`);
  const t3 = t3Titles(store, readLiveData(home, runClock().now()));
  if (repo !== undefined && isRepoKey(repo) && reposNamed(store, repo, t3).length > 0) return namedRepo(store, repo, `--repo ${repo}`, t3);
  const keys = knownRepos(store);
  if (keys.length === 0) return refused(`Name the repo of the new task ${slug} with --repo <name>. ${knownReposText(store)}`);
  const which = `Which repo is the new task ${slug} for?`;
  return { status: 'asks', question: repo === undefined ? which : `--repo ${repo} names no repo the ledger knows. ${which}`, options: keys };
}

function beginNamed(context: Context, name: string, caller: Caller, { startedBy, model, defaultModel, ...where }: Pick<StartOptions, 'startedBy' | 'model' | 'defaultModel'> & Where, t3: StartTaskT3): StartResult | Begun {
  const { store, paths } = context;
  const { session, parentRun } = caller;
  const found = namedTask(context, name);
  if (isResult(found)) return found;
  const { task, tasks } = found;
  const { slug } = task;
  const key = keyOf(task);
  const planned = plan(context, tasks, { slug, key, task }, caller, where);
  if (isResult(planned)) return planned;
  if ('place' in planned) return startElsewhere(context, task, planned, caller);
  const { host, inPlace, parentThread } = planned;
  // A parent's thread is messaged, not launched, so no clone is made for it.
  if (planned.checkout === undefined && parentThread !== undefined) return refused(`This machine has no checkout of ${key}, though the thread ${parentThread} of ${slug} runs here. Start ${slug} in that thread.`);
  // Before the clone and the reservation, so that dispatch settings that fail to parse leave neither behind.
  const pooled = model === undefined && !inPlace && parentThread === undefined ? launchModelHere(paths.home, store.fleet, host) : undefined;
  const opens = model ?? pooled?.model ?? defaultModel;
  const checkout = planned.checkout ?? checkoutForGo(store, paths.home, slug, storedRepo(store, tasks, key))?.main;
  if (checkout === undefined) return refused(`This machine has no checkout of ${key}, and that key names no remote to clone it from. Copy a checkout of it here, then start ${slug} again.`);

  const reserved: StartTask = { repo: task.repo, slug };
  const before = task.ledger.location.start;
  const reservation = reserveStart(context, reserved, { host, caller: caller.caller, ...(parentRun === undefined ? {} : { parent: parentRun }), inPlace });
  if (reservation.kind === 'refused') return refused(reservation.reason);
  if (reservation.kind === 'starting') return { status: 'starting', slug, repo: key, host: reservation.start.host };
  const { start } = reservation;
  const owner = { id: start.id, caller: caller.caller };
  if (!isThisMachine(store, start.host)) return refused(`The start ${start.id} of ${slug}, which may have opened a thread, is reserved for ${start.host}. Start ${slug} there.`);

  const go = `go ${slug}@${key}`;
  const startedIn = (threadId: string): StartResult => ({ status: 'started', slug, repo: key, host: start.host, project: checkout, thread: threadId, start: start.id });
  // A thread that never arrived gets its start again. One that cannot be sent it leaves the block expired, with its id
  // and thread, so that no other start waits on it and the next one finds that thread.
  const sendAgain = (threadId: string): StartResult => {
    const sent = t3.sendMessage(threadId, startLine(slug, key, start.id));
    if (sent.kind === 'sent') return startedIn(threadId);
    expireStart(context, reserved, owner);
    return refused(`The thread ${threadId} of ${slug} never arrived, and the start could not be sent to it again: ${t3Failure(sent)}`);
  };

  // A start this one took over may have opened its thread, which then carries the task on, not this session.
  if (inPlace && mayHaveThread(start)) {
    const looked = start.thread === undefined ? t3.findStartThread(checkout, start.id, start.since) : { kind: 'found' as const, threadId: start.thread };
    if (looked.kind === 'found') {
      recordThread(context, reserved, start.id, looked.threadId, true);
      return sendAgain(looked.threadId);
    }
    if (looked.kind !== 'none') {
      putBack(context, reserved, start, before);
      return refused(`The start ${start.id} of ${slug} may have opened a thread, and the lookup for it failed, so it did not go on here: ${t3Failure(looked)}`);
    }
  }
  if (inPlace) {
    let arrival: Arrival;
    try {
      arrival = arriveAt(context, task, tasks, checkout, start, session, startedBy);
    } catch (error) {
      // So that the failure, once fixed, can start again at once, rather than wait out the block as another caller.
      dropStart(context, reserved, owner);
      throw error;
    }
    const { arrived, gone } = arrival;
    if (arrived.status === 'refused') return arrived;
    return { result: { ...arrived, status: 'in-place', start: start.id }, ...(gone === undefined ? {} : { gone }) };
  }
  // A block that has a thread already, as a repeated start finds it, goes on as any launched one below; one with none,
  // also a launch left from before the thread was recorded, has its start sent to the parent's thread.
  if (parentThread !== undefined && start.thread === undefined) {
    const sent = t3.sendMessage(parentThread, startLine(slug, key, start.id));
    if (sent.kind !== 'sent') {
      dropStart(context, reserved, owner);
      return refused(`The thread ${parentThread} of ${slug} could not be sent its start: ${t3Failure(sent)}`);
    }
    recordThread(context, reserved, start.id, parentThread, true);
    return startedIn(parentThread);
  }
  const launched = launchStart(context, reserved, owner, { project: checkout, message: go, inPlace: false, ...(opens === undefined ? {} : { model: opens }) }, t3);
  switch (launched.kind) {
    case 'launched': {
      // A thread an earlier attempt opened runs on whatever account that attempt had.
      if (!launched.existing) return { ...startedIn(launched.threadId), ...(pooled === undefined ? {} : { account: pooled.account }) };
      return sendsAgain(before, start) ? sendAgain(launched.threadId) : startedIn(launched.threadId);
    }
    case 'pending':
      return { status: 'starting', slug, repo: key, host: start.host };
    case 'lost':
      return refused(`Another start of ${slug} took its reservation over while this one launched. Start it again to see that start.`);
    case 'expired':
      return refused(`The reservation of ${slug} expired before its thread opened. Start it again.`);
    case 'refused':
      return refused(launched.reason);
    case 'notAdded':
      return refused(`No thread opened for ${slug}: t3 project add ${checkout} failed: ${t3Failure(launched.failure)}`);
    case 'unknown':
      return refused(`The outcome of the launch of the thread of ${slug} is unknown: ${launched.message.replace(/\.$/, '')}. The start stays launching, so the next start of ${slug} looks for that thread first.`);
    default:
      return refused(`No thread opened for ${slug}: ${t3Failure(launched)}`);
  }
}

/**
 * Reserves `task` for the machine `host` and asks it to start the task: through its mailbox, or else by `relay`, the
 * start line for this T3 thread to launch there over MCP. The start id's way, mailbox or MCP, is recorded in this
 * machine's launch log first and never changes, so no id goes both ways (LLP 0004, "On the requester"); under the id's
 * lock, only the first relay of an id is handed out. A start refused before it sent anything out undoes just what its
 * reservation wrote (undoReservation), so a block it resumed stays as it is.
 */
function startElsewhere(context: Context, task: Task, { host, place, mailbox }: Elsewhere, { thread, caller, parentRun }: Caller): StartResult {
  const { slug } = task;
  const key = keyOf(task);
  const { home } = context.paths;
  const reserved: StartTask = { repo: task.repo, slug };
  const starting = (on: string): StartResult => ({ status: 'starting', slug, repo: key, host: on });
  const reservation = reserveStartWithChange(context, reserved, { host, caller, ...(parentRun === undefined ? {} : { parent: parentRun }), inPlace: false });
  if (reservation.kind === 'refused') return refused(reservation.reason);
  if (reservation.kind === 'starting') return starting(reservation.start.host);
  const { start, change } = reservation;
  // Only while this start sent nothing: whatever of its id went out before belongs to the block it replaced or resumed.
  const undo = (): void => undoReservation(context, reserved, change);
  const notStarted = (reason: string): StartResult => {
    undo();
    return refused(reason);
  };
  if (start.host !== host) return notStarted(heldForAnother(slug, start, host));
  const line = startLine(slug, key, start.id);
  let unserved: string | undefined;
  if (mailbox) {
    let sent: t3Client.RequestedStart;
    try {
      sent = t3Client.requestStart(context, { repo: key, start, to: host, message: line, ...place, thread: thread ?? null, putBack: undo });
    } catch (error) {
      if (t3Client.requestMayBeOut(home, start.id)) return refused(requestInDoubt(slug, start, firstLine(error)));
      undo();
      throw error;
    }
    switch (sent.kind) {
      case 'requested':
        return { status: 'requested', slug, repo: key, host, start: start.id, ...(sent.note === undefined ? {} : { note: sent.note }) };
      case 'refused':
        if (sent.goesByMcp !== true) return refused(`${slug} was not requested of ${host}: ${withoutStop(sent.reason)}.`);
        // An id that goes by MCP was relayed already, and its thread may run there; a takeover of it has no mailbox to look for that thread.
        return change.kind === 'tookOver' ? notStarted(noTakeoverOverMcp(slug, start)) : starting(host);
      case 'unknown':
        return refused(requestInDoubt(slug, start, sent.reason));
      case 'pending':
        return starting(host);
      default:
        // Writers that went off once the push was logged as tried leave that request for ledger serve to push.
        if (t3Client.requestMayBeOut(home, start.id)) return refused(requestInDoubt(slug, start, writersOff(sent)));
        unserved = writersOff(sent);
    }
  }
  // The plan's check, on the block as reserved: a store change since the plan may have made it a takeover.
  if (start.state !== 'reserved') return notStarted(noTakeoverOverMcp(slug, start));
  if (thread === undefined) return notStarted(noRelay(slug, key, host, unserved ?? `${host} has no mailbox`));
  let claim: t3Client.McpClaim;
  try {
    claim = t3Client.claimMcpLaunch(home, start.id);
  } catch (error) {
    // A claim that threw handed no relay out.
    undo();
    throw error;
  }
  switch (claim) {
    case 'busy':
    case 'taken':
      return starting(host);
    case 'mailbox':
      return refused(`The start ${start.id} of ${slug} goes through the mailbox, as its request may be out, so it is not launched over MCP. It stays reserved for ${host}, and the ledger serve of this machine reports its outcome.`);
    case 'go':
      return { status: 'relay', slug, repo: key, host, start: start.id, expires: start.expires, line, ...place };
  }
}

const requestInDoubt = (slug: string, start: Start, reason: string): string =>
  `The request to start ${slug} on ${start.host} may have been pushed, or not: ${withoutStop(reason)}. The start ${start.id} stays reserved for ${start.host}, and the ledger serve of this machine reports its outcome.`;

const withoutStop = (text: string): string => text.replace(/\.$/, '');

function t3Failure(failure: t3Client.T3Failure): string {
  if (failure.kind === 'missing') return 't3 is not on the PATH of this machine.';
  return failure.message;
}

/** The start block of the live ledger of `slug` of the repo `key` as the store holds it now. */
const startNow = (store: LedgerStore, slug: string, key: string): Start | undefined => taskOfKey(store, slug, key).task?.ledger.location.start;

/** What an arrival gave, and for a task, what goTask did. */
type Arrival = { arrived: ArriveResult; gone?: GoResult };

/**
 * Carries the start `start` of `task` on in this session: a parent records this thread and environment as its own and
 * starts nothing, as its tree run does; any other task gets its worktree, its claim and its packages as `ledger go` gives
 * them, with `started by` from the parent run that reserved it when it has none. Then the start is marked arrived. A
 * start another caller took over before the arrival began is refused; one taken over after it made the task's worktree
 * and claim arrives all the same, with a warning, as the session holds the task and the other start finds it active.
 */
function arriveAt(context: Context, task: Task, tasks: Task[], checkout: string, start: Start, session: string | undefined, startedBy?: Required<T3Thread>): Arrival {
  const { store } = context;
  const { slug } = task;
  const key = keyOf(task);
  const thread = ownThread();
  const byOther = (other: Start | undefined): string => `The start ${start.id} of ${slug} was taken over${other === undefined ? '' : ` by the start ${other.id}`}`;
  const current = startNow(store, slug, key);
  if (current?.id !== start.id || current.state === 'arrived') return { arrived: refused(`${byOther(current)} before it arrived, so this session starts nothing.`) };
  const arrived = (made: Extract<ArriveResult, { status: 'arrived' }>, holds: string): ArriveResult => {
    const now = taskOfKey(store, slug, key).task ?? task;
    const marked = markArrived(context, { repo: now.repo, slug }, start.id, thread);
    return marked.kind === 'arrived' ? made : { ...made, warning: `${byOther(marked.start)} while it arrived; ${holds}.` };
  };
  if (namedChildren(task, tasks).length > 0) {
    updateLedger(context, task, (text) => {
      const recorded = inThread(text);
      return recorded === text ? undefined : recorded;
    });
    return { arrived: arrived({ status: 'arrived', slug, repo: key, parent: true }, 'this thread is its thread all the same') };
  }
  // goTask writes it only when the task has none, so a resume or a re-run keeps the first.
  const by = (start.parent === undefined ? undefined : parseThreadAt(`${start.parent.thread}@${start.parent.environment}`)) ?? startedBy;
  const arriving = { id: start.id, ...(thread === undefined ? {} : { thread }) };
  const gone = goTask(context, slug, { main: checkout, key }, { ...(session === undefined ? {} : { session }), ...(by === undefined ? {} : { startedBy: by }), pulled: true, arriving });
  return { arrived: arrived({ status: 'arrived', slug, repo: key, worktree: gone.worktree }, `this session holds ${slug} now`), gone };
}

/** The live ledger of `slug` of the repo `key`, which `<slug>@<key>` names; key and its aliases match. */
function taskOfKey(store: LedgerStore, slug: string, key: string): { task: Task | undefined; tasks: Task[] } {
  const tasks = findTasks(store);
  const current = store.aliases.read().get(key) ?? key;
  return { task: liveOf(tasks, slug, current)[0], tasks };
}

/** The live ledger of `slug` of the repo `key` while its start is `id`. */
function startOfKey(store: LedgerStore, slug: string, key: string, id: string): { task: Task; tasks: Task[]; start: Start } | undefined {
  const { task, tasks } = taskOfKey(store, slug, key);
  const start = task?.ledger.location.start;
  return task === undefined || start?.id !== id ? undefined : { task, tasks, start };
}

/**
 * `ledger task arrive <slug>@<key>`, which the prompt hook and startTask call (LLP 0004, "Arrival on the target"). With
 * `--start`, it pulls for up to 30 s, the pulls included, until the store holds that start, live and reserved for this
 * machine, then starts the task in this session, which must sit in its checkout. With `--resume`, it claims an active
 * task of this machine that this session holds, or that the session `from` handed it at a clear point, and gives its
 * worktree; a bare `<slug>` names the one active task of that slug in the store, as a typed `go <slug>` does. Either
 * needs the session, which it claims the task for.
 */
export function arriveTask(context: Context, name: string, how: ArriveHow, { session: given, pause = sleep, pull }: ArriveOptions = {}): ArriveResult {
  const at = name.indexOf('@');
  const bare = at === -1 && 'resume' in how;
  if (!bare && (at <= 0 || at === name.length - 1)) fail(`${name} is not <slug>@<key>: arrive names the task by its slug and the key of its repo.`, 2);
  const slug = bare ? name : name.slice(0, at);
  if (!isReadableSlug(slug)) fail(notASlug(slug), 2);
  const session = requiredSession(given);
  if ('resume' in how) {
    const repo = bare ? activeRepo(context.store, slug, [session, how.from]) : { key: name.slice(at + 1) };
    return isResult(repo) ? repo : resume(context, slug, repo.key, session, how.from);
  }
  const key = name.slice(at + 1);
  const { store, paths } = context;
  const pullWithin = pull ?? ((ms: number): void => pullForSession(paths, runClock().now().getTime() + ms));
  const id = how.start;
  const deadline = runClock().now().getTime() + ARRIVAL_WAIT_MS;
  const left = (): number => deadline - runClock().now().getTime();
  let found = startOfKey(store, slug, key, id);
  while (found === undefined) {
    if (left() <= 0) return refused(`${slug}@${key} holds no start ${id}, after ${ARRIVAL_WAIT_MS / 1000} s of pulls. Start it again.`);
    pullWithin(left());
    found = startOfKey(store, slug, key, id);
    if (found === undefined && left() > 0) pause(Math.min(PULL_EVERY_MS, left()));
  }
  const { task, tasks, start } = found;
  return arriveOn(context, task, tasks, start, session).arrived;
}

/**
 * Carries the start `start` of `task` on in this session, as arriveAt does, once it is live, reserved for this machine,
 * and this session sits in this machine's checkout of the task's repo.
 */
function arriveOn(context: Context, task: Task, tasks: Task[], start: Start, session: string): Arrival {
  const { store, paths, cwd } = context;
  const { slug } = task;
  const { id } = start;
  const not = (reason: string): Arrival => ({ arrived: refused(reason) });
  if (start.state === 'arrived') return not(`The start ${id} of ${slug} has arrived already.`);
  if (!isLiveStart(start, runClock().now())) return not(`The start ${id} of ${slug} expired at ${start.expires}. Start it again.`);
  if (!isThisMachine(store, start.host)) return not(`The start ${id} of ${slug} is reserved for ${start.host}, not for this machine.`);
  const elsewhere = activeElsewhere(store, task);
  if (elsewhere !== undefined) return not(elsewhere);
  const taskKey = keyOf(task);
  const cwdMain = mainCheckout(cwd);
  const known = checkoutOf(store, tasks, taskKey, task.main);
  const reserved = known === undefined ? requestedCloneFolder(context, id, taskKey) : undefined;
  if (typeof reserved === 'object') return not(`The start ${id} of ${slug} asked this machine to clone ${taskKey} into its repos folder, and that folder cannot be read: ${reserved.problem}`);
  if (reserved !== undefined && (cwdMain === undefined || !samePath(cwdMain, reserved))) {
    return not(`This session runs in ${cwd}, outside ${reserved}, the folder the start ${id} asked this machine to clone ${taskKey} into, so it cannot carry ${slug} on.`);
  }
  // A start that knew no checkout here cloned one and opened this thread in it.
  const clone = known === undefined && isCheckoutOf(cwdMain, storedRepo(store, tasks, taskKey).keys) ? cwdMain : undefined;
  const checkout = known ?? clone;
  if (checkout === undefined) return not(`This machine has no checkout of ${taskKey}, so ${slug} cannot start here.`);
  if (cwdMain === undefined || !samePath(cwdMain, checkout)) return not(`This session runs in ${cwd}, outside ${checkout}, this machine's checkout of ${taskKey}, so it cannot carry ${slug} on.`);
  const arrival = arriveAt(context, task, tasks, checkout, start, session);
  if (clone !== undefined && arrival.arrived.status === 'arrived') addRepoToThisHost(store, paths.home, findTasks(store), [taskKey, clone]);
  return arrival;
}

/** `dropped`: the start `start` was the caller's relayed start, still reserved, which is gone now; else nothing changed. */
export type DroppedStart = Named & { start: string; dropped: boolean };

/**
 * `ledger task drop-start <slug>@<key> --start <id>`, which the T3 hook runs once its launch of a relayed start surely
 * opened no thread, as T3 was never asked to launch it, so that the next start need not wait out the reservation. The
 * caller is the T3 thread in T3, else the session. Only the T3 thread that holds the start drops it, only while this
 * machine's launch log holds its relay not dropped, and only while its block is still `reserved`, which is checked in
 * the update that drops it: a start that went on, a mailbox start, or another caller's stays.
 */
export function dropReservedStart(context: Context, name: string, id: string, { session }: { session?: string } = {}): DroppedStart {
  const at = name.indexOf('@');
  if (at <= 0 || at === name.length - 1) fail(`${name} is not <slug>@<key>: drop-start names the task by its slug and the key of its repo.`, 2);
  const slug = name.slice(0, at);
  if (!isReadableSlug(slug)) fail(notASlug(slug), 2);
  const thread = ownThread();
  if (thread === undefined && knownSession(session) === undefined) fail('No caller: run this in a T3 thread or a Claude Code session, or pass --session <id>.', 2);
  const found = startOfKey(context.store, slug, name.slice(at + 1), id);
  // Only a T3 thread gets a relay, so a session holds none to drop, whatever thread id it spells.
  const dropped = thread !== undefined && found !== undefined && t3Client.dropRelay(context.paths.home, id, () => dropReservedBlock(context, { repo: found.task.repo, slug }, { id, caller: thread }));
  return { slug, repo: found === undefined ? name.slice(at + 1) : keyOf(found.task), start: id, dropped };
}

export const droppedStartText = ({ slug, repo, start, dropped }: DroppedStart): string =>
  dropped ? `dropped  ${slug}@${repo}: start ${start}` : `kept     ${slug}@${repo}: start ${start} is no relayed start this T3 thread holds reserved`;

/**
 * The folder this machine's pickup cloned the repo `key` into for the start `id`: one its result for the id says it may
 * have launched a thread for, from a request that asks for a clone into the one folder the pickup accepts. A request
 * that names any other folder, as a forged one may, launched nothing here. Undefined for a start with no such request,
 * as `ledger go` and the MCP fallback make their clones with none. A "reposFolder" setting that is invalid gives why.
 */
function requestedCloneFolder(context: Context, id: string, key: string): string | { problem: string } | undefined {
  const { host } = context.store;
  if (host === undefined) return undefined;
  const read = resultOf(context, host, id);
  const state = read.kind === 'read' ? read.result?.state : undefined;
  if (state !== 'launching' && state !== 'launched' && state !== 'unknown') return undefined;
  const listed = requestsFor(context, host);
  const folders = listed.kind === 'read' ? listed.requests.flatMap((each) => (each.kind === 'start' && each.id === id && 'clone' in each ? [each.clone.folder] : [])) : [];
  if (folders.length === 0) return undefined;
  let folder: string | undefined;
  try {
    folder = cloneFolder(readReposFolder(context.paths.home), key);
  } catch (error) {
    if (!(error instanceof Failure)) throw error;
    return { problem: error.message };
  }
  return folder !== undefined && folders.includes(folder) ? folder : undefined;
}

/**
 * The key of the repo of the active task `slug` of this machine that a resume by a bare slug names: the only one, or
 * the only one that one of `holders` claims; a refusal for none or several.
 */
function activeRepo(store: LedgerStore, slug: string, holders: (string | undefined)[]): { key: string } | Refused {
  const active = liveOf(findTasks(store), slug, undefined).filter((task) => task.place === 'active' && !task.elsewhere);
  const keys = [...new Set(active.map(keyOf))];
  const held = [...new Set(active.filter((task) => { const holder = task.ledger.location.claim?.session; return holder !== undefined && holders.includes(holder); }).map(keyOf))];
  if (keys.length === 1 || held.length === 1) return { key: keys.length === 1 ? keys[0] : held[0] };
  return refused(keys.length === 0 ? `No active task ${slug} on this machine, so there is nothing to resume. ledger task start ${slug} starts it.` : `${slug} is an active task of ${keys.length} repos: ${repoList(keys)}. Name one as ${slug}@<repo>.`);
}

/**
 * A resume: an active task of this machine that `session` holds, live or expired, or that `from` held or nobody holds,
 * handed over at a clear point. A live claim of any other session is Held, as `ledger task claim` gives it, so that the
 * operator can take it over.
 */
function resume(context: Context, slug: string, key: string, session: string, from: string | undefined): ArriveResult {
  const { task } = taskOfKey(context.store, slug, key);
  if (task?.place !== 'active') return refused(`${slug}@${key} is no active task, so there is nothing to resume. ledger task start ${slug}@${key} starts it.`);
  if (task.elsewhere) return refused(notOnThisMachine(task));
  const { claim } = task.ledger.location;
  const holder = claim?.session;
  const handed = from !== undefined && (holder === undefined || holder === from);
  if (holder !== session && !handed) {
    const live = liveClaim(claim, claimClock(context.paths.home));
    if (live !== undefined) throw new Held(live);
    return refused(holder === undefined ? `This session does not hold ${slug}. ledger task start ${slug}@${key} starts it here.` : `${slug} is held by session ${holder}, not by this session.`);
  }
  claimLedger(context, task, session, { takeOver: false, ...(from === undefined ? {} : { from }) });
  return { status: 'arrived', slug, repo: keyOf(task), ...(task.worktree === undefined ? {} : { worktree: task.worktree }) };
}

/** `pull` pulls the store within the milliseconds it is given, before a go --from decides; tests give a fake. */
export type GoStartOptions = { session?: string; takeOver?: boolean; from?: Required<T3Thread>; pull?: (ms: number) => void };

/** What `ledger go` gives: what goTask did, in this session, or a thread that opened or is opening for the task. */
export type GoStarted = (GoResult & { status?: 'in-place'; start?: string }) | Extract<StartResult, { status: 'started' | 'starting' }>;

export const isGoResult = (result: GoStarted): result is Extract<GoStarted, GoResult> => 'ledger' in result;

/**
 * `ledger go` and `ledger task go`: the task goPick finds for `slug` in `repo`, the checkout `--repo` or `<slug>@<repo>`
 * named, as ever, so its refusals keep their exit codes. With no session and no T3 thread, the operator at a terminal
 * starts it in this process, as goTask always has. So does a resume (LLP 0004, "Where the work runs"): an active task
 * this session holds, one another session holds live, which goTask refuses as held, and `--take-over`; and so do a
 * parent go stays in, and a task moved here, until their own children of LLP 0004 land. Any other go is a start
 * through startTask of `<slug>@<key>`, a parent's first ready child included: in place it gives what goTask did, a
 * thread it gives as startTask does, a question exits 6, and a refusal exits 1 with its reason.
 */
export function goStart(context: Context, slug: string, repo: GoRepo | undefined, { session: given, takeOver = false, from, pull }: GoStartOptions = {}, t3: StartTaskT3 = t3Client): GoStarted {
  const session = knownSession(given);
  const options = { ...(session === undefined ? {} : { session }), takeOver, ...(from === undefined ? {} : { startedBy: from }) };
  if (session === undefined && ownThread() === undefined) return goTask(context, slug, repo, options);
  if (from !== undefined && ownThread() !== undefined) {
    // The parent run pushed its start before it launched this thread, maybe on another machine whose store lacks it yet;
    // a go that reserved anew would lose that start's merge and wait for it.
    const pullWithin = pull ?? ((ms: number): void => pullForSession(context.paths, runClock().now().getTime() + ms));
    pullWithin(GO_FROM_PULL_MS);
  }
  const pick = goPick(goContext(context, session), slug, repo);
  const { found, tasks, chain, target, movedFrom } = pick;
  const { claim } = found.ledger.location;
  const held = claim !== undefined && (claim.session === session || liveClaim(claim, claimClock(context.paths.home)) !== undefined);
  const resumes = found.place === 'active' && (takeOver || held);
  if (resumes || movedFrom !== undefined || namedChildren(found, tasks).length > 0) return goPicked(context, pick, options);
  // Arrives on the start of `task` that the parent run in `from` reserved for this thread, when there is one.
  const arrival = (task: Task, all: Task[]): GoStarted | undefined => {
    const launched = from === undefined ? undefined : launchedFor(context, task, from);
    if (launched === undefined || session === undefined) return undefined;
    const { arrived, gone } = arriveOn(context, task, all, launched, session);
    if (arrived.status === 'refused') return fail(arrived.reason);
    return gone === undefined ? fail(`${task.slug} arrived with no worktree.`) : { ...gone, ...(chain.length === 0 ? {} : { chain }), status: 'in-place', start: launched.id };
  };
  const arrived = arrival(found, tasks);
  if (arrived !== undefined) return arrived;
  const { result, gone } = start(context, { name: `${target.slug}@${keyOf(found)}` }, { ...(session === undefined ? {} : { session }), ...(from === undefined ? {} : { startedBy: from }) }, t3);
  switch (result.status) {
    case 'in-place':
      return gone === undefined ? fail(`${target.slug} went on in place with no worktree.`) : { ...gone, ...(chain.length === 0 ? {} : { chain }), status: 'in-place', start: result.start };
    case 'starting': {
      // A sync of another process may have brought the parent run's start after the match above: it is the start under way.
      const now = taskOfKey(context.store, found.slug, keyOf(found));
      return (now.task === undefined ? undefined : arrival(now.task, now.tasks)) ?? result;
    }
    case 'started':
      return result;
    case 'requested':
    case 'relay':
      return fail(`${target.slug} was asked of ${result.host}, though a go starts it on this machine.`);
    case 'asks':
      return needsOperator([result.question, ...result.options.map((option) => `- ${option}`)].join('\n'));
    case 'refused':
      return fail(result.reason);
  }
}

/**
 * The start of `task` that the parent run in the thread `from` reserved (`ledger task reserve`) before it launched this
 * thread, on which this go arrives, where any other start waits for it. Only a T3 thread other than the parent's own
 * arrives, on a start whose caller is that parent run and whose parent link is `from`; once the start names a thread,
 * only that thread does.
 */
function launchedFor(context: Context, task: Task, from: Required<T3Thread>): Start | undefined {
  const thread = ownThread();
  const { start } = task.ledger.location;
  if (thread === undefined || thread === from.thread || start === undefined || start.caller !== parentRunCaller(from.thread)) return undefined;
  if (start.parent?.thread !== from.thread || start.parent.environment !== from.environment) return undefined;
  if (start.thread !== undefined && start.thread !== thread) return undefined;
  return holdsTask(start, startResult(context, start), runClock().now()) ? start : undefined;
}

/**
 * `context` for a go of a caller, `session` or this T3 thread: a clone it would make for a task is refused first when
 * startTask's plan for that task is, as a start from a clone opens a thread, and `ledger task start` clones nothing for
 * a start it can tell is refused. A plan that finds another start under way clones still, as it refuses nothing.
 */
export function goContext(context: Context, given: string | undefined): Context {
  const session = knownSession(given);
  const thread = ownThread();
  const caller = thread ?? session;
  if (caller === undefined) return context;
  const beforeClone = (task: Task, tasks: Task[]): void => {
    const planned = plan(context, tasks, { slug: task.slug, key: keyOf(task), task }, { session, thread, caller, parentRun: undefined });
    if (isResult(planned) && planned.status === 'refused') fail(planned.reason);
  };
  return { ...context, beforeClone };
}

export function startResultText(result: StartResult): string {
  const status = statusText(result);
  return result.noted === undefined ? status : `${status}\nnoted    ${result.noted}`;
}

function statusText(result: StartResult): string {
  switch (result.status) {
    case 'started':
      return [
        `started  ${result.slug}@${result.repo} on ${result.host}`,
        `thread   ${result.thread}`,
        `project  ${result.project}`,
        ...(result.account === undefined ? [] : [`account  ${accountText(result.account)}`]),
      ].join('\n');
    case 'in-place':
      return [`in place ${result.slug}@${result.repo}`, placeLine(result), ...warningLine(result)].join('\n');
    case 'starting':
      return `starting ${result.slug}@${result.repo}: another start of it is under way on ${result.host}`;
    case 'requested':
      return [
        `requested ${result.slug}@${result.repo} on ${result.host}: the start ${result.start} waits for the ledger serve there to open its thread`,
        ...(result.note === undefined ? [] : [`note     ${result.note}`]),
      ].join('\n');
    case 'relay':
      return [
        `relay    ${result.slug}@${result.repo} on ${result.host}: a T3 thread launches its start line there`,
        `line     ${result.line}`,
        'root' in result ? `root     ${result.root}` : `clone    ${result.clone.url} into ${result.clone.folder}`,
      ].join('\n');
    case 'asks':
      return [result.question, ...result.options.map((option) => `- ${option}`)].join('\n');
    case 'refused':
      return `refused  ${result.reason}`;
  }
}

export const arriveResultText = (result: ArriveResult): string =>
  result.status === 'refused' ? `refused  ${result.reason}` : [`arrived  ${result.slug}@${result.repo}`, placeLine(result), ...warningLine(result)].join('\n');

const placeLine = ({ worktree }: { worktree?: string }): string => (worktree === undefined ? 'parent   this thread is its thread now' : `worktree ${worktree}`);

const warningLine = ({ warning }: { warning?: string }): string[] => (warning === undefined ? [] : [`warning  ${warning}`]);

