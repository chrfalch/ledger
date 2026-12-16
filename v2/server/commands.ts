import type { Command, PlanningStore } from '../core/planning.js';

type Promotion = Extract<Command, { action: 'promote-row' }>;
export type FixtureCommand = Command | (Omit<Promotion, 'action'> & {
  action: 'promote-and-place';
  spaceId: string;
  placementOperation: string;
});

export function applyFixtureCommand(store: PlanningStore, command: FixtureCommand) {
  if (command.action !== 'promote-and-place') return store.apply(command);
  // Leave all other fields for the store's strict promotion validation.
  const { spaceId, placementOperation, ...promotion } = command;
  return store.promoteAndPlace({ ...promotion, action: 'promote-row' }, spaceId, placementOperation);
}
