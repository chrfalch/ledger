import type { SpaceView } from './planning.js';

// A folded card is still visible. Only its descendants lose their connectors.
export function visibleTaskIds(entries: SpaceView['entries']) {
  const tasks = new Map(entries.filter(e => e.item.kind === 'task').map(e => [e.item.id, e]));
  const visible = new Set(tasks.keys());
  const folded = entries.filter(e => e.placement.folded);
  while (folded.length) {
    for (const { childId } of folded.pop()!.rows ?? []) {
      if (childId && visible.delete(childId)) folded.push(tasks.get(childId)!);
    }
  }
  return visible;
}
