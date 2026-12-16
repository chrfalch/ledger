import { canonicalJson, scenarioDigest } from './capture.js';
import type {
  CapturedPlacement,
  ExpectedDivergenceRule,
  PlacementComparison,
  PlacementDecision,
  PlacementDivergence,
  PlacementField,
  PlacementScenario,
  PlacementSuiteComparison,
  ScenarioComparison,
} from './types.js';

const PICKED_FIELDS: readonly PlacementField[] = [
  'heavy',
  'host',
  'here',
  'environmentId',
  'provider',
  'model',
  'runtimeMode',
  'setup',
  'problem',
  'ask',
  'askReason',
  'candidates',
  'alternatives',
  'excluded',
  'overridable',
  'account',
];

const NO_MACHINE_FIELDS: readonly PlacementField[] = ['heavy', 'reason', 'excluded', 'overridable'];

function readField(decision: PlacementDecision, field: PlacementField): unknown {
  return (decision as Record<string, unknown>)[field];
}

function classifyDivergence(
  field: PlacementField,
  baseline: unknown,
  candidate: unknown,
  rules: readonly ExpectedDivergenceRule[],
): PlacementDivergence {
  const rule = rules.find(
    (entry) => entry.field === field && entry.explanation.trim().length > 0 && (entry.matches === undefined || entry.matches(baseline, candidate)),
  );
  if (rule !== undefined) {
    return { field, baseline, candidate, classification: 'expected', explanation: rule.explanation };
  }
  return { field, baseline, candidate, classification: 'unexpected' };
}

/**
 * Compares a captured v1 placement decision against a candidate decision (for example, a v2 shadow
 * placement resolver) without executing any side effects. Every differing field must either match
 * an explicit `ExpectedDivergenceRule` or be reported as an unexpected divergence.
 */
export function comparePlacement(
  baseline: PlacementDecision,
  candidate: PlacementDecision,
  expectedRules: readonly ExpectedDivergenceRule[] = [],
): PlacementComparison {
  const divergences: PlacementDivergence[] = [];

  if (baseline.status !== candidate.status) {
    divergences.push(classifyDivergence('status', baseline.status, candidate.status, expectedRules));
    // Also compare fields shared across both outcomes so every difference is surfaced.
    for (const field of ['heavy', 'excluded', 'overridable'] as const) {
      const left = readField(baseline, field);
      const right = readField(candidate, field);
      if (canonicalJson(left) !== canonicalJson(right)) {
        divergences.push(classifyDivergence(field, left, right, expectedRules));
      }
    }
  } else {
    const fields = baseline.status === 'picked' ? PICKED_FIELDS : NO_MACHINE_FIELDS;
    for (const field of fields) {
      const left = readField(baseline, field);
      const right = readField(candidate, field);
      if (canonicalJson(left) !== canonicalJson(right)) {
        divergences.push(classifyDivergence(field, left, right, expectedRules));
      }
    }
  }

  const expectedCount = divergences.filter((item) => item.classification === 'expected').length;
  const unexplainedCount = divergences.length - expectedCount;
  return {
    ok: unexplainedCount === 0,
    matched: divergences.length === 0,
    expectedCount,
    unexplainedCount,
    divergences,
  };
}

/**
 * Runs a shadow placement evaluator across a captured v1 baseline suite and explains or flags
 * every divergence per scenario.
 */
export function comparePlacementSuite(
  baseline: readonly CapturedPlacement[],
  scenarios: readonly PlacementScenario[],
  evaluate: (scenario: PlacementScenario) => PlacementDecision,
  expectedRulesByScenario: Readonly<Record<string, readonly ExpectedDivergenceRule[]>> = {},
): PlacementSuiteComparison {
  const byId = new Map(scenarios.map((scenario) => [scenario.id, scenario]));
  if (!baseline.length || baseline.length !== scenarios.length || byId.size !== scenarios.length ||
      new Set(baseline.map(item => item.scenarioId)).size !== baseline.length) {
    throw new Error('Expected one capture per unique scenario and a nonempty suite.');
  }
  const results: ScenarioComparison[] = [];

  for (const captured of baseline) {
    const scenario = byId.get(captured.scenarioId);
    if (scenario === undefined) {
      throw new Error(`Captured baseline references unknown scenario ${JSON.stringify(captured.scenarioId)}.`);
    }
    if (scenarioDigest(scenario) !== captured.inputDigest) {
      throw new Error(`Inputs changed for ${captured.scenarioId}. Recapture before comparing.`);
    }
    const candidate = evaluate(scenario);
    const rules = expectedRulesByScenario[captured.scenarioId] ?? [];
    results.push({
      scenarioId: captured.scenarioId,
      comparison: comparePlacement(captured.decision, candidate, rules),
    });
  }

  const exactMatches = results.filter(({ comparison }) => comparison.matched).length;
  const withExpectedDivergences = results.filter(
    ({ comparison }) => !comparison.matched && comparison.ok,
  ).length;
  const withUnexplainedDivergences = results.filter(({ comparison }) => !comparison.ok).length;

  return {
    ok: withUnexplainedDivergences === 0,
    total: results.length,
    exactMatches,
    withExpectedDivergences,
    withUnexplainedDivergences,
    results,
  };
}

/** Human-readable report of a shadow comparison suite, listing every expected and unexpected divergence. */
export function formatComparisonSummary(suite: PlacementSuiteComparison): string {
  const lines = [
    `Placement comparison: ${suite.exactMatches}/${suite.total} exact, ${suite.withExpectedDivergences} expected divergence(s), ${suite.withUnexplainedDivergences} unexplained divergence(s).`,
  ];
  for (const { scenarioId, comparison } of suite.results) {
    if (comparison.matched) continue;
    for (const diff of comparison.divergences) {
      const tag = diff.classification === 'expected' ? `expected: ${diff.explanation}` : 'UNEXPLAINED';
      lines.push(`- ${scenarioId}.${diff.field} [${tag}]`);
    }
  }
  return lines.join('\n');
}
