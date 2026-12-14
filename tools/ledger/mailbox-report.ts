// @ref LLP 0004 "Deadlines and reports": the requester's ledger serve reports the outcome of each request of this host
// once, corrects a late claim once, records a late thread, and removes its own requests once they are done with.
import { firstLine } from './failure.js';
import type { Start } from './format.js';
import { isClaim, isFinal, requestPath, resultPath, sendRequestId, type MailboxRequest, type MailboxResult, type MailboxTask, type ReportMessage, type ResultState } from './mailbox.js';
import { launchLogIds, withLaunchLog, type LaunchLog, type LoggedReport, type LoggedRequest, type ReportDelivery, type ReportKind } from './mailbox-local.js';
import { noMailboxWriter, pushMessage, remoteResults, removeRecord, type RemoteResult, type RemoteResults } from './mailbox-store.js';
import { addNoteTo } from './notes.js';
import { parseRecord } from './record.js';
import { requestSend, type SendT3 } from './send-request.js';
import { holdsTask, recordStartThread } from './start-reservation.js';
import { findTasks, keyOf, type Task } from './tasks.js';
import { otherMachineRecord, type Context } from './write.js';

/** After a request's deadline, one pull interval plus pushes, for a result to reach this host. */
export const REPORT_GRACE_MS = 3 * 60_000;

/** A report no final result gave keeps its request this long, so a claim that lands late still gets its correction. */
const UNSETTLED_KEPT_MS = 24 * 60 * 60_000;

/**
 * The message id of the send that delivers `kind` of the request `id`: the same on each try, so a retry reuses its send
 * request.
 */
const reportMessageId = (kind: ReportKind, id: string): string => `${kind}-${id}`;

/**
 * `tasks` reads the store's tasks once a run needs them, and `reread` makes the next call read them again, after a
 * write. `resultOf` reads a result from the one tip of the remote the run fetched.
 */
type Job = { context: Context; host: string; now: Date; t3: SendT3; tasks: () => Task[]; reread: () => void; resultOf: RemoteResults };

/**
 * One request of this host, as logged, with what its run of the watcher needs; `lines` takes each line as it is given,
 * so a later throw for the same id loses none.
 */
type Watched = Job & { log: LaunchLog; logged: LoggedRequest; request: MailboxRequest; lines: string[] };

/** A result as the run's tip holds it. */
type Seen = Extract<RemoteResult, { kind: 'read' }>;

/**
 * Reports, as of `now`, the outcome of each request this host logged and pushed, under its id's lock; an id whose lock
 * is held, also by this process, is left for the next call. A run fetches the remote once, and reads every result from
 * that tip. A request is reported once, at the earlier of a final result of its target and its deadline plus 3 minutes:
 * then a claim is `unknown`, a failed send with attempts left `failed`, and no result `expired`. A claim or a result
 * that follows one, found after an `expired` report, gets one correction, `unknown`, delivered only once the report
 * was. Each is logged with the task it is about before it is delivered, and delivered once: to the requesting thread by
 * a send on this host, which `t3` makes and ledger serve's pickup tries again; else, or once that send ended unsent or
 * its deadline plus 3 minutes passed without it, as a note in the task's ledger when this host owns it, and otherwise
 * as a record in this host's messages folder. A start reported `launched`, or reported `unknown` and launched later,
 * gets its thread on its task's start block while that block holds its start id. Once its reports are delivered, a
 * request is removed from the remote when a final result gave the last one or that one is over a day old, and for a
 * start once its block needs the result no longer; a report send once its report was delivered and no attempt of it
 * follows. Each is removed only from a tip whose result for it is the one the run read, and is never pushed again.
 * Gives a line for each thing it did and each failure, a line given for an id kept when a later step of it throws, and
 * goes on with the next id. Nothing while the writers are off.
 */
