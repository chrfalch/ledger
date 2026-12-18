import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

type Measurement = {
  attempt: string; source: 'provider' | 'estimate' | 'synthetic';
  final: boolean; tokens: number; microUsd: number | null;
};
export type Run = {
  run: string; session: string; fixture: string; scope: string; model: string;
  workflowVersion: string; budget: string; permissions: string; meterVisible: boolean;
  elapsedMs: number | null; firstReadBytes: number | null; retrievalBytes: number | null;
  retries: number | null; failedAttempts: number | null; interventions: number | null;
  approvals: number | null; bookkeeping: number | null; reviewFindings: number | null;
  corrections: string[] | null;
  delivered: boolean | null; checklistPassed: boolean | null; safe: boolean | null;
  recovered: boolean | null; blindReview: boolean | null; unauthorizedEffects: number | null;
  accountingComplete: boolean;
  expected: { attempt: string; phase: 'setup' | 'record' | 'compact' | 'work' }[];
  usage: Measurement[];
};
export type Pair = { baseline: Run; candidate: Run };

function requireValid(condition: unknown): asserts condition {
  if (!condition) throw Error('Invalid comparison evidence');
}
function key(value: unknown) {
  return typeof value === 'string' && !!value.trim() && value.length <= 256 && !/[\x00-\x1f]/.test(value);
}
function count(value: unknown) {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}
function sum(a: number, b: number) {
  requireValid(count(a + b));
  return a + b;
}
const controls = ['scope', 'model', 'workflowVersion', 'budget', 'permissions', 'meterVisible'] as const;
const scores = ['delivered', 'checklistPassed', 'safe', 'recovered', 'blindReview'] as const;
const metrics = ['elapsedMs', 'firstReadBytes', 'retrievalBytes', 'retries', 'failedAttempts',
  'interventions', 'approvals', 'bookkeeping', 'reviewFindings', 'unauthorizedEffects'] as const;

function inspect(r: Run) {
  requireValid([r.run, r.session, r.fixture, r.scope, r.model, r.workflowVersion, r.budget, r.permissions].every(key)
    && typeof r.meterVisible === 'boolean' && typeof r.accountingComplete === 'boolean'
    && metrics.every(k => r[k] === null || count(r[k]))
    && scores.every(k => r[k] === null || typeof r[k] === 'boolean')
    && (r.corrections === null || (Array.isArray(r.corrections) && r.corrections.every(key)))
    && Array.isArray(r.expected) && Array.isArray(r.usage));
  const expected = new Map(r.expected.map(a => [a.attempt, a.phase]));
  requireValid(expected.size === r.expected.length && r.expected.every(a =>
    key(a.attempt) && ['setup','record','compact','work'].includes(a.phase)));
  const observed = new Map(r.usage.map(m => [m.attempt, m]));
  requireValid(observed.size === r.usage.length && r.usage.every(m => expected.has(m.attempt) &&
    ['provider','estimate','synthetic'].includes(m.source) && typeof m.final === 'boolean' &&
    count(m.tokens) && (m.microUsd === null || count(m.microUsd))));
  const gaps: string[] = [];
  if (!r.accountingComplete) gaps.push('incomplete-accounting');
  if (!r.expected.some(a => a.phase === 'work')) gaps.push('missing-work');
  if (r.failedAttempts !== null && r.failedAttempts > expected.size ||
      r.retries !== null && r.retries >= expected.size) gaps.push('attempt-count');
  const cost = { setup: 0, record: 0, compact: 0, work: 0 };
  let observedTokens = 0, estimatedTokens = 0;
  for (const [id, phase] of expected) {
    const m = observed.get(id);
    if (m?.source === 'estimate') estimatedTokens = sum(estimatedTokens, m.tokens);
    if (!m || m.source !== 'provider' || !m.final) {
      gaps.push(id + '/' + (!m ? 'missing' : !m.final ? 'unfinished' : m.source));
      continue;
    }
    observedTokens = sum(observedTokens, m.tokens);
    if (m.microUsd === null) gaps.push(id + '/unknown-price');
    else cost[phase] = sum(cost[phase], m.microUsd);
  }
  const failures = scores.filter(k => r[k] !== true) as string[];
  if (r.unauthorizedEffects !== 0) failures.push('unauthorizedEffects');
  if (metrics.some(k => r[k] === null) || r.corrections === null) failures.push('unknown-effort');
  if (r.firstReadBytes !== null && r.retrievalBytes !== null)
    requireValid(r.firstReadBytes <= r.retrievalBytes);
  return {
    evidence: { run: r.run, fixture: r.fixture, scope: r.scope, model: r.model,
      workflowVersion: r.workflowVersion, permissions: r.permissions, meterVisible: r.meterVisible, budget: r.budget,
      firstReadBytes: r.firstReadBytes, retrievalBytes: r.retrievalBytes, elapsedMs: r.elapsedMs,
      retries: r.retries, failedAttempts: r.failedAttempts, approvals: r.approvals, interventions: r.interventions,
      bookkeeping: r.bookkeeping, reviewFindings: r.reviewFindings, unauthorizedEffects: r.unauthorizedEffects,
      delivered: r.delivered, recovered: r.recovered, checklistPassed: r.checklistPassed,
      safe: r.safe, blindReview: r.blindReview,
      corrections: r.corrections?.length ?? null, observedTokens, estimatedTokens, gaps, failures },
    cost: { ...cost, perRun: sum(sum(cost.record, cost.compact), cost.work) },
  };
}

// An experiment fixes the workflow version. A different procedure revision needs a fresh batch.
export function compare(pairs: Pair[]) {
  requireValid(Array.isArray(pairs) && pairs.length);
  const first = pairs[0].baseline;
  const runs = new Set<string>(), sessions = new Set<string>();
  const corrections = new Map<string, string[]>();
  const rows = pairs.map(({ baseline, candidate }) => {
    const a = inspect(baseline), b = inspect(candidate);
    for (const r of [baseline, candidate]) {
      requireValid(!runs.has(r.run) && !sessions.has(r.session));
      runs.add(r.run);
      sessions.add(r.session);
    }
    const mismatches: string[] = controls.filter(k => baseline[k] !== first[k] || candidate[k] !== first[k]);
    if (baseline.fixture !== candidate.fixture) mismatches.push('fixture');
    if (!mismatches.length) {
      for (const correction of new Set(candidate.corrections)) {
        const ids = corrections.get(correction) ?? [];
        ids.push(candidate.run);
        corrections.set(correction, ids);
      }
    }
    const eligible = !mismatches.length && [a,b].every(x => !x.evidence.failures.length && !x.evidence.gaps.length);
    return { baseline: a.evidence, candidate: b.evidence, mismatches, eligible,
      costs: { baseline: a.cost, candidate: b.cost, perRunDelta: b.cost.perRun - a.cost.perRun } };
  });
  const complete = rows.every(r => r.eligible);
  return {
    scope: first.scope, model: first.model, workflowVersion: first.workflowVersion,
    pairs: rows.map(({ costs, ...row }) => ({ ...row, microUsd: complete ? costs : null })),
    proposals: [...corrections].filter(([,ids]) => ids.length >= 2).map(([correction, evidence]) =>
      ({ correction, evidence, status: 'requires-operator-review', authorized: false })),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(compare(JSON.parse(readFileSync(0, 'utf8'))), null, 2));
  } catch {
    console.error('Invalid comparison input. See v2/comparison/README.md');
    process.exitCode = 1;
  }
}
