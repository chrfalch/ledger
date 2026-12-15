// @ref LLP 0004 "Sends", "Relayed answers" and "Lost messages": a send request, delivered at most once, by the target's
// pickup or, on the machine that writes it for itself, by t3Client at once.
import { fail } from './failure.js';
import { CLAIM_MARGIN_MS, isClaim, isFinal, mailboxText, requestJson, resultFor, sendRequestId, timeLeft, tooLate, type MailboxResult, type MailboxTask, type ResultState, type SendRequest } from './mailbox.js';
import { messageSha256, sendSummary, withLaunchLog, type LaunchLog, type SendAttempt, type SendOutcome } from './mailbox-local.js';
import { claim, noMailboxWriter, pushResult, remoteResultOf, type Claimed, type Off, type Over, type Published, type Unsupported } from './mailbox-store.js';
import { parentSignal } from './parent-thread.js';
import { runClock, runEnv } from './run-io.js';
import { publishRequest } from './start-request.js';
import type * as t3Client from './t3-client.js';
import { findTasks, inRepo, keyOf, storedRepoOf, type Task } from './tasks.js';
import type { Context } from './write.js';

/** The t3 call a delivery makes; tests give a fake. */
export type SendT3 = Pick<typeof t3Client, 'deliverMessage'>;

/** Whether the result a delivery wrote is on the remote; `taken` when the remote holds another result, so it is not. */
export type Publication = Published['kind'] | 'taken';

/**
 * What deliverSend did with a send request. `sent`, `failed`, `unknown`, `expired` and `denied` name the result it
 * wrote, and `published` whether that is on the remote; `denied` gives the check of "Trust" that refused it. `done`: the
 * remote holds `result`, which no step follows: a final result, or a failed one too close to its deadline for another
 * attempt. `busy`: another process holds the request. `not-delivered`: nothing was sent, and the request is left as it
 * was, for the reason given.
 */
export type DeliveredSend =
  | { kind: 'sent'; delivery?: string; published: Publication }
  | { kind: 'failed'; attempt: number; error: string; published: Publication }
  | { kind: 'unknown'; reason: string; published: Publication }
  | { kind: 'expired'; reason: string; published: Publication }
  | { kind: 'denied'; check: Untrusted['check']; reason: string; published: Publication }
  | { kind: 'done'; result: MailboxResult }
  | { kind: 'busy' }
  | { kind: 'not-delivered'; reason: string }
  | Off
  | Unsupported;

/** `tasks` reads the store's tasks, for "Trust". */
type Job = { context: Context; host: string; request: SendRequest; t3: SendT3; tasks: () => Task[] };

/**
 * Delivers `request`, a send to this machine, under its id's lock, in at most one attempt. First it settles what the
 * launch log holds: an attempt that never reached t3 is dropped, one that reached it with no outcome logged is unknown,
 * and an outcome the remote does not hold yet is pushed; none of these sends again. A send this machine never tried,
 * with no result on the remote, must pass "Trust"; a final result on the remote ends it. With less than 2 minutes left
 * it takes no claim: no result becomes expired, and a failed one stays failed. A refusal or an expiry is written only
 * while the remote holds the request as it was read. Otherwise it logs the attempt with the SHA-256 of its text,
 * claims it, logs that it is sending, runs `t3 thread send`, logs the outcome and pushes it. Writes
 * nothing, and sends nothing, unless this machine writes mailbox records. `tasks` gives the store's tasks, as a pickup
 * read them for all its requests; by default they are read when "Trust" needs them.
 */
export function deliverSend(context: Context, request: SendRequest, { t3, tasks = () => findTasks(context.store) }: { t3: SendT3; tasks?: () => Task[] }): DeliveredSend {
  const none = noMailboxWriter(context);
  if (none !== undefined) return none;
  const host = context.store.host ?? fail('This machine has no valid host label, so no send request names it.');
  if (request.to !== host) fail(`The send ${request.id} is for ${request.to}, so ${host} does not deliver it.`);
  const done = withLaunchLog(context.paths.home, request.id, (log) => deliver({ context, host, request, t3, tasks }, log));
  return done === 'busy' ? { kind: 'busy' } : done.value;
}

