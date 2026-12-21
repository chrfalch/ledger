import { createRequire } from 'node:module';
import type { DisplayGraph, Geometry } from './displayGraph.js';

// Experimental, imported only by offline tools. Use the bundled worker shim
// so the same input can run in Node without a worker URL or a browser.
// elkjs 0.12's generic declarations fail strict NodeNext checking on
// optional children. Keep the small subset used here local to the adapter.
type ElkNode = Partial<Geometry> & {
  id: string;
  children?: ElkNode[];
  layoutOptions?: Record<string, string>;
  edges?: { id: string; sources: string[]; targets: string[] }[];
};
const ELK: new () => { layout(node: ElkNode): Promise<ElkNode> } =
  createRequire(import.meta.url)('elkjs/lib/elk.bundled.js');
const elk = new ELK();

export async function elkLayout(graph: DisplayGraph, available: number): Promise<Geometry[]> {
  const root: ElkNode = {
    id: 'root',
    layoutOptions: {
      'elk.algorithm': 'layered',
      'elk.direction': 'DOWN',
      'elk.hierarchyHandling': 'INCLUDE_CHILDREN',
      'elk.padding': '[top=0,left=0,bottom=0,right=0]',
      // A target ratio for packing disconnected components, not a hard cap.
      'elk.aspectRatio': String(available / 800),
      'elk.spacing.nodeNode': available < 680 ? '20' : '40',
      'elk.layered.spacing.nodeNodeBetweenLayers': '40',
    },
  };
  // ELK shares an ID namespace across nodes and edges.
  const nodes = new Map<string, ElkNode>();
  // Layered can ignore a frame's minimum size when an edge crosses its
  // boundary. Reserve enough room for its header even with a narrow child.
  const widest = new Map<string, number>();
  for (const { parentId, width } of graph.nodes) {
    if (parentId !== undefined) widest.set(parentId, Math.max(widest.get(parentId) ?? 0, width));
  }
  for (const [i, node] of graph.nodes.entries()) {
    const padding = Math.max(16, (node.width - (widest.get(node.id) ?? node.width)) / 2);
    nodes.set(node.id, {
      id: 'n' + i, width: node.width, height: node.height,
      layoutOptions: {
        'elk.padding': `[top=${node.headerHeight ?? 16},left=${padding},bottom=16,right=${padding}]`,
        'elk.nodeSize.constraints': 'MINIMUM_SIZE',
        'elk.nodeSize.minimum': `(${node.width},${node.height})`,
      },
    });
  }
  for (const { id, parentId } of graph.nodes) {
    const parent = parentId === undefined ? root : nodes.get(parentId)!;
    (parent.children ??= []).push(nodes.get(id)!);
  }
  root.edges = graph.edges.map(({ source, target, kind }, i) => {
    // Layout ranks prerequisites first. Leave the displayed direction intact.
    const [a, b] = kind === 'order' ? [target, source] : [source, target];
    return { id: 'e' + i, sources: [nodes.get(a)!.id], targets: [nodes.get(b)!.id] };
  });

  const result: Geometry[] = [];
  function flatten(parent: ElkNode, left: number, top: number) {
    for (const node of parent.children ?? []) {
      const index = Number(node.id.slice(1));
      const x = left + node.x!, y = top + node.y!;
      result[index] = { id: graph.nodes[index].id, x, y, width: node.width!, height: node.height! };
      flatten(node, x, y);
    }
  }
  flatten(await elk.layout(root), 0, 0);
  return result;
}
