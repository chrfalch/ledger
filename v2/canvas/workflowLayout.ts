import { conditionalSize } from './conditionalLayout.js';
import type { Blueprint } from '../procedures/types.js';
import type { DisplayGraph } from './displayGraph.js';
import { packGraph } from './packGraph.js';

// A definition has no placements, reports or live tasks. Project its hierarchy
// and explicit prerequisites directly into the same frames and ranks as Flow.
export function workflowGraph(plan: Blueprint, available = 640) {
  const graph: DisplayGraph = { nodes: [], edges: [] };
  const steps = new Map<string, Blueprint>();
  const ids = new Map<string, string>();
  const room = Number.isFinite(available) ? Math.max(0, Math.floor(available)) : 640;

  function visit(step: Blueprint, depth: number, parentId?: string, row?: number) {
    if (ids.has(step.key)) throw Error('Duplicate workflow step key');
    // Template keys can contain punctuation and are local to one definition.
    // Keep them out of DOM IDs and edge names, including during comparison.
    const id = 'step-' + steps.size;
    ids.set(step.key, id);
    steps.set(id, step);
    const group = !!step.children?.length;
    // Reserve the frame inset at each depth. Let the viewport scroll instead
    // of compressing deep groups until their headings become unreadable.
    const width = Math.max(220, Math.min(280, room - 32 * depth));
    const branch = step.step && conditionalSize(step.step);
    graph.nodes.push({
      id, parentId, row, width,
      kind: group ? 'group' : 'task',
      height: branch?.height ?? 112,
      ...(group && { headerHeight: branch ? branch.height + 32 : 88 }),
    });
    step.children?.forEach((child, index) => visit(child, depth + 1, id, index));
  }
  visit(plan, 0);

  // Resolve in a second pass so a prerequisite can occur later in the outline.
  for (const [target, step] of steps) {
    for (const key of new Set(step.dependsOn)) {
      const source = ids.get(key);
      if (!source || source === target) throw Error('Invalid workflow prerequisite');
      graph.edges.push({ id: source + '-' + target, kind: 'dependency', source, target, taskId: target });
    }
  }
  const boxes = packGraph(graph, room);
  const { width, height } = boxes[0]; // The root frame contains every step.
  return { graph, boxes, steps, width, height };
}
