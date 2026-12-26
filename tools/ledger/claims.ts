// @ref LLP 0001#54-claims — D5, D17: a session claims the active task it works on; a claim with no activity expires.
import path from 'node:path';
import { t3Home } from '../t3-home.js';
import { setLocationBullet, withClaim, withoutClaim, withoutQuestion } from './edit.js';
import { fail, Failure } from './failure.js';
import { exists, readText } from './files.js';
import { claimText, parseLedger, type Claim } from './format.js';
import { checkoutRoot, mainCheckout } from './git.js';
import type { EnvironmentMissing } from './hosts.js';
import { tasksNaming } from './live-named.js';
import { repoKey } from './repo-key.js';
import { runClock, runEnv } from './run-io.js';
import { readClaimExpiryMinutes } from './settings.js';
import type { LedgerStore } from './store.js';
import { pullAfterMiss } from './sync.js';
import { activeTasks, activeTask as worktreeTask, findNamed, findNamedOfOneRepo, findTasks, notOnThisMachine, taskRefByKey, theTask, type Task } from './tasks.js';
import { updateActive, type Context } from './write.js';

/** How old the activity of a claim must be before touch writes it again, so a hook that touches at every turn rarely writes. */
const TOUCH_MINUTES = 15;

const stamp = (time: Date): string => time.toISOString().replace(/\.\d{3}Z$/, 'Z');
const minutesSince = (time: string, at: Date): number => (at.getTime() - Date.parse(time)) / 60_000;

/** What tells a live claim from an expired one. */
export type ClaimClock = { now: Date; expiryMinutes: number };

export const claimClock = (home: string): ClaimClock => ({ now: runClock().now(), expiryMinutes: readClaimExpiryMinutes(home) });

export const liveClaim = (claim: Claim | undefined, { now: at, expiryMinutes }: ClaimClock): Claim | undefined =>
  claim !== undefined && minutesSince(claim.active, at) < expiryMinutes ? claim : undefined;

/**
 * The sessions that hold a live claim on an active task of any repo, read from the store alone; undefined when an active
 * record, or the folder of them, cannot be read, as a claim it holds is then not known.
 */
export function liveClaimSessions(store: LedgerStore, clock: ClaimClock): Set<string> | undefined {
  const repos = store.active.repos();
  try {
    store.active.checkRepos?.();
    if (repos.some((repo) => store.active.unreadable(repo).length > 0)) return undefined;
  } catch {
    return undefined;
  }
  const records = repos.flatMap((repo) => store.active.list(repo));
  return new Set(records.flatMap(({ text }) => liveClaim(parseLedger(text).location.claim, clock)?.session ?? []));
}

/**
 * The live claims on the active tasks in the store, counted by the host each record names: the load of a machine that
 * takes mailbox requests (LLP 0004 "Machine"). The `claims` of a host record only follow, at its next write.
 */
export function liveClaimsByHost(store: LedgerStore, clock: ClaimClock): Map<string, number> {
  const counts = new Map<string, number>();
  for (const repo of store.active.repos()) {
    for (const { text } of store.active.list(repo)) {
      const { host, claim } = parseLedger(text).location;
      if (host !== undefined && liveClaim(claim, clock) !== undefined) counts.set(host, (counts.get(host) ?? 0) + 1);
    }
  }
  return counts;
}

/** The live claim of a session other than `session`; with no session known, any live claim. */
export function otherClaim(claim: Claim | undefined, session: string | undefined, clock: ClaimClock): Claim | undefined {
  const live = liveClaim(claim, clock);
  return live?.session === session ? undefined : live;
}

/** The refusal while another session holds a live claim. */
export class Held extends Failure {
  constructor(readonly held: Claim) {
    super(`held: ${claimText(held)}`, 3);
  }
}

/** The session a command acts for: `option`, else CLAUDE_CODE_SESSION_ID. */
export const knownSession = (option: string | undefined): string | undefined => option ?? (runEnv().CLAUDE_CODE_SESSION_ID || undefined);

export function requiredSession(option: string | undefined): string {
  const session = knownSession(option) ?? fail('No session id: pass --session <id>, or run this in a Claude Code session, which sets CLAUDE_CODE_SESSION_ID.', 2);
  return /^\S+$/.test(session) ? session : fail(`"${session}" is no session id: a session id is one word, with no spaces.`, 2);
}

