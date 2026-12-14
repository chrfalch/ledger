// @ref LLP 0004 "At most once per start id" and "Sends": this machine's lock and launch log for each start or send id, outside git.
import { createHash } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fail } from './failure.js';
import { readFolderEntries } from './files.js';
import { LockWait, withLock, withLockIfFree } from './lock.js';
import { isMailboxId, isResultState, isSendId, isTime, MAX_SEND_ATTEMPTS, parseRequest, requestJson, type MailboxRequest, type MailboxTask, type ResultState } from './mailbox.js';
import { runClock } from './run-io.js';

/** The folder of this machine's locks and launch logs: outside git, so a rewrite of the store's history cannot make it forget an attempt. */
export const localMailboxFolder = (home: string): string => path.join(home, '.claude', 'ledger-mailbox');

const checkedId = (id: string): string => (isMailboxId(id) ? id : fail(`"${id}" is not a mailbox id, so it names no lock or launch log.`));

export const launchLogFile = (home: string, id: string): string => path.join(localMailboxFolder(home), `${checkedId(id)}.jsonl`);

/** The ids of this machine's launch logs. A folder that cannot be listed throws, so it is never taken for one that holds none. */
export const launchLogIds = (home: string): string[] =>
  readFolderEntries(localMailboxFolder(home)).flatMap((entry) => {
    const id = entry.name.slice(0, -'.jsonl'.length);
    return entry.isFile() && entry.name.endsWith('.jsonl') && isMailboxId(id) ? [id] : [];
  });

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

/** How a send attempt ended: `failed` only on an error that proves no delivery, `unknown` when it may have been delivered. */
export type SendOutcome = { state: 'sent'; delivery?: string } | { state: 'failed'; error: string } | { state: 'unknown'; reason: string };

/**
 * A send attempt, keyed by when it began, as a start attempt is. `number` counts only the attempts that reached t3, and
 * `messageSha256` is of the exact text it sends. `sending` is logged right before `t3 thread send` runs, so from then on
 * the attempt may have delivered; `dropped` that it never reached t3, and `claimInDoubt` that its claim may be on the
 * remote all the same.
 */
export type SendAttempt = { attempt: string; number: number; messageSha256: string; sending?: true; dropped?: true; claimInDoubt?: true; outcome?: SendOutcome };

/**
 * `requestPushTried`: a push of a request for the id was tried, so the remote may hold one, whatever that try returned.
 * A log holds either a start's `attempts` or a send's `sends`, which only a send's log has. `moveBegun`: when ledger task
 * move --request first began to move the task of a move request, which may then have moved whatever became of the run.
 */
export type LaunchHistory = { path?: LaunchPath; requestPushTried?: true; attempts: LaunchAttempt[]; sends?: SendAttempt[]; moveBegun?: string };

/** How a push of an id's request ended: `landed` on the remote, or `refused`, surely not pushed. A push in doubt logs neither. */
export type RequestPushOutcome = 'landed' | 'refused';

/**
 * The requester's removal of its own request from the remote: `begun` before it is pushed, `done` once it landed, and
 * `kept` when the remote holds another text for it, which this host then leaves be.
 */
export type RequestRemoval = 'begun' | 'done' | 'kept';

/**
 * The request logged for an id that goes by the mailbox, `text` byte for byte as it is pushed, and how its push ended.
 * It is logged before its first push, and never changes while a push of it may be out; once one landed, it is the text
 * the remote holds. Once `removal` is logged, it is never pushed again.
 */
export type LoggedRequest = { text: string; request: MailboxRequest; push?: RequestPushOutcome; removal?: RequestRemoval };

/**
 * LLP 0004 "Deadlines and reports": the one report of a request's outcome, or the one correction after an `expired`
 * report.
 */
export type ReportKind = 'report' | 'correction';

/**
 * How a report reached the operator: sent to the requesting thread, a note in the task's ledger, or a fallback record.
 */
export type ReportDelivery = 'sent' | 'note' | 'record';

/**
 * The way a report no send delivers was begun, before it is written: a note in its task's ledger, with its exact text,
 * or a record in this host's messages folder, also after a note that failed.
 */