const sendsOf = (log: LaunchLog): SendAttempt[] => log.read().sends ?? [];

function deliver(job: Job, log: LaunchLog): DeliveredSend {
  const last = sendsOf(log).at(-1);
  const { last: state } = sendSummary(log.read());
  // A crash may have come after its claim was pushed, so that claim may be on the remote.
  if (last !== undefined && state === 'begun') log.recordDropped(last.attempt, true);
  if (last !== undefined && state === 'sending') {
    const outcome: SendOutcome = { state: 'unknown', reason: `attempt ${last.number} reached t3, and no outcome of it was logged, so it may have been delivered` };
    log.recordSendOutcome(last.attempt, outcome);
    return publish(job, last.number, outcome, 'claim-or-none');
  }
  const remote = remoteResultOf(job.context, job.host, job.request.id);
  if (remote.kind !== 'read') return notDelivered(`the remote could not be read: ${'reason' in remote ? remote.reason : remote.kind}`);
  if (remote.unreadable !== undefined) return notDelivered(`its result on the remote cannot be read, and may be a claim: ${remote.unreadable}`);
  const onTip = remote.result;
  // A refusal never replaces a result or follows an attempt, as the send may then have been delivered.
  const fresh = onTip === undefined && sendsOf(log).length === 0;
  if (fresh) {
    const refused = untrusted(job);
    if (refused !== undefined) return deny(job, refused);
  }
  const reached = sendsOf(log).filter(({ sending }) => sending).at(-1);
  // The log proves the attempt, so its outcome may also go where its claim is missing.
  if (reached?.outcome !== undefined && !isOnTip(onTip, reached.number, reached.outcome)) return publish(job, reached.number, reached.outcome, 'claim-or-none');
  if (onTip !== undefined && isFinal(onTip)) return { kind: 'done', result: onTip };
  const { reached: count } = sendSummary(log.read());
  const held = isHeldClaim(onTip, count, sendsOf(log));
  if (onTip !== undefined && isClaim(onTip.state) && !held) {
    // As anyone who can push can write one, a claim with no attempt in the log sends nothing.
    const why = 'its sending claim on the remote is of no attempt this machine logged, so this machine sends nothing for it';
    return onTip.attempt === undefined ? notDelivered(`${why}, and the claim names no attempt to write unknown for`) : publish(job, onTip.attempt, { state: 'unknown', reason: why }, 'claim');
  }
  if (onTip?.state === 'failed' && onTip.attempt !== count) return notDelivered(`the remote holds its failed attempt ${onTip.attempt}, but ${count} attempts of it reached t3 by this machine's log`);
  if (timeLeft(job.request) < CLAIM_MARGIN_MS) {
    const late = tooLate(job.request);
    if (onTip === undefined) return expire(job, late);
    // The log shows that t3 never ran under the claim, which proves no delivery.
    if (held) return publish(job, count + 1, { state: 'failed', error: `the push of the claim of attempt ${count + 1} was in doubt, and nothing was sent under it; ${late} to try again` }, 'claim');
    return { kind: 'done', result: onTip };
  }
  if (!fresh) {
    const changed = changedSince(job, log);
    if (changed !== undefined) return notDelivered(changed);
  }
  return attempt(job, log, held);
}

/**
 * Why a send this machine tried before gets no new attempt, as a start is checked again before a relaunch: "Trust"
 * refuses it now, or its text is not the one its earlier attempts logged. Its result stays as it is.
 */
function changedSince(job: Job, log: LaunchLog): string | undefined {
  const refused = untrusted(job);
  if (refused !== undefined) return `"Trust" refuses another attempt by the check ${refused.check}: ${refused.reason}`;
  const sha = messageSha256(mailboxText(job.request));
  return sendsOf(log).some(({ messageSha256: logged }) => logged !== sha) ? 'its text is not the text its earlier attempts logged, so it gets no new attempt' : undefined;
}

