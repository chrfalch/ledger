// @ref LLP 0004#reservation-and-store-sync — every start reserves its task before it opens a T3 thread.
import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { setLocationBullet } from './edit.js';
import { fail, Failure } from './failure.js';
import { isLiveStart, mayHaveThread, parseLedger, parseStart, startBlock, startText, takenOver, type Start, type StartParent } from './format.js';
import { isMailboxId, type MailboxResult } from './mailbox.js';
import { messageSha256, withLaunchLog, type LaunchLog, type LaunchTarget } from './mailbox-local.js';
import { resultOf } from './mailbox-store.js';
import { readRecordJson } from './record.js';
import { runClock } from './run-io.js';
import { isHostLabel, readStorage } from './settings.js';
import { readable, type LedgerStore } from './store.js';
import { fetchedText, syncLedgers } from './sync.js';
import * as t3Client from './t3-client.js';
import { startMarker, type T3Failure, type ThreadModel } from './t3-client.js';
import { otherMachineRecord, updateActive, type Context } from './write.js';

/** The task a start reserves, in the backlog or active: a slug names one task in its repo. */
export type StartTask = { repo: string; slug: string };

/**
 * `host` is the machine the start opens its thread on, `caller` the session or thread that starts it, and `parent` the
 * parent run that starts it, if one does. `inPlace` is a start that goes on in the calling session, on this machine.
 * `launchOnce` reserves for a launch its caller makes itself, as a parent run's hook launches a child, which opens one
 * thread and finds none by the start's id: it reserves the task only while it is in the backlog, as one a go made
 * active since its caller read it is that go's, and never resumes a start its caller holds already.
 */
export type ReserveOptions = { host: string; caller: string; parent?: StartParent; inPlace: boolean; launchOnce?: true };

/**
 * `start` is the block that holds the task. A resume, or a takeover of a start that may have opened a thread, keeps the
 * host that start was reserved for, which may differ from the one asked for. `pushed` is false only for git storage
 * that could not push and keeps the block here, for an in-place start for which both the host asked for and the block's
 * host are this machine; every other store is shared as it is written, so it counts as pushed. `starting` gives the
 * other caller's live start, or, with `launchOnce`, the start of the go that made the task active, or the caller's own
 * live start, `own`.
 */
export type Reservation = { kind: 'reserved'; start: Start; pushed: boolean } | { kind: 'starting'; start: Start; own?: true } | { kind: 'refused'; reason: string };

/**
 * What a reservation did to the task's start block, so that a start refused before anything of it went out undoes just
 * that (undoReservation): `fresh` wrote `written` where no block held the task, over `replaced`, a block that no longer
 * did, if there was one; `tookOver` wrote `written` over `replaced`, a start that may have opened a thread; `resumed`
 * found the caller's own block holding the task and left it as it was.
 */
export type ReservationChange = { kind: 'fresh'; written: Start; replaced?: Start } | { kind: 'tookOver'; written: Start; replaced: Start } | { kind: 'resumed' };

/** A Reservation, with what it did to the block when it reserved. */
export type ChangedReservation = Exclude<Reservation, { kind: 'reserved' }> | (Extract<Reservation, { kind: 'reserved' }> & { change: ReservationChange });

/**
 * `pending`: nothing is launched, because a launch of this start began less than 2 minutes ago and its thread is not
 * found yet, because another process on this machine is launching it, or because other writers moved the block on 3
 * times during this launch; `refused`: the launching state could not be pushed, so nothing is launched; `notAdded`: T3
 * could not give the root a project, so nothing is launched, and the reservation is dropped.
 */
export type Launch =
  | { kind: 'launched'; threadId: string; existing: boolean }
  | { kind: 'lost' }
  | { kind: 'expired' }
  | { kind: 'pending' }
  | { kind: 'refused'; reason: string }
  | { kind: 'notAdded'; failure: T3Failure }
  | T3Failure;

/** `model`: the provider and model the new thread runs with; T3's defaults without it. */
export type LaunchOptions = { project: string; message: string; inPlace: boolean; model?: ThreadModel };

export type Arrival = { kind: 'arrived'; start: Start } | { kind: 'mismatch'; start?: Start };

/** The t3 calls a launch makes; tests give fakes. */
export type StartT3 = Pick<typeof t3Client, 'startThread' | 'findStartThread' | 'addProject'>;

