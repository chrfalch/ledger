// @ref LLP 0004 "Each machine starts its own threads" and "Messages to the parent": the records of the mailbox, their
// readers, and the writers' text of a request and a result.
import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import { fail } from './failure.js';
import { isReadableSlug, isRepoKeyShape } from './format.js';
import { runClock } from './run-io.js';
import { HOST_LABEL, isHostLabel } from './settings.js';

/** The store folders of the mailbox (LLP 0004 "Each machine starts its own threads"): each holds one folder per host, written only by that host. */
export const MAILBOX_FOLDERS = ['requests', 'results', 'messages'] as const;

export type MailboxFolder = (typeof MAILBOX_FOLDERS)[number];

/**
 * The id of a record, which names its file: one path segment that is never . or .., hidden, or read as an option. A
 * pattern that is both a JavaScript regular expression and a POSIX extended one, as the pre-push hook checks it too.
 */
export const MAILBOX_ID = '[A-Za-z0-9][A-Za-z0-9._-]*';

/** The clone path of a record, `<folder>/<writer host label>/<id>.json`, with the three as groups; for JavaScript and the hook alike. */
export const MAILBOX_PATH = `(${MAILBOX_FOLDERS.join('|')})/(${HOST_LABEL})/(${MAILBOX_ID})\\.json`;

const PATH = new RegExp(`^${MAILBOX_PATH}$`);

/** This machine's host label and its earlier ones, whose mailbox folders it writes; the pre-push hook is written for them. */
export type ThisHost = { host?: string; ownHosts?: ReadonlySet<string> };

/** A task by its repo key and slug. */
export type MailboxTask = { repo: string; slug: string };

export type RequestKind = 'start' | 'send' | 'move';

type RequestCommon = {
  version: 1;
  id: string;
  /** The requesting host, and its thread; null for a requester with no thread, such as a command in a terminal. */
  from: { host: string; thread: string | null };
  /** The target host. */
  to: string;
  at: string;
  deadline: string;
};

/** Where a target with no checkout of a repo clones it: from `url` into `folder`, in its repos folder. */
export type StartClone = { url: string; folder: string };

/** `root` is the project root on the target; `clone` is where the target clones a repo it has no checkout of. */
export type StartRequest = RequestCommon & { kind: 'start'; repo: string; message: string } & ({ root: string } | { clone: StartClone });

/** The project root a start launches in: its root, or the folder it clones into. */
export const startRoot = (request: StartRequest): string => ('root' in request ? request.root : request.clone.folder);

export type SendRequest = RequestCommon & {
  kind: 'send';
  thread: string;
  message: string;
  /** The sending task. */
  task: MailboxTask;
  messageId: string;
  /** For a relayed answer: the parent task that answers and the child task that asked. */
  relay?: { parent: MailboxTask; child: MailboxTask };
};

export type MoveRequest = RequestCommon & { kind: 'move'; task: MailboxTask; destination: string; operator: boolean };

export type MailboxRequest = StartRequest | SendRequest | MoveRequest;

export type ResultState =
  | 'launching'
  | 'launched'
  | 'sending'
  | 'sent'
  | 'delivering'
  | 'denied'
  | 'missing-project'
  | 'failed'
  | 'expired'
  | 'unknown'
  | 'moved'
  | 'unsynced'
  | 'refused';

/** The states a result of each kind can hold, as the LLP's table of results gives them. */
const STATES: Record<RequestKind, readonly ResultState[]> = {
  start: ['launching', 'launched', 'denied', 'missing-project', 'failed', 'expired', 'unknown'],
  send: ['sending', 'sent', 'denied', 'failed', 'expired', 'unknown'],
  move: ['delivering', 'denied', 'expired', 'unknown', 'moved', 'unsynced', 'refused'],
};

export type MailboxResult = {
  version: 1;
  /** The id of the request this answers. */
  id: string;
  kind: RequestKind;
  /** The target host, which writes the result. */
  host: string;
  at: string;
  state: ResultState;
  attempt?: number;
  thread?: string;
  project?: string;
  /** The check of "Trust" that refused a `denied` request. */
  check?: string;
  error?: string;
  reason?: string;
  /** How the thread took a `sent` send, such as `answered`: as the answer to the one question it waited on. */
  delivery?: string;
  /** The machine a move result's task moves to, as its request names it, so a waiter matches the outcome to its move. */
  destination?: string;
  /** Whether the operator asked for the move, as its request says; every move result carries it, and no other. */
  operator?: boolean;
};