/** The check of "Trust" that refused a send, and why. */
type Untrusted = { check: 'thread' | 'relay'; reason: string };

/**
 * "Trust" for a send: a task ledger in this store, an archived one too, records its thread, as the task's own thread or
 * as the parent's thread its parent signal names. A relayed answer also names an active parent task and a live child
 * task whose parent line names that parent, goes to the child's thread, and is in the folder of the host that owns the
 * parent's record, which is the host in it.
 */
function untrusted({ context, request, host, tasks }: Job): Untrusted | undefined {
  const all = tasks();
  const repoOf = storedRepoOf(all);
  const recordsThread = (task: Task): boolean => task.ledger.location.thread === request.thread || parentSignal(context.store, task, repoOf)?.thread === request.thread;
  if (!all.some(recordsThread)) return { check: 'thread', reason: `no task ledger on ${host} records the thread ${request.thread}` };
  if (request.relay === undefined) return undefined;
  const { parent, child } = request.relay;
  const live = ({ repo, slug }: MailboxTask): Task | undefined => all.find((task) => task.place !== 'archive' && task.slug === slug && task.repoKeys.includes(repo));
  const [parentTask, childTask] = [live(parent), live(child)];
  const named = (task: MailboxTask): string => `${task.slug}@${task.repo}`;
  if (parentTask?.place !== 'active' || childTask === undefined || !namesAsParent(childTask, parentTask, all)) {
    return { check: 'relay', reason: `${named(parent)} is no active task with the child ${named(child)}` };
  }
  if (childTask.ledger.location.thread !== request.thread) return { check: 'relay', reason: `it goes to the thread ${request.thread}, which is not the thread of ${named(child)}` };
  const owner = parentTask.ledger.location.host;
  if (owner !== request.from.host) return { check: 'relay', reason: `it is in the folder of ${request.from.host}, but ${owner ?? 'no host'} owns the record of ${named(parent)}` };
  return undefined;
}

/** Whether the parent line of `child` names `parent`: by the main it gives, else as the task of its slug in the child's own repo. */
function namesAsParent(child: Task, parent: Task, all: Task[]): boolean {
  const line = child.ledger.location.parent;
  if (line?.slug !== parent.slug) return false;
  // The main is a path on the parent's machine, which may be another one, so only the store tells its repo.
  return line.main === undefined ? child.repoKeys.includes(keyOf(parent)) : inRepo(parent, line.main, storedRepoOf(all));
}

/** Whether the remote holds the outcome of attempt `number`, or a later attempt's result, which is pushed only over it. */
const isOnTip = (onTip: MailboxResult | undefined, number: number, { state }: SendOutcome): boolean =>
  onTip?.attempt !== undefined && (onTip.attempt > number || (onTip.attempt === number && onTip.state === state));

/**
 * Whether `onTip` is the claim of the next attempt that a claim push in doubt left: it names an attempt the log shows as
 * dropped, which never reached t3. The next attempt takes it over, so the store and the log count attempts alike.
 */
const isHeldClaim = (onTip: MailboxResult | undefined, count: number, sends: SendAttempt[]): boolean =>
  onTip?.state === 'sending' && onTip.attempt === count + 1 && sends.some(({ attempt, dropped }) => dropped === true && attempt === onTip.at);

/**
 * A new attempt: logged first, with the SHA-256 of its text, then claimed over no result or this machine's own failed
 * attempt before it, on a tip that still holds the request as it was read, unless it takes over `held`, a claim of its
 * number that sent nothing; then sent. Without a claim it sends nothing, and the attempt is dropped: t3 never ran for
 * it, whether or not a claim in doubt landed.
 */
