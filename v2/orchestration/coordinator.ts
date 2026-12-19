import { SubscriptionRegistry, type Binding } from '../subscriptions/index.js';
import type { ExecutionJournal, Inspection, Operation, Scheduled, TreeLimits } from '../execution/journal.js';

type Ports = [...Parameters<ExecutionJournal['scan']>, maxAgeMs?: number];

// Trusted recording-only coordinator. Rebuild the queue from durable facts
// at startup, including after interruption between reconciliation and rescan.
export class Coordinator {
  private readonly ports: Ports;
  constructor(private journal: ExecutionJournal, ...ports: Ports) {
    this.ports = ports;
    this.refresh();
  }

  submit(tree: readonly Scheduled[], limits?: TreeLimits) {
    this.journal.schedule(tree, limits);
    return this.refresh();
  }

  // Capacity, policy and timer events all use the same path.
  refresh() {
    return this.journal.scan(this.ports[0], this.ports[1], this.ports[2]);
  }

  next(installation: string, check: (op: Operation) => Inspection & { observedBinding?: Binding }) {
    for (const op of this.refresh()) {
      if (op.start.installation !== installation || op.state !== 'queued') continue;
      const result = this.journal.pickup(op.start.operation, installation, (current, db) => {
        const hub = this.ports[0](structuredClone(current));
        if (hub.kind !== 'ready' || hub.policyRevision !== current.settings.policyRevision) return hub;
        const target = check(structuredClone(current));
        if (target.kind !== 'ready') return target;
        if (current.pin && !new SubscriptionRegistry(db).readyForPickup(
          current.pin, target.observedBinding, Date.now(), this.ports[3] ?? -1))
          return { kind: 'deferred', reason: 'Binding or quota unavailable at pickup' };
        return { ...target, approvedReplacement: hub.approvedReplacement, validUntil: Math.min(hub.validUntil, target.validUntil),
          hostLimit: Math.min(hub.hostLimit, target.hostLimit), outside: Math.max(hub.outside, target.outside),
          parentLimit: Math.min(hub.parentLimit!, target.parentLimit!) };
      });
      if (result.picked) return result.op;
    }
    return null;
  }

  resolve(operation: string, installation: string, outcome: 'unused' | 'stopped' | 'finished', receipt: string) {
    this.journal.reconcile(operation, installation, outcome, receipt, this.ports[2]);
    return this.refresh();
  }
}

export function withSubscriptions(inspect: Ports[0], maxAgeMs: number): Ports {
  return [inspect, (db, start, settings) => {
    const result = new SubscriptionRegistry(db).reserve({
      machine: start.host, provider: settings.provider, session: start.session!, now: Date.now(), maxAgeMs,
    });
    if (result.kind === 'pinned') throw Error('Session already pinned');
    return result.kind === 'blocked' ? result : result.pin;
  }, (db, pin) => new SubscriptionRegistry(db).release(pin), maxAgeMs];
}