export type MessageKind = 'wake' | 'question' | 'ack' | 'report';

/** A message of a child task to its parent, or the acknowledgement of one. */
export type ParentMessage = {
  version: 1;
  id: string;
  /** The sending task; an `ack` repeats the task and parent of the message it acknowledges. */
  task: MailboxTask;
  parent: MailboxTask;
} & ({ kind: 'wake' | 'question'; revision: string } | { kind: 'ack'; of: string; revision?: string });

/**
 * LLP 0004 "Not delivered": the outcome of a request of this host, kept as a record where neither its requesting thread
 * nor a ledger of this host took the report. `task` is the task the request is about; none for a start whose task no
 * longer holds its start id. `outcome` is the state reported, and `thread` the thread a launched start opened. `at` is
 * when this host began to write it, from which it is kept 30 days.
 */
export type ReportMessage = { version: 1; id: string; kind: 'report'; task?: MailboxTask; request: string; outcome: ResultState; thread?: string; text: string; at: string; operator?: boolean };

export type MailboxMessage = ParentMessage | ReportMessage;

/** Why a text is no record of its kind. */
export type MailboxProblem = { problem: string };

/** A send is tried at most this often; a `failed` send with fewer attempts is tried again. */
export const MAX_SEND_ATTEMPTS = 3;

/** Whether `state` is a claim, which the target takes before it acts. */
export const isClaim = (state: ResultState): boolean => state === 'launching' || state === 'sending' || state === 'delivering';

/** Whether no step follows `result`: any state but a claim, and a `failed` send only after its last attempt. */
export const isFinal = ({ kind, state, attempt }: MailboxResult): boolean =>
  !isClaim(state) && !(kind === 'send' && state === 'failed' && (attempt ?? 0) < MAX_SEND_ATTEMPTS);

/** With less than this left before a request's deadline, its target takes no claim. */
export const CLAIM_MARGIN_MS = 2 * 60_000;

/** How long `request` has left before its deadline, by the run's clock. */
export const timeLeft = ({ deadline }: MailboxRequest): number => Date.parse(deadline) - runClock().now().getTime();

/** Why the target takes no claim for `request`, when less than CLAIM_MARGIN_MS is left. */
export const tooLate = ({ deadline }: MailboxRequest): string => `less than ${CLAIM_MARGIN_MS / 60_000} minutes were left before its deadline, ${deadline}`;

/** The result `host`, the target, writes now for `request`; a move result names the destination and operator of its request. */
export const resultFor = ({ request, host }: { request: MailboxRequest; host: string }, state: ResultState, fields: Partial<MailboxResult> = {}): MailboxResult => ({
  version: 1,
  id: request.id,
  kind: request.kind,
  host,
  at: runClock().now().toISOString(),
  state,
  ...(request.kind === 'move' ? { destination: request.destination, operator: request.operator } : {}),
  ...fields,
});

/** The form of every id sendRequestId makes; the receiving prompt hook keeps a copy, so a typed line can never mark a real send. */
export const SEND_ID = 'send-[0-9a-f]{20}';

const SEND = new RegExp(`^${SEND_ID}$`);
export const isSendId = (value: unknown): value is string => typeof value === 'string' && SEND.test(value);

/** The id of a send: the same for a retry of one message, as the sender picks a new message id for each message. */
export const sendRequestId = (task: MailboxTask, thread: string, messageId: string): string =>
  `send-${createHash('sha256').update([task.repo, task.slug, thread, messageId].join('\n')).digest('hex').slice(0, 20)}`;

/**
 * The text a send delivers: its request's message byte for byte, then `#mailbox:<id>` as the last line, by which the
 * receiving prompt hook knows the request and drops a second delivery of it.
 */
export const mailboxText = ({ message, id }: Pick<SendRequest, 'message' | 'id'>): string => `${message}\n#mailbox:${id}`;

