// @ref LLP 0004 "Moving an active task": a move of a task another machine owns is a request in the store. The owner's
// ledger serve delivers its move line, the owner's ledger task move writes its outcome, and the requester waits for it.
import { knownSession } from './claims.js';
import type { Clock } from './clock.js';
import { fail, Failure, firstLine, needsOperator } from './failure.js';
import { hasMailbox } from './hosts.js';
import { isFinal, isMoveId, MOVE_DEADLINE_MS, newMoveId, resultFor, timeLeft, type MailboxResult, type MailboxTask, type MoveRequest } from './mailbox.js';
import { withLaunchLog, type LaunchLog } from './mailbox-local.js';
import { REPORT_GRACE_MS } from './mailbox-report.js';
import { keepOverClaim, noMailboxWriter, offReason, pushResult, remoteResultOf, requestsFor, resultOf, type Off, type Unsupported } from './mailbox-store.js';
import { moveTask, moveText, type MoveResult } from './move.js';
import { runClock } from './run-io.js';
import { publishRequest } from './start-request.js';
import { findTasks, type Task } from './tasks.js';
import { sleep } from './wait.js';
import { liveTask, type Context } from './write.js';

/** How often waitForMove reads the remote by default. */
const POLL_MS = 15_000;

/** `to` is the owning host, which the request asks; `thread` the requesting thread, null for a requester with none. */
export type MoveRequestInput = { task: MailboxTask; destination: string; operator: boolean; to: string; thread: string | null };

/**
 * `requested`: the request landed on the remote, and `note` says so when the remote holds it in another text than the
 * one logged. `refused`: no request is out. `unknown`: a push failed but may have landed.
 */
export type RequestedMove = { kind: 'requested'; request: MoveRequest; note?: string } | { kind: 'refused'; reason: string } | { kind: 'unknown'; reason: string } | Off | Unsupported;

/**
 * Asks `to`, the host that owns the task, to move it to `destination`: a new move request, with a new id, pushed as a
 * start request is (publishRequest). Nothing is written on the task, as `to` owns its record; the request itself is the
 * reservation for the thread the owner may open.
 */
export function requestMove(context: Context, { task, destination, operator, to, thread }: MoveRequestInput): RequestedMove {
  if (destination === to) fail(`${task.slug} is on ${to} already, so no move to ${to} is requested.`);
  const host = context.store.host ?? fail('This machine has no valid host label, so it cannot request a move.');
  const none = noMailboxWriter(context);
  if (none !== undefined) return none;
  const now = runClock().now();
  const id = newMoveId();
  const request: MoveRequest = { version: 1, kind: 'move', id, from: { host, thread }, to, at: now.toISOString(), deadline: new Date(now.getTime() + MOVE_DEADLINE_MS).toISOString(), task, destination, operator };
  const done = withLaunchLog(context.paths.home, id, (log): RequestedMove => {
    const published = publishRequest(context, log, request, [host, to]);
    if (published.kind !== 'pushed') return published;
    const { request: landed, note } = published;
    return landed.kind === 'move' ? { kind: 'requested', request: landed, ...(note === undefined ? {} : { note }) } : fail(`The request ${id} on the remote is no move request.`);
  });
  return done === 'busy' ? fail(`Another process holds the new move request ${id}, so no move was requested.`) : done.value;
}

/**
 * Whether a result of this host reached the remote, as pushResult says; `kept` when it could not be pushed now and is
 * committed in the clone, so the next sync pushes it.
 */
type Publication = ReturnType<typeof pushResult>['kind'] | 'kept';

/** What `ledger task move --request` did: the move, and the outcome it wrote for its request. */
export type RequestedMoveResult = MoveResult & { request: { id: string; state: 'moved' | 'unsynced'; published: Publication } };

/** How long ledger task move --request waits for the lock of its request, which ledger serve holds while it delivers the move line. */
const LOCK_WAIT_MS = 30_000;

/**
 * `ledger task move --request <id>` on the owning host, which its prompt hook runs for a delivered move line: moves the
 * task `name`, also as `<slug>@<key>`, to the destination of the move request `id`, only for the one request of that id
 * for this host, of this task, that this host claimed as delivering to that destination, so prompt text alone moves
 * nothing. `to`, when given, must be that destination. Under the request's lock, and at most once: a move begun is
 * logged first, and a run that finds one logged with no outcome written moves nothing and fails as unknown. A task not
 * active here, with no checkout here, or of another slug than the request's, a request past its deadline, a task another
 * session than `session` holds live, and every refusal of the move itself write `refused`, with the refusal as its
 * reason, and fail as the refusal does, with the code `move-refused`. A move writes `moved`, or `unsynced` when the
 * store did not sync it. Nothing is done while this machine writes no mailbox records.
 */
