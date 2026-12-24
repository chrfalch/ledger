import type { SpaceView } from '../core/planning.js';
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
