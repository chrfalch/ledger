// @ref LLP 0004 "Pickup", "At most once per start id", "Sends", "Trust" and "Moving an active task": the target's ledger
// serve carries out the start, send and move requests that name this machine.
import { accountText, launchModelHere } from './accounts.js';
import { fail, Failure } from './failure.js';
import { exists } from './files.js';
import type { Start } from './format.js';
import { CLAIM_MARGIN_MS, isClaim, isFinal, moveLine, resultFor, startRoot, timeLeft, tooLate, type MailboxRequest, type MailboxResult, type MoveRequest, type ResultState, type SendRequest, type StartClone, type StartRequest } from './mailbox.js';
import { messageSha256, withLaunchLog, type LaunchAttempt, type LaunchLog } from './mailbox-local.js';
import { claim, hasMailbox, noMailboxWriter, onRemoteTip, pushResult, remoteResultOf, requestsFor, resultOf, withdrawnRequest, type Off, type Over, type Published, type TipReader, type Unsupported } from './mailbox-store.js';
import { isFolderName } from './migrate-repo-ids.js';
import { samePath } from './paths.js';
import { parseRecord, readStoredRecord } from './record.js';
import { cloneFolder, cloneRepo, cloneUrl } from './repo-clone.js';
import { runClock } from './run-io.js';
import { deliverSend, type DeliveredSend, type SendT3 } from './send-request.js';
import type { ServeMailbox } from './serve.js';
import { readReposFolder } from './settings.js';
import type { LedgerStore } from './store.js';
import { holdsTask, isThisMachine, RELAUNCH_MS } from './start-reservation.js';
import { checkoutOf, startLine } from './start-task.js';
import { syncLedgers } from './sync.js';
import { isThreadNotFound } from './t3-client.js';
import type * as t3Client from './t3-client.js';
import { findTasks, isCheckoutOf, keyOf, storedRepo, type Task } from './tasks.js';
import { setThisHostLedgerCommit, setThisHostMailbox, thisLedgerCommit } from './this-host.js';
import type { Context } from './write.js';

/** The t3 calls a pickup makes; tests give fakes. */
export type PickupT3 = Pick<typeof t3Client, 'startThread' | 'findStartThread' | 'addProject'>;

/**
 * What a pickup did with one request: the result it wrote, and whether that is on the remote; or why it left the request
 * for a later pickup. `text` says it in one line.
 */
export type Picked = { id: string; from: string; text: string } & ({ wrote: ResultState; published: Published['kind'] } | { left: string });

/** As long as a start's reservation has for its push. */
const SYNC_MS = 15_000;

/** Where a start launches: `root`; and `clone`, the clone into it that "Trust" checked, when this machine has no checkout of the repo. */
type Placed = { kind: 'placed'; root: string; clone?: StartClone };

/** As placed, with `start`, the block of the reservation that holds the request, in the ledger of `task`. */
type Trusted = Omit<Placed, 'kind'> & { kind: 'trusted'; request: StartRequest; task: Task; start: Start };

type Refused = { kind: 'refused'; state: 'missing-project' | 'denied'; check?: string; reason: string };

/**
 * One request as this machine picks it up. `tasks` reads the store's tasks once a pickup needs them; `reread` makes the
 * next call read them again, for the checks right before a launch.
 */
type Picking<R extends MailboxRequest> = { context: Context; host: string; request: R; tasks: () => Task[]; reread: () => void };

type Job = Picking<StartRequest> & { t3: PickupT3 };

type SendJob = Picking<SendRequest> & { t3: SendT3 };

/** The t3 calls a move's pickup makes: the delivery to the task's thread, and a new thread in its project instead; tests give fakes. */
export type MoveT3 = Pick<typeof t3Client, 'deliverMessage' | 'startThread' | 'addProject'>;

type MoveJob = Picking<MoveRequest> & { t3: MoveT3 };

/**
 * Runs `pick` on each request that names this machine, as last pulled; `pick` gives undefined for a request it leaves
 * alone. An error on one request is reported for it, and the others are still picked up.
 */
function pickUpEach(context: Context, pick: (picking: Picking<MailboxRequest>) => Picked | undefined): Picked[] | Off | Unsupported {
  const none = noMailboxWriter(context);
  if (none !== undefined) return none;
  const host = context.store.host ?? fail('This machine has no valid host label, so no request names it.');
  const listed = requestsFor(context, host);
  if (listed.kind !== 'read') return listed;
  let read: Task[] | undefined;
  const tasks = (): Task[] => (read ??= findTasks(context.store));
  const reread = (): void => {
    read = undefined;
  };
  const picked: Picked[] = [];
  for (const request of listed.requests) {
    try {
      const done = pick({ context, host, request, tasks, reread });
      if (done !== undefined) picked.push(done);
    } catch (error) {
      picked.push(left(request, (error instanceof Error ? error.message : String(error)).split('\n')[0]));
    }
  }
  return picked;
}