/** A start as its caller holds it: two takeovers share an id, so the caller tells them apart. */
type Owner = Pick<Start, 'id' | 'caller'>;

const START_MS = 10 * 60_000;
/** Longer than t3's 60 s start timeout, so a launch still under way is never repeated. */
export const RELAUNCH_MS = 2 * 60_000;

let syncMs = 15_000;

/** For tests only: the time the push of a start has, in place of 15 s; gives the time it replaces. */
export function limitStartSyncForTests(ms: number): number {
  const replaced = syncMs;
  syncMs = ms;
  return replaced;
}

/** What a change of the start block gives back, and the block to write: absent leaves it as it is, null drops it. */
type StartChange<T> = { result: T; start?: Start | null };

/**
 * Runs `change` on the task's start block as one update of its record, under the store's own lock; `active` when that
 * record is the active one.
 */
function changeStart<T>(context: Context, { repo, slug }: StartTask, change: (start: Start | undefined, now: Date, active: boolean) => StartChange<T>): T {
  let result: { value: T } | undefined;
  const write = (active: boolean) => (text: string): string | undefined => {
    const { result: value, start } = change(parseLedger(text).location.start, runClock().now(), active);
    result = { value };
    if (start === undefined) return undefined;
    return setLocationBullet(text, 'start', start === null ? undefined : startText(start)) ?? fail(`The ledger of ${slug} has no ## Location, so it holds no start.`);
  };
  if (context.store.active.has(repo, slug)) updateActive(context, { repo, name: slug }, write(true));
  else context.store.backlog.update(repo, slug, write(false));
  return result === undefined ? fail(`The ledger of ${slug} is gone.`) : result.value;
}

function storedStart(store: LedgerStore, { repo, slug }: StartTask): Start | undefined {
  const stored = store.active.read(repo, slug) ?? store.backlog.read(repo, slug);
  return stored === undefined ? undefined : parseLedger(stored.text).location.start;
}

const isOwnedBy = (start: Start, { id, caller }: Owner): boolean => start.id === id && start.caller === caller;

/** Whether `start` is still `seen`, the block a launch found: held by `owner`, in the same state and attempt, with no thread. */
const isSeen = (start: Start | undefined, owner: Owner, seen: Start): start is Start =>
  start !== undefined && isOwnedBy(start, owner) && start.state === seen.state && start.attempt === seen.attempt && start.thread === undefined;

/** `start` is `mine` still, or the takeover a merge made of it (record-merge.ts), which keeps another id. */
const isStillMine = (start: Start, mine: Start): boolean => start.caller === mine.caller && (start.id === mine.id || start.expires === mine.expires);

/** A start id is also the id of its lock, its launch log and its mailbox request. */
function newId(): string {
  const id = randomBytes(9).toString('base64url');
  return isMailboxId(id) ? id : newId();
}

export const isThisMachine = ({ host, ownHosts }: LedgerStore, target: string): boolean => host === target || (ownHosts?.has(target) ?? false);

/**
 * LLP 0004 "Reservation and store sync": a reserved block counts as absent once it expired, or the target's `expired`
 * result for its id released it early, and the store holds no other result for its id. `result` is the target's result
 * for the block's id, if any.
 */
export const isAbsentStart = (start: Start, result: MailboxResult | undefined, now: Date): boolean =>
  start.state === 'reserved' && (result === undefined ? !isLiveStart(start, now) : result.state === 'expired');

/**
 * Whether `start` holds its task, with `result` as in isAbsentStart. A reserved block whose target may have opened a
 * thread for it, by a claim, a launched result or an unknown one, holds the task past its expiry, so no other start
 * opens a second thread; after `denied`, `missing-project` or `failed` it may start again once it expires.
 */
export function holdsTask(start: Start, result: MailboxResult | undefined, now: Date): boolean {
  if (start.state === 'arrived' || isAbsentStart(start, result, now)) return false;
  const mayHaveOpened = result?.state === 'launching' || result?.state === 'launched' || result?.state === 'unknown';
  return (start.state === 'reserved' && mayHaveOpened) || isLiveStart(start, now);
}

/** The result the target of `start` wrote for its id, in the store as last pulled; none for a store with no mailbox. */
export function startResult(context: Context, start: Start): MailboxResult | undefined {
  if (!isMailboxId(start.id) || !isHostLabel(start.host)) return undefined;
  const read = resultOf(context, start.host, start.id);
  return read.kind === 'read' ? read.result : undefined;
}

