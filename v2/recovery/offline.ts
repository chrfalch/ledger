// D.6 disposable trial. The harness pins a separate owner verification key.
// The checkpoint receipt proves storage only. It cannot settle a reservation.
import { createHash, verify, type KeyObject } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ExecutionJournal, FixtureWitness } from '../execution/journal.js';
import { SubscriptionRegistry } from '../subscriptions/index.js';
import type { restore } from './checkpoint.js';

type Restored = ReturnType<typeof restore>;
type Assessment = { outcome: 'picked' | 'finished' | 'unused'; review: string };

export function assessmentBytes(saved: Restored, { outcome, review }: Assessment) {
  const { trial, receipt, installation, operation, pin } = saved;
  if (!pin || !['picked', 'finished', 'unused'].includes(outcome) ||
      typeof review !== 'string' || !review.trim()) throw Error('Invalid assessment');
  return Buffer.from(JSON.stringify(['offline-recovery-v1', trial, receipt, installation, operation,
    pin.session, pin.machine, pin.instance, pin.provider, pin.subscription, outcome, review]));
}

// Only reconstruct a previously observed effect. Never offer a new launch permit.
// The caller supplies the trusted restore result, not a worker-supplied identity.
export function reconcileOffline(dir: string, saved: Restored, owner: KeyObject,
  report?: Assessment & { proof: Buffer }) {
  const { operation, installation, trial, pin } = saved;
  const db = new DatabaseSync(join(dir, 'hub.sqlite'));
  try {
    const journal = ExecutionJournal.open(db, new FixtureWitness(join(dir, 'witness.sqlite')));
    journal.recover();
    const op = journal.status(operation, 'fixture');
    const registry = new SubscriptionRegistry(db);
    function check() {
      if (!pin || !op.pin || op.start.installation !== installation ||
          op.pin.session !== pin.session || op.pin.machine !== pin.machine ||
          op.pin.instance !== pin.instance || op.pin.provider !== pin.provider ||
          op.pin.subscription !== pin.subscription ||
          !db.prepare('SELECT 1 FROM installations WHERE trial=? AND id=? AND revoked=0').get(trial, installation))
        throw Error('Restored assignment mismatch');
      if ((op.state === 'queued' || op.state === 'uncertain') && !registry.isPinned(pin))
        throw Error('Restored subscription drift');
    }
    check();
    if (!report) return op;
    const bytes = assessmentBytes(saved, report);
    if (owner.type !== 'public' || owner.asymmetricKeyType !== 'ed25519' ||
        !verify(null, bytes, owner, report.proof)) throw Error('Invalid owner evidence');
    if (report.outcome === 'picked') {
      // A verified pickup before hub loss fences the restored queue. Discard
      // the pickup flag, including when a receipt was lost and retried.
      return journal.pickup(operation, installation, current => {
        check();
        return { kind: 'ready', policyRevision: current.settings.policyRevision,
          validUntil: Date.now() + 1000, hostLimit: 1, outside: 0 };
      }).op;
    }
    const digest = createHash('sha256').update(bytes).digest('hex');
    return journal.reconcile(operation, installation, report.outcome, digest, (_, actual) => {
      check();
      // Re-read under reconcile's writer lock. A concurrent pickup may
      // have advanced the operation after the initial status read.
      if (report.outcome === 'unused' &&
          db.prepare('SELECT state FROM starts WHERE operation=?').get(operation)?.state !== 'queued')
        throw Error('Conflicting pickup evidence');
      return registry.release(actual);
    });
  } finally { db.close(); }
}
