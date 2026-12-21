import { createHash } from 'node:crypto';
import { createTree, type TreeNodeSpec } from '../client/tree.js';
import type { PlanningStore } from '../core/planning.js';
import type { Blueprint } from './types.js';

export function reusableLink(link: string) {
  const url = new URL(link);
  return url.protocol !== 't3-thread:' &&
    !(url.hostname.toLowerCase() === 'github.com' && /^\/[^/]+\/[^/]+\/pull\/\d+(?:\/|$)/i.test(url.pathname));
}

function guard(keys: Set<string>, key: string, depth: number) {
  if (depth > 48 || keys.size >= 500) throw Error('Workflow tree too large');
  if (!key || key.trim() !== key || keys.has(key)) throw Error('Invalid or duplicate workflow task key');
  keys.add(key);
}

// Only capture instructions and relationships. Folded entries still belong to
// the tree, while a promoted row with no placed child is a partial projection.
export function snapshot(store: PlanningStore, spaceId: string, taskId: string): Blueprint {
  const entries = new Map(store.planningStructure(spaceId).map(e => [e.item.id, e]));
  const keys = new Set<string>();
  const required = new Set<string>();
  function visit(key: string, depth: number): Blueprint {
    guard(keys, key, depth);
    const e = entries.get(key);
    if (!e || e.item.kind !== 'task') throw Error('Expected a workflow task in this space');
    if (e.missingDependency) throw Error('Workflow has a prerequisite outside the tree');
    const { title, description, requirements, containerOnly } = e.item;
    const node: Blueprint = { key, title };
    if (description) {
      const { branch, pullRequest, links, ...text } = description;
      node.description = { ...text, links: links.filter(reusableLink) };
    }
    if (requirements?.length) node.requirements = [...requirements];
    if (e.item.step) node.step = { ...e.item.step };
    if (containerOnly) node.containerOnly = true;
    if (e.dependencyIds?.length) {
      node.dependsOn = [...e.dependencyIds];
      for (const id of node.dependsOn) required.add(id);
    }
    for (const row of e.rows ?? []) {
      if (row.promoted) {
        if (!row.childId || entries.get(row.childId)?.item.parentId !== key)
          throw Error('Workflow has a child outside this space');
        (node.children ??= []).push(visit(row.childId, depth + 1));
      } else {
        (node.rows ??= []).push({ title: row.title, ...(row.link && reusableLink(row.link) && { link: row.link }) });
      }
    }
    return node;
  }
  const plan = visit(taskId, 0);
  for (const key of required) if (!keys.has(key)) throw Error('Workflow has a prerequisite outside the tree');
  return plan;
}

// createTree assigns fresh IDs by operation and path. Reject unknown refs
// before calling it, as ordinary plans may also reference existing task IDs.
export function instantiate(store: PlanningStore, spaceId: string, plan: Blueprint, operation: string, mapping?: Record<string,string>): string {
  const keys = new Set<string>();
  const required = new Set<string>();
  const containers = new Set<string>();
  function spec(node: Blueprint, depth: number): TreeNodeSpec {
    guard(keys, node.key, depth);
    if (node.containerOnly) containers.add(node.key);
    for (const dep of node.dependsOn ?? []) required.add(dep);
    return {
      ref: node.key, title: node.title, description: node.description, requirements: node.requirements, step: node.step,
      rows: node.rows?.map(({ title, link }) => ({ title, link })),
      dependsOn: node.dependsOn, children: node.children?.map(child => spec(child, depth + 1)),
    };
  }
  const root = spec(plan, 0);
  for (const key of required) if (!keys.has(key)) throw Error('Workflow has a prerequisite outside the tree');
  return store.writeBatch(() => {
    const result = createTree(store, spaceId, { spaceId, operation, root });
    for (const { id, ref } of result.created) {
      if (mapping && ref) mapping[id] = ref;
      if (!ref || !containers.has(ref)) continue;
      const op = createHash('sha256').update(JSON.stringify(['workflow-container', operation, id])).digest('hex');
      store.apply({ action: 'set-container', operation: op, id, revision: store.get(id)!.revision, containerOnly: true });
    }
    return result.tree.id;
  });
}
