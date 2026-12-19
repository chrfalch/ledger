import ELK, { type ElkNode, type ElkExtendedEdge } from 'elkjs/lib/elk.bundled.js';
import type { Position } from '../core/planning.js';
import { width } from './layout.js';

type Vertex = { id: string; height: number; width?: number; parent?: string; dependencies?: string[]; band: number };
const elk = new ELK();
const pitch = 320;
export function columnsFor(graphWidth: number, zoom = 1) {
  return Math.max(1, Math.floor((graphWidth / zoom + 56) / pitch));
}
const roundUp = (height: number) => Math.ceil(height / 20) * 20;

// Give ELK identical cells so a folded card cannot shift its neighbours.
// Preserve layer order, then reclaim vertical space using real row heights.
function align(nodes: ElkNode[], heights: Map<string, number>) {
  const rows = new Map<number, Map<number, string>>();
  let columns = 0;
  for (const node of [...nodes].sort((a, b) => a.x! - b.x!)) {
    const rank = Math.round(node.y! / pitch);
    const row = rows.get(rank) ?? new Map<number, string>();
    let column = Math.round(node.x! / pitch);
    while (row.has(column)) column++;
    row.set(column, node.id);
    rows.set(rank, row);
    columns = Math.max(columns, column + 1);
  }
  const points = new Map<string, Position>();
  let height = 0;
  for (const [, row] of [...rows].sort(([a], [b]) => a - b)) {
    if (height) height += 60;
    for (const [column, id] of row) points.set(id, { x: column * pitch, y: height });
    height += roundUp(Math.max(...[...row.values()].map(id => heights.get(id)!)));
  }
  return { points, height, columns };
}

// Bend the drawing at layer boundaries. Alternate the direction of each
// strip so consecutive layers meet at the turn instead of crossing the board.
function* drawings(nodes: ElkNode[], down: boolean, maxColumns: number) {
  yield nodes;
  const along = (n: ElkNode) => down ? n.y! : n.x!;
  const across = (n: ElkNode) => down ? n.x! : n.y!;
  const levels = new Map<number, ElkNode[]>();
  for (const node of [...nodes].sort((a, b) => along(a) - along(b))) {
    const key = Math.round(along(node) / pitch);
    if (!levels.has(key)) levels.set(key, []);
    levels.get(key)!.push(node);
  }
  const layers = [...levels.values()].map(layer => layer.sort((a, b) => across(a) - across(b)));
  // Bound the number of ELK alternatives even on deep dependency chains.
  const lengths = new Set([Math.max(1, layers.length)]);
  for (let strips = 2; strips <= Math.min(16, layers.length); strips++) {
    lengths.add(Math.ceil(layers.length / strips));
  }
  if (!down) lengths.add(maxColumns);
  for (const length of lengths) {
    const wrapped: ElkNode[] = [];
    let offset = 0;
    for (let start = 0; start < layers.length; start += length) {
      const strip = layers.slice(start, start + length);
      const reverse = (start / length) % 2 === 1;
      // ELK leaves empty lanes for routing. Curved edges do not use its
      // routing channels, so compact each strip while retaining lane order.
      const lanes = Math.max(...strip.map(layer => layer.length));
      strip.forEach((layer, i) => {
        const inset = Math.floor((lanes - layer.length) / 2);
        layer.forEach((node, j) => {
          const a = (reverse ? length - 1 - i : i) * pitch;
          const b = offset + (inset + j) * pitch;
          wrapped.push({ id: node.id, x: down ? b : a, y: down ? a : b });
        });
      });
      offset += lanes * pitch;
    }
    yield wrapped;
  }
}