function ownTask({ store, cwd }: Context): Task | undefined {
  const root = checkoutRoot(cwd);
  return root === undefined ? undefined : worktreeTask(store, root);
}

/** The task `name` names, or that of the worktree the command runs in; only an active task whose worktree is on this machine. */
function activeTask(context: Context, name: string | undefined): Task {
  const task = name === undefined ? (ownTask(context) ?? fail(`No task ledger in or above ${context.cwd}. Give the slug of an active task.`)) : namedTask(context, name);
  if (task.elsewhere) fail(notOnThisMachine(task));
  return task;
}

function namedTask(context: Context, name: string): Task {
  const ref = taskRefByKey(context, name);
  let tasks = tasksNaming(context.store, ref);
  if (findNamed(tasks, ref).length === 0) {
    pullAfterMiss(context.paths);
    tasks = findTasks(context.store);
  }
  const task = findNamedOfOneRepo(tasks, ref).find(({ place }) => place === 'active') ?? theTask(tasks, ref);
  if (task.place === 'active') return task;
  return fail(`${task.slug} is not active: ${task.place === 'backlog' ? `it is in the backlog. ledger go ${task.slug} starts it.` : 'it is retired.'}`, 2);
}

/** What a claim reads and writes of a task: its active record, and its slug and ledger for the result. */
type ClaimedLedger = Pick<Task, 'slug' | 'file' | 'repo' | 'name'>;

type ClaimState = { task: ClaimedLedger; text: string; stored?: Claim; live?: Claim; now: Date };

/** What a claim change returns, and the ledger text to write; none leaves the ledger as it is. */
type ClaimChange<T> = { result: T; text?: string };

/** Runs `work` on the ledger of `task` and its live claim, read and written as one change of its record. */
function lockedClaim<T>(context: Context, task: ClaimedLedger, clock: ClaimClock, work: (state: ClaimState) => ClaimChange<T>): T {
  let done: ClaimChange<T> | undefined;
  updateActive(context, task, (text) => {
    const stored = parseLedger(text).location.claim;
    const live = liveClaim(stored, clock);
    done = work({ task, text, now: clock.now, ...(stored === undefined ? {} : { stored }), ...(live === undefined ? {} : { live }) });
    return done.text;
  });
  return done === undefined ? fail(`The ledger ${task.file} is gone.`) : done.result;
}

function underLock<T>(context: Context, name: string | undefined, work: (state: ClaimState) => ClaimChange<T>): T {
  return lockedClaim(context, activeTask(context, name), claimClock(context.paths.home), work);
}

/** What a `--all` touch or release did: the slugs whose claim it changed, and a line for each task it could not do. */
export type AllResult = { changed: string[]; failures: string[] };

/**
 * Runs `work` on each active task of the repo the command runs in whose worktree is on this machine, one record change
 * each. A task that fails does not stop the others, so one broken ledger leaves no other claim behind.
 */