/**
 * Whether `start` ran out without its start arriving, as `ledger list` shows it: a block that no longer holds its task
 * (holdsTask), with its target's result in the store as last pulled.
 */
export const isReleasedStart = (context: Context, start: Start | undefined, now: Date): boolean =>
  start !== undefined && start.state !== 'arrived' && !holdsTask(start, startResult(context, start), now);

const isGitStorage = ({ paths }: Context): boolean => readStorage(paths.home) === 'git';

/**
 * Commits and pushes the store by the deadline; the first line of why it could not, else undefined. The sync commits
 * the start itself, by the deadline, as store.commit would wait for the clone lock without one.
 */
function pushStart({ paths }: Context): string | undefined {
  try {
    syncLedgers(paths, () => {}, { daily: true, quiet: true, deadline: Date.now() + syncMs });
    return undefined;
  } catch (error) {
    if (!(error instanceof Failure)) throw error;
    return `the start could not be pushed, so other machines cannot see it: ${error.message.split('\n')[0]}`;
  }
}

/**
 * Reserves `task` for a start, before any thread opens. The check and the write are one store update, so of two callers
 * on one store only one reserves. Git storage then pushes it within 15 s; the rebase of a rejected push merges the start
 * blocks (record-merge.ts), so a caller whose block lost to one pushed first is told that start is on. With
 * `launchOnce`, a task that is active by that update gets no block: the go that made it active is `starting` with its
 * start, and one that left none is refused. A live start the caller holds is resumed, and pushed as any block is; with
 * `launchOnce` it is `starting`, `own`, as that update found it the caller's, whatever the caller read before.
 */
export function reserveStart(context: Context, task: StartTask, options: ReserveOptions): Reservation {
  const reservation = reserveStartWithChange(context, task, options);
  if (reservation.kind !== 'reserved') return reservation;
  const { change: _change, ...reserved } = reservation;
  return reserved;
}

/** reserveStart, which also gives what it did to the block, for a caller that may have to undo it (undoReservation). */
export function reserveStartWithChange(context: Context, task: StartTask, { host, caller, parent, inPlace, launchOnce }: ReserveOptions): ChangedReservation {
  const active = context.store.active.read(task.repo, task.slug);
  const elsewhere = active === undefined ? undefined : otherMachineRecord(context.store, task.slug, active.text);
  if (elsewhere !== undefined) return { kind: 'refused', reason: elsewhere };
  const claimed = changeStart(context, task, (stored, now, isActive): StartChange<ChangedReservation> => {
    if (launchOnce && isActive) return { result: stored === undefined ? { kind: 'refused', reason: `${task.slug} is active, not in the backlog` } : { kind: 'starting', start: stored } };
    if (stored !== undefined && holdsTask(stored, startResult(context, stored), now)) return { result: stored.caller === caller ? { kind: 'reserved', start: stored, pushed: true, change: { kind: 'resumed' } } : { kind: 'starting', start: stored } };
    const expires = new Date(now.getTime() + START_MS).toISOString();
    const start = mayHaveThread(stored) ? takenOver(stored, { caller, parent, expires }) : startBlock({ id: newId(), state: 'reserved', host, caller, since: now.toISOString(), expires, parent });
    if (!isDeepStrictEqual(parseStart(startText(start)), start)) fail(`No start was reserved for ${task.slug}: its host, caller and parent thread and environment must each be one word without commas, and its parent a repo key and slug.`, 2);
    const change: ReservationChange = mayHaveThread(stored) ? { kind: 'tookOver', written: start, replaced: stored } : { kind: 'fresh', written: start, ...(stored === undefined ? {} : { replaced: stored }) };
    return { result: { kind: 'reserved', start, pushed: true, change }, start };
  });
  if (claimed.kind !== 'reserved') return claimed;
  const { start: mine, change } = claimed;
  // The caller launched the start it holds already, and a launch of its own opens one thread, so that start is under way.
  const reserved = (start: Start, pushed: boolean): ChangedReservation => (launchOnce && change.kind === 'resumed' ? { kind: 'starting', start, own: true } : { kind: 'reserved', start, pushed, change });
  if (!isGitStorage(context)) return reserved(mine, true);
  const problem = pushStart(context);
  const now = storedStart(context.store, task);
  if (now === undefined) return { kind: 'refused', reason: `the start of ${task.slug} was removed while it was pushed` };
  if (!isStillMine(now, mine)) return { kind: 'starting', start: now };
  if (problem === undefined) return reserved(now, true);
  if (inPlace && isThisMachine(context.store, host) && isThisMachine(context.store, now.host)) return reserved(now, false);
  undoReservation(context, task, change);
  return { kind: 'refused', reason: problem };
}

