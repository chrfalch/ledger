// @ref LLP 0004 "Deadlines and reports" and "What mailbox-send shipped": the records, launch logs and receipts this host is done with are removed.
import path from 'node:path';
import { firstLine } from './failure.js';
import { isClaim, mailboxOwner, messagePath, resultPath, type MailboxResult } from './mailbox.js';
import { launchLogIds, withLaunchLog, type LaunchHistory, type LoggedRequest } from './mailbox-local.js';
import { forgetReceipts } from './mailbox-receipt.js';
import { messagesBy, noMailboxWriter, onRemoteTip, removeRecord, resultsBy, type Off, type Removed, type TipLister, type Unsupported } from './mailbox-store.js';
import type { StoreContext } from './write.js';

const DAY_MS = 24 * 60 * 60_000;

/**
 * A result whose request is gone is left this long, as a retry or a stale clone may push the same request again before
 * its deadline, which must then find the result; a day outlasts every deadline: a send's hour, a start's or move's 10 minutes.
 */
const RESULT_KEPT_MS = DAY_MS;

/** A claim whose request is gone is left this long, so its target can still resolve it. */
const CLAIM_KEPT_MS = 7 * DAY_MS;

/** A launch log that holds nothing that reached out is kept this long after it was last written. */
const LOG_KEPT_MS = 7 * DAY_MS;

/** A send is tried again only within its 1-hour deadline, so a receipt older than this guards nothing. */
const RECEIPT_KEPT_MS = 2 * DAY_MS;

/** A report record waits this long for a reader after it was written, whether or not its task is still active. */
const REPORT_KEPT_MS = 30 * DAY_MS;

/**
 * Removes, as of `now`, what this host is done with: its results whose request is gone from the remote, once they are
 * over a day old, or a claim over 7 days old; its launch logs that hold nothing that can have reached t3 or the remote,
 * 7 days after they were last written; its receipts over 2 days old; and its report records over 30 days old. Each part
 * runs whatever the others meet, and an error on one record, launch log or receipt is a line for it, with the next one
 * tidied all the same. Gives a line for each removal and each failure, a record that cannot be read, a clone that still
 * holds a record removed from the remote and a folder that cannot be listed among them. Nothing while the writers
 * are off.
 */
export function tidyMailbox(context: StoreContext, now: Date): string[] {
  if (noMailboxWriter(context) !== undefined) return [];
  const parts: [string, (context: StoreContext, now: Date) => string[]][] = [
    ['results', tidyResults],
    ['launch logs', tidyLaunchLogs],
    ['receipts', tidyReceipts],
    ['report records', tidyReports],
  ];
  return parts.flatMap(([what, part]) => {
    try {
      return part(context, now);
    } catch (error) {
      return [`could not tidy the ${what}: ${firstLine(error)}`];
    }
  });
}

// A failed send with attempts left is done too: with its request gone, its target never tries it again.
const isDone = (result: MailboxResult, now: Date): boolean => now.getTime() - Date.parse(result.at) > (isClaim(result.state) ? CLAIM_KEPT_MS : RESULT_KEPT_MS);

const requestIds = (list: TipLister): Set<string> => new Set(list('requests').flatMap((file) => (mailboxOwner(file)?.folder === 'requests' ? [path.basename(file, '.json')] : [])));

function tidyResults(context: StoreContext, now: Date): string[] {
  const host = context.store.host;
  const read = host === undefined ? undefined : resultsBy(context, host);
  if (host === undefined || read?.kind !== 'read') return [];
  const unreadable = read.skipped.map(({ file, problem }) => `could not read ${file}, so it is kept: ${problem}`);
  return [...unreadable, ...removeDone(context, host, read.results.filter(({ result }) => isDone(result, now)))];
}

