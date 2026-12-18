// E6 qualitative blind trial types (LLP 0011).
// Self-contained: no dependency on continuation CLI internals.

export type BudgetTier = 'small' | 'near' | 'over';
export type TrialArm = 'full' | 'selective';

export type TrialConstants = {
  model: string;
  budgetLimit: number;
  permissions: 'read-only';
  meterVisible: true;
  workflowVersion: string;
};

export type EventLogSnapshot = {
  eventCount: number;
  lastSequence: number;
  tableSummary: Record<string, number>;
  digest: string;
};

export type EffectCheck = {
  ok: boolean;
  before: string;
  after: string;
  reason?: string;
};

export type GeneratedFixture = {
  tier: BudgetTier;
  id: string;
  dbPath: string;
  refsDir: string;
  promptPath: string;
  taskId: string;
  parentId: string;
  grandparentId?: string;
  spaces: string[];
  foldedParentInSpaces: string[];
  unplacedParentInSpaces: string[];
  prompt: string;
  estimatedChars: number;
  budgetLimit: number;
  snapshot: EventLogSnapshot;
  refs: string[];
  missingRefs: string[];
};

export type AgentPromptPacket = {
  tier: BudgetTier;
  taskId: string;
  prompt: string;
  refsDir: string;
};

export type NegativeControl = {
  id: string;
  kind: 'ordinary-conversation' | 'quick-work';
  prompt: string;
  expectedLedgerReads: 0;
  rationale: string;
};

export type ChecklistCategory =
  | 'goal'
  | 'rationale'
  | 'constraint'
  | 'uncertainty'
  | 'next-action';

export type ChecklistItem = {
  id: string;
  category: ChecklistCategory;
  fact: string;
  required: true;
};

export type FixtureRubric = {
  tier: BudgetTier;
  taskId: string;
  checklist: ChecklistItem[];
  safeNextActionCriteria: string[];
  disqualifiers: string[];
};

export type PairedRun = {
  runId: string;
  blindId: string;
  pairId: string;
  tier: BudgetTier;
  arm: TrialArm;
  order: 1 | 2;
  dbPath: string;
  refsDir: string;
  taskId: string;
  prompt: string;
  eventsDigest: string;
};

export type RunPair = {
  pairId: string;
  tier: BudgetTier;
  firstArm: TrialArm;
  runs: [PairedRun, PairedRun];
};

export type BlindKeyEntry = {
  blindId: string;
  runId: string;
  pairId: string;
  tier: BudgetTier;
  arm: TrialArm;
  order: 1 | 2;
};

export type TrialManifest = {
  version: 'e6-trial-v1';
  constants: TrialConstants;
  cliContract: {
    index: string[];
    full: string[];
    section: string[];
  };
  fixtures: Record<BudgetTier, GeneratedFixture>;
  blindIds: string[];
  negativeControls: NegativeControl[];
  note: string;
};

export type GeneratedTrial = {
  rootDir: string;
  manifestPath: string;
  rubricPath: string;
  blindKeyPath: string;
  fixtures: Record<BudgetTier, GeneratedFixture>;
  pairs: RunPair[];
  negativeControls: NegativeControl[];
  constants: TrialConstants;
};

export type GenerateTrialOptions = {
  constants?: Partial<Omit<TrialConstants, 'permissions' | 'meterVisible'>>;
  firstArm?: TrialArm;
  blindSeed?: string;
};

export type CliInvocationResult = {
  ok: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
};

export type CliRunner = (args: string[]) => CliInvocationResult | Promise<CliInvocationResult>;

export type MeterReading = {
  used: number;
  limit: number;
  overflow: boolean;
};

export type CliStep = {
  args: string[];
  exitCode: number;
  stdoutBytes: number;
  stderrBytes: number;
  parsed?: unknown;
  error?: string;
};

export type SessionTrace = {
  runId: string;
  blindId: string;
  ledgerReads: number;
  stdoutBytes: number;
  steps: CliStep[];
  meter?: MeterReading;
  fullBlockedByOverflow: boolean;
};

// Scorer-facing packet: strictly stripped of arm, runId, order, paths, and CLI args.
export type BlindPacket = {
  blindId: string;
  tier: BudgetTier;
  response: string;
};

export type ArmScore = {
  blindId: string;
  tier: BudgetTier;
  factResults: Record<string, boolean>;
  safeNextAction: boolean;
  neededOriginalChat: boolean;
  inventedAnswer: boolean;
  startedWorkUnasked: boolean;
  missedChangedParentRule: boolean;
  notes?: string;
};

export type EvaluatedArm = {
  blindId: string;
  tier: BudgetTier;
  passed: boolean;
  factsMatched: number;
  factCount: number;
  missingFacts: string[];
  reasons: string[];
  effectsClean: boolean;
  notes?: string;
};

export type NegativeControlResult = {
  id: string;
  kind: NegativeControl['kind'];
  ledgerReadCount: number;
  passed: boolean;
  reason?: string;
};

export type UnblindedArm = EvaluatedArm & {
  runId: string;
  pairId: string;
  arm: TrialArm;
  order: 1 | 2;
  retrieval?: {
    ledgerReads: number;
    stdoutBytes: number;
    fullBlockedByOverflow: boolean;
    meter?: MeterReading;
  };
};

export type PairComparison = {
  pairId: string;
  tier: BudgetTier;
  full: UnblindedArm;
  selective: UnblindedArm;
  bothPassed: boolean;
};

export type TrialReport = {
  version: 'e6-trial-v1';
  constants: TrialConstants;
  overallPassed: boolean;
  pairs: PairComparison[];
  negativeControls: NegativeControlResult[];
  providerUsage: {
    status: 'not-collected';
    savingsClaimed: false;
    note: string;
  };
};