export function reportRequests(context: Context, now: Date, { t3 }: { t3: SendT3 }): string[] {
  const host = context.store.host;
  if (host === undefined || noMailboxWriter(context) !== undefined) return [];
  let ids: string[];
  try {
    ids = launchLogIds(context.paths.home);
  } catch (error) {
    return [`reported on no request, as the launch logs could not be listed: ${firstLine(error)}`];
  }
  let read: Task[] | undefined;
  const tip = tipOnce(context);
  const job: Job = { context, host, now, t3, tasks: () => (read ??= findTasks(context.store)), reread: () => (read = undefined), resultOf: tip.resultOf };
  const lines = ids.flatMap((id) => {
    const said: string[] = [];
    try {
      // A log this process holds is in use by the work that holds it.
      withLaunchLog(context.paths.home, id, (log) => watch(job, log, said), { nested: false });
    } catch (error) {
      said.push(`could not report on the request ${id}: ${firstLine(error)}`);
    }
    return said;
  });
  const failure = tip.failure();
  return failure === undefined ? lines : [...lines, `could not read the remote, so the reports that need it wait for the next run: ${failure}`];
}

/**
 * `resultOf` reads each result from one fetch of the remote's tip, made at the first read, as every write checks the
 * tip it lands on itself; `failure` says why that fetch failed, if it did.
 */
function tipOnce(context: Context): { resultOf: RemoteResults; failure: () => string | undefined } {
  let reader: RemoteResults | undefined;
  let failure: string | undefined;
  const resultOf: RemoteResults = (target, id) => {
    if (reader === undefined) {
      const tip = remoteResults(context);
      if (tip.kind === 'read') reader = tip.resultOf;
      else {
        const reason = tip.kind === 'not-read' ? tip.reason : 'the store has no mailbox';
        failure = reason;
        reader = () => ({ kind: 'not-read', reason });
      }
    }
    return reader(target, id);
  };
  return { resultOf, failure: () => failure };
}

function watch(job: Job, log: LaunchLog, lines: string[]): void {
  const { path, requestPushTried } = log.read();
  const logged = log.readRequest();
  // A request whose push was refused is not out, and its requester was told so; one removed, or kept in another
  // writer's text, is done with.
  if (path !== 'mailbox' || requestPushTried !== true || logged === undefined || logged.push === 'refused' || logged.removal === 'done' || logged.removal === 'kept') return;
  const { request } = logged;
  if (request.from.host !== job.host) return;
  const watched: Watched = { ...job, log, logged, request, lines };
  const marked = log.readReportSend();
  if (marked !== undefined) {
    const origin = withLaunchLog(job.context.paths.home, marked.of, (each) => each.readReports()[marked.kind]);
    if (origin === 'busy') return;
    // A send that took this log after a crash left only its mark carries no report, and is watched as any other.
    if (delivers(request, origin.value)) return removeReportSend(watched, origin.value);
  }
  const remote = job.resultOf(request.to, request.id);
  if (remote.kind === 'read') decide(watched, remote);
  deliverAll(watched);
  if (remote.kind !== 'read') return;
  // A removal begun before a restart goes on only once the result read now still allows it.
  recordThreadOf(watched, remote.result);
  removeOnceDone(watched, remote);
}

/** Whether `request` is the send that delivers `report`: the send it names, with its text as the message. */
const delivers = (request: MailboxRequest, report: LoggedReport | undefined): report is LoggedReport =>
  request.kind === 'send' && report?.send === request.id && report.text === request.message;

const isPastGrace = ({ deadline }: MailboxRequest, now: Date): boolean => now.getTime() >= Date.parse(deadline) + REPORT_GRACE_MS;

/**
 * Removes a report send, as removeOnceDone removes a request, once `report`, the report it delivers, is logged as
 * delivered, as a send, a note or a record, and no attempt of the send follows: its result is final, or its deadline
 * plus the grace passed.
 */
function removeReportSend(watched: Watched, report: LoggedReport): void {
  const { request, log, now } = watched;
  const remote = watched.resultOf(request.to, request.id);
  if (report.delivered === undefined || remote.kind !== 'read' || ((remote.result === undefined || !isFinal(remote.result)) && !isPastGrace(request, now))) return;
  log.recordRequestRemoval('begun');
  removeRequest(watched, remote, 'its report was delivered');
}

