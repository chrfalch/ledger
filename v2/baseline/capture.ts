import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  pickAccountForHost,
  type AccountChoice,
  type T3Instances,
} from '../../tools/ledger/accounts.js';
import { tokensOf, usdCost } from '../../tools/ledger/cost.js';
import { isHeavyTask, machineFor, type MachinePick } from '../../tools/ledger/dispatch.js';
import { meterEvents } from '../../tools/ledger/meter-log.js';
import { ACCOUNT_DEFAULTS, parseDispatchSettings, type DispatchSettings } from '../../tools/ledger/settings.js';
import {
  V1_BASELINE_REVISION,
  type AccountDecisionSnapshot,
  type CapturedPlacement,
  type MeterCoverageGap,
  type MeterCoverageScenario,
  type MeterCoverageSnapshot,
  type MeterCoverageSource,
  type PlacementBaselineReport,
  type PlacementDecision,
  type PlacementScenario,
} from './types.js';

/** Stable canonical JSON encoding with sorted object keys for deterministic hashing and comparison. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, field]) => field !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries.map(([key, field]) => `${JSON.stringify(key)}:${canonicalJson(field)}`).join(',')}}`;
}

export function scenarioDigest(scenario: PlacementScenario): string {
  return createHash('sha256').update(canonicalJson(scenario)).digest('hex');
}

function normalizeAccount(choice: AccountChoice | undefined): AccountDecisionSnapshot {
  if (choice === undefined) return { kind: 'none' };
  if ('deferred' in choice) {
    return { kind: 'deferred', host: choice.host, reason: choice.reason, fallback: choice.fallback };
  }
  if (choice.instanceId === undefined) {
    return { kind: 'unused', reason: choice.reason, skipped: choice.skipped };
  }
  return {
    kind: 'picked',
    instanceId: choice.instanceId,
    reason: choice.reason,
    ranked: choice.ranked,
    skipped: choice.skipped,
  };
}

/**
 * Resolves `usageFile` under an isolated temporary home and rejects any path that could escape it,
 * guaranteeing baseline capture never reads or writes live operator files.
 */
function isolatedUsagePath(tempHome: string, usageFile: string): string {
  if (!usageFile.startsWith('~/')) {
    throw new Error(`Isolated baseline capture requires a ~/ usageFile, got ${JSON.stringify(usageFile)}.`);
  }
  const resolvedRoot = path.resolve(tempHome);
  const resolvedFile = path.resolve(resolvedRoot, usageFile.slice(2));
  if (resolvedFile !== resolvedRoot && !resolvedFile.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new Error(`Isolated usageFile ${JSON.stringify(usageFile)} escapes temporary home.`);
  }
  return resolvedFile;
}

function captureAccountChoice(
  settings: DispatchSettings,
  pick: MachinePick,
  now: Date,
  scenario: PlacementScenario,
): AccountDecisionSnapshot {
  const usageFile = settings.accounts?.usageFile ?? ACCOUNT_DEFAULTS.usageFile;
  // Validate upfront so unsafe paths are always rejected even when no accountUsage payload is provided.
  isolatedUsagePath(os.tmpdir(), usageFile);
  const t3Instances = (): T3Instances => {
    if (!pick.here) {
      throw new Error(`Remote pick for ${pick.host} must not inspect local T3 instances.`);
    }
    return new Map(Object.entries(scenario.t3Instances ?? {}));
  };
  if (!pick.here || scenario.accountUsage === undefined) {
    // Guaranteed-nonexistent path avoids any filesystem writes while exercising v1 pickAccountForHost.
    const missingHome = path.join(os.tmpdir(), `ledger-v2-baseline-absent-${randomUUID()}`);
    return normalizeAccount(pickAccountForHost(settings, pick, { home: missingHome, now, t3Instances }));
  }
  const tempHome = mkdtempSync(path.join(os.tmpdir(), 'ledger-v2-baseline-'));
  try {
    const file = isolatedUsagePath(tempHome, usageFile);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(scenario.accountUsage), 'utf8');
    return normalizeAccount(pickAccountForHost(settings, pick, { home: tempHome, now, t3Instances }));
  } finally {
    rmSync(tempHome, { recursive: true, force: true });
  }
}

/**
 * Evaluates a synthetic scenario against the existing v1 machine and account pickers
 * (`tools/ledger/dispatch.ts` and `tools/ledger/accounts.ts`) with no network or live writes.
 */