export type ReportBegun = { by: 'note'; note: string } | { by: 'record' };

/**
 * A report, logged before it is delivered: the outcome, the thread a start opened, whether a final result gave it, its
 * text, the task it is about, none for a start that no task's block held, the send that delivers it where it goes to
 * the requesting thread, and when; then the way it was `begun` where no send delivers it, a record with the time it was
 * begun, which it is written with, and how it was `delivered`.
 */
export type LoggedReport = {
  outcome: ResultState;
  thread?: string;
  final: boolean;
  text: string;
  task: MailboxTask | null;
  send?: string;
  at: string;
  begun?: { by: 'note'; note: string } | { by: 'record'; at: string };
  delivered?: ReportDelivery;
};

/** What a send of this host delivers: the `kind` of the request `of`. */
export type ReportSend = { kind: ReportKind; of: string };

/**
 * The reports of a request of this host, and `recorded`: the thread a start reported `unknown` later launched, once it
 * was handled, and whether it was `written` on the task's start block.
 */
export type Reports = { report?: LoggedReport; correction?: LoggedReport; recorded?: { thread: string; written: boolean } };

type SendState = 'begun' | 'sending' | 'dropped' | SendOutcome['state'];

const stateOf = ({ outcome, dropped, sending }: SendAttempt): SendState => outcome?.state ?? (dropped ? 'dropped' : sending ? 'sending' : 'begun');

/** `reached`: the attempts that reached t3; `last`: the state of the last attempt, `begun` until it is sending or dropped. */
export type SendSummary = { reached: number; last: 'none' | SendState };

export function sendSummary({ sends = [] }: LaunchHistory): SendSummary {
  const last = sends.at(-1);
  return { reached: sends.filter(({ sending }) => sending).length, last: last === undefined ? 'none' : stateOf(last) };
}

/** The launch log of one id, as its lock's holder reads and writes it. Each write is on disk before it returns. */
export type LaunchLog = {
  read(): LaunchHistory;
  /** Records the path once: the same path again changes nothing, and another is refused. */
  recordPath(path: LaunchPath): void;
  /** Before a push of a request for an id that goes by the mailbox: a push that fails may have landed all the same. */
  recordRequestPushTried(): void;
  readRequest(): LoggedRequest | undefined;
  /**
   * Before a push of `request` for an id that goes by the mailbox: its text, so a push in doubt can be made again. The
   * same text again changes nothing; another is refused while a push of the one logged may be out.
   */
  recordRequest(request: MailboxRequest): void;
  /**
   * Once a tried push left `text` on the remote as the id's request: that it landed, with `text` as the id's request in
   * place of the one logged, should they differ, as the remote's is the one its target acts on. The same again changes
   * nothing.
   */
  recordRequestLanded(text: string): void;
  /** That the push of the logged request was surely not made; the same again changes nothing, and after a landing it is refused. */
  recordRequestRefused(): void;
  /**
   * Before and after this host removes its request from the remote: once begun, no request of the id is pushed again.
   * The same again changes nothing.
   */
  recordRequestRemoval(stage: RequestRemoval): void;
  readReports(): Reports;
  /** Logs `kind` before it is delivered: a report once, and a correction once, only after an `expired` report. */
  recordReport(kind: ReportKind, report: Omit<LoggedReport, 'at' | 'begun' | 'delivered'>): void;
  /**
   * Before a report no send delivers is written: a note, only as its first way, or a record, also after a note. Gives
   * the time it logged.
   */
  recordReportBegun(kind: ReportKind, begun: ReportBegun): string;
  /** Once `kind` reached the operator: `sent` only while no other way is begun, else the way begun. */
  recordReportDelivered(kind: ReportKind, by: ReportDelivery): void;
  /** Once a launched thread after an `unknown` report was handled, and whether it was written on the start block. */
  recordThreadRecorded(thread: string, written: boolean): void;
  /**
   * For a send that delivers a report, as the first entry of its log, before its request: which report. The same again
   * changes nothing.
   */
  recordReportSend(send: ReportSend): void;
  readReportSend(): ReportSend | undefined;
  /** When the newest entry was written; for a log with none intact, when its file was; undefined with no file. */
  lastWritten(): string | undefined;
  /** Removes the log, which forgets every attempt of the id: only for an id done with. */
  remove(): void;
  /** `target` is what a mailbox launch launches; an MCP launch logs none. */
  recordAttempt(attempt: string, target?: LaunchTarget): void;
  recordThread(attempt: string, thread: string, projectId?: string): void;
  /**
   * Only for an attempt t3 provably never ran for, so it holds no later launch back; `claimInDoubt` for a send whose
   * claim may have landed.
   */
  recordDropped(attempt: string, claimInDoubt?: boolean): void;
  /** Begins a send attempt of the text whose SHA-256 is `messageSha256`, and gives its number. */
  recordSendAttempt(attempt: string, messageSha256: string): number;
  recordSending(attempt: string): void;
  recordSendOutcome(attempt: string, outcome: SendOutcome): void;
  /** Right before ledger task move --request moves the task of the move request: no later run moves it again. */
  recordMoveBegun(): void;
};

