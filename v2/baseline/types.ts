import type { LaunchAccount, RankedAccount, SkippedAccount } from '../../tools/ledger/accounts.js';
import type { Usage } from '../../tools/ledger/cost.js';
import type {
  ChildOf,
  LiveData,
  MachineAdvice,
  MachineCandidate,
  MachineExclusion,
  MachinePick,
  ProjectSetup,
  T3Readings,
} from '../../tools/ledger/dispatch.js';
import type { HostRecord } from '../../tools/ledger/hosts.js';
import type { MeterSource } from '../../tools/ledger/report.js';
import type { RuntimeMode } from '../../tools/ledger/settings.js';

/** Design baseline revision recorded by LLP 0009 ("What counts as success"). */
export const V1_BASELINE_REVISION = '495a7fd';

/** Local T3 provider instance table supplied to v1 account selection. */
export type T3InstanceTable = Readonly<Record<string, { driver: string; enabled: boolean }>>;

/**
 * Deterministic, JSON-serializable input for a single v1 placement decision.
 * Uses synthetic paths and a fixed ISO clock so captures need no network or live files.
 */
export type PlacementScenario = {
  id: string;
  description: string;
  thisHost: string;
  repoKey: string;
  aliases: readonly string[];
  noRemote: boolean;
  /** Fixed ISO timestamp supplied as the clock to v1 dispatch and account pickers. */
  now: string;
  records: readonly HostRecord[];
  /** Raw dispatch settings validated through v1 parseDispatchSettings. */
  settings: Record<string, unknown>;
  live?: LiveData;
  readings?: T3Readings;
  activeClaims?: Readonly<Record<string, number>>;
  childOf?: ChildOf;
  labels?: readonly string[];
  /** Overrides isHeavyTask when modelling checkout-based detection without touching disk. */
  heavyOverride?: boolean;
  requires?: readonly string[];
  badRequires?: string;
  /** T3 provider instances visible on `thisHost` for local Claude account-pool picks. */
  t3Instances?: T3InstanceTable;
  /** In-memory JSON payload for the local account usage file (must pair with a ~/ usageFile). */
  accountUsage?: unknown;
};

/** Normalized snapshot of v1 pickAccountForHost output. */
export type AccountDecisionSnapshot =
  | { kind: 'none' }
  | { kind: 'picked'; instanceId: string; reason: string; ranked: RankedAccount[]; skipped: SkippedAccount[] }
  | { kind: 'unused'; reason: string; skipped: SkippedAccount[] }
  | { kind: 'deferred'; host: string; reason: string; fallback: LaunchAccount };

/** Normalized v1 placement decision, capturing both machine and account outcomes. */
export type PlacementDecision =
  | {
      status: 'picked';
      heavy: boolean;
      host: string;
      here: boolean;
      environmentId?: string;
      provider: string;
      model: string;
      runtimeMode?: RuntimeMode;
      setup?: ProjectSetup;
      problem?: string;
      ask: boolean;
      askReason?: string;
      candidates: MachineCandidate[];
      alternatives: MachinePick[];
      excluded: MachineExclusion[];
      overridable: MachineAdvice[];
      account: AccountDecisionSnapshot;
    }
  | {
      status: 'no-machine';
      heavy: boolean;
      reason: string;
      excluded: MachineExclusion[];
      overridable: MachineAdvice[];
    };

/** Captured v1 placement decision bound to its scenario digest and baseline revision. */
export type CapturedPlacement = {
  scenarioId: string;
  description: string;
  baselineRevision: string;
  inputDigest: string;
  decision: PlacementDecision;
};

/** Output of capturing a full placement fixture suite. */
export type PlacementBaselineReport = {
  baselineRevision: string;
  scenarioCount: number;
  durationMs: number;
  captures: CapturedPlacement[];
};

/** One observed assistant message in a synthetic session transcript. */
export type ObservedMessage = {
  id?: string;
  model: string;
  usage?: Usage;
};

/** One observed session evaluated for v1 meter coverage and cost attribution. */
export type ObservedSession = {
  sessionId: string;
  /** First working directory observed for the session, used by v1 worktree fallback. */
  cwd?: string;
  /** AskUserQuestion calls observed in the transcript when meter question events are absent. */
  transcriptQuestions?: number;
  messages: readonly ObservedMessage[];
};