/** Undoes what a reservation wrote (putBack), for a start refused before anything of it went out; a resumed block was not its to change. */
export function undoReservation(context: Context, task: StartTask, change: ReservationChange): void {
  if (change.kind !== 'resumed') putBack(context, task, change.written, change.replaced);
}

/** The task's start block as the remote held it at the last fetch, for git storage; undefined where it held none. */
function fetchedStart({ store, paths }: Context, { repo, slug }: StartTask): Start | undefined {
  const stored = store.active.read(repo, slug) ?? store.backlog.read(repo, slug);
  const text = stored === undefined ? undefined : fetchedText(paths, stored.location);
  return text === undefined ? undefined : readable(() => readRecordJson(text, stored?.location ?? slug))?.start;
}

/**
 * Undoes `written`, the block a refused start wrote, once a sync left it: back to `before` while the block is still
 * exactly `written`. A takeover a merge made of an earlier start goes back to that start as the remote holds it, so its
 * caller, parent link and expiry are its own again. A block someone else changed since is left as it is.
 */
export function putBack(context: Context, task: StartTask, written: Start, before: Start | undefined): void {
  const upstream = fetchedStart(context, task);
  changeStart(context, task, (start, now) => {
    if (start === undefined) return { result: undefined };
    if (start.id === written.id) return { result: undefined, ...(isDeepStrictEqual(start, written) && !isDeepStrictEqual(before, written) ? { start: before ?? null } : {}) };
    if (!isStillMine(start, written)) return { result: undefined };
    return { result: undefined, start: upstream?.id === start.id ? upstream : { ...start, expires: now.toISOString() } };
  });
}

/** Drops the start block `owner` holds, as only the caller it names may; any other block, or none, stays. */
export function dropStart(context: Context, task: StartTask, owner: Owner): void {
  changeStart(context, task, (start) => ({ result: undefined, ...(start !== undefined && isOwnedBy(start, owner) ? { start: null } : {}) }));
}

/** Drops the start block `owner` holds while it is still `reserved`, so that a start that went on since stays; whether it did. */
export function dropReservedBlock(context: Context, task: StartTask, owner: Owner): boolean {
  return changeStart(context, task, (start): StartChange<boolean> => (start !== undefined && isOwnedBy(start, owner) && start.state === 'reserved' ? { result: true, start: null } : { result: false }));
}

/** Ends the start block `owner` holds now, keeping its id and thread, so that a later start takes it over and finds that thread. */
export function expireStart(context: Context, task: StartTask, owner: Owner): void {
  changeStart(context, task, (start, now) => ({ result: undefined, ...(start !== undefined && isOwnedBy(start, owner) ? { start: { ...start, expires: now.toISOString() } } : {}) }));
}

/**
 * The caller a parent run in the T3 thread `thread` reserves its children by: no session or thread is named so, so every
 * start but the child thread's own `ledger go --from` (start-task.ts, launchedFor) finds the reservation another caller's.
 */
export const parentRunCaller = (thread: string): string => `parent-run:${thread}`;

/** `refused`: the launching state could not be pushed, so the start was dropped and nothing may launch. */
export type Launching = { kind: 'launching' } | { kind: 'lost' } | { kind: 'refused'; reason: string };

/**
 * Sets the reserved start `owner` holds launching, for a launch its caller makes itself, as a parent run's hook does, and
 * with git storage pushes that before the launch, as enterLaunching does: a crash after the launch then leaves a start
 * that may have opened a thread, which a takeover keeps with its id and host, and which `ledger task start` takes over on
 * that host only. Its thread's first message names no start id, so no lookup by id finds that thread. A start that is no
 * longer the reserved one `owner` holds is `lost`.
 */