// Keep linked cards together. Compare ELK orientations and grid widths in
// board coordinates before committing a single set of draggable positions.
export async function layered(vertices: Vertex[], w: number, h: number) {
  const maxColumns = Math.min(vertices.length || 1, columnsFor(w));
  const edges: ElkExtendedEdge[] = [];
  const ids = new Set(vertices.map(v => v.id));
  const linked = new Set<string>();
  for (const { id, parent, dependencies } of vertices) {
    for (const source of new Set([parent, ...dependencies ?? []])) {
      if (!source || !ids.has(source)) continue;
      edges.push({ id: 'link:' + edges.length, sources: [source], targets: [id] });
      linked.add(source);
      linked.add(id);
    }
  }
  const children = vertices.filter(v => linked.has(v.id)).map(({ id }) => ({ id, height: width, width }));
  const loose = vertices.filter(v => !linked.has(v.id));
  const bands = stages.map((_, b) => loose.filter(v => v.band === b)).filter(b => b.length);
  const widths = new Map(vertices.map(v => [v.id, v.width ?? width]));
  let best = -Infinity;
  let positions = new Map<string, Position>();
  for (const direction of children.length > 1 ? ['DOWN', 'RIGHT'] : ['DOWN']) {
    const graph: ElkNode | undefined = children.length ? await elk.layout({
      id: 'canvas:root', children, edges,
      layoutOptions: {
        'elk.algorithm': 'layered', 'elk.direction': direction,
        'elk.aspectRatio': String(w / h),
        'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES',
        'elk.layered.nodePlacement.bk.fixedAlignment': 'BALANCED',
        'elk.spacing.nodeNode': '56', 'elk.layered.spacing.nodeNodeBetweenLayers': '56',
        'elk.spacing.componentComponent': '56', 'elk.padding': '[top=0,left=0,bottom=0,right=0]',
      },
    }) : undefined;
    const original = graph?.children ?? [];
    const heights = new Map(vertices.map(v => [v.id, v.height]));
    for (const nodes of drawings(original, direction === 'DOWN', maxColumns)) {
      const aligned = align(nodes, heights);
      if (aligned.columns > maxColumns) continue;
      for (let cols = 1; cols <= Math.min(maxColumns, Math.max(1, ...bands.map(b => b.length))); cols++) {
        const columns = Math.max(aligned.columns, cols);

        let y = aligned.height;
        const grid = new Map<string, Position>();
        const offset = (count: number) => Math.floor((columns - count) / 2) * pitch;
        for (const band of bands) {
          if (y) y += 60;
          for (let i = 0; i < band.length; i += cols) {
            const row = band.slice(i, i + cols);
            row.forEach(({ id }, j) => grid.set(id, { x: offset(cols) + j * pitch, y }));
            y += roundUp(Math.max(...row.map(v => v.height))) + 40;
          }
          y -= 40;
        }
        for (const [id, point] of aligned.points) {
          grid.set(id, { x: point.x + offset(aligned.columns), y: point.y });
        }
        // Expand only columns containing a wider group.
        const spans = Array<number>(columns).fill(pitch);
        for (const [id, p] of grid) spans[p.x / pitch] = Math.max(spans[p.x / pitch], roundUp(widths.get(id)! + 56));
        let totalWidth = 0;
        const starts = spans.map(span => { const x = totalWidth; totalWidth += span; return x; });
        totalWidth -= 56;
        // Keep the straightforward drawing for marginal gains.
        const scale = Math.min(w / totalWidth, h / y) * (nodes === original ? 1 : 0.94);
        if (scale <= best) continue;
        best = scale;
        positions = grid;
        for (const p of positions.values()) p.x = starts[p.x / pitch];
      }
    }
  }
  // Wide parallel layers can exceed the cap in every ELK orientation.
  if (!positions.size && vertices.length) {
    const order = new Map(vertices.map((v, i) => [v.id, { x: i * pitch, y: 0 }]));
    return stageRows(vertices, order, w);
  }
  return positions;
}

import { stage, stages, structure, type CardBox } from './groups.js';

// Keep ELK's reading order within each stage. Reflow only the outer
// boxes, measuring full frame widths so a wide tree needn't reserve a
// mostly empty column in every other stage.
function stageRows(vertices: Vertex[], drawing: Map<string, Position>, w: number) {
  const bands = stages.map((_, i) => vertices.filter(v => v.band === i)).filter(b => b.length);
  for (const band of bands) band.sort((a, b) => {
    const p = drawing.get(a.id)!, q = drawing.get(b.id)!;
    return p.y - q.y || p.x - q.x;
  });
  return packRows(bands, w);
}

