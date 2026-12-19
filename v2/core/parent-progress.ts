import type { SpaceView } from './planning.js';
import type { Update } from './progress.js';

type Entry = SpaceView['entries'][number];
type Stage = Update['stage'];

export function displayStage(entry: Entry) {
  return entry.updates?.[0]?.stage ?? entry.childrenProgress?.inherited;
}

// Resolve the complete space before filtering or folding. Never turn visual
// progress into a report, a completed checklist row or a dependency release.
export function parentProgress(entries: Entry[], reports: Map<string, Update[]>, visible: Set<string>) {
  const byId = new Map(entries.map(entry => [entry.item.id, entry]));
  const resolved = new Map<string, Entry>();
  function visit(entry: Entry): Entry {
    const id = entry.item.id;
    const cached = resolved.get(id);
    if (cached) return cached;
    resolved.set(id, entry);
    const children = entry.rows?.filter(row => row.promoted);
    if (!children?.length) return entry;
    const stages = children.map(row => {
      const child = row.childId && byId.get(row.childId);
      if (!child || child.item.parentId !== id) return undefined;
      return reports.get(child.item.id)?.[0].stage ?? displayStage(visit(child));
    });
    const total = children.length;
    const verified = stages.filter(stage => stage === 'Verified').length;
    let inherited: Stage | undefined;
    // A parent with its own work keeps its own status. An unplaced child
    // counts towards the denominator but cannot contribute a verified result.
    if (!reports.has(id) && total === entry.rows?.length && !entry.item.requirements?.length) {
      if (verified === total) inherited = 'Verified';
      else if (stages.includes('Blocked')) inherited = 'Blocked';
      else if (stages.includes('Working')) inherited = 'Working';
      else if (stages.includes('Review')) inherited = 'Review';
      else if (stages.includes('Waiting')) inherited = 'Waiting';
      else if (stages.every(s => s === 'Deferred' || s === 'Verified')) inherited = 'Deferred';
      else if (verified) inherited = 'Working';
    }
    const result = { ...entry, childrenProgress: { verified, total, inherited } };
    resolved.set(id, result);
    return result;
  }
  for (const entry of entries) {
    if (!visible.has(entry.item.id)) continue;
    const progress = visit(entry).childrenProgress;
    if (progress) entry.childrenProgress = progress;
  }
}