/**
 * Picks up each start request for this machine that has no final result. Under the request id's lock it reads the
 * launch log first: a start this machine may have launched, by an attempt in the log or a claim in the store, is
 * resolved by the thread lookup (step 7); any other is checked, gets its project, and is launched at most once. Writes
 * nothing, and launches nothing, unless this machine writes mailbox records.
 */
export function pickUpStarts(context: Context, { t3 }: { t3: PickupT3 }): Picked[] | Off | Unsupported {
  return pickUpEach(context, ({ request, ...picking }) => (request.kind === 'start' ? pickUp({ ...picking, request, t3 }) : undefined));
}

/**
 * Picks up each send request for this machine that a step may still follow: no result, a claim, or a failed attempt
 * with attempts and time left. A send this machine never tried passes "Trust" first; then deliverSend makes at most one
 * attempt. A request whose lock another process holds is left for the next pickup. Writes nothing, and sends nothing,
 * unless this machine writes mailbox records.
 */
export function pickUpSends(context: Context, { t3 }: { t3: SendT3 }): Picked[] | Off | Unsupported {
  return pickUpEach(context, ({ request, ...picking }) => (request.kind === 'send' ? pickUpSend({ ...picking, request, t3 }) : undefined));
}

/**
 * Picks up each move request for this machine that has no result. A move for a task not active here is denied, and one
 * too close to its deadline expires; any other is logged, claimed as delivering, and its move line delivered at most
 * once. A move with a result, or an attempt in its log, is never delivered again: after the claim only ledger task move
 * on this machine writes its outcome, and a delivery that failed leaves the claim for the requester to report. Writes
 * nothing, and delivers nothing, unless this machine writes mailbox records.
 */
export function pickUpMoves(context: Context, { t3 }: { t3: MoveT3 }): Picked[] | Off | Unsupported {
  return pickUpEach(context, ({ request, ...picking }) => (request.kind === 'move' ? pickUpMove({ ...picking, request, t3 }) : undefined));
}

function pickUp(job: Job): Picked | undefined {
  const { context, request } = job;
  const done = withLaunchLog(context.paths.home, request.id, (log): Picked | undefined => {
    // Under the lock, so what a pickup of another process wrote before it let go is seen.
    const stored = storedResult(job);
    if (typeof stored === 'string') return left(request, stored);
    if (stored !== undefined && isFinal(stored)) return undefined;
    // For a start, the only result that is not final is a claim, which only this machine writes.
    return stored !== undefined || log.read().attempts.some(isLogged) ? restart(job, log, stored) : launchFresh(job, log);
  });
  // Another process holds the start; the next pickup sees what it did.
  return done === 'busy' ? undefined : done.value;
}

/** This machine's result for the request in the clone, as last pulled; as text, why it cannot be read. */
function storedResult({ context, host, request }: Picking<MailboxRequest>): MailboxResult | string | undefined {
  const read = resultOf(context, host, request.id);
  if (read.kind !== 'read') return `the store has no mailbox: ${read.kind}`;
  const unreadable = read.skipped[0]?.problem;
  return unreadable === undefined ? read.result : `its result cannot be read, and may be a claim: ${unreadable}`;
}

const left = ({ kind, id, from }: MailboxRequest, why: string): Picked => ({ id, from: from.host, left: why, text: `${kind} ${id} from ${from.host}: left for a later pickup, as ${why}` });

const t3Problem = (failure: t3Client.T3Failure): string => (failure.kind === 'missing' ? 't3 is not on the PATH of this machine' : failure.message);

const isLogged = ({ dropped }: LaunchAttempt): boolean => dropped !== true;

const refuse = (job: Picking<MailboxRequest>, { state, check, reason }: Refused): Picked => write(job, state, { ...(check === undefined ? {} : { check }), reason }, 'none');

/**
 * A start this machine never tried: "Trust", its deadline, the request on the remote's tip, the clone it asks for, the
 * project, its deadline again, then "Trust" once more on the store as it is by then, and a launch. Only a block still
 * reserved is launched; one launched before may have a thread.
 */