function attempt(job: Job, log: LaunchLog, held: boolean): DeliveredSend {
  const text = mailboxText(job.request);
  // The time of an attempt names it in the log, so a new one never shares the time of one logged before it.
  const at = new Date(Math.max(runClock().now().getTime(), ...sendsOf(log).map(({ attempt: began }) => Date.parse(began) + 1))).toISOString();
  const number = log.recordSendAttempt(at, messageSha256(text));
  if (!held) {
    const claimed = claim(job.context, resultFor(job, 'sending', { at, attempt: number }), { request: job.request });
    if (claimed.kind !== 'claimed') {
      log.recordDropped(at, claimed.kind === 'unknown');
      return notDelivered(unclaimed(claimed));
    }
  }
  log.recordSending(at);
  const sent = job.t3.deliverMessage(job.request.thread, text);
  const outcome: SendOutcome =
    sent.kind === 'sent' ? { state: 'sent', ...(sent.delivery === undefined ? {} : { delivery: sent.delivery }) } : sent.kind === 'failed' ? { state: 'failed', error: sent.error } : { state: 'unknown', reason: sent.reason };
  log.recordSendOutcome(at, outcome);
  return publish(job, number, outcome, 'claim');
}

function unclaimed(claimed: Exclude<Claimed | Off | Unsupported, { kind: 'claimed' }>): string {
  switch (claimed.kind) {
    case 'taken':
      return `another result for it is on the remote${claimed.result === undefined ? '' : `, ${claimed.result.state}`}`;
    case 'released':
      return 'the remote no longer holds the failed attempt its claim takes over';
    case 'unknown':
      return `the push of its claim is in doubt, so nothing was sent, and the next delivery takes that claim over should it be on the remote: ${claimed.reason}`;
    case 'not-pushed':
    case 'withdrawn':
      return `its claim did not land: ${claimed.reason}`;
    default:
      return `the mailbox is ${claimed.kind}`;
  }
}

const notDelivered = (reason: string): DeliveredSend => ({ kind: 'not-delivered', reason });

const publication = ({ kind }: ReturnType<typeof pushResult>): Publication => (kind === 'pushed' || kind === 'unknown' || kind === 'taken' ? kind : 'not-pushed');

const pushed = (job: Job, state: ResultState, fields: Partial<MailboxResult>, over: Over): Publication =>
  publication(pushResult(job.context, resultFor(job, state, fields), over, over === 'claim' ? undefined : job.request));

/** Pushes `outcome` as the result of attempt `attempt`, over what `over` allows, and says what it is. */
function publish(job: Job, attempt: number, outcome: SendOutcome, over: Over): DeliveredSend {
  switch (outcome.state) {
    case 'sent': {
      const delivery = outcome.delivery === undefined ? {} : { delivery: outcome.delivery };
      return { kind: 'sent', ...delivery, published: pushed(job, 'sent', { attempt, ...delivery }, over) };
    }
    case 'failed':
      return { kind: 'failed', attempt, error: outcome.error, published: pushed(job, 'failed', { attempt, error: outcome.error }, over) };
    case 'unknown':
      return { kind: 'unknown', reason: outcome.reason, published: pushed(job, 'unknown', { attempt, reason: outcome.reason }, over) };
  }
}

/**
 * Pushes `state` over no result as the answer to the request as it was read, and says what it did with `answered`; a
 * remote that no longer holds that request takes no answer, and nothing was delivered.
 */
function answer(job: Job, state: 'expired' | 'denied', fields: Partial<MailboxResult>, answered: (published: Publication) => DeliveredSend): DeliveredSend {
  const written = pushResult(job.context, resultFor(job, state, fields), 'none', job.request);
  return written.kind === 'withdrawn' ? notDelivered(`${written.reason}, so it is not ${state}`) : answered(publication(written));
}

const expire = (job: Job, reason: string): DeliveredSend => answer(job, 'expired', { reason }, (published) => ({ kind: 'expired', reason, published }));

