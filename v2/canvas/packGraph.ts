import { orderedRows, type DisplayNode, type DisplayGraph, type Geometry } from './displayGraph.js';
import { boundary } from './groups.js';

const gap = 40;
const inset = 16;
type Block = { width: number; height: number; place: (x: number, y: number) => void };

export function packGraph(graph: DisplayGraph, available: number): Geometry[] {
  const byId = new Map(graph.nodes.map(node => [node.id, node]));
  const result: Geometry[] = [];
  const attached = new Map<string, DisplayNode[]>();
  const detached: DisplayNode[] = [];
  const owner = new Map<string, string>();
  const children = new Map<string | undefined, string[]>();
  for (const node of graph.nodes) {
    if (node.sideOf) {
      const list = attached.get(node.sideOf) ?? [];
      list.push(node);
      attached.set(node.sideOf, list);
    } else if (node.kind === 'pr' || node.kind === 'npm' || node.kind === 'issue') {
      detached.push(node);
    } else {
      if (node.parentId) owner.set(node.id, node.parentId);
      const siblings = children.get(node.parentId) ?? [];
      siblings.push(node.id);
      children.set(node.parentId, siblings);
    }
  }
  for (const [parent, ids] of children) if (parent)
    ids.sort((a, b) => (byId.get(a)!.row ?? Infinity) - (byId.get(b)!.row ?? Infinity));
  // Lift cross-frame dependencies only for rank calculation.
  const needs = new Map<string, Set<string>>();
  const localOrder = new Map<string, Set<string>>();
  // Reading order only. A gate on a delivery must never turn into a
  // dependency on the task, or prevent work on a draft in parallel.
  const lane = (id: string) => byId.get(id)?.sideOf ?? id;
  for (const edge of graph.edges) {
    if (edge.kind !== 'dependency' && edge.kind !== 'order') continue;
    if (edge.kind === 'order' && lane(edge.source) === lane(edge.target)) {
      const set = localOrder.get(edge.source) ?? new Set();
      set.add(edge.target);
      localOrder.set(edge.source, set);
      continue;
    }
    const [from, to] = edge.kind === 'order'
      ? boundary(lane(edge.target), lane(edge.source), owner)
      : boundary(edge.source, edge.target, owner);
    if (from === to || owner.get(from) !== owner.get(to)) continue;
    const set = needs.get(to) ?? new Set();
    set.add(from);
    needs.set(to, set);
  }
  for (const [id, side] of attached) {
    if (!side.some(n => localOrder.has(n.id))) continue;
    attached.set(id, orderedRows(side, n => localOrder.get(n.id) ?? []));
  }
  // A short terminal branch can share the prerequisite's row. Keep
  // the continuing path below it, even on a narrow canvas.
  const after = new Map<string, string[]>();
  for (const [id, deps] of needs) for (const dep of deps) {
    const ids = after.get(dep) ?? [];
    ids.push(id);
    after.set(dep, ids);
  }
  const branches = new Map<string, string>();
  for (const [id, next] of after) {
    if (attached.has(id) || children.has(id) || next.length !== 2) continue;
    const leaf = next.find(k => !after.has(k));
    if (leaf && next.some(k => after.has(k)) && needs.get(leaf)?.size === 1 &&
        !children.has(leaf) && !attached.has(leaf) && byId.get(leaf)!.compact)
      branches.set(id, leaf);
  }
  const narrow = new Set(branches.values());
  function block(id: string, room: number): Block {
    const card = byId.get(id)!;
    const group = children.get(id);
    const top = card.headerHeight ?? 0;
    const inside = group && pack(group, room - inset * 2);
    const w = inside ? Math.max(card.width, inside.width + inset * 2) : card.width;
    const h = inside ? top + inside.height + inset : card.height;
    const side = attached.get(id) ?? [];
    const branch = branches.get(id);
    const sideWidth = branch ? 188 : Math.max(0, ...side.map(n => n.width));
    const sideHeight = branch ? 86 : side.reduce((sum, node) => sum + node.height + inset, -inset);
    return {
      width: w + (sideWidth ? gap + sideWidth : 0), height: Math.max(h, sideHeight),
      place(x, y) {
        const dy = Math.max(0, (sideHeight - h) / 2);
        result.push({ id, x, y: y + dy, width: w, height: h });
        inside?.place(x + inset, y + dy + top);
        if (branch) result.push({ id: branch, x: x + w + gap, y: y + Math.max(0, (h - sideHeight) / 2), width: sideWidth, height: sideHeight });
        let sideY = y + Math.max(0, (h - sideHeight) / 2);
        for (const node of side) {
          result.push({ id: node.id, x: x + w + gap, y: sideY, width: node.width, height: node.height });
          sideY += node.height + inset;
        }
      },
    };
  }

  function pack(ids: string[], room: number): Block {
    const remaining = new Set(ids.filter(id => !narrow.has(id)));
    const placed: { center: boolean; node: Block; x: number; y: number }[] = [];
    let y = 0, span = 0;
    while (remaining.size) {
      const rank = [...remaining].filter(id => ![...needs.get(id) ?? []].some(dep => remaining.has(dep)));
      // Collapsing independent trees into frames can introduce a cycle
      // even in a valid task DAG. Keep every frame visible in that case.
      if (!rank.length) rank.push(remaining.values().next().value!);
      const fork = rank.length > 1 && [...needs.get(rank[0]) ?? []].some(dep =>
        rank.every(id => needs.get(id)?.has(dep)));
      const join = rank.length > 1 && (after.get(rank[0]) ?? []).some(next =>
        rank.every(id => needs.get(next)?.has(id)));
      // Keep a pair of parallel tasks together on phones, even inside a frame.
      const budget = fork || join ? Math.max(room, byId.get(rank[0])!.width * 2 + gap) : room;
      let x = 0, rowHeight = 0;
      for (const id of rank) {
        remaining.delete(id);
        const node = block(id, room);
        if (x && x + node.width > budget) {
          y += rowHeight + gap;
          x = rowHeight = 0;
        }
        const center = rank.length === 1 && !branches.has(id) &&
          ((after.get(id)?.length ?? 0) > 1 || (needs.get(id)?.size ?? 0) > 1);
        placed.push({ node, x, y, center });
        span = Math.max(span, x + node.width);
        x += node.width + gap;
        rowHeight = Math.max(rowHeight, node.height);
      }
      y += rowHeight + gap;
    }
    return { width: span, height: y - gap, place(left, top) {
      for (const p of placed) p.node.place(left + (p.center ? (span - p.node.width) / 2 : p.x), top + p.y);
    } };
  }
  const root = pack(children.get(undefined) ?? [], available);
  root.place(0, 0);
  // Resources shared across groups belong outside their frames.
  let x = 0, y = root.height + 88, rowHeight = 0;
  for (const node of detached) {
    if (x && x + node.width > root.width) {
      x = 0;
      y += rowHeight + 44;
      rowHeight = 0;
    }
    result.push({ id: node.id, x, y, width: node.width, height: node.height });
    x += node.width + 36;
    rowHeight = Math.max(rowHeight, node.height);
  }
  return result;
}