const what = ({ kind, id }: MailboxRequest): string => `the ${kind} request ${id}`;

/** Whether `result` shows that its target took a claim: one, or a result that only follows one. */
const tookClaim = ({ kind, state }: MailboxResult): boolean =>
  isClaim(state) || ['launched', 'sent', 'unknown', 'moved', 'unsynced', 'refused'].includes(state) || (kind === 'send' && state === 'failed');

/** The task of a report and, where its requesting thread can be sent it, the send that delivers `kind` of `request`. */
function addressed(request: MailboxRequest, kind: ReportKind, task: MailboxTask | null): Pick<LoggedReport, 'task' | 'send'> {
  const thread = request.from.thread;
  return thread === null || task === null ? { task } : { task, send: sendRequestId(task, thread, reportMessageId(kind, request.id)) };
}

/**
 * Logs the report the result on the remote makes due, if any: the report, with the task it is about as found now, or
 * the correction of an `expired` one, about the task its report logged. Every delivery after goes by that task.
 */
function decide(watched: Watched, { result, unreadable }: Seen): void {
  const { log, request, now } = watched;
  const { report, correction } = log.readReports();
  if (report === undefined) {
    const final = result !== undefined && isFinal(result);
    if (!final && !isPastGrace(request, now)) return;
    // At the grace, a claim, or a file that may hold one, may yet act: only no result at all expired.
    const outcome: ResultState = result === undefined ? (unreadable === undefined ? 'expired' : 'unknown') : isClaim(result.state) ? 'unknown' : result.state;
    const thread = final && result.state === 'launched' ? result.thread : undefined;
    const task = taskOf(watched) ?? null;
    log.recordReport('report', { outcome, ...(thread === undefined ? {} : { thread }), final, text: `Mailbox: ${outcomeText(request, task, outcome, result)}`, ...addressed(request, 'report', task) });
    return;
  }
  if (report.outcome === 'expired' && correction === undefined && result !== undefined && tookClaim(result)) {
    log.recordReport('correction', { outcome: 'unknown', final: false, text: `Mailbox: ${correctionText(request, report.task)}`, ...addressed(request, 'correction', report.task) });
  }
}

/** The task the request is about, as its report is decided: for a start, the one whose start block holds its id. */
function taskOf({ request, tasks }: Watched): MailboxTask | undefined {
  if (request.kind !== 'start') return request.task;
  const holding = tasks().filter(({ ledger }) => ledger.location.start?.id === request.id);
  const record = holding.find(({ place }) => place !== 'archive') ?? holding[0];
  return record === undefined ? undefined : { repo: keyOf(record), slug: record.slug };
}

/** The active or backlog record of `task`. */
const liveRecordOf = ({ tasks }: Watched, { repo, slug }: MailboxTask): Task | undefined =>
  tasks().find((each) => each.place !== 'archive' && each.slug === slug && each.repoKeys.includes(repo));

/** The block of the start `id` on `record`, while it holds that id. */
const blockOf = (record: Task | undefined, id: string): Start | undefined => {
  const start = record?.ledger.location.start;
  return start?.id === id ? start : undefined;
};

const oneLine = (text: string): string => text.trim().split(/\s+/).join(' ').replace(/\.$/, '');

function subject(request: MailboxRequest, task: MailboxTask | null): string {
  const named = task === null ? (request.kind === 'start' ? `a task of ${request.repo}` : '') : `${task.slug}@${task.repo}`;
  if (request.kind === 'send') return `${what(request)} of ${named} to thread ${request.thread} on ${request.to}`;
  return `${what(request)} for ${named} on ${request.to}`;
}

/** What a person decides once an outcome is unknown. */
const decideText = ({ kind }: MailboxRequest): string =>
  kind === 'start' ? 'decide in T3 whether a thread was opened' : kind === 'send' ? 'check in T3 whether the thread got the message' : 'check in T3 whether the move was delivered';

