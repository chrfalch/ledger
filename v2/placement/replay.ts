import { spawnSync } from 'node:child_process';
import { Console } from 'node:console';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { claimClock, claimLedger, knownSession, liveClaim, readT3Environment } from '../../tools/ledger/claims.js';
import { fileStore } from '../../tools/ledger/file-store.js';
import { parseLedger } from '../../tools/ledger/format.js';
import { mainCheckout } from '../../tools/ledger/git.js';
import { ledgerPaths, samePath } from '../../tools/ledger/paths.js';
import { isRepoKey } from '../../tools/ledger/repo-key.js';
import { isRepoPath, reposNamed } from '../../tools/ledger/repo-name.js';
import { Collected, inRun } from '../../tools/ledger/run-io.js';
import { parseDispatchSettings, readDispatchSettings, settingsFile } from '../../tools/ledger/settings.js';
import { isThisMachine } from '../../tools/ledger/start-reservation.js';
import {
  arriveTask,
  checkoutOf,
  startTask,
  type StartOptions,
  type StartResult,
  type StartTarget,
  type StartTaskT3,
} from '../../tools/ledger/start-task.js';
import type { LedgerStore } from '../../tools/ledger/store.js';
import { findTasks } from '../../tools/ledger/tasks.js';
import { addRepoToThisHost } from '../../tools/ledger/this-host.js';
import type { Context } from '../../tools/ledger/write.js';
import { defaultModel, registry, type Registry } from '../../tools/models.js';
import { canonicalJson, capturePlacement } from '../baseline/capture.js';
import { comparePlacementSuite, formatComparisonSummary } from '../baseline/compare.js';
import { FIXTURE_NOW, V1_PLACEMENT_FIXTURES } from '../baseline/fixtures.js';
import { captureV1BaselineReport, computeB1ContractDigest } from '../baseline/report.js';
import {
  V1_BASELINE_REVISION,
  type B1BaselineReport,
  type CapturedWorkflowOutcome,
  type ExpectedDivergenceRule,
  type PlacementDecision,
  type PlacementScenario,
  type PlacementSuiteComparison,
  type WorkflowCategory,
  type WorkflowExternalCalls,
  type WorkflowStoreSnapshot,
} from '../baseline/types.js';
import { resolvePlacement } from './resolve.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const TEMPLATE_SOURCE = path.join(REPO_ROOT, 'ledger.template.md');
const LOCAL_REPO_KEY = 'github.com/example/b1-app';
const LOCAL_REMOTE_URL = `https://${LOCAL_REPO_KEY}.git`;
const INVALID_POOL_PATTERN = /dispatch\.accounts\.pool\[1\].*names once/;

const INVALID_POOL_SETTINGS: Record<string, unknown> = {
  auto: true,
  model: 'claude-opus-5-5',
  provider: 'claudeAgent',
  hosts: { 'host-local': { runtimeMode: 'auto-accept-edits', capacity: 4 } },
  accounts: { pool: ['dup-acct', 'dup-acct'] },
};

export type UnavailableComparison = {
  status: 'unavailable';
  reason: string;
  trackedBy: string;
};

export type NotApplicableComparison = {
  status: 'not-applicable';
  reason: string;
};

export type WorkflowFieldDiff = {
  field: string;
  baseline: unknown;
  candidate: unknown;
  classification: 'expected' | 'unexpected';
  explanation?: string;
};

export type NarrowerV1WorkflowTrial = {
  scenarioId: string;
  outcomeStatus: string;
  detail?: string;
  externalCalls: WorkflowExternalCalls;
  store: WorkflowStoreSnapshot;
  metrics: CapturedWorkflowOutcome['metrics'];
};

export type NarrowerV1WorkflowComparison =
  | {
      status: 'exact' | 'expected-difference' | 'unexpected-drift';
      trial: NarrowerV1WorkflowTrial;
      differences: WorkflowFieldDiff[];
    }
  | NotApplicableComparison;

export type ShadowInvalidPoolPreflight = {
  status: 'rejected-before-placement' | 'unexpected-drift';
  error?: string;
  explanation: string;
};

export type WorkflowReplayRow = {
  scenarioId: string;
  category: WorkflowCategory;
  baselineStatus: string;
  baselineGaps: string[];
  baselineStranded: boolean;
  baselineManualRepair: boolean;
  narrowerV1: NarrowerV1WorkflowComparison;
  v2ShadowPreflight?: ShadowInvalidPoolPreflight;
  v2Execution: UnavailableComparison;
};

export type MeterReplaySection = {
  synthetic: {
    scenarioCount: number;
    scenarios: Array<{ scenarioId: string; gapCodes: string[] }>;
    v2Comparison: UnavailableComparison;
    narrowerV1Comparison: NotApplicableComparison;
  };
  realReport: {
    taskCount: number;
    totalAttributedTaskCostUsd: number;
    totalLaneCostUsd: number;
    unattributedSpendUsd: number;
    unpricedModels: string[];
    gapCodes: string[];
    v2Comparison: UnavailableComparison;
    narrowerV1Comparison: NotApplicableComparison;
  };
};

export type R1BaselineReplay = {
  ok: boolean;
  baselineRevision: string;
  repoRevision: string;
  contractDigest: string;
  digestVerified: boolean;
  inventory: {
    adapters: string[];
    liveRouteCount: number;
    limitationIds: string[];
  };
  placement: {
    v2Shadow: PlacementSuiteComparison;
    narrowerV1: PlacementSuiteComparison;
    shadowInvalidPoolPreflight: ShadowInvalidPoolPreflight;
  };
  workflows: {
    total: number;
    narrowerV1Measured: number;
    narrowerV1Exact: number;
    narrowerV1ExpectedDifferences: number;
    narrowerV1NotApplicable: number;
    v2ExecutionUnavailable: number;
    rows: WorkflowReplayRow[];
  };
  meter: MeterReplaySection;
  expectedDifferences: string[];
  unexplainedDrift: string[];
};

export type ReplayOptions = {
  models?: Registry;
  scenarios?: readonly PlacementScenario[];
  evaluateShadow?: (scenario: PlacementScenario) => PlacementDecision;
  evaluateNarrowerV1?: (scenario: PlacementScenario) => PlacementDecision;
  expectedShadowRules?: Readonly<Record<string, readonly ExpectedDivergenceRule[]>>;
  expectedNarrowerV1Rules?: Readonly<Record<string, readonly ExpectedDivergenceRule[]>>;
  narrowerV1Trials?: Readonly<Record<string, NarrowerV1WorkflowTrial>>;
};

type WorkflowContract = {
  category: WorkflowCategory;
  outcomeStatus: string;
  strandedState: boolean;
  manualRepairRequired: boolean;
  duplicateThread: boolean;
  observedGaps: readonly string[];
  narrowerV1Scope: 'local-trial' | 'remote-unchanged';
  v2TrackedBy: string;
  v2UnavailableReason: string;
};

