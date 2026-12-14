// @ref LLP 0004 "Each machine starts its own threads": the mailbox records in git storage's clone, which is the mailbox.
import { lstatSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { cloneGit, commitChanges, committingGit, HOST_TRAILER, must, setUpClone, withCloneLock } from './clone.js';
import { fail, Failure } from './failure.js';
import { folderEntries, readFolderEntries, writeAtomic } from './files.js';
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
  type ParentMessage,
} from './mailbox.js';
import { mailboxWait, oldHosts, type OldHost } from './mailbox-rollout.js';
import { ownHosts, readMailboxWriters, readStorage } from './settings.js';
import { remoteTip, syncLedgers } from './sync.js';
import type { StoreContext } from './write.js';

/** A file or SQLite store, which has no mailbox: only git storage carries records to other machines. */
export type Unsupported = { kind: 'unsupported' };

/**
 * The writers are off, so nothing was written or pushed: by the `setting`, "mailboxWriters" false, or, without it, by the
 * `rollout`, which waits for each host in `waitsFor`, or for any host record at all when that is empty.
 */
export type Off = { kind: 'off'; cause: 'setting' } | { kind: 'off'; cause: 'rollout'; waitsFor: OldHost[] };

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

/** As RequestPushed, where `pushed` also gives the exact `text` the remote holds, and whether it held it `already`, so nothing was pushed. */
export type RequestLanded = { kind: 'pushed'; request: MailboxRequest; text: string; already: boolean } | { kind: 'not-pushed'; reason: string } | { kind: 'unknown'; reason: string };

/** `pushed` gives the message as the remote holds it, which is the one written first for its id. */
export type MessagePushed = { kind: 'pushed'; message: MailboxMessage } | { kind: 'not-pushed'; reason: string } | { kind: 'unknown'; reason: string };

/**
 * `taken`: another writer changed the result on the remote, to `result` when it can be read. `released`: the remote's tip
 * no longer holds what the claim is for, so nothing was pushed. `withdrawn`: the tip no longer holds the request the
 * claim serves as it was read, so nothing was pushed; a request there now is one a later pickup reads. Only `claimed`
 * may act on the claim.
 */
export type Claimed =
  | { kind: 'claimed' }
  | { kind: 'taken'; result?: MailboxResult }
  | { kind: 'released' }
  | { kind: 'withdrawn'; reason: string }
  | { kind: 'not-pushed'; reason: string }
  | { kind: 'unknown'; reason: string };

/** As long as a start's reservation has for its push. */
const PUSH_MS = 15_000;

/** A claim or a request makes at most 3 attempts to push; a remote that other writers move on that often is left for later. */
const PUSH_ATTEMPTS = 3;

export const hasMailbox = ({ paths }: StoreContext): boolean => readStorage(paths.home) === 'git';

function reading<T>(context: StoreContext, read: (clone: string) => T): T | Unsupported {
  return hasMailbox(context) ? read(setUpClone(context.paths)) : { kind: 'unsupported' };
}

/** Why this machine writes no mailbox record into its store, or undefined when it does. */
export function noMailboxWriter(context: StoreContext): Off | Unsupported | undefined {
  if (!hasMailbox(context)) return { kind: 'unsupported' };
  const writers = readMailboxWriters(context.paths.home);
  if (writers !== undefined) return writers ? undefined : { kind: 'off', cause: 'setting' };
  const records = context.store.hosts.list();
  const waitsFor = oldHosts(records);
  return records.length > 0 && waitsFor.length === 0 ? undefined : { kind: 'off', cause: 'rollout', waitsFor };
}

/** Why the writers are off, as a clause such as "No request was picked up: …" ends with. */
export const offReason = (off: Off): string => (off.cause === 'setting' ? '"mailboxWriters" is off' : mailboxWait(off.waitsFor));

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
  const read = recordAndText(clone, file, parse, writerOf);
  return isProblem(read) ? read : read.record;
}

