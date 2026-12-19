import type { HostRecord } from '../../tools/ledger/hosts.js';
import type { MeterCoverageScenario, PlacementScenario, T3InstanceTable } from './types.js';

/** Fixed synthetic clock (Wednesday 10:00 UTC = 11:00 Europe/Oslo) for all fixture scenarios. */
export const FIXTURE_NOW = '2026-12-16T10:00:00.000Z';

const NOW_MS = Date.parse(FIXTURE_NOW);
const HOUR_S = 3600;
const resetsInHours = (hours: number): number => Math.round(NOW_MS / 1000 + hours * HOUR_S);
const rateWindow = (usedPercentage: number, hours: number) => ({
  used_percentage: usedPercentage,
  resets_at: resetsInHours(hours),
});

const REPO = 'github.com/example/app';
const MAILBOX = { commit: '495a7fd', since: '2026-12-16T08:00:00.000Z' } as const;

const CLAUDE_INSTANCE = { driver: 'claudeAgent', enabled: true } as const;
const STANDARD_T3_INSTANCES: T3InstanceTable = {
  'acct-tight': CLAUDE_INSTANCE,
  'acct-roomy': CLAUDE_INSTANCE,
};

const STANDARD_ACCOUNT_USAGE = {
  writtenAt: FIXTURE_NOW,
  accounts: {
    'acct-tight': { five_hour: rateWindow(20, 3), seven_day: rateWindow(80, 100) },
    'acct-roomy': { five_hour: rateWindow(10, 3), seven_day: rateWindow(25, 100) },
  },
};

function hostRecord(overrides: Partial<HostRecord> & { host: string }): HostRecord {
  return {
    environment: `env-${overrides.host}`,
    freeGb: 180,
    diskWarnGb: 20,
    perfCores: 8,
    memoryGb: 32,
    xcode: ['27.3'],
    claims: [],
    repos: { [REPO]: `/synthetic/${overrides.host}/repos/app` },
    reposFolder: `/synthetic/${overrides.host}/repos`,
    mailbox: MAILBOX,
    writtenAt: '2026-12-16T09:30:00.000Z',
    ...overrides,
  };
}

function baseSettings(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    auto: true,
    model: 'claude-opus-5-5',
    provider: 'claudeAgent',
    heavyRepos: [],
    heavyLabels: ['ios'],
    heavyMinMemoryGb: 32,
    hosts: {
      alpha: { runtimeMode: 'auto-accept-edits', capacity: 4 },
      beta: { runtimeMode: 'auto-accept-edits', capacity: 4 },
    },
    accounts: {
      pool: ['acct-tight', 'acct-roomy'],
      usageFile: '~/state/account-usage.json',
    },
    ...overrides,
  };
}

/**
 * Deterministic synthetic test fixture capturing existing v1 placement decisions (LLP 0011 R1).
 * Covers machine ranking, remote cloning, heavy memory checks, Xcode requirements, parent mailbox
 * guards, advisory vs requirement exclusions, Claude account-pool picks, and bad requires handling.
 */
