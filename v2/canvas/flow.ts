import { structure, type CardBox, type Frame } from './groups.js';
import type { ExternalNode } from './flowContent.js';
import { projectGraph } from './projection.js';
import { packGraph } from './packGraph.js';

export * from './flowContent.js';

// React Flow adapter. Card content stays local and is joined by stable ID.
export function flowLayout(cards: CardBox[], prs: ExternalNode[], available: number, extra?: Map<string, number>) {
  const graph = projectGraph(cards, prs, extra);
  const geometry = new Map(packGraph(graph, available).map(g => [g.id, g]));
  const { header } = structure(cards);
  const boxes = new Map<string, Frame>();
  const owner = new Map<string, string>();
  const pulls = new Map<string, { x: number; y: number }>();
  const counts = new Map<string, number>();
  for (const node of graph.nodes) {
    if (node.sideOf) pulls.set(node.id, geometry.get(node.id)!);
    else if (node.parentId) {
      owner.set(node.id, node.parentId);
      counts.set(node.parentId, (counts.get(node.parentId) ?? 0) + 1);
    }
  }
  for (const [id, count] of counts) {
    const { width, height } = geometry.get(id)!;
    boxes.set(id, { width, height, rows: header(id).rows, count });
  }
  return { graph, geometry, boxes, owner, pulls, cards: cards.map(c => {
    const { x, y, height } = geometry.get(c.entry.item.id)!;
    return { ...c, height, position: { x, y } };
  }) };
}

// Keep a connected delivery chain intact whenever one endpoint needs a port
// outside its card. Folding and filtering must never hide a shared condition.
export function deliveryPresentation(cards: CardBox[], external: ExternalNode[], compact: boolean) {
  const inline = new Map<string, ExternalNode[]>();
  if (!compact) return { inline, external };
  const leaves = new Set(cards.filter(c => c.height !== 52 && c.entry.item.kind === 'task').map(c => c.entry.item.id));
  for (const { entry } of cards) {
    if (entry.item.parentId) leaves.delete(entry.item.parentId);
    for (const { source, prerequisites } of entry.deliverySteps ?? []) for (const req of prerequisites) {
      if (req.type === 'task' || req.taskId !== source.taskId) {
        leaves.delete(source.taskId);
        leaves.delete(req.taskId);
      }
    }
  }
  for (const node of external) if (node.links.length > 1)
    for (const link of node.links) leaves.delete(link.taskId);
  const remaining = external.filter(node => {
    if (!('npm' in node) && node.issue) return true;
    const id = node.links[0]?.taskId;
    if (!id || !leaves.has(id)) return true;
    const list = inline.get(id) ?? [];
    list.push(node);
    inline.set(id, list);
    return false;
  });
  return { inline, external: remaining };
}
