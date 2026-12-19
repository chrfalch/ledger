import type { SpaceView } from './planning.js';
import type { Update } from './progress.js';

type Entry = SpaceView['entries'][number];
type Stage = Update['stage'];
type Path = { stage?: Stage; incomplete?: boolean };

function derives(entry: Entry, report?: Stage) {
  if (entry.item.containerOnly === true)
    return report !== 'Blocked' && report !== 'Review' && report !== 'Deferred';
  return entry.item.containerOnly === undefined && !report &&
    !entry.rows?.some(row => !row.promoted) && !entry.item.requirements?.length;
}

export function usesChildProgress(entry: Entry): boolean {
  return !!entry.childrenProgress && derives(entry, entry.updates?.[0]?.stage);
}

export function displayStage(entry: Entry) {
  return usesChildProgress(entry) ? entry.childrenProgress?.inherited : entry.updates?.[0]?.stage;
}

function aggregate(paths: Path[]): Stage | undefined {
  if (paths.some(path => path.stage === 'Blocked')) return 'Blocked';
  if (paths.some(path => path.stage === 'Working')) return 'Working';
  if (paths.some(path => path.stage === 'Review')) return 'Review';
  if (paths.some(path => !path.stage || path.incomplete)) return undefined;
  const pending = paths.filter(path => path.stage !== 'Verified');
  if (!pending.length) return 'Verified';
  if (pending.every(path => path.stage === 'Waiting')) return 'Waiting';
  if (pending.every(path => path.stage === 'Deferred')) return 'Deferred';
}

// Resolve the complete space before filtering or folding. Never turn visual
// progress into a report, a completed checklist row or a dependency release.
export function parentProgress(entries: Entry[], reports: Map<string, Update[]>, visible: Set<string>,
  dependencies: ReadonlyMap<string, string> = new Map()) {
  const byId = new Map(entries.map(entry => [entry.item.id, entry]));
  const resolved = new Map<string, Path>();
  const unknown: Path = { incomplete: true };

  // A planned task is still planned. Only its contribution to an ancestor's
  // wait can follow prerequisite paths. Never infer verification this way.
  function planned(entry: Entry): Path {
    const json = dependencies.get(entry.item.id);
    const ids = json ? (JSON.parse(json) as [string | null, number, number][])
      .filter(([, , removed]) => !removed).map(([id]) => id) : entry.dependencyIds ?? [];
    const paths = ids.map(id => id ? visit(byId.get(id)) : unknown);
    if (paths.some(path => path.incomplete)) return unknown;
    const stage = aggregate(paths);
    return stage === 'Waiting' || stage === 'Blocked' ? { stage } : {};
  }

  function visit(entry?: Entry): Path {
    if (!entry) return unknown;
    const id = entry.item.id;
    const cached = resolved.get(id);
    if (cached) return cached;
    resolved.set(id, unknown); // Do not claim a wait through a cyclic path.
    const report = reports.get(id)?.[0]?.stage;
    const children = entry.rows?.filter(row => row.promoted);
    let result: Path;
    if (children?.length) {
      const paths = children.map(row => {
        const child = row.childId && byId.get(row.childId);
        return child && child.item.parentId === id ? visit(child) : unknown;
      });
      const total = paths.length;
      const verified = paths.filter(path => path.stage === 'Verified').length;
      const incomplete = paths.some(path => path.incomplete);
      const inherit = derives(entry, report);
      const inherited = inherit ? aggregate(paths) : undefined;
      if (visible.has(id)) entry.childrenProgress = {
        verified, total, inherited, ...(incomplete && { incomplete: true }),
      };
      result = inherit ? { stage: inherited, incomplete } : report ? { stage: report } : planned(entry);
    } else {
      result = report ? { stage: report } : planned(entry);
    }
    resolved.set(id, result);
    return result;
  }

  for (const entry of entries) {
    if (visible.has(entry.item.id)) visit(entry);
  }
}
