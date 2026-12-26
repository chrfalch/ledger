import { parseTimestampMs, requireId, roundUsd } from './extract.js';
import type { CostCoverage, TaskMeterReport } from './store.js';

export type ClockBasis = 'monotonic-ms' | 'utc-wall-ms';
export type BudgetEnforcement = 'hard' | 'advisory';
export type BudgetAction = 'allow' | 'allow-with-warning' | 'block' | 'stop-and-checkpoint' | 'refuse';

export type TimeExtension = Readonly<{
  extensionId: string;
  addedMs: number;
  approvedAt: number | string;
  approvedBy: string;
  reason?: string;
}>;

export type TimeBudgetPolicy = Readonly<{
  clockBasis: ClockBasis;
  firstExecutionAt: number | string;
  limitMs: number;
  extensions?: readonly TimeExtension[];
}>;

export type TokenBudgetPolicy = Readonly<{
  limitTokens: number;
  enforcement: BudgetEnforcement;
  providerEnforceable: boolean;
}>;

export type CostBudgetPolicy = Readonly<{
  limitUsd: number;
  enforcement: BudgetEnforcement;
  purpose?: 'spend-limit' | 'subscription-capacity';
}>;

export type TaskBudgetPolicy = Readonly<{
  time?: TimeBudgetPolicy;
  tokens?: TokenBudgetPolicy;
  cost?: CostBudgetPolicy;
}>;

export type TimeBudgetDecision = Readonly<{
  clockBasis: ClockBasis;
  firstExecutionAt: number;
  now: number;
  baseLimitMs: number;
  extensionMs: number;
  effectiveLimitMs: number;
  elapsedMs: number;
  remainingMs: number;
  overrunMs: number;
  status: 'within-limit' | 'expired';
  action: 'allow' | 'stop-and-checkpoint';
  checkpointRequested: boolean;
  requiresExtensionToResume: boolean;
  reasons: readonly string[];
}>;

export type TokenBudgetDecision = Readonly<{
  enforcement: BudgetEnforcement;
  providerEnforceable: boolean;
  observedTokens: number;
  estimatedTokensExcluded: number;
  limitTokens: number;
  remainingTokens: number;
  overrunTokens: number;
  coverageIncomplete: boolean;
  status:
    | 'within-limit'
    | 'within-limit-incomplete-coverage'
    | 'incomplete-coverage'
    | 'exceeded'
    | 'refused-unenforceable';
  action: 'allow' | 'allow-with-warning' | 'block' | 'refuse';
  reasons: readonly string[];
  warnings: readonly string[];
}>;

export type CostBudgetDecision = Readonly<{
  enforcement: BudgetEnforcement;
  purpose: 'spend-limit' | 'subscription-capacity';
  observedCostUsd: number;
  estimatedCostUsdExcluded: number;
  limitUsd: number;
  remainingUsd: number;
  overrunUsd: number;
  coverageStatus: CostCoverage['status'];
  coverageIncomplete: boolean;
  status:
    | 'within-limit'
    | 'within-limit-incomplete-coverage'
    | 'incomplete-cost-coverage'
    | 'exceeded'
    | 'refused-subscription-inference';
  action: 'allow' | 'allow-with-warning' | 'block' | 'refuse';
  reasons: readonly string[];
  warnings: readonly string[];
}>;

export type TaskBudgetDecision = Readonly<{
  dispatchAllowed: boolean;
  action: BudgetAction;
  checkpointRequested: boolean;
  reasons: readonly string[];
  warnings: readonly string[];
  time?: TimeBudgetDecision;
  tokens?: TokenBudgetDecision;
  cost?: CostBudgetDecision;
}>;

