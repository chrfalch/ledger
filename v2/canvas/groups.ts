import { displayStage } from '../core/parent-progress.js';
import type { SpaceView, Position } from '../core/planning.js';
import { width } from './layout.js';

type Entry = SpaceView['entries'][number];
export type CardBox = { entry: Entry; position: Position; height: number };
export const stages = ['Verified', 'Working', 'Review', 'Planned', 'Waiting', 'Blocked', 'Deferred', 'Ideas'];
export function stage(entry: Entry) {
  return stages.indexOf(entry.item.kind === 'idea' ? 'Ideas' : displayStage(entry) ?? 'Planned');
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

// A new child has no saved coordinates. Keep intact frames and manual
// layouts, repacking only incomplete sibling sets or colliding headers.
// The projection is transient until the operator explicitly saves a layout.
export function accommodate(cards: CardBox[], compact: boolean) {
  const { byId, groups, header } = structure(cards);
  const nested = new Set(cards.map(c => c.entry.item.parentId));
  const candidates = new Set<string>();
  for (const [id, ids] of groups) {
    const parent = byId.get(id)!;
    if (parent.entry.item.parentId || ids.some(child => nested.has(child))) continue;
    if (ids.some(child => {
      const c = byId.get(child)!;
      return !c.entry.placement.position || (c.position.x >= parent.position.x + 12 &&
        c.position.x < parent.position.x + width && c.position.y >= parent.position.y &&
        c.position.y < parent.position.y + header(id).height + 8);
    })) candidates.add(id);
  }
  const result = cards.map(c => ({ ...c, position: { ...c.position } }));
  const lookup = new Map(result.map(c => [c.entry.item.id, c]));
  const fixed = result.filter(c => !candidates.has(c.entry.item.parentId ?? c.entry.item.id));
  const { boxes, owner } = frames(fixed);
  type Rect = Position & { width: number; height: number };
  const taken: Rect[] = [];
  function place(position: Position, w: number, h: number) {
    const { x } = position;
    let { y } = position;
    for (const r of taken) {
      if (x < r.x + r.width && x + w > r.x && y < r.y + r.height && y + h > r.y)
        y = r.y + r.height + 40;
    }
    taken.push({ x, y, width: w, height: h });
    taken.sort((a,b) => a.y - b.y);
    return y;
  }
  // A saved frame moves as one rectangle if another card grew over it.
  const offsets = new Map<string, number>();
  for (const card of [...fixed].sort((a,b) => a.position.y - b.position.y)) {
    const id = card.entry.item.id;
    if (owner.has(id)) continue;
    const size = boxes.get(id);
    offsets.set(id, place(card.position, size?.width ?? width, size?.height ?? card.height) - card.position.y);
  }
  for (const card of fixed) {
    let root = card.entry.item.id;
    while (owner.has(root)) root = owner.get(root)!;
    card.position.y += offsets.get(root)!;
  }
  for (const id of candidates) {
    const parent = lookup.get(id)!;
    const children = groups.get(id)!.map(key => lookup.get(key)!);
    const cols = compact ? 2 : Math.min(5, Math.ceil(Math.sqrt(children.length)));
    let y = Math.ceil(header(id).height / 20) * 20 + 20;
    for (let i = 0; i < children.length; i += cols) {
      const line = children.slice(i, i + cols);
      line.forEach((child,j) => { child.position = { x: 20 + j * 320, y }; });
      y += Math.max(...line.map(c => c.height)) + 40;
    }
    parent.position.y = place(parent.position, (cols - 1) * 320 + width + 40, y - 20);
    for (const child of children) {
      child.position.x += parent.position.x;
      child.position.y += parent.position.y;
    }
  }
  return result;
}

// Keep the last displayed coordinates in this view, including unsaved fallback
// positions. Only a deliberate change of saved coordinates moves a survivor.
export function anchorCards(previous: CardBox[], proposed: CardBox[], preview = false) {
  if (!previous.length) return proposed;
  const prior = new Map(previous.map(c => [c.entry.item.id, c]));
  const unfolding = new Set<string>();
  // Unfolding restores that whole branch, including enclosing frames.
  if (!preview) for (const { entry: { item, placement } } of proposed) {
    if (placement.folded || !prior.get(item.id)?.entry.placement.folded) continue;
    for (let id: string | undefined = item.id; id; id = prior.get(id)?.entry.item.parentId)
      unfolding.add(id);
  }
  const fixed: CardBox[] = [];
  const incoming: CardBox[] = [];
  for (const card of proposed) {
    const old = prior.get(card.entry.item.id);
    const { id, parentId } = card.entry.item;
    if (unfolding.has(id) || (parentId && unfolding.has(parentId))) {
      unfolding.add(id);
      fixed.push(card);
      continue;
    }
    const saved = card.entry.placement.position;
    const before = old?.entry.placement.position;
    if (!preview && saved && (saved.x !== before?.x || saved.y !== before?.y))
      fixed.push({ ...card, position: saved });
    else if (old) fixed.push({ ...card, position: old.position });
    else incoming.push(card);
  }
  const positions = new Map(fixed.map(c => [c.entry.item.id, c.position]));
  if (incoming.length) {
    const { boxes, owner } = frames(fixed);
    const taken = fixed.filter(c => !owner.has(c.entry.item.id)).map(c => ({
      ...c.position, width: boxes.get(c.entry.item.id)?.width ?? width,
      height: boxes.get(c.entry.item.id)?.height ?? c.height,
    }));
    for (const card of incoming) {
      const { x } = card.position;
      let { y } = card.position;
      taken.sort((a, b) => a.y - b.y);
      for (const r of taken) {
        if (x < r.x + r.width + 12 && x + width + 12 > r.x && y < r.y + r.height + 12 && y + card.height + 12 > r.y)
          y = r.y + r.height + 40;
      }
      taken.push({ x, y, width, height: card.height });
      positions.set(card.entry.item.id, { x, y });
    }
  }
  return proposed.map(c => ({ ...c, position: positions.get(c.entry.item.id)! }));
}
