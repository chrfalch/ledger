import { evaluateTaskBudget, type HubMeterStore, type TaskBudgetPolicy } from '../meter/index.js';
import type { Inspection, Operation } from '../execution/journal.js';

type Inspect = (op: Operation) => Inspection;

// Trusted fixture caller supplies pinned terms again on restart. Missing terms
// defer work, while an explicit empty policy opts out of metering limits.
export function withBudget(inspect: Inspect, meter: HubMeterStore,
  terms: (operation: string, policyRevision: string) => TaskBudgetPolicy | undefined): Inspect {
  return op => {
    const base = inspect(op);
    if (base.kind !== 'ready' || base.policyRevision !== op.settings.policyRevision) return base;
    const policy = terms(op.start.operation, op.settings.policyRevision);
    if (!policy) return { kind: 'deferred', reason: 'Budget terms unavailable' };
    if (policy.time && policy.time.clockBasis !== 'utc-wall-ms')
      return { kind: 'refused', reason: 'Worker monotonic clock unavailable at hub' };
    const report = meter.report(op.start.task);
    const now = Date.now();
    const decision = evaluateTaskBudget({ policy, report, now });
    if (!decision.dispatchAllowed) return {
      kind: decision.action === 'refuse' ? 'refused' : 'deferred',
      reason: decision.reasons.join(', ') || decision.action,
    };
    return decision.time
      ? { ...base, validUntil: Math.min(base.validUntil, now + decision.time.remainingMs) }
      : base;
  };
}