const LOCAL_EXEC_UNAVAILABLE =
  'R1 is shadow placement replay only; v2 task execution, reservations, worktrees and local T3 launch are not implemented yet.';
const REMOTE_EXEC_UNAVAILABLE =
  'R1 is shadow placement replay only; v2 remote inbox delivery, target-side account binding and crash recovery are not implemented yet.';

const B1_WORKFLOW_CONTRACTS: Readonly<Record<string, WorkflowContract>> = {
  'local-new-task-start-and-arrive': {
    category: 'successful-start',
    outcomeStatus: 'started->arrived',
    strandedState: false,
    manualRepairRequired: false,
    duplicateThread: false,
    observedGaps: [],
    narrowerV1Scope: 'local-trial',
    v2TrackedBy: 'LLP 0011 R2',
    v2UnavailableReason: LOCAL_EXEC_UNAVAILABLE,
  },
  'local-in-place-start': {
    category: 'successful-start',
    outcomeStatus: 'in-place',
    strandedState: false,
    manualRepairRequired: false,
    duplicateThread: false,
    observedGaps: [],
    narrowerV1Scope: 'local-trial',
    v2TrackedBy: 'LLP 0011 R2',
    v2UnavailableReason: LOCAL_EXEC_UNAVAILABLE,
  },
  'refused-start-already-claimed': {
    category: 'refused-start',
    outcomeStatus: 'refused',
    strandedState: false,
    manualRepairRequired: false,
    duplicateThread: false,
    observedGaps: [],
    narrowerV1Scope: 'local-trial',
    v2TrackedBy: 'LLP 0011 R2',
    v2UnavailableReason: LOCAL_EXEC_UNAVAILABLE,
  },
  'refused-start-local-runtime-mode': {
    category: 'refused-start',
    outcomeStatus: 'refused',
    strandedState: false,
    manualRepairRequired: false,
    duplicateThread: false,
    observedGaps: ['local-runtime-mode-unsupported-by-cli-start'],
    narrowerV1Scope: 'local-trial',
    v2TrackedBy: 'LLP 0011 W1a / R2',
    v2UnavailableReason:
      'R1 has no v2 execution path; requested runtimeMode enforcement on real adapters is gated by W1a and integrated in R2.',
  },
  'refused-start-invalid-account-pool-backlog-gap': {
    category: 'refused-start',
    outcomeStatus: 'thrown',
    strandedState: true,
    manualRepairRequired: true,
    duplicateThread: false,
    observedGaps: ['new-task-persisted-before-account-settings-validation'],
    narrowerV1Scope: 'local-trial',
    v2TrackedBy: 'LLP 0011 R2',
    v2UnavailableReason:
      'Shadow placement preflight rejects the malformed pool without side effects, but end-to-end v2 create-and-start execution is not implemented until R2.',
  },
  'refused-start-no-t3-outside-checkout': {
    category: 'refused-start',
    outcomeStatus: 'refused',
    strandedState: false,
    manualRepairRequired: false,
    duplicateThread: false,
    observedGaps: [],
    narrowerV1Scope: 'local-trial',
    v2TrackedBy: 'LLP 0011 R2',
    v2UnavailableReason: LOCAL_EXEC_UNAVAILABLE,
  },
  'remote-mailbox-start-pickup-report-arrive': {
    category: 'successful-start',
    outcomeStatus: 'requested->launched->arrived',
    strandedState: false,
    manualRepairRequired: false,
    duplicateThread: false,
    observedGaps: ['unrecorded-requester-thread-report-falls-back-from-t3-delivery'],
    narrowerV1Scope: 'remote-unchanged',
    v2TrackedBy: 'LLP 0011 P1 / W1a / R2',
    v2UnavailableReason: REMOTE_EXEC_UNAVAILABLE,
  },
  'remote-mailbox-refused-denied-root': {
    category: 'refused-start',
    outcomeStatus: 'denied',
    strandedState: false,
    manualRepairRequired: false,
    duplicateThread: false,
    observedGaps: [],
    narrowerV1Scope: 'remote-unchanged',
    v2TrackedBy: 'LLP 0011 R2',
    v2UnavailableReason: REMOTE_EXEC_UNAVAILABLE,
  },
  'remote-mailbox-refused-expired-releases': {
    category: 'refused-start',
    outcomeStatus: 'expired->released',
    strandedState: false,
    manualRepairRequired: false,
    duplicateThread: false,
    observedGaps: [],
    narrowerV1Scope: 'remote-unchanged',
    v2TrackedBy: 'LLP 0011 R2',
    v2UnavailableReason: REMOTE_EXEC_UNAVAILABLE,
  },
  'remote-mailbox-interrupted-crash-after-launch': {
    category: 'interrupted-pickup',
    outcomeStatus: 'launching->launched',
    strandedState: false,
    manualRepairRequired: false,
    duplicateThread: false,
    observedGaps: ['recovery-relies-on-marker-search-rather-than-adapter-correlation-id'],
    narrowerV1Scope: 'remote-unchanged',
    v2TrackedBy: 'LLP 0011 W1a / R2',
    v2UnavailableReason: REMOTE_EXEC_UNAVAILABLE,
  },
  'remote-mailbox-interrupted-crash-before-launch-relaunch': {
    category: 'interrupted-pickup',
    outcomeStatus: 'held-2m->launched',
    strandedState: false,
    manualRepairRequired: false,
    duplicateThread: false,
    observedGaps: ['2-minute-relaunch-holdback-on-unlogged-claim'],
    narrowerV1Scope: 'remote-unchanged',
    v2TrackedBy: 'LLP 0011 W1a / R2',
    v2UnavailableReason: REMOTE_EXEC_UNAVAILABLE,
  },
  'remote-mailbox-interrupted-deadline-unknown': {
    category: 'interrupted-pickup',
    outcomeStatus: 'unknown',
    strandedState: true,
    manualRepairRequired: true,
    duplicateThread: false,
    observedGaps: ['unknown-pickup-holds-reservation-past-expiry-requiring-manual-check'],
    narrowerV1Scope: 'remote-unchanged',
    v2TrackedBy: 'LLP 0011 W1a / R2',
    v2UnavailableReason: REMOTE_EXEC_UNAVAILABLE,
  },
};

const EXPECTED_SYNTHETIC_METER_GAPS: Readonly<Record<string, readonly string[]>> = {
  'meter-full-coverage': [],
  'meter-partial-and-unpriced': [
    'dropped-meter-events',
    'worktree-fallback-session',
    'unattributed-session',
    'unanswered-question',
    'missing-usage',
    'unpriced-model',
  ],
  'meter-transcript-only-questions': ['worktree-fallback-session', 'transcript-only-questions'],
};