function packRows(bands: Vertex[][], w: number) {
  const span = (v: Vertex) => roundUp((v.width ?? width) + 56);
  const cap = Math.max(...bands.flat().map(span), Math.floor((w + 56) / 20) * 20);
  const points = new Map<string, Position>();
  let y = 0;
  for (const band of bands) {
    let x = 0, height = 0;
    for (const v of band) {
      if (x + span(v) > cap) {
        y += height + 60;
        x = height = 0;
      }
      points.set(v.id, { x, y });
      x += span(v);
      height = Math.max(height, roundUp(v.height));
    }
    y += height + 160;
  }
  return points;
}

// Rank explicit prerequisite chains before packing cards with no links by status.
function dependencyRows(vertices: Vertex[], w: number) {
  const linked = new Set(vertices.flatMap(v => v.dependencies?.length ? [v.id, ...v.dependencies] : []));
  let remaining = vertices.filter(v => linked.has(v.id));
  if (!remaining.length) return undefined;
  const pending = new Set(remaining.map(v => v.id));
  const levels: Vertex[][] = [];
  while (remaining.length) {
    const level = remaining.filter(v => !v.dependencies?.some(id => pending.has(id)));
    // Independent task chains can form a cycle when projected onto whole frames.
    if (!level.length) return undefined;
    levels.push(level);
    for (const v of level) pending.delete(v.id);
    remaining = remaining.filter(v => pending.has(v.id));
  }
  const loose = stages.map((_, band) => vertices.filter(v => !linked.has(v.id) && v.band === band))
    .filter(band => band.length);
  return packRows([...levels, ...loose], w);
}

// Lay out the direct members of each frame first. A dependency crossing
// a boundary constrains the two enclosing boxes at their common level.
export async function arrangeTree(cards: CardBox[], w: number, h: number) {
  const { byId, groups, header } = structure(cards);
  const members = new Set([...groups.values()].flat());
  async function pack(ids: string[], nested: boolean, available = w) {
    const local = new Map<string, Position>();
    const sizes = new Map<string, { width: number; height: number; points: Map<string, Position> }>();
    const holder = new Map<string, string>();
    for (const id of ids) {
      const kids = groups.get(id);
      holder.set(id, id);
      if (!kids) {
        sizes.set(id, { width, height: byId.get(id)!.height, points: new Map() });
        continue;
      }
      const child = await pack(kids, true, Math.max(width, available - 40));
      const inset = roundUp(header(id).height) + 20;
      for (const [key, pos] of child.points) {
        holder.set(key, id);
        pos.x += 20;
        pos.y += inset;
      }
      sizes.set(id, { width: child.width + 40, height: child.height + inset + 20, points: child.points });
    }
    const deps = new Map<string, Set<string>>();
    const prerequisites = new Map<string, Set<string>>();
    for (const [key, id] of holder) {
      const entry = byId.get(key)!.entry;
      for (const dep of [entry.item.parentId, ...entry.dependencyIds ?? []]) {
        const from = dep && holder.get(dep);
        if (!from || from === id) continue;
        if (!deps.has(id)) deps.set(id, new Set());
        deps.get(id)!.add(from);
        if (dep && entry.dependencyIds?.includes(dep)) {
          if (!prerequisites.has(id)) prerequisites.set(id, new Set());
          prerequisites.get(id)!.add(from);
        }
      }
    }
    const vertices = ids.map(id => ({
      id, ...sizes.get(id)!, dependencies: [...deps.get(id) ?? []],
      band: nested ? 0 : stage(byId.get(id)!.entry),
    }));
    const positions = dependencyRows(vertices.map(v => ({ ...v, dependencies: [...prerequisites.get(v.id) ?? []] })), available)
      ?? stageRows(vertices, await layered(vertices, available, h), available);
    let right = 0, bottom = 0;
    for (const [id, pos] of positions) {
      const size = sizes.get(id)!;
      local.set(id, pos);
      right = Math.max(right, pos.x + size.width);
      bottom = Math.max(bottom, pos.y + size.height);
      for (const [child, p] of size.points) local.set(child, { x: pos.x + p.x, y: pos.y + p.y });
    }
    return { width: right, height: bottom, points: local };
  }
  return (await pack([...byId.keys()].filter(id => !members.has(id)), false)).points;
}
