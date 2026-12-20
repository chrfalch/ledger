import { pendingDelivery } from './delivery.js';
import { displayStage, readyForVerification, usesChildProgress } from '../core/parent-progress.js';
import type { SpaceView } from '../core/planning.js';
import './task-reason.css';

type Entry = SpaceView['entries'][number];
type Reason = {
  text: string;
  short: string;
  target?: 'task-npm' | 'task-pulls' | 'task-dependencies';
  report?: true;
  local?: true;
  delivery?: { label: string; reason: string };
};

export function taskReason(entry: Entry, byId: ReadonlyMap<string, Entry>): Reason | undefined {
  const stage = displayStage(entry);
  if ((stage !== 'Waiting' && stage !== 'Blocked') || readyForVerification(entry) || entry.foldedDelivery) return;
  const report = entry.updates?.[0];
  const inherited = usesChildProgress(entry);
  // A manual block wins over PR projection, even if the PR also has a problem.
  const manual: Reason | undefined = !inherited && report?.stage === stage ? {
    text: report.note, short: report.note, report: true,
    target: entry.dependencyIds?.some(id => byId.has(id)) ? 'task-dependencies' : undefined,
  } : undefined;
  if (manual && stage === 'Blocked') return manual;
  const pending = pendingDelivery(entry, stage);
  if (pending?.length) {
    const pr = pending[0];
    const more = pending.length > 1 ? ' +' + (pending.length - 1) : '';
    return {
      target: 'task-pulls',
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
    return { target: 'task-npm', delivery: { label, reason }, text, short: text };
  }
  if (inherited) {
    const child = entry.rows?.find(row => {
      const e = row.childId && byId.get(row.childId);
      return e && displayStage(e) === stage;
    });
    const title = child?.childId && byId.get(child.childId)?.item.title;
    const text = title ? stage + ' subtask · ' + title : stage + ' through subtasks';
    return { text, short: text, target: 'task-dependencies' };
  }
  if (entry.completion?.needsLocalWork) {
    const text = 'Local work is not marked complete';
    return { text, short: text, target: 'task-pulls', local: true };
  }
  return manual;
}

export function TaskReason({ entry, reason }: { entry: Entry; reason: Reason }) {
  const { text, target } = reason;
  const jumpLabel = reason.local ? 'Local work' : target === 'task-npm' ? 'View releases' : target === 'task-pulls' ? 'View PRs' : reason.report ? 'Prerequisites' : 'View subtasks';
  function jump() {
    const section = target && document.getElementById(target);
    if (!section) return;
    section.tabIndex = -1;
    section.focus({ preventScroll: true });
    section.scrollIntoView({ block: 'nearest' });
  }
  return <div className="task-reason" data-stage={displayStage(entry)}>
    <span>{text}</span>
    {target && <button type="button" onClick={jump}>{jumpLabel} ↓</button>}
  </div>;
}