/** Deterministic input for capturing v1 meter coverage and missing-data gaps. */
export type MeterCoverageScenario = {
  id: string;
  description: string;
  slug: string;
  repo: string;
  worktree?: string;
  revived?: string;
  /** Raw meter events (including malformed or duplicate entries) normalized through v1 meterEvents. */
  rawMeterEvents: readonly unknown[];
  sessions: readonly ObservedSession[];
};

export type MeterCoverageSource = MeterSource | 'none';

export type MeterGapCode =
  | 'dropped-meter-events'
  | 'worktree-fallback-session'
  | 'unattributed-session'
  | 'transcript-only-questions'
  | 'unanswered-question'
  | 'missing-usage'
  | 'unpriced-model';

export type MeterCoverageGap = {
  code: MeterGapCode;
  detail: string;
};

/** Baseline snapshot of v1 meter attribution, pricing coverage and gaps for one task. */
export type MeterCoverageSnapshot = {
  scenarioId: string;
  description: string;
  baselineRevision: string;
  slug: string;
  repo: string;
  events: {
    rawCount: number;
    validUniqueCount: number;
    droppedOrCollapsedCount: number;
    byKind: {
      stage: number;
      question: number;
      'clear-point': number;
      session: number;
    };
    unansweredQuestions: number;
  };
  attribution: {
    sessionsSource: MeterCoverageSource;
    questionsSource: MeterCoverageSource;
    clearPointsKnown: boolean;
    meteredSessionIds: string[];
    worktreeFallbackSessionIds: string[];
    unattributedSessionIds: string[];
  };
  usage: {
    pricedMessages: number;
    unpricedMessages: number;
    missingUsageMessages: number;
    totalTokens: number;
    costUsd: number;
    unpricedTokens: number;
    unpricedModels: string[];
  };
  gaps: MeterCoverageGap[];
};

export type PlacementField =
  | 'status'
  | 'heavy'
  | 'host'
  | 'here'
  | 'environmentId'
  | 'provider'
  | 'model'
  | 'runtimeMode'
  | 'setup'
  | 'problem'
  | 'ask'
  | 'askReason'
  | 'reason'
  | 'candidates'
  | 'alternatives'
  | 'excluded'
  | 'overridable'
  | 'account';

/**
 * Declares an intentional divergence between a captured v1 placement decision and a candidate
 * decision (for example, an explicit LLP 0009 contract change) along with its explanation.
 */
export type ExpectedDivergenceRule = {
  field: PlacementField;
  explanation: string;
  matches?: (baseline: unknown, candidate: unknown) => boolean;
};

export type PlacementDivergence = {
  field: PlacementField;
  baseline: unknown;
  candidate: unknown;
  classification: 'expected' | 'unexpected';
  explanation?: string;
};

export type PlacementComparison = {
  ok: boolean;
  matched: boolean;
  expectedCount: number;
  unexplainedCount: number;
  divergences: PlacementDivergence[];
};

export type ScenarioComparison = {
  scenarioId: string;
  comparison: PlacementComparison;
};

export type PlacementSuiteComparison = {
  ok: boolean;
  total: number;
  exactMatches: number;
  withExpectedDivergences: number;
  withUnexplainedDivergences: number;
  results: ScenarioComparison[];
};

// ---------------------------------------------------------------------------
// B1: Real v1 workflow outcomes, real meter report, inventory & suite timings
// ---------------------------------------------------------------------------

export type WorkflowCategory = 'successful-start' | 'refused-start' | 'interrupted-pickup';

export type WorkflowExternalCalls = {
  addProject: number;
  startThread: number;
  findStartThread: number;
  sendMessage: number;
  deliverMessage: number;
};

export type WorkflowStoreSnapshot = {
  backlogSlugs: string[];
  activeSlugs: string[];
  startState?: string;
  startThread?: string;
  claimSession?: string;
  worktreeCreated: boolean;
  mailboxResultState?: string;
  mailboxResultCheck?: string;
  mailboxResultThread?: string;
  launchLogAttempts?: number;
};

export type WorkflowOutcomeMetrics = {
  /** Number of tasks that arrived in the intended checkout. */
  arrivals: number;
  /** Number of threads launched across all attempts (>1 indicates duplicate launch). */
  threadsLaunched: number;
  /** Whether a duplicate thread was launched for a single start request. */
  duplicateThread: boolean;
  /** Whether the operation left stranded state requiring manual cleanup or check. */
  strandedState: boolean;
  /** Whether operator manual intervention is required to resolve or clean up the outcome. */
  manualRepairRequired: boolean;
  /** Explicit v1 contract gaps or defects observed during this real code path. */
  observedGaps: string[];
};