function changedInRepo(context: Context, verb: string, work: (state: ClaimState) => ClaimChange<boolean>): AllResult {
  const main = mainCheckout(context.cwd) ?? fail(`${context.cwd} is not inside a git repository.`);
  const clock = claimClock(context.paths.home);
  const result: AllResult = { changed: [], failures: [] };
  for (const task of activeTasks(context.store, repoKey(main)).filter(({ elsewhere }) => !elsewhere)) {
    try {
      if (lockedClaim(context, task, clock, work)) result.changed.push(task.slug);
    } catch (error) {
      result.failures.push(`Could not ${verb} the claim on ${task.slug}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return result;
}

const claimed = (task: ClaimedLedger, text: string, claim: Claim): string => withClaim(text, claim) ?? fail(`${task.file} has no ## Location section to hold the claim.`);

/** The id T3 Code keeps in `userdata/environment-id` of its home, which a link to one of its threads names, or why there is none. */
export function readT3Environment(): { environment: string } | { environmentMissing: EnvironmentMissing } {
  const file = path.join(t3Home(runEnv()), 'userdata/environment-id');
  if (!exists(file)) return { environmentMissing: 'no-t3' };
  try {
    const id = readText(file).trim();
    return /^\S+$/.test(id) ? { environment: id } : { environmentMissing: 'unreadable' };
  } catch {
    return { environmentMissing: 'unreadable' };
  }
}

export function t3Environment(): string | undefined {
  const found = readT3Environment();
  return 'environment' in found ? found.environment : undefined;
}

/**
 * `text` with the T3 Code thread this command runs in as its `- thread:` bullet, for a retire to settle, and the T3
 * environment as its `- environment:` bullet, which a link to the thread needs; outside T3, as it is.
 */
export function inThread(text: string): string {
  const thread = runEnv().T3CODE_THREAD_ID;
  if (thread === undefined || !/^\S+$/.test(thread)) return text;
  const withThread = setLocationBullet(text, 'thread', thread) ?? text;
  // An environment that cannot be read drops the old one, so a link never pairs this thread with another machine.
  return setLocationBullet(withThread, 'environment', t3Environment()) ?? withThread;
}

export type ClaimResult = { slug: string; ledger: string; claim: Claim; tookOverFrom?: Claim };

/** `from` names the session this one continues, such as the one before a /clear: its claim passes over with no take-over. */
export type ClaimOptions = { takeOver: boolean; from?: string };

/**
 * Claims `task` for `session`; refuses with Held while a session other than `session` or `from` holds it live, unless
 * `takeOver`. `change`, of the record's text, goes in the same write as the claim, so neither is written without the other.
 */
export function claimLedger(context: Context, task: ClaimedLedger, session: string, { takeOver, from }: ClaimOptions, change = (text: string): string => text): ClaimResult {
  return lockedClaim(context, task, claimClock(context.paths.home), ({ text, stored, live, now: at }) => {
    const other = live === undefined || live.session === session || live.session === from ? undefined : live;
    if (other !== undefined && !takeOver) throw new Held(other);
    const time = stamp(at);
    const claim = { session, since: live?.session === session ? live.since : time, active: time };
    const own = stored?.session === session ? text : withoutQuestion(text);
    return { result: { slug: task.slug, ledger: task.file, claim, ...(other === undefined ? {} : { tookOverFrom: other }) }, text: inThread(claimed(task, change(own), claim)) };
  });
}

/** Claims the active task `name`, or that of the worktree the command runs in, as claimLedger does. */
export const claimTask = (context: Context, name: string | undefined, session: string, options: ClaimOptions): ClaimResult =>
  claimLedger(context, activeTask(context, name), session, options);

export const claimResultText = ({ slug, tookOverFrom }: ClaimResult): string => (tookOverFrom === undefined ? `claimed ${slug}` : `took over ${slug} from session ${tookOverFrom.session}`);

/** Marks the live claim of `session` active now, once its activity is TOUCH_MINUTES old; any other claim, or none, stays. */
function touchClaim(session: string): (state: ClaimState) => ClaimChange<boolean> {
  return ({ task, text, live, now: at }) => {
    if (live?.session !== session || minutesSince(live.active, at) < TOUCH_MINUTES) return { result: false };
    return { result: true, text: claimed(task, text, { ...live, active: stamp(at) }) };
  };
}

/** Removes the claim of `session`, live or expired, and its open question; any other claim, or none, stays. */
function releaseClaim(session: string): (state: ClaimState) => ClaimChange<boolean> {
  return ({ text, stored }) => (stored?.session === session ? { result: true, text: withoutQuestion(withoutClaim(text)) } : { result: false });
}

export function touchTask(context: Context, name: string | undefined, session: string): { slug: string; touched: boolean } {
  return underLock(context, name, (state) => {
    const { result: touched, text } = touchClaim(session)(state);
    return { result: { slug: state.task.slug, touched }, text };
  });
}

export const touchAll = (context: Context, session: string): AllResult => changedInRepo(context, 'touch', touchClaim(session));

export function releaseTask(context: Context, name: string | undefined, session: string): { slug: string; released: boolean } {
  return underLock(context, name, (state) => {
    const { result: released, text } = releaseClaim(session)(state);
    return { result: { slug: state.task.slug, released }, text };
  });
}

export const releaseAll = (context: Context, session: string): AllResult => changedInRepo(context, 'release', releaseClaim(session));

/**
 * For a start with no session known, which claims nothing: refuses with Held to go to `task` while any session holds it
 * live. With `takeOver`, it removes that claim instead.
 */
export function refuseIfHeld(context: Context, task: Task, takeOver: boolean): void {
  const { claim } = task.ledger.location;
  const other = claim === undefined ? undefined : otherClaim(claim, undefined, claimClock(context.paths.home));
  if (other === undefined) return;
  if (!takeOver) throw new Held(other);
  updateActive(context, task, withoutClaim);
}
