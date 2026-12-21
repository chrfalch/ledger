import { structure, type CardBox, type Frame } from './groups.js';
import type { ExternalNode } from './flowContent.js';
import { projectGraph } from './projection.js';
import { packGraph } from './packGraph.js';

export * from './flowContent.js';

// React Flow adapter. Card content stays local and is joined by stable ID.
export function flowLayout(cards: CardBox[], prs: ExternalNode[], available: number, entries?: CardBox['entry'][]) {
  const graph = projectGraph(cards, prs, entries);
  const geometry = new Map(packGraph(graph, available).map(g => [g.id, g]));
  const { header } = structure(cards);
  const boxes = new Map<string, Frame>();
  const owner = new Map<string, string>();
  const stackedOwners = new Map<string, string>();
  const lanes = new Set<string>();
  const summaries = new Map<string, { text: string; ids: string[] }>();
  const counts = new Map<string, number>();
  for (const node of graph.nodes) {
    if (node.summary) summaries.set(node.id, { text: node.summary, ids: node.foldedIds ?? [] });
    if (node.sideOf) {
      if (geometry.get(node.sideOf)?.stacked) stackedOwners.set(node.id, node.sideOf);
      else lanes.add(node.sideOf);
    }
    if (node.parentId && (node.kind === 'task' || node.kind === 'idea' || node.kind === 'group')) {
      owner.set(node.id, node.parentId);
      counts.set(node.parentId, (counts.get(node.parentId) ?? 0) + 1);
    }
  }
  for (const [id, count] of counts) {
    const { width, height } = geometry.get(id)!;
    boxes.set(id, { width, height, rows: header(id).rows, count });
  }
  return { graph, geometry, boxes, owner, lanes, stackedOwners, summaries, cards: cards.map(c => {
    const { x, y, height } = geometry.get(c.entry.item.id)!;
    return { ...c, height, position: { x, y } };
  }) };
}
