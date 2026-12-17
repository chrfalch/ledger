import type { Inspection, Operation, Scheduled } from '../execution/journal.js';

// Trusted rehearsal only. Instructions are non-secret configuration. The caller
// supplies an approved ceiling independently of editable workflow defaults.
export type Workflow = { version: string; role: string; instructions: string };
export type Permission = 'pickup' | 'report' | 'draft';
export type Ceiling = { parentLimit: number; permissions: readonly Permission[] };
type Snapshot = Workflow & Ceiling & { policy: string };

function encode(snapshot: Snapshot) {
  const { version, role, instructions, policy, parentLimit, permissions } = snapshot;
  if (![version, role, instructions, policy].every(s => typeof s === 'string' && s.trim()) ||
      !Number.isSafeInteger(parentLimit) || parentLimit < 1 || !Array.isArray(permissions) ||
      !permissions.every(p => ['pickup', 'report', 'draft'].includes(p))) throw Error('Invalid workflow pin');
  return JSON.stringify({ version, role, instructions, policy, parentLimit, permissions: [...new Set(permissions)].sort() });
}

// The journal's opaque policy revision is part of the immutable tree digest
// and witnessed snapshot. Persist the small effective configuration there so
// restart and rollback never need to consult mutable workflow defaults.
export function pinWorkflow(task: Scheduled, workflow: Workflow, ceiling: Ceiling): Scheduled {
  const copy = structuredClone(task);
  copy.settings.policyRevision = encode({
    version: workflow.version, role: workflow.role, instructions: workflow.instructions,
    parentLimit: ceiling.parentLimit, permissions: ceiling.permissions, policy: task.settings.policyRevision,
  });
  return copy;
}

export function readWorkflow(op: Operation): Snapshot {
  const encoded = op.settings.policyRevision;
  const snapshot = JSON.parse(encoded);
  if (encode(snapshot) !== encoded) throw Error('Invalid workflow pin');
  return snapshot;
}

export type LiveCheck = (op: Operation) => Inspection & { permissions?: readonly Permission[] };

// Wrap both Coordinator's hub scan and the worker's next() check. For later
// simulated effects, inspect the current journal operation again each time.
export function workflowCheck(live: LiveCheck, effect: Permission = 'pickup') {
  return (op: Operation): Inspection => {
    const pin = readWorkflow(op);
    const current = live(structuredClone(op));
    if (current.kind !== 'ready') return current;
    if (current.policyRevision !== pin.policy || !Number.isSafeInteger(current.validUntil) ||
        current.validUntil <= Date.now() || !op.schedule || op.schedule.job.deadline <= Date.now())
      return { kind: 'deferred', reason: 'Stale workflow authority' };
    if (!pin.permissions.includes(effect) || !Array.isArray(current.permissions) ||
        !current.permissions.includes(effect) || (effect !== 'pickup' && op.state !== 'uncertain'))
      return { kind: 'refused', reason: 'Workflow action denied' };
    const { hostLimit, outside, validUntil } = current;
    return { kind: 'ready', hostLimit, outside, validUntil, policyRevision: op.settings.policyRevision,
      parentLimit: Math.min(pin.parentLimit, current.parentLimit!) };
  };
}
