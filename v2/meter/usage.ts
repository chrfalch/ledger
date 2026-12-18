import { pathToFileURL } from 'node:url';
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [file, taskId, ...extra] = process.argv.slice(2);
  if (!file || !taskId || extra.length) {
    console.error('Usage: node --import tsx v2/meter/usage.ts HUB.sqlite TASK_ID');
    process.exitCode = 1;
  } else {
    try {
      const { task, tree } = HubMeterStore.readReports(file, taskId);
      console.log(JSON.stringify({ taskId: task.taskId, quota: 'unknown', task: summary(task), tree: summary(tree) }, null, 2));
    } catch {
      console.error('Cannot read usage. Check the existing hub meter file and task ID.');
      process.exitCode = 1;
    }
  }
}
