import { SubscriptionRegistry } from '../subscriptions/index.js';
import type { ExecutionJournal, Inspection, Operation, Scheduled } from '../execution/journal.js';

type Ports = Parameters<ExecutionJournal['scan']>;

// Trusted recording-only coordinator. Rebuild the queue from durable facts
// at startup, including after interruption between reconciliation and rescan.
export class Coordinator {
  private readonly ports: Ports;
  constructor(private journal: ExecutionJournal, ...ports: Ports) {
    this.ports = ports;
    this.refresh();
  }

  submit(tree: readonly Scheduled[]) {
    this.journal.schedule(tree);
    return this.refresh();
  }

  // Capacity, policy and timer events all use the same path.
  refresh() {
    return this.journal.scan(...this.ports);
  }

  next(installation: string, check: (op: Operation) => Inspection) {
    for (const op of this.refresh()) {
      if (op.start.installation !== installation || op.state !== 'queued') continue;
      const result = this.journal.pickup(op.start.operation, installation, current => {
        const hub = this.ports[0](structuredClone(current));
        if (hub.kind !== 'ready' || hub.policyRevision !== current.settings.policyRevision) return hub;
        const target = check(current);
        if (target.kind !== 'ready') return target;
        return { ...target, validUntil: Math.min(hub.validUntil, target.validUntil),
          hostLimit: Math.min(hub.hostLimit, target.hostLimit), outside: Math.max(hub.outside, target.outside),
          parentLimit: Math.min(hub.parentLimit!, target.parentLimit!) };
      });
      if (result.picked) return result.op;
    }
    return null;
  }

  resolve(operation: string, installation: string, outcome: 'unused' | 'finished', receipt: string) {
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
  }, (db, pin) => new SubscriptionRegistry(db).release(pin)];
}