export function evaluateTimeBudget(policy: TimeBudgetPolicy, nowInput: number | string): TimeBudgetDecision {
  if (policy.clockBasis !== 'monotonic-ms' && policy.clockBasis !== 'utc-wall-ms') {
    throw new Error(`Invalid clockBasis: ${String(policy.clockBasis)}`);
  }
  if (!Number.isSafeInteger(policy.limitMs) || policy.limitMs <= 0) {
    throw new Error('Time budget limitMs must be a positive safe integer');
  }

  const firstExecutionAt = parseTimestampMs(policy.firstExecutionAt, 'firstExecutionAt');
  const now = parseTimestampMs(nowInput, 'now');
  if (now < firstExecutionAt) {
    throw new Error('Evaluation clock precedes firstExecutionAt');
  }

  const seenExtensions = new Set<string>();
  let extensionMs = 0;
  for (const ext of policy.extensions ?? []) {
    const extId = requireId(ext.extensionId, 'extensionId');
    if (seenExtensions.has(extId)) throw new Error(`Duplicate time extension: ${extId}`);
    seenExtensions.add(extId);
    requireId(ext.approvedBy, 'approvedBy');
    parseTimestampMs(ext.approvedAt, 'approvedAt');
    if (!Number.isSafeInteger(ext.addedMs) || ext.addedMs <= 0) {
      throw new Error(`Time extension ${extId} addedMs must be a positive safe integer`);
    }
    extensionMs += ext.addedMs;
  }

  const effectiveLimitMs = policy.limitMs + extensionMs;
  const elapsedMs = now - firstExecutionAt;
  const expired = elapsedMs >= effectiveLimitMs;
  const remainingMs = expired ? 0 : effectiveLimitMs - elapsedMs;
  const overrunMs = expired ? elapsedMs - effectiveLimitMs : 0;

  return Object.freeze({
    clockBasis: policy.clockBasis,
    firstExecutionAt,
    now,
    baseLimitMs: policy.limitMs,
    extensionMs,
    effectiveLimitMs,
    elapsedMs,
    remainingMs,
    overrunMs,
    status: expired ? 'expired' : 'within-limit',
    action: expired ? 'stop-and-checkpoint' : 'allow',
    checkpointRequested: expired,
    requiresExtensionToResume: expired,
    reasons: expired ? ['time-box-expired', 'extension-required-to-resume'] : [],
  });
}

