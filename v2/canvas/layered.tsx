import ELK, { type ElkExtendedEdge } from 'elkjs/lib/elk.bundled.js';
import type { Position } from '../core/planning.js';
import { width } from './layout';

export type Vertex = { id: string; height: number; parent?: string; dependencies?: string[] };
const elk = new ELK();

// Match v1's flow direction and route around cards, including long waits
// across several layers. No coordinates are written to the planning store.
export async function layered(vertices: Vertex[]) {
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
      'elk.edgeRouting': 'ORTHOGONAL',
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
  const paths = new Map<string, string>();
  for (const edge of graph.edges ?? []) {
    const section = edge.sections?.[0];
    if (!section) continue;
    const points = [section.startPoint, ...section.bendPoints ?? [], section.endPoint];
    paths.set(edge.id, 'M' + points.map(({ x, y }) => x + ',' + y).join(' L'));
  }
  return { positions, paths };
}