const EXPECTED_REAL_METER_TASKS = ['metered-feature', 'legacy-worktree'] as const;
const EXPECTED_REAL_METER_GAPS = [
  'worktree-fallback-attribution',
  'unknown-clear-points',
  'unpriced-models',
  'unattributed-session-spend',
  'transcript-only-rejections',
  'missing-codex-transcripts',
  'pace-probe-skipped',
] as const;

const NARROWER_V1_BACKLOG_GAP_EXPLANATION =
  'Early local dispatch settings validation runs ahead of createBacklogTask for implicit-provider local new-thread starts, rejecting malformed dispatch.accounts.pool before persisting a backlog task.';

// ---------------------------------------------------------------------------
// Narrower v1 fix: early local dispatch settings validation before createBacklogTask
// ---------------------------------------------------------------------------

/**
 * Returns true when the narrow v1 fix should validate dispatch settings ahead of `createBacklogTask`:
 * a local combined create-and-start opening a new thread with an implicit provider, preserving
 * existing v1 behavior for explicit models, in-place starts, local runtimeMode, missing T3 and remote `--on`.
 */
export function shouldValidateLocalDispatchEarly(
  context: Context,
  target: StartTarget,
  options: StartOptions = {},
): boolean {
  if (!('new' in target)) return false;
  if (options.model !== undefined || options.runtimeMode !== undefined) return false;
  if (options.on !== undefined && !isThisMachine(context.store, options.on.toLowerCase())) return false;
  if (context.store.host === undefined) return false;
  if (!('environment' in readT3Environment())) return false;
  const repo = target.new.repo;
  if (repo === undefined || isRepoPath(repo) || !isRepoKey(repo)) return false;
  const keys = reposNamed(context.store, repo);
  if (keys.length !== 1) return false;

  const tasks = findTasks(context.store);
  const checkout = checkoutOf(context.store, tasks, keys[0], undefined);
  const cwdMain = mainCheckout(context.cwd);
  const inCheckout = checkout !== undefined && cwdMain !== undefined && samePath(cwdMain, checkout);
  const session = knownSession(options.session);
  if (options.parentRun === undefined && session !== undefined && inCheckout) {
    const clock = claimClock(context.paths.home);
    const holdsOther = tasks.some(
      (task) =>
        task.place === 'active' &&
        !task.elsewhere &&
        liveClaim(task.ledger.location.claim, clock)?.session === session,
    );
    if (!holdsOther) return false;
  }
  return true;
}

/** Models the narrow v1 fix without modifying v1 production code. */
export function startTaskWithEarlyLocalSettingsCheck(
  context: Context,
  target: StartTarget,
  options: StartOptions = {},
  t3?: StartTaskT3,
): StartResult {
  if (shouldValidateLocalDispatchEarly(context, target, options)) {
    readDispatchSettings(context.paths.home, context.store.fleet);
  }
  return startTask(context, target, options, t3);
}

// ---------------------------------------------------------------------------
// Isolated disposable local trials for the narrower v1 fix (zero live writes)
// ---------------------------------------------------------------------------

function resolveGitBinary(): string {
  const found = spawnSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' });
  const bin = found.stdout.trim();
  if (found.status !== 0 || bin.length === 0) throw new Error('git is required for isolated R1 narrow-v1 trials.');
  return bin;
}

const GIT_BIN = resolveGitBinary();

function makeIsolatedBinDir(root: string): string {
  const binDir = path.join(root, 'isolated-bin');
  mkdirSync(binDir, { recursive: true });
  symlinkSync(GIT_BIN, path.join(binDir, 'git'));
  for (const blocked of ['gh', 't3', 'claude', 'codex', 'open']) {
    const shim = path.join(binDir, blocked);
    writeFileSync(shim, `#!/bin/sh\necho "blocked external launch (${blocked}) in isolated R1 trial" >&2\nexit 127\n`, 'utf8');
    chmodSync(shim, 0o755);
  }
  return binDir;
}

function isolatedEnv(home: string, binDir: string): NodeJS.ProcessEnv {
  return {
    HOME: home,
    PATH: `${binDir}:/usr/bin:/bin`,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'),
    GIT_TERMINAL_PROMPT: '0',
    LC_ALL: 'C',
  };
}

function runGit(home: string, binDir: string, cwd: string, args: readonly string[]): void {
  const ran = spawnSync(GIT_BIN, args, { cwd, env: isolatedEnv(home, binDir), encoding: 'utf8' });
  if (ran.status !== 0) throw new Error(`git ${args.join(' ')} failed (${ran.status}): ${ran.stderr || ran.stdout}`);
}

function zeroCalls(): WorkflowExternalCalls {
  return { addProject: 0, startThread: 0, findStartThread: 0, sendMessage: 0, deliverMessage: 0 };
}

function fakeStartT3(calls: WorkflowExternalCalls): StartTaskT3 {
  let seq = 0;
  return {
    addProject: () => ((calls.addProject += 1), { kind: 'added' }),
    startThread: () => ((calls.startThread += 1), { kind: 'started', threadId: `thread-${(seq += 1)}` }),
    findStartThread: () => ((calls.findStartThread += 1), { kind: 'none' }),
    sendMessage: () => ((calls.sendMessage += 1), { kind: 'sent' }),
  };
}

function snapshotStore(store: LedgerStore, slug: string, worktreeCreated = false): WorkflowStoreSnapshot {
  const backlogSlugs = [...new Set(store.backlog.repos().flatMap((r) => store.backlog.list(r).map((i) => i.name)))].sort();
  const activeSlugs = [...new Set(store.active.repos().flatMap((r) => store.active.list(r).map((i) => i.name)))].sort();
  const record = store.active.read(LOCAL_REPO_KEY, slug) ?? store.backlog.read(LOCAL_REPO_KEY, slug);
  const parsed = record === undefined ? undefined : parseLedger(record.text);
  const start = parsed?.location.start;
  const claimInfo = parsed?.location.claim;
  return {
    backlogSlugs,
    activeSlugs,
    ...(start?.state === undefined ? {} : { startState: start.state }),
    ...(start?.thread === undefined ? {} : { startThread: start.thread }),
    ...(claimInfo?.session === undefined ? {} : { claimSession: claimInfo.session }),
    worktreeCreated,
  };
}

/**
 * Runs all 6 local B1 workflows through `startTaskWithEarlyLocalSettingsCheck` in isolated
 * disposable temp directories (cleaned up in `finally`), producing measured narrow-v1 outcomes.
 */
