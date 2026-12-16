import ELK, { type ElkExtendedEdge } from 'elkjs/lib/elk.bundled.js';
import type { Position } from '../core/planning.js';
import { width } from './layout';

export type Vertex = { id: string; height: number; parent?: string; dependencies?: string[] };
const elk = new ELK();

// Like v1, use ELK for placement and React Flow for the curves.
export async function layered(vertices: Vertex[], aspect: number) {
  const edges: ElkExtendedEdge[] = [];
  const ids = new Set(vertices.map(v => v.id));
  for (const { id, parent, dependencies } of vertices) {
    if (parent && ids.has(parent)) edges.push({ id: 'parent:' + id, sources: [parent], targets: [id] });
    for (const source of dependencies ?? []) {
      if (ids.has(source)) edges.push({ id: 'dependency:' + source + ':' + id, sources: [source], targets: [id] });
    }
  }
  const graph = await elk.layout({
    id: 'canvas:root',
    layoutOptions: {
      'elk.algorithm': 'layered',
      'elk.direction': 'DOWN',
      'elk.aspectRatio': String(aspect),
      'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES',
      'elk.layered.nodePlacement.bk.fixedAlignment': 'BALANCED',
      'elk.spacing.nodeNode': '48',
      'elk.layered.spacing.nodeNodeBetweenLayers': '76',
      'elk.spacing.componentComponent': '54',
    },
    children: vertices.map(({ id, height }) => ({ id, height, width })),
    edges,
  });
  const positions = new Map<string, Position>();
  for (const node of graph.children ?? []) positions.set(node.id, { x: node.x!, y: node.y! });
  return positions;
}
