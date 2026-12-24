import type { Proposal } from '../core/proposal.js';
import type { Command, Placement, PlanningStore } from '../core/planning.js';

type Creation = Extract<Command, { action: 'create' }>;
type Promotion = Extract<Command, { action: 'promote-row' }>;
type Destination = {
  spaceId: string;
  placementOperation: string;
};
type Pair = { dependsOn: string; revision: number };
export type FixtureCommand = Command | Proposal
  | { action: 'arrange'; operation: string; spaceId: string; moves: Omit<Placement, 'spaceId'>[] }
  | { action: 'replace-dependency'; operation: string; taskId: string; from: Pair; to: Pair }
  | (Omit<Promotion, 'action'> & Destination & { action: 'promote-and-place' })
  | (Omit<Creation, 'action'> & Destination & { action: 'create-and-place' });

export function applyFixtureCommand(store: PlanningStore, command: FixtureCommand) {
  if (command.action === 'apply-proposal') return store.applyProposal(command);
  if (command.action === 'arrange') return store.arrange(command.operation, command.spaceId, command.moves);
  if (command.action === 'replace-dependency') {
    const { operation, taskId, from, to } = command;
    // The task never has neither or both, also when the new one is refused.
    return store.writeBatch(() => {
      store.apply({ ...from, action: 'remove-dependency', operation: operation + '-remove', taskId });
      return store.apply({ ...to, action: 'add-dependency', operation, taskId });
    });
  }
  if (command.action === 'create-and-place') {
    const { spaceId, placementOperation, ...creation } = command;
    return store.createAndPlace({ ...creation, action: 'create' }, spaceId, placementOperation);
  }
  if (command.action !== 'promote-and-place') {
    const result = store.apply(command);
    // An unscoped rename or promotion must not return existing notes.
    if (command.action !== 'set-description' && 'description' in result) {
      const { description: _, ...receipt } = result;
      return receipt;
    }
    return result;
  }
  // Leave all other fields for the store's strict promotion validation.
  const { spaceId, placementOperation, ...promotion } = command;
  return store.promoteAndPlace({ ...promotion, action: 'promote-row' }, spaceId, placementOperation);
}
