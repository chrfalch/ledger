// One disposable hub process for an authenticated request in the D.1 trial.
// No remote-supplied file paths, installation names, or commands.
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { ExecutionJournal, FixtureWitness, Unconfirmed } from '../execution/journal.js';
import { Coordinator } from '../orchestration/coordinator.js';

const [, , root, installation] = process.argv;
if (!root || (installation !== 'first' && installation !== 'second')) throw Error('Invalid trial request');
const db = new DatabaseSync(join(root, 'hub'), { readOnly: false });
const inspect = () => ({ kind: 'ready' as const, hostLimit: 1, parentLimit: 1,
  outside: 0, validUntil: Date.now() + 30000, policyRevision: 'v1' });
try {
  const hub = ExecutionJournal.open(db, new FixtureWitness(join(root, 'witness')));
  const queue = new Coordinator(hub, inspect);
  console.log(queue.next(installation, inspect)?.start.operation ?? 'idle');
} catch (error) {
  // Never turn a lost confirmation into another automatic pickup.
  if (!(error instanceof Unconfirmed)) throw error;
  console.log('reconcile');
} finally {
  db.close();
}
