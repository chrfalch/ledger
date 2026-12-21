import type { SpaceView } from '../core/planning.js';
import { displayStage } from '../core/parent-progress.js';
import type { ExternalNode } from './flowContent.js';

type Entry = SpaceView['entries'][number];
export type PastReview = { id: string; title: string; head: string; stage: string };
export type ReviewHistory = { reviews: PastReview[]; open: boolean };
export type DisplayEntry = Entry & { reviewHistory?: ReviewHistory };

const done = new Set(['Verified', 'Archived', 'Abandoned', 'Skipped']);
export const historyHeight = ({ reviewHistory }: DisplayEntry) =>
  reviewHistory ? 32 + (reviewHistory.open ? 32 * Math.min(4, reviewHistory.reviews.length) : 0) : 0;

// Display copies only. The saved parent, placement, progress and links stay as
// they are, so a grouped review never becomes a subtask or a completion gate.
export function groupReviews(entries: Entry[], external: ExternalNode[] = [], options: {
  open?: ReadonlySet<string>; keep?: string;
} = {}): DisplayEntry[] {
  if (!entries.some(e => e.reviewSubject)) return entries;
  const byId = new Map(entries.map(e => [e.item.id, e]));
  const children = new Map<string, string[]>();
  for (const { item } of entries) if (item.parentId)
    children.set(item.parentId, [...children.get(item.parentId) ?? [], item.id]);
  function tree(root: string) {
    const ids = new Set([root]);
    for (const id of ids) for (const child of children.get(id) ?? []) ids.add(child);
    return ids;
  }
  const parents = new Map<string, string>();
  const hidden = new Set<string>();
  const past = new Map<string, PastReview[]>();
  for (const { item, reviewSubject: review } of entries) {
    // A root the operator already filed elsewhere stays there.
    if (!review || (item.parentId && byId.has(item.parentId))) continue;
    const tracker = byId.get(review.trackingTaskId);
    if (!tracker || tracker.item.kind !== 'task' || tracker.reviewSubject) continue;
    const ids = tree(item.id);
    if (ids.has(tracker.item.id)) continue;
    parents.set(item.id, tracker.item.id);
    const unresolved = !review.terminal || (options.keep !== undefined && ids.has(options.keep)) ||
      // A folded branch omits its details. Its count can still be incomplete.
      [...ids].some(id => {
        const entry = byId.get(id)!;
        return !done.has(displayStage(entry) ?? '') || entry.childrenProgress?.incomplete;
      }) ||
      entries.some(e => !ids.has(e.item.id) && e.dependencyIds?.some(dep => ids.has(dep))) ||
      // Keep a backport or release that no other visible task would show.
      external.some(node => {
        const own = node.links.filter(link => ids.has(link.taskId));
        if (!own.length) return false;
        if ('npm' in node) return node.npm.status !== 'published' && own.some(link => link.condition);
        const state = node.fresh ? node.state : 'unknown';
        const settled = state === 'merged' || state === 'closed' || node.lastKnown?.state === 'merged';
        return !settled && !node.links.some(link => link.taskId === tracker.item.id);
      });
    if (unresolved) continue;
    for (const id of ids) hidden.add(id);
    const reviews = past.get(tracker.item.id) ?? [];
    reviews.push({ id: item.id, title: item.title, head: review.head, stage: displayStage(byId.get(item.id)!) ?? 'Planned' });
    past.set(tracker.item.id, reviews);
  }
  return entries.filter(e => !hidden.has(e.item.id)).map(entry => {
    const { id } = entry.item;
    const parentId = parents.get(id);
    const reviews = past.get(id);
    if (!parentId && !reviews) return entry;
    return { ...entry, ...(parentId && { item: { ...entry.item, parentId } }),
      ...(reviews && { reviewHistory: { reviews, open: options.open?.has(id) ?? false } }) };
  });
}
