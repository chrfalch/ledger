import { spawnSync } from 'node:child_process';
import { Console } from 'node:console';
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { GITIGNORE, MARKER, markerText } from '../../tools/ledger/clone.js';
import { claimLedger } from '../../tools/ledger/claims.js';
import type { Clock } from '../../tools/ledger/clock.js';
import { fileStore } from '../../tools/ledger/file-store.js';
import { parseLedger, type Start } from '../../tools/ledger/format.js';
import { gitStore } from '../../tools/ledger/git-store.js';
import { parseResult, type MailboxResult, type StartRequest } from '../../tools/ledger/mailbox.js';
import { messageSha256, withLaunchLog } from '../../tools/ledger/mailbox-local.js';
import { pickUpStarts, type PickupT3 } from '../../tools/ledger/mailbox-pickup.js';
import { reportRequests } from '../../tools/ledger/mailbox-report.js';
import { claim, pushRequest, resultOf } from '../../tools/ledger/mailbox-store.js';
import { ledgerPaths } from '../../tools/ledger/paths.js';
import { Collected, inRun } from '../../tools/ledger/run-io.js';
import type { SendT3 } from '../../tools/ledger/send-request.js';
import { settingsFile } from '../../tools/ledger/settings.js';
import { startMarker } from '../../tools/ledger/start-marker.js';
import { requestStart } from '../../tools/ledger/start-request.js';
import { holdsTask, putBack, reserveStart, type StartTask } from '../../tools/ledger/start-reservation.js';
import { arriveTask, startLine, startTask, type StartTaskT3 } from '../../tools/ledger/start-task.js';
import type { LedgerStore } from '../../tools/ledger/store.js';
import { allowRemoteForTests, syncLedgers } from '../../tools/ledger/sync.js';
import { findTasks } from '../../tools/ledger/tasks.js';
import { addRepoToThisHost } from '../../tools/ledger/this-host.js';
import { createBacklogTask, type Context } from '../../tools/ledger/write.js';
import { FIXTURE_NOW } from './fixtures.js';
import {
  V1_BASELINE_REVISION,
  type CapturedWorkflowOutcome,
  type WorkflowBaselineReport,
  type WorkflowExternalCalls,
  type WorkflowStoreSnapshot,
} from './types.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const TEMPLATE_SOURCE = path.join(REPO_ROOT, 'ledger.template.md');
const REPO_KEY = 'github.com/example/b1-app';
const APP_REMOTE_URL = `https://${REPO_KEY}.git`;
const LEDGERS_REMOTE_REPO = 'github.com/example/b1-ledgers';
const LEDGERS_REMOTE_URL = `https://${LEDGERS_REMOTE_REPO}.git`;
const MINUTE_MS = 60_000;
const SERVING_MAILBOX = { commit: V1_BASELINE_REVISION, since: FIXTURE_NOW } as const;

type MutableClock = Clock & { advance: (ms: number) => void; set: (iso: string) => void };

function makeClock(iso = FIXTURE_NOW): MutableClock {
  let ms = Date.parse(iso);
  return {
    now: () => new Date(ms),
    today: () => new Date(ms).toISOString().slice(0, 10),
    advance: (deltaMs: number) => {
      ms += deltaMs;
    },
    set: (nextIso: string) => {
      ms = Date.parse(nextIso);
    },
  };
}

function resolveGitBinary(): string {
  const found = spawnSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' });
  const bin = found.stdout.trim();
  if (found.status !== 0 || bin.length === 0) {
    throw new Error('git is required to run isolated B1 workflow fixtures.');
  }
  return bin;
}

const GIT_BIN = resolveGitBinary();

/**
 * Builds an isolated PATH directory containing `git` and fail-closed shims for external launchers
 * (`gh`, `t3`, `claude`, `codex`, `open`), guaranteeing no external binary or launcher can ever run.
 */
function makeIsolatedBinDir(root: string): string {
  const binDir = path.join(root, 'isolated-bin');
  mkdirSync(binDir, { recursive: true });
  symlinkSync(GIT_BIN, path.join(binDir, 'git'));
  for (const blocked of ['gh', 't3', 'claude', 'codex', 'open']) {
    const shim = path.join(binDir, blocked);
    writeFileSync(shim, `#!/bin/sh\necho "blocked external launch (${blocked}) in isolated B1 fixture" >&2\nexit 127\n`, 'utf8');
    chmodSync(shim, 0o755);
  }
  return binDir;
}

function isolatedEnv(home: string, binDir: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    HOME: home,
    PATH: `${binDir}:/usr/bin:/bin`,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'),
    GIT_TERMINAL_PROMPT: '0',
    LC_ALL: 'C',
    ...extra,
  };
}

