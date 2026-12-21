import type { SpaceView, Position } from '../core/planning.js';
import type { DisplayEntry } from './reviewGroups.js';
import { checklistHeight } from './layout.js';

type Entry = SpaceView['entries'][number];
export type CardBox = { entry: DisplayEntry; position: Position; height: number };
export type Frame = { width: number; height: number; rows: Entry['rows']; count: number };

export function structure(cards: CardBox[]) {
  const byId = new Map(cards.map(c => [c.entry.item.id, c]));
  const header = (id: string) => {
    const rows = byId.get(id)!.entry.rows?.filter(r => !r.childId || !byId.has(r.childId)) ?? [];
    return { rows, height: 60 + checklistHeight(rows) };
  };
  return { byId, header };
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
