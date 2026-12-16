import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { ExecutionJournal, Inspection, Operation, Start } from '../execution/journal.js';
import type { Binding, WakeJournal } from '../wake/index.js';

export type Plan = Readonly<{
  parent: Binding;
  research: Start;
  followUp: Start;
  deadline: number;
  review: 'automatic' | 'parent';
}>;

// Pin these terms as the follow-up's policy revision at registration.
// Start identity and resolved execution settings are already journaled.
export function planRevision({ parent, research, followUp, deadline, review }: Plan) {
  const terms = [parent.runId, parent.revision, parent.threadId, parent.generation,
    parent.installation, parent.environment, research.operation, followUp.operation, deadline, review];
  return createHash('sha256').update(JSON.stringify(terms)).digest('hex');
}

// One pre-approved pair of registered operations. The caller reloads the same
// immutable plan on restart. There is deliberately no launch or answer port.
export function hybrid(plan: Plan, hub: ExecutionJournal, wakes: WakeJournal) {
  const { parent, research, followUp, deadline, review } = structuredClone(plan);
  const read = (start: Start) => hub.status(start.operation, start.caller);
  const first = read(research);
  const next = read(followUp);
  const key = [parent.runId, parent.revision, first.digest, next.digest, deadline, review];
  const id = 'review-' + createHash('sha256').update(JSON.stringify(key)).digest('hex');
  if (!isDeepStrictEqual(first.start, research) || !isDeepStrictEqual(next.start, followUp) ||
      next.settings.policyRevision !== planRevision(plan) ||
      !Number.isSafeInteger(deadline) || !['automatic', 'parent'].includes(review) ||
      first.start.task === next.start.task || first.start.parentRun !== parent.runId ||
      next.start.parentRun !== parent.runId || next.start.session !== null) {
    throw Error('Invalid fixture plan');
  }

  function tick(inspect: (op: Operation) => Inspection) {
    const child = read(research);
    if (child.state !== 'finished') return { state: 'prerequisite', detail: child.state };
    const current = read(followUp);
    if (current.state !== 'registered') return current;
    if (Date.now() >= deadline) return { state: 'expired' };
    if (review === 'parent') {
      // Recreate a missing notification from the durable prerequisite on
      // every scan. Queue acceptance alone never unlocks admission.
      wakes.record(id, parent);
      const result = wakes.status(id).result;
      if (result === null) return { state: 'review', detail: wakes.notify(id) };
      if (result !== 'continue') return { state: 'operator' };
    }
    return hub.reserve(next.start, op => {
      const check = inspect(op);
      return check.kind === 'ready' ? { ...check, validUntil: Math.min(deadline, check.validUntil) } : check;
    });
  }

  function decide(caller: Binding, choice: 'continue' | 'escalate') {
    if (review !== 'parent' || !['continue', 'escalate'].includes(choice)) throw Error('Invalid decision');
    return wakes.process(id, caller, () => choice);
  }
  return { tick, decide };
}
