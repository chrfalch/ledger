import { createTree, updateTree } from '../client/tree.js';
import type { PlanningStore } from '../core/planning.js';
import type { TreeProposal } from '../core/proposal.js';

export function applySignedTree(store: PlanningStore, proposal: TreeProposal) {
  const { action, taskId, spaceId, spaceRevision, itemRevision, input } = proposal;
  if (Object.keys(proposal).length !== 10 || !input || typeof input !== 'object' || Array.isArray(input))
    throw Error('Invalid tree proposal');
  const guarded = { operation: 'signed-' + proposal.operation, spaceId, spaceRevision };
  try {
    return store.applyTreeProposal(proposal, () => {
      if (action === 'create-tree') {
        if (Object.keys(input).some(key => key !== 'rows' && key !== 'children')) throw Error('Expected rows or children');
        createTree(store, spaceId, { ...input, ...guarded, parentId: taskId, parentRevision: itemRevision });
      } else {
        if (Object.keys(input).length !== 1 || !Array.isArray(input.operations) ||
            input.operations.some(step => !step || typeof step !== 'object' ||
              'operation' in step || 'placementOperation' in step)) throw Error('Expected tree steps');
        updateTree(store, spaceId, { ...input, ...guarded, rootId: taskId, rootRevision: itemRevision });
      }
    });
  } catch (error) {
    // Local planner diagnostics can include other spaces and dependency IDs.
    if (error instanceof Error && /^(Stale |Operation reused)/.test(error.message))
      throw Error('Stale revision or operation conflict');
    throw Error('Invalid or out-of-scope tree proposal');
  }
}