export function markLaunching(context: Context, task: StartTask, owner: Owner): Launching {
  const marked = changeStart(context, task, (start, now): StartChange<boolean> => {
    if (start === undefined || !isOwnedBy(start, owner) || start.state !== 'reserved') return { result: false };
    return { result: true, start: startBlock({ ...start, state: 'launching', attempt: now.toISOString() }) };
  });
  if (!marked) return { kind: 'lost' };
  if (!isGitStorage(context)) return { kind: 'launching' };
  const problem = pushStart(context);
  const now = storedStart(context.store, task);
  if (now === undefined || !isOwnedBy(now, owner)) return { kind: 'lost' };
  if (problem === undefined) return { kind: 'launching' };
  dropStart(context, task, owner);
  return { kind: 'refused', reason: problem };
}

/**
 * Undoes what the reservation `change` wrote, as undoReservation does, for a launch of its caller's own that must not go
 * on though its block, `start` as the reservation gave it, went out. A takeover that a merge made, of a start this store
 * had not pulled, has that start's id, and the remote holds it as this caller's since the push, so putBack would keep
 * it: it ends now instead, with its id and thread kept. With git storage the undo is pushed at once, so other machines
 * do not see the block hold the task for its 10 minutes; a push that fails leaves it to the next sync.
 */
export function withdrawReservation(context: Context, task: StartTask, start: Start, change: ReservationChange): void {
  if (change.kind !== 'resumed' && start.id !== change.written.id) expireStart(context, task, start);
  else undoReservation(context, task, change);
  if (isGitStorage(context)) pushStart(context);
}

/** Records the thread of the start `id`, which exists whatever caller holds the start now; an arrived start stays arrived. */
export function recordThread(context: Context, task: StartTask, id: string, threadId: string, existing: boolean): Launch {
  recordStartThread(context, task, id, threadId);
  return { kind: 'launched', threadId, existing };
}

/** `none`: the task holds no start of the caller to record a thread on. `refused` says why its start took no thread. */
export type OwnThread = { kind: 'recorded' } | { kind: 'none' } | { kind: 'refused'; reason: string };

/**
 * Records `threadId`, the thread a launch of `caller` opened, on the start `caller` holds, as state `launched`. Its checks
 * run in the same update as its write, so a thread another process recorded meanwhile is never written over: a start
 * that names another thread, or arrived in a session with none, is refused.
 */
export function recordOwnThread(context: Context, task: StartTask, caller: string, threadId: string): OwnThread {
  return changeStart(context, task, (start): StartChange<OwnThread> => {
    if (start === undefined || start.caller !== caller) return { result: { kind: 'none' } };
    if (start.thread === threadId) return { result: { kind: 'recorded' } };
    if (start.thread !== undefined) return { result: { kind: 'refused', reason: `The start ${start.id} of ${task.slug} names another thread, ${start.thread}.` } };
    if (start.state === 'arrived') return { result: { kind: 'refused', reason: `The start ${start.id} of ${task.slug} arrived in a session with no T3 thread.` } };
    return { result: { kind: 'recorded' }, start: { ...start, state: 'launched', thread: threadId } };
  });
}

/**
 * Records the thread as recordThread does, and gives whether the start block holds the start `id` with that thread now.
 */
export function recordStartThread(context: Context, task: StartTask, id: string, threadId: string): boolean {
  return changeStart(context, task, (start) => {
    if (start?.id !== id) return { result: false };
    const recorded: Start = start.state === 'arrived' ? { ...start, thread: start.thread ?? threadId } : { ...start, state: 'launched', thread: threadId };
    return { result: recorded.thread === threadId, start: recorded };
  });
}

/** Launch with `owner` again from the start: another launch of the caller moved it on, or a merge gave it another id. */
type Again = { kind: 'again'; owner: Owner };

/**
 * Sets the start launching, with `attempt`, the time this attempt began, then logs the attempt with `target`, what it
 * launches, then pushes the block before any thread opens, so a start that takes a crashed launch over looks for its
 * thread. Only one launch moves it from `seen`, the block as the launch found it, so of two launches of one caller only
 * one opens a thread. Undefined when the launch may go on: pushed, or not pushed but in place on this machine. A refused
 * launch puts the block back as it was. An attempt stopped once logged is logged as dropped, as t3 never ran for it, so it holds no launch back.
 */