export function capturePlacement(scenario: PlacementScenario): CapturedPlacement {
  const now = new Date(scenario.now);
  if (Number.isNaN(now.getTime())) {
    throw new Error(`Scenario ${scenario.id} has invalid ISO timestamp ${JSON.stringify(scenario.now)}.`);
  }
  const settings = parseDispatchSettings(scenario.settings, `scenario ${scenario.id}`);
  const keys = [scenario.repoKey, ...scenario.aliases];
  // Never inspect live checkout paths on disk; use heavyOverride when modelling Xcode-folder detection.
  const heavy =
    scenario.heavyOverride ?? isHeavyTask({ repoKeys: keys, labels: scenario.labels ?? [] }, settings, undefined);
  const result = machineFor({
    thisHost: scenario.thisHost,
    repoKey: scenario.repoKey,
    aliases: scenario.aliases,
    noRemote: scenario.noRemote,
    now,
    records: scenario.records,
    settings,
    live: scenario.live,
    readings: scenario.readings,
    activeClaims: new Map(Object.entries(scenario.activeClaims ?? {})),
    childOf: scenario.childOf,
    heavy,
    requires: scenario.requires,
    badRequires: scenario.badRequires,
  });

  let decision: PlacementDecision;
  if (result.pick === null) {
    decision = {
      status: 'no-machine',
      heavy,
      reason: result.reason,
      excluded: result.excluded,
      overridable: result.overridable,
    };
  } else {
    const pick = result.pick;
    const account = captureAccountChoice(settings, pick, now, scenario);
    decision = {
      status: 'picked',
      heavy,
      host: pick.host,
      here: pick.here,
      ...(!pick.here ? { environmentId: pick.environmentId } : {}),
      provider: pick.provider,
      model: pick.model,
      ...(pick.runtimeMode === undefined ? {} : { runtimeMode: pick.runtimeMode }),
      ...('setup' in pick ? { setup: pick.setup } : { problem: pick.problem }),
      ask: result.ask,
      ...(result.askReason === undefined ? {} : { askReason: result.askReason }),
      candidates: result.candidates,
      alternatives: result.alternatives,
      excluded: result.excluded,
      overridable: result.overridable,
      account,
    };
  }

  return {
    scenarioId: scenario.id,
    description: scenario.description,
    baselineRevision: V1_BASELINE_REVISION,
    inputDigest: scenarioDigest(scenario),
    decision,
  };
}

/** Captures a batch of scenarios and records elapsed time for the baseline suite. */
export function capturePlacementSuite(scenarios: readonly PlacementScenario[]): PlacementBaselineReport {
  const started = performance.now();
  const captures = scenarios.map((scenario) => capturePlacement(scenario));
  return {
    baselineRevision: V1_BASELINE_REVISION,
    scenarioCount: captures.length,
    durationMs: Number((performance.now() - started).toFixed(3)),
    captures,
  };
}

const isWithinRoot = (root: string, cwd: string): boolean => {
  const normalRoot = path.resolve(root);
  const normalCwd = path.resolve(cwd);
  return normalCwd === normalRoot || normalCwd.startsWith(`${normalRoot}${path.sep}`);
};

const byText = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

/**
 * Captures v1 meter attribution, pricing coverage and missing-coverage gaps in memory using
 * `tools/ledger/meter-log.ts` (`meterEvents`) and `tools/ledger/cost.ts` (`usdCost`, `tokensOf`).
 */