function launchFresh(job: Job, log: LaunchLog): Picked | undefined {
  const trust = trusted(job, undefined);
  if (trust.kind === 'refused') return refuse(job, trust);
  if (trust.start.state !== 'reserved') return resolveEntered(job, trust);
  const { request, root, clone } = trust;
  if (timeLeft(job.request) < CLAIM_MARGIN_MS) return write(job, 'expired', { reason: tooLate(request) }, 'none');
  // The clone may still hold a request its requester withdrew, and t3 adds no project for one.
  const withdrawn = withdrawnRequest(job.context, request);
  if (withdrawn !== undefined) return left(request, withdrawn);
  const pooled = poolHere(job);
  if (clone !== undefined && !exists(root)) {
    const failed = cloneRepo(clone.url, root);
    if (failed !== undefined) return write(job, 'failed', { error: `could not clone ${clone.url} into ${root}: ${failed.error}` }, 'none');
  }
  const added = job.t3.addProject(root);
  // For a start, only the clone above and the project add give failed, so git's or t3's own words say enough.
  if (added.kind !== 'added') return write(job, 'failed', { error: t3Problem(added) }, 'none');
  if (timeLeft(job.request) < CLAIM_MARGIN_MS) return write(job, 'expired', { reason: tooLate(request) }, 'none');
  // A pull while the project was added may have dropped or changed the reservation.
  job.reread();
  const stored = storedResult(job);
  if (typeof stored === 'string') return left(request, stored);
  const now = trusted(job, stored);
  if (now.kind === 'refused') return refuse(job, now);
  if (now.start.state !== 'reserved') return resolveEntered(job, now);
  return launch(job, now, log, false, pooled);
}

/**
 * A request whose block is launching or launched, as a launch by MCP writes it, may have a thread that this machine never
 * logged: it gets the thread of its block, or the one the lookup finds, and is never launched.
 */
function resolveEntered(job: Job, { request, root, start }: Trusted): Picked {
  if (start.thread !== undefined) return write(job, 'launched', { thread: start.thread }, 'claim-or-none');
  const looked = job.t3.findStartThread(root, request.id, start.attempt ?? start.since);
  if (looked.kind === 'found') return write(job, 'launched', { thread: looked.threadId }, 'claim-or-none');
  const why = looked.kind === 'none' ? 'no thread of it was found' : `the lookup of its thread failed: ${t3Problem(looked)}`;
  return write(job, 'unknown', { reason: `${why}, and its block is ${start.state}, so it may have one and is not launched` }, 'claim-or-none');
}

/**
 * In this order: where the request launches (placed); a request that no reservation for this machine holds is denied,
 * with `result` the store's result for it, and so is one whose deadline is later than its reservation expires, and a
 * message that is not the start line of that reservation. A reservation that ran out with its deadline passes, so that
 * its request, checked in full, expires.
 */
function trusted(job: Job, result: MailboxResult | undefined): Trusted | Refused {
  const { request, host } = job;
  const { store } = job.context;
  const place = placeOf(job);
  if (place.kind === 'refused') return place;
  const task = startTaskOf(job);
  const start = task?.ledger.location.start;
  const unreserved: Refused = { kind: 'refused', state: 'denied', check: 'reservation', reason: `no task of ${request.repo} holds the start ${request.id} for ${host}` };
  if (task === undefined || start === undefined || !task.repoKeys.includes(request.repo) || !isThisMachine(store, start.host)) return unreserved;
  const ranOut = start.state === 'reserved' && timeLeft(job.request) <= 0;
  if (!holdsTask(start, result, runClock().now()) && !ranOut) return unreserved;
  if (Date.parse(request.deadline) > Date.parse(start.expires)) {
    return { kind: 'refused', state: 'denied', check: 'deadline', reason: `its deadline, ${request.deadline}, is later than its reservation expires, ${start.expires}` };
  }
  const expected = startLine(task.slug, keyOf(task), request.id);
  if (request.message !== expected) return { kind: 'refused', state: 'denied', check: 'message', reason: `its message is not the start line of its reservation, ${expected}` };
  return { ...place, kind: 'trusted', request, task, start };
}

/** The live task whose start block is the request's, in the store as last read. */
const startTaskOf = ({ request, tasks }: Job): Task | undefined => tasks().find((each) => each.place !== 'archive' && each.ledger.location.start?.id === request.id);

/** Where the request launches, by placed, with this machine's checkout of its repo. */
const placeOf = (job: Job): Placed | Refused => placed(job, job.tasks(), checkoutOf(job.context.store, job.tasks(), job.request.repo, startTaskOf(job)?.main));

