// @ref LLP 0004 "Requester offline": a request of this host whose push may not have landed is pushed again from its launch log.
import { firstLine } from './failure.js';
import { launchLogIds, withLaunchLog, type LaunchLog } from './mailbox-local.js';
import { landRequest, noMailboxWriter } from './mailbox-store.js';
import { runClock } from './run-io.js';
import type { StoreContext } from './write.js';

/**
 * Pushes again, byte for byte as logged, each request of this host whose launch log holds a tried push that neither
 * landed nor was refused, under its id's lock, while its deadline has not passed; an id whose lock is held, also by this
 * process, is left for the next call. A request the remote already holds counts as landed. Once one landed, the text the
 * remote holds is logged as the id's request. A refused request is never pushed again: no push of it can be out, and its
 * requester was told it was refused; nor is one this host removed. Gives a line for each request it pushed or found
 * on the remote, each it could not push, each id it met an error on, and a folder of launch logs it could not list, and
 * goes on with the next id.
 */
export function republishRequests(context: StoreContext): string[] {
  const host = context.store.host;
  if (host === undefined || noMailboxWriter(context) !== undefined) return [];
  let ids: string[];
  try {
    ids = launchLogIds(context.paths.home);
  } catch (error) {
    return [`pushed no request again, as the launch logs could not be listed: ${firstLine(error)}`];
  }
  return ids.flatMap((id) => {
    try {
      // A log this process holds is in use by the work that holds it.
      const done = withLaunchLog(context.paths.home, id, (log) => republish(context, log, host), { nested: false });
      return done === 'busy' || done.value === undefined ? [] : [done.value];
    } catch (error) {
      return [`did not push the request of ${id} again: ${firstLine(error)}`];
    }
  });
}

function republish(context: StoreContext, log: LaunchLog, host: string): string | undefined {
  const { path, requestPushTried } = log.read();
  const logged = log.readRequest();
  if (path !== 'mailbox' || !requestPushTried || logged === undefined || logged.push !== undefined || logged.removal !== undefined) return undefined;
  const { request, text } = logged;
  if (request.from.host !== host || Date.parse(request.deadline) <= runClock().now().getTime()) return undefined;
  const what = `the ${request.kind} request ${request.id} to ${request.to}`;
  const pushed = landRequest(context, text);
  if (pushed.kind === 'pushed') {
    log.recordRequestLanded(pushed.text);
    if (pushed.text !== text) return `the remote holds ${what} in another text than the one logged, which is logged in its place`;
    return pushed.already ? `${what} is on the remote already` : `pushed ${what} again`;
  }
  return pushed.kind === 'not-pushed' || pushed.kind === 'unknown' ? `could not push ${what} again: ${pushed.reason}` : undefined;
}
