import type { PlanningStore } from '../core/planning.js';
import { applyFixtureCommand, type FixtureCommand } from '../server/commands.js';

// Convenience for a trusted local operator. The OS account can access the entire lab.
export function workspace(store: PlanningStore, spaceId: string, action: string, arg?: string) {
  const view = store.view(spaceId);
  if (!view) throw Error('Unknown workspace');
  const entry = (id: string) => {
    const match = view.entries.find(e => e.item.id === id);
    if (!match) throw Error('Select an item placed in this workspace');
    return match;
  };
  if (action === 'list') return view.entries.map(({ item }) => ({ id: item.id, title: item.title, revision: item.revision }));
  if (action === 'show' && arg) return entry(arg);
  if (action === 'activity') return store.activity(spaceId, { limit: 15 });
  if (action === 'report' && arg) {
    const data = JSON.parse(arg);
    entry(data.itemId);
    return store.report({ ...data, spaceId });
  }
  if (action !== 'apply' || !arg) throw Error('Expected list, show ID, activity or apply JSON');
  const command: FixtureCommand = JSON.parse(arg);
  if ('spaceId' in command && command.spaceId !== spaceId) throw Error('Wrong workspace');
  switch (command.action) {
    case 'create-and-place':
      break;
    case 'promote-and-place':
    case 'create-row':
    case 'edit-row':
      entry(command.parentId);
      break;
    case 'set-requirements':
    case 'rename':
    case 'promote':
      entry(command.id);
      break;
    case 'update-placement':
      entry(command.itemId);
      break;
    case 'add-dependency':
    case 'remove-dependency':
      entry(command.taskId);
      entry(command.dependsOn);
      break;
    default: throw Error('Unsupported planning operation');
  }
  return applyFixtureCommand(store, command);
}