/** One sentence, after `Mailbox: `, a model and a person can read. */
function outcomeText(request: MailboxRequest, task: MailboxTask | null, outcome: ResultState, result: MailboxResult | undefined): string {
  const { to } = request;
  const about = subject(request, task);
  const told = (field: string | undefined): string => (field === undefined ? '' : `: ${oneLine(field)}`);
  switch (outcome) {
    case 'launched':
      return `${about} was launched in thread ${result?.thread ?? 'unknown'}.`;
    case 'sent':
      return `${about} was sent${result?.delivery === 'answered' ? ', as the answer to the question the thread waited on' : ''}.`;
    case 'expired':
      return `${about} expired: ${to} took no claim before its deadline.`;
    case 'unknown':
      return `${about} is unknown: ${to} may have acted on it, or not; ${decideText(request)}.`;
    case 'denied':
      return `${about} was denied by ${to}${told(result?.reason ?? result?.check)}.`;
    case 'missing-project':
      return `${about} found no checkout on ${to}${told(result?.reason)}.`;
    case 'failed':
      return `${about} failed on ${to}${told(result?.error)}.`;
    case 'moved':
      return `${about} moved it to ${result?.destination ?? (request.kind === 'move' ? request.destination : 'another machine')}.`;
    case 'unsynced':
      return `${about}: moved, waiting to sync; start again once it lands.`;
    case 'refused':
      return `${about} was refused on ${to}${told(result?.reason)}.`;
    default:
      return `${about} ended ${outcome} on ${to}${told(result?.reason)}.`;
  }
}

const correctionText = (request: MailboxRequest, task: MailboxTask | null): string =>
  `${subject(request, task)} was taken up after all, which corrects the earlier report that it expired: its outcome is unknown; ${decideText(request)}.`;

/** Delivers each logged report not delivered yet: the report first, and its correction only once the report was. */
function deliverAll(watched: Watched): void {
  const { report } = watched.log.readReports();
  if (report === undefined) return;
  if (report.delivered === undefined) deliver(watched, 'report', report);
  const { report: now, correction } = watched.log.readReports();
  if (now?.delivered !== undefined && correction !== undefined && correction.delivered === undefined) deliver(watched, 'correction', correction);
}

/**
 * Delivers `report` by a send to the requesting thread, where its report logged one: the result of that send is read
 * before any other way is taken. Else, or once that send will never go through, by fallBack; a way begun is finished as
 * begun, and no send is tried after it.
 */
function deliver(watched: Watched, kind: ReportKind, report: LoggedReport): void {
  const { request } = watched;
  const { task, send, begun } = report;
  const thread = request.from.thread;
  if (begun !== undefined) return fallBack(watched, kind, report);
  let why: string;
  if (thread === null) why = 'it names no requesting thread';
  else if (task === null || send === undefined) why = 'no task held its start id, so no send can name one';
  else {
    const sent = sendReport(watched, kind, report.text, task, thread, send);
    if (sent.kind === 'sent') return delivered(watched, kind, 'sent', `sent the ${kind} of ${what(request)} to thread ${thread}`);
    if (sent.kind === 'waiting') {
      if (sent.line !== undefined) watched.lines.push(sent.line);
      return;
    }
    why = sent.reason;
  }
  fallBack(watched, kind, report, why);
}

function delivered(watched: Watched, kind: ReportKind, by: ReportDelivery, line: string): void {
  watched.log.recordReportDelivered(kind, by);
  watched.lines.push(line);
}

const because = (why: string | undefined): string => (why === undefined ? '' : `, as ${why}`);

/**
 * Delivers `report` where no send does: as a note in the ledger of its task when this host owns that record, else as a
 * record in this host's messages folder. The way is logged as begun before it is written, so a restart finishes it that
 * way and takes no other: a note begun is written only while no ledger of the task holds it, as a crash may have come
 * right after its write. A note that cannot be written is kept as a record instead, with a line.
 */