/** The form of every id newMoveId makes. */
export const MOVE_ID = 'move-[0-9a-f]{20}';

const MOVE = new RegExp(`^${MOVE_ID}$`);
export const isMoveId = (value: unknown): value is string => typeof value === 'string' && MOVE.test(value);

/** How long a move request lasts: as long as the hooks wait for ledger task move (LONG_TIMEOUT_MS of the T3 hooks). */
export const MOVE_DEADLINE_MS = 10 * 60_000;

/**
 * How much later than MOVE_DEADLINE_MS after its time a move request's deadline may be and still be read: slack for the
 * requester's clock, small against the wait of the hooks, so no request keeps its owner acting for long past it.
 */
export const CLOCK_SKEW_MS = 60_000;

/** A new id for each move request: a retried move is a new request, as the one before may have moved the task. */
export const newMoveId = (): string => `move-${randomBytes(10).toString('hex')}`;

/** The one line a move request delivers to the owner, whose prompt hook runs ledger task move for it. */
export const moveLine = (slug: string, key: string, id: string): string => `move ${slug}@${key} #move:${id}`;

const ID = new RegExp(`^${MAILBOX_ID}$`);
/** Whether `value` can be the id of a record, and so name a file: also of a start's lock and launch log on this machine. */
export const isMailboxId = (value: unknown): value is string => typeof value === 'string' && ID.test(value);
const isHost = (value: unknown): value is string => typeof value === 'string' && isHostLabel(value);
const isWord = (value: unknown): value is string => typeof value === 'string' && /^\S+$/.test(value);
const isText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';
export const isTime = (value: unknown): value is string => typeof value === 'string' && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value;
const isAbsolute = (value: unknown): value is string => typeof value === 'string' && path.isAbsolute(value);
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isFlag = (value: unknown): value is boolean => typeof value === 'boolean';
const isRepo = (value: unknown): value is string => typeof value === 'string' && isRepoKeyShape(value);
const isSlug = (value: unknown): value is string => typeof value === 'string' && isReadableSlug(value);

/** Thrown inside a parser only, and returned from it as a problem. */
class Broken extends Error {}

const need = <T>(value: unknown, is: (value: unknown) => value is T, what: string): T => {
  if (!is(value)) throw new Broken(what);
  return value;
};

const optional = <T>(value: unknown, is: (value: unknown) => value is T, what: string): T | undefined => (value === undefined ? undefined : need(value, is, what));

const taskOf = (value: unknown, what: string): MailboxTask => {
  const { repo, slug } = need(value, isObject, `${what} is no task`);
  return { repo: need(repo, isRepo, `${what} names no repo key`), slug: need(slug, isSlug, `${what} names no slug`) };
};

/** The record `read` builds from the JSON object of `text`, or why there is none. A field the record does not know is dropped, as a host record drops one. */
function parsed<T>(text: string, read: (value: Record<string, unknown>) => T): T | MailboxProblem {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { problem: 'it is no JSON' };
  }
  if (!isObject(value)) return { problem: 'it is no JSON object' };
  if (value.version !== 1) return { problem: 'it is not of version 1' };
  try {
    return read(value);
  } catch (error) {
    if (error instanceof Broken) return { problem: error.message };
    throw error;
  }
}

const isRequestKind = (value: unknown): value is RequestKind => value === 'start' || value === 'send' || value === 'move';

