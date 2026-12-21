import { orderedRows } from './displayGraph.js';
import type { DeliveryStep } from '../core/delivery-order.js';
import { externalId, type ExternalNode } from './flowContent.js';
import { nodeId } from './projection.js';

const eligible = (node: ExternalNode) => node.links.length === 1 && !('issue' in node && node.issue);
const rowHeight = (node: ExternalNode) => 'npm' in node ? 100 : 116;

export function inlineHeight(nodes: ExternalNode[]) {
  return nodes.filter(eligible).reduce((sum, node) => sum + rowHeight(node), 0);
}

export function inlineRows(nodes: ExternalNode[], steps: DeliveryStep[] = []) {
  const rows = nodes.filter(eligible).map(node => {
    const id = externalId(node);
    const { taskId, condition } = node.links[0];
    const step = steps.find(s => s.source.taskId === taskId && nodeId(s.source) === id);
    const prerequisites = step?.prerequisites ?? [];
    const after = prerequisites.map(t => t.type === 'pr' ? '#' + t.number :
      t.type === 'npm' ? t.name + '@' + t.version : t.taskId);
    if (step?.hiddenPrerequisites) after.push('hidden prerequisite');
    if (step?.missingPrerequisites) after.push('missing prerequisite');
    const gate = condition ? 'Requires ' + condition : 'Tracking only';
    return { node, id, height: rowHeight(node), prerequisites: prerequisites.map(nodeId),
      detail: after.length ? gate + ' · after ' + after.join(', ') : gate };
  });
  return orderedRows(rows, row => row.prerequisites);
}