/**
 * The root the request launches in. With `checkout`, this machine's checkout of the repo, it is that checkout, in its own
 * text, which the request must name, as its root or as the folder of a clone made before; a request that names another
 * is denied with the check root, and nothing is cloned for one that asks for a clone. With none, a request that names a root is missing-project, and one that asks for a clone launches in
 * its folder only when this machine can clone the repo (missing-project), the folder is, as text, the one the repo's
 * current key maps to in this machine's repos folder (denied, check folder), the address is the one that key names
 * (denied, check url), and the folder is not there yet or holds a checkout of the repo already (missing-project). The
 * text is the root as it is, so it must be the tidy one: a `..`, or a slash too many, would make or name another folder.
 */
function placed({ request, host, context }: Job, tasks: Task[], checkout: string | undefined): Placed | Refused {
  const root = startRoot(request);
  const { repo } = request;
  if (checkout !== undefined) {
    // The request's own text may only resolve to the checkout, through a link or a slash too many, or name a folder gone since.
    if (samePath(root, checkout)) return { kind: 'placed', root: checkout };
    const reason = 'root' in request ? `${root} is not the checkout of ${repo} on ${host}, ${checkout}` : `it asks for a clone into ${root}, but ${host} has a checkout of ${repo}, ${checkout}, so the request should name that checkout as its root`;
    return { kind: 'refused', state: 'denied', check: 'root', reason };
  }
  if (!('clone' in request)) return { kind: 'refused', state: 'missing-project', reason: `${host} has no checkout of ${repo}` };
  const { url, folder } = request.clone;
  // As cloneTarget gives the requester the folder and address of the current key, and the reservation matches old keys.
  const key = context.store.aliases.read().get(repo) ?? repo;
  const { keys, noRemote } = storedRepo(context.store, tasks, key);
  const missing = (why: string): Refused => ({ kind: 'refused', state: 'missing-project', reason: `${host} has no checkout of ${repo}, and ${why}` });
  if (noRemote || isFolderName(key)) return missing('it has no remote to clone it from');
  const reposFolder = reposFolderHere(context.paths.home);
  if (typeof reposFolder !== 'string') return missing(`it has no repos folder to clone it into: ${reposFolder.problem}`);
  const expected = cloneFolder(reposFolder, key);
  if (expected === undefined) return missing(`it names no folder inside the repos folder ${reposFolder} to clone it into`);
  if (folder !== expected) return { kind: 'refused', state: 'denied', check: 'folder', reason: `${folder} is not the folder ${key} is cloned into on ${host}, ${expected}` };
  if (url !== cloneUrl(key)) return { kind: 'refused', state: 'denied', check: 'url', reason: `${url} is not the address ${key} is cloned from, ${cloneUrl(key)}` };
  if (exists(folder) && !isCheckoutOf(folder, keys)) return missing(`${folder} holds something else, so it cannot be cloned there`);
  return { kind: 'placed', root: folder, clone: request.clone };
}

/** This machine's repos folder; for a "reposFolder" setting that is invalid, why. */
function reposFolderHere(home: string): string | { problem: string } {
  try {
    return readReposFolder(home);
  } catch (error) {
    if (!(error instanceof Failure)) throw error;
    return { problem: error.message };
  }
}

/**
 * Step 7, for a start this machine may have launched: by an attempt in its launch log, or by `claimed`, its claim in the
 * clone. A thread in the log, one the lookup finds where the last attempt launched, or else one its block names, gets
 * launched; a lookup that fails gives unknown. With no thread, it is unknown when no attempt is logged, as anyone who can
 * push can write a claim; when the request is not what its attempts launched; and when its deadline is too close.
 * Otherwise it launches again once the last attempt began 2 minutes ago, after t3 adds the project of its root, which
 * gives unknown when it fails, as the earlier attempt may have opened a thread, unless the remote holds a result other than this machine's claim of a logged attempt, or
 * the request no longer passes "Trust".
 */