type DroppedEntry = { attempt: string; dropped: true; claimInDoubt?: true; at: string };

type SendEntry = { attempt: string; number: number; messageSha256: string; at: string } | { attempt: string; sending: true; at: string } | { attempt: string; outcome: SendOutcome; at: string };

/** A request's text, how a push of it went, or both at once: the text the remote holds once a push landed. */
type RequestEntry =
  | { request: string; at: string }
  | { requestPush: 'tried' | RequestPushOutcome; at: string }
  | { request: string; requestPush: 'landed'; at: string }
  | { requestRemoval: RequestRemoval; at: string };

type ReportEntry =
  | { report: ReportKind; outcome: ResultState; thread?: string; final: boolean; text: string; task: MailboxTask | null; send?: string; at: string }
  | ({ reportBegun: ReportKind; at: string } & ReportBegun)
  | { reportDelivered: ReportKind; by: ReportDelivery; at: string }
  | { threadRecorded: string; written: boolean; at: string };

type ReportSendEntry = { delivers: ReportKind; of: string; at: string };

type Entry =
  | { path: LaunchPath; at: string }
  | RequestEntry
  | ReportEntry
  | ReportSendEntry
  | ({ attempt: string; at: string } & Partial<LaunchTarget>)
  | { attempt: string; thread: string; projectId?: string; at: string }
  | DroppedEntry
  | SendEntry
  | { moveBegun: true; at: string };

const isSendEntry = (entry: Entry): entry is SendEntry => 'number' in entry || 'sending' in entry || 'outcome' in entry;

const isSha256 = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

const isText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';

function outcomeOf(value: unknown): SendOutcome | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const { state, delivery, error, reason, ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length > 0) return undefined;
  if (state === 'sent' && error === undefined && reason === undefined) {
    if (delivery === undefined) return { state };
    return typeof delivery === 'string' && /^\S+$/.test(delivery) ? { state, delivery } : undefined;
  }
  if (state === 'failed' && delivery === undefined && reason === undefined) return isText(error) ? { state, error } : undefined;
  if (state === 'unknown' && delivery === undefined && error === undefined) return isText(reason) ? { state, reason } : undefined;
  return undefined;
}

/** The send entry of `attempt` with exactly one of `number`, `sending` and `outcome`, and nothing of a start's entries. */
function sendEntryOf(attempt: string, at: string, { number, sending, outcome, messageSha256: sha, root, thread, projectId, dropped }: Record<string, unknown>): SendEntry | undefined {
  if ([root, thread, projectId, dropped].some((field) => field !== undefined)) return undefined;
  if ([number, sending, outcome].filter((field) => field !== undefined).length !== 1) return undefined;
  if (number !== undefined) return typeof number === 'number' && Number.isInteger(number) && isSha256(sha) ? { attempt, number, messageSha256: sha, at } : undefined;
  if (sha !== undefined) return undefined;
  if (sending !== undefined) return sending === true ? { attempt, sending, at } : undefined;
  const read = outcomeOf(outcome);
  return read === undefined ? undefined : { attempt, outcome: read, at };
}