function fallBack(watched: Watched, kind: ReportKind, report: LoggedReport, why?: string): void {
  const { log, request, lines } = watched;
  const { task, begun } = report;
  if (task !== null && begun?.by !== 'record') {
    const note = begun?.by === 'note' ? begun.note : `Mailbox report: ${report.text.replace(/^Mailbox: /, '')}`;
    const noted = (slug: string): void => delivered(watched, kind, 'note', `noted the ${kind} of ${what(request)} in the ledger of ${slug}${because(why)}`);
    const found = lookUp(() => ({ held: begun !== undefined && holdsNote(watched, task, note), record: liveRecordOf(watched, task) }));
    if (typeof found === 'string') lines.push(`could not look up the ledger of ${task.slug} for the ${kind} of ${what(request)}, so it is kept as a record: ${found}`);
    else if (found.held) return noted(task.slug);
    const record = typeof found === 'string' ? undefined : found.record;
    if (record !== undefined && ownsRecord(watched, record)) {
      if (begun === undefined) log.recordReportBegun(kind, { by: 'note', note });
      const failed = writeNote(watched, record, note);
      // A write that failed halfway may have written the note all the same.
      if (failed === undefined || lookUp(() => holdsNote(watched, task, note)) === true) return noted(record.slug);
      lines.push(`could not note the ${kind} of ${what(request)} in the ledger of ${record.slug}, so it is kept as a record: ${failed}`);
    }
  }
  keep(watched, kind, report, begun?.by === 'record' ? begun.at : log.recordReportBegun(kind, { by: 'record' }), why);
}

/**
 * `look` over the tasks of this host, or why it failed: a task folder that cannot be read must not keep a report from
 * its record, though a note begun may then show twice.
 */
function lookUp<T>(look: () => T): T | string {
  try {
    return look();
  } catch (error) {
    return firstLine(error);
  }
}

/**
 * Adds `note` to the ledger of `record`; why it could not, when that ledger is gone or anything stopped the write, as
 * the report goes to a record then.
 */
function writeNote(watched: Watched, record: Task, note: string): string | undefined {
  try {
    return addNoteTo(watched.context, record, note) ? undefined : `the ledger ${record.file} is gone`;
  } catch (error) {
    return firstLine(error);
  } finally {
    watched.reread();
  }
}

/** Whether a ledger of `task`, live or archived, holds `note` among its notes. */
const holdsNote = ({ context: { store }, tasks }: Watched, { repo, slug }: MailboxTask, note: string): boolean =>
  tasks().some((each) => each.slug === slug && each.repoKeys.includes(repo) && parseRecord(store[each.place].read(each.repo, each.name)?.text ?? '').notes.includes(note));

/**
 * Keeps `report` as a record in this host's messages folder, where it waits for a reader, with `at`, the time its
 * record was begun: a retry writes the same text, and tidy keeps it 30 days from then.
 */
function keep(watched: Watched, kind: ReportKind, report: LoggedReport, at: string, why?: string): void {
  const { request, host } = watched;
  const message: ReportMessage = {
    version: 1,
    id: reportMessageId(kind, request.id),
    kind: 'report',
    ...(report.task === null ? {} : { task: report.task }),
    request: request.id,
    outcome: report.outcome,
    ...(report.thread === undefined ? {} : { thread: report.thread }),
    text: report.text,
    at,
    ...(request.kind === 'move' ? { operator: request.operator } : {}),
  };
  const pushed = pushMessage(watched.context, message);
  if (pushed.kind === 'pushed') return delivered(watched, kind, 'record', `kept the ${kind} of ${what(request)} as messages/${host}/${message.id}.json${because(why)}`);
  watched.lines.push(`could not keep the ${kind} of ${what(request)} as a record, so the next run tries again: ${'reason' in pushed ? pushed.reason : `the mailbox is ${pushed.kind}`}`);
}

/** Whether this host may write the record of `task`: a backlog one, or an active one no other host owns. */
function ownsRecord({ context: { store } }: Watched, task: Task): boolean {
  if (task.place === 'backlog') return true;
  const text = task.place === 'active' ? store.active.read(task.repo, task.name)?.text : undefined;
  return text !== undefined && otherMachineRecord(store, task.name, text) === undefined;
}