export const V1_PLACEMENT_FIXTURES: readonly PlacementScenario[] = [
  {
    id: 'local-lowest-load-with-account-pool',
    description: 'Local host with lower load wins and selects the roomier local Claude account.',
    thisHost: 'alpha',
    repoKey: REPO,
    aliases: [],
    noRemote: false,
    now: FIXTURE_NOW,
    records: [hostRecord({ host: 'alpha' }), hostRecord({ host: 'beta' })],
    settings: baseSettings(),
    activeClaims: { alpha: 1, beta: 3 },
    t3Instances: STANDARD_T3_INSTANCES,
    accountUsage: STANDARD_ACCOUNT_USAGE,
  },
  {
    id: 'remote-lower-load-clone-and-deferred-account',
    description: 'Idle remote without checkout wins with clone setup and defers account selection to target.',
    thisHost: 'alpha',
    repoKey: REPO,
    aliases: ['github.com/example/legacy-app'],
    noRemote: false,
    now: FIXTURE_NOW,
    records: [
      hostRecord({ host: 'alpha' }),
      hostRecord({ host: 'beta', repos: {}, reposFolder: '/synthetic/beta/repos' }),
    ],
    settings: baseSettings(),
    activeClaims: { alpha: 3, beta: 0 },
    live: {
      writtenAt: FIXTURE_NOW,
      here: 'env-alpha',
      environments: {
        'env-alpha': {
          reachable: true,
          busy: 3,
          projects: [
            {
              id: 'proj-alpha',
              repoKey: REPO,
              title: 'Example App',
              faviconPath: 'assets/favicon.svg',
            },
          ],
        },
        'env-beta': { reachable: true, busy: 0, projects: [] },
      },
    },
    t3Instances: STANDARD_T3_INSTANCES,
    accountUsage: STANDARD_ACCOUNT_USAGE,
  },
  {
    id: 'heavy-task-picks-large-remote',
    description: 'Heavy task (ios label) ranks undersized local host behind eligible 64 GB remote.',
    thisHost: 'alpha',
    repoKey: REPO,
    aliases: [],
    noRemote: false,
    now: FIXTURE_NOW,
    labels: ['ios'],
    records: [
      hostRecord({ host: 'alpha', memoryGb: 16 }),
      hostRecord({ host: 'beta', memoryGb: 64 }),
    ],
    settings: baseSettings(),
    activeClaims: { alpha: 0, beta: 1 },
    t3Instances: STANDARD_T3_INSTANCES,
    accountUsage: STANDARD_ACCOUNT_USAGE,
  },
  {
    id: 'heavy-task-local-fallback-asks',
    description: 'Heavy task falls back to undersized local host with ask=true when no remote has enough memory.',
    thisHost: 'alpha',
    repoKey: REPO,
    aliases: [],
    noRemote: false,
    now: FIXTURE_NOW,
    labels: ['ios'],
    records: [
      hostRecord({ host: 'alpha', memoryGb: 16 }),
      hostRecord({ host: 'beta', memoryGb: 16 }),
    ],
    settings: baseSettings(),
    activeClaims: { alpha: 0, beta: 0 },
    t3Instances: STANDARD_T3_INSTANCES,
    accountUsage: STANDARD_ACCOUNT_USAGE,
  },
  {
    id: 'xcode-requirement-met-and-unknown-advised',
    description: 'Xcode requirement picks meeting remote while marking host without Xcode inventory as overridable advice.',
    thisHost: 'alpha',
    repoKey: REPO,
    aliases: [],
    noRemote: false,
    now: FIXTURE_NOW,
    requires: ['xcode>=27.3'],
    records: [
      hostRecord({ host: 'alpha', xcode: ['26.4'] }),
      hostRecord({ host: 'beta', xcode: ['27.3'] }),
      hostRecord({ host: 'gamma', xcode: undefined }),
    ],
    settings: baseSettings({
      hosts: {
        alpha: { runtimeMode: 'auto-accept-edits', capacity: 4 },
        beta: { runtimeMode: 'auto-accept-edits', capacity: 4 },
        gamma: { runtimeMode: 'auto-accept-edits', capacity: 4 },
      },
    }),
    activeClaims: { alpha: 0, beta: 1, gamma: 0 },
  },
  {
    id: 'xcode-requirement-no-machine',
    description: 'Hard requirement unmet by every host produces no-machine with all hosts in excluded.',
    thisHost: 'alpha',
    repoKey: REPO,
    aliases: [],
    noRemote: false,
    now: FIXTURE_NOW,
    requires: ['xcode>=28.0'],
    records: [
      hostRecord({ host: 'alpha', xcode: ['27.3'] }),
      hostRecord({ host: 'beta', xcode: ['27.3'] }),
    ],
    settings: baseSettings(),
  },
  {
    id: 'child-task-parent-mailbox-guard',
    description: 'Child task stays on parent host when parent host lacks a mailbox for cross-host relay.',
    thisHost: 'alpha',
    repoKey: REPO,
    aliases: [],
    noRemote: false,
    now: FIXTURE_NOW,
    childOf: { slug: 'child-a', parent: 'parent-a', host: 'alpha' },
    records: [
      hostRecord({ host: 'alpha', mailbox: undefined }),
      hostRecord({ host: 'beta', mailbox: MAILBOX }),
    ],
    settings: baseSettings(),
    live: {
      writtenAt: FIXTURE_NOW,
      here: 'env-alpha',
      environments: {
        'env-alpha': { reachable: true, busy: 2, projects: [] },
        'env-beta': { reachable: true, busy: 0, projects: [] },
      },
    },
    activeClaims: { beta: 0 },
    t3Instances: STANDARD_T3_INSTANCES,
    accountUsage: STANDARD_ACCOUNT_USAGE,
  },
  {
    id: 'child-task-unreachable-parent-no-machine',
    description: 'Child task refuses start when local host cannot reach remote parent without mailbox.',
    thisHost: 'alpha',
    repoKey: REPO,
    aliases: [],
    noRemote: false,
    now: FIXTURE_NOW,
    childOf: { slug: 'child-b', parent: 'parent-b', host: 'beta' },
    records: [
      hostRecord({ host: 'alpha', mailbox: undefined }),
      hostRecord({ host: 'beta', mailbox: undefined }),
    ],
    settings: baseSettings(),
    live: {
      writtenAt: FIXTURE_NOW,
      here: 'env-alpha',
      environments: {
        'env-alpha': { reachable: true, busy: 0, projects: [] },
        'env-beta': { reachable: false, busy: null, projects: [] },
      },
    },
  },
  {
    id: 'advisory-exclusions-are-overridable',
    description: 'Disabled, away, low-disk, and at-capacity remotes are reported as overridable advice rather than hard exclusions.',
    thisHost: 'alpha',
    repoKey: REPO,
    aliases: [],
    noRemote: false,
    now: FIXTURE_NOW,
    records: [
      hostRecord({ host: 'alpha' }),
      hostRecord({ host: 'beta' }),
      hostRecord({ host: 'gamma' }),
      hostRecord({ host: 'delta', freeGb: 10, diskWarnGb: 20 }),
      hostRecord({ host: 'epsilon' }),
    ],
    settings: baseSettings({
      hosts: {
        alpha: { runtimeMode: 'auto-accept-edits', capacity: 4 },
        beta: { runtimeMode: 'auto-accept-edits', capacity: 4, disabled: true },
        gamma: {
          runtimeMode: 'auto-accept-edits',
          capacity: 4,
          timeZone: 'Europe/Oslo',
          away: [{ days: ['wed'], from: '09:00', to: '12:00' }],
        },
        delta: { runtimeMode: 'auto-accept-edits', capacity: 4 },
        epsilon: { runtimeMode: 'auto-accept-edits', capacity: 2 },
      },
    }),
    activeClaims: { alpha: 1, epsilon: 2 },
    t3Instances: STANDARD_T3_INSTANCES,
    accountUsage: STANDARD_ACCOUNT_USAGE,
  },
  {
    id: 'requirement-exclusions-hard',
    description: 'Stale unreachable, missing environment, unlisted, missing runtimeMode, and unclonable noRemote remotes fail hard requirements.',
    thisHost: 'alpha',
    repoKey: REPO,
    aliases: [],
    noRemote: true,
    now: FIXTURE_NOW,
    records: [
      hostRecord({ host: 'alpha' }),
      hostRecord({ host: 'stale', mailbox: undefined, writtenAt: '2026-12-13T00:00:00.000Z' }),
      hostRecord({ host: 'no-env', environment: undefined }),
      hostRecord({ host: 'unlisted' }),
      hostRecord({ host: 'no-mode' }),
      hostRecord({ host: 'no-checkout', repos: {} }),
    ],
    settings: baseSettings({
      hosts: {
        alpha: { runtimeMode: 'auto-accept-edits', capacity: 4 },
        stale: { runtimeMode: 'auto-accept-edits', capacity: 4 },
        'no-env': { runtimeMode: 'auto-accept-edits', capacity: 4 },
        'no-mode': { capacity: 4 },
        'no-checkout': { runtimeMode: 'auto-accept-edits', capacity: 4 },
      },
    }),
    activeClaims: { alpha: 0 },
    t3Instances: STANDARD_T3_INSTANCES,
    accountUsage: STANDARD_ACCOUNT_USAGE,
  },
  {
    id: 'local-account-pool-with-skips',
    description: 'Local account pick skips non-Claude, disabled, and missing T3 instances while ranking remaining Claude accounts.',
    thisHost: 'alpha',
    repoKey: REPO,
    aliases: [],
    noRemote: false,
    now: FIXTURE_NOW,
    records: [hostRecord({ host: 'alpha' })],
    settings: baseSettings({
      hosts: { alpha: { runtimeMode: 'auto-accept-edits', capacity: 4 } },
      accounts: {
        pool: ['codex-1', 'acct-tight', 'claude-gone', 'claude-off', 'acct-roomy'],
        usageFile: '~/state/account-usage.json',
      },
    }),
    t3Instances: {
      'acct-tight': CLAUDE_INSTANCE,
      'acct-roomy': CLAUDE_INSTANCE,
      'codex-1': { driver: 'codex', enabled: true },
      'claude-off': { driver: 'claudeAgent', enabled: false },
    },
    accountUsage: STANDARD_ACCOUNT_USAGE,
  },
  {
    id: 'local-account-pool-unused',
    description: 'Local account pool with fewer than two usable Claude instances falls back to dispatch.provider.',
    thisHost: 'alpha',
    repoKey: REPO,
    aliases: [],
    noRemote: false,
    now: FIXTURE_NOW,
    records: [hostRecord({ host: 'alpha' })],
    settings: baseSettings({
      hosts: { alpha: { runtimeMode: 'auto-accept-edits', capacity: 4 } },
      accounts: {
        pool: ['codex-1', 'acct-roomy'],
        usageFile: '~/state/account-usage.json',
      },
    }),
    t3Instances: {
      'acct-roomy': CLAUDE_INSTANCE,
      'codex-1': { driver: 'codex', enabled: true },
    },
    accountUsage: STANDARD_ACCOUNT_USAGE,
  },
  {
    id: 'non-claude-model-no-account-pool',
    description: 'Non-Claude dispatch.model skips the Claude account pool entirely.',
    thisHost: 'alpha',
    repoKey: REPO,
    aliases: [],
    noRemote: false,
    now: FIXTURE_NOW,
    records: [hostRecord({ host: 'alpha' })],
    settings: baseSettings({
      model: 'gpt-6-luna',
      provider: 'codex',
      hosts: { alpha: { runtimeMode: 'auto-accept-edits', capacity: 4 } },
    }),
    t3Instances: STANDARD_T3_INSTANCES,
    accountUsage: STANDARD_ACCOUNT_USAGE,
  },
  {
    id: 'bad-requires-always-asks',
    description: 'Unparseable - requires: line always asks and explains how to repair the task.',
    thisHost: 'alpha',
    repoKey: REPO,
    aliases: [],
    noRemote: false,
    now: FIXTURE_NOW,
    badRequires: 'python>=3.12',
    records: [hostRecord({ host: 'alpha' }), hostRecord({ host: 'beta' })],
    settings: baseSettings(),
    activeClaims: { alpha: 0, beta: 0 },
  },
];