function entryOf(line: string): Entry | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const fields = value as Record<string, unknown>;
  const { path: way, requestPush, request, requestRemoval, attempt, thread, projectId, dropped, claimInDoubt, root, messageSha256: sha, at } = fields;
  if (!isTime(at)) return undefined;
  if (way !== undefined) return way === 'mailbox' || way === 'mcp' ? { path: way, at } : undefined;
  if (requestRemoval !== undefined) return requestRemoval === 'begun' || requestRemoval === 'done' || requestRemoval === 'kept' ? { requestRemoval, at } : undefined;
  if (request !== undefined || requestPush !== undefined) return requestEntryOf(request, requestPush, at);
  if (fields.delivers !== undefined) return isReportKind(fields.delivers) && isMailboxId(fields.of) ? { delivers: fields.delivers, of: fields.of, at } : undefined;
  if ([fields.report, fields.reportBegun, fields.reportDelivered, fields.threadRecorded].some((field) => field !== undefined)) return reportEntryOf(fields, at);
  if (fields.moveBegun !== undefined) return fields.moveBegun === true ? { moveBegun: true, at } : undefined;
  if (!isTime(attempt) || (thread !== undefined && dropped !== undefined)) return undefined;
  if (fields.number !== undefined || fields.sending !== undefined || fields.outcome !== undefined) return sendEntryOf(attempt, at, fields);
  if (dropped !== undefined) {
    if (dropped !== true || (claimInDoubt !== undefined && claimInDoubt !== true)) return undefined;
    return claimInDoubt === true ? { attempt, dropped, claimInDoubt, at } : { attempt, dropped, at };
  }
  if (thread === undefined) {
    // An attempt logged before attempts named their target has neither; a restart then launches nothing for it.
    if (root === undefined && sha === undefined) return { attempt, at };
    return typeof root === 'string' && root !== '' && typeof sha === 'string' && /^[0-9a-f]{64}$/.test(sha) ? { attempt, root, messageSha256: sha, at } : undefined;
  }
  if (typeof thread !== 'string' || thread === '') return undefined;
  if (projectId === undefined) return { attempt, thread, at };
  return typeof projectId === 'string' && projectId !== '' ? { attempt, thread, projectId, at } : undefined;
}

function requestEntryOf(request: unknown, requestPush: unknown, at: string): RequestEntry | undefined {
  if (request !== undefined && typeof request !== 'string') return undefined;
  if (requestPush === undefined) return request === undefined ? undefined : { request, at };
  if (requestPush !== 'tried' && requestPush !== 'landed' && requestPush !== 'refused') return undefined;
  if (request === undefined) return { requestPush, at };
  return requestPush === 'landed' ? { request, requestPush, at } : undefined;
}

const isReportKind = (value: unknown): value is ReportKind => value === 'report' || value === 'correction';

/** The task `value` names, a repo key and a slug, or null for none; undefined for anything else. */
function reportTaskOf(value: unknown): MailboxTask | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) return undefined;
  const { repo, slug } = value as Record<string, unknown>;
  return isText(repo) && isText(slug) ? { repo, slug } : undefined;
}

function reportEntryOf(fields: Record<string, unknown>, at: string): ReportEntry | undefined {
  const { report, outcome, thread, final, text, send, reportBegun, by, note, reportDelivered, threadRecorded, written } = fields;
  if (isReportKind(report)) {
    const task = reportTaskOf(fields.task);
    if (!isResultState(outcome) || typeof final !== 'boolean' || !isText(text) || task === undefined || (thread !== undefined && !isText(thread)) || (send !== undefined && !isSendId(send))) return undefined;
    return { report, outcome, ...(thread === undefined ? {} : { thread }), final, text, task, ...(send === undefined ? {} : { send }), at };
  }
  if (isReportKind(reportBegun)) {
    if (by === 'note') return isText(note) ? { reportBegun, by, note, at } : undefined;
    return by === 'record' && note === undefined ? { reportBegun, by, at } : undefined;
  }
  if (isReportKind(reportDelivered)) return by === 'sent' || by === 'note' || by === 'record' ? { reportDelivered, by, at } : undefined;
  return isText(threadRecorded) && typeof written === 'boolean' ? { threadRecorded, written, at } : undefined;
}

