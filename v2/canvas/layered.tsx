import ELK, { type ElkNode, type ElkExtendedEdge } from 'elkjs/lib/elk.bundled.js';
import type { Position } from '../core/planning.js';
import { width } from './layout.js';

type Vertex = { id: string; height: number; parent?: string; dependencies?: string[]; band: number };
const elk = new ELK();
const pitch = 320;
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
function* drawings(nodes: ElkNode[], down: boolean) {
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
  const bands = [0, 1, 2, 3].map(b => loose.filter(v => v.band === b)).filter(b => b.length);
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
    for (const nodes of drawings(original, direction === 'DOWN')) {
      const aligned = align(nodes, heights);
      for (let cols = 1; cols <= Math.max(1, ...bands.map(b => b.length)); cols++) {
        const columns = Math.max(aligned.columns, cols);
        const totalWidth = (columns - 1) * pitch + width;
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
        // Keep the straightforward drawing for marginal gains.
        const scale = Math.min(w / totalWidth, h / y) * (nodes === original ? 1 : 0.94);
        if (scale <= best) continue;
        best = scale;
        positions = grid;
        for (const [id, point] of aligned.points) {
          positions.set(id, { x: point.x + offset(aligned.columns), y: point.y });
        }
      }
    }
  }
  return positions;
}