export function moveByRequest(context: Context, name: string, id: string, { to, session }: { to?: string; session?: string } = {}): RequestedMoveResult {
  if (!isMoveId(id)) fail(`${id} is no move request id: one is move- and 20 lowercase hex digits.`);
  const off = noMailboxWriter(context);
  if (off !== undefined) fail(`${off.kind === 'off' ? `This machine writes no mailbox records, as ${offReason(off)}` : 'This ledger store has no mailbox'}, so ${name} was not moved for the move request ${id}, and no outcome was written.`);
  const done = withLaunchLog(context.paths.home, id, (log) => moveOnce(context, log, name, id, { to, session }), { nested: false, waitMs: LOCK_WAIT_MS });
  return done === 'busy' ? fail(`Another run holds the move request ${id}, so the outcome of the move of ${name} is unknown here: that run may move it.`) : done.value;
}

function moveOnce(context: Context, log: LaunchLog, name: string, id: string, { to, session }: { to?: string; session?: string }): RequestedMoveResult {
  const { request, claim, host } = claimedRequest(context, name, id, to);
  const begun = log.read().moveBegun;
  if (begun !== undefined) needsOperator(`A move of ${name} for the move request ${id} began at ${begun} and wrote no outcome, so its outcome is unknown: it may have moved. It is not moved again; check where ${name} is before anything else moves it.`);
  const refuse = (failure: Failure): never => {
    const published = publish(context, { request, host, claim }, 'refused', firstLine(failure));
    if (published === 'pushed' || published === 'kept') throw new Failure(failure.message, failure.exitCode, 'move-refused');
    throw new Failure(`${failure.message}\nThe refused result of the move request ${id} is not on the remote (${published}), so the machine that asked may report the move as unknown.`, failure.exitCode);
  };
  const { task, local } = refusing(() => taskOf(context, name, request, host), refuse);
  if (timeLeft(request) <= 0) refuse(new Failure(`The move request ${id} passed its deadline, ${request.deadline}, so ${task.slug} was not moved.`));
  log.recordMoveBegun();
  const moved = refusing(() => moveTask(context, local, request.destination, { claimsOf: { session: knownSession(session) } }), refuse);
  const state = moved.unsynced === undefined ? 'moved' : 'unsynced';
  return { ...moved, request: { id, state, published: publish(context, { request, host, claim }, state, moved.unsynced) } };
}

/** What `work` gives, with each Failure it throws handed to `refuse`; any other error goes on as it is. */
function refusing<T>(work: () => T, refuse: (failure: Failure) => never): T {
  try {
    return work();
  } catch (error) {
    if (error instanceof Failure) refuse(error);
    throw error;
  }
}

/**
 * The one move request `id` for this host, with this host's delivering claim of it for its destination, and `to`, when
 * given, as that destination; else a failure. Two requests of one id, each in its requester's folder, name no one move.
 */
function claimedRequest(context: Context, name: string, id: string, to: string | undefined): Claimed {
  const host = context.store.host ?? fail('This machine has no valid host label, so no move request names it.');
  const listed = requestsFor(context, host);
  const found = listed.kind === 'read' ? listed.requests.filter((each) => each.id === id) : [];
  if (found.length > 1) fail(`The store holds ${found.length} requests ${id} for ${host}, from ${found.map(({ from }) => from.host).join(' and ')}, so ${name} was not moved: one id names one request.`);
  const [request] = found;
  if (request?.kind !== 'move') return fail(`The store holds no move request ${id} for ${host}, so ${name} was not moved.`);
  if (to !== undefined && request.destination !== to.toLowerCase()) fail(`The move request ${id} moves ${request.task.slug} to ${request.destination}, not ${to.toLowerCase()}, so ${name} was not moved.`);
  const stored = resultOf(context, host, id);
  const claim = stored.kind === 'read' ? stored.result : undefined;
  if (claim?.state !== 'delivering') return fail(`The move request ${id} has no delivering claim of ${host}${claim === undefined ? '' : `, as its result is ${claim.state}`}, so ${name} was not moved.`);
  if (claim.destination !== request.destination || claim.operator !== request.operator) fail(`The delivering claim of ${host} for ${id} moves to ${claim.destination ?? 'no machine'}, not as its request to ${request.destination}, so ${name} was not moved.`);
  return { request, claim, host };
}

/** A move request, this host's delivering claim of it, and this host. */
type Claimed = { request: MoveRequest; claim: MailboxResult; host: string };

/**
 * The task `name` of `request`. `name` as the move line gives it, `<slug>@<key>`, names the task as serve found it for
 * the request: the active task of that slug and repo key. `local` names the task by its checkout here, as moveTask
 * reads a name.
 */
