// @ref LLP 0004 "On the requester": a start on another machine is a request in the store, which that machine carries out.
import { fail } from './failure.js';
import type { Start } from './format.js';
import { hasMailbox } from './hosts.js';
import { isMailboxId, requestJson, type MailboxRequest, type StartClone, type StartRequest } from './mailbox.js';
import { withLaunchLog, type LaunchLog } from './mailbox-local.js';
import { landRequest, linkedRequestFolder, noMailboxWriter, type Off, type Unsupported } from './mailbox-store.js';
import { runClock } from './run-io.js';
import { startMarker } from './start-marker.js';
import type { Context } from './write.js';

/**
 * `repo` is the task's repo key and `start` its live reservation for `to`, as reserveStart wrote it. `message` is the
 * start line, which names the start id; `root` the project root on the target, or for a target with no checkout of the
 * repo, `clone` where it clones it (cloneTarget); `thread` the requesting thread, null for a requester with none.
 * `putBack` undoes what this start wrote of the task's start block (start-reservation's undoReservation), for a request
 * that is refused.
 */
export type StartRequestInput = { repo: string; start: Start; to: string; message: string; thread: string | null; putBack: () => void } & (
  | { root: string; clone?: never }
  | { clone: StartClone; root?: never }
);

/**
 * `requested`: the request landed on the remote, and `note` says so when the remote holds it in another text than the
 * one logged, which is the one its target acts on. `refused`: no request is out, and none launches; the reservation is
 * put back, but for `goesByMcp`, an id that goes by MCP on this machine, whose reservation stays as it is. `unknown`: a
 * push failed but may have landed, so the reservation is kept, and a retry pushes the same request. `pending`: another
 * process on this machine holds the start.
 */
export type RequestedStart =
  | { kind: 'requested'; request: StartRequest; note?: string }
  | { kind: 'refused'; reason: string; goesByMcp?: true }
  | { kind: 'unknown'; reason: string }
  | { kind: 'pending' }
  | Off
  | Unsupported;

/**
 * Asks `to` to start the task: records under the start's lock that its id goes by the mailbox, then logs that a push of
 * its request is tried and tries it (landRequest), which puts the request in the clone only once it landed. A retry
 * keeps the request written first. Nothing launches here. `refused` comes only when no push of the request can be out,
 * as no try was logged before:
 * - the id goes by MCP on this machine (`goesByMcp`), and the reservation stays as it is;
 * - this host or `to` has no mailbox field in its host record, so no ledger serve takes the request;
 * - a request folder in the clone is a symbolic link;
 * - the push was surely not made, or the remote refused it.
 * Each refusal but the first puts the reservation back. Once a try was logged, an earlier push may have landed, so the
 * reservation is kept: a missing field no longer refuses, and a linked folder or a failed push is `unknown`.
 */
export function requestStart(context: Context, { repo, start, to, message, root, clone, thread, putBack }: StartRequestInput): RequestedStart {
  const { id } = start;
  if (!isMailboxId(id)) fail(`The start ${id} is from before start ids named mailbox records, so it cannot be requested.`);
  if (start.host !== to) fail(`The start ${id} is reserved for ${start.host}, not ${to}.`);
  if (!startMarker(id).test(message)) fail(`The first message of the start ${id} does not name #start:${id}.`);
  const place =
    root !== undefined && clone === undefined ? { root }
    : clone !== undefined && root === undefined ? { clone: { url: clone.url, folder: clone.folder } }
    : fail(`The start request ${id} must name either a root or a clone on ${to}, and it names ${root === undefined ? 'neither' : 'both'}.`);
  const host = context.store.host ?? fail('This machine has no valid host label, so it cannot request a start.');
  const request: StartRequest = { version: 1, kind: 'start', id, from: { host, thread }, to, at: runClock().now().toISOString(), deadline: start.expires, repo, message, ...place };
  // Checked before the lock: a path recorded for a store with no mailbox, or while the writers are off, would keep the id off MCP for nothing.
  const none = noMailboxWriter(context);
  if (none !== undefined) return none;
  const done = withLaunchLog(context.paths.home, id, (log): RequestedStart => {
    if (log.read().path === 'mcp') return { kind: 'refused', reason: `the start ${id} goes by MCP on this machine, so no request is written for it`, goesByMcp: true };
    const published = publishRequest(context, log, request, [host, to]);
    // putBack drops an id this start reserved with its reservation, so no later try of it reads a push logged before the refusal.
    if (published.kind === 'refused') putBack();
    if (published.kind !== 'pushed') return published;
    const { request: landed, note } = published;
    return landed.kind === 'start' ? { kind: 'requested', request: landed, ...(note === undefined ? {} : { note }) } : fail(`The request ${id} on the remote is no start request.`);
  });
  return done === 'busy' ? { kind: 'pending' } : done.value;
}