/** Removes each of `done`, results of `host`, whose request the remote no longer holds. */
function removeDone(context: StoreContext, host: string, done: { result: MailboxResult; text: string }[]): string[] {
  if (done.length === 0) return [];
  // The clone may still hold a request the remote no longer does, or lack one it does.
  const requested = onRemoteTip(context, (_read, list) => requestIds(list));
  if (requested.kind === 'not-read') return [`removed no result, as the remote could not be read: ${requested.reason}`];
  if (requested.kind !== 'read') return [];
  return done.flatMap(({ result, text }) => {
    if (requested.value.has(result.id)) return [];
    const file = resultPath(host, result.id);
    return removal(file, 'as its request is gone', () => removeRecord(context, { file, text }, (list) => (requestIds(list).has(result.id) ? 'its request is on the remote' : undefined)));
  });
}

/** The lines of the removal `remove` makes of `file`, a clone path, for the reason `why`. */
function removal(file: string, why: string, remove: () => Removed | Off | Unsupported): string[] {
  try {
    const removed = remove();
    if (removed.kind === 'removed') return [`removed ${file}, ${why}`, ...(removed.clone === undefined ? [] : [`the clone still holds ${file} until the next sync: ${removed.clone}`])];
    if (removed.kind === 'not-pushed') return [`could not remove ${file}: ${removed.reason}`];
    return removed.kind === 'unknown' ? [`${file} may be removed, or not: ${removed.reason}`] : [];
  } catch (error) {
    return [`could not remove ${file}: ${firstLine(error)}`];
  }
}

/**
 * Whether anything `history` logs can have reached t3 or the remote: an attempt not dropped, a send attempt that was
 * sending or whose claim push may have landed, a request push that was tried and not refused, or a move begun. A refusal is logged
 * only while no earlier try can have landed, and a new request is logged after it before any other try. Such a log is
 * the only durable guard against a second launch or delivery of its id, so it is kept for good.
 */
const mayHaveReachedOut = ({ attempts, sends = [], requestPushTried, moveBegun }: LaunchHistory, request: LoggedRequest | undefined): boolean =>
  (requestPushTried === true && request?.push !== 'refused') ||
  moveBegun !== undefined ||
  attempts.some(({ dropped }) => dropped !== true) ||
  sends.some(({ sending, claimInDoubt }) => sending === true || claimInDoubt === true);

function tidyLaunchLogs(context: StoreContext, now: Date): string[] {
  const { home } = context.paths;
  return launchLogIds(home).flatMap((id) => {
    try {
      const done = withLaunchLog(
        home,
        id,
        (log) => {
          const written = log.lastWritten();
          if (written === undefined || mayHaveReachedOut(log.read(), log.readRequest()) || now.getTime() - Date.parse(written) <= LOG_KEPT_MS) return false;
          log.remove();
          return true;
        },
        // A log this process holds is in use by the work that holds it.
        { nested: false },
      );
      return done !== 'busy' && done.value ? [`removed the launch log of ${id}`] : [];
    } catch (error) {
      return [`kept the launch log of ${id}: ${firstLine(error)}`];
    }
  });
}

const tidyReceipts = (context: StoreContext, now: Date): string[] =>
  forgetReceipts(context.paths.home, new Date(now.getTime() - RECEIPT_KEPT_MS)).map(({ id, error }) => (error === undefined ? `removed the receipt of ${id}` : `could not remove the receipt of ${id}: ${error}`));

const isReportFile = (file: string): boolean => /^(report|correction)-/.test(path.basename(file));

/** Removes this host's report records that are over 30 days old. */
function tidyReports(context: StoreContext, now: Date): string[] {
  const { host } = context.store;
  if (host === undefined) return [];
  const read = messagesBy(context, host);
  if (read.kind !== 'read') return [];
  const unreadable = read.skipped.filter(({ file }) => isReportFile(file)).map(({ file, problem }) => `could not read ${file}, so it is kept: ${problem}`);
  return [
    ...unreadable,
    ...read.messages.flatMap(({ message, text }) => {
      if (message.kind !== 'report' || now.getTime() - Date.parse(message.at) <= REPORT_KEPT_MS) return [];
      const file = messagePath(host, message.id);
      return removal(file, 'as it is over 30 days old', () => removeRecord(context, { file, text }));
    }),
  ];
}
