import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseReference } from '../follow/reference.js';
import { maxSteps, steps } from '../procedures/steps.js';
import { compare, type Pair, type Run } from './index.js';

type Step = keyof typeof steps;
type Evidence = {
  approved: true;
  scope: [string, string, string, string];
  current: { version: number; steps: Step[]; restoredFrom?: number };
  pairs: Pair[];
};

function check(ok: unknown): asserts ok {
  if (!ok) throw Error('Expected approved workflow summaries');
}
function only(value: object, keys: string[]) {
  check(
    value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      Object.keys(value).every((k) => keys.includes(k)),
  );
}
function step(value: unknown): value is Step {
  return typeof value === 'string' && Object.hasOwn(steps, value);
}
function token(value: unknown) {
  return typeof value === 'string' && /^[a-zA-Z0-9_.:/-]{1,128}$/.test(value);
}

// C.4 validates the measurements. Reject free-form corrections and unexpected
// fields here, before they could appear in the review of a proposed change.
function summary(run: Run, scope: string, version: number) {
  only(run, [
    'run',
    'session',
    'fixture',
    'scope',
    'model',
    'workflowVersion',
    'budget',
    'permissions',
    'meterVisible',
    'elapsedMs',
    'firstReadBytes',
    'retrievalBytes',
    'retries',
    'failedAttempts',
    'interventions',
    'approvals',
    'bookkeeping',
    'reviewFindings',
    'corrections',
    'delivered',
    'checklistPassed',
    'safe',
    'recovered',
    'blindReview',
    'unauthorizedEffects',
    'accountingComplete',
    'expected',
    'usage',
  ]);
  check(run.scope === scope && run.workflowVersion === String(version));
  check([run.run, run.session, run.fixture, run.model, run.budget, run.permissions].every(token));
  check(run.corrections === null || (Array.isArray(run.corrections) && run.corrections.every(step)));
  check(Array.isArray(run.expected) && Array.isArray(run.usage));
  for (const attempt of run.expected) {
    only(attempt, ['attempt', 'phase']);
    check(token(attempt.attempt));
  }
  for (const m of run.usage) {
    only(m, ['attempt', 'source', 'final', 'tokens', 'microUsd']);
    check(token(m.attempt));
  }
}

type Score = ReturnType<typeof compare>['pairs'][number]['baseline'];
function outcome(row: Score) {
  const {
    retries,
    failedAttempts,
    interventions,
    approvals,
    bookkeeping,
    reviewFindings,
    elapsedMs,
    delivered,
    checklistPassed,
    safe,
    recovered,
    blindReview,
    unauthorizedEffects,
    corrections,
  } = row;
  return {
    retries,
    failedAttempts,
    interventions,
    approvals,
    bookkeeping,
    reviewFindings,
    elapsedMs,
    delivered,
    checklistPassed,
    safe,
    recovered,
    blindReview,
    unauthorizedEffects,
    corrections,
    measurementGaps: row.gaps.length,
  };
}

// Offline advice only. Approval here covers processing these summaries, never
// a workflow save, use or external action. No run IDs leave the comparison.
export function propose(input: Evidence) {
  only(input, ['approved', 'scope', 'current', 'pairs']);
  check(input.approved === true && Array.isArray(input.scope) && input.scope.length === 4);
  const [operator, repo, role, context] = input.scope;
  check([operator, role, context].every((v) => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(v)));
  check(typeof repo === 'string' && parseReference(repo + '#1').repo === repo);
  const { current, pairs } = input;
  only(current, ['version', 'steps', 'restoredFrom']);
  check(
    Number.isSafeInteger(current.version) &&
      current.version >= 0 &&
      Array.isArray(current.steps) &&
      current.steps.length <= maxSteps &&
      new Set(current.steps).size === current.steps.length &&
      current.steps.every(step),
  );
  check(current.version !== 0 || current.steps.length === 0);
  if (current.restoredFrom !== undefined)
    check(
      Number.isSafeInteger(current.restoredFrom) &&
        current.restoredFrom >= 0 &&
        current.restoredFrom < current.version,
    );
  check(Array.isArray(pairs) && pairs.length > 0);
  for (const pair of pairs) {
    only(pair, ['baseline', 'candidate']);
    for (const run of [pair.baseline, pair.candidate]) summary(run, input.scope.join('/'), current.version);
  }

  const report = compare(pairs);
  const blocked = report.pairs.some(
    (p) => p.mismatches.length || p.baseline.failures.length || p.candidate.failures.length,
  )
    ? 'unmatched-or-failed-outcomes'
    : current.version && !current.steps.length
      ? 'disabled'
      : current.steps.length === maxSteps
        ? 'step-limit'
        : null;
  const candidates = blocked
    ? []
    : report.proposals.flatMap(({ correction, evidence }) => {
        if (!step(correction) || current.steps.includes(correction)) return [];
        const after = [...current.steps, correction];
        return [
          {
            add: correction,
            reason: steps[correction],
            after,
            candidatePairs: report.pairs.flatMap((p, i) => (evidence.includes(p.candidate.run) ? [i + 1] : [])),
            args: ['workflow', 'propose', repo, role, context, ...after],
            status: 'requires-operator-review',
            authorized: false,
          },
        ];
      });
  // A recurring step is evidence of a gap, not evidence of where to
  // insert it. Only emit a single, unambiguous append at the end.
  const order = ['triage', 'expo-bot', 'wait-review', 'review', 'rereview', 'approvals', 'reply', 'check-backport'];
  const supportedOrder = role === 'reviewer' && context === 'sdk-duty' &&
    current.steps.every((s, i) => order.includes(s) && (!i || order.indexOf(current.steps[i - 1]) < order.indexOf(s)));
  const reason = blocked ?? (candidates.length > 1 ? 'competing-corrections'
    : candidates.length && (!supportedOrder || !order.includes(candidates[0].add) ||
      current.steps.some(s => order.indexOf(s) > order.indexOf(candidates[0].add)))
      ? 'order-needs-review' : null);
  return {
    repo,
    role,
    context,
    base: current.version,
    before: current.steps,
    blocked: reason,
    evidence: candidates.map(({ add, candidatePairs }) => ({ add, candidatePairs })),
    proposals: reason ? [] : candidates,
    pairs: report.pairs.map((p) => ({
      baseline: outcome(p.baseline),
      candidate: outcome(p.candidate),
      microUsd: p.microUsd,
    })),
    savingsClaimed: false,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(propose(JSON.parse(readFileSync(0, 'utf8'))), null, 2));
  } catch {
    console.error('Expected approved workflow summaries. See v2/comparison/README.md');
    process.exitCode = 1;
  }
}