/**
 * `pushed` gives the request as the remote holds it, and `note` says so when the remote holds it in another text than
 * the one logged. `refused`: no push of it can be out. `unknown`: one may have landed, so a retry pushes the same
 * request.
 */
export type PublishedRequest = { kind: 'pushed'; request: MailboxRequest; note?: string } | { kind: 'refused'; reason: string } | { kind: 'unknown'; reason: string } | Off | Unsupported;

/**
 * Pushes `request` of this host as its id's lock holder, with `log`: records that the id goes by the mailbox, then the
 * request and that a push is tried, and tries it (landRequest) with the text logged, byte for byte; then logs that it
 * landed, with the text the remote holds as the id's request, or that it was refused. A request logged before is pushed
 * in its place while a push of it may be out; with none tried, or its push refused, `request` replaces it. One logged
 * as landed, or as removed by this host, is `pushed` as logged and never pushed again, as the remote no longer holding
 * it means it was removed on purpose. `refused` comes only while no push of the id was ever tried: a host of `served`
 * with no mailbox field in its record, a request folder in the clone that is a symbolic link, or a push that surely was
 * not made. Once a try was logged, an earlier push may have landed: a missing field no longer refuses, and a linked
 * folder or a failed push is `unknown`.
 */
export function publishRequest(context: Context, log: LaunchLog, request: MailboxRequest, served: string[]): PublishedRequest {
  const { kind, id, from, to } = request;
  const logged = log.readRequest();
  if (logged !== undefined && (logged.push === 'landed' || logged.removal !== undefined)) return { kind: 'pushed', request: logged.request };
  // A push of an earlier try may have landed though it was never confirmed, as when this process stopped right after it;
  // only one git refused surely did not.
  const triedBefore = log.read().requestPushTried === true && logged?.push !== 'refused';
  // LLP 0004 "No mailbox": a request to or from a host whose ledger serve takes none would go unanswered.
  const unserved = served.find((each) => !hasMailbox(context.store.hosts.read(each)));
  if (unserved !== undefined && !triedBefore) return { kind: 'refused', reason: `${unserved} has no mailbox in its host record, so no ledger serve there takes ${kind} requests` };
  log.recordPath('mailbox');
  const linked = linkedRequestFolder(context, from.host, id);
  if (linked !== undefined) {
    return triedBefore ? { kind: 'unknown', reason: `an earlier push of the ${kind} request may have landed, and this one cannot be made: ${linked}` } : { kind: 'refused', reason: linked };
  }
  // An id's request never changes while a push of it may be out. A try from before requests were logged left no text,
  // and may have landed with another: the text is logged once the remote shows the one it holds.
  if (!triedBefore) log.recordRequest(request);
  const before = log.readRequest()?.text;
  log.recordRequestPushTried();
  const pushed = landRequest(context, before ?? requestJson(request));
  if (pushed.kind === 'pushed') {
    log.recordRequestLanded(pushed.text);
    const replaced = before !== undefined && before !== pushed.text;
    return { kind: 'pushed', request: pushed.request, ...(replaced ? { note: `the remote holds the ${kind} request ${id} in another text than the one logged, which is logged in its place` } : {}) };
  }
  if (pushed.kind === 'unknown') return { kind: 'unknown', reason: `the ${kind} request may be on the remote, or not: ${pushed.reason}` };
  if (pushed.kind !== 'not-pushed') return pushed;
  if (triedBefore) return { kind: 'unknown', reason: `an earlier push of the ${kind} request may have landed, and this one could not be made: ${pushed.reason}` };
  log.recordRequestRefused();
  return { kind: 'refused', reason: `the ${kind} request could not be pushed, so ${to} cannot see it: ${pushed.reason}` };
}