export function evaluateTokenBudget(policy: TokenBudgetPolicy, report: TaskMeterReport): TokenBudgetDecision {
  if (!Number.isSafeInteger(policy.limitTokens) || policy.limitTokens <= 0) {
    throw new Error('Token budget limitTokens must be a positive safe integer');
  }
  if (policy.enforcement !== 'hard' && policy.enforcement !== 'advisory') {
    throw new Error('Invalid token budget enforcement');
  }
  if (typeof policy.providerEnforceable !== 'boolean') {
    throw new Error('Invalid providerEnforceable flag');
  }

  const observedTokens = report.observed.totalTokens;
  const estimatedTokensExcluded = report.estimated.totalTokens;
  const remainingTokens = Math.max(0, policy.limitTokens - observedTokens);
  const overrunTokens = Math.max(0, observedTokens - policy.limitTokens);

  const missingTokenReasons: string[] = [];
  if (report.coverage.labels.includes('ambiguous-parent')) missingTokenReasons.push('ambiguous-parent');
  if (report.coverage.missingUsageCount > 0) missingTokenReasons.push('missing-usage');
  if (report.coverage.unuploadedOfflineGaps.length > 0) missingTokenReasons.push('unuploaded-offline-gap');
  if (report.coverage.unresolvedAttempts.length > 0) missingTokenReasons.push('unresolved-attempt');
  // Tokens the total leaves out, as the cost budget counts them: an attempt
  // with no final usage, a stream not yet final, a provider it cannot decode.
  for (const label of ['unmetered-attempt', 'unfinished-stream', 'unsupported-provider'] as const)
    if (report.coverage.labels.includes(label)) missingTokenReasons.push(label);
  const coverageIncomplete = missingTokenReasons.length > 0;

  // LLP 0009: Refuse a hard token cap when the provider cannot enforce it.
  if (policy.enforcement === 'hard' && !policy.providerEnforceable) {
    return Object.freeze({
      enforcement: policy.enforcement,
      providerEnforceable: policy.providerEnforceable,
      observedTokens,
      estimatedTokensExcluded,
      limitTokens: policy.limitTokens,
      remainingTokens,
      overrunTokens,
      coverageIncomplete,
      status: 'refused-unenforceable',
      action: 'refuse',
      reasons: ['hard-token-cap-provider-unenforceable'],
      warnings: coverageIncomplete ? missingTokenReasons : [],
    });
  }

  if (observedTokens >= policy.limitTokens) {
    const isHard = policy.enforcement === 'hard';
    return Object.freeze({
      enforcement: policy.enforcement,
      providerEnforceable: policy.providerEnforceable,
      observedTokens,
      estimatedTokensExcluded,
      limitTokens: policy.limitTokens,
      remainingTokens,
      overrunTokens,
      coverageIncomplete,
      status: 'exceeded',
      action: isHard ? 'block' : 'allow-with-warning',
      reasons: isHard ? ['hard-token-limit-exceeded'] : [],
      warnings: isHard
        ? (coverageIncomplete ? missingTokenReasons : [])
        : ['advisory-token-limit-exceeded', ...missingTokenReasons],
    });
  }

  if (coverageIncomplete) {
    const isHard = policy.enforcement === 'hard';
    return Object.freeze({
      enforcement: policy.enforcement,
      providerEnforceable: policy.providerEnforceable,
      observedTokens,
      estimatedTokensExcluded,
      limitTokens: policy.limitTokens,
      remainingTokens,
      overrunTokens,
      coverageIncomplete: true,
      status: isHard ? 'incomplete-coverage' : 'within-limit-incomplete-coverage',
      action: isHard ? 'block' : 'allow-with-warning',
      reasons: isHard ? ['hard-token-cap-incomplete-coverage', ...missingTokenReasons] : [],
      warnings: isHard ? [] : ['advisory-token-coverage-incomplete', ...missingTokenReasons],
    });
  }

  return Object.freeze({
    enforcement: policy.enforcement,
    providerEnforceable: policy.providerEnforceable,
    observedTokens,
    estimatedTokensExcluded,
    limitTokens: policy.limitTokens,
    remainingTokens,
    overrunTokens,
    coverageIncomplete: false,
    status: 'within-limit',
    action: 'allow',
    reasons: [],
    warnings: [],
  });
}