/**
 * Deterministic outcome of exercising one real v1 workflow code path against an isolated disposable
 * fixture, plus measured elapsed wall-clock time.
 */
export type CapturedWorkflowOutcome = {
  scenarioId: string;
  category: WorkflowCategory;
  description: string;
  /** Real v1 modules exercised by this scenario (repo-relative paths). */
  v1Modules: string[];
  /** Primary terminal status returned by v1 (e.g. 'started->arrived', 'in-place', 'refused', 'thrown', 'launched', 'denied', 'expired', 'unknown'). */
  outcomeStatus: string;
  /** Optional concise reason/error excerpt normalized free of disposable temp paths. */
  detail?: string;
  externalCalls: WorkflowExternalCalls;
  store: WorkflowStoreSnapshot;
  metrics: WorkflowOutcomeMetrics;
  /** Measured wall-clock time for this isolated scenario (excluded from deterministic digest). */
  durationMs: number;
};

export type WorkflowBaselineReport = {
  baselineRevision: string;
  scenarioCount: number;
  durationMs: number;
  counts: {
    successfulStarts: number;
    refusedStarts: number;
    interruptedPickups: number;
    duplicateThreads: number;
    strandedOutcomes: number;
    manualRepairCases: number;
  };
  scenarios: CapturedWorkflowOutcome[];
};

export type RealMeterReportGapCode =
  | 'worktree-fallback-attribution'
  | 'unknown-clear-points'
  | 'unpriced-models'
  | 'unattributed-session-spend'
  | 'transcript-only-rejections'
  | 'missing-codex-transcripts'
  | 'pace-probe-skipped';

export type RealMeterReportGap = {
  code: RealMeterReportGapCode;
  detail: string;
};

/** Baseline measurement from running real v1 `tools/ledger/report.ts` (`routingReport`) over a disposable fixture. */
export type RealMeterReportBaseline = {
  baselineRevision: string;
  v1Modules: string[];
  durationMs: number;
  window: { since: string; until: string };
  taskCount: number;
  tasks: Array<{
    slug: string;
    repo: string;
    costUsd: number;
    unpricedTokens: number;
    questions: number;
    clearPoints: number | null;
    source: { sessions: MeterSource; questions: MeterSource };
  }>;
  laneCount: number;
  totalLaneCostUsd: number;
  totalAttributedTaskCostUsd: number;
  unattributedSpendUsd: number;
  unpricedModels: string[];
  rejectionSource: 'reviews' | 'transcripts';
  paceIncluded: boolean;
  gaps: RealMeterReportGap[];
};

export type AdapterVersionRecord = {
  name: string;
  version: string;
  source: string;
  dependencies?: string[];
  commands?: string[];
  hookModules?: string[];
};

export type LiveRouteRecord = {
  surface: 'http-serve' | 'cli' | 'mailbox' | 'mod-hooks';
  route: string;
  methodOrKind: string;
  backingModule: string;
};

export type BaselineLimitation = {
  id: string;
  area: string;
  reason: string;
  trackedBy: string;
};

/** Read-only v1 contract inventory captured from the repository without external launches or live store access. */
export type V1ContractInventory = {
  designBaselineRevision: string;
  repoRevision: string;
  runtime: {
    nodeVersion: string;
    platform: string;
    arch: string;
    packageVersions: Record<string, string>;
  };
  adapters: AdapterVersionRecord[];
  externalBinariesProbed: false;
  liveRoutes: LiveRouteRecord[];
  limitations: BaselineLimitation[];
};

export type B1SuiteTimings = {
  totalMs: number;
  placementSuiteMs: number;
  syntheticMeterMs: number;
  workflowsMs: number;
  realMeterReportMs: number;
  inventoryMs: number;
};

/** Complete B1 frozen v1 baseline report (LLP 0011 B1 / LLP 0009 Stage 1). */
export type B1BaselineReport = {
  baselineRevision: string;
  /** Deterministic SHA-256 over all captured v1 decisions, workflow outcomes, meter gaps, and static route/adapter inventory (excluding wall-clock timings and host-specific runtime strings). */
  contractDigest: string;
  timings: B1SuiteTimings;
  inventory: V1ContractInventory;
  placement: PlacementBaselineReport;
  syntheticMeter: MeterCoverageSnapshot[];
  realMeterReport: RealMeterReportBaseline;
  workflows: WorkflowBaselineReport;
};