function enterLaunching(context: Context, task: StartTask, owner: Owner, seen: Start, inPlace: boolean, { attempt, target }: { attempt: string; target: LaunchTarget }, log?: LaunchLog): Launch | Again | undefined {
  type Written = { kind: 'lost' } | { kind: 'expired' } | Again | { kind: 'entered'; start: Start; before: Start };
  const entered = changeStart(context, task, (start, now): StartChange<Written> => {
    if (start === undefined || !isOwnedBy(start, owner)) return { result: { kind: 'lost' } };
    if (!isLiveStart(start, now)) return { result: { kind: 'expired' } };
    if (start.state !== seen.state || start.attempt !== seen.attempt) return { result: { kind: 'again', owner } };
    const launching = startBlock({ ...start, state: 'launching', attempt });
    return { result: { kind: 'entered', start: launching, before: start }, start: launching };
  });
  if (entered.kind !== 'entered') return entered;
  log?.recordAttempt(attempt, target);
  if (!isGitStorage(context)) return undefined;
  const stopped = pushLaunching(context, task, owner, entered.start, entered.before, inPlace);
  if (stopped !== undefined) log?.recordDropped(attempt);
  return stopped;
}

/** Pushes `written`, the launching block, and reads what the store holds then; undefined when the launch may go on. */
function pushLaunching(context: Context, task: StartTask, owner: Owner, written: Start, before: Start, inPlace: boolean): Launch | Again | undefined {
  const problem = pushStart(context);
  const now = storedStart(context.store, task);
  const goesOn = problem === undefined || (inPlace && isThisMachine(context.store, written.host));
  if (now === undefined) return { kind: 'lost' };
  if (isOwnedBy(now, owner) && now.attempt === written.attempt) {
    if (now.thread !== undefined) return { kind: 'launched', threadId: now.thread, existing: true };
    if (goesOn) return undefined;
  } else if (isOwnedBy(now, owner)) return { kind: 'again', owner };
  else if (!isStillMine(now, written)) return { kind: 'lost' };
  else if (goesOn) return { kind: 'again', owner: { id: now.id, caller: owner.caller } };
  putBack(context, task, written, before);
  return { kind: 'refused', reason: problem ?? 'the start could not be pushed' };
}

/** The first message, which names the start id as a token of its own, as the thread lookup and the arrival find it. */
const withStartId = (message: string, id: string): string => (startMarker(id).test(message) ? message : `${message} #start:${id}`);

/**
 * Opens the thread of the reserved start `owner` in `project`, once. A start that launched already gives its thread.
 * One left launching, by a crash or an unknown outcome, first looks for a thread created since it was first reserved
 * whose first message names the id, in the project its last attempt launched in; with none, it is unknown when an
 * attempt launched in another project or with another message, and else launches again only once the last attempt
 * began 2 minutes ago. A launch first has t3 add `project` as a project of its own, only while the block is still the
 * one it found. An unknown outcome stays launching for the next start to resolve; a failed launch drops the reservation,
 * and so does a failed add while the block is still the one it found. All of it runs
 * under this machine's lock of the id, and an attempt in the id's launch log holds a launch back as one in the block
 * does, so an attempt the store no longer holds is not forgotten.
 */
export function launchStart(context: Context, task: StartTask, owner: Owner, options: LaunchOptions, t3: StartT3 = t3Client, tries = 3): Launch {
  const launched = underLaunchLog(context, owner.id, (log) => launchOnce(context, task, owner, options, t3, log));
  if (launched === 'busy') return { kind: 'pending' };
  if (launched.kind !== 'again') return launched;
  // Each repeat needs another writer to have moved the block on; past a few, the next start resolves it.
  return tries > 1 ? launchStart(context, task, launched.owner, options, t3, tries - 1) : { kind: 'pending' };
}

/** Runs `work` under the lock of the start `id`, with its launch log; an id made before start ids fit the mailbox has neither. */
function underLaunchLog<T>({ paths }: Context, id: string, work: (log?: LaunchLog) => T): T | 'busy' {
  if (!isMailboxId(id)) return work();
  const done = withLaunchLog(paths.home, id, work);
  return done === 'busy' ? done : done.value;
}