function taskOf(context: Context, name: string, request: MoveRequest, host: string): { task: Task; local: string } {
  const named = `${request.task.slug}@${request.task.repo}`;
  const task = name === named ? activeTaskOf(context, request.task, host) : liveTask(context, name).task;
  const { slug } = task;
  const local = `${slug}@${task.main ?? fail(`This machine knows no checkout of ${slug}, so it was not moved.`)}`;
  if (request.task.slug !== slug || !task.repoKeys.includes(request.task.repo)) fail(`The move request ${request.id} moves ${named}, not ${slug}, so ${slug} was not moved.`);
  return { task, local };
}

function activeTaskOf({ store }: Context, { repo, slug }: MailboxTask, host: string): Task {
  return findTasks(store).find((each) => each.place === 'active' && each.slug === slug && each.repoKeys.includes(repo)) ?? fail(`${slug}@${repo} is no active task on ${host}, so it was not moved.`);
}

/** Pushes `state` over `claim`, and no other result; `reason` for a refusal or a move the store did not sync. */
function publish(context: Context, { request, host, claim }: Claimed, state: 'moved' | 'unsynced' | 'refused', reason: string | undefined): Publication {
  const result = resultFor({ request, host }, state, reason === undefined ? {} : { reason });
  const pushed = pushResult(context, result, { claim }).kind;
  // No later run writes this outcome again, so one that did not land waits in the clone for the next sync.
  if (pushed !== 'not-pushed' && pushed !== 'unknown') return pushed;
  return keepOverClaim(context, result, claim) === undefined ? 'kept' : pushed;
}

export function moveByRequestText(result: RequestedMoveResult): string {
  const { id, state, published } = result.request;
  const remote =
    published === 'pushed'
      ? ''
      : published === 'kept'
        ? ' It could not be pushed now, so it waits in the store clone, and the next sync pushes it.'
        : ` It is not on the remote (${published}), so the machine that asked may report the move as unknown.`;
  return `${moveText(result)}\nWrote ${state} for the move request ${id}.${remote}`;
}

/** The outcome of a move request for its requester: `moved` only for the owner's moved result of its destination. */
export type MoveWait = { status: 'moved' } | { status: 'refused'; reason: string };

/**
 * `owner` is the host the request asked, which writes its result; `deadline` the request's. `clock` and `wait` stand
 * in for time in tests.
 */
export type MoveWaitInput = { id: string; owner: string; destination: string; deadline: string; pollMs?: number; clock?: Clock; wait?: (ms: number) => void };

/**
 * Reads the owner's result of the move request `id` on the remote every `pollMs` until a final one is there, so a
 * moved result counts only once its push landed; at the deadline plus the reports' grace, a claim or a result that
 * cannot be read is `unknown`, and no result at all `expired`.
 */
export function waitForMove(context: Context, { id, owner, destination, deadline, pollMs = POLL_MS, clock = runClock(), wait = sleep }: MoveWaitInput): MoveWait {
  const until = Date.parse(deadline) + REPORT_GRACE_MS;
  for (;;) {
    const read = remoteResultOf(context, owner, id);
    if (read.kind === 'unsupported') return { status: 'refused', reason: 'the store has no mailbox' };
    const result = read.kind === 'read' ? read.result : undefined;
    if (result !== undefined && isFinal(result)) return outcomeOf(result, destination);
    const left = until - clock.now().getTime();
    if (left <= 0) return { status: 'refused', reason: read.kind === 'read' && result === undefined && read.unreadable === undefined ? 'expired' : 'unknown' };
    wait(Math.min(pollMs, left));
  }
}

function outcomeOf(result: MailboxResult, destination: string): MoveWait {
  if (result.kind !== 'move') return { status: 'refused', reason: `the result of ${result.id} is of a ${result.kind} request, not a move` };
  switch (result.state) {
    case 'moved':
      return result.destination === destination ? { status: 'moved' } : { status: 'refused', reason: `the move ${result.id} went to ${result.destination ?? 'no named machine'}, not ${destination}` };
    case 'refused':
      return { status: 'refused', reason: result.reason ?? 'refused' };
    case 'unsynced':
      return { status: 'refused', reason: 'moved, waiting to sync; start again once it lands' };
    default:
      return { status: 'refused', reason: result.state };
  }
}

/**
 * How a move of a task `owner` owns goes to `destination`: by the mailbox only while this machine writes mailbox
 * records and both host records name a mailbox, as only then a ledger serve on each side takes and reports the
 * request; else in session, as before.
 */
export function moveRoute(context: Context, owner: string, destination: string): 'mailbox' | 'in-session' {
  const served = (host: string): boolean => hasMailbox(context.store.hosts.read(host));
  return noMailboxWriter(context) === undefined && served(owner) && served(destination) ? 'mailbox' : 'in-session';
}