export function runNarrowerV1LocalTrials(): Record<string, NarrowerV1WorkflowTrial> {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'ledger-v2-r1-narrow-')));
  try {
    const binDir = makeIsolatedBinDir(root);
    const seedHome = path.join(root, 'seed-home');
    mkdirSync(seedHome, { recursive: true });
    const gitConfig = '[user]\n\tname = Ledger R1 Trial\n\temail = r1@example.test\n[init]\n\tdefaultBranch = main\n';
    writeFileSync(path.join(seedHome, '.gitconfig'), gitConfig, 'utf8');
    const templateApp = path.join(root, 'template-app');
    mkdirSync(templateApp, { recursive: true });
    runGit(seedHome, binDir, templateApp, ['init', '--quiet', '-b', 'main']);
    writeFileSync(path.join(templateApp, 'README.md'), '# r1 synthetic repo\n', 'utf8');
    runGit(seedHome, binDir, templateApp, ['add', 'README.md']);
    runGit(seedHome, binDir, templateApp, ['commit', '--quiet', '--no-verify', '-m', 'init']);
    runGit(seedHome, binDir, templateApp, ['remote', 'add', 'origin', LOCAL_REMOTE_URL]);

    const clock = { now: () => new Date(FIXTURE_NOW), today: () => FIXTURE_NOW.slice(0, 10) };

    const withCase = <T>(
      name: string,
      opts: { t3?: boolean; settings?: Record<string, unknown> },
      fn: (env: { app: string; inside: <R>(cwd: string | undefined, work: (context: Context) => R) => R }) => T,
    ): T => {
      const home = path.join(root, name);
      mkdirSync(path.join(home, '.claude'), { recursive: true });
      copyFileSync(TEMPLATE_SOURCE, path.join(home, '.claude/ledger.template.md'));
      writeFileSync(path.join(home, '.gitconfig'), gitConfig, 'utf8');
      const app = path.join(home, 'repos/app');
      cpSync(templateApp, app, { recursive: true });
      if (opts.t3 !== false) {
        mkdirSync(path.join(home, '.t3/userdata'), { recursive: true });
        writeFileSync(path.join(home, '.t3/userdata/environment-id'), 'env-local\n', 'utf8');
      }
      writeFileSync(
        settingsFile(home),
        JSON.stringify({ storage: 'file', host: 'host-local', ...(opts.settings ?? {}) }),
        'utf8',
      );
      const inside = <R>(cwd: string | undefined, work: (context: Context) => R): R =>
        inRun({ env: isolatedEnv(home, binDir), console: new Console(new Collected()), clock }, () => {
          const store = fileStore(ledgerPaths(home));
          try {
            return work({ paths: ledgerPaths(home), cwd: cwd ?? home, store });
          } finally {
            store.close?.();
          }
        });
      inside(undefined, ({ store }) => addRepoToThisHost(store, home, [], [LOCAL_REPO_KEY, app]));
      return fn({ app, inside });
    };

    const trials: Record<string, NarrowerV1WorkflowTrial> = {};

    // 1. local-new-task-start-and-arrive
    trials['local-new-task-start-and-arrive'] = withCase('local-ok', {}, ({ app, inside }) => {
      const slug = 'b1-local-ok';
      const calls = zeroCalls();
      const t3 = fakeStartT3(calls);
      const started = inside(undefined, (ctx) =>
        startTaskWithEarlyLocalSettingsCheck(
          ctx,
          { new: { slug, repo: LOCAL_REPO_KEY, goal: 'Narrow v1 local start and arrival.' } },
          { session: 'session-caller' },
          t3,
        ),
      );
      if (started.status !== 'started') throw new Error(`Expected started, got ${JSON.stringify(started)}`);
      const arrived = inside(app, (ctx) =>
        arriveTask(ctx, `${slug}@${LOCAL_REPO_KEY}`, { start: started.start }, { session: 'session-worker' }),
      );
      if (arrived.status !== 'arrived') throw new Error(`Expected arrived, got ${JSON.stringify(arrived)}`);
      const worktreeCreated = arrived.worktree !== undefined && existsSync(arrived.worktree);
      return {
        scenarioId: 'local-new-task-start-and-arrive',
        outcomeStatus: `${started.status}->${arrived.status}`,
        externalCalls: calls,
        store: inside(undefined, ({ store }) => snapshotStore(store, slug, worktreeCreated)),
        metrics: {
          arrivals: 1,
          threadsLaunched: calls.startThread,
          duplicateThread: calls.startThread > 1,
          strandedState: false,
          manualRepairRequired: false,
          observedGaps: [],
        },
      };
    });

    // 2. local-in-place-start
    trials['local-in-place-start'] = withCase('local-inplace', {}, ({ app, inside }) => {
      const slug = 'b1-local-inplace';
      const calls = zeroCalls();
      const t3 = fakeStartT3(calls);
      const started = inside(app, (ctx) =>
        startTaskWithEarlyLocalSettingsCheck(
          ctx,
          { new: { slug, repo: LOCAL_REPO_KEY, goal: 'Narrow v1 in-place start.' } },
          { session: 'session-inplace' },
          t3,
        ),
      );
      if (started.status !== 'in-place') throw new Error(`Expected in-place, got ${JSON.stringify(started)}`);
      const worktreeCreated = started.worktree !== undefined && existsSync(started.worktree);
      return {
        scenarioId: 'local-in-place-start',
        outcomeStatus: started.status,
        externalCalls: calls,
        store: inside(undefined, ({ store }) => snapshotStore(store, slug, worktreeCreated)),
        metrics: {
          arrivals: 1,
          threadsLaunched: calls.startThread,
          duplicateThread: false,
          strandedState: false,
          manualRepairRequired: false,
          observedGaps: [],
        },
      };
    });

    // 3. refused-start-already-claimed
    trials['refused-start-already-claimed'] = withCase('already-claimed', {}, ({ app, inside }) => {
      const slug = 'b1-claimed';
      const setupT3 = fakeStartT3(zeroCalls());
      inside(app, (ctx) => {
        const started = startTask(
          ctx,
          { new: { slug, repo: LOCAL_REPO_KEY, goal: 'Already active task.' } },
          { session: 'session-owner' },
          setupT3,
        );
        if (started.status !== 'in-place') throw new Error(`Setup failed: ${JSON.stringify(started)}`);
        const task = findTasks(ctx.store).find((each) => each.slug === slug);
        if (task === undefined) throw new Error('Setup failed: missing active task');
        claimLedger(ctx, task, 'session-owner', { takeOver: false });
      });
      const calls = zeroCalls();
      const t3 = fakeStartT3(calls);
      const refused = inside(undefined, (ctx) =>
        startTaskWithEarlyLocalSettingsCheck(ctx, { name: `${slug}@${LOCAL_REPO_KEY}` }, { session: 'session-intruder' }, t3),
      );
      return {
        scenarioId: 'refused-start-already-claimed',
        outcomeStatus: refused.status,
        externalCalls: calls,
        store: inside(undefined, ({ store }) => snapshotStore(store, slug, true)),
        metrics: {
          arrivals: 0,
          threadsLaunched: calls.startThread,
          duplicateThread: false,
          strandedState: false,
          manualRepairRequired: false,
          observedGaps: [],
        },
      };
    });

    // 4. refused-start-local-runtime-mode
    trials['refused-start-local-runtime-mode'] = withCase('local-mode', {}, ({ inside }) => {
      const slug = 'b1-local-mode';
      const calls = zeroCalls();
      const t3 = fakeStartT3(calls);
      const refused = inside(undefined, (ctx) =>
        startTaskWithEarlyLocalSettingsCheck(
          ctx,
          { new: { slug, repo: LOCAL_REPO_KEY, goal: 'Request runtimeMode locally.' } },
          { session: 'session-caller', runtimeMode: 'auto-accept-edits' },
          t3,
        ),
      );
      return {
        scenarioId: 'refused-start-local-runtime-mode',
        outcomeStatus: refused.status,
        externalCalls: calls,
        store: inside(undefined, ({ store }) => snapshotStore(store, slug)),
        metrics: {
          arrivals: 0,
          threadsLaunched: calls.startThread,
          duplicateThread: false,
          strandedState: false,
          manualRepairRequired: false,
          observedGaps: ['local-runtime-mode-unsupported-by-cli-start'],
        },
      };
    });

    // 5. refused-start-invalid-account-pool-backlog-gap
    trials['refused-start-invalid-account-pool-backlog-gap'] = withCase(
      'bad-pool',
      { settings: { dispatch: INVALID_POOL_SETTINGS } },
      ({ inside }) => {
        const slug = 'b1-bad-pool';
        const calls = zeroCalls();
        const t3 = fakeStartT3(calls);
        let thrownMessage: string | undefined;
        try {
          inside(undefined, (ctx) =>
            startTaskWithEarlyLocalSettingsCheck(
              ctx,
              { new: { slug, repo: LOCAL_REPO_KEY, goal: 'Close v1 backlog gap on invalid account pool.' } },
              { session: 'session-caller' },
              t3,
            ),
          );
        } catch (error) {
          thrownMessage = error instanceof Error ? error.message : String(error);
        }
        const store = inside(undefined, ({ store: s }) => snapshotStore(s, slug));
        const stranded = store.backlogSlugs.includes(slug);
        return {
          scenarioId: 'refused-start-invalid-account-pool-backlog-gap',
          outcomeStatus: thrownMessage !== undefined ? 'thrown' : 'unexpected-success',
          detail: thrownMessage,
          externalCalls: calls,
          store,
          metrics: {
            arrivals: 0,
            threadsLaunched: calls.startThread,
            duplicateThread: false,
            strandedState: stranded,
            manualRepairRequired: stranded,
            observedGaps: stranded ? ['new-task-persisted-before-account-settings-validation'] : [],
          },
        };
      },
    );

    // 6. refused-start-no-t3-outside-checkout
    trials['refused-start-no-t3-outside-checkout'] = withCase('no-t3', { t3: false }, ({ inside }) => {
      const slug = 'b1-no-t3';
      const calls = zeroCalls();
      const t3 = fakeStartT3(calls);
      const refused = inside(undefined, (ctx) =>
        startTaskWithEarlyLocalSettingsCheck(
          ctx,
          { new: { slug, repo: LOCAL_REPO_KEY, goal: 'Start outside checkout with no T3 installed.' } },
          { session: 'session-caller' },
          t3,
        ),
      );
      return {
        scenarioId: 'refused-start-no-t3-outside-checkout',
        outcomeStatus: refused.status,
        externalCalls: calls,
        store: inside(undefined, ({ store }) => snapshotStore(store, slug)),
        metrics: {
          arrivals: 0,
          threadsLaunched: calls.startThread,
          duplicateThread: false,
          strandedState: false,
          manualRepairRequired: false,
          observedGaps: [],
        },
      };
    });

    return trials;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Full B1 replay and drift detection
// ---------------------------------------------------------------------------

function evaluateShadowInvalidPool(
  evaluateShadow: (scenario: PlacementScenario) => PlacementDecision,
): ShadowInvalidPoolPreflight {
  const base = V1_PLACEMENT_FIXTURES[0];
  const scenario: PlacementScenario = {
    ...base,
    id: 'b1-invalid-account-pool-preflight',
    thisHost: 'host-local',
    settings: INVALID_POOL_SETTINGS,
  };
  try {
    const decision = evaluateShadow(scenario);
    return {
      status: 'unexpected-drift',
      explanation: `Shadow placement returned ${decision.status} instead of rejecting malformed dispatch.accounts.pool.`,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!INVALID_POOL_PATTERN.test(message)) {
      return {
        status: 'unexpected-drift',
        error: message,
        explanation: `Shadow placement threw an unexpected error for malformed dispatch.accounts.pool: ${message}`,
      };
    }
    return {
      status: 'rejected-before-placement',
      error: message,
      explanation:
        'v2 shadow placement validates dispatch.accounts.pool before returning a placement decision, performing zero writes or launches.',
    };
  }
}

function compareNarrowerV1Workflow(
  baseline: CapturedWorkflowOutcome,
  trial: NarrowerV1WorkflowTrial,
): NarrowerV1WorkflowComparison {
  const fields: Array<{ field: string; left: unknown; right: unknown }> = [
    { field: 'outcomeStatus', left: baseline.outcomeStatus, right: trial.outcomeStatus },
    { field: 'externalCalls', left: baseline.externalCalls, right: trial.externalCalls },
    { field: 'store.backlogSlugs', left: baseline.store.backlogSlugs, right: trial.store.backlogSlugs },
    { field: 'store.activeSlugs', left: baseline.store.activeSlugs, right: trial.store.activeSlugs },
    { field: 'store.startState', left: baseline.store.startState, right: trial.store.startState },
    { field: 'store.startThread', left: baseline.store.startThread, right: trial.store.startThread },
    { field: 'store.claimSession', left: baseline.store.claimSession, right: trial.store.claimSession },
    { field: 'store.worktreeCreated', left: baseline.store.worktreeCreated, right: trial.store.worktreeCreated },
    { field: 'metrics.arrivals', left: baseline.metrics.arrivals, right: trial.metrics.arrivals },
    { field: 'metrics.threadsLaunched', left: baseline.metrics.threadsLaunched, right: trial.metrics.threadsLaunched },
    { field: 'metrics.duplicateThread', left: baseline.metrics.duplicateThread, right: trial.metrics.duplicateThread },
    { field: 'metrics.strandedState', left: baseline.metrics.strandedState, right: trial.metrics.strandedState },
    { field: 'metrics.manualRepairRequired', left: baseline.metrics.manualRepairRequired, right: trial.metrics.manualRepairRequired },
    { field: 'metrics.observedGaps', left: baseline.metrics.observedGaps, right: trial.metrics.observedGaps },
  ];

  const isBadPoolFix = baseline.scenarioId === 'refused-start-invalid-account-pool-backlog-gap';
  const expectedFixRules: Readonly<Record<string, (left: unknown, right: unknown) => boolean>> = {
    'store.backlogSlugs': (l, r) => canonicalJson(l) === '["b1-bad-pool"]' && canonicalJson(r) === '[]',
    'metrics.strandedState': (l, r) => l === true && r === false,
    'metrics.manualRepairRequired': (l, r) => l === true && r === false,
    'metrics.observedGaps': (l, r) =>
      canonicalJson(l) === '["new-task-persisted-before-account-settings-validation"]' && canonicalJson(r) === '[]',
  };

  const differences: WorkflowFieldDiff[] = [];
  for (const { field, left, right } of fields) {
    if (canonicalJson(left) === canonicalJson(right)) continue;
    const matcher = isBadPoolFix ? expectedFixRules[field] : undefined;
    if (matcher !== undefined && matcher(left, right)) {
      differences.push({
        field,
        baseline: left,
        candidate: right,
        classification: 'expected',
        explanation: NARROWER_V1_BACKLOG_GAP_EXPLANATION,
      });
    } else {
      differences.push({ field, baseline: left, candidate: right, classification: 'unexpected' });
    }
  }

  // On the invalid-pool scenario, failing to close the backlog gap is itself unexplained drift.
  if (isBadPoolFix && differences.length === 0) {
    differences.push({
      field: 'metrics.strandedState',
      baseline: baseline.metrics.strandedState,
      candidate: trial.metrics.strandedState,
      classification: 'unexpected',
      explanation: 'Narrower v1 fix did not close the stranded backlog gap.',
    });
  }

  const hasUnexpected = differences.some((d) => d.classification === 'unexpected');
  const status = hasUnexpected ? 'unexpected-drift' : differences.length > 0 ? 'expected-difference' : 'exact';
  return { status, trial, differences };
}

function evaluateNarrowerV1Placement(scenario: PlacementScenario, models: Registry): PlacementDecision {
  // Moving dispatch settings parsing earlier validates the same settings without altering valid placement decisions.
  const { model = defaultModel(models, 'dispatch').id } = scenario.settings;
  parseDispatchSettings({ ...scenario.settings, model }, `scenario ${scenario.id}`);
  return capturePlacement(scenario).decision;
}

/**
 * Replays a complete B1 baseline report against actual v2 shadow placement (`resolvePlacement`)
 * and the narrower v1 fix (`startTaskWithEarlyLocalSettingsCheck`). Documents expected differences,
 * explicitly distinguishes unavailable execution/meter comparisons (never inventing v2 outcomes),
 * and fails (`ok: false`) on any unexplained drift.
 */
export function replayB1Baseline(report: B1BaselineReport, options: ReplayOptions = {}): R1BaselineReplay {
  const models = options.models ?? registry();
  const scenarios = options.scenarios ?? V1_PLACEMENT_FIXTURES;
  const evaluateShadow = options.evaluateShadow ?? ((scenario: PlacementScenario) => resolvePlacement(scenario, models));
  const evaluateNarrowerV1 =
    options.evaluateNarrowerV1 ?? ((scenario: PlacementScenario) => evaluateNarrowerV1Placement(scenario, models));

  const expectedDifferences: string[] = [];
  const unexplainedDrift: string[] = [];

  // 1. Report contract integrity and inventory verification.
  if (report.baselineRevision !== V1_BASELINE_REVISION) {
    unexplainedDrift.push(
      `report.baselineRevision drifted: expected ${V1_BASELINE_REVISION}, got ${report.baselineRevision}`,
    );
  }
  const recomputedDigest = computeB1ContractDigest(report);
  const digestVerified = recomputedDigest === report.contractDigest;
  if (!digestVerified) {
    unexplainedDrift.push(
      `report.contractDigest mismatch: declared ${report.contractDigest}, recomputed ${recomputedDigest}`,
    );
  }
  if (report.inventory.designBaselineRevision !== V1_BASELINE_REVISION) {
    unexplainedDrift.push(
      `inventory.designBaselineRevision drifted: expected ${V1_BASELINE_REVISION}, got ${report.inventory.designBaselineRevision}`,
    );
  }
  if (report.inventory.externalBinariesProbed !== false) {
    unexplainedDrift.push('inventory.externalBinariesProbed must remain false in isolated B1 captures');
  }
  if (report.inventory.adapters.length === 0 || report.inventory.liveRoutes.length === 0) {
    unexplainedDrift.push('inventory.adapters and inventory.liveRoutes must be non-empty');
  }

  // 2. Placement replay (14 B1 captures against v2 shadow placement + narrower v1 fix).
  const v2Shadow = comparePlacementSuite(
    report.placement.captures,
    scenarios,
    evaluateShadow,
    options.expectedShadowRules,
  );
  const narrowerV1Placement = comparePlacementSuite(
    report.placement.captures,
    scenarios,
    evaluateNarrowerV1,
    options.expectedNarrowerV1Rules,
  );

  for (const { label, suite } of [
    { label: 'placement.v2Shadow', suite: v2Shadow },
    { label: 'placement.narrowerV1', suite: narrowerV1Placement },
  ]) {
    for (const { scenarioId, comparison } of suite.results) {
      for (const diff of comparison.divergences) {
        if (diff.classification === 'expected') {
          expectedDifferences.push(`${label}.${scenarioId}.${diff.field}: ${diff.explanation}`);
        } else {
          unexplainedDrift.push(`${label}.${scenarioId}.${diff.field}: unexplained placement divergence`);
        }
      }
    }
  }

  const shadowInvalidPoolPreflight = evaluateShadowInvalidPool(evaluateShadow);
  if (shadowInvalidPoolPreflight.status !== 'rejected-before-placement') {
    unexplainedDrift.push(`placement.shadowInvalidPoolPreflight: ${shadowInvalidPoolPreflight.explanation}`);
  } else {
    expectedDifferences.push(
      `placement.shadowInvalidPoolPreflight: ${shadowInvalidPoolPreflight.explanation}`,
    );
  }

  // 3. Workflow baseline verification + narrower v1 local trials + explicit unavailable v2 execution.
  const wf = report.workflows;
  if (wf.baselineRevision !== V1_BASELINE_REVISION) {
    unexplainedDrift.push(`workflows.baselineRevision drifted: expected ${V1_BASELINE_REVISION}, got ${wf.baselineRevision}`);
  }
  if (wf.scenarioCount !== wf.scenarios.length) {
    unexplainedDrift.push(`workflows.scenarioCount (${wf.scenarioCount}) does not match scenarios.length (${wf.scenarios.length})`);
  }
  const actualCounts = {
    successfulStarts: wf.scenarios.filter((s) => s.category === 'successful-start').length,
    refusedStarts: wf.scenarios.filter((s) => s.category === 'refused-start').length,
    interruptedPickups: wf.scenarios.filter((s) => s.category === 'interrupted-pickup').length,
    duplicateThreads: wf.scenarios.filter((s) => s.metrics.duplicateThread).length,
    strandedOutcomes: wf.scenarios.filter((s) => s.metrics.strandedState).length,
    manualRepairCases: wf.scenarios.filter((s) => s.metrics.manualRepairRequired).length,
  };
  if (canonicalJson(actualCounts) !== canonicalJson(wf.counts)) {
    unexplainedDrift.push(`workflows.counts mismatch: declared ${canonicalJson(wf.counts)}, computed ${canonicalJson(actualCounts)}`);
  }

  const seenWorkflows = new Set<string>();
  const localTrials = options.narrowerV1Trials ?? runNarrowerV1LocalTrials();
  const rows: WorkflowReplayRow[] = [];

  for (const captured of wf.scenarios) {
    if (seenWorkflows.has(captured.scenarioId)) {
      unexplainedDrift.push(`workflows.${captured.scenarioId}: duplicate workflow scenario`);
      continue;
    }
    seenWorkflows.add(captured.scenarioId);
    const contract = B1_WORKFLOW_CONTRACTS[captured.scenarioId];
    if (contract === undefined) {
      unexplainedDrift.push(`workflows.${captured.scenarioId}: unknown B1 workflow scenario`);
      continue;
    }

    // Verify B1 workflow baseline matches the frozen contract.
    if (
      captured.category !== contract.category ||
      captured.outcomeStatus !== contract.outcomeStatus ||
      captured.metrics.strandedState !== contract.strandedState ||
      captured.metrics.manualRepairRequired !== contract.manualRepairRequired ||
      captured.metrics.duplicateThread !== contract.duplicateThread ||
      canonicalJson(captured.metrics.observedGaps) !== canonicalJson(contract.observedGaps)
    ) {
      unexplainedDrift.push(
        `workflows.${captured.scenarioId}: B1 baseline drifted from frozen contract (status=${captured.outcomeStatus}, stranded=${captured.metrics.strandedState}, gaps=${canonicalJson(captured.metrics.observedGaps)})`,
      );
    }

    let narrowerV1: NarrowerV1WorkflowComparison;
    if (contract.narrowerV1Scope === 'local-trial') {
      const trial = localTrials[captured.scenarioId];
      if (trial === undefined) {
        unexplainedDrift.push(`workflows.${captured.scenarioId}: missing narrower v1 local trial outcome`);
        narrowerV1 = { status: 'not-applicable', reason: 'Missing local trial outcome.' };
      } else {
        narrowerV1 = compareNarrowerV1Workflow(captured, trial);
        if (narrowerV1.status === 'expected-difference') {
          const fields = narrowerV1.differences.map((d) => d.field).join(', ');
          expectedDifferences.push(
            `workflows.${captured.scenarioId} (narrower-v1: ${fields}): ${NARROWER_V1_BACKLOG_GAP_EXPLANATION}`,
          );
        } else if (narrowerV1.status === 'unexpected-drift') {
          const bad = narrowerV1.differences
            .filter((d) => d.classification === 'unexpected')
            .map((d) => d.field)
            .join(', ');
          unexplainedDrift.push(`workflows.${captured.scenarioId} (narrower-v1): unexplained drift in ${bad}`);
        }
      }
    } else {
      narrowerV1 = {
        status: 'not-applicable',
        reason:
          'Narrow local v1 fix only moves dispatch settings validation ahead of createBacklogTask in local writeNew; remote mailbox request/pickup/report/recovery paths remain unchanged.',
      };
    }

    rows.push({
      scenarioId: captured.scenarioId,
      category: captured.category,
      baselineStatus: captured.outcomeStatus,
      baselineGaps: [...captured.metrics.observedGaps],
      baselineStranded: captured.metrics.strandedState,
      baselineManualRepair: captured.metrics.manualRepairRequired,
      narrowerV1,
      ...(captured.scenarioId === 'refused-start-invalid-account-pool-backlog-gap'
        ? { v2ShadowPreflight: shadowInvalidPoolPreflight }
        : {}),
      v2Execution: {
        status: 'unavailable',
        reason: contract.v2UnavailableReason,
        trackedBy: contract.v2TrackedBy,
      },
    });
  }

  for (const requiredId of Object.keys(B1_WORKFLOW_CONTRACTS)) {
    if (!seenWorkflows.has(requiredId)) {
      unexplainedDrift.push(`workflows.${requiredId}: missing expected B1 workflow scenario`);
    }
  }

  // 4. Meter baseline verification + explicit unavailable comparisons (no invented v2 outcomes).
  const seenSynthetic = new Set<string>();
  const syntheticSummary: Array<{ scenarioId: string; gapCodes: string[] }> = [];
  for (const snap of report.syntheticMeter) {
    if (seenSynthetic.has(snap.scenarioId)) {
      unexplainedDrift.push(`meter.synthetic.${snap.scenarioId}: duplicate synthetic meter scenario`);
      continue;
    }
    seenSynthetic.add(snap.scenarioId);
    const gapCodes = snap.gaps.map((g) => g.code);
    syntheticSummary.push({ scenarioId: snap.scenarioId, gapCodes });
    const expectedGaps = EXPECTED_SYNTHETIC_METER_GAPS[snap.scenarioId];
    if (expectedGaps === undefined) {
      unexplainedDrift.push(`meter.synthetic.${snap.scenarioId}: unknown synthetic meter scenario`);
    } else if (canonicalJson(gapCodes) !== canonicalJson(expectedGaps)) {
      unexplainedDrift.push(
        `meter.synthetic.${snap.scenarioId}: gap codes drifted (expected ${canonicalJson(expectedGaps)}, got ${canonicalJson(gapCodes)})`,
      );
    }
  }
  for (const id of Object.keys(EXPECTED_SYNTHETIC_METER_GAPS)) {
    if (!seenSynthetic.has(id)) unexplainedDrift.push(`meter.synthetic.${id}: missing expected synthetic meter scenario`);
  }

  const realMeter = report.realMeterReport;
  const realGapCodes = realMeter.gaps.map((g) => g.code);
  const realTaskSlugs = realMeter.tasks.map((t) => t.slug);
  if (realMeter.baselineRevision !== V1_BASELINE_REVISION) {
    unexplainedDrift.push(
      `meter.realReport.baselineRevision drifted: expected ${V1_BASELINE_REVISION}, got ${realMeter.baselineRevision}`,
    );
  }
  if (canonicalJson(realTaskSlugs) !== canonicalJson(EXPECTED_REAL_METER_TASKS)) {
    unexplainedDrift.push(
      `meter.realReport.tasks drifted: expected ${canonicalJson(EXPECTED_REAL_METER_TASKS)}, got ${canonicalJson(realTaskSlugs)}`,
    );
  }
  if (canonicalJson(realGapCodes) !== canonicalJson(EXPECTED_REAL_METER_GAPS)) {
    unexplainedDrift.push(
      `meter.realReport.gaps drifted: expected ${canonicalJson(EXPECTED_REAL_METER_GAPS)}, got ${canonicalJson(realGapCodes)}`,
    );
  }

  const narrowerV1Measured = rows.filter((r) => r.narrowerV1.status !== 'not-applicable').length;
  const narrowerV1Exact = rows.filter((r) => r.narrowerV1.status === 'exact').length;
  const narrowerV1ExpectedDifferences = rows.filter((r) => r.narrowerV1.status === 'expected-difference').length;
  const narrowerV1NotApplicable = rows.filter((r) => r.narrowerV1.status === 'not-applicable').length;

  return {
    ok: unexplainedDrift.length === 0,
    baselineRevision: report.baselineRevision,
    repoRevision: report.inventory.repoRevision,
    contractDigest: report.contractDigest,
    digestVerified,
    inventory: {
      adapters: report.inventory.adapters.map((a) => `${a.name}@${a.version}`),
      liveRouteCount: report.inventory.liveRoutes.length,
      limitationIds: report.inventory.limitations.map((l) => l.id),
    },
    placement: {
      v2Shadow,
      narrowerV1: narrowerV1Placement,
      shadowInvalidPoolPreflight,
    },
    workflows: {
      total: rows.length,
      narrowerV1Measured,
      narrowerV1Exact,
      narrowerV1ExpectedDifferences,
      narrowerV1NotApplicable,
      v2ExecutionUnavailable: rows.filter((r) => r.v2Execution.status === 'unavailable').length,
      rows,
    },
    meter: {
      synthetic: {
        scenarioCount: syntheticSummary.length,
        scenarios: syntheticSummary,
        v2Comparison: {
          status: 'unavailable',
          reason: 'R1 is shadow placement replay only; v2 core metering and transcript extraction are not implemented yet.',
          trackedBy: 'LLP 0011 R2 / O1',
        },
        narrowerV1Comparison: {
          status: 'not-applicable',
          reason: 'Narrow local v1 start settings validation does not change v1 meter-log parsing or cost attribution.',
        },
      },
      realReport: {
        taskCount: realMeter.taskCount,
        totalAttributedTaskCostUsd: realMeter.totalAttributedTaskCostUsd,
        totalLaneCostUsd: realMeter.totalLaneCostUsd,
        unattributedSpendUsd: realMeter.unattributedSpendUsd,
        unpricedModels: [...realMeter.unpricedModels],
        gapCodes: realGapCodes,
        v2Comparison: {
          status: 'unavailable',
          reason: 'R1 has no v2 execution or metering pipeline; real usage/attribution comparison requires R2/O1 metering.',
          trackedBy: 'LLP 0011 R2 / O1',
        },
        narrowerV1Comparison: {
          status: 'not-applicable',
          reason: 'Narrow local v1 start settings validation does not modify tools/ledger/report.ts or Codex transcript coverage.',
        },
      },
    },
    expectedDifferences,
    unexplainedDrift,
  };
}

/** Human-readable summary of an R1 full-B1 replay report. */
export function formatR1ReplaySummary(replay: R1BaselineReplay): string {
  const { placement, workflows, meter, inventory } = replay;
  const lines = [
    `LLP 0011 R1 Replay — ${replay.ok ? 'PASS' : 'FAIL'} (B1 baseline ${replay.baselineRevision}, repo ${replay.repoRevision})`,
    `B1 contract digest: ${replay.contractDigest} (verified: ${replay.digestVerified})`,
    `Inventory: adapters [${inventory.adapters.join(', ')}], ${inventory.liveRouteCount} live routes, ${inventory.limitationIds.length} B1 limitations`,
    `Placement (v2 shadow): ${formatComparisonSummary(placement.v2Shadow)}`,
    `Placement (narrower v1): ${formatComparisonSummary(placement.narrowerV1)}`,
    `Invalid-pool preflight (v2 shadow): ${placement.shadowInvalidPoolPreflight.status}`,
    `Workflows (${workflows.total} B1): narrower-v1 measured ${workflows.narrowerV1Measured} (${workflows.narrowerV1Exact} exact, ${workflows.narrowerV1ExpectedDifferences} expected difference, ${workflows.narrowerV1NotApplicable} remote not-applicable) | v2 execution: ${workflows.v2ExecutionUnavailable}/${workflows.total} unavailable (tracked by R2/W1a/P1; no invented v2 outcomes)`,
  ];
  for (const row of workflows.rows) {
    const narrowTag =
      row.narrowerV1.status === 'not-applicable'
        ? 'narrow-v1:not-applicable'
        : `narrow-v1:${row.narrowerV1.status}`;
    const shadowTag = row.v2ShadowPreflight ? `, v2-shadow-preflight:${row.v2ShadowPreflight.status}` : '';
    lines.push(
      `  - [${row.category}] ${row.scenarioId}: b1=${row.baselineStatus} | ${narrowTag}${shadowTag} | v2-exec:unavailable (${row.v2Execution.trackedBy})`,
    );
  }
  lines.push(
    `Meter (synthetic ${meter.synthetic.scenarioCount} scenarios, real report ${meter.realReport.taskCount} tasks / ${meter.realReport.gapCodes.length} gaps): v2=unavailable (${meter.realReport.v2Comparison.trackedBy}), narrower-v1=not-applicable`,
  );
  lines.push(`Expected differences (${replay.expectedDifferences.length}):`);
  for (const diff of replay.expectedDifferences) lines.push(`  - ${diff}`);
  lines.push(`Unexplained drift (${replay.unexplainedDrift.length}):`);
  for (const drift of replay.unexplainedDrift) lines.push(`  - ${drift}`);
  return lines.join('\n');
}

// Standalone CLI (`npx tsx v2/placement/replay.ts [--b1 <path>] [--json]`)
const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const b1Index = process.argv.indexOf('--b1');
  let b1Path: string | undefined;
  if (b1Index !== -1) {
    const candidate = process.argv[b1Index + 1];
    if (candidate === undefined || candidate.startsWith('--')) {
      throw new Error('Missing B1 report JSON path after --b1.');
    }
    b1Path = candidate;
  }
  const report: B1BaselineReport =
    b1Path !== undefined
      ? (JSON.parse(readFileSync(b1Path, 'utf8')) as B1BaselineReport)
      : captureV1BaselineReport();
  const replay = replayB1Baseline(report);
  if (process.argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify(replay, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatR1ReplaySummary(replay)}\n`);
  }
  if (!replay.ok) process.exitCode = 1;
}
