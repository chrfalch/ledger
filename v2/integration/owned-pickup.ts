import type { ExecutionJournal } from '../execution/journal.js';
import { withOwner, type OwnerGuard } from '../ownership/tree.js';
import { pickupRemote, reserveRemote } from './remote-pickup.js';

type Admission = Omit<Parameters<typeof reserveRemote>[3], 'caller'>;
type View = ReturnType<typeof import('../ownership/tree.js').ownership>;

// The journal already persists and witnesses the caller in the immutable
// start identity. No second mapping table can drift after an interruption.
function caller(view: View, incarnation: string, generation: number) {
  const owner = generation === view.generation ? view.owner :
    view.transfers.find(e => e.action === 'lost' && e.generation === generation)?.args[0];
  if (!owner) throw Error('Unknown ownership generation');
  return JSON.stringify(['ownership-v1', incarnation, view.root, generation, owner]);
}

function ready(view: View, repo: string) {
  if (!view.repositories.some(name => 'github.com/' + name === repo)) throw Error('Outside tree scope');
  if (view.pending.some(i => i.needsAck)) throw Error('Review pending instructions first');
  if (view.unanswered.length) throw Error('Unanswered question');
}

export function reserveOwned(guard: OwnerGuard, hub: ExecutionJournal, scenario: Parameters<typeof reserveRemote>[1],
  models: Parameters<typeof reserveRemote>[2], input: Admission) {
  return withOwner(guard, (view, incarnation) => {
    ready(view, scenario.repoKey);
    return reserveRemote(hub, scenario, models, { ...input, caller: caller(view, incarnation, view.generation) });
  });
}

export function pickupOwned(guard: OwnerGuard, hub: ExecutionJournal, operation: string,
  target: Parameters<typeof pickupRemote>[2]) {
  return withOwner(guard, (view, incarnation) => {
    const op = hub.status(operation, caller(view, incarnation, view.generation));
    ready(view, op.start.repo);
    return pickupRemote(hub, operation, target, 'simulate');
  });
}

// Recovery is inspection only. The successor may inspect a prior generation
// while questions remain open but cannot inherit or release its permit.
export function recoverOwned(guard: OwnerGuard, hub: ExecutionJournal, operation: string, generation: number) {
  return withOwner(guard, (view, incarnation) => {
    hub.recover();
    return hub.status(operation, caller(view, incarnation, generation));
  });
}