function restart(job: Job, log: LaunchLog, claimed: MailboxResult | undefined): Picked | undefined {
  const { request } = job;
  const attempts = log.read().attempts.filter(isLogged);
  // A logged attempt may have stopped before its claim, so no claim may be on the remote for a thread it opened.
  const over: Over = attempts.length === 0 ? 'claim' : 'claim-or-none';
  const logged = attempts.find((attempt) => attempt.thread !== undefined);
  if (logged?.thread !== undefined) return write(job, 'launched', { thread: logged.thread, ...(logged.projectId === undefined ? {} : { project: logged.projectId }) }, over);
  const place = placeOf(job);
  // A start this machine launched went in the root placed gave; one it may no longer place is looked for in its own.
  const root = place.kind === 'placed' ? place.root : startRoot(request);
  const last = attempts.at(-1);
  const began = [...attempts.map(({ attempt }) => attempt), ...(claimed === undefined ? [] : [claimed.at])].map(Date.parse);
  const looked = job.t3.findStartThread(last?.root ?? root, request.id, new Date(Math.min(...began)).toISOString());
  if (looked.kind === 'found') {
    if (last !== undefined) log.recordThread(last.attempt, looked.threadId);
    return write(job, 'launched', { thread: looked.threadId }, over);
  }
  if (looked.kind !== 'none') return write(job, 'unknown', { reason: `the lookup of its thread failed: ${t3Problem(looked)}` }, over);
  // t3 may list a thread only after the block names it, arrived or not.
  const named = blockThread(job);
  if (named !== undefined) return write(job, 'launched', { thread: named }, over);
  const unknown = (why: string): Picked => write(job, 'unknown', { reason: `no thread of it was found, and ${why}` }, over);
  if (last === undefined) return unknown(`its claim is in no launch attempt of ${job.host}, which so launches nothing for it`);
  const sha = messageSha256(request.message);
  if (attempts.some((attempt) => attempt.root !== root || attempt.messageSha256 !== sha)) return unknown('its request is not the project and message its attempts logged, so it is not launched again');
  if (timeLeft(job.request) < CLAIM_MARGIN_MS) return unknown(`${tooLate(request)} to launch it again`);
  if (runClock().now().getTime() - Math.max(...attempts.map(({ attempt }) => Date.parse(attempt))) < RELAUNCH_MS) return undefined;
  // As for a fresh launch, the root gets a project of its own before the thread opens by it; no thread of it is known here.
  const added = job.t3.addProject(root);
  if (added.kind !== 'added') return unknown(`its project add failed, so it is not launched again: ${t3Problem(added)}`);
  if (timeLeft(job.request) < CLAIM_MARGIN_MS) return unknown(`${tooLate(request)} to launch it again`);
  const remote = remoteResultOf(job.context, job.host, request.id);
  if (remote.kind !== 'read') return left(request, `the remote could not be read before a launch: ${'reason' in remote ? remote.reason : remote.kind}`);
  if (remote.unreadable !== undefined) return left(request, `its result on the remote cannot be read, and may be a claim: ${remote.unreadable}`);
  const onRemote = remote.result;
  const ownClaim = onRemote !== undefined && onRemote.host === job.host && isClaim(onRemote.state) && attempts.some(({ attempt }) => attempt === onRemote.at);
  if (onRemote !== undefined && !ownClaim) return left(request, `the remote holds ${isFinal(onRemote) ? 'its result' : 'a claim of no attempt logged here'}, ${onRemote.state}`);
  job.reread();
  const trust = trusted(job, onRemote);
  // A refusal now says nothing of the attempt before, which may have opened a thread.
  if (trust.kind === 'refused') return unknown(`it is not launched again, as ${trust.reason}`);
  if (trust.start.state !== 'reserved') {
    return trust.start.thread === undefined ? unknown(`its block is ${trust.start.state}, so it is not launched again`) : write(job, 'launched', { thread: trust.start.thread }, over);
  }
  return launch(job, trust, log, ownClaim, poolHere(job));
}

/** The account the thread of a launch here runs on, as launchModelHere picks it; undefined without a pool. */
type Pooled = ReturnType<typeof launchModelHere>;

/**
 * The pick of a thread's Claude account on this machine, where the usage readings are (LLP 0007, "Thread launch"). Its
 * callers make it before the clone and the attempt, so that settings that fail to parse leave the request for a later
 * pickup with nothing cloned or logged.
 */
const poolHere = (job: Job): Pooled => launchModelHere(job.context.paths.home, job.context.store.fleet, job.host);

/**
 * A new attempt: logged and on disk first, with what it launches, then claimed, unless this machine holds the claim
 * already, then launched on `pooled`, the account poolHere picked. The claim lands only on a tip that still holds the
 * request as it was read, and whose ledger of the task still holds the reservation, as either read before may have been
 * withdrawn since. Without a claim that landed it launches nothing, and an attempt whose claim surely did not land is
 * logged as dropped.
 */