function launchOnce(context: Context, task: StartTask, owner: Owner, { project, message, inPlace, model }: LaunchOptions, t3: StartT3, log?: LaunchLog): Launch | Again {
  type Found = Launch | { kind: 'launch'; start: Start } | { kind: 'look'; start: Start };
  const found = changeStart(context, task, (start, now): StartChange<Found> => {
    if (start === undefined || !isOwnedBy(start, owner)) return { result: { kind: 'lost' } };
    if (!isLiveStart(start, now)) return { result: { kind: 'expired' } };
    if (start.thread !== undefined) return { result: { kind: 'launched', threadId: start.thread, existing: true } };
    return { result: start.state === 'reserved' ? { kind: 'launch', start } : { kind: 'look', start } };
  });
  if (found.kind !== 'launch' && found.kind !== 'look') return found;
  const logged = log?.read().attempts ?? [];
  const attempts = logged.filter(({ dropped }) => !dropped);
  const loggedThread = attempts.find(({ thread }) => thread !== undefined)?.thread;
  if (loggedThread !== undefined) return recordThread(context, task, owner.id, loggedThread, true);
  const first = withStartId(message, owner.id);
  const target: LaunchTarget = { root: project, messageSha256: messageSha256(first) };
  if (found.kind === 'look' || attempts.length > 0) {
    // Where the last attempt launched: a restart from another checkout would look in the wrong project.
    const looked = t3.findStartThread(attempts.at(-1)?.root ?? project, owner.id, found.start.since);
    if (looked.kind === 'found') return recordThread(context, task, owner.id, looked.threadId, true);
    if (looked.kind !== 'none') return looked;
    // An attempt logged before attempts named what they launched has neither, and is taken as this launch.
    const other = attempts.find(({ root, messageSha256: sha }) => root !== undefined && (root !== target.root || sha !== target.messageSha256));
    if (other !== undefined) {
      return { kind: 'unknown', message: `No thread of the start ${owner.id} was found, and its attempt of ${other.attempt} launched in ${other.root} or with another first message, so it is not launched again here.` };
    }
    const lastBegan = Math.max(Date.parse(found.start.attempt ?? found.start.since), ...attempts.map(({ attempt }) => Date.parse(attempt)));
    if (runClock().now().getTime() - lastBegan < RELAUNCH_MS) return { kind: 'pending' };
  }
  // A launch of the id, or a drop of its start, may have moved the block on during the lookup. The next try reads what
  // became of it, so a start that is gone, ended or has a thread gets no project add.
  const current = storedStart(context.store, task);
  if (!isSeen(current, owner, found.start) || !isLiveStart(current, runClock().now())) return { kind: 'again', owner };
  // By its root path a thread opens in the deepest project around it, so the root first gets a project of its own. Only
  // after the lookup, which looks where a thread of an earlier attempt opened, perhaps in a project around the root.
  const added = t3.addProject(project);
  if (added.kind !== 'added') {
    // Only the block this launch saw is dropped: a thread recorded during the add stays, and the next try gives it.
    const dropped = changeStart(context, task, (start): StartChange<boolean> => (isSeen(start, owner, found.start) ? { result: true, start: null } : { result: false }));
    return dropped ? { kind: 'notAdded', failure: added } : { kind: 'again', owner };
  }
  // The time of an attempt names it in the log, so a new one never shares the time of one logged before it.
  const attempt = new Date(Math.max(runClock().now().getTime(), ...logged.map(({ attempt: began }) => Date.parse(began) + 1))).toISOString();
  const stopped = enterLaunching(context, task, owner, found.start, inPlace, { attempt, target }, log);
  if (stopped !== undefined) return stopped;
  const launched = t3.startThread(project, first, { idempotencyKey: owner.id, ...(model === undefined ? {} : { model }) });
  if (launched.kind === 'started') {
    log?.recordThread(attempt, launched.threadId, launched.projectId);
    return recordThread(context, task, owner.id, launched.threadId, false);
  }
  if (launched.kind !== 'unknown') dropStart(context, task, owner);
  return launched;
}

/**
 * Marks the start `id` arrived, so it holds the task no longer, with `thread`, the thread it arrived in, when it names
 * none yet; a task whose start is another, or none, is a mismatch.
 */
export function markArrived(context: Context, task: StartTask, id: string, thread?: string): Arrival {
  return changeStart(context, task, (start): StartChange<Arrival> => {
    if (start?.id !== id) return { result: start === undefined ? { kind: 'mismatch' } : { kind: 'mismatch', start } };
    const arrived = startBlock({ ...start, state: 'arrived', thread: start.thread ?? thread });
    return { result: { kind: 'arrived', start: arrived }, start: arrived };
  });
}