/** As recordAt, with the text the record was read from. */
function recordAndText<T extends { id: string }>(clone: string, file: string, parse: (text: string) => T | MailboxProblem, writerOf: (record: T) => string): { record: T; text: string } | MailboxProblem {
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
  return { record, text };
}

const isProblem = <T extends object>(read: T | MailboxProblem): read is MailboxProblem => 'problem' in read;

const sortedEntries = (folder: string, list = folderEntries): ReturnType<typeof folderEntries> => list(folder).sort((one, other) => (one.name < other.name ? -1 : one.name > other.name ? 1 : 0));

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
 * A commit on `tip` that changes `file` to `text`, or removes it when `text` is undefined, and nothing else, built in an
 * index of its own, so neither HEAD, the clone's index nor its files change.
 */
function commitOnTip(clone: string, { tip, file, text, host, deadline }: { tip: string; file: string; text: string | undefined; host: string; deadline: number }): string {
  const folder = mkdtempSync(path.join(tmpdir(), 'ledger-mailbox-'));
  try {
    const env = { GIT_INDEX_FILE: path.join(folder, 'index'), GIT_LITERAL_PATHSPECS: '1' };
    const git = (args: string[], input?: string): string => must(cloneGit(clone, args, { env, input, deadline })).trim();
    git(tip === '' ? ['read-tree', '--empty'] : ['read-tree', tip]);
    if (text === undefined) git(['update-index', '--force-remove', '--', file]);
    else git(['update-index', '--add', '--cacheinfo', `100644,${git(['hash-object', '-w', '--stdin'], text)},${file}`]);
    const tree = git(['write-tree']);
    const parent = tip === '' ? [] : ['-p', tip];
    const subject = `${text === undefined ? 'Remove' : 'Update'} ${file}`;
    return must(committingGit(clone, ['commit-tree', tree, ...parent, '-m', subject, '-m', `${HOST_TRAILER}: ${host}`], deadline)).trim();
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** What a try makes of the record on the remote's tip: it is there already, push it, or stop with `stop`. */
type Verdict<T> = 'landed' | 'push' | { stop: T };

/** The text of a file of the remote's tip, by its absolute path in the clone; undefined where the tip holds none. */
export type TipReader = (file: string) => string | undefined;

/** The clone paths of the files under `folder`, a clone path, on the remote's tip. */
export type TipLister = (folder: string) => string[];

/**
 * `landed` gives the text the remote holds for the record, none once it is removed; `replaced`, the text this push
 * replaced there, none for a record that was not there or that this push did not write; and `wrote`, whether a push of
 * this call is what put it there. `stopped` says whether a push of the record had landed before `judge` stopped, under a
 * write of another writer since.
 */
type OnTip<T> =
  | { kind: 'landed'; text?: string; replaced?: string; wrote: boolean }
  | { kind: 'stopped'; stop: T; landed: boolean }
  | { kind: 'not-pushed'; reason: string }
  | { kind: 'unknown'; reason: string };

/**
 * Pushes `text` as `file` by `deadline`, or the removal of `file` when `text` is undefined, as a commit on the remote's
 * tip that changes nothing else, built away from HEAD and pushed fast-forward only with no lock held: it lands as made
 * or not at all, and nothing of it is in the clone before it lands, so no other sync can push it meanwhile. `judge`
 * reads the record on each tip first. A push that the remote rejects because it moved is made again on the new tip, in
 * at most 3 attempts in all. A push whose reply was lost, which the remote holds under a later commit, is judged again
 * on that commit, as another writer may have changed the record since. `judge` may read and list other files of the
 * same tip, which the push builds on. A remote with no branch takes no record. Nothing throws for git: a failure before
 * a push lands is `not-pushed`, and any once one landed is `unknown`, as the remote holds a write of this record that
 * may be the last.
 */
function pushOnTip<T>(
  context: StoreContext,
  clone: string,
  { file, text, host, deadline }: { file: string; text: string | undefined; host: string; deadline: number },
  judge: (current: string | undefined, read: TipReader, list: TipLister) => Verdict<T>,
): OnTip<T> {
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
      const verdict = judge(current, (other) => textAt(clone, onThisTip, path.relative(clone, other)), (folder) => filesAt(clone, onThisTip, folder));
      if (verdict === 'landed') return { kind: 'landed', text: current ?? text, wrote: landed, ...(pushedOver === undefined ? {} : { replaced: pushedOver }) };
      if (verdict !== 'push') return { kind: 'stopped', stop: verdict.stop, landed };
      if (attempts === PUSH_ATTEMPTS) return notPushed(`other writers moved the remote on in all ${PUSH_ATTEMPTS} attempts to push ${file}`);
      const commit = commitOnTip(clone, { tip, file, text, host, deadline });
      tried = true;
      const pushed = remote.push(commit, tip);
      if (pushed.kind === 'pushed') pushedOver = current;
      if (pushed.kind === 'pushed' && pushed.tip === commit) return { kind: 'landed', text, wrote: true, ...(current === undefined ? {} : { replaced: current }) };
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

/** The clone paths of the files under `folder`, a clone path, in the commit `rev`; a git call that fails throws, as textAt's does. */
function filesAt(clone: string, rev: string, folder: string): string[] {
  return must(cloneGit(clone, ['ls-tree', '-r', '-z', '--name-only', rev, '--', folder], { env: { GIT_LITERAL_PATHSPECS: '1' } }))
    .split('\0')
    .filter((file) => file !== '');
}

/** The text of `file`, a clone path, in the clone's working tree; undefined where it holds no plain file. */
function workingText(clone: string, file: string): string | undefined {
  const full = path.join(clone, file);
  return lstatSync(full, { throwIfNoEntry: false })?.isFile() ? readFileSync(full, 'utf8') : undefined;
}

/**
 * Commits `text` as `file` here too, or its removal when `text` is undefined, as the remote holds it or may: so a later
 * change of the record rebases with no conflict, also when no sync pulled it yet, and a later sync pushes it should it
 * not be out. The rebase drops this commit once the remote holds the same change. Only where both HEAD and the working
 * tree hold `replaced`, the text the push replaced, or no record when it replaced none: a pull or a write meanwhile may
 * have brought in a later record, which an older one must never replace. The lock wait ends by `deadline`. Gives why
 * the clone could not take it, should it fail; the next sync then pulls it.
 */
function keepInClone(context: StoreContext, clone: string, { file, text, replaced }: { file: string; text?: string; replaced?: string }, deadline: number): string | undefined {
  try {
    withCloneLock(
      clone,
      () => {
        const [committed, written] = [textAt(clone, 'HEAD', file), workingText(clone, file)];
        if (committed !== replaced || written !== replaced) return;
        refuseLinks(clone, file);
        if (text === undefined) rmSync(path.join(clone, file), { force: true });
        else writeAtomic(path.join(clone, file), text);
        commitChanges(clone, { host: context.store.host, ownHosts: ownHosts(context.paths.home), deadline });
      },
      { waitMs: Math.max(0, deadline - Date.now()) },
    );
    return undefined;
  } catch (error) {
    // The record is on the remote, or may be, which is what counts; the next sync pulls it.
    if (!(error instanceof Failure)) throw error;
    return firstLine(error);
  }
}

/** The request a claim serves, as its target read it, and what else the tip must hold for the claim, such as the reservation of a start. */
export type Serving = { request: MailboxRequest; holds?: (read: TipReader) => boolean };

/** Fails unless `request`, when there is one, is the request `result` is for. */
function checkRequestOf(result: MailboxResult, request: MailboxRequest | undefined): void {
  if (request !== undefined && (request.id !== result.id || request.kind !== result.kind)) fail(`A ${result.kind} result of ${result.id} is for no ${request.kind} request ${request.id}.`);
}

/** A write that stopped as its request was withdrawn: as pushOnTip holds, once a push of it had landed it is in doubt, never surely not made. */
const withdrawnOrUnknown = (landed: boolean, reason: string): { kind: 'withdrawn'; reason: string } | { kind: 'unknown'; reason: string } =>
  landed ? { kind: 'unknown', reason: `${reason}, but a push of it had landed before` } : { kind: 'withdrawn', reason };

/**
 * Pushes the claim `result` as pushOnTip does, onto a tip with no result for its id, or for a send's next attempt, onto
 * this host's own `failed` result of the attempt before: this host's own claim there has landed, and any other result
 * there, final or a claim, is `taken`. With `serving`, the claim is pushed only onto a tip that holds its request, in
 * its requester's folder, as the very request it was read as; else it is `withdrawn`, and nothing is pushed, or
 * `unknown` should a push of it have landed before. With `holds` as well, only onto a tip whose files, as `holds` reads
 * them, still hold what it claims; else it is `released`, and nothing is pushed. Every target passes the request it
 * serves, as its clone may still hold one the remote no longer does. A claim that landed is kept in the clone, which a
 * sync then brings up to date, both by the claim's deadline.
 */
export function claim(context: StoreContext, result: MailboxResult, serving?: Serving): Claimed | Off | Unsupported {
  return writing(context, (clone): Claimed => {
    if (!isClaim(result.state)) fail(`A claim is a launching, sending or delivering result, not a ${result.state} one.`);
    const served = serving?.request;
    checkRequestOf(result, served);
    const attempt = result.kind === 'send' ? sendAttempt(result) : undefined;
    const retried = attempt !== undefined && attempt > 1 ? attempt - 1 : undefined;
    const host = ownFolder(context, result.host, 'result');
    const file = resultPath(host, result.id);
    const deadline = Date.now() + PUSH_MS;
    type Stop = { taken: string | undefined } | { withdrawn: string } | 'released';
    const onTip = pushOnTip(context, clone, { file, text: resultJson(result), host, deadline }, (current, read): Verdict<Stop> => {
      if (isOwnClaim(current, result)) return 'landed';
      const withdrawn = served === undefined ? undefined : withdrawnFrom(clone, served, read);
      if (withdrawn !== undefined) return { stop: { withdrawn } };
      const found = claimable(current, result, retried);
      if (found !== 'free') return { stop: found === 'released' ? 'released' : { taken: current } };
      return serving?.holds === undefined || serving.holds(read) ? 'push' : { stop: 'released' };
    });
    if (onTip.kind === 'stopped') {
      const { stop } = onTip;
      if (stop === 'released') return { kind: 'released' };
      return 'withdrawn' in stop ? withdrawnOrUnknown(onTip.landed, stop.withdrawn) : taken(stop.taken);
    }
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

/** Why the tip `read` reads no longer holds `request` in its requester's folder as the very request it is; undefined while it does. */
function withdrawnFrom(clone: string, request: MailboxRequest, read: TipReader): string | undefined {
  const file = requestPath(request.from.host, request.id);
  const onTip = read(path.join(clone, file));
  if (onTip === undefined) return `the remote no longer holds the request ${file}`;
  // A target acts on a request as it reads it, so any bytes that read as the same request serve it alike.
  const there = readRequest(onTip);
  return there !== undefined && requestJson(there) === requestJson(request) ? undefined : `the remote holds another request at ${file} than the one read`;
}

/**
 * Why the remote's tip, fetched now, does not hold `request` in its requester's folder as the very request it was read
 * as, or cannot be read; undefined while it holds it.
 */
export function withdrawnRequest(context: StoreContext, request: MailboxRequest): string | undefined {
  const looked = onRemoteTip(context, (read) => withdrawnFrom(setUpClone(context.paths), request, read));
  if (looked.kind === 'read') return looked.value;
  return looked.kind === 'not-read' ? `the remote could not be read: ${looked.reason}` : 'the store has no mailbox';
}

/** As landRequest, with `request` in the text its writer writes, for a caller that needs only the request the remote holds. */
export function pushRequest(context: StoreContext, request: MailboxRequest): RequestPushed | Off | Unsupported {
  const landed = landRequest(context, requestJson(request));
  return landed.kind === 'pushed' ? { kind: 'pushed', request: landed.request } : landed;
}

/**
 * Pushes `text`, a request of this host, byte for byte, as pushOnTip does, so a request is in the clone only once it is
 * on the remote. A request of this host that the remote holds for its id is kept as it is, so a retry changes nothing.
 * The clone's never stands in for `text`, as it may be one the remote no longer holds. A request that landed is kept in
 * the clone, and given with the bytes the remote holds it as. Once a push of it landed, a request of another writer
 * found in its place is `unknown`, never `not-pushed`.
 */
export function landRequest(context: StoreContext, text: string): RequestLanded | Off | Unsupported {
  return writing(context, (clone): RequestLanded => {
    const request = parseRequest(text);
    if (isProblem(request)) fail(`No request was pushed, as its text cannot be read: ${request.problem}.`);
    const host = ownFolder(context, request.from.host, 'request');
    const file = requestPath(host, request.id);
    refuseLinks(clone, file);
    const deadline = Date.now() + PUSH_MS;
    const onTip = pushOnTip<string>(context, clone, { file, text, host, deadline }, (current) => {
      const there = readRequest(current);
      if (there?.id !== request.id) return 'push';
      // As recordAt reads it, a request in this folder that names another writer is none of this host's, and is never taken.
      return there.from.host === host ? 'landed' : { stop: `the remote holds a request ${request.id} in the folder of ${host} that names ${there.from.host} as its writer` };
    });
    if (onTip.kind === 'stopped') return onTip.landed ? { kind: 'unknown', reason: `${onTip.stop}, but a push of it had landed before` } : { kind: 'not-pushed', reason: onTip.stop };
    if (onTip.kind !== 'landed') return onTip;
    keepInClone(context, clone, { file, text: onTip.text, replaced: onTip.replaced }, deadline);
    const held = onTip.text ?? text;
    return { kind: 'pushed', request: readRequest(held) ?? fail(`The request ${request.id} on the remote cannot be read.`), text: held, already: !onTip.wrote };
  });
}

const readMessage = (text: string | undefined): MailboxMessage | undefined => {
  const read = text === undefined ? undefined : parseMessage(text);
  return read === undefined || isProblem(read) ? undefined : read;
};

/**
 * Pushes `message` into this host's own folder, as pushOnTip does, so a message is in the clone only once it is on the
 * remote. The first message of its id wins: one the clone holds is pushed in place of `message`, and one the remote
 * holds has landed as it is, so a retry changes nothing.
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
export const acknowledgeMessage = (context: StoreContext, of: ParentMessage): MessagePushed | Off | Unsupported =>
  pushMessage(context, { version: 1, id: ackId(of.id), kind: 'ack', task: of.task, parent: of.parent, of: of.id });

/**
 * What a result may replace on the remote: no result, this host's claim, or either; or only the one claim `claim`, for a
 * writer that acts on that claim and no other. A final result is never replaced, and a result whose writer expects no
 * claim, as a refusal does, never hides one. A send's outcome replaces only the `sending` claim of its own attempt.
 */
export type Over = 'none' | 'claim' | 'claim-or-none' | { claim: MailboxResult };

/**
 * `taken`: the remote holds a result `over` does not allow replacing, `result` when it can be read. `withdrawn`: the
 * remote no longer holds the request the result answers as it was read, so nothing was pushed.
 */
export type ResultPushed = Published | { kind: 'taken'; result?: MailboxResult } | { kind: 'withdrawn'; reason: string };

/** Whether `text` holds `claim`, a claim of this host's, whatever the text's layout. */
const holdsClaim = (text: string | undefined, claim: MailboxResult): boolean => {
  const read = readResult(text);
  return read !== undefined && isClaim(read.state) && resultJson(read) === resultJson(claim);
};

function mayReplace(current: string | undefined, over: Over, result: MailboxResult): boolean {
  if (typeof over === 'object') return over.claim.host === result.host && holdsClaim(current, over.claim);
  if (current === undefined) return over !== 'claim';
  const read = readResult(current);
  if (over === 'none' || read === undefined || read.host !== result.host || !isClaim(read.state)) return false;
  return !isSendOutcome(result) || (read.kind === 'send' && read.state === 'sending' && read.attempt === result.attempt);
}

/**
 * Pushes `result`, of this host and not a claim, as pushOnTip does, over what `over` allows the remote's tip to hold
 * for its id; the same result there has landed. With `answering`, the request it answers as its target read it, it is
 * pushed only onto a tip that holds that request, in its requester's folder; else it is `withdrawn`, and nothing is
 * pushed, or `unknown` should a push of it have landed before. For `claim-or-none`, that holds only where the tip has
 * no result for it. Every target passes it for a result that may go over no result, as its clone may still hold a
 * request and a result the remote no longer does. A result that landed is kept in the clone, which a sync then brings
 * up to date, both within 15 s.
 */
export function pushResult(context: StoreContext, result: MailboxResult, over: Over, answering?: MailboxRequest): ResultPushed | Off | Unsupported {
  return writing(context, (clone): ResultPushed => {
    if (isClaim(result.state)) fail(`A ${result.state} result is pushed as a claim, which takes the result only when no other is there.`);
    if (isSendOutcome(result)) sendAttempt(result);
    checkRequestOf(result, answering);
    const host = ownFolder(context, result.host, 'result');
    const file = resultPath(host, result.id);
    const text = resultJson(result);
    const deadline = Date.now() + PUSH_MS;
    type Stop = { taken: string | undefined } | { withdrawn: string };
    const onTip = pushOnTip(context, clone, { file, text, host, deadline }, (current, read): Verdict<Stop> => {
      if (current === text) return 'landed';
      // Over this host's own claim, an outcome records what an attempt began, whatever became of its request since.
      const checked = answering !== undefined && (over !== 'claim-or-none' || current === undefined);
      const withdrawn = checked ? withdrawnFrom(clone, answering, read) : undefined;
      if (withdrawn !== undefined) return { stop: { withdrawn } };
      return mayReplace(current, over, result) ? 'push' : { stop: { taken: current } };
    });
    if (onTip.kind === 'stopped') return 'withdrawn' in onTip.stop ? withdrawnOrUnknown(onTip.landed, onTip.stop.withdrawn) : taken(onTip.stop.taken);
    if (onTip.kind !== 'landed') return onTip;
    keepInClone(context, clone, { file, text: onTip.text, replaced: onTip.replaced }, deadline);
    syncBy(context, deadline);
    return { kind: 'pushed' };
  });
}

/**
 * For a final result of this host that pushResult could not push over `claim`, its own claim, from a writer that runs
 * only once, as ledger task move does: commits it in the clone over that claim, so the next sync pushes it. Only where
 * both HEAD and the working tree hold that claim, as anything else there may be newer than it, or clash with what the
 * remote holds. Gives why it was not kept: undefined only once HEAD holds the result.
 */
export function keepOverClaim(context: StoreContext, result: MailboxResult, claim: MailboxResult): string | undefined {
  const kept = writing(context, (clone): string | undefined => {
    if (isClaim(result.state)) fail(`A ${result.state} result is a claim, which is never kept for a later push.`);
    const host = ownFolder(context, result.host, 'result');
    const file = resultPath(host, result.id);
    const held = workingText(clone, file);
    if (claim.id !== result.id || claim.host !== host || !holdsClaim(held, claim)) return `the clone holds no ${claim.state} claim of ${host} for ${result.id} to keep it over`;
    const text = resultJson(result);
    const failed = keepInClone(context, clone, { file, text, replaced: held }, Date.now() + PUSH_MS);
    return textAt(clone, 'HEAD', file) === text ? undefined : (failed ?? `the clone changed under ${file} meanwhile`);
  });
  return typeof kept === 'object' ? `the mailbox is ${kept.kind}` : kept;
}

/**
 * `removed` gives in `clone` why the clone still holds the record, should it; the next sync drops it. `kept`: the
 * remote holds another text for the record, so nothing was pushed. `held`: `keep` gave a reason to keep it on that tip,
 * so nothing was pushed, and a later call may remove it.
 */
export type Removed =
  | { kind: 'removed'; clone?: string }
  | { kind: 'kept'; reason: string }
  | { kind: 'held'; reason: string }
  | { kind: 'not-pushed'; reason: string }
  | { kind: 'unknown'; reason: string };

/**
 * Removes `file`, a record in this host's own folder, as pushOnTip pushes a record: only from a tip where it holds
 * `text`, so a record that changed meanwhile is never removed, and where `keep`, as it lists that tip's files and reads
 * them by their clone paths, gives no reason to keep it. A record already gone from the tip counts as removed. Once a
 * removal may have landed, a record found there again is `unknown`, as another writer wrote it after the removal or
 * before it. It leaves the clone only where both HEAD and the working tree still hold `text`.
 */
export function removeRecord(
  context: StoreContext,
  { file, text }: { file: string; text: string },
  keep?: (list: TipLister, read: (file: string) => string | undefined) => string | undefined,
): Removed | Off | Unsupported {
  return writing(context, (clone): Removed => {
    const owner = mailboxOwner(file) ?? fail(`${file} is no mailbox record, so it is not removed.`);
    const host = ownFolder(context, owner.host, 'removal');
    const deadline = Date.now() + PUSH_MS;
    const onTip = pushOnTip(context, clone, { file, text: undefined, host, deadline }, (current, read, list): Verdict<Extract<Removed, { kind: 'kept' | 'held' }>> => {
      if (current === undefined) return 'landed';
      if (current !== text) return { stop: { kind: 'kept', reason: 'the remote holds another text for it' } };
      const reason = keep?.(list, (other) => read(path.join(clone, other)));
      return reason === undefined ? 'push' : { stop: { kind: 'held', reason } };
    });
    if (onTip.kind === 'stopped') return onTip.landed ? { kind: 'unknown', reason: `the removal of ${file} landed, and ${onTip.stop.reason} since` } : onTip.stop;
    if (onTip.kind !== 'landed') return onTip;
    const kept = keepInClone(context, clone, { file, replaced: text }, deadline);
    return kept === undefined ? { kind: 'removed' } : { kind: 'removed', clone: kept };
  });
}

/**
 * The records `host` wrote in `folder`, each with the text it was read from, in the clone as last pulled, and the files
 * there that hold none.
 */
function recordsBy<T extends { id: string }>(clone: string, folder: 'results' | 'messages', host: string, parse: (text: string) => T | MailboxProblem, writerOf: (record: T) => string): { records: { record: T; text: string }[]; skipped: Skipped[] } {
  const records: { record: T; text: string }[] = [];
  const skipped: Skipped[] = [];
  for (const { name } of sortedEntries(path.join(clone, folder, host), readFolderEntries)) {
    const file = `${folder}/${host}/${name}`;
    const read = recordAndText(clone, file, parse, writerOf);
    if (isProblem(read)) skipped.push({ file, problem: read.problem });
    else records.push(read);
  }
  return { records, skipped };
}

/**
 * The results `host` wrote, each with the text it was read from, in the clone as last pulled, and the files there that
 * hold none. A folder that cannot be listed throws, so it is never taken for one that holds none.
 */
export function resultsBy(context: StoreContext, host: string): { kind: 'read'; results: { result: MailboxResult; text: string }[]; skipped: Skipped[] } | Unsupported {
  return reading(context, (clone) => {
    const { records, skipped } = recordsBy(clone, 'results', host, parseResult, (result) => result.host);
    return { kind: 'read' as const, results: records.map(({ record, text }) => ({ result: record, text })), skipped };
  });
}

/** The messages `host` wrote, as resultsBy reads results. */
export function messagesBy(context: StoreContext, host: string): { kind: 'read'; messages: { message: MailboxMessage; text: string }[]; skipped: Skipped[] } | Unsupported {
  return reading(context, (clone) => {
    const { records, skipped } = recordsBy(clone, 'messages', host, parseMessage, () => host);
    return { kind: 'read' as const, messages: records.map(({ record, text }) => ({ message: record, text })), skipped };
  });
}

/**
 * `not-read`: the remote could not be read, so what it holds is not known. `text` is the text of the file read, where
 * there is one.
 */
export type RemoteResult = { kind: 'read'; result?: MailboxResult; unreadable?: string; text?: string } | { kind: 'not-read'; reason: string };

/** The result `target` wrote for the request `id`, as `read` reads a tip of the remote in `clone`. */
function resultOnTip(clone: string, read: TipReader, target: string, id: string): RemoteResult {
  const text = read(path.join(clone, resultPath(target, id)));
  if (text === undefined) return { kind: 'read' };
  const result = parseResult(text);
  if (isProblem(result)) return { kind: 'read', unreadable: result.problem, text };
  return result.host === target && result.id === id ? { kind: 'read', result, text } : { kind: 'read', unreadable: `it holds the result ${result.id} of ${result.host}`, text };
}

/**
 * The result `target` wrote for the request `id` on the remote's tip, fetched now: what a write of this host there
 * would be judged against, where the clone may be behind. `unreadable` says why a file there holds no result.
 */
export function remoteResultOf(context: StoreContext, target: string, id: string): RemoteResult | Unsupported {
  const looked = onRemoteTip(context, (read) => resultOnTip(setUpClone(context.paths), read, target, id));
  return looked.kind === 'read' ? looked.value : looked;
}

/** Reads the result `target` wrote for the request `id`, as remoteResultOf does, from a tip fetched before. */
export type RemoteResults = (target: string, id: string) => RemoteResult;

/**
 * The results on the remote's tip, fetched now and once, for a caller that reads many: each read as remoteResultOf
 * reads one, with no fetch of its own, so the tip may be behind the remote by the time it is read.
 */
export function remoteResults(context: StoreContext): { kind: 'read'; resultOf: RemoteResults } | { kind: 'not-read'; reason: string } | Unsupported {
  const looked = onRemoteTip(context, (read) => read);
  if (looked.kind !== 'read') return looked;
  const clone = setUpClone(context.paths);
  const resultOf: RemoteResults = (target, id) => {
    try {
      return resultOnTip(clone, looked.value, target, id);
    } catch (error) {
      if (!(error instanceof Failure)) throw error;
      return { kind: 'not-read', reason: firstLine(error) };
    }
  };
  return { kind: 'read', resultOf };
}

/** What `look` makes of the remote's tip, fetched now, as it reads and lists the files there; `not-read` when git could not fetch or read it. */
export function onRemoteTip<T>(context: StoreContext, look: (read: TipReader, list: TipLister) => T): { kind: 'read'; value: T } | { kind: 'not-read'; reason: string } | Unsupported {
  return reading(context, (clone) => {
    try {
      const tip = remoteTip(context.paths, Date.now() + PUSH_MS).fetch();
      const read: TipReader = (file) => (tip === '' ? undefined : textAt(clone, tip, path.relative(clone, file)));
      return { kind: 'read' as const, value: look(read, (folder) => (tip === '' ? [] : filesAt(clone, tip, folder))) };
    } catch (error) {
      if (!(error instanceof Failure)) throw error;
      return { kind: 'not-read' as const, reason: firstLine(error) };
    }
  });
}
