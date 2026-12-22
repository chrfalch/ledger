import type { Target } from '../core/delivery-order.js';
import type { DisplayGraph, DisplayNode } from './displayGraph.js';
import { cardLlps, deliveryRole, externalHeight, externalId, flowSummary, labelHeight, pullSize, type ExternalNode } from './flowContent.js';
import { runsHeight, type RunPlace } from './runRows.js';
import { structure, type CardBox } from './groups.js';
import { checklistHeight, width } from './layout.js';

export function nodeId(t: Target) {
  if (t.type === 'task') return t.taskId;
  return t.type === 'npm' ? 'npm:' + t.name + '@' + t.version : 'pr:' + t.repoId + ':' + t.number;
}

function foldedStatus(resource: ExternalNode) {
  if ('npm' in resource) return 'npm ' + resource.npm.version + ' ' + (resource.npm.status === 'missing' ? 'unpublished' : resource.npm.status);
  const cachedMerge = !resource.issue && resource.lastKnown?.state === 'merged';
  const state = resource.fresh ? resource.state : cachedMerge ? 'merged' : 'stale';
  return (resource.issue ? 'Issue #' : '#') + resource.number + ' ' + state;
}

// Keep the content keyed separately so neither engine sees task reports, links or callbacks.
export function projectGraph(cards: CardBox[], external: ExternalNode[],
  entries: CardBox['entry'][] = cards.map(card => card.entry), places: ReadonlyMap<string, RunPlace> = new Map()): DisplayGraph {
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
    const references = (cardLlps(entry)?.length ? 32 : 0) + runsHeight(entry);
    const group = groups.has(id);
    const top = header(id);
    const h = height === 52 ? 76 + labelHeight(entry) + runsHeight(entry) : kind === 'idea' ? height : 94 + references +
      labelHeight(entry) + (flowSummary(entry) ? 54 : 0) + checklistHeight(top.rows);
    nodes.push({ id, parentId: owner.get(id), kind: group ? 'group' : kind,
      width: group ? 360 : width, height: h,
      ...(group && { headerHeight: top.height + 40 + references + labelHeight(entry, true) }), compact: height === 52 });
  }
  const tasks = new Map(nodes.map(node => [node.id, node]));
  for (const node of nodes) if (node.parentId) node.row = order.get(node.id);

  // Only walk the supplied, filter-qualified entries. Missing tasks cannot
  // reappear as proxies unless a visible ancestor actually folded them.
  const records = new Map(entries.map(entry => [entry.item.id, entry]));
  const endpoint = new Map<string, string>();
  for (const { item } of entries) {
    // A run has no card of its own. Its owner stands in for every step.
    const start = places.get(item.id)?.owner ?? item.id;
    let id: string | undefined = start;
    while (id && !tasks.has(id)) id = records.get(id)?.item.parentId;
    if (id && (id === start || tasks.get(id)?.compact)) endpoint.set(item.id, id);
  }
  const drawn = new Set<string>();
  for (const entry of entries) {
    const target = endpoint.get(entry.item.id);
    if (!target) continue;
    for (const dep of entry.dependencyIds ?? []) {
      const source = endpoint.get(dep);
      if (!source || source === target) continue;
      const id = 'dependency:' + source + ':' + target;
      if (drawn.has(id)) continue;
      drawn.add(id);
      const label = source === dep && target === entry.item.id ? undefined :
        entry.item.title + ' waits for ' + records.get(dep)!.item.title;
      edges.push({ id, kind: 'dependency', source, target, taskId: entry.item.id, label });
    }
  }

  // Private resources live in their task. A resource shared across branches
  // belongs to the innermost frame containing every visible owner.
  function ancestors(id: string) {
    const path = [id];
    while (owner.has(id)) path.push(id = owner.get(id)!);
    return path;
  }
  const summaries = new Map<DisplayNode, { open: string[]; other: string[] }>();
  for (const resource of external) {
    const links = resource.links.filter(link => endpoint.has(link.taskId));
    if (!links.length) continue;
    const id = externalId(resource);
    const owners = new Set(links.map(link => endpoint.get(link.taskId)!));
    const first = endpoint.get(links[0].taskId)!;
    const task = tasks.get(first)!;
    // A collapsed group represents its descendants. A compact leaf still
    // has its own addressable deliveries, including cross-task gates.
    const compact = owners.size === 1 && task.compact;
    if (compact && records.get(first)?.rows?.some(row => row.childId)) {
      endpoint.set(id, first);
      (task.foldedIds ??= []).push(id);
      // A long group only has one line. Put unmet gates before historical
      // outcomes and passive references, preserving full text for inspection.
      const summary = summaries.get(task) ?? { open: [], other: [] };
      const pending = links.some(link => link.condition && !deliveryRole(resource, records.get(link.taskId))?.satisfied);
      (pending ? summary.open : summary.other).push(foldedStatus(resource));
      summaries.set(task, summary);
      continue;
    }
    endpoint.set(id, id);
    const paths = Array.from(owners, ancestors);
    const parentId = paths[0].find(p => paths.every(path => path.includes(p)));
    nodes.push({ id, kind: 'npm' in resource ? 'npm' : resource.issue ? 'issue' : 'pr',
      parentId, ...(owners.size === 1 && { sideOf: first }), width: pullSize.width,
      ...(compact && { compact: true }), height: compact ? resource.measuredHeight ?? 60 : externalHeight(resource) });
    if (owners.size === 1) continue;
    for (const { taskId, condition } of links) {
      const target = endpoint.get(taskId)!;
      // Draw one line when an owner and its runs link the same resource.
      if (places.has(taskId) && links.some(other => other.taskId !== taskId && endpoint.get(other.taskId) === target &&
        (!!other.condition === !!condition ? !places.has(other.taskId) || other.taskId < taskId : !!other.condition))) continue;
      edges.push({ id: id + ':' + taskId, source: id, target, kind: condition ? 'delivery' : 'tracking', taskId });
    }
  }

  for (const [task, { open, other }] of summaries) {
    task.height += 24;
    task.summary = [...open, ...other].join(' · ');
  }

  const privateOwners = new Map(nodes.filter(n => n.sideOf).map(n => [n.id, n.sideOf!]));
  const indirect = new Set<string>();
  const name = (t: Target) => t.type === 'task' ? records.get(t.taskId)!.item.title :
    t.type === 'pr' ? '#' + t.number : t.name + '@' + t.version;
  for (const entry of entries) for (const step of entry.deliverySteps ?? []) {
    const target = endpoint.get(nodeId(step.source));
    if (!target || !endpoint.has(step.source.taskId)) continue;
    for (const req of step.prerequisites) {
      const source = endpoint.get(nodeId(req));
      if (!source || !endpoint.has(req.taskId) || source === target) continue;
      // Preserve a separate task's direct gate or passive link to the same PR.
      if (req.type !== 'task' && req.taskId === step.source.taskId) indirect.add(nodeId(req) + ':' + req.taskId);
      const id = 'order:' + JSON.stringify([source, target]);
      if (drawn.has(id)) continue;
      drawn.add(id);
      const label = source === nodeId(req) && target === nodeId(step.source) ? undefined :
        name(step.source) + ' waits for ' + name(req);
      // A shared PR can gate a release within each of its owners. Compare
      // the step's task IDs, not the frame where the PR happens to sit.
      const receiver = privateOwners.get(target);
      const boundaryId = receiver && !ancestors(endpoint.get(req.taskId)!).includes(receiver)
        ? receiver : undefined;
      edges.push({ id, kind: 'order', source, target, taskId: step.source.taskId, label, boundaryId });
    }
  }
  return { nodes, edges: edges.filter(e => e.kind !== 'delivery' || !indirect.has(e.id)) };
}