export function captureMeterCoverage(scenario: MeterCoverageScenario): MeterCoverageSnapshot {
  const validEvents = meterEvents(scenario.rawMeterEvents).filter((event) => event.revived === scenario.revived);
  const droppedOrCollapsedCount = scenario.rawMeterEvents.length - validEvents.length;

  const byKind = { stage: 0, question: 0, 'clear-point': 0, session: 0 };
  let unansweredQuestions = 0;
  const meteredIds = new Set<string>();
  for (const event of validEvents) {
    byKind[event.kind] += 1;
    if (event.session !== undefined) meteredIds.add(event.session);
    if ((event.kind === 'question' || event.kind === 'clear-point') && event.answered === undefined) {
      unansweredQuestions += 1;
    }
  }

  const meteredSessionIds: string[] = [];
  const worktreeFallbackSessionIds: string[] = [];
  const unattributedSessionIds: string[] = [];
  let pricedMessages = 0;
  let unpricedMessages = 0;
  let missingUsageMessages = 0;
  let totalTokens = 0;
  let costUsd = 0;
  let unpricedTokens = 0;
  const unpricedModels = new Set<string>();
  const countedMessageIds = new Set<string>();
  let transcriptQuestions = 0;

  for (const session of scenario.sessions) {
    if (meteredIds.has(session.sessionId)) {
      meteredSessionIds.push(session.sessionId);
    } else if (
      scenario.worktree !== undefined &&
      session.cwd !== undefined &&
      isWithinRoot(scenario.worktree, session.cwd)
    ) {
      worktreeFallbackSessionIds.push(session.sessionId);
    } else {
      unattributedSessionIds.push(session.sessionId);
    }
    transcriptQuestions += session.transcriptQuestions ?? 0;

    for (const message of session.messages) {
      if (message.id !== undefined) {
        if (countedMessageIds.has(message.id)) continue;
        countedMessageIds.add(message.id);
      }
      if (message.usage === undefined) {
        missingUsageMessages += 1;
        continue;
      }
      const tokens = tokensOf(message.usage);
      totalTokens += tokens;
      if (tokens === 0) continue;
      const cost = usdCost(message.model, message.usage);
      if (cost !== undefined) {
        pricedMessages += 1;
        costUsd += cost;
      } else {
        unpricedMessages += 1;
        unpricedTokens += tokens;
        unpricedModels.add(message.model);
      }
    }
  }

  const hasMeterSessions = meteredSessionIds.length > 0;
  const hasWorktreeFallback = worktreeFallbackSessionIds.length > 0;
  const sessionsSource: MeterCoverageSource = hasMeterSessions
    ? hasWorktreeFallback
      ? 'meter+worktree'
      : 'meter'
    : hasWorktreeFallback
      ? 'transcripts'
      : 'none';

  const hasMeterQuestions = byKind.question + byKind['clear-point'] > 0;
  const questionsSource: MeterCoverageSource = hasMeterQuestions
    ? hasWorktreeFallback
      ? 'meter+worktree'
      : 'meter'
    : transcriptQuestions > 0
      ? 'transcripts'
      : 'none';

  const gaps: MeterCoverageGap[] = [];
  if (droppedOrCollapsedCount > 0) {
    gaps.push({
      code: 'dropped-meter-events',
      detail: `${droppedOrCollapsedCount} raw meter event(s) dropped as invalid, duplicate, or from another revival`,
    });
  }
  for (const id of worktreeFallbackSessionIds) {
    gaps.push({
      code: 'worktree-fallback-session',
      detail: `session ${id} attributed via worktree path because meter log had no session event`,
    });
  }
  for (const id of unattributedSessionIds) {
    gaps.push({
      code: 'unattributed-session',
      detail: `session ${id} matched neither meter log nor task worktree`,
    });
  }
  if (!hasMeterQuestions && transcriptQuestions > 0) {
    gaps.push({
      code: 'transcript-only-questions',
      detail: `${transcriptQuestions} question(s) came from transcripts only; clear-point count is unknown`,
    });
  }
  if (unansweredQuestions > 0) {
    gaps.push({
      code: 'unanswered-question',
      detail: `${unansweredQuestions} meter question/clear-point event(s) lack an answered timestamp`,
    });
  }
  if (missingUsageMessages > 0) {
    gaps.push({
      code: 'missing-usage',
      detail: `${missingUsageMessages} assistant message(s) carried no token usage payload`,
    });
  }
  for (const model of [...unpricedModels].sort(byText)) {
    gaps.push({
      code: 'unpriced-model',
      detail: `model ${model} has no price in v1 tools/models.json`,
    });
  }

  return {
    scenarioId: scenario.id,
    description: scenario.description,
    baselineRevision: V1_BASELINE_REVISION,
    slug: scenario.slug,
    repo: scenario.repo,
    events: {
      rawCount: scenario.rawMeterEvents.length,
      validUniqueCount: validEvents.length,
      droppedOrCollapsedCount,
      byKind,
      unansweredQuestions,
    },
    attribution: {
      sessionsSource,
      questionsSource,
      clearPointsKnown: hasMeterQuestions,
      meteredSessionIds: meteredSessionIds.sort(byText),
      worktreeFallbackSessionIds: worktreeFallbackSessionIds.sort(byText),
      unattributedSessionIds: unattributedSessionIds.sort(byText),
    },
    usage: {
      pricedMessages,
      unpricedMessages,
      missingUsageMessages,
      totalTokens,
      costUsd,
      unpricedTokens,
      unpricedModels: [...unpricedModels].sort(byText),
    },
    gaps,
  };
}