const deny = (job: Job, { check, reason }: Untrusted): DeliveredSend => answer(job, 'denied', { check, reason }, (published) => ({ kind: 'denied', check, reason, published }));

/** As long as an offer lives. */
const SEND_DEADLINE_MS = 60 * 60_000;

/**
 * `to` is the target host, and `thread` the thread there that gets `message`. `task` is the sending task, and
 * `messageId` the sender's id of this message, the same for each retry of it. `relay`, for a relayed answer, names the
 * parent task that answers and the child task that asked.
 */
export type SendRequestInput = { to: string; thread: string; message: string; task: MailboxTask; messageId: string; relay?: { parent: MailboxTask; child: MailboxTask } };

/**
 * `requested`: the request for another host landed on the remote, for that host's ledger serve. `here`: the request is
 * for this host, and `outcome` is what its delivery at once did. `tried`: the request is for this host, which tried it
 * before, so this call made no attempt; `outcome` is the one its log holds of the latest attempt that reached t3, none
 * while that attempt is in flight or when none did. On each of these three, `note` says so when the remote holds the
 * request in another text than the one logged, which is the one its target acts on. `refused`: no request is out, and
 * nothing was sent. `unknown`: a push failed but may have landed; nothing was sent, and a retry pushes the same request.
 * `pending`: another process on this machine holds the request.
 */
export type RequestedSend =
  | { kind: 'requested'; request: SendRequest; note?: string }
  | { kind: 'here'; request: SendRequest; outcome: DeliveredSend; note?: string }
  | { kind: 'tried'; request: SendRequest; outcome?: SendOutcome; note?: string }
  | { kind: 'refused'; reason: string }
  | { kind: 'unknown'; reason: string }
  | { kind: 'pending' }
  | Off
  | Unsupported;

/**
 * Writes the send request of `input` in this host's folder and pushes it (publishRequest), under its id's lock. A
 * request for this host is then delivered at once (deliverSend), which needs neither mailbox field nor ledger serve,
 * while its log holds no attempt: any later attempt is serve's, so with no serve the first is its only one (LLP 0004
 * "Lost messages"). One for another host needs the mailbox field on both host records. A retry of the same message has
 * the same id, and keeps the request that landed first, whatever text the retry gives.
 */
export function requestSend(context: Context, { to, thread, message, task, messageId, relay }: SendRequestInput, { t3 }: { t3: SendT3 }): RequestedSend {
  const host = context.store.host ?? fail('This machine has no valid host label, so it cannot request a send.');
  const now = runClock().now();
  const request: SendRequest = {
    version: 1,
    kind: 'send',
    id: sendRequestId(task, thread, messageId),
    from: { host, thread: runEnv().T3CODE_THREAD_ID || null },
    to,
    at: now.toISOString(),
    deadline: new Date(now.getTime() + SEND_DEADLINE_MS).toISOString(),
    thread,
    message,
    task,
    messageId,
    ...(relay === undefined ? {} : { relay }),
  };
  // Fails on a request no reader takes, before anything is logged for its id.
  requestJson(request);
  const none = noMailboxWriter(context);
  if (none !== undefined) return none;
  const done = withLaunchLog(context.paths.home, request.id, (log): RequestedSend => {
    const published = publishRequest(context, log, request, to === host ? [] : [host, to]);
    if (published.kind !== 'pushed') return published;
    const landed = published.request.kind === 'send' ? published.request : fail(`The request ${request.id} on the remote is no send request.`);
    const note = published.note === undefined ? {} : { note: published.note };
    if (landed.to !== host) return { kind: 'requested', request: landed, ...note };
    if (sendsOf(log).length === 0) return { kind: 'here', request: landed, outcome: deliverSend(context, landed, { t3 }), ...note };
    const outcome = sendsOf(log).filter(({ sending }) => sending).at(-1)?.outcome;
    return { kind: 'tried', request: landed, ...(outcome === undefined ? {} : { outcome }), ...note };
  });
  return done === 'busy' ? { kind: 'pending' } : done.value;
}