/**
 * What the log of `id` holds: its history, the request logged for it and its reports, the report it delivers for a
 * send that delivers one, and when its newest entry was written.
 */
type LogState = { id: string; history: LaunchHistory; request?: LoggedRequest; reports: Reports; reportSend?: ReportSend; newest?: string };

/** Adds `entry` to `state`; the reason it cannot follow the entries before it, if it cannot. */
function add(state: LogState, entry: Entry): string | undefined {
  const { history } = state;
  if ('path' in entry) {
    if (history.path !== undefined && history.path !== entry.path) return `the id goes by ${history.path}, so it cannot go by ${entry.path} too`;
    history.path = entry.path;
    return undefined;
  }
  if ('request' in entry || 'requestPush' in entry || 'requestRemoval' in entry) return addRequest(state, entry);
  if ('delivers' in entry) return addReportSend(state, entry);
  if ('report' in entry || 'reportBegun' in entry || 'reportDelivered' in entry || 'threadRecorded' in entry) return addReport(state, entry);
  if ('moveBegun' in entry) {
    history.moveBegun ??= entry.at;
    return undefined;
  }
  const sends = history.sends ?? [];
  if (isSendEntry(entry)) return history.attempts.length > 0 ? 'the log is of a start, so it takes no send entry' : addSend(history, entry);
  if ('dropped' in entry && sends.length > 0) return addSend(history, entry);
  if (sends.length > 0) return 'the log is of a send, so it takes no start entry';
  const logged = history.attempts.find(({ attempt }) => attempt === entry.attempt);
  if (!('thread' in entry) && !('dropped' in entry)) {
    if (logged !== undefined) return `the attempt of ${entry.attempt} is logged already`;
    history.attempts.push({ attempt: entry.attempt, ...('root' in entry && entry.root !== undefined ? { root: entry.root, messageSha256: entry.messageSha256 } : {}) });
    return undefined;
  }
  if (logged === undefined) return `no attempt of ${entry.attempt} is logged`;
  if (logged.thread !== undefined) return `the attempt of ${entry.attempt} has the thread ${logged.thread} already`;
  if (logged.dropped) return `the attempt of ${entry.attempt} was dropped`;
  if ('claimInDoubt' in entry) return `the attempt of ${entry.attempt} is a start's, which pushes no claim of its own`;
  if ('thread' in entry) Object.assign(logged, { thread: entry.thread }, entry.projectId === undefined ? {} : { projectId: entry.projectId });
  else logged.dropped = true;
  return undefined;
}

function addRequest(state: LogState, entry: RequestEntry): string | undefined {
  const { id, history, request: before } = state;
  if (history.path !== 'mailbox') return 'a request is pushed only for an id that goes by the mailbox';
  if ('requestRemoval' in entry) {
    if (before === undefined || !history.requestPushTried || before.push === 'refused') return `no push of a request of ${id} can be out, so there is none to remove`;
    if (entry.requestRemoval !== 'begun' && before.removal === undefined) return `no removal of the request of ${id} is logged as begun`;
    if (before.removal === 'done' || before.removal === 'kept') return `the removal of the request of ${id} is logged as ${before.removal} already`;
    before.removal = entry.requestRemoval;
    return undefined;
  }
  if (before?.removal !== undefined) return `a removal of the request of ${id} is logged, so it is never pushed again`;
  if ('request' in entry) {
    const request = parseRequest(entry.request);
    if ('problem' in request) return `the request cannot be read: ${request.problem}`;
    if (request.id !== id) return `the request ${request.id} is not of the id ${id}`;
    if ('requestPush' in entry) {
      if (!history.requestPushTried) return `no push of a request of ${id} is logged, so none can have landed`;
      if (before?.push === 'refused') return `the push of the request of ${id} is logged as refused already`;
      state.request = { text: entry.request, request, push: 'landed' };
      return undefined;
    }
    // With no try logged, nothing of the request logged can be out, so a new one replaces it.
    if (before !== undefined && before.text !== entry.request && before.push !== 'refused' && history.requestPushTried === true) return `the request of ${id} is logged already, and a push of it may be out`;
    // A refused push left nothing on the remote, so the request logged after it starts with no try.
    if (before?.push === 'refused') delete history.requestPushTried;
    state.request = { text: entry.request, request };
    return undefined;
  }
  if (entry.requestPush === 'tried') {
    history.requestPushTried = true;
    return undefined;
  }
  if (before === undefined || !history.requestPushTried) return `no push of a request of ${id} is logged, so it cannot have ${entry.requestPush === 'landed' ? 'landed' : 'been refused'}`;
  if (before.push !== undefined && before.push !== entry.requestPush) return `the push of the request of ${id} is logged as ${before.push} already`;
  before.push = entry.requestPush;
  return undefined;
}

