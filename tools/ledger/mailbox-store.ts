// @ref LLP 0004 "Each machine starts its own threads": the mailbox records in git storage's clone, which is the mailbox.
import { lstatSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { cloneGit, commitChanges, committingGit, HOST_TRAILER, must, setUpClone, withCloneLock } from './clone.js';
import { fail, Failure } from './failure.js';
import { folderEntries, writeAtomic } from './files.js';
import { refuseLinkedFolder } from './git-store.js';
import {
  ackId,
  isClaim,
  mailboxOwner,
  MAX_SEND_ATTEMPTS,
  messageJson,
  messagePath,
  parseMessage,
  parseRequest,
  parseResult,
  requestJson,
  requestPath,
  resultJson,
  resultPath,
  type MailboxMessage,
  type MailboxProblem,
  type MailboxRequest,
  type MailboxResult,
} from './mailbox.js';
import { ownHosts, readMailboxWriters, readStorage } from './settings.js';
import { remoteTip, syncLedgers } from './sync.js';
import type { StoreContext } from './write.js';

/** A file or SQLite store, which has no mailbox: only git storage carries records to other machines. */
export type Unsupported = { kind: 'unsupported' };

/** The writers' switch is off, so nothing was written or pushed. */
export type Off = { kind: 'off' };

/** A file in a mailbox folder that holds no record its path allows, and why. */
export type Skipped = { file: string; problem: string };

export type Requests = { kind: 'read'; requests: MailboxRequest[]; skipped: Skipped[] };

/** `result` is absent when the target has written none, or none that can be read. */
export type ResultRead = { kind: 'read'; result?: MailboxResult; skipped: Skipped[] };

/** `message` is absent when the host has written none, or none that can be read. */
export type MessageRead = { kind: 'read'; message?: MailboxMessage; skipped: Skipped[] };

/** `not-pushed`: no push was tried, or the remote refused it; `unknown`: a push failed, and may have landed all the same. */
export type Published = { kind: 'pushed' } | { kind: 'not-pushed'; reason: string } | { kind: 'unknown'; reason: string };

/** `pushed` gives the request as the remote holds it, which is the one written first for its id. */
export type RequestPushed = { kind: 'pushed'; request: MailboxRequest } | { kind: 'not-pushed'; reason: string } | { kind: 'unknown'; reason: string };

/** `pushed` gives the message as the remote holds it, which is the one written first for its id. */
export type MessagePushed = { kind: 'pushed'; message: MailboxMessage } | { kind: 'not-pushed'; reason: string } | { kind: 'unknown'; reason: string };

/**
 * `taken`: another writer changed the result on the remote, to `result` when it can be read. `released`: the remote's tip
 * no longer holds what the claim is for, so nothing was pushed. Only `claimed` may act on the claim.
 */
export type Claimed = { kind: 'claimed' } | { kind: 'taken'; result?: MailboxResult } | { kind: 'released' } | { kind: 'not-pushed'; reason: string } | { kind: 'unknown'; reason: string };

/** As long as a start's reservation has for its push. */
const PUSH_MS = 15_000;

/** A claim or a request makes at most 3 attempts to push; a remote that other writers move on that often is left for later. */
const PUSH_ATTEMPTS = 3;

const hasMailbox = ({ paths }: StoreContext): boolean => readStorage(paths.home) === 'git';

function reading<T>(context: StoreContext, read: (clone: string) => T): T | Unsupported {
  return hasMailbox(context) ? read(setUpClone(context.paths)) : { kind: 'unsupported' };
}

/** Why this machine writes no mailbox record into its store, or undefined when it does. */
export function noMailboxWriter(context: StoreContext): Off | Unsupported | undefined {
  if (!hasMailbox(context)) return { kind: 'unsupported' };
  return readMailboxWriters(context.paths.home) ? undefined : { kind: 'off' };
}

function writing<T>(context: StoreContext, write: (clone: string) => T): T | Off | Unsupported {
  return noMailboxWriter(context) ?? write(setUpClone(context.paths));
}

const thisHost = ({ store }: StoreContext): string => store.host ?? fail('This machine has no valid host label, so it has no mailbox folder to write in.');

/** This machine's host label, when `writer` is it: a host writes only its own mailbox folders, as the pre-push check also holds. */
function ownFolder(context: StoreContext, writer: string, what: string): string {
  const host = thisHost(context);
  if (writer !== host) fail(`No ${what} was written in the mailbox folder of ${writer}: only ${writer} writes there, and this machine is ${host}.`);
  return host;
}

/** Fails when a folder on the way to `file`, a clone path, is a symbolic link. */
function refuseLinks(clone: string, file: string): void {
  const [folder, host] = file.split('/');
  for (const linked of [folder, `${folder}/${host}`]) refuseLinkedFolder(clone, linked, 'mailbox record', 'writes');
}

/** The record at `file`, a clone path, when it is one its path allows: of the writer whose folder it is in, under its own id. */
function recordAt<T extends { id: string }>(clone: string, file: string, parse: (text: string) => T | MailboxProblem, writerOf: (record: T) => string): T | MailboxProblem {
  const owner = mailboxOwner(file);
  if (owner === undefined) return { problem: 'its path is no mailbox record path' };
  const full = path.join(clone, file);
  if (!(lstatSync(full, { throwIfNoEntry: false })?.isFile() ?? false)) return { problem: 'it is no plain file' };
  let text: string;
  try {
    text = readFileSync(full, 'utf8');
  } catch (error) {
    return { problem: `it cannot be read: ${(error as Error).message}` };
  }
  const record = parse(text);
  if ('problem' in record) return record;
  if (`${record.id}.json` !== path.basename(file)) return { problem: `it holds the record ${record.id}, which its file name does not name` };
  const writer = writerOf(record);
  if (writer !== owner.host) return { problem: `it names ${writer} as its writer, but it is in the folder of ${owner.host}` };
  return record;
}

const isProblem = <T extends object>(read: T | MailboxProblem): read is MailboxProblem => 'problem' in read;

const sortedEntries = (folder: string): ReturnType<typeof folderEntries> => folderEntries(folder).sort((one, other) => (one.name < other.name ? -1 : one.name > other.name ? 1 : 0));

/** The requests that name `target`, across every requester's folder in the clone, as last pulled. */
export function requestsFor(context: StoreContext, target: string): Requests | Unsupported {
  return reading(context, (clone) => {
    const requests: MailboxRequest[] = [];
    const skipped: Skipped[] = [];
    for (const host of sortedEntries(path.join(clone, 'requests'))) {
      if (!host.isDirectory()) {
        skipped.push({ file: `requests/${host.name}`, problem: 'it is not in the folder of a host' });
        continue;
      }
      for (const { name } of sortedEntries(path.join(clone, 'requests', host.name))) {
        const file = `requests/${host.name}/${name}`;
        const read = recordAt(clone, file, parseRequest, (request) => request.from.host);
        if (isProblem(read)) skipped.push({ file, problem: read.problem });
        else if (read.to === target) requests.push(read);
      }
    }
    return { kind: 'read', requests, skipped };
  });
}

/** The result `target` wrote for the request `id`, in the clone as last pulled. */
export function resultOf(context: StoreContext, target: string, id: string): ResultRead | Unsupported {
  return reading(context, (clone): ResultRead => {
    const file = resultPath(target, id);
    if (lstatSync(path.join(clone, file), { throwIfNoEntry: false }) === undefined) return { kind: 'read', skipped: [] };
    const read = recordAt(clone, file, parseResult, (result) => result.host);
    return isProblem(read) ? { kind: 'read', skipped: [{ file, problem: read.problem }] } : { kind: 'read', result: read, skipped: [] };
  });
}

/** The message `host` wrote as `id`, in the clone as last pulled. */
export function messageOf(context: StoreContext, host: string, id: string): MessageRead | Unsupported {
  return reading(context, (clone): MessageRead => {
    const file = messagePath(host, id);
    if (lstatSync(path.join(clone, file), { throwIfNoEntry: false }) === undefined) return { kind: 'read', skipped: [] };
    const read = recordAt(clone, file, parseMessage, () => host);
    return isProblem(read) ? { kind: 'read', skipped: [{ file, problem: read.problem }] } : { kind: 'read', message: read, skipped: [] };
  });
}

const firstLine = (error: Failure): string => error.message.split('\n')[0];

/** Brings the clone up to date with the remote by `deadline`, as a start's reservation is pushed. */
function syncBy(context: StoreContext, deadline: number): void {
  try {
    syncLedgers(context.paths, () => {}, { daily: true, quiet: true, deadline });
  } catch (error) {
    // The record is on the remote, which is what counts: a sync that fails records why, and the next one catches up.
    if (!(error instanceof Failure)) throw error;
  }
}

/** The text of `file` in the commit `rev`; undefined where it holds none. A git call that fails throws, so a failure never reads as no record. */
function textAt(clone: string, rev: string, file: string): string | undefined {
  if (rev === '') return undefined;
  const listed = must(cloneGit(clone, ['ls-tree', '-z', '--name-only', rev, '--', file], { env: { GIT_LITERAL_PATHSPECS: '1' } }));
  return listed === '' ? undefined : must(cloneGit(clone, ['show', `${rev}:${file}`]));
}

const readResult = (text: string | undefined): MailboxResult | undefined => {
  const read = text === undefined ? undefined : parseResult(text);
  return read === undefined || isProblem(read) ? undefined : read;
};

const isOwnClaim = (text: string | undefined, { host, state, at, kind, attempt }: MailboxResult): boolean => {
  const read = readResult(text);
  return read !== undefined && read.host === host && read.state === state && read.at === at && (kind !== 'send' || read.attempt === attempt);
};

const isSendOutcome = ({ kind, state }: MailboxResult): boolean => kind === 'send' && (state === 'sent' || state === 'failed' || state === 'unknown');

/** The attempt a send's claim or outcome names: each names one, as a send is tried again only up to its last attempt. */
function sendAttempt({ state, attempt }: MailboxResult): number {
  if (attempt === undefined) return fail(`A send's ${state} result names its attempt.`);
  if (attempt > MAX_SEND_ATTEMPTS) return fail(`A send is tried at most ${MAX_SEND_ATTEMPTS} times, so no ${state} result names attempt ${attempt}.`);
  return attempt;
}

/**
 * What the claim `result` finds on the tip in `current`: `free` to push over, as no result is for a first claim, and
 * this host's own `failed` send of the attempt `retried` is for the attempt after it; `released` for such an attempt
 * where no result is, as what it re-claims is gone; else `taken`.
 */
function claimable(current: string | undefined, result: MailboxResult, retried: number | undefined): 'free' | 'taken' | 'released' {
  if (retried === undefined) return current === undefined ? 'free' : 'taken';
  if (current === undefined) return 'released';
  const read = readResult(current);
  return read?.id === result.id && read.host === result.host && read.kind === 'send' && read.state === 'failed' && read.attempt === retried ? 'free' : 'taken';
}

const taken = (text: string | undefined): { kind: 'taken'; result?: MailboxResult } => {
  const result = readResult(text);
  return { kind: 'taken', ...(result === undefined ? {} : { result }) };
};

/**
 * A commit on `tip` that changes `file` to `text` and nothing else, built in an index of its own, so neither HEAD, the
 * clone's index nor its files change.
 */
function commitOnTip(clone: string, { tip, file, text, host, deadline }: { tip: string; file: string; text: string; host: string; deadline: number }): string {
  const folder = mkdtempSync(path.join(tmpdir(), 'ledger-mailbox-'));
  try {
    const env = { GIT_INDEX_FILE: path.join(folder, 'index'), GIT_LITERAL_PATHSPECS: '1' };
    const git = (args: string[], input?: string): string => must(cloneGit(clone, args, { env, input, deadline })).trim();
    git(tip === '' ? ['read-tree', '--empty'] : ['read-tree', tip]);
    const blob = git(['hash-object', '-w', '--stdin'], text);
    git(['update-index', '--add', '--cacheinfo', `100644,${blob},${file}`]);
    const tree = git(['write-tree']);
    const parent = tip === '' ? [] : ['-p', tip];
    return must(committingGit(clone, ['commit-tree', tree, ...parent, '-m', `Update ${file}`, '-m', `${HOST_TRAILER}: ${host}`], deadline)).trim();
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** What a try makes of the record on the remote's tip: it is there already, push it, or stop with `stop`. */
type Verdict<T> = 'landed' | 'push' | { stop: T };

/** The text of a file of the remote's tip, by its absolute path in the clone; undefined where the tip holds none. */
export type TipReader = (file: string) => string | undefined;

/**
 * `landed` gives the text the remote holds for the record, and `replaced`, the text this push replaced there, none for a
 * record that was not there or that this push did not write.
 */
type OnTip<T> = { kind: 'landed'; text: string; replaced?: string } | { kind: 'stopped'; stop: T } | { kind: 'not-pushed'; reason: string } | { kind: 'unknown'; reason: string };

/**
 * Pushes `text` as `file` by `deadline`, as a commit on the remote's tip that changes nothing else, built away from HEAD
 * and pushed fast-forward only with no lock held: it lands as made or not at all, and nothing of it is in the clone
 * before it lands, so no other sync can push it meanwhile. `judge` reads the record on each tip first. A push that the
 * remote rejects because it moved is made again on the new tip, in at most 3 attempts in all. A push whose reply was
 * lost, which the remote holds under a later commit, is judged again on that commit, as another writer may have changed
 * the record since. `judge` may read other files of the same tip, which the push builds on. A remote with no branch
 * takes no record. Nothing throws for git: a failure before a push lands is `not-pushed`, and any once one landed is
 * `unknown`, as the remote holds a write of this record that may be the last.
 */
function pushOnTip<T>(context: StoreContext, clone: string, { file, text, host, deadline }: { file: string; text: string; host: string; deadline: number }, judge: (current: string | undefined, read: TipReader) => Verdict<T>): OnTip<T> {
  let [tried, landed] = [false, false];
  const notPushed = (reason: string): OnTip<T> => ({ kind: landed ? 'unknown' : 'not-pushed', reason });
  try {
    const remote = remoteTip(context.paths, deadline);
    let tip = remote.fetch();
    let pushedOver: string | undefined;
    for (let attempts = 0; ; attempts++) {
      // A branch gone once a push was tried may have taken that push before it went.
      if (tip === '') return tried ? { kind: 'unknown', reason: 'the remote branch is gone since a push of the record was tried' } : notPushed('the remote has no branch this clone pushes to');
      const current = textAt(clone, tip, file);
      const onThisTip = tip;
      const verdict = judge(current, (other) => textAt(clone, onThisTip, path.relative(clone, other)));
      if (verdict === 'landed') return { kind: 'landed', text: current ?? text, ...(pushedOver === undefined ? {} : { replaced: pushedOver }) };
      if (verdict !== 'push') return { kind: 'stopped', stop: verdict.stop };
      if (attempts === PUSH_ATTEMPTS) return notPushed(`other writers moved the remote on in all ${PUSH_ATTEMPTS} attempts to push ${file}`);
      const commit = commitOnTip(clone, { tip, file, text, host, deadline });
      tried = true;
      const pushed = remote.push(commit, tip);
      if (pushed.kind === 'pushed') pushedOver = current;
      if (pushed.kind === 'pushed' && pushed.tip === commit) return { kind: 'landed', text, ...(current === undefined ? {} : { replaced: current }) };
      if (pushed.kind === 'rejected') return notPushed(pushed.reason);
      if (pushed.kind === 'unknown') return { kind: 'unknown', reason: pushed.reason };
      landed ||= pushed.kind === 'pushed';
      tip = pushed.tip;
    }
  } catch (error) {
    if (!(error instanceof Failure)) throw error;
    // A push reports its own outcome; a read that fails after one landed cannot tell what the remote holds now.
    return notPushed(firstLine(error));
  }
}

/** The text of `file`, a clone path, in the clone's working tree; undefined where it holds no plain file. */
function workingText(clone: string, file: string): string | undefined {
  const full = path.join(clone, file);
  return lstatSync(full, { throwIfNoEntry: false })?.isFile() ? readFileSync(full, 'utf8') : undefined;
}

/**
 * Commits `text` as `file` here too, as the remote holds it or may: so a later change of the record rebases with no
 * conflict, also when no sync pulled it yet, and a later sync pushes it should it not be out. The rebase drops this
 * commit once the remote holds the same change. Only where both HEAD and the working tree hold `replaced`, the text the
 * push replaced, or no record when it replaced none: a pull or a write meanwhile may have brought in a later record,
 * which an older one must never replace. The lock wait ends by `deadline`.
 */
function keepInClone(context: StoreContext, clone: string, { file, text, replaced }: { file: string; text: string; replaced?: string }, deadline: number): void {
  try {
    withCloneLock(
      clone,
      () => {
        const [committed, written] = [textAt(clone, 'HEAD', file), workingText(clone, file)];
        if (committed !== replaced || written !== replaced) return;
        refuseLinks(clone, file);
        writeAtomic(path.join(clone, file), text);
        commitChanges(clone, { host: context.store.host, ownHosts: ownHosts(context.paths.home), deadline });
      },
      { waitMs: Math.max(0, deadline - Date.now()) },
    );
  } catch (error) {
    // The record is on the remote, or may be, which is what counts; the next sync pulls it.
    if (!(error instanceof Failure)) throw error;
  }
}

/**
 * Pushes the claim `result` as pushOnTip does, onto a tip with no result for its id, or for a send's next attempt, onto
 * this host's own `failed` result of the attempt before: this host's own claim there has landed, and any other result
 * there, final or a claim, is `taken`. With `holds`, the claim is pushed only onto a tip
 * whose files, as `holds` reads them, still hold what it claims, such as the reservation of a start; else it is
 * `released`, and nothing is pushed. A claim that landed is kept in the clone, which a sync then brings up to date, both
 * by the claim's deadline.
 */
export function claim(context: StoreContext, result: MailboxResult, holds?: (read: TipReader) => boolean): Claimed | Off | Unsupported {
  return writing(context, (clone): Claimed => {
    if (!isClaim(result.state)) fail(`A claim is a launching, sending or delivering result, not a ${result.state} one.`);
    const attempt = result.kind === 'send' ? sendAttempt(result) : undefined;
    const retried = attempt !== undefined && attempt > 1 ? attempt - 1 : undefined;
    const host = ownFolder(context, result.host, 'result');
    const file = resultPath(host, result.id);
    const deadline = Date.now() + PUSH_MS;
    const onTip = pushOnTip(context, clone, { file, text: resultJson(result), host, deadline }, (current, read): Verdict<{ taken: string | undefined } | 'released'> => {
      if (isOwnClaim(current, result)) return 'landed';
      const found = claimable(current, result, retried);
      if (found !== 'free') return { stop: found === 'released' ? 'released' : { taken: current } };
      return holds === undefined || holds(read) ? 'push' : { stop: 'released' };
    });
    if (onTip.kind === 'stopped') return onTip.stop === 'released' ? { kind: 'released' } : taken(onTip.stop.taken);
    if (onTip.kind !== 'landed') return onTip;
    keepInClone(context, clone, { file, text: onTip.text, replaced: onTip.replaced }, deadline);
    syncBy(context, deadline);
    return { kind: 'claimed' };
  });
}

/** Why no request of `host` for `id` can be written in the clone, as a folder on its way is a symbolic link; undefined when one can. */
export function linkedRequestFolder(context: StoreContext, host: string, id: string): string | undefined {
  try {
    refuseLinks(setUpClone(context.paths), requestPath(host, id));
    return undefined;
  } catch (error) {
    if (!(error instanceof Failure)) throw error;
    return firstLine(error);
  }
}

const readRequest = (text: string | undefined): MailboxRequest | undefined => {
  const read = text === undefined ? undefined : parseRequest(text);
  return read === undefined || isProblem(read) ? undefined : read;
};

/**
 * Pushes `request`, of this host, as pushOnTip does, so a request is in the clone only once it is on the remote. The
 * request this host pushed first for its id, as the clone or the remote holds it, is kept as it is, so a retry changes
 * nothing. A request that landed is kept in the clone.
 */
export function pushRequest(context: StoreContext, request: MailboxRequest): RequestPushed | Off | Unsupported {
  return writing(context, (clone): RequestPushed => {
    const host = ownFolder(context, request.from.host, 'request');
    const file = requestPath(host, request.id);
    refuseLinks(clone, file);
    const kept = recordAt(clone, file, parseRequest, (written) => written.from.host);
    const text = requestJson(isProblem(kept) ? request : kept);
    const deadline = Date.now() + PUSH_MS;
    const onTip = pushOnTip<RequestPushed>(context, clone, { file, text, host, deadline }, (current) => {
      const there = readRequest(current);
      if (there?.id !== request.id) return 'push';
      // As recordAt reads it, a request in this folder that names another writer is none of this host's, and is never taken.
      return there.from.host === host ? 'landed' : { stop: { kind: 'not-pushed', reason: `the remote holds a request ${request.id} in the folder of ${host} that names ${there.from.host} as its writer` } };
    });
    if (onTip.kind === 'landed') {
      keepInClone(context, clone, { file, text: onTip.text, replaced: onTip.replaced }, deadline);
      return { kind: 'pushed', request: readRequest(onTip.text) ?? fail(`The request ${request.id} on the remote cannot be read.`) };
    }
    return onTip.kind === 'stopped' ? onTip.stop : onTip;
  });
}

const readMessage = (text: string | undefined): MailboxMessage | undefined => {
  const read = text === undefined ? undefined : parseMessage(text);
  return read === undefined || isProblem(read) ? undefined : read;
};

/**
 * Pushes `message` into this host's own folder, as pushRequest pushes a request: the message this host pushed first for
 * its id, as the clone or the remote holds it, is kept as it is, so a retry changes nothing.
 */
export function pushMessage(context: StoreContext, message: MailboxMessage): MessagePushed | Off | Unsupported {
  return writing(context, (clone): MessagePushed => {
    const host = thisHost(context);
    const file = messagePath(host, message.id);
    refuseLinks(clone, file);
    const kept = recordAt(clone, file, parseMessage, () => host);
    const text = messageJson(isProblem(kept) ? message : kept);
    const deadline = Date.now() + PUSH_MS;
    const onTip = pushOnTip<never>(context, clone, { file, text, host, deadline }, (current) => (readMessage(current)?.id === message.id ? 'landed' : 'push'));
    if (onTip.kind === 'landed') {
      keepInClone(context, clone, { file, text: onTip.text, replaced: onTip.replaced }, deadline);
      return { kind: 'pushed', message: readMessage(onTip.text) ?? fail(`The message ${message.id} on the remote cannot be read.`) };
    }
    return onTip.kind === 'stopped' ? onTip.stop : onTip;
  });
}

/** Pushes the acknowledgement of the message `of` into this host's own folder, as pushMessage does: a second one changes nothing. */
export const acknowledgeMessage = (context: StoreContext, of: MailboxMessage): MessagePushed | Off | Unsupported =>
  pushMessage(context, { version: 1, id: ackId(of.id), kind: 'ack', task: of.task, parent: of.parent, of: of.id });

/**
 * What a result may replace on the remote: no result, this host's claim, or either. A final result is never replaced, and
 * a result whose writer expects no claim, as a refusal does, never hides one. A send's outcome replaces only the
 * `sending` claim of its own attempt.
 */
export type Over = 'none' | 'claim' | 'claim-or-none';

/** `taken`: the remote holds a result `over` does not allow replacing, `result` when it can be read. */
export type ResultPushed = Published | { kind: 'taken'; result?: MailboxResult };

function mayReplace(current: string | undefined, over: Over, result: MailboxResult): boolean {
  if (current === undefined) return over !== 'claim';
  const read = readResult(current);
  if (over === 'none' || read === undefined || read.host !== result.host || !isClaim(read.state)) return false;
  return !isSendOutcome(result) || (read.kind === 'send' && read.state === 'sending' && read.attempt === result.attempt);
}

/**
 * Pushes `result`, of this host and not a claim, as pushOnTip does, over what `over` allows the remote's tip to hold
 * for its id; the same result there has landed. A result that landed is kept in the clone, which a sync then brings up
 * to date, both within 15 s.
 */
export function pushResult(context: StoreContext, result: MailboxResult, over: Over): ResultPushed | Off | Unsupported {
  return writing(context, (clone): ResultPushed => {
    if (isClaim(result.state)) fail(`A ${result.state} result is pushed as a claim, which takes the result only when no other is there.`);
    if (isSendOutcome(result)) sendAttempt(result);
    const host = ownFolder(context, result.host, 'result');
    const file = resultPath(host, result.id);
    const text = resultJson(result);
    const deadline = Date.now() + PUSH_MS;
    const onTip = pushOnTip(context, clone, { file, text, host, deadline }, (current): Verdict<string | undefined> => {
      if (current === text) return 'landed';
      return mayReplace(current, over, result) ? 'push' : { stop: current };
    });
    if (onTip.kind === 'stopped') return taken(onTip.stop);
    if (onTip.kind !== 'landed') return onTip;
    keepInClone(context, clone, { file, text: onTip.text, replaced: onTip.replaced }, deadline);
    syncBy(context, deadline);
    return { kind: 'pushed' };
  });
}

/** `not-read`: the remote could not be read, so what it holds is not known. */
export type RemoteResult = { kind: 'read'; result?: MailboxResult; unreadable?: string } | { kind: 'not-read'; reason: string };

/**
 * The result `target` wrote for the request `id` on the remote's tip, fetched now: what a write of this host there
 * would be judged against, where the clone may be behind. `unreadable` says why a file there holds no result.
 */
export function remoteResultOf(context: StoreContext, target: string, id: string): RemoteResult | Unsupported {
  const looked = onRemoteTip(context, (read): Omit<RemoteResult & { kind: 'read' }, 'kind'> => {
    const text = read(path.join(setUpClone(context.paths), resultPath(target, id)));
    if (text === undefined) return {};
    const result = parseResult(text);
    if (isProblem(result)) return { unreadable: result.problem };
    return result.host === target && result.id === id ? { result } : { unreadable: `it holds the result ${result.id} of ${result.host}` };
  });
  return looked.kind === 'read' ? { kind: 'read', ...looked.value } : looked;
}

/** What `look` makes of the remote's tip, fetched now, as it reads the files there; `not-read` when git could not fetch or read it. */
export function onRemoteTip<T>(context: StoreContext, look: (read: TipReader) => T): { kind: 'read'; value: T } | { kind: 'not-read'; reason: string } | Unsupported {
  return reading(context, (clone) => {
    try {
      const tip = remoteTip(context.paths, Date.now() + PUSH_MS).fetch();
      return { kind: 'read' as const, value: look((file) => (tip === '' ? undefined : textAt(clone, tip, path.relative(clone, file)))) };
    } catch (error) {
      if (!(error instanceof Failure)) throw error;
      return { kind: 'not-read' as const, reason: firstLine(error) };
    }
  });
}
