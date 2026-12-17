import type { Position, SpaceView } from '../core/planning.js';

type Entry = SpaceView['entries'][number];
export const width = 264;
const gap = 40;
const stride = width + gap;
const rowHeight = 32;
const visibleRows = 4;

export function expandedHeight({ item, rows }: Entry) {
  if (item.kind === 'idea' && item.description?.context) return 188;
  return 132 + (item.kind === 'task' ? rowHeight * (1 + Math.min(rows?.length ?? 0, visibleRows)) : 0);
}

// React Flow's parentId moves children with their parent. Keep the planning
// tree separate so dragging a card writes only that card's placement.
export function layout(entries: Entry[], compact: boolean) {
  const roots = entries.filter(({ item }) => !item.parentId);
  const children = new Map<string, Entry[]>();
  const reserved: (Position & { height: number })[] = [];
  for (const entry of entries) {
    const { item, placement } = entry;
    if (placement.position) reserved.push({ ...placement.position, height: expandedHeight(entry) });
    if (item.parentId) {
      const siblings = children.get(item.parentId) ?? [];
      siblings.push(entry);
      children.set(item.parentId, siblings);
    }
  }

  // Give sibling branches separate columns so their connectors don't run
  // through one another. Explicitly positioned cards reserve their own space.
  const spans = new Map<string, number>();
  function measure({ item }: Entry): number {
    const branch = children.get(item.id) ?? [];
    const span = Math.max(1, branch.reduce((sum, child) => sum + measure(child), 0));
    spans.set(item.id, span);
    return span;
  }

  const cards: { entry: Entry; position: Position; height: number }[] = [];
  reserved.sort((a, b) => a.y - b.y);
  function place(entry: Entry, x: number, y: number, hidden: boolean) {
    const { item, placement } = entry;
    const height = expandedHeight(entry);
    if (placement.position) {
      ({ x, y } = placement.position);
    } else {
      // Reserve expanded sizes even for folded and hidden cards. Unfolding
      // then restores the same layout without moving any other branches.
      for (const p of reserved) {
        if (p.y >= y + height + 12) break;
        if (Math.abs(p.x - x) < width + 12 && y < p.y + p.height + 12) y = p.y + p.height + gap;
      }
      const index = reserved.findIndex(p => p.y > y);
      reserved.splice(index < 0 ? reserved.length : index, 0, { x, y, height });
    }
    if (!hidden) cards.push({ entry, position: { x, y }, height: placement.folded ? 52 : height });
    let left = x - (spans.get(item.id)! - 1) * stride / 2;
    for (const child of children.get(item.id) ?? []) {
      const span = spans.get(child.item.id)!;
      place(child, left + (span - 1) * stride / 2, y + height + gap, hidden || placement.folded);
      left += span * stride;
    }
  }
  const columns = compact ? 1 : Math.min(3, Math.ceil(Math.sqrt(roots.length)));
  let column = 0;
  for (const root of roots) {
    const span = measure(root);
    if (column + span > columns) column = 0;
    place(root, (column + (span - 1) / 2) * stride, 0, false);
    column += span;
  }
  return cards;
}