/**
 * Adds a report's `entry` to `state`: a report once, a correction once after an `expired` report, each delivered once,
 * by a send only while no note or record of it is begun, else only the way begun.
 */
function addReport(state: LogState, entry: ReportEntry): string | undefined {
  const { id, request, reports } = state;
  if (request === undefined || request.push === 'refused' || state.history.requestPushTried !== true) return `no request of ${id} can be out, so it has no report`;
  if ('report' in entry) {
    if (reports[entry.report] !== undefined) return `the ${entry.report} of ${id} is logged already`;
    if (entry.report === 'correction' && reports.report?.outcome !== 'expired') return `only an expired report of ${id} is corrected`;
    const { report: _kind, ...logged } = entry;
    reports[entry.report] = logged;
    return undefined;
  }
  if ('reportBegun' in entry || 'reportDelivered' in entry) {
    const kind = 'reportBegun' in entry ? entry.reportBegun : entry.reportDelivered;
    const logged = reports[kind];
    if (logged === undefined) return `no ${kind} of ${id} is logged`;
    if (logged.delivered !== undefined) return `the ${kind} of ${id} was delivered already`;
    const begun = logged.begun?.by;
    if ('reportBegun' in entry) {
      if (begun === 'record' || (begun === 'note' && entry.by === 'note')) return `the ${kind} of ${id} is begun as a ${begun} already`;
      logged.begun = entry.by === 'note' ? { by: 'note', note: entry.note } : { by: 'record', at: entry.at };
      return undefined;
    }
    if (entry.by !== (begun ?? 'sent')) return `the ${kind} of ${id} is ${begun === undefined ? 'begun as no note or record' : `begun as a ${begun}`}, so it is not delivered as ${entry.by}`;
    logged.delivered = entry.by;
    return undefined;
  }
  if (reports.recorded !== undefined) return `the thread of ${id} was recorded already`;
  reports.recorded = { thread: entry.threadRecorded, written: entry.written };
  return undefined;
}

/**
 * Marks the log of a send as that of one that delivers a report: once, and before its request, so never a send logged
 * as another.
 */
function addReportSend(state: LogState, { delivers, of }: ReportSendEntry): string | undefined {
  const { id, reportSend, history, request } = state;
  if (reportSend !== undefined) return `the send ${id} delivers the ${reportSend.kind} of ${reportSend.of} already`;
  if (history.path !== undefined || request !== undefined) return `the send ${id} is logged already as one that delivers no report`;
  state.reportSend = { kind: delivers, of };
  return undefined;
}

/** Why no attempt may follow a send attempt in each state that holds the next one back. */
const HOLDS_BACK: Partial<Record<SendState, string>> = {
  begun: 'is not resolved',
  sending: 'reached t3 with no outcome logged, so it may have been delivered',
  sent: 'was sent',
  unknown: 'may have been delivered',
};