/**
 * Deterministic synthetic test fixture capturing v1 meter coverage and known coverage gaps
 * (LLP 0011 R1 / LLP 0009 Stage 1).
 */
export const V1_METER_COVERAGE_FIXTURES: readonly MeterCoverageScenario[] = [
  {
    id: 'meter-full-coverage',
    description: 'Complete meter events with priced Claude messages and deduplicated message IDs leave no gaps.',
    slug: 'alpha-feature',
    repo: REPO,
    worktree: '/synthetic/alpha/repos/app/.worktrees/alpha-feature',
    rawMeterEvents: [
      { kind: 'session', at: '2026-12-16T09:00:00.000Z', session: 'sess-1' },
      { kind: 'stage', at: '2026-12-16T09:05:00.000Z', stage: 'plan', outcome: 'approved', session: 'sess-1' },
      {
        kind: 'question',
        at: '2026-12-16T09:10:00.000Z',
        answered: '2026-12-16T09:12:00.000Z',
        session: 'sess-1',
      },
      {
        kind: 'clear-point',
        at: '2026-12-16T09:30:00.000Z',
        answered: '2026-12-16T09:31:00.000Z',
        session: 'sess-1',
      },
    ],
    sessions: [
      {
        sessionId: 'sess-1',
        cwd: '/synthetic/alpha/repos/app/.worktrees/alpha-feature',
        messages: [
          {
            id: 'msg-1',
            model: 'claude-opus-5-5',
            usage: { input: 500_000, output: 100_000, cacheRead: 1_000_000, cacheWrite5m: 0, cacheWrite1h: 0 },
          },
          // Repeated message ID across content blocks must be counted once.
          {
            id: 'msg-1',
            model: 'claude-opus-5-5',
            usage: { input: 500_000, output: 100_000, cacheRead: 1_000_000, cacheWrite5m: 0, cacheWrite1h: 0 },
          },
        ],
      },
    ],
  },
  {
    id: 'meter-partial-and-unpriced',
    description: 'Captures worktree fallback, unattributed session, dropped events, unanswered question, missing usage, and unpriced model.',
    slug: 'beta-mixed',
    repo: REPO,
    worktree: '/synthetic/alpha/repos/app/.worktrees/beta-mixed',
    rawMeterEvents: [
      { kind: 'session', at: '2026-12-16T09:00:00.000Z', session: 'sess-metered' },
      // Duplicate session event collapses cleanly via v1 meterEvents.
      { kind: 'session', at: '2026-12-16T09:01:00.000Z', session: 'sess-metered' },
      // Malformed meter line dropped by v1 meterEvents.
      { kind: 'stage', at: 'not-a-timestamp', stage: 'plan', outcome: 'ok' },
      // Unanswered question event.
      { kind: 'question', at: '2026-12-16T09:15:00.000Z', session: 'sess-metered' },
    ],
    sessions: [
      {
        sessionId: 'sess-metered',
        cwd: '/synthetic/alpha/repos/app/.worktrees/beta-mixed',
        messages: [
          {
            id: 'msg-priced',
            model: 'claude-sonnet-5-5',
            usage: { input: 100_000, output: 50_000, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 },
          },
          { id: 'msg-missing-usage', model: 'claude-sonnet-5-5' },
        ],
      },
      {
        sessionId: 'sess-worktree-only',
        cwd: '/synthetic/alpha/repos/app/.worktrees/beta-mixed/packages/ui',
        messages: [
          {
            id: 'msg-unpriced',
            model: 'gpt-6-luna',
            usage: { input: 40_000, output: 10_000, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 },
          },
        ],
      },
      {
        sessionId: 'sess-outside',
        cwd: '/synthetic/alpha/repos/unrelated',
        messages: [],
      },
    ],
  },
  {
    id: 'meter-transcript-only-questions',
    description: 'Captures missing meter question coverage when only transcript questions exist.',
    slug: 'gamma-legacy',
    repo: REPO,
    worktree: '/synthetic/alpha/repos/app/.worktrees/gamma-legacy',
    rawMeterEvents: [],
    sessions: [
      {
        sessionId: 'sess-legacy',
        cwd: '/synthetic/alpha/repos/app/.worktrees/gamma-legacy',
        transcriptQuestions: 2,
        messages: [
          {
            id: 'msg-legacy',
            model: 'claude-opus-5-5',
            usage: { input: 250_000, output: 50_000, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 },
          },
        ],
      },
    ],
  },
];
