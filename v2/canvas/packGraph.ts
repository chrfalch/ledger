import type { DisplayGraph, Geometry } from './displayGraph.js';
import { boundary } from './groups.js';

const gap = 40;
const inset = 16;
const deliveryInset = 12;
type Block = { width: number; height: number; place: (x: number, y: number) => void };

export function packGraph(graph: DisplayGraph, available: number): Geometry[] {
  const byId = new Map(graph.nodes.map(node => [node.id, node]));
  const result: Geometry[] = [];
  const sharedBounds = new Map<string, { left: number; right: number }>();
  const attached = new Map<string, string[]>();
  const owner = new Map<string, string>();
  const children = new Map<string | undefined, string[]>();
  // When a parent's release unlocks one of its own children, place
  // that release in the same rank calculation as the child. A side
  // column beside all descendants would obscure this ordering.
  const ranked = new Set<string>();
  function rankAncestor(id: string, other: string) {
    const parent = byId.get(id)?.sideOf;
    if (!parent || byId.get(other)?.sideOf === parent) return;
    for (let at = byId.get(other)?.parentId; at; at = byId.get(at)?.parentId) {
      if (at === parent) {
        ranked.add(parent);
        return;
      }
    }
  }
  for (const { source, target, kind } of graph.edges) if (kind === 'order') {
    rankAncestor(source, target);
    rankAncestor(target, source);
  }
  const lane = (id: string) => {
    const parent = byId.get(id)?.sideOf;
    return parent && !ranked.has(parent) ? parent : id;
  };
  for (const node of graph.nodes) {
    if (node.sideOf && !ranked.has(node.sideOf)) {
      const list = attached.get(node.sideOf) ?? [];
      list.push(node.id);
      attached.set(node.sideOf, list);
    } else {
      if (node.parentId) owner.set(node.id, node.parentId);
      const siblings = children.get(node.parentId) ?? [];
      siblings.push(node.id);
      children.set(node.parentId, siblings);
    }
  }
  for (const [parent, ids] of children) if (parent)
    ids.sort((a, b) => (byId.get(a)!.row ?? Infinity) - (byId.get(b)!.row ?? Infinity));

  // Rank both the endpoints and their containing blocks. A publication
  // prerequisite can align two tasks without making either task wait.
  const needs = new Map<string, Set<string>>();
  const after = new Map<string, Set<string>>();
  function align(from: string, to: string) {
    if (from === to) return;
    const deps = needs.get(to) ?? new Set();
    deps.add(from);
    needs.set(to, deps);
    const next = after.get(from) ?? new Set();
    next.add(to);
    after.set(from, next);
  }
  for (const { kind, source, target } of graph.edges) {
    // A passive watcher can share a row with the gates of a common
    // resource. It has no role in the task's completion or state.
    if (kind === 'tracking' && owner.get(source) !== owner.get(target)) continue;
    if (lane(source) !== source || lane(target) !== target) align(source, target);
    const [from, to] = boundary(lane(source), lane(target), owner);
    if (owner.get(from) === owner.get(to)) align(from, to);
  }

  function block(id: string, room: number, fork: boolean): Block {
    const card = byId.get(id)!;
    const group = children.get(id);
    const side = attached.get(id);
    // The task renderer owns the left column. Reserve a separate delivery
    // lane inside the same card, below the header for a group.
    const rail = side && pack(side, 0);
    // Stack compact rows inside a narrow card. Keep inbound gates at
    // the top and outgoing gates at the bottom. A through-chain needs
    // its own lane so the path never runs through the task title.
    if (card.compact && side && rail && !group) {
      const incoming = side.some(key => [...needs.get(key) ?? []].some(dep => !side.includes(dep)));
      const outgoing = side.some(key => [...after.get(key) ?? []].some(dep => !side.includes(dep)));
      if (!incoming || !outgoing) {
        const width = Math.max(card.width, rail.width + 2 * deliveryInset);
        const extra = rail.height + 2 * deliveryInset;
        return { width, height: card.height + extra, place(x, y) {
          result.push({ id, x, y, width, height: card.height + extra,
            contentTop: incoming ? extra : 0 });
          rail.place(x + (width - rail.width) / 2, y + deliveryInset + (incoming ? 0 : card.height));
        } };
      }
    }
    // On a shared fork, put the receiving delivery above the task
    // content. The arrow lands directly on it and both branches stay
    // readable on a phone. Keep outgoing chains in the side lane.
    if (fork && !group && side?.length === 1 && rail &&
        needs.has(side[0]) && !after.has(side[0]) && rail.width + deliveryInset * 2 <= card.width) {
      const width = card.width;
      const contentTop = rail.height + 2 * deliveryInset;
      const height = card.height + contentTop;
      return { width, height, place(x, y) {
        result.push({ id, x, y, width, height, contentTop });
        rail.place(x + (width - rail.width) / 2, y + deliveryInset);
      } };
    }
    const extra = rail ? rail.width + 2 * deliveryInset : 0;
    const inside = group && pack(group, room - inset * 2 - extra);
    const contentWidth = inside ? Math.max(card.width, inside.width + inset * 2) : card.width;
    const top = card.headerHeight ?? 0;
    const contentHeight = inside ? inside.height + inset : card.height;
    const bodyHeight = Math.max(contentHeight, rail ? rail.height + 2 * deliveryInset : 0);
    const width = contentWidth + extra;
    const height = top + bodyHeight;
    return {
      width, height,
      place(x, y) {
        result.push({ id, x, y, width, height });
        if (inside) inside.place(x + (contentWidth - inside.width) / 2, y + top);
        rail?.place(x + contentWidth + deliveryInset, y + top + deliveryInset);
      },
    };
  }

  function pack(ids: string[], room: number): Block {
    const remaining = new Set(ids);
    const placed: { id: string; center: boolean; node: Block; x: number; y: number }[] = [];
    let y = 0, span = 0;
    while (remaining.size) {
      const rank = [...remaining].filter(id => ![...needs.get(id) ?? []].some(dep => remaining.has(dep)));
      // Collapsing independent trees into frames can introduce a cycle
      // even in a valid task DAG. Keep every frame visible in that case.
      if (!rank.length) rank.push(remaining.values().next().value!);
      // When independent roots wrap, keep chain starts beside the next
      // rank so their arrows do not run underneath unrelated cards.
      if (rank.some(id => after.has(id)) && rank.every(id => !needs.has(id)))
        rank.sort((a, b) => Number(after.has(a)) - Number(after.has(b)));
      const fork = rank.length > 1 && [...needs.get(rank[0]) ?? []].some(dep =>
        rank.every(id => needs.get(id)?.has(dep)));
      const join = rank.length > 1 && [...after.get(rank[0]) ?? []].some(next =>
        rank.every(id => after.get(id)?.has(next)));
      // Use actual packed widths so paired tasks stay parallel even when
      // one embeds a release or both have a lane full of deliveries.
      const row = rank.map(id => block(id, room, fork));
      const budget = fork || join ? Math.max(room, row[0].width + gap + row[1].width) : room;
      let x = 0, rowHeight = 0;
      for (const [index, node] of row.entries()) {
        remaining.delete(rank[index]);
        if (x && x + node.width > budget) {
          y += rowHeight + gap;
          x = rowHeight = 0;
        }
        placed.push({ id: rank[index], node, x, y, center: rank.length === 1 });
        span = Math.max(span, x + node.width);
        x += node.width + gap;
        rowHeight = Math.max(rowHeight, node.height);
      }
      y += rowHeight + gap;
    }
    return { width: span, height: y - gap, place(left, top) {
      for (const p of placed) {
        const node = byId.get(p.id)!;
        if (p.center && lane(p.id) === p.id && (node.kind === 'pr' || node.kind === 'npm' || node.kind === 'issue'))
          sharedBounds.set(node.id, { left, right: left + span });
        p.node.place(left + (p.center ? (span - p.node.width) / 2 : p.x), top + p.y);
      }
    } };
  }
  const root = pack(children.get(undefined) ?? [], available);
  root.place(0, 0);
  // Centre a shared resource over the actual receiving ports, which
  // may be offset to the right of the task centres. Move only singleton
  // ranks and stay within the containing frame.
  const boxes = new Map(result.map(box => [box.id, box]));
  const ports = new Map<string, Geometry[]>();
  for (const { source, target } of graph.edges) {
    if (!sharedBounds.has(source)) continue;
    const box = boxes.get(target)!;
    const targets = ports.get(source) ?? [];
    targets.push(box);
    ports.set(source, targets);
  }
  for (const id of [...ports.keys()].sort((a, b) => boxes.get(b)!.y - boxes.get(a)!.y)) {
    const xs = ports.get(id)!.map(target => target.x + target.width / 2);
    const { left, right } = sharedBounds.get(id)!;
    const box = boxes.get(id)!;
    const x = (Math.min(...xs) + Math.max(...xs) - box.width) / 2;
    box.x = Math.max(left, Math.min(x, right - box.width));
  }
  return result;
}
