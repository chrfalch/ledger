import type { SpaceView } from '../core/planning.js';
import { displayStage, readyForVerification, usesChildProgress } from '../core/parent-progress.js';
import { visibleTaskIds } from '../core/visibility.js';
import type { LogLine } from '../server/changes.js';

type Entry = SpaceView['entries'][number];

export const reviewerNames = {
  orchestrator: 'Orchestrator', independent: 'Independent agent', operator: 'Operator',
};

// Only join the exact report from this space. Never append today's PR status
// or a later review assignment to a historical log entry.
export function reviewContext(entries: Entry[]) {
  const visible = visibleTaskIds(entries);
  const reports = new Map(entries.filter(e => visible.has(e.item.id)).map(e => [e.item.id, e.updates]));
  return (line: LogLine) => {
    if (line.source !== 'Agent' || line.tasks.length !== 1) return;
    const id = line.tasks[0].id;
    const report = reports.get(id)?.find(r => line.key === 'report-' + id + '-' + r.revision && line.at === r.at);
    if (report?.stage !== 'Review') return;
    const { review, note } = report;
    if (!review) return 'Reviewer unknown';
    return [reviewerNames[review.reviewer] + ' review', review.check, review.evidence]
      .filter(detail => detail !== note).join(' · ');
  };
}

export function nextCheck(entry: Entry, entries: Entry[], visible: boolean) {
  if (!visible) return 'Unfold the parent to inspect progress.';
  if (entry.completion?.stage === 'Verified' || entry.stepState?.status === 'skipped') return;
  if (readyForVerification(entry))
    return usesChildProgress(entry) ? 'Check subtask evidence before verifying.' : 'Check delivery evidence before verifying.';
  const report = entry.updates?.[0];
  if (report?.stage === 'Review') return report.review ? undefined : 'Identify the reviewer and evidence.';
  if (report && report.stage !== 'Waiting' && report.stage !== 'Blocked' && report.stage !== 'Working') return;
  if (!entry.dependencyIds?.length) return;
  const allowed = visibleTaskIds(entries);
  for (const id of entry.dependencyIds) {
    const other = allowed.has(id) && entries.find(e => e.item.id === id);
    if (!other) return 'Prerequisite status unknown in this view.';
    const stage = other.completion ? displayStage(other) : other.updates?.[0]?.stage;
    if (stage !== 'Verified' && stage !== 'Skipped') return 'Check prerequisite · ' + other.item.title + ' · ' + (stage ?? 'No report');
  }
}
