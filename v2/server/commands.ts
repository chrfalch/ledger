import type { Command, Placement, PlanningStore } from '../core/planning.js';

type Creation = Extract<Command, { action: 'create' }>;
type Promotion = Extract<Command, { action: 'promote-row' }>;
type Destination = {
  spaceId: string;
  placementOperation: string;
};
export type FixtureCommand = Command
  | { action: 'arrange'; operation: string; spaceId: string; moves: Omit<Placement, 'spaceId'>[] }
  | (Omit<Promotion, 'action'> & Destination & { action: 'promote-and-place' })
  | (Omit<Creation, 'action'> & Destination & { action: 'create-and-place' });

export function applyFixtureCommand(store: PlanningStore, command: FixtureCommand) {
  if (command.action === 'arrange') return store.arrange(command.operation, command.spaceId, command.moves);
  if (command.action === 'create-and-place') {
    const { spaceId, placementOperation, ...creation } = command;
    return store.createAndPlace({ ...creation, action: 'create' }, spaceId, placementOperation);
  }
  if (command.action !== 'promote-and-place') return store.apply(command);
  // Leave all other fields for the store's strict promotion validation.
  const { spaceId, placementOperation, ...promotion } = command;
  return store.promoteAndPlace({ ...promotion, action: 'promote-row' }, spaceId, placementOperation);
}