/** Whether an MCP launch of the start `id` may go ahead: `go` once its path is recorded as MCP; `mailbox` when it goes by the mailbox. */
export type McpCheck = 'go' | 'mailbox' | 'busy';

/** For the MCP fallback: an id logged as going by the mailbox is never launched through MCP; any other is recorded as going by MCP. */
export function checkMcpLaunch(home: string, id: string): McpCheck {
  const done = withLaunchLog(home, id, (log): McpCheck => {
    if (log.read().path === 'mailbox') return 'mailbox';
    log.recordPath('mcp');
    return 'go';
  });
  return done === 'busy' ? 'busy' : done.value;
}

/**
 * The MCP fallback's claim of the start `id`: `go` once this call logged the id's path as MCP and its relay, the start
 * line handed to this T3 thread to launch, as an attempt; `taken` when a relay of it is logged already, as its thread may
 * run, or, once dropped, as an id is relayed once at most and the next start gets a new one; `mailbox` when the id goes
 * by the mailbox; `busy` while another process holds its lock.
 */
export type McpClaim = 'go' | 'taken' | 'mailbox' | 'busy';

/** Claims the relay of the start `id` under its lock, so of two starts that resume one reservation only one relays it. */
export function claimMcpLaunch(home: string, id: string): McpClaim {
  const done = withLaunchLog(home, id, (log): McpClaim => {
    const { path, attempts } = log.read();
    if (path === 'mailbox') return 'mailbox';
    if (attempts.length > 0) return 'taken';
    log.recordPath('mcp');
    log.recordAttempt(runClock().now().toISOString());
    return 'go';
  });
  return done === 'busy' ? 'busy' : done.value;
}

/**
 * Drops the relay of the start `id`, which the T3 hook launched nothing for, under its lock: only while the id goes by
 * MCP and its log holds a relay not dropped, and only once `drop`, the drop of its reservation, went through. That relay
 * is then logged as dropped, as t3 never ran for it. False for any other id, and while another process holds its lock.
 */
export function dropRelay(home: string, id: string, drop: () => boolean): boolean {
  if (!isMailboxId(id)) return false;
  const done = withLaunchLog(home, id, (log) => {
    const { path, attempts } = log.read();
    const relay = path === 'mcp' ? attempts.find(({ dropped }) => dropped !== true) : undefined;
    if (relay === undefined || !drop()) return false;
    log.recordDropped(relay.attempt);
    return true;
  });
  return done !== 'busy' && done.value;
}

/**
 * Whether a push of the request of the start `id` may be out, by its launch log: one was logged as tried and not
 * refused, so it may have landed, or ledger serve pushes it yet (republishRequests). A log that cannot be read, or whose
 * lock another process holds, cannot tell, so one may be; an id from before start ids named mailbox records has no log.
 */
export function requestMayBeOut(home: string, id: string): boolean {
  if (!isMailboxId(id)) return false;
  try {
    const done = withLaunchLog(home, id, (log) => log.read().requestPushTried === true && log.readRequest()?.push !== 'refused');
    return done === 'busy' || done.value;
  } catch {
    return true;
  }
}
