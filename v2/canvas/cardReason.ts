import { pendingDelivery } from './delivery.js';
import { displayStage, readyForVerification, usesChildProgress } from '../core/parent-progress.js';
import type { SpaceView } from '../core/planning.js';

type Entry = SpaceView['entries'][number];
type Reason = {
  text: string;
  short: string;
  delivery?: { label: string; reason: string };
};

/** Why a waiting or blocked card does not move, on one line. */
export function cardReason(entry: Entry, byId: ReadonlyMap<string, Entry>): Reason | undefined {
  const stage = displayStage(entry);
  if ((stage !== 'Waiting' && stage !== 'Blocked') || readyForVerification(entry) || entry.foldedState) return;
  const report = entry.updates?.[0];
  const inherited = usesChildProgress(entry);
  // A manual block wins over PR projection, even if the PR also has a problem.
  const manual: Reason | undefined = !inherited && report?.stage === stage ? { text: report.note, short: report.note } : undefined;
  if (manual && stage === 'Blocked') return manual;
  const pending = pendingDelivery(entry, stage);
  if (pending?.length) {
    const pr = pending[0];
    const more = pending.length > 1 ? ' +' + (pending.length - 1) : '';
    return {
      delivery: { label: pr.repo + '#' + pr.number, reason: pr.condition + ' · ' + pr.reason },
      text: pr.repo + '#' + pr.number + ' · Requires ' + pr.condition + ' · ' + pr.reason + more,
      short: '#' + pr.number + ' · ' + pr.reason + more,
    };
  }
  const release = entry.npmLinks?.find(link => link.kind === 'delivery' && link.status !== 'published' &&
    (stage === 'Blocked' ? ['changed', 'withdrawn'].includes(link.status) : entry.delivery?.localWorkComplete));
  if (release) {
    const label = release.name + '@' + release.version;
    const reason = release.status === 'missing' ? 'Waiting for publication' :
      release.status === 'changed' ? 'Package integrity changed' : 'Publication ' + release.status;
    const text = label + ' · ' + reason;
    return { delivery: { label, reason }, text, short: text };
  }
  if (inherited) {
    const child = entry.rows?.find(row => {
      const e = row.childId && byId.get(row.childId);
      return e && displayStage(e) === stage;
    });
    const title = child?.childId && byId.get(child.childId)?.item.title;
    const text = title ? stage + ' subtask · ' + title : stage + ' through subtasks';
    return { text, short: text };
  }
  if (entry.completion?.needsLocalWork) {
    const text = 'Local work is not marked complete';
    return { text, short: text };
  }
  return manual;
}