/** The request `text` holds, or why it holds none. */
export const parseRequest = (text: string): MailboxRequest | MailboxProblem =>
  parsed(text, (value): MailboxRequest => {
    const kind = need(value.kind, isRequestKind, '"kind" is no request kind');
    const from = need(value.from, isObject, '"from" is no requester');
    const common: RequestCommon = {
      version: 1,
      id: need(value.id, isMailboxId, '"id" is no record id'),
      from: { host: need(from.host, isHost, '"from.host" is no host label'), thread: from.thread === null ? null : need(from.thread, isWord, '"from.thread" is no thread id or null') },
      to: need(value.to, isHost, '"to" is no host label'),
      at: need(value.at, isTime, '"at" is no ISO time'),
      deadline: need(value.deadline, isTime, '"deadline" is no ISO time'),
    };
    if (kind === 'start') {
      const start = { ...common, kind, repo: need(value.repo, isRepo, '"repo" is no repo key'), message: need(value.message, isText, '"message" is empty') };
      if ((value.root === undefined) === (value.clone === undefined)) throw new Broken('a start names either "root" or "clone"');
      if (value.root !== undefined) return { ...start, root: need(value.root, isAbsolute, '"root" is no absolute path') };
      const clone = need(value.clone, isObject, '"clone" is no clone');
      return { ...start, clone: { url: need(clone.url, isWord, '"clone.url" is no URL'), folder: need(clone.folder, isAbsolute, '"clone.folder" is no absolute path') } };
    }
    if (kind === 'move') {
      // The owner's ledger task move takes only this form, so a request in another would be delivered for nothing.
      if (!isMoveId(common.id)) throw new Broken('"id" is no move id');
      if (Date.parse(common.deadline) - Date.parse(common.at) > MOVE_DEADLINE_MS + CLOCK_SKEW_MS) throw new Broken(`"deadline" is more than ${MOVE_DEADLINE_MS / 60_000} minutes after "at"`);
      return { ...common, kind, task: taskOf(value.task, '"task"'), destination: need(value.destination, isHost, '"destination" is no host label'), operator: need(value.operator, isFlag, '"operator" is no true or false') };
    }
    const relay = optional(value.relay, isObject, '"relay" is no relay');
    const send: SendRequest = {
      ...common,
      kind,
      thread: need(value.thread, isWord, '"thread" is no thread id'),
      message: need(value.message, isText, '"message" is empty'),
      task: taskOf(value.task, '"task"'),
      messageId: need(value.messageId, isMailboxId, '"messageId" is no record id'),
      ...(relay === undefined ? {} : { relay: { parent: taskOf(relay.parent, '"relay.parent"'), child: taskOf(relay.child, '"relay.child"') } }),
    };
    // So a retry of one message can only rewrite its own request.
    if (send.id !== sendRequestId(send.task, send.thread, send.messageId)) throw new Broken('"id" is not the id of its task, thread and message id');
    return send;
  });

export const isResultState = (value: unknown): value is ResultState => Object.values(STATES).some((states) => states.includes(value as ResultState));
const isAttempt = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 1;

/** The result `text` holds, or why it holds none. */
export const parseResult = (text: string): MailboxResult | MailboxProblem =>
  parsed(text, (value): MailboxResult => {
    const kind = need(value.kind, isRequestKind, '"kind" is no request kind');
    const state = need(value.state, isResultState, '"state" is no result state');
    if (!STATES[kind].includes(state)) throw new Broken(`a ${kind} result is never ${state}`);
    const attempt = optional(value.attempt, isAttempt, '"attempt" is no whole number from 1');
    const thread = state === 'launched' ? need(value.thread, isWord, 'a launched result names its thread') : optional(value.thread, isWord, '"thread" is no thread id');
    const project = optional(value.project, isWord, '"project" is no project id');
    const check = state === 'denied' ? need(value.check, isText, 'a denied result names its check') : optional(value.check, isText, '"check" is empty');
    const error = state === 'failed' ? need(value.error, isText, 'a failed result names its error') : optional(value.error, isText, '"error" is empty');
    const reason = state === 'refused' ? need(value.reason, isText, 'a refused result names its reason') : optional(value.reason, isText, '"reason" is empty');
    if (value.delivery !== undefined && state !== 'sent') throw new Broken('only a sent result names its delivery');
    const delivery = optional(value.delivery, isWord, '"delivery" is no word');
    const move = kind === 'move';
    if (!move && value.destination !== undefined) throw new Broken('only a move result names its destination');
    if (!move && value.operator !== undefined) throw new Broken('only a move result says whether the operator asked');
    // Only a request of a move id is read as a move request, so a move result of another id answers none.
    if (move && !isMoveId(value.id)) throw new Broken('"id" is no move id');
    const destination = move ? need(value.destination, isHost, 'a move result names its destination as a host label') : undefined;
    const operator = move ? need(value.operator, isFlag, 'a move result says whether the operator asked, as true or false') : undefined;
    return {
      version: 1,
      id: need(value.id, isMailboxId, '"id" is no record id'),
      kind,
      host: need(value.host, isHost, '"host" is no host label'),
      at: need(value.at, isTime, '"at" is no ISO time'),
      state,
      ...(attempt === undefined ? {} : { attempt }),
      ...(thread === undefined ? {} : { thread }),
      ...(project === undefined ? {} : { project }),
      ...(check === undefined ? {} : { check }),
      ...(error === undefined ? {} : { error }),
      ...(reason === undefined ? {} : { reason }),
      ...(delivery === undefined ? {} : { delivery }),
      ...(destination === undefined ? {} : { destination }),
      ...(operator === undefined ? {} : { operator }),
    };
  });

