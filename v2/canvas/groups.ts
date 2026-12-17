import type { SpaceView, Position } from '../core/planning.js';
import { width } from './layout.js';

type Entry = SpaceView['entries'][number];
export type CardBox = { entry: Entry; position: Position; height: number };
export const stages = ['Verified', 'Working', 'Review', 'Planned', 'Blocked', 'Ideas'];
export function stage(entry: Entry) {
  return stages.indexOf(entry.item.kind === 'idea' ? 'Ideas' : entry.updates?.[0]?.stage ?? 'Planned');
}

export function structure(cards: CardBox[]) {
  const byId = new Map(cards.map(c => [c.entry.item.id, c]));
  const children = new Map<string, string[]>();
  for (const { entry: { item } } of cards) {
    if (!item.parentId || !byId.has(item.parentId)) continue;
    const siblings = children.get(item.parentId) ?? [];
    siblings.push(item.id);
    children.set(item.parentId, siblings);
  }
  const groups = new Map([...children].filter(([, ids]) => ids.length >= 2 && ids.length <= 30));
  const header = (id: string) => {
    const rows = byId.get(id)!.entry.rows?.filter(r => !r.childId || !byId.has(r.childId)) ?? [];
    return { rows, height: 60 + Math.min(rows.length, 4) * 32 + (rows.length ? 36 : 0) };
  };
  return { byId, groups, header };
}

export function boundary(source: string, target: string, owner: Map<string, string>) {
  const chain = (id: string) => {
    const path = [id];
    while (owner.has(id)) path.push(id = owner.get(id)!);
    return path;
  };
  const a = chain(source), b = chain(target);
  while (a.length > 1 && b.length > 1 && a.at(-1) === b.at(-1)) { a.pop(); b.pop(); }
  return [a.at(-1)!, b.at(-1)!];
}

// Recognize saved frames from their inset. A legacy free-form layout stays
// untouched until Auto layout. Never enclose an unrelated card.
export function frames(cards: CardBox[]) {
  const { byId, groups, header } = structure(cards);
  const boxes = new Map<string, { width: number; height: number; rows: Entry['rows']; count: number }>();
  const owner = new Map<string, string>();
  for (const { entry: { item }, position } of [...cards].reverse()) {
    const ids = groups.get(item.id);
    if (!ids) continue;
    const children = ids.map(id => byId.get(id)!);
    const { rows, height } = header(item.id);
    const left = position.x, top = position.y;
    if (children.some(c => c.position.x < left + 12 || c.position.y < top + height + 8)) continue;
    const right = Math.max(...children.map(c => c.position.x + (boxes.get(c.entry.item.id)?.width ?? width))) + 20;
    const bottom = Math.max(...children.map(c => c.position.y + (boxes.get(c.entry.item.id)?.height ?? c.height))) + 20;
    const ancestors = new Set<string>();
    for (let at = item.parentId; at; at = byId.get(at)?.entry.item.parentId) ancestors.add(at);
    if (cards.some(c => {
      const id = c.entry.item.id;
      if (ancestors.has(id) || id === item.id || ids.includes(id) || owner.has(id)) return false;
      return c.position.x < right && c.position.y < bottom &&
        c.position.x + (boxes.get(id)?.width ?? width) > left && c.position.y + (boxes.get(id)?.height ?? c.height) > top;
    })) continue;
    boxes.set(item.id, { width: right - left, height: bottom - top, rows, count: ids.length });
    for (const id of ids) owner.set(id, item.id);
  }
  return { boxes, owner };
}
