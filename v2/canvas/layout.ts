import type { SpaceView } from '../core/planning.js';

type Entry = SpaceView['entries'][number];
export const width = 264;
const rowHeight = 32;
const visibleRows = 4;

export function checklistHeight(rows: Entry['rows']) {
  return rowHeight * Math.min(rows?.length ?? 0, visibleRows);
}

export function expandedHeight({ item, rows }: Entry) {
  if (item.kind === 'idea' && item.description?.context) return 188;
  return 132 + (item.kind === 'task' ? checklistHeight(rows) : 0);
}

// Preserve task order and respect folded ancestors independently of legacy positions.
export function layout(entries: Entry[]) {
  const byId = new Map(entries.map(e => [e.item.id, e]));
  return entries.filter(({ item }) => {
    for (let id = item.parentId; id; id = byId.get(id)?.item.parentId) {
      if (byId.get(id)?.placement.folded) return false;
    }
    return true;
  }).map(entry => ({ entry, position: { x: 0, y: 0 },
    height: entry.placement.folded ? 52 : expandedHeight(entry) }));
}