function launch(job: Job, { request, root, task }: Trusted, log: LaunchLog, claimed: boolean, pooled: Pooled): Picked | undefined {
  if (claimed) {
    // With the claim already held, no claim is pushed to check the reservation on the tip, so it is read there.
    const held = onRemoteTip(job.context, (read) => reservedAt(job, task, read));
    if (held.kind !== 'read') return left(request, `the remote could not be read before a launch: ${'reason' in held ? held.reason : held.kind}`);
    if (!held.value) return write(job, 'unknown', { reason: `the remote no longer holds the reservation of ${task.slug} for it, and an earlier attempt may have opened a thread` }, 'claim-or-none');
  }
  // The time of an attempt names it in the log, so a new one never shares the time of one logged before it.
  const attempt = new Date(Math.max(runClock().now().getTime(), ...log.read().attempts.map(({ attempt: began }) => Date.parse(began) + 1))).toISOString();
  log.recordAttempt(attempt, { root, messageSha256: messageSha256(request.message) });
  if (!claimed) {
    const taken = claim(job.context, resultFor(job, 'launching', { at: attempt }), { request, holds: (read) => reservedAt(job, task, read) });
    if (taken.kind !== 'claimed') {
      if (taken.kind !== 'unknown') log.recordDropped(attempt);
      if (taken.kind === 'released') {
        const why = `the remote no longer holds the reservation of ${task.slug} for it`;
        // With no other attempt logged, nothing of it ever launched; an earlier one may have opened a thread.
        if (log.read().attempts.some(isLogged)) return write(job, 'unknown', { reason: `${why}, and an earlier attempt may have opened a thread` }, 'claim-or-none');
        return write(job, 'denied', { check: 'reservation', reason: why }, 'none');
      }
      if (taken.kind === 'taken') return left(request, `another result for it is on the remote${taken.result === undefined ? '' : `, ${taken.result.state}`}`);
      return left(request, `its claim did not land: ${'reason' in taken ? taken.reason : `the mailbox is ${taken.kind}`}`);
    }
  }
  const started = job.t3.startThread(root, request.message, { idempotencyKey: request.id, ...(pooled?.model === undefined ? {} : { model: pooled.model }) });
  if (started.kind !== 'started') return left(request, `t3 gave no thread id back, so its claim stays launching: ${t3Problem(started)}`);
  log.recordThread(attempt, started.threadId, started.projectId);
  return write(job, 'launched', { thread: started.threadId, ...(started.projectId === undefined ? {} : { project: started.projectId }) }, 'claim', pooledText(pooled));
}

/** The account of a new thread as a pickup's text names it; none without a pool. */
function pooledText(pooled: Pooled): string | undefined {
  if (pooled === undefined) return undefined;
  const { account } = pooled;
  return account.instanceId === undefined ? account.reason : `on account ${accountText(account)}`;
}

/** The thread that the start block of the request's id names in the store, as last pulled, whatever the block's state. */
function blockThread({ request, tasks }: Job): string | undefined {
  return tasks().find((task) => task.place !== 'archive' && task.ledger.location.start?.id === request.id)?.ledger.location.start?.thread;
}

/** Whether the ledger of `task`, on the tip `read` reads, still holds the request's reservation for this machine. */
function reservedAt({ context: { store }, request }: Job, task: Task, read: TipReader): boolean {
  const start = startAt(store, task, read);
  return start !== undefined && start.id === request.id && start.state === 'reserved' && isThisMachine(store, start.host) && holdsTask(start, undefined, runClock().now());
}

/** The start block of the ledger of `task` on a tip, read by `read`, in active or backlog, as a record or as Markdown. */
function startAt(store: LedgerStore, { repo, name }: Task, read: TipReader): Start | undefined {
  for (const collection of [store.active, store.backlog]) {
    const stem = collection.location(repo, name).replace(/\.(md|json)$/, '');
    for (const file of [`${stem}.json`, `${stem}.md`]) {
      const text = read(file);
      if (text === undefined) continue;
      try {
        return (file.endsWith('.json') ? readStoredRecord(text, file).record : parseRecord(text)).start;
      } catch (error) {
        if (!(error instanceof Failure)) throw error;
        return undefined;
      }
    }
  }
  return undefined;
}

/**
 * Writes `state` over what `over` allows the remote to hold for the request; another result there leaves the request.
 * A result over no result answers the request as it was read, so it is written only while the remote holds it. `note`
 * goes in the text only, after the detail of the result.
 */
function write(job: Picking<MailboxRequest>, state: ResultState, fields: Partial<MailboxResult>, over: Over, note?: string): Picked {
  const pushed = pushResult(job.context, resultFor(job, state, fields), over, over === 'claim' ? undefined : job.request);
  if (pushed.kind === 'taken') return left(job.request, takenBy(pushed.result, state));
  if (pushed.kind === 'withdrawn') return left(job.request, `${pushed.reason}, so it is not ${state}`);
  return wrote(job.request, state, pushed.kind === 'pushed' || pushed.kind === 'unknown' ? pushed.kind : 'not-pushed', fields, note);
}

