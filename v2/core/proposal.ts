export type Proposal = {
  action: 'apply-proposal';
  kind: 'row' | 'child' | 'rename';
  operation: string;
  taskId: string;
  spaceId: string;
  spaceRevision: number;
  itemRevision: number;
  placementRevision: number;
  selectionRevision: number;
  title: string;
  expiresAt: number;
};

// Canonical field order also binds retries to the exact reviewed input.
export function validateProposal(input: unknown): Proposal {
  if (!input || typeof input !== 'object') throw Error('Expected a proposal');
  const { action, kind, operation, taskId, spaceId, spaceRevision, itemRevision,
    placementRevision, selectionRevision, title, expiresAt } = input as Proposal;
  const result = { action, kind, operation, taskId, spaceId, spaceRevision, itemRevision,
    placementRevision, selectionRevision, title, expiresAt };
  if (Object.keys(input).length !== Object.keys(result).length ||
      action !== 'apply-proposal' || !['row', 'child', 'rename'].includes(kind) ||
      typeof operation !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(operation) ||
      ![taskId, spaceId].every(id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id)) ||
      ![spaceRevision, itemRevision, placementRevision, selectionRevision, expiresAt].every(n => Number.isSafeInteger(n) && n > 0) ||
      typeof title !== 'string' || !title || title.trim() !== title || [...title].length > 240 ||
      /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(title)) throw Error('Invalid task proposal');
  const now = Date.now();
  if (expiresAt <= now || expiresAt > now + 16 * 60_000) throw Error('Expired or invalid proposal time');
  return result;
}
