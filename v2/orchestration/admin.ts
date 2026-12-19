// LLP 0009 counts explicit actions, including individual actions inside a batch.
type Role = 'parent' | 'child1' | 'child2';
type Category = 'find-ready' | 'rebuild-context' | 'copy-id' | 'poll' | 'duplicate-status' | 'other-bookkeeping'
  | 'implementation' | 'review' | 'required-approval';

export interface AdministrationRun {
  actions: readonly { role: Role; category: Category }[] | null;
  operatorInterventions: number | null; // Excludes required approvals.
  outcomes: {
    completed: boolean | null;
    restartedAfterFirstChild: boolean | null;
    resumedWithNextTaskAndContext: boolean | null;
    bothDeliveriesOnBoard: boolean | null;
    noDuplicateReports: boolean | null;
    reviewEvidencePreserved: boolean | null;
  };
  missing: readonly string[];
}

function summarize(run: AdministrationRun | null) {
  if (run === null) return null;
  const { actions, operatorInterventions, outcomes, missing } = run;
  if (operatorInterventions !== null && (!Number.isSafeInteger(operatorInterventions) || operatorInterventions < 0)) {
    throw new RangeError('Expected a nonnegative intervention count');
  }
  const byRole: Record<Role, Partial<Record<Category, number>>> = { parent: {}, child1: {}, child2: {} };
  let steps = 0;
  for (const { role, category } of actions ?? []) {
    if (category === 'implementation' || category === 'review' || category === 'required-approval') continue;
    const counts = byRole[role];
    counts[category] = (counts[category] ?? 0) + 1;
    steps++;
  }
  return { steps: actions && steps, byRole: actions && byRole, operatorInterventions, outcomes, missing };
}

type Summary = ReturnType<typeof summarize>;

function verdict(a: Summary, b: Summary) {
  if (!a || !b || a.missing.length || b.missing.length || a.steps === null || b.steps === null ||
      a.operatorInterventions === null || b.operatorInterventions === null ||
      Object.values(a.outcomes).includes(null) || Object.values(b.outcomes).includes(null) ||
      !a.outcomes.completed || !a.outcomes.restartedAfterFirstChild || !b.outcomes.restartedAfterFirstChild) {
    return 'unknown';
  }
  return Object.values(b.outcomes).every(Boolean) && b.steps < a.steps &&
    b.operatorInterventions <= a.operatorInterventions ? 'improved' : 'failed';
}

// Caller supplies matched two-child replays. The canvas search reference is not a baseline.
export function compareAdministration(baseline: AdministrationRun | null, candidate: AdministrationRun | null) {
  const v1 = summarize(baseline);
  const v2 = summarize(candidate);
  return { v1, v2, verdict: verdict(v1, v2) };
}