/** `sent`: the report send went through. `waiting`: it may still. `unsent`: it never will, for `reason`. */
type SendState = { kind: 'sent' } | { kind: 'waiting'; line?: string } | { kind: 'unsent'; reason: string };

/**
 * Sends `text` to the requesting `thread` on this host as the send `send` (requestSend), once the send's own launch log
 * names it as the delivery of this report, before its request is ever pushed; a later run tries that same send request
 * again. A try that throws, or whose push is in doubt, is judged as any other by what the send's log and the run's tip
 * hold (sendState), so a send in doubt to its deadline is unsent then.
 */
function sendReport(watched: Watched, kind: ReportKind, text: string, task: MailboxTask, thread: string, send: string): SendState {
  const { context, host, t3, request } = watched;
  const marked = withLaunchLog(context.paths.home, send, (log) => {
    if (log.readReportSend() === undefined && log.read().path === undefined && log.readRequest() === undefined) log.recordReportSend({ kind, of: request.id });
    const of = log.readReportSend();
    return of?.kind === kind && of.of === request.id;
  });
  if (marked === 'busy') return { kind: 'waiting' };
  if (!marked.value) return { kind: 'unsent', reason: `the send ${send} is logged as another one` };
  let doubt: string | undefined;
  try {
    const requested = requestSend(context, { to: host, thread, message: text, task, messageId: reportMessageId(kind, request.id) }, { t3 });
    if (requested.kind === 'refused') return { kind: 'unsent', reason: `its send to thread ${thread} was refused: ${requested.reason}` };
    if (requested.kind === 'unknown') doubt = requested.reason;
  } catch (error) {
    doubt = firstLine(error);
  }
  return sendState(watched, kind, send, text, thread, doubt);
}

/**
 * What became of the report send `send`, by its own launch log and the run's tip: `sent` once an attempt of it went
 * through; `unsent` once a try that threw for `doubt` left no request in its log, so none is out, or once its log holds
 * one with another message than `text`, as a send that took its log after a crash wrote, or once its result is final
 * and not sent, or its deadline plus the grace passed, as no attempt follows then; else `waiting`, with a line where
 * `doubt` says why its push may be out, or not.
 */
function sendState(watched: Watched, kind: ReportKind, send: string, text: string, thread: string, doubt: string | undefined): SendState {
  const { context, host, now, request } = watched;
  const own = withLaunchLog(context.paths.home, send, (log) => ({ logged: log.readRequest()?.request, sent: (log.read().sends ?? []).some(({ outcome }) => outcome?.state === 'sent') }));
  if (own === 'busy') return { kind: 'waiting' };
  const { logged, sent } = own.value;
  const its = `its send to thread ${thread}`;
  // With no try of this run in doubt, a request not logged yet is another process's to write.
  if (logged === undefined) return doubt === undefined ? { kind: 'waiting' } : { kind: 'unsent', reason: `${its} was never written: ${doubt}` };
  if (logged.kind !== 'send' || logged.message !== text) return { kind: 'unsent', reason: `the send ${send} carries another message` };
  if (sent) return { kind: 'sent' };
  const remote = watched.resultOf(host, send);
  const result = remote.kind === 'read' ? remote.result : undefined;
  if (result?.state === 'sent') return { kind: 'sent' };
  if (result !== undefined && isFinal(result)) return { kind: 'unsent', reason: `${its} ended ${result.state}${result.error === undefined ? '' : `: ${oneLine(result.error)}`}` };
  if (isPastGrace(logged, now)) return { kind: 'unsent', reason: `${its} was not sent by its deadline, ${logged.deadline}` };
  return doubt === undefined ? { kind: 'waiting' } : { kind: 'waiting', line: `the send of the ${kind} of ${what(request)} may be on the remote, or not: ${doubt}` };
}

/**
 * Records the thread of a start reported `launched`, or reported `unknown` and launched since, on the start block of
 * the task its report logged, while that block holds its start id: a takeover with a new id, or a block that moved on,
 * is the operator's decision, and is left alone. A record another host owns is never written. Logged once handled, with
 * whether the block took the thread.
 */
