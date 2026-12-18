import { HubMeterStore, type TaskMeterReport, type UsageBucketSummary } from './store.js';

function totals({ usdCost, ...bucket }: UsageBucketSummary) {
  return { ...bucket, pricedSubtotalUsd: bucket.pricedTokens ? usdCost : null };
}

function summary(report: TaskMeterReport) {
  const { firstExecutionAt, lastObservedAt, coverage } = report;
  return {
    includedTaskIds: report.includedTaskIds,
    observed: totals(report.observed),
    estimated: totals(report.estimated),
    elapsedMs: firstExecutionAt === null || lastObservedAt === null ? null : lastObservedAt - firstExecutionAt,
    activeDurationMs: report.activeDurationMs,
    attempts: report.events.attempts,
    failedAttempts: coverage.failedAttempts,
    unresolvedAttempts: coverage.unresolvedAttempts,
    costCoverage: coverage.status,
    labels: coverage.labels,
    missingUsageCount: coverage.missingUsageCount,
    unpricedModels: coverage.unpricedModels,
    offlineGaps: coverage.unuploadedOfflineGaps.length,
  };
}

export function readUsage(file: string, taskId: string) {
  const { task, tree } = HubMeterStore.readReports(file, taskId);
  return { taskId: task.taskId, quota: 'unknown' as const, task: summary(task), tree: summary(tree) };
}
