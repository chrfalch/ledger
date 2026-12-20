import { pendingDelivery } from './delivery.js';
import { displayStage, readyForVerification, usesChildProgress } from '../core/parent-progress.js';
import type { SpaceView } from '../core/planning.js';

type Entry = SpaceView['entries'][number];

const phrase: Record<string, string> = {
  Blocked: 'blocked', Deferred: 'deferred', Waiting: 'waiting', Working: 'working', Review: 'in review',
};

// An expanded parent whose state only rolls up from its children hands the
// badge to the visible child that carries it. A parent's own state stays.
// Returns the count line suffix, e.g. "1 blocked", or nothing to keep the badge.
export function rolledUp(entry: Entry, byId: ReadonlyMap<string, Entry>, shown: ReadonlySet<string>) {
  const stage = displayStage(entry);
  if (!stage || !phrase[stage] || !usesChildProgress(entry)) return;
  if (readyForVerification(entry)) return;
  if ((stage === 'Blocked' || stage === 'Waiting') && pendingDelivery(entry, stage)?.length) return;
  const carriers = (byId.get(entry.item.id) ?? entry).rows?.filter(row => {
    const child = row.childId && byId.get(row.childId);
    return child && child.item.parentId === entry.item.id && displayStage(child) === stage;
  }) ?? [];
  if (!carriers.some(row => shown.has(row.childId!))) return;
  return carriers.length + ' ' + phrase[stage];
}
