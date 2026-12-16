import ELK, { type ElkNode, type ElkExtendedEdge } from 'elkjs/lib/elk.bundled.js';
import type { Position } from '../core/planning.js';
import { width } from './layout';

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
  for (const direction of children.length > 3 ? ['DOWN', 'RIGHT'] : ['DOWN']) {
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
    const aligned = align(graph?.children ?? [], new Map(vertices.map(v => [v.id, v.height])));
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
      const scale = Math.min(w / totalWidth, h / y);
      if (scale <= best) continue;
      best = scale;
      positions = grid;
      for (const [id, point] of aligned.points) {
        positions.set(id, { x: point.x + offset(aligned.columns), y: point.y });
      }
    }
  }
  return positions;
}