const takenBy = (other: MailboxResult | undefined, state: ResultState): string => `the remote holds another result for it${other === undefined ? '' : `, ${other.state}`}, so it is not ${state}`;

/** That the pickup wrote `state`, with `fields`, for `request`, and whether that is on the remote. */
function wrote({ kind, id, from }: MailboxRequest, state: ResultState, published: Published['kind'], fields: Partial<MailboxResult>, note?: string): Picked {
  const check = fields.check === undefined ? '' : ` by the check ${fields.check}`;
  const detail = fields.thread === undefined ? (fields.error ?? fields.reason ?? fields.delivery) : `thread ${fields.thread}`;
  const details = [detail, note].filter((part) => part !== undefined).map((part) => `, ${part}`).join('');
  const unsure = published === 'pushed' ? '' : `; ${published === 'unknown' ? 'it may not be' : 'it is not'} on the remote yet, so the next pickup writes it again`;
  return { id, from: from.host, wrote: state, published, text: `${kind} ${id} from ${from.host}: ${state}${check}${details}${unsure}` };
}

/**
 * A send to this machine: left alone once no step follows its result in the clone, as last pulled; else deliverSend,
 * which checks it against "Trust" when this machine never tried it, under its id's lock, with the tasks this pickup read.
 */
function pickUpSend(job: SendJob): Picked | undefined {
  const { context, request, t3, tasks } = job;
  const stored = storedResult(job);
  if (typeof stored === 'string') return left(request, stored);
  if (stored !== undefined && (isFinal(stored) || (stored.state === 'failed' && timeLeft(request) < CLAIM_MARGIN_MS))) return undefined;
  return pickedSend(request, deliverSend(context, request, { t3, tasks }));
}

/** What a pickup reports of a delivery; nothing for a send it left as it was for good reason, as another process holds it. */
function pickedSend(request: SendRequest, delivered: DeliveredSend): Picked | undefined {
  switch (delivered.kind) {
    case 'busy':
    case 'done':
      return undefined;
    case 'not-delivered':
      return left(request, delivered.reason);
    case 'off':
    case 'unsupported':
      return left(request, `the mailbox is ${delivered.kind}`);
    default: {
      const { kind, published, ...fields } = delivered;
      return published === 'taken' ? left(request, takenBy(undefined, kind)) : wrote(request, kind, published, fields);
    }
  }
}

function pickUpMove(job: MoveJob): Picked | undefined {
  const { context, request } = job;
  const done = withLaunchLog(context.paths.home, request.id, (log): Picked | undefined => {
    // Under the lock, so what a pickup of another process wrote before it let go is seen.
    const stored = storedResult(job);
    if (typeof stored === 'string') return left(request, stored);
    if (stored !== undefined || log.read().attempts.some(isLogged)) return undefined;
    return deliverMove(job, log);
  });
  return done === 'busy' ? undefined : done.value;
}

/**
 * "Trust", the deadline, then a new attempt: logged first, then claimed on a tip that still holds the request, then
 * delivered as the one move line to the task's thread; where the task has no thread, or T3 has no such thread, a new
 * thread gets the line instead, in the project of this machine's checkout of the repo, which checkoutOf finds in the one
 * order of a start: the host record first. Without a claim that landed it delivers nothing.
 */
