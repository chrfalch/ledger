import type { Target } from '../core/delivery-order.js';
import type { DisplayGraph, DisplayNode } from './displayGraph.js';
import { cardLlps, cardRepository, externalHeight, externalId, flowSummary, pullSize, type ExternalNode } from './flowContent.js';
import { structure, type CardBox } from './groups.js';
import { checklistHeight, width } from './layout.js';

export function nodeId(t: Target) {
  if (t.type === 'task') return t.taskId;
  return t.type === 'npm' ? 'npm:' + t.name + '@' + t.version : 'pr:' + t.repoId + ':' + t.number;
}

// Keep the content keyed separately so neither engine sees task reports, links or callbacks.
export function projectGraph(cards: CardBox[], external: ExternalNode[], extra = new Map<string, number>()): DisplayGraph {
  const { byId, header } = structure(cards);
  const groups = new Set(cards.map(c => c.entry.item.parentId));
  const owner = new Map<string, string>();
  const nodes: DisplayNode[] = [];
  const edges: DisplayGraph['edges'] = [];
  const order = new Map<string, number>();
  for (const { entry, height } of cards) {
    const { id, parentId, kind } = entry.item;
    if (parentId && byId.has(parentId)) owner.set(id, parentId);
    entry.rows?.forEach((row, index) => { if (row.childId) order.set(row.childId, index); });
    const references = cardLlps(entry)?.length ? 32 : 0;
    const group = groups.has(id);
    const top = header(id);
    const h = height === 52 ? 76 : kind === 'idea' ? height : 94 + references +
      (cardRepository(entry) ? 22 : 0) + (flowSummary(entry) ? 54 : 0) + checklistHeight(top.rows);
    nodes.push({ id, parentId: owner.get(id), kind: group ? 'group' : kind,
      width: group ? 360 : width, height: h + (extra.get(id) ?? 0),
      ...(group && { headerHeight: top.height + 40 + references }), compact: height === 52 });
    for (const source of entry.dependencyIds ?? []) if (byId.has(source))
      edges.push({ id: 'dependency:' + source + ':' + id, kind: 'dependency', source, target: id, taskId: id });
  }
  for (const node of nodes) if (node.parentId) node.row = order.get(node.id);

  const resources = new Set<string>();
  for (const pr of external) {
    const links = pr.links.filter(link => byId.has(link.taskId));
    if (!links.length) continue;
    const id = externalId(pr);
    resources.add(id);
    const first = links[0].taskId;
    const side = links.every(link => owner.get(link.taskId) === owner.get(first));
    nodes.push({ id, kind: 'npm' in pr ? 'npm' : pr.issue ? 'issue' : 'pr',
      ...(side && { sideOf: first, parentId: owner.get(first) }), width: pullSize.width, height: externalHeight(pr) });
    for (const { taskId, condition } of links) edges.push({ id: id + ':' + taskId,
      source: taskId, target: id, kind: condition ? 'delivery' : 'tracking', taskId });
  }
  const indirect = new Set<string>();
  const drawn = new Set<string>();
  for (const { entry } of cards) for (const step of entry.deliverySteps ?? []) {
    const source = nodeId(step.source);
    if (!resources.has(source)) continue;
    for (const req of step.prerequisites) {
      const target = nodeId(req);
      if (!byId.has(req.taskId) || source === target || (req.type !== 'task' && !resources.has(target))) continue;
      if (req.type !== 'task' && req.taskId === step.source.taskId) indirect.add(target + ':' + req.taskId);
      const id = 'order:' + JSON.stringify([source, target]);
      if (drawn.has(id)) continue;
      drawn.add(id);
      edges.push({ id, kind: 'order', source, target, taskId: step.source.taskId });
    }
  }
  return { nodes, edges: edges.filter(e => e.kind !== 'delivery' || !indirect.has(e.id)) };
}
