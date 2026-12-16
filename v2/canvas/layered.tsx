import ELK, { type ElkNode, type ElkExtendedEdge } from 'elkjs/lib/elk.bundled.js';
import type { Position } from '../core/planning.js';
import { width } from './layout';

type Vertex = { id: string; height: number; parent?: string; dependencies?: string[]; band: number };
const elk = new ELK();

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
  const children = vertices.filter(v => linked.has(v.id)).map(({ id, height }) => ({ id, height, width }));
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
        'elk.spacing.nodeNode': '32', 'elk.layered.spacing.nodeNodeBetweenLayers': '68',
        'elk.spacing.componentComponent': '44',
      },
    }) : undefined;
    const gap = 24;
    for (let cols = 1; cols <= Math.max(1, ...bands.map(b => b.length)); cols++) {
      const gridWidth = bands.length ? cols * (width + gap) - gap : 0;
      const totalWidth = Math.max(graph?.width ?? 0, gridWidth);
      let y = graph?.height ?? 0;
      const grid = new Map<string, Position>();
      for (const band of bands) {
        if (y) y += 56;
        for (let i = 0; i < band.length; i += cols) {
          const row = band.slice(i, i + cols);
          row.forEach(({ id }, j) => grid.set(id, { x: (totalWidth - gridWidth) / 2 + j * (width + gap), y }));
          y += Math.max(...row.map(v => v.height)) + gap;
        }
        y -= gap;
      }
      const scale = Math.min(w / totalWidth, h / y);
      if (scale <= best) continue;
      best = scale;
      positions = grid;
      for (const node of graph?.children ?? []) {
        positions.set(node.id, { x: node.x! + (totalWidth - graph!.width!) / 2, y: node.y! });
      }
    }
  }
  return positions;
}
