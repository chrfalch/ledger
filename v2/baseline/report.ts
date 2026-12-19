import { createHash } from 'node:crypto';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { canonicalJson, captureMeterCoverage, capturePlacementSuite } from './capture.js';
import { V1_METER_COVERAGE_FIXTURES, V1_PLACEMENT_FIXTURES } from './fixtures.js';
import { captureV1Inventory } from './inventory.js';
import { captureRealMeterReportBaseline } from './meter-report.js';
import {
  V1_BASELINE_REVISION,
  type B1BaselineReport,
  type CapturedWorkflowOutcome,
} from './types.js';
import { captureWorkflowBaseline } from './workflows.js';

function stripWorkflowTimings(scenarios: readonly CapturedWorkflowOutcome[]): Array<Omit<CapturedWorkflowOutcome, 'durationMs'>> {
  return scenarios.map(({ durationMs: _durationMs, ...rest }) => rest);
}

/**
 * Computes a deterministic SHA-256 digest over all captured v1 contract behavior (placement
 * decisions, synthetic and real meter coverage/gaps, real v1 workflow outcomes, and static
 * adapter/route inventory), excluding wall-clock timings and host-specific runtime metadata.
 */
export function computeB1ContractDigest(report: Omit<B1BaselineReport, 'contractDigest'>): string {
  const deterministicPayload = {
    baselineRevision: report.baselineRevision,
    adapters: report.inventory.adapters,
    liveRoutes: report.inventory.liveRoutes,
    placementCaptures: report.placement.captures,
    syntheticMeter: report.syntheticMeter,
    realMeterReport: {
      baselineRevision: report.realMeterReport.baselineRevision,
      v1Modules: report.realMeterReport.v1Modules,
      window: report.realMeterReport.window,
      taskCount: report.realMeterReport.taskCount,
      tasks: report.realMeterReport.tasks,
      laneCount: report.realMeterReport.laneCount,
      totalLaneCostUsd: report.realMeterReport.totalLaneCostUsd,
      totalAttributedTaskCostUsd: report.realMeterReport.totalAttributedTaskCostUsd,
      unattributedSpendUsd: report.realMeterReport.unattributedSpendUsd,
      unpricedModels: report.realMeterReport.unpricedModels,
      rejectionSource: report.realMeterReport.rejectionSource,
      paceIncluded: report.realMeterReport.paceIncluded,
      gaps: report.realMeterReport.gaps,
    },
    workflows: {
      baselineRevision: report.workflows.baselineRevision,
      scenarioCount: report.workflows.scenarioCount,
      counts: report.workflows.counts,
      scenarios: stripWorkflowTimings(report.workflows.scenarios),
    },
  };
  return createHash('sha256').update(canonicalJson(deterministicPayload)).digest('hex');
}

/**
 * Executes the complete B1 v1 baseline capture suite using isolated disposable fixtures only.
 * Performs no production writes, no live store reads, and no external launches.
 */
export function captureV1BaselineReport(): B1BaselineReport {
  const totalStart = performance.now();

  const invStart = performance.now();
  const inventory = captureV1Inventory();
  const inventoryMs = Number((performance.now() - invStart).toFixed(3));

  const placement = capturePlacementSuite(V1_PLACEMENT_FIXTURES);

  const synthStart = performance.now();
  const syntheticMeter = V1_METER_COVERAGE_FIXTURES.map((scenario) => captureMeterCoverage(scenario));
  const syntheticMeterMs = Number((performance.now() - synthStart).toFixed(3));

  const realMeterReport = captureRealMeterReportBaseline();
  const workflows = captureWorkflowBaseline();

  const totalMs = Number((performance.now() - totalStart).toFixed(3));
  const body: Omit<B1BaselineReport, 'contractDigest'> = {
    baselineRevision: V1_BASELINE_REVISION,
    timings: {
      totalMs,
      placementSuiteMs: placement.durationMs,
      syntheticMeterMs,
      workflowsMs: workflows.durationMs,
      realMeterReportMs: realMeterReport.durationMs,
      inventoryMs,
    },
    inventory,
    placement,
    syntheticMeter,
    realMeterReport,
    workflows,
  };

  return {
    ...body,
    contractDigest: computeB1ContractDigest(body),
  };
}

/** Formats a concise human-readable summary of a captured B1 baseline report. */
export function formatB1Summary(report: B1BaselineReport): string {
  const { timings, workflows, placement, realMeterReport, inventory } = report;
  const lines = [
    `Ledger v1 Baseline (B1) — design baseline ${report.baselineRevision}, repo ${inventory.repoRevision}`,
    `Contract digest: ${report.contractDigest}`,
    `Timings: total ${timings.totalMs}ms (placement ${timings.placementSuiteMs}ms, synthetic-meter ${timings.syntheticMeterMs}ms, real-meter-report ${timings.realMeterReportMs}ms, workflows ${timings.workflowsMs}ms, inventory ${timings.inventoryMs}ms)`,
    `Adapters: ${inventory.adapters.map((a) => `${a.name}@${a.version}`).join(', ')} (external binaries probed: ${inventory.externalBinariesProbed})`,
    `Live routes frozen: ${inventory.liveRoutes.length} | Placement scenarios: ${placement.scenarioCount}`,
    `Real v1 workflows: ${workflows.scenarioCount} (${workflows.counts.successfulStarts} successful starts, ${workflows.counts.refusedStarts} refused starts, ${workflows.counts.interruptedPickups} interrupted pickups; duplicate threads: ${workflows.counts.duplicateThreads}, stranded: ${workflows.counts.strandedOutcomes}, manual repair: ${workflows.counts.manualRepairCases})`,
  ];
  for (const s of workflows.scenarios) {
    const gaps = s.metrics.observedGaps.length > 0 ? ` gaps=[${s.metrics.observedGaps.join(', ')}]` : '';
    lines.push(`  - [${s.category}] ${s.scenarioId}: ${s.outcomeStatus} (${s.durationMs}ms)${gaps}`);
  }
  lines.push(
    `Real v1 meter report: ${realMeterReport.taskCount} tasks, $${realMeterReport.totalAttributedTaskCostUsd.toFixed(2)} attributed / $${realMeterReport.totalLaneCostUsd.toFixed(2)} lane total ($${realMeterReport.unattributedSpendUsd.toFixed(2)} unattributed), ${realMeterReport.gaps.length} gap(s)`,
  );
  for (const gap of realMeterReport.gaps) {
    lines.push(`  - [meter-gap] ${gap.code}: ${gap.detail}`);
  }
  lines.push(`Limitations (${inventory.limitations.length}):`);
  for (const lim of inventory.limitations) {
    lines.push(`  - ${lim.id} (${lim.trackedBy}): ${lim.reason}`);
  }
  return lines.join('\n');
}

// Standalone CLI execution (`npx tsx v2/baseline/report.ts [--json]`)
const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const report = captureV1BaselineReport();
  if (process.argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatB1Summary(report)}\n`);
  }
}
