import { useEffect, useState } from 'react';
import { notMerged } from '../core/evidence-age.js';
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
  // When a required merge was last seen open. Shown as an age, never compared.
  openAt?: number;
};

export function taskReason(entry: Entry, byId: ReadonlyMap<string, Entry>, prNodes?: SpaceView['prNodes']): Reason | undefined {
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
    const node = pr.condition === 'merge' && pr.outcome !== 'blocked'
      ? prNodes?.find(n => n.repo === pr.repo && n.number === pr.number) : undefined;
    const open = ['open', 'draft'].includes((node?.fresh ? node.state : node?.lastKnown?.state) ?? '');
    return {
      ...(open && { openAt: node!.observedAt }),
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
  const { text, target, openAt } = reason;
  const [, setTick] = useState(0);
  useEffect(() => {
    if (openAt === undefined) return;
    const timer = window.setInterval(() => setTick(n => n + 1), 30_000);
    return () => clearInterval(timer);
  }, [openAt]);
  const jumpLabel = reason.local ? 'Local work' : target === 'task-npm' ? 'View releases' : target === 'task-pulls' ? 'View PRs' : reason.report ? 'Prerequisites' : 'View subtasks';
  function jump() {
    const section = target && document.getElementById(target);
    if (!section) return;
    section.tabIndex = -1;
    section.focus({ preventScroll: true });
    section.scrollIntoView({ block: 'nearest' });
  }
  return <div className="task-reason" data-stage={displayStage(entry)}>
    <span>{text}{openAt !== undefined && ' · ' + notMerged(openAt)}</span>
    {target && <button type="button" onClick={jump}>{jumpLabel} ↓</button>}
  </div>;
}