/** Adds a send's `entry` to `history` as `add` does: a send is tried again only after an outcome that proves no delivery. */
function addSend(history: LaunchHistory, entry: SendEntry | DroppedEntry): string | undefined {
  const sends = history.sends ?? [];
  const logged = sends.find(({ attempt }) => attempt === entry.attempt);
  if ('number' in entry) {
    if (logged !== undefined) return `the attempt of ${entry.attempt} is logged already`;
    const last = sends.at(-1);
    const heldBack = last === undefined ? undefined : HOLDS_BACK[stateOf(last)];
    if (last !== undefined && heldBack !== undefined) return `the send attempt of ${last.attempt} ${heldBack}, so no attempt follows it`;
    const { reached } = sendSummary(history);
    if (reached >= MAX_SEND_ATTEMPTS) return `all ${MAX_SEND_ATTEMPTS} attempts of the send reached t3`;
    if (entry.number !== reached + 1) return `the attempt of ${entry.attempt} is number ${entry.number}, but ${reached} attempts reached t3 before it`;
    history.sends = [...sends, { attempt: entry.attempt, number: entry.number, messageSha256: entry.messageSha256 }];
    return undefined;
  }
  if (logged === undefined) return `no send attempt of ${entry.attempt} is logged`;
  if (logged.dropped) return `the attempt of ${entry.attempt} was dropped`;
  if (logged.outcome !== undefined) return `the attempt of ${entry.attempt} has the outcome ${logged.outcome.state} already`;
  if ('dropped' in entry) {
    if (logged.sending) return `the attempt of ${entry.attempt} reached t3, so it was not dropped`;
    logged.dropped = true;
    if (entry.claimInDoubt) logged.claimInDoubt = true;
  } else if ('sending' in entry) {
    if (logged.sending) return `the attempt of ${entry.attempt} is sending already`;
    logged.sending = true;
  } else {
    if (!logged.sending) return `no sending of the attempt of ${entry.attempt} is logged, so it never reached t3`;
    logged.outcome = entry.outcome;
  }
  return undefined;
}