function deliverMove(job: MoveJob, log: LaunchLog): Picked {
  const { request, host } = job;
  // A move delivered earlier in this pickup may have handed the task on since the tasks were read.
  job.reread();
  const task = activeHere(job);
  if (task === undefined) return write(job, 'denied', { check: 'task', reason: `${request.task.slug}@${request.task.repo} is no task active on ${host}` }, 'none');
  if (timeLeft(request) < CLAIM_MARGIN_MS) return write(job, 'expired', { reason: tooLate(request) }, 'none');
  // A new thread below runs on the pool's account (LLP 0007, "Thread launch"); picked before the attempt, so that
  // settings that fail to parse leave the request for a later pickup with nothing logged.
  const pooled = launchModelHere(job.context.paths.home, job.context.store.fleet, host);
  const line = moveLine(task.slug, keyOf(task), request.id);
  // The time of an attempt names it in the log, so a new one never shares the time of one logged before it.
  const attempt = new Date(Math.max(runClock().now().getTime(), ...log.read().attempts.map(({ attempt: began }) => Date.parse(began) + 1))).toISOString();
  log.recordAttempt(attempt);
  const taken = claim(job.context, resultFor(job, 'delivering', { at: attempt }), { request });
  if (taken.kind !== 'claimed') {
    // A claim in doubt may be on the remote, so its attempt stays logged, and the move is never delivered.
    if (taken.kind !== 'unknown') log.recordDropped(attempt);
    if (taken.kind === 'taken') return left(request, `another result for it is on the remote${taken.result === undefined ? '' : `, ${taken.result.state}`}`);
    return left(request, `its claim did not land: ${'reason' in taken ? taken.reason : `the mailbox is ${taken.kind}`}`);
  }
  const { thread } = task.ledger.location;
  let gone = `${task.slug} has no thread`;
  if (thread !== undefined) {
    const sent = job.t3.deliverMessage(thread, line);
    if (sent.kind === 'sent' && sent.delivery !== 'answered') return delivering(request, `delivered to thread ${thread}`);
    if (sent.kind === 'unknown') return delivering(request, `the delivery to thread ${thread} may not have arrived, so the claim stays: ${sent.reason}`);
    if (sent.kind === 'failed' && !isThreadNotFound(thread, sent.error)) return delivering(request, `the delivery to thread ${thread} failed, so the claim stays: ${sent.error}`);
    // An answer to a waiting question reaches no prompt hook, so the line has to arrive as a prompt elsewhere.
    gone = sent.kind === 'sent' ? `thread ${thread} took the move line as the answer to the one question it waited on` : `T3 has no thread ${thread}`;
  }
  const root = checkoutOf(job.context.store, job.tasks(), keyOf(task), task.main);
  if (root === undefined) return delivering(request, `${gone}, and no checkout of it is known to open a thread in, so the claim stays`);
  const added = job.t3.addProject(root);
  if (added.kind !== 'added') return delivering(request, `${gone}, and the project of ${root} could not be added, so the claim stays: ${t3Problem(added)}`);
  const started = job.t3.startThread(root, line, { idempotencyKey: request.id, ...(pooled?.model === undefined ? {} : { model: pooled.model }) });
  if (started.kind !== 'started') return delivering(request, `${gone}, and t3 gave no thread id back for a new one, so the claim stays: ${t3Problem(started)}`);
  log.recordThread(attempt, started.threadId, started.projectId);
  const noted = pooledText(pooled);
  return delivering(request, `${gone}, so it opened thread ${started.threadId} in ${root}${noted === undefined ? '' : `, ${noted}`}`);
}

/** The task of a move request, when it is active on this machine: its record names this machine, or no other. */
const activeHere = ({ request: { task }, tasks }: MoveJob): Task | undefined =>
  tasks().find((each) => each.place === 'active' && each.host === undefined && each.slug === task.slug && each.repoKeys.includes(task.repo));

/** A move whose delivering claim landed, and what became of its delivery, which writes no result. */
const delivering = ({ kind, id, from }: MoveRequest, detail: string): Picked => ({ id, from: from.host, wrote: 'delivering', published: 'pushed', text: `${kind} ${id} from ${from.host}: delivering, ${detail}` });

/**
 * How ledger serve keeps this machine's host record for the mailbox: the ledger commit it runs from, and, while the
 * writers are on, the mailbox field, which names that commit and since when. Each change is committed and pushed at
 * once, as other machines read the record from the remote. Undefined for a store with no mailbox.
 */
export function serveMailbox(context: Context): ServeMailbox | undefined {
  if (!hasMailbox(context)) return undefined;
  const { paths, store } = context;
  let unpushed = false;
  // A change whose push failed is in the clone already, so its retry changes nothing there, and must push all the same.
  const pushIf = (changed: boolean): void => {
    if (!changed && !unpushed) return;
    unpushed = true;
    syncLedgers(paths, () => {}, { daily: true, quiet: true, deadline: Date.now() + SYNC_MS });
    unpushed = false;
  };
  const publish = (mailbox: Parameters<typeof setThisHostMailbox>[2]): void => pushIf(setThisHostMailbox(store, paths.home, mailbox));
  return {
    noteCommit: () => pushIf(setThisHostLedgerCommit(store, paths.home)),
    writersOn: () => noMailboxWriter(context) === undefined,
    open: () => publish({ commit: thisLedgerCommit() ?? fail('git cannot tell the commit this ledger runs from, which the field names.'), since: runClock().now().toISOString() }),
    close: () => publish(undefined),
  };
}