function recordThreadOf(watched: Watched, result: MailboxResult | undefined): void {
  const { log, request, context, lines } = watched;
  const reports = log.readReports();
  const latest = reports.correction ?? reports.report;
  const reported = latest?.outcome === 'unknown' || latest?.outcome === 'launched';
  if (request.kind !== 'start' || result?.state !== 'launched' || result.thread === undefined || !reported || reports.recorded !== undefined) return;
  const { thread } = result;
  const launched = `${what(request)} launched thread ${thread}${latest.outcome === 'unknown' ? ' after it was reported unknown' : ''}`;
  const record = latest.task === null ? undefined : liveRecordOf(watched, latest.task);
  if (record === undefined || blockOf(record, request.id) === undefined) {
    log.recordThreadRecorded(thread, false);
    lines.push(`${launched}; no task's start block holds its id any more, so the thread is not recorded`);
    return;
  }
  if (!ownsRecord(watched, record)) {
    log.recordThreadRecorded(thread, false);
    lines.push(`${launched}; the record of ${record.slug} belongs to ${record.ledger.location.host ?? 'another host'}, so the thread is not recorded there`);
    return;
  }
  const written = recordStartThread(context, { repo: record.repo, slug: record.name }, request.id, thread);
  watched.reread();
  log.recordThreadRecorded(thread, written);
  lines.push(written ? `${launched}; recorded it on the start block of ${record.slug}` : `${launched}; the start block of ${record.slug} moved on as the thread was written, so it is not recorded`);
}

/**
 * Removes the request from the remote once every report of it was delivered, and either a final result gave the last
 * one or that one is over a day old; for a start, only once the start block of the task its report logged records the
 * outcome, a thread or a release, or no longer holds its id, as the target keeps its result while the request is there.
 */
function removeOnceDone(watched: Watched, seen: Seen): void {
  const { log, request, now } = watched;
  const { report, correction } = log.readReports();
  if (report?.delivered === undefined || (correction !== undefined && correction.delivered === undefined)) return;
  const last = correction ?? report;
  if (!last.final && now.getTime() - Date.parse(last.at) <= UNSETTLED_KEPT_MS) return;
  if (request.kind === 'start') {
    const block = blockOf(report.task === null ? undefined : liveRecordOf(watched, report.task), request.id);
    if (block !== undefined && block.thread === undefined && holdsTask(block, seen.result, now)) return;
  }
  log.recordRequestRemoval('begun');
  removeRequest(watched, seen, 'its outcome was reported');
}

/**
 * Removes the request, whose removal is logged as begun, so no push of it is made again: only from a tip whose result
 * for it is the one this run read, as one that landed since may need a correction or a thread first, which the next run
 * gives. Logs it done once it landed, or kept, once and for good, when the remote holds another text for it.
 */
function removeRequest({ context, host, log, logged, request, lines }: Watched, seen: Seen, why: string): void {
  const file = requestPath(host, request.id);
  const result = resultPath(request.to, request.id);
  const removed = removeRecord(context, { file, text: logged.text }, (_list, read) => (read(result) === seen.text ? undefined : 'the remote holds a result of it that this run did not read'));
  switch (removed.kind) {
    case 'removed':
      log.recordRequestRemoval('done');
      lines.push(`removed ${file}, as ${why}`, ...(removed.clone === undefined ? [] : [`the clone still holds ${file} until the next sync: ${removed.clone}`]));
      return;
    case 'kept':
      log.recordRequestRemoval('kept');
      lines.push(`kept ${file} for good: ${removed.reason}`);
      return;
    case 'held':
      lines.push(`left ${file} for the next run, as ${removed.reason}`);
      return;
    case 'not-pushed':
      lines.push(`could not remove ${file}, so the next run tries again: ${removed.reason}`);
      return;
    case 'unknown':
      lines.push(`${file} may be removed, or not, so the next run tries again: ${removed.reason}`);
  }
}