/** What the log of `id` holds, and the length in bytes of the entries that make it up. */
function readLog(file: string, id: string): { state: LogState; intact: number } {
  const bytes = existsSync(file) ? readFileSync(file) : Buffer.alloc(0);
  // Each entry is written with its newline last and is on disk before its write returns, so text after the last
  // newline is a write a crash cut short, which nothing acted on.
  const intact = bytes.lastIndexOf(0x0a) + 1;
  const state: LogState = { id, history: { attempts: [] }, reports: {} };
  bytes.subarray(0, intact).toString('utf8').split('\n').slice(0, -1).forEach((line, index) => {
    const entry = entryOf(line);
    const problem = entry === undefined ? 'it is not a log entry' : add(state, entry);
    if (entry !== undefined && (state.newest === undefined || Date.parse(entry.at) > Date.parse(state.newest))) state.newest = entry.at;
    if (problem !== undefined) {
      fail(
        !id.startsWith('send-')
          ? `Line ${index + 1} of the launch log ${file} cannot be read: ${problem}. No launch of this start goes on until the log is fixed or removed. ` +
              `Removing it forgets the start's attempts, so first check with \`t3 thread list\` that no thread whose first message names #start:${id} is running.`
          : `Line ${index + 1} of the send log ${file} cannot be read: ${problem}. No attempt of this send goes on until the log is fixed or removed. ` +
              `Removing it forgets the send's attempts, so first check that no thread holds a message whose last line is #mailbox:${id}.`,
      );
    }
  });
  return { state, intact };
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
  const current = (): { state: LogState; intact: number } => (isOpen() ? readLog(file, id) : fail(`The launch log ${file} was used once its lock was released.`));
  const write = (entry: Entry): void => {
    // A line its reader refuses would stop the id for the operator at the next read.
    if (entryOf(JSON.stringify(entry)) === undefined) fail(`Nothing was written to the launch log ${file}: ${JSON.stringify(entry)} is not a log entry.`);
    const { state, intact } = current();
    const problem = add(state, entry);
    if (problem !== undefined) fail(`Nothing was written to the launch log ${file}: ${problem}.`);
    append(file, intact, entry);
  };
  const at = (): string => runClock().now().toISOString();
  const history = (): LaunchHistory => current().state.history;
  const request = (): LoggedRequest | undefined => current().state.request;
  return {
    read: history,
    recordPath: (way) => {
      if (history().path !== way) write({ path: way, at: at() });
    },
    recordRequestPushTried: () => write({ requestPush: 'tried', at: at() }),
    readRequest: request,
    recordRequest: (written) => {
      const text = requestJson(written);
      const logged = request();
      if (logged?.text !== text || logged.push === 'refused') write({ request: text, at: at() });
    },
    recordRequestLanded: (text) => {
      const logged = request();
      if (logged?.text !== text) write({ request: text, requestPush: 'landed', at: at() });
      else if (logged.push !== 'landed') write({ requestPush: 'landed', at: at() });
    },
    recordRequestRefused: () => {
      if (request()?.push !== 'refused') write({ requestPush: 'refused', at: at() });
    },
    recordRequestRemoval: (stage) => {
      const removal = request()?.removal;
      if (removal !== stage && removal !== 'done' && removal !== 'kept') write({ requestRemoval: stage, at: at() });
    },
    readReports: () => current().state.reports,
    recordReport: (kind, { outcome, thread, final, text, task, send }) =>
      write({ report: kind, outcome, ...(thread === undefined ? {} : { thread }), final, text, task, ...(send === undefined ? {} : { send }), at: at() }),
    recordReportBegun: (kind, begun) => {
      const time = at();
      write({ reportBegun: kind, ...begun, at: time });
      return time;
    },
    recordReportDelivered: (kind, by) => write({ reportDelivered: kind, by, at: at() }),
    recordThreadRecorded: (thread, written) => write({ threadRecorded: thread, written, at: at() }),
    recordReportSend: ({ kind, of }) => {
      const marked = current().state.reportSend;
      if (marked?.kind !== kind || marked.of !== of) write({ delivers: kind, of, at: at() });
    },
    readReportSend: () => current().state.reportSend,
    lastWritten: () => current().state.newest ?? statSync(file, { throwIfNoEntry: false })?.mtime.toISOString(),
    remove: () => {
      // As every other use: only under the lock, and never a log the operator must look at first.
      current();
      rmSync(file, { force: true });
    },
    recordAttempt: (attempt, target) => write({ attempt, ...target, at: at() }),
    recordThread: (attempt, thread, projectId) => write({ attempt, thread, ...(projectId === undefined ? {} : { projectId }), at: at() }),
    recordDropped: (attempt, claimInDoubt = false) => write({ attempt, dropped: true, ...(claimInDoubt ? { claimInDoubt } : {}), at: at() }),
    recordSendAttempt: (attempt, messageSha256) => {
      const number = sendSummary(history()).reached + 1;
      write({ attempt, number, messageSha256, at: at() });
      return number;
    },
    recordSending: (attempt) => write({ attempt, sending: true, at: at() }),
    recordSendOutcome: (attempt, outcome) => write({ attempt, outcome, at: at() }),
    recordMoveBegun: () => write({ moveBegun: true, at: at() }),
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
 * it, or once `waitMs` passed with it held. The lock is kept for as long as its process runs, however long a launch
 * takes; one whose process is gone is taken over. `work` must be synchronous: the lock is released when it returns. With
 * `nested` false, a lock this process holds already is 'busy' too, for work that must not run inside another use of the log.
 */
export function withLaunchLog<T>(home: string, id: string, work: (log: LaunchLog) => T, { nested = true, waitMs }: { nested?: boolean; waitMs?: number } = {}): { value: T } | 'busy' {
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
  if (held.has(file)) return nested ? { value: run() } : 'busy';
  const target = path.join(localMailboxFolder(home), id);
  let began = false;
  const holding = (): T => {
    began = true;
    held.add(file);
    try {
      return run();
    } finally {
      held.delete(file);
    }
  };
  if (waitMs === undefined) return withLockIfFree(target, holding, { keepWhileRunning: true });
  try {
    return { value: withLock(target, holding, { waitMs, keepWhileRunning: true }) };
  } catch (error) {
    // A lock wait in `work` is its own failure, not this lock's.
    if (error instanceof LockWait && !began) return 'busy';
    throw error;
  }
}
