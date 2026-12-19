import { createHash } from 'node:crypto';
import type { ExecutionJournal } from '../execution/journal.js';
import { inspect, type Address } from './signed.js';

// The hub signs a committed resolution before the journal releases its pin.
// Replaying that receipt after a crash is safe. A missing receipt leaves the
// journal held until a fresh signed read returns the same resolution.
export function settleSupervised(journal: ExecutionJournal, address: Address, operation: string,
  packet: Parameters<typeof inspect>[0], receipt: Parameters<typeof inspect>[1],
  release: Parameters<ExecutionJournal['reconcile']>[4]) {
  const { view } = inspect(packet, receipt, address);
  const held = view.handoffs.find(h => h.intent.operation === operation);
  if (!held || held.resolution?.action !== 'supervise') throw Error('No supervised resolution');
  const { intent, resolution } = held;
  const [, , , digest, outcome, reference] = resolution.args;
  const caller = JSON.stringify([address.incarnation, intent.generation, intent.actor]);
  const current = journal.status(operation, caller);
  // Reconstruct the original queued snapshot, including the installation,
  // session, settings and pin, even after pickup or a prior settlement.
  const queued = { ...current, state: 'queued', detail: null };
  if (digest !== createHash('sha256').update(JSON.stringify(queued)).digest('hex') ||
      current.start.task !== intent.args[0] || current.start.repo !== intent.args[1])
    throw Error('Reservation mismatch');
  if (!['finished', 'stopped', 'never-started'].includes(outcome)) throw Error('Assignment still held');
  return journal.reconcile(operation, current.start.installation,
    outcome === 'never-started' ? 'unused' : outcome === 'stopped' ? 'stopped' : 'finished', reference, release);
}