/** The text of `record` as the store keeps it: what its parser reads back from it, so no record is written that no reader takes. */
function recordText<T extends { id: string }>(record: T, parse: (text: string) => T | MailboxProblem, what: string): string {
  const read = parse(JSON.stringify(record));
  if ('problem' in read) return fail(`No ${what} ${JSON.stringify(record.id)} was written: ${read.problem}.`);
  return `${JSON.stringify(read, null, 2)}\n`;
}

export const requestJson = (request: MailboxRequest): string => recordText(request, parseRequest, 'request');

export const resultJson = (result: MailboxResult): string => recordText(result, parseResult, 'result');

/** The message `text` holds, or why it holds none. */
export const parseMessage = (text: string): MailboxMessage | MailboxProblem =>
  parsed(text, (value): MailboxMessage => {
    const id = need(value.id, isMailboxId, '"id" is no record id');
    const { kind } = value;
    if (kind === 'report') {
      const thread = optional(value.thread, isWord, '"thread" is no thread id');
      const operator = optional(value.operator, isFlag, '"operator" is no true or false');
      return {
        version: 1,
        id,
        kind,
        ...(value.task === undefined ? {} : { task: taskOf(value.task, '"task"') }),
        request: need(value.request, isMailboxId, '"request" is no record id'),
        outcome: need(value.outcome, isResultState, '"outcome" is no result state'),
        ...(thread === undefined ? {} : { thread }),
        text: need(value.text, isText, '"text" is empty'),
        at: need(value.at, isTime, '"at" is no ISO time'),
        ...(operator === undefined ? {} : { operator }),
      };
    }
    const common = { version: 1 as const, id, task: taskOf(value.task, '"task"'), parent: taskOf(value.parent, '"parent"') };
    if (kind === 'wake' || kind === 'question') return { ...common, kind, revision: need(value.revision, isWord, '"revision" is no store revision') };
    if (kind !== 'ack') throw new Broken('"kind" is no message kind');
    const revision = optional(value.revision, isWord, '"revision" is no store revision');
    return { ...common, kind, of: need(value.of, isMailboxId, '"of" is no record id'), ...(revision === undefined ? {} : { revision }) };
  });

export const messageJson = (message: MailboxMessage): string => recordText(message, parseMessage, 'message');

/** The id of the acknowledgement of the message `of`: the same each time, so a message acknowledged twice has one acknowledgement. */
export const ackId = (of: string): string => `ack-${of}`;

const recordPath =
  (folder: MailboxFolder) =>
  (host: string, id: string): string => {
    if (!isHost(host) || !isMailboxId(id)) throw new Error(`no mailbox path: ${JSON.stringify(host)} is no host label, or ${JSON.stringify(id)} no record id`);
    return `${folder}/${host}/${id}.json`;
  };

/** The clone path of a request of the requesting `host`. */
export const requestPath = recordPath('requests');

/** The clone path of a result of the target `host`. */
export const resultPath = recordPath('results');

/** The clone path of a message of the writing `host`. */
export const messagePath = recordPath('messages');

/** The folder and the writer host of a record at `file`, a clone path; undefined for any other path. */
export function mailboxOwner(file: string): { folder: MailboxFolder; host: string } | undefined {
  const match = PATH.exec(file);
  return match === null ? undefined : { folder: match[1] as MailboxFolder, host: match[2] };
}