export function evaluateCostBudget(policy: CostBudgetPolicy, report: TaskMeterReport): CostBudgetDecision {
  if (typeof policy.limitUsd !== 'number' || !Number.isFinite(policy.limitUsd) || policy.limitUsd <= 0) {
    throw new Error('Cost budget limitUsd must be a positive finite number');
  }
  if (policy.enforcement !== 'hard' && policy.enforcement !== 'advisory') {
    throw new Error('Invalid cost budget enforcement');
  }
  const purpose = policy.purpose ?? 'spend-limit';
  if (purpose !== 'spend-limit' && purpose !== 'subscription-capacity') {
    throw new Error('Invalid cost budget purpose');
  }

  const observedCostUsd = report.observed.usdCost;
  const estimatedCostUsdExcluded = report.estimated.usdCost;
  const remainingUsd = roundUsd(Math.max(0, policy.limitUsd - observedCostUsd));
  const overrunUsd = roundUsd(Math.max(0, observedCostUsd - policy.limitUsd));
  const coverageStatus = report.coverage.status;
  const coverageIncomplete = coverageStatus !== 'complete';

  const gapLabels = report.coverage.labels.filter(
    (label) =>
      label === 'unknown-price' ||
      label === 'missing-usage' ||
      label === 'ambiguous-parent' ||
      label === 'unuploaded-offline-gap' ||
      label === 'unresolved-attempt',
  );

  // LLP 0009: Never infer remaining subscription capacity from estimated dollar cost.
  if (purpose === 'subscription-capacity') {
    return Object.freeze({
      enforcement: policy.enforcement,
      purpose,
      observedCostUsd,
      estimatedCostUsdExcluded,
      limitUsd: policy.limitUsd,
      remainingUsd,
      overrunUsd,
      coverageStatus,
      coverageIncomplete,
      status: 'refused-subscription-inference',
      action: 'refuse',
      reasons: ['subscription-capacity-from-usd-forbidden'],
      warnings: gapLabels,
    });
  }

  if (observedCostUsd >= policy.limitUsd) {
    const isHard = policy.enforcement === 'hard';
    return Object.freeze({
      enforcement: policy.enforcement,
      purpose,
      observedCostUsd,
      estimatedCostUsdExcluded,
      limitUsd: policy.limitUsd,
      remainingUsd,
      overrunUsd,
      coverageStatus,
      coverageIncomplete,
      status: 'exceeded',
      action: isHard ? 'block' : 'allow-with-warning',
      reasons: isHard ? ['hard-cost-limit-exceeded'] : [],
      warnings: isHard
        ? gapLabels
        : ['advisory-cost-limit-exceeded', ...gapLabels],
    });
  }

  if (coverageIncomplete) {
    const isHard = policy.enforcement === 'hard';
    return Object.freeze({
      enforcement: policy.enforcement,
      purpose,
      observedCostUsd,
      estimatedCostUsdExcluded,
      limitUsd: policy.limitUsd,
      remainingUsd,
      overrunUsd,
      coverageStatus,
      coverageIncomplete: true,
      status: isHard ? 'incomplete-cost-coverage' : 'within-limit-incomplete-coverage',
      action: isHard ? 'block' : 'allow-with-warning',
      reasons: isHard ? ['hard-cost-cap-incomplete-coverage', ...gapLabels] : [],
      warnings: isHard ? [] : ['advisory-cost-coverage-incomplete', ...gapLabels],
    });
  }

  return Object.freeze({
    enforcement: policy.enforcement,
    purpose,
    observedCostUsd,
    estimatedCostUsdExcluded,
    limitUsd: policy.limitUsd,
    remainingUsd,
    overrunUsd,
    coverageStatus,
    coverageIncomplete: false,
    status: 'within-limit',
    action: 'allow',
    reasons: [],
    warnings: [],
  });
}

const ACTION_PRECEDENCE: Record<BudgetAction, number> = {
  allow: 0,
  'allow-with-warning': 1,
  block: 2,
  'stop-and-checkpoint': 3,
  refuse: 4,
};

/**
 * Evaluates pinned task-level time, token, and cost budgets against a hub metering report.
 */
export function evaluateTaskBudget(input: {
  policy: TaskBudgetPolicy;
  report: TaskMeterReport;
  now?: number | string;
}): TaskBudgetDecision {
  const time = input.policy.time
    ? evaluateTimeBudget(input.policy.time, input.now ?? Date.now())
    : undefined;
  const tokens = input.policy.tokens
    ? evaluateTokenBudget(input.policy.tokens, input.report)
    : undefined;
  const cost = input.policy.cost
    ? evaluateCostBudget(input.policy.cost, input.report)
    : undefined;

  let action: BudgetAction = 'allow';
  const pick = (candidate: BudgetAction): void => {
    if (ACTION_PRECEDENCE[candidate] > ACTION_PRECEDENCE[action]) action = candidate;
  };
  if (time) pick(time.action);
  if (tokens) pick(tokens.action);
  if (cost) pick(cost.action);

  const reasons = [
    ...(time?.reasons ?? []),
    ...(tokens?.reasons ?? []),
    ...(cost?.reasons ?? []),
  ];
  const warnings = [
    ...(tokens?.warnings ?? []),
    ...(cost?.warnings ?? []),
  ];

  return Object.freeze({
    dispatchAllowed: action === 'allow' || action === 'allow-with-warning',
    action,
    checkpointRequested: time?.checkpointRequested ?? false,
    reasons,
    warnings,
    ...(time ? { time } : {}),
    ...(tokens ? { tokens } : {}),
    ...(cost ? { cost } : {}),
  });
}