function runGit(home: string, binDir: string, cwd: string, args: readonly string[]): string {
  const ran = spawnSync(GIT_BIN, args, {
    cwd,
    env: isolatedEnv(home, binDir),
    encoding: 'utf8',
  });
  if (ran.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${ran.status}): ${ran.stderr || ran.stdout}`);
  }
  return ran.stdout;
}

function writeGitConfig(home: string, bareLedgers?: string): void {
  const lines = [
    '[user]',
    '\tname = Ledger B1 Fixture',
    '\temail = b1@example.test',
    '[init]',
    '\tdefaultBranch = main',
  ];
  if (bareLedgers !== undefined) {
    lines.push(`[url "${bareLedgers}"]`, `\tinsteadOf = ${LEDGERS_REMOTE_URL}`);
  }
  writeFileSync(path.join(home, '.gitconfig'), `${lines.join('\n')}\n`, 'utf8');
}

function createDisposableAppRepo(home: string, binDir: string, dir: string): string {
  mkdirSync(dir, { recursive: true });
  runGit(home, binDir, dir, ['init', '--quiet', '-b', 'main']);
  writeFileSync(path.join(dir, 'README.md'), '# b1 synthetic repo\n', 'utf8');
  runGit(home, binDir, dir, ['add', 'README.md']);
  runGit(home, binDir, dir, ['commit', '--quiet', '--no-verify', '-m', 'init']);
  runGit(home, binDir, dir, ['remote', 'add', 'origin', APP_REMOTE_URL]);
  return dir;
}

function zeroCalls(): WorkflowExternalCalls {
  return { addProject: 0, startThread: 0, findStartThread: 0, sendMessage: 0, deliverMessage: 0 };
}

function normalizeDetail(text: string | undefined, root: string): string | undefined {
  if (text === undefined) return undefined;
  return text.split(root).join('<tmp>').replace(/\s+/g, ' ').trim();
}

function createFakeStartT3(calls: WorkflowExternalCalls): StartTaskT3 {
  let seq = 0;
  return {
    addProject: () => {
      calls.addProject += 1;
      return { kind: 'added' };
    },
    startThread: () => {
      calls.startThread += 1;
      seq += 1;
      return { kind: 'started', threadId: `thread-${seq}` };
    },
    findStartThread: () => {
      calls.findStartThread += 1;
      return { kind: 'none' };
    },
    sendMessage: () => {
      calls.sendMessage += 1;
      return { kind: 'sent' };
    },
  };
}

type FakePickupState = {
  threads: Array<{ threadId: string; root: string; message: string }>;
  duringStart?: () => void;
  noThreadId?: boolean;
};

function createFakePickupT3(calls: WorkflowExternalCalls): { t3: PickupT3; state: FakePickupState } {
  const state: FakePickupState = { threads: [] };
  const t3: PickupT3 = {
    addProject: () => {
      calls.addProject += 1;
      return { kind: 'added' };
    },
    startThread: (root, message) => {
      calls.startThread += 1;
      const threadId = `thread-${state.threads.length + 1}`;
      state.threads.push({ threadId, root, message });
      state.duringStart?.();
      if (state.noThreadId) return { kind: 'unknown', message: 'simulated t3 timeout' };
      return { kind: 'started', threadId };
    },
    findStartThread: (root, id) => {
      calls.findStartThread += 1;
      const found = state.threads.find((item) => item.root === root && startMarker(id).test(item.message));
      return found === undefined ? { kind: 'none' } : { kind: 'found', threadId: found.threadId };
    },
  };
  return { t3, state };
}

function createFakeSendT3(calls: WorkflowExternalCalls): SendT3 {
  return {
    deliverMessage: () => {
      calls.deliverMessage += 1;
      return { kind: 'sent', delivery: 'queued' };
    },
  };
}

function snapshotStore(
  store: LedgerStore,
  slug: string,
  extra: Partial<WorkflowStoreSnapshot> = {},
): WorkflowStoreSnapshot {
  const backlogSlugs = [...new Set(store.backlog.repos().flatMap((repo) => store.backlog.list(repo).map((item) => item.name)))].sort();
  const activeSlugs = [...new Set(store.active.repos().flatMap((repo) => store.active.list(repo).map((item) => item.name)))].sort();
  const record = store.active.read(REPO_KEY, slug) ?? store.backlog.read(REPO_KEY, slug);
  const parsed = record === undefined ? undefined : parseLedger(record.text);
  const start = parsed?.location.start;
  const claimInfo = parsed?.location.claim;
  return {
    backlogSlugs,
    activeSlugs,
    ...(start?.state === undefined ? {} : { startState: start.state }),
    ...(start?.thread === undefined ? {} : { startThread: start.thread }),
    ...(claimInfo?.session === undefined ? {} : { claimSession: claimInfo.session }),
    worktreeCreated: false,
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// Disposable local fixture (fileStore + real startTask / arriveTask)
// ---------------------------------------------------------------------------

type LocalFixture = {
  root: string;
  home: string;
  binDir: string;
  app: string;
  clock: MutableClock;
  inside: <T>(opts: { cwd?: string; env?: NodeJS.ProcessEnv }, work: (context: Context) => T) => T;
};

function withLocalFixture<T>(
  opts: { t3?: boolean; settings?: Record<string, unknown> },
  fn: (fixture: LocalFixture) => T,
): T {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'ledger-v2-b1-local-')));
  try {
    const binDir = makeIsolatedBinDir(root);
    const home = path.join(root, 'home');
    mkdirSync(path.join(home, '.claude'), { recursive: true });
    copyFileSync(TEMPLATE_SOURCE, path.join(home, '.claude/ledger.template.md'));
    writeGitConfig(home);
    const app = createDisposableAppRepo(home, binDir, path.join(home, 'repos/app'));
    if (opts.t3 !== false) {
      mkdirSync(path.join(home, '.t3/userdata'), { recursive: true });
      writeFileSync(path.join(home, '.t3/userdata/environment-id'), 'env-local\n', 'utf8');
    }
    writeFileSync(
      settingsFile(home),
      JSON.stringify({ storage: 'file', host: 'host-local', ...(opts.settings ?? {}) }),
      'utf8',
    );
    const clock = makeClock();
    const inside: LocalFixture['inside'] = ({ cwd = home, env = {} }, work) =>
      inRun({ env: isolatedEnv(home, binDir, env), console: new Console(new Collected()), clock }, () => {
        const store = fileStore(ledgerPaths(home));
        try {
          return work({ paths: ledgerPaths(home), cwd, store });
        } finally {
          store.close?.();
        }
      });
    inside({}, ({ store }) => addRepoToThisHost(store, home, [], [REPO_KEY, app]));
    return fn({ root, home, binDir, app, clock, inside });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Disposable two-host git mailbox fixture (gitStore + startTask + pickUpStarts)
// ---------------------------------------------------------------------------

type HostSide = {
  host: string;
  home: string;
  app: string;
  within: <T>(opts: { cwd?: string; env?: NodeJS.ProcessEnv }, work: (context: Context) => T) => T;
  sync: () => void;
};

type TwoHostFixture = {
  root: string;
  binDir: string;
  bare: string;
  clock: MutableClock;
  a: HostSide;
  b: HostSide;
  readRemoteResult: (id: string) => MailboxResult | undefined;
};

type TwoHostTemplate = {
  root: string;
  binDir: string;
  bare: string;
  hostA: string;
  hostB: string;
  seedHome: string;
};

/**
 * Builds one pre-seeded two-host bare git remote + host-a/host-b home layout once per suite run so
 * each remote scenario can clone a fresh isolated copy via `cpSync` without repeating initial setup.
 */
function buildTwoHostTemplate(): TwoHostTemplate {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'ledger-v2-b1-tpl-')));
  const binDir = makeIsolatedBinDir(root);
  const clock = makeClock();
  const seedHome = path.join(root, 'seed-home');
  mkdirSync(seedHome, { recursive: true });
  writeGitConfig(seedHome);

  const bare = path.join(root, 'ledgers.git');
  runGit(seedHome, binDir, root, ['init', '--quiet', '--bare', '-b', 'main', bare]);
  const seedClone = path.join(root, 'seed-clone');
  runGit(seedHome, binDir, root, ['clone', '--quiet', bare, seedClone]);
  writeFileSync(path.join(seedClone, MARKER), markerText(), 'utf8');
  writeFileSync(path.join(seedClone, '.gitignore'), GITIGNORE, 'utf8');
  runGit(seedHome, binDir, seedClone, ['add', MARKER, '.gitignore']);
  runGit(seedHome, binDir, seedClone, ['commit', '--quiet', '--no-verify', '-m', 'init ledger store']);
  runGit(seedHome, binDir, seedClone, ['push', '--quiet', 'origin', 'main']);

  allowRemoteForTests(bare);

  const makeHost = (host: string, envId: string): string => {
    const home = path.join(root, host);
    mkdirSync(path.join(home, '.claude'), { recursive: true });
    copyFileSync(TEMPLATE_SOURCE, path.join(home, '.claude/ledger.template.md'));
    mkdirSync(path.join(home, '.t3/userdata'), { recursive: true });
    writeFileSync(path.join(home, '.t3/userdata/environment-id'), `${envId}\n`, 'utf8');
    writeGitConfig(home, bare);
    writeFileSync(
      settingsFile(home),
      JSON.stringify({ storage: 'git', host, mailboxWriters: true }),
      'utf8',
    );
    const cloneDir = path.join(home, '.claude/ledger-data');
    runGit(home, binDir, home, ['clone', '--quiet', LEDGERS_REMOTE_URL, cloneDir]);
    runGit(home, binDir, cloneDir, [
      'config',
      'ledger.checkedPrivate',
      `${clock.now().getTime()} ${LEDGERS_REMOTE_REPO}`,
    ]);
    createDisposableAppRepo(home, binDir, path.join(home, 'repos/app'));
    return home;
  };

  const hostA = makeHost('host-a', 'env-a');
  const hostB = makeHost('host-b', 'env-b');

  // Seed one backlog task on host-a and sync both clones once.
  inRun({ env: isolatedEnv(hostA, binDir), console: new Console(new Collected()), clock }, () => {
    const store = gitStore(ledgerPaths(hostA), { backgroundSync: false });
    try {
      createBacklogTask(
        { paths: ledgerPaths(hostA), store },
        'remote-fix',
        { key: REPO_KEY },
        { goal: 'Measure real v1 remote mailbox workflow.', kind: 'code', labels: [], requires: [] },
      );
      syncLedgers(ledgerPaths(hostA), () => {}, { daily: true, quiet: true });
    } finally {
      store.close?.();
    }
  });
  inRun({ env: isolatedEnv(hostB, binDir), console: new Console(new Collected()), clock }, () => {
    syncLedgers(ledgerPaths(hostB), () => {}, { daily: true, quiet: true });
  });

  return { root, binDir, bare, hostA, hostB, seedHome };
}

function withTwoHostFixture<T>(template: TwoHostTemplate, fn: (fixture: TwoHostFixture) => T): T {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'ledger-v2-b1-remote-')));
  try {
    const binDir = template.binDir;
    const clock = makeClock();
    const bare = path.join(root, 'ledgers.git');
    const homeA = path.join(root, 'host-a');
    const homeB = path.join(root, 'host-b');
    cpSync(template.bare, bare, { recursive: true });
    cpSync(template.hostA, homeA, { recursive: true });
    cpSync(template.hostB, homeB, { recursive: true });

    allowRemoteForTests(bare);
    writeGitConfig(homeA, bare);
    writeGitConfig(homeB, bare);

    const wrapHost = (host: string, home: string): HostSide => {
      const app = path.join(home, 'repos/app');
      const within: HostSide['within'] = ({ cwd = home, env = {} }, work) =>
        inRun({ env: isolatedEnv(home, binDir, env), console: new Console(new Collected()), clock }, () => {
          const store = gitStore(ledgerPaths(home), { backgroundSync: false });
          try {
            return work({ paths: ledgerPaths(home), cwd, store });
          } finally {
            store.close?.();
          }
        });
      const sync = (): void => {
        within({}, ({ paths }) => syncLedgers(paths, () => {}, { daily: true, quiet: true }));
      };
      return { host, home, app, within, sync };
    };

    // Seed host records for this scenario's isolated checkout paths directly into the disposable bare remote
    // before the measured v1 workflow begins (so setup avoids extra sync round-trips while keeping every
    // measured v1 sync/push/pickup 100% real, including v1's pre-push hook).
    const cloneA = path.join(homeA, '.claude/ledger-data');
    const cloneB = path.join(homeB, '.claude/ledger-data');
    mkdirSync(path.join(cloneA, 'hosts'), { recursive: true });
    writeFileSync(
      path.join(cloneA, 'hosts/host-a.json'),
      `${JSON.stringify(
        {
          host: 'host-a',
          environment: 'env-a',
          claims: [],
          repos: { [REPO_KEY]: path.join(homeA, 'repos/app') },
          reposFolder: path.join(homeA, 'repos'),
          mailbox: SERVING_MAILBOX,
          writtenAt: FIXTURE_NOW,
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
    writeFileSync(
      path.join(cloneA, 'hosts/host-b.json'),
      `${JSON.stringify(
        {
          host: 'host-b',
          environment: 'env-b',
          claims: [],
          repos: { [REPO_KEY]: path.join(homeB, 'repos/app') },
          reposFolder: path.join(homeB, 'repos'),
          mailbox: SERVING_MAILBOX,
          writtenAt: FIXTURE_NOW,
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
    runGit(homeA, binDir, cloneA, ['add', 'hosts/host-a.json', 'hosts/host-b.json']);
    runGit(homeA, binDir, cloneA, ['commit', '--quiet', '--no-verify', '-m', 'seed scenario host records']);
    runGit(homeA, binDir, cloneA, ['push', '--quiet', '--no-verify', 'origin', 'main']);
    runGit(homeB, binDir, cloneB, ['fetch', '--quiet', 'origin', 'main']);
    runGit(homeB, binDir, cloneB, ['reset', '--quiet', '--hard', 'origin/main']);

    const a = wrapHost('host-a', homeA);
    const b = wrapHost('host-b', homeB);

    const readRemoteResult = (id: string): MailboxResult | undefined => {
      const shown = spawnSync(GIT_BIN, ['--git-dir', bare, 'show', `main:results/host-b/${id}.json`], {
        env: isolatedEnv(template.seedHome, binDir),
        encoding: 'utf8',
      });
      if (shown.status !== 0) return undefined;
      const parsed = parseResult(shown.stdout);
      if ('problem' in parsed) throw new Error(`Unreadable remote result: ${parsed.problem}`);
      return parsed;
    };

    return fn({ root, binDir, bare, clock, a, b, readRemoteResult });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Individual real v1 workflow scenarios
// ---------------------------------------------------------------------------

function measureScenario(
  run: () => Omit<CapturedWorkflowOutcome, 'durationMs'>,
): CapturedWorkflowOutcome {
  const started = performance.now();
  const outcome = run();
  return {
    ...outcome,
    durationMs: Number((performance.now() - started).toFixed(3)),
  };
}

function runLocalNewTaskStartAndArrive(): CapturedWorkflowOutcome {
  return withLocalFixture({}, ({ root, app, inside }) =>
    measureScenario(() => {
      const slug = 'b1-local-ok';
      const calls = zeroCalls();
      const t3 = createFakeStartT3(calls);
      const started = inside({}, (context) =>
        startTask(
          context,
          { new: { slug, repo: REPO_KEY, goal: 'Exercise real v1 local start and arrival.' } },
          { session: 'session-caller' },
          t3,
        ),
      );
      if (started.status !== 'started') {
        throw new Error(`Expected started, got ${JSON.stringify(started)}`);
      }
      const arrived = inside({ cwd: app }, (context) =>
        arriveTask(context, `${slug}@${REPO_KEY}`, { start: started.start }, { session: 'session-worker' }),
      );
      if (arrived.status !== 'arrived') {
        throw new Error(`Expected arrived, got ${JSON.stringify(arrived)}`);
      }
      const worktreeCreated = arrived.worktree !== undefined && existsSync(arrived.worktree);
      const store = inside({}, ({ store: s }) => snapshotStore(s, slug, { worktreeCreated }));
      return {
        scenarioId: 'local-new-task-start-and-arrive',
        category: 'successful-start',
        description: 'Creates a new backlog task, reserves and launches a local thread, and arrives in a real git worktree.',
        v1Modules: ['tools/ledger/start-task.ts', 'tools/ledger/start-reservation.ts', 'tools/ledger/file-store.ts'],
        outcomeStatus: `${started.status}->${arrived.status}`,
        detail: normalizeDetail(`thread ${started.thread} arrived in worktree`, root),
        externalCalls: calls,
        store,
        metrics: {
          arrivals: 1,
          threadsLaunched: calls.startThread,
          duplicateThread: calls.startThread > 1,
          strandedState: false,
          manualRepairRequired: false,
          observedGaps: [],
        },
      };
    }),
  );
}

function runLocalInPlaceStart(): CapturedWorkflowOutcome {
  return withLocalFixture({}, ({ app, inside }) =>
    measureScenario(() => {
      const slug = 'b1-local-inplace';
      const calls = zeroCalls();
      const t3 = createFakeStartT3(calls);
      const started = inside({ cwd: app }, (context) =>
        startTask(
          context,
          { new: { slug, repo: REPO_KEY, goal: 'Exercise real v1 in-place start inside checkout.' } },
          { session: 'session-inplace' },
          t3,
        ),
      );
      if (started.status !== 'in-place') {
        throw new Error(`Expected in-place, got ${JSON.stringify(started)}`);
      }
      const worktreeCreated = started.worktree !== undefined && existsSync(started.worktree);
      const store = inside({}, ({ store: s }) => snapshotStore(s, slug, { worktreeCreated }));
      return {
        scenarioId: 'local-in-place-start',
        category: 'successful-start',
        description: 'Starts a new task in-place from inside its checkout without launching an extra T3 thread.',
        v1Modules: ['tools/ledger/start-task.ts', 'tools/ledger/start-reservation.ts', 'tools/ledger/file-store.ts'],
        outcomeStatus: started.status,
        externalCalls: calls,
        store,
        metrics: {
          arrivals: 1,
          threadsLaunched: calls.startThread,
          duplicateThread: false,
          strandedState: false,
          manualRepairRequired: false,
          observedGaps: [],
        },
      };
    }),
  );
}

function runRefusedStartAlreadyClaimed(): CapturedWorkflowOutcome {
  return withLocalFixture({}, ({ root, app, inside }) => {
    const slug = 'b1-claimed';
    const setupCalls = zeroCalls();
    const setupT3 = createFakeStartT3(setupCalls);
    // Seed an active task claimed by another session before timing the refused start.
    inside({ cwd: app }, (context) => {
      const started = startTask(
        context,
        { new: { slug, repo: REPO_KEY, goal: 'Already active task.' } },
        { session: 'session-owner' },
        setupT3,
      );
      if (started.status !== 'in-place') throw new Error(`Setup failed: ${JSON.stringify(started)}`);
      const task = findTasks(context.store).find((each) => each.slug === slug);
      if (task === undefined) throw new Error('Setup failed: missing active task');
      claimLedger(context, task, 'session-owner', { takeOver: false });
    });
    return measureScenario(() => {
      const calls = zeroCalls();
      const t3 = createFakeStartT3(calls);
      const refused = inside({}, (context) =>
        startTask(context, { name: `${slug}@${REPO_KEY}` }, { session: 'session-intruder' }, t3),
      );
      const store = inside({}, ({ store: s }) => snapshotStore(s, slug, { worktreeCreated: true }));
      return {
        scenarioId: 'refused-start-already-claimed',
        category: 'refused-start',
        description: 'Refuses starting a task held by another live session without opening a thread or overwriting the claim.',
        v1Modules: ['tools/ledger/start-task.ts', 'tools/ledger/claims.ts'],
        outcomeStatus: refused.status,
        detail: normalizeDetail(refused.status === 'refused' ? refused.reason : undefined, root),
        externalCalls: calls,
        store,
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
  });
}

function runRefusedStartLocalRuntimeMode(): CapturedWorkflowOutcome {
  return withLocalFixture({}, ({ root, inside }) =>
    measureScenario(() => {
      const slug = 'b1-local-mode';
      const calls = zeroCalls();
      const t3 = createFakeStartT3(calls);
      const refused = inside({}, (context) =>
        startTask(
          context,
          { new: { slug, repo: REPO_KEY, goal: 'Request runtimeMode locally.' } },
          { session: 'session-caller', runtimeMode: 'auto-accept-edits' },
          t3,
        ),
      );
      const store = inside({}, ({ store: s }) => snapshotStore(s, slug));
      return {
        scenarioId: 'refused-start-local-runtime-mode',
        category: 'refused-start',
        description: 'Refuses local start with runtimeMode because v1 CLI t3 thread start cannot enforce runtimeMode.',
        v1Modules: ['tools/ledger/start-task.ts'],
        outcomeStatus: refused.status,
        detail: normalizeDetail(refused.status === 'refused' ? refused.reason : undefined, root),
        externalCalls: calls,
        store,
        metrics: {
          arrivals: 0,
          threadsLaunched: calls.startThread,
          duplicateThread: false,
          strandedState: false,
          manualRepairRequired: false,
          observedGaps: ['local-runtime-mode-unsupported-by-cli-start'],
        },
      };
    }),
  );
}

function runRefusedStartInvalidAccountPoolBacklogGap(): CapturedWorkflowOutcome {
  return withLocalFixture(
    {
      settings: {
        dispatch: {
          auto: true,
          model: 'claude-opus-5-5',
          provider: 'claudeAgent',
          hosts: { 'host-local': { runtimeMode: 'auto-accept-edits', capacity: 4 } },
          accounts: { pool: ['dup-acct', 'dup-acct'] },
        },
      },
    },
    ({ root, inside }) =>
      measureScenario(() => {
        const slug = 'b1-bad-pool';
        const calls = zeroCalls();
        const t3 = createFakeStartT3(calls);
        let thrownMessage: string | undefined;
        try {
          inside({}, (context) =>
            startTask(
              context,
              { new: { slug, repo: REPO_KEY, goal: 'Expose v1 backlog gap on invalid account pool.' } },
              { session: 'session-caller' },
              t3,
            ),
          );
        } catch (error) {
          thrownMessage = error instanceof Error ? error.message : String(error);
        }
        const store = inside({}, ({ store: s }) => snapshotStore(s, slug));
        const strandedBacklog = store.backlogSlugs.includes(slug);
        return {
          scenarioId: 'refused-start-invalid-account-pool-backlog-gap',
          category: 'refused-start',
          description: 'Invalid dispatch.accounts.pool throws during startTask after createBacklogTask already persisted the backlog task (known LLP 0009 v1 gap).',
          v1Modules: ['tools/ledger/start-task.ts', 'tools/ledger/accounts.ts', 'tools/ledger/settings.ts'],
          outcomeStatus: thrownMessage !== undefined ? 'thrown' : 'unexpected-success',
          detail: normalizeDetail(thrownMessage, root),
          externalCalls: calls,
          store,
          metrics: {
            arrivals: 0,
            threadsLaunched: calls.startThread,
            duplicateThread: false,
            strandedState: strandedBacklog,
            manualRepairRequired: strandedBacklog,
            observedGaps: strandedBacklog ? ['new-task-persisted-before-account-settings-validation'] : [],
          },
        };
      }),
  );
}

function runRefusedStartNoT3OutsideCheckout(): CapturedWorkflowOutcome {
  return withLocalFixture({ t3: false }, ({ root, inside }) =>
    measureScenario(() => {
      const slug = 'b1-no-t3';
      const calls = zeroCalls();
      const t3 = createFakeStartT3(calls);
      const refused = inside({}, (context) =>
        startTask(
          context,
          { new: { slug, repo: REPO_KEY, goal: 'Start outside checkout with no T3 installed.' } },
          { session: 'session-caller' },
          t3,
        ),
      );
      const store = inside({}, ({ store: s }) => snapshotStore(s, slug));
      return {
        scenarioId: 'refused-start-no-t3-outside-checkout',
        category: 'refused-start',
        description: 'Refuses starting outside checkout when no T3 environment is present, writing no backlog task or reservation.',
        v1Modules: ['tools/ledger/start-task.ts', 'tools/ledger/claims.ts'],
        outcomeStatus: refused.status,
        detail: normalizeDetail(refused.status === 'refused' ? refused.reason : undefined, root),
        externalCalls: calls,
        store,
        metrics: {
          arrivals: 0,
          threadsLaunched: calls.startThread,
          duplicateThread: false,
          strandedState: false,
          manualRepairRequired: false,
          observedGaps: [],
        },
      };
    }),
  );
}

function runRemoteMailboxStartPickupReportArrive(template: TwoHostTemplate): CapturedWorkflowOutcome {
  return withTwoHostFixture(template, ({ root, clock, a, b, readRemoteResult }) =>
    measureScenario(() => {
      const slug = 'remote-fix';
      const calls = zeroCalls();
      const t3A = createFakeStartT3(calls);
      const pickupB = createFakePickupT3(calls);
      const sendA = createFakeSendT3(calls);

      const requested = a.within(
        { env: { CLAUDE_CODE_SESSION_ID: 'session-a', T3CODE_THREAD_ID: 'thread-a' } },
        (context) => startTask(context, { name: `${slug}@${REPO_KEY}` }, { on: 'host-b' }, t3A),
      );
      if (requested.status !== 'requested') {
        throw new Error(`Expected requested, got ${JSON.stringify(requested)}`);
      }
      b.sync();
      const firstPickup = b.within({}, (context) => pickUpStarts(context, { t3: pickupB.t3 }));
      if (!Array.isArray(firstPickup) || firstPickup.length !== 1) {
        throw new Error(`Expected 1 picked start, got ${JSON.stringify(firstPickup)}`);
      }
      // Second pickup must be a no-op (no duplicate launch, no lookup).
      b.within({}, (context) => pickUpStarts(context, { t3: pickupB.t3 }));

      // Requester reports launched outcome and records thread on start block.
      a.sync();
      const reported = a.within({}, (context) => reportRequests(context, clock.now(), { t3: sendA }));
      a.sync();
      b.sync();

      // Worker arrives in host-b checkout on the start id.
      const arrived = b.within({ cwd: b.app }, (context) =>
        arriveTask(context, `${slug}@${REPO_KEY}`, { start: requested.start }, { session: 'session-b' }),
      );
      if (arrived.status !== 'arrived') {
        throw new Error(`Expected arrived on host-b, got ${JSON.stringify(arrived)}`);
      }
      const remoteResult = readRemoteResult(requested.start);
      const logRead = withLaunchLog(b.home, requested.start, (log) => log.read());
      const attempts = logRead === 'busy' ? undefined : logRead.value.attempts.length;
      const worktreeCreated = arrived.worktree !== undefined && existsSync(arrived.worktree);
      const store = b.within({}, ({ store: s }) =>
        snapshotStore(s, slug, {
          worktreeCreated,
          mailboxResultState: remoteResult?.state,
          mailboxResultThread: remoteResult?.thread,
          launchLogAttempts: attempts,
        }),
      );

      return {
        scenarioId: 'remote-mailbox-start-pickup-report-arrive',
        category: 'successful-start',
        description: 'End-to-end two-host v1 mailbox start: startTask(--on), pickUpStarts, idempotent repeat pickup, reportRequests, and arriveTask.',
        v1Modules: [
          'tools/ledger/start-task.ts',
          'tools/ledger/start-request.ts',
          'tools/ledger/mailbox-pickup.ts',
          'tools/ledger/mailbox-report.ts',
          'tools/ledger/git-store.ts',
        ],
        outcomeStatus: `${requested.status}->${remoteResult?.state ?? 'missing'}->${arrived.status}`,
        detail: normalizeDetail(`report lines: ${reported.length}`, root),
        externalCalls: calls,
        store,
        metrics: {
          arrivals: 1,
          threadsLaunched: calls.startThread,
          duplicateThread: calls.startThread > 1,
          strandedState: false,
          manualRepairRequired: false,
          observedGaps:
            calls.deliverMessage === 0
              ? ['unrecorded-requester-thread-report-falls-back-from-t3-delivery']
              : [],
        },
      };
    }),
  );
}

function runRemoteMailboxRefusedDeniedRoot(template: TwoHostTemplate): CapturedWorkflowOutcome {
  return withTwoHostFixture(template, ({ root, clock, a, b, readRemoteResult }) =>
    measureScenario(() => {
      const slug = 'remote-fix';
      const task: StartTask = { repo: REPO_KEY, slug };
      const calls = zeroCalls();
      const pickupB = createFakePickupT3(calls);

      const res = a.within({}, (context) => reserveStart(context, task, { host: 'host-b', caller: 'caller-a', inPlace: false }));
      if (res.kind !== 'reserved') throw new Error(`Expected reserved, got ${JSON.stringify(res)}`);
      const start = res.start;
      // Push a request naming host-a's checkout instead of host-b's checkout.
      const forged: StartRequest = {
        version: 1,
        kind: 'start',
        id: start.id,
        from: { host: 'host-a', thread: 'thread-a' },
        to: 'host-b',
        at: clock.now().toISOString(),
        deadline: start.expires,
        repo: REPO_KEY,
        root: a.app,
        message: startLine(slug, REPO_KEY, start.id),
      };
      const pushed = a.within({}, (context) => pushRequest(context, forged));
      if (pushed.kind !== 'pushed') throw new Error(`Expected pushed, got ${JSON.stringify(pushed)}`);
      b.sync();
      b.within({}, (context) => pickUpStarts(context, { t3: pickupB.t3 }));

      const remoteResult = readRemoteResult(start.id);
      const logRead = withLaunchLog(b.home, start.id, (log) => log.read());
      const attempts = logRead === 'busy' ? undefined : logRead.value.attempts.length;
      const store = b.within({}, ({ store: s }) =>
        snapshotStore(s, slug, {
          mailboxResultState: remoteResult?.state,
          mailboxResultCheck: remoteResult?.check,
          launchLogAttempts: attempts,
        }),
      );
      return {
        scenarioId: 'remote-mailbox-refused-denied-root',
        category: 'refused-start',
        description: 'Target mailbox pickup denies a start request whose checkout root does not match the target host record (check=root) with zero T3 calls.',
        v1Modules: ['tools/ledger/mailbox-pickup.ts', 'tools/ledger/mailbox-store.ts', 'tools/ledger/start-reservation.ts'],
        outcomeStatus: remoteResult?.state ?? 'missing',
        detail: normalizeDetail(remoteResult?.reason, root),
        externalCalls: calls,
        store,
        metrics: {
          arrivals: 0,
          threadsLaunched: calls.startThread,
          duplicateThread: false,
          strandedState: false,
          manualRepairRequired: false,
          observedGaps: [],
        },
      };
    }),
  );
}

function runRemoteMailboxRefusedExpiredReleasesReservation(template: TwoHostTemplate): CapturedWorkflowOutcome {
  return withTwoHostFixture(template, ({ root, clock, a, b, readRemoteResult }) =>
    measureScenario(() => {
      const slug = 'remote-fix';
      const task: StartTask = { repo: REPO_KEY, slug };
      const calls = zeroCalls();
      const pickupB = createFakePickupT3(calls);

      const res = a.within({}, (context) => reserveStart(context, task, { host: 'host-b', caller: 'caller-a', inPlace: false }));
      if (res.kind !== 'reserved') throw new Error(`Expected reserved, got ${JSON.stringify(res)}`);
      const start = res.start;
      const sent = a.within({}, (context) =>
        requestStart(context, {
          repo: REPO_KEY,
          start,
          to: 'host-b',
          message: startLine(slug, REPO_KEY, start.id),
          root: b.app,
          thread: 'thread-a',
          putBack: () => putBack(context, task, start, undefined),
        }),
      );
      if (sent.kind !== 'requested') throw new Error(`Expected requested, got ${JSON.stringify(sent)}`);
      b.sync();

      // Advance past the 2-minute claim margin (8.5 min of 10 min deadline elapsed).
      clock.advance(8.5 * MINUTE_MS);
      b.within({}, (context) => pickUpStarts(context, { t3: pickupB.t3 }));
      const remoteResult = readRemoteResult(start.id);
      a.sync();
      // Verify that target's expired result immediately releases the reservation for another caller.
      const nextReservation = a.within({}, (context) =>
        reserveStart(context, task, { host: 'host-b', caller: 'caller-b', inPlace: false }),
      );
      const releasedImmediately = nextReservation.kind === 'reserved' && nextReservation.start.id !== start.id;
      const store = a.within({}, ({ store: s }) =>
        snapshotStore(s, slug, {
          mailboxResultState: remoteResult?.state,
          launchLogAttempts: 0,
        }),
      );
      return {
        scenarioId: 'remote-mailbox-refused-expired-releases',
        category: 'refused-start',
        description: 'Late mailbox pickup inside the 2-minute claim margin writes expired with zero launches and immediately releases the reservation for a new caller.',
        v1Modules: ['tools/ledger/mailbox-pickup.ts', 'tools/ledger/start-reservation.ts', 'tools/ledger/start-request.ts'],
        outcomeStatus: releasedImmediately ? `${remoteResult?.state ?? 'missing'}->released` : 'held',
        detail: normalizeDetail(remoteResult?.reason, root),
        externalCalls: calls,
        store,
        metrics: {
          arrivals: 0,
          threadsLaunched: calls.startThread,
          duplicateThread: false,
          strandedState: !releasedImmediately,
          manualRepairRequired: !releasedImmediately,
          observedGaps: [],
        },
      };
    }),
  );
}

function runRemoteMailboxInterruptedCrashAfterLaunch(template: TwoHostTemplate): CapturedWorkflowOutcome {
  return withTwoHostFixture(template, ({ root, clock, a, b, readRemoteResult }) =>
    measureScenario(() => {
      const slug = 'remote-fix';
      const task: StartTask = { repo: REPO_KEY, slug };
      const calls = zeroCalls();
      const pickupB = createFakePickupT3(calls);

      const res = a.within({}, (context) => reserveStart(context, task, { host: 'host-b', caller: 'caller-a', inPlace: false }));
      if (res.kind !== 'reserved') throw new Error(`Expected reserved, got ${JSON.stringify(res)}`);
      const start = res.start;
      const sent = a.within({}, (context) =>
        requestStart(context, {
          repo: REPO_KEY,
          start,
          to: 'host-b',
          message: startLine(slug, REPO_KEY, start.id),
          root: b.app,
          thread: 'thread-a',
          putBack: () => putBack(context, task, start, undefined),
        }),
      );
      if (sent.kind !== 'requested') throw new Error(`Expected requested, got ${JSON.stringify(sent)}`);
      b.sync();

      // Simulate crash inside startThread right after thread-1 is created, before thread id is logged or pushed.
      pickupB.state.duringStart = () => {
        throw new Error('simulated pickup crash after startThread');
      };
      b.within({}, (context) => pickUpStarts(context, { t3: pickupB.t3 }));
      const midResult = readRemoteResult(start.id);
      if (midResult?.state !== 'launching') {
        throw new Error(`Expected launching claim after crash, got ${JSON.stringify(midResult)}`);
      }

      // Recover on next pickup: step-7 restart finds thread-1 via findStartThread without relaunching.
      pickupB.state.duringStart = undefined;
      b.within({}, (context) => pickUpStarts(context, { t3: pickupB.t3 }));
      clock.advance(3 * MINUTE_MS);
      b.within({}, (context) => pickUpStarts(context, { t3: pickupB.t3 }));

      const finalResult = readRemoteResult(start.id);
      const logRead = withLaunchLog(b.home, start.id, (log) => log.read());
      const attempts = logRead === 'busy' ? undefined : logRead.value.attempts.length;
      const store = b.within({}, ({ store: s }) =>
        snapshotStore(s, slug, {
          mailboxResultState: finalResult?.state,
          mailboxResultThread: finalResult?.thread,
          launchLogAttempts: attempts,
        }),
      );

      return {
        scenarioId: 'remote-mailbox-interrupted-crash-after-launch',
        category: 'interrupted-pickup',
        description: 'Crash after startThread leaves launching claim; subsequent pickup recovers thread-1 via findStartThread without launching a duplicate thread.',
        v1Modules: ['tools/ledger/mailbox-pickup.ts', 'tools/ledger/mailbox-local.ts', 'tools/ledger/mailbox-store.ts'],
        outcomeStatus: `${midResult.state}->${finalResult?.state ?? 'missing'}`,
        detail: normalizeDetail(`recovered ${finalResult?.thread ?? 'none'} after crash`, root),
        externalCalls: calls,
        store,
        metrics: {
          arrivals: 0,
          threadsLaunched: calls.startThread,
          duplicateThread: calls.startThread > 1,
          strandedState: finalResult?.state !== 'launched',
          manualRepairRequired: finalResult?.state !== 'launched',
          observedGaps: ['recovery-relies-on-marker-search-rather-than-adapter-correlation-id'],
        },
      };
    }),
  );
}

function runRemoteMailboxInterruptedCrashBeforeLaunchRelaunch(template: TwoHostTemplate): CapturedWorkflowOutcome {
  return withTwoHostFixture(template, ({ root, clock, a, b, readRemoteResult }) =>
    measureScenario(() => {
      const slug = 'remote-fix';
      const task: StartTask = { repo: REPO_KEY, slug };
      const calls = zeroCalls();
      const pickupB = createFakePickupT3(calls);

      const res = a.within({}, (context) => reserveStart(context, task, { host: 'host-b', caller: 'caller-a', inPlace: false }));
      if (res.kind !== 'reserved') throw new Error(`Expected reserved, got ${JSON.stringify(res)}`);
      const start = res.start;
      const message = startLine(slug, REPO_KEY, start.id);
      const sent = a.within({}, (context) =>
        requestStart(context, {
          repo: REPO_KEY,
          start,
          to: 'host-b',
          message,
          root: b.app,
          thread: 'thread-a',
          putBack: () => putBack(context, task, start, undefined),
        }),
      );
      if (sent.kind !== 'requested') throw new Error(`Expected requested, got ${JSON.stringify(sent)}`);
      b.sync();

      // Seed the exact state of a crash after recording attempt + landing launching claim, before startThread ran.
      const at = clock.now().toISOString();
      const logged = withLaunchLog(b.home, start.id, (log) => {
        log.recordAttempt(at, { root: b.app, messageSha256: messageSha256(message) });
      });
      if (logged === 'busy') throw new Error('Unexpected busy launch log');
      const claimed = b.within({}, (context) =>
        claim(context, { version: 1, id: start.id, kind: 'start', host: 'host-b', at, state: 'launching' }),
      );
      if (claimed.kind !== 'claimed') throw new Error(`Expected claimed, got ${JSON.stringify(claimed)}`);

      // Immediate pickup holds back launch for RELAUNCH_MS (2 minutes).
      b.within({}, (context) => pickUpStarts(context, { t3: pickupB.t3 }));
      const heldBackThreads = calls.startThread;

      // After 2-minute holdback, pickup relaunches once on the existing claim.
      clock.advance(2 * MINUTE_MS);
      b.within({}, (context) => pickUpStarts(context, { t3: pickupB.t3 }));
      b.within({}, (context) => pickUpStarts(context, { t3: pickupB.t3 }));

      const finalResult = readRemoteResult(start.id);
      const logRead = withLaunchLog(b.home, start.id, (log) => log.read());
      const attempts = logRead === 'busy' ? undefined : logRead.value.attempts.length;
      const store = b.within({}, ({ store: s }) =>
        snapshotStore(s, slug, {
          mailboxResultState: finalResult?.state,
          mailboxResultThread: finalResult?.thread,
          launchLogAttempts: attempts,
        }),
      );
      return {
        scenarioId: 'remote-mailbox-interrupted-crash-before-launch-relaunch',
        category: 'interrupted-pickup',
        description: 'Crash after claim before startThread holds back relaunch for 2 minutes (RELAUNCH_MS), then relaunches once on the existing claim.',
        v1Modules: ['tools/ledger/mailbox-pickup.ts', 'tools/ledger/mailbox-local.ts', 'tools/ledger/mailbox-store.ts'],
        outcomeStatus: heldBackThreads === 0 && finalResult?.state === 'launched' ? 'held-2m->launched' : 'unexpected',
        detail: normalizeDetail(`heldBackThreads=${heldBackThreads}, attempts=${attempts ?? 0}`, root),
        externalCalls: calls,
        store,
        metrics: {
          arrivals: 0,
          threadsLaunched: calls.startThread,
          duplicateThread: calls.startThread > 1,
          strandedState: finalResult?.state !== 'launched',
          manualRepairRequired: finalResult?.state !== 'launched',
          observedGaps: ['2-minute-relaunch-holdback-on-unlogged-claim'],
        },
      };
    }),
  );
}

function runRemoteMailboxInterruptedDeadlineUnknown(template: TwoHostTemplate): CapturedWorkflowOutcome {
  return withTwoHostFixture(template, ({ root, clock, a, b, readRemoteResult }) =>
    measureScenario(() => {
      const slug = 'remote-fix';
      const task: StartTask = { repo: REPO_KEY, slug };
      const calls = zeroCalls();
      const pickupB = createFakePickupT3(calls);

      const res = a.within({}, (context) => reserveStart(context, task, { host: 'host-b', caller: 'caller-a', inPlace: false }));
      if (res.kind !== 'reserved') throw new Error(`Expected reserved, got ${JSON.stringify(res)}`);
      const start: Start = res.start;
      const message = startLine(slug, REPO_KEY, start.id);
      const sent = a.within({}, (context) =>
        requestStart(context, {
          repo: REPO_KEY,
          start,
          to: 'host-b',
          message,
          root: b.app,
          thread: 'thread-a',
          putBack: () => putBack(context, task, start, undefined),
        }),
      );
      if (sent.kind !== 'requested') throw new Error(`Expected requested, got ${JSON.stringify(sent)}`);
      b.sync();

      // Crash after claim, then clock passes the 2-minute claim margin before recovery runs.
      const at = clock.now().toISOString();
      withLaunchLog(b.home, start.id, (log) => {
        log.recordAttempt(at, { root: b.app, messageSha256: messageSha256(message) });
      });
      b.within({}, (context) =>
        claim(context, { version: 1, id: start.id, kind: 'start', host: 'host-b', at, state: 'launching' }),
      );

      clock.advance(8.5 * MINUTE_MS);
      b.within({}, (context) => pickUpStarts(context, { t3: pickupB.t3 }));
      const finalResult = readRemoteResult(start.id);

      // Advance past original reservation expiry and confirm v1 keeps holding the task (stranded until manual check).
      a.sync();
      clock.advance(3 * MINUTE_MS);
      const stillHeldPastExpiry = a.within({}, (context) => {
        const stored = resultOf(context, 'host-b', start.id);
        const result = stored.kind === 'read' ? stored.result : undefined;
        return holdsTask(start, result, clock.now());
      });
      const logRead = withLaunchLog(b.home, start.id, (log) => log.read());
      const attempts = logRead === 'busy' ? undefined : logRead.value.attempts.length;
      const store = b.within({}, ({ store: s }) =>
        snapshotStore(s, slug, {
          mailboxResultState: finalResult?.state,
          launchLogAttempts: attempts,
        }),
      );

      return {
        scenarioId: 'remote-mailbox-interrupted-deadline-unknown',
        category: 'interrupted-pickup',
        description: 'Interrupted pickup that reaches the claim margin with no thread found writes terminal unknown and holds the reservation past expiry until manual check.',
        v1Modules: ['tools/ledger/mailbox-pickup.ts', 'tools/ledger/start-reservation.ts', 'tools/ledger/mailbox-store.ts'],
        outcomeStatus: finalResult?.state ?? 'missing',
        detail: normalizeDetail(finalResult?.reason, root),
        externalCalls: calls,
        store,
        metrics: {
          arrivals: 0,
          threadsLaunched: calls.startThread,
          duplicateThread: false,
          strandedState: stillHeldPastExpiry,
          manualRepairRequired: stillHeldPastExpiry,
          observedGaps: stillHeldPastExpiry
            ? ['unknown-pickup-holds-reservation-past-expiry-requiring-manual-check']
            : [],
        },
      };
    }),
  );
}

function summarizeWorkflows(scenarios: CapturedWorkflowOutcome[], started: number): WorkflowBaselineReport {
  return {
    baselineRevision: V1_BASELINE_REVISION,
    scenarioCount: scenarios.length,
    durationMs: Number((performance.now() - started).toFixed(3)),
    counts: {
      successfulStarts: scenarios.filter((s) => s.category === 'successful-start').length,
      refusedStarts: scenarios.filter((s) => s.category === 'refused-start').length,
      interruptedPickups: scenarios.filter((s) => s.category === 'interrupted-pickup').length,
      duplicateThreads: scenarios.filter((s) => s.metrics.duplicateThread).length,
      strandedOutcomes: scenarios.filter((s) => s.metrics.strandedState).length,
      manualRepairCases: scenarios.filter((s) => s.metrics.manualRepairRequired).length,
    },
    scenarios,
  };
}

/** Runs the fast local real-v1 workflow baseline scenarios against disposable fileStore + git repos. */
export function captureLocalWorkflowBaseline(): WorkflowBaselineReport {
  const started = performance.now();
  const scenarios: CapturedWorkflowOutcome[] = [
    runLocalNewTaskStartAndArrive(),
    runLocalInPlaceStart(),
    runRefusedStartAlreadyClaimed(),
    runRefusedStartLocalRuntimeMode(),
    runRefusedStartInvalidAccountPoolBacklogGap(),
    runRefusedStartNoT3OutsideCheckout(),
  ];
  return summarizeWorkflows(scenarios, started);
}

/** Runs the two-host real-v1 git mailbox workflow baseline scenarios against disposable bare git remotes. */
export function captureRemoteWorkflowBaseline(): WorkflowBaselineReport {
  const started = performance.now();
  const template = buildTwoHostTemplate();
  try {
    const scenarios: CapturedWorkflowOutcome[] = [
      runRemoteMailboxStartPickupReportArrive(template),
      runRemoteMailboxRefusedDeniedRoot(template),
      runRemoteMailboxRefusedExpiredReleasesReservation(template),
      runRemoteMailboxInterruptedCrashAfterLaunch(template),
      runRemoteMailboxInterruptedCrashBeforeLaunchRelaunch(template),
      runRemoteMailboxInterruptedDeadlineUnknown(template),
    ];
    return summarizeWorkflows(scenarios, started);
  } finally {
    rmSync(template.root, { recursive: true, force: true });
  }
}

/**
 * Runs the full B1 real-v1 workflow baseline suite against isolated disposable fixtures (no
 * production writes, no external T3/gh/Claude/Codex launches) and captures outcomes, store changes,
 * external calls, observed v1 gaps, and elapsed timings.
 */
export function captureWorkflowBaseline(): WorkflowBaselineReport {
  const started = performance.now();
  const local = captureLocalWorkflowBaseline();
  const remote = captureRemoteWorkflowBaseline();
  return summarizeWorkflows([...local.scenarios, ...remote.scenarios], started);
}
