// Disposable LLP 0011 O2 agent administration trial: instrumented v1 vs v2 two-child replays
// with parent restart after the first child finishes, scored via compareAdministration.
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { boardRows, buildBoards } from '../../tools/ledger/board.js';
import { runLedger } from '../../tools/ledger/cli.js';
import { parseLedger } from '../../tools/ledger/format.js';
import { parseRecord } from '../../tools/ledger/record.js';
import { repoKey } from '../../tools/ledger/repo-key.js';
import { hostLabel } from '../../tools/ledger/settings.js';
import { PlanningStore } from '../core/planning.js';
import type { Report } from '../core/progress.js';
import { ExecutionJournal, FixtureWitness } from '../execution/journal.js';
import { compareAdministration, type AdministrationRun } from './admin.js';
import { handoff } from './local.js';

type Action = NonNullable<AdministrationRun['actions']>[number];
export type AdminRole = Action['role'];
export type AdminCategory = Action['category'];
export interface RecordedAction { role: AdminRole; category: AdminCategory; detail: string; }
export interface ReplayDetails {
  run: AdministrationRun;
  trace: readonly RecordedAction[];
  resumedNextTask: string | null;
  boardDeliveries: readonly string[];
  duplicateBoardReports: number;
}
export interface O2AdminTrialReport {
  comparison: ReturnType<typeof compareAdministration>;
  v1: ReplayDetails;
  v2: ReplayDetails;
  canvasSearchReference: { kind: 'v2-reference-only'; establishesV1Baseline: false; source: 'v2/orchestration/demo.ts' };
}

const TEMPLATE_SOURCE = path.resolve(import.meta.dirname, '../../ledger.template.md');
const GIT_BIN = (() => {
  const probe = spawnSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' });
  const bin = probe.stdout.trim();
  if (probe.status !== 0 || !bin) throw new Error('git is required for disposable v1 replay');
  return bin;
})();

const LIVE_GAPS = [
  'No live operator session observed (operatorInterventions is unknown)',
  'No live T3 thread/agent turns observed (live polling, ad-hoc context re-reads and transport unmeasured)',
] as const;

function createRecorder() {
  const trace: RecordedAction[] = [];
  return {
    record: (role: AdminRole, category: AdminCategory, detail: string) => void trace.push({ role, category, detail }),
    trace,
    actions: (): readonly Action[] => trace.map(({ role, category }) => ({ role, category })),
  };
}

function makeIsolatedBinDir(root: string): string {
  const binDir = path.join(root, 'bin');
  mkdirSync(binDir, { recursive: true });
  symlinkSync(GIT_BIN, path.join(binDir, 'git'));
  for (const name of ['gh', 't3', 'claude', 'codex', 'open']) {
    const file = path.join(binDir, name);
    writeFileSync(file, `#!/bin/sh\necho "blocked external binary (${name})" >&2\nexit 127\n`, 'utf8');
    chmodSync(file, 0o755);
  }
  return binDir;
}

function v1Env(home: string, binDir: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    HOME: home, PATH: `${binDir}:/usr/bin:/bin`, NO_COLOR: '1', LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'), GIT_TERMINAL_PROMPT: '0',
    LEDGER_DISK_WARN_GB: '0', LEDGER_SCRATCH_ROOT: path.join(home, 'tmp-claude'),
    LEDGER_TEST_NO_BACKGROUND_CLEAN: '1', LEDGER_TEST_NO_BACKGROUND_SYNC: '1', LEDGER_ACTIVITY: 'off',
    ...extra,
  };
}

export async function replayV1AdminTrial(): Promise<ReplayDetails> {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'ledger-o2-v1-')));
  const home = path.join(root, 'home'), t3Home = path.join(root, 't3'), app = path.join(root, 'app');
  const binDir = makeIsolatedBinDir(root);
  const recorder = createRecorder();
  const host = hostLabel('o2-trial-host');
  const now = new Date('2026-12-17T09:00:00.000Z');
  const clock = { now: () => now, today: () => now.toISOString().slice(0, 10) };

  try {
    mkdirSync(path.join(home, '.claude'), { recursive: true });
    mkdirSync(path.join(t3Home, 'userdata'), { recursive: true });
    mkdirSync(app, { recursive: true });
    copyFileSync(TEMPLATE_SOURCE, path.join(home, '.claude', 'ledger.template.md'));
    writeFileSync(path.join(home, '.claude', 'ledger-settings.json'), JSON.stringify({ host, fleetParallel: 2 }), 'utf8');
    writeFileSync(path.join(t3Home, 'userdata', 'environment-id'), 'E1\n', 'utf8');
    writeFileSync(path.join(home, '.gitconfig'), '[user]\n\tname = O2 Trial\n\temail = o2@example.test\n[init]\n\tdefaultBranch = main\n', 'utf8');

    for (const args of [['init', '--quiet', '-b', 'main'], ['add', 'README.md'], ['commit', '--quiet', '--no-verify', '-m', 'init']]) {
      if (args[0] === 'add') writeFileSync(path.join(app, 'README.md'), '# o2 disposable fixture\n', 'utf8');
      const res = spawnSync(GIT_BIN, args, { cwd: app, env: v1Env(home, binDir), encoding: 'utf8' });
      if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
    }
    const key = repoKey(app);

    const exec = async (args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; stdin?: string } = {}) => {
      const res = await runLedger(args, { home, cwd: opts.cwd ?? app, env: v1Env(home, binDir, opts.env), stdin: opts.stdin ?? '', clock });
      if (res.code !== 0) throw new Error(`v1 ledger ${args.join(' ')} exited ${res.code}: ${res.stderr || res.stdout}`);
      return JSON.parse(res.stdout) as Record<string, unknown>;
    };

    // Pre-trial fixture setup (not counted).
    for (const args of [
      ['task', 'new', 'feature', '--goal', 'Ship two-child feature.', '--json'],
      ['task', 'new', 'child-one', '--goal', 'Deliver first child.', '--json'],
      ['task', 'new', 'child-two', '--goal', 'Deliver second child after child-one.', '--json'],
      ['notes', 'plan', 'add', 'Implement child-one', '--owner', 'worker', '--task', 'child-one', '--json'],
      ['notes', 'plan', 'add', 'Implement child-two', '--owner', 'worker', '--task', 'child-two', '--json'],
      ['tree', 'add', 'feature', 'child-one', '--json'],
      ['tree', 'add', 'feature', 'child-two', '--json'],
      ['tree', 'depends', 'child-two', 'child-one', '--json'],
    ]) await exec(args);

    const step = (role: AdminRole, category: AdminCategory, args: string[], opts?: { cwd?: string; env?: NodeJS.ProcessEnv; stdin?: string }) => {
      recorder.record(role, category, `ledger ${args.join(' ')}`);
      return exec(args, opts);
    };

    const runChild = async (role: 'child1' | 'child2', slug: string, parentThread: string, childThread: string) => {
      const from = `${parentThread}@E1`, target = `${slug}@${key}`;
      const pEnv = { T3CODE_THREAD_ID: parentThread, T3CODE_HOME: t3Home };
      const reserved = await step('parent', 'copy-id', ['task', 'reserve', target, '--host', host, '--from', from, '--json'], { env: pEnv });
      if (reserved.status !== 'reserved') throw new Error(`Expected reserved for ${slug}, got ${String(reserved.status)}`);
      await step('parent', 'copy-id', ['task', 'reserve', target, '--thread', childThread, '--from', from, '--json'], { env: pEnv });

      const started = await step(role, 'other-bookkeeping', ['go', slug, '--from', from, '--session', `S-${slug}`, '--json'], {
        env: { CLAUDE_CODE_SESSION_ID: `S-${slug}`, T3CODE_THREAD_ID: childThread, T3CODE_HOME: t3Home },
      });
      const worktree = String(started.worktree);
      const evidenceRel = '.claude/evidence/step-1.txt';
      const evidenceFile = path.join(worktree, evidenceRel);
      mkdirSync(path.dirname(evidenceFile), { recursive: true });
      writeFileSync(evidenceFile, `${slug} review evidence: focused checks passed\n`, 'utf8');
      recorder.record(role, 'implementation', `write ${slug} worktree artifact ${evidenceRel}`);

      const batch: { words: string[]; category: AdminCategory }[] = [
        { words: ['step', '1', '--status', 'done'], category: 'other-bookkeeping' },
        { words: ['report', '--step', '1', '--file', evidenceRel], category: 'other-bookkeeping' },
        { words: ['report', '--parent', `${slug} delivered; evidence at ${evidenceRel}`], category: 'duplicate-status' },
        { words: ['next', 'Ready for parent review'], category: 'other-bookkeeping' },
      ];
      for (const item of batch) recorder.record(role, item.category, `ledger notes batch: ${item.words.join(' ')}`);
      await exec(['notes', 'batch', '--json'], { cwd: worktree, stdin: JSON.stringify(batch.map((i) => i.words)) });
      await step(role, 'other-bookkeeping', ['task', 'done', slug, '--json'], { cwd: worktree });
      return evidenceFile;
    };

    const p1 = { T3CODE_THREAD_ID: 'T-parent-1', T3CODE_HOME: t3Home };
    const p2 = { T3CODE_THREAD_ID: 'T-parent-2', T3CODE_HOME: t3Home };
    const firstTree = await step('parent', 'find-ready', ['tree', 'run', 'feature', '--json'], { env: p1 });
    if ((firstTree.start as { slug: string }[]).map((s) => s.slug).join(',') !== 'child-one') {
      throw new Error('Expected child-one ready before child-two');
    }
    const evidence1 = await runChild('child1', 'child-one', 'T-parent-1', 'T-child-1');

    // Parent restart after child-one finishes: fresh parent thread T-parent-2 reopens from disk.
    const parentBeforeRestart = parseLedger(String((await exec(['show', 'feature', '--no-pr-check', '--json'])).text));
    const resumedParentDoc = await step('parent', 'rebuild-context', ['show', 'feature', '--no-pr-check', '--json'], { env: p2 });
    const childOneReview = await step('parent', 'review', ['show', 'child-one', '--no-pr-check', '--json'], { env: p2 });
    const resumedTree = await step('parent', 'find-ready', ['tree', 'run', 'feature', '--json'], { env: p2 });
    const resumedNextTask = (resumedTree.start as { slug: string }[])[0]?.slug ?? null;
    const childTwoContext = await step('parent', 'rebuild-context', ['show', 'child-two', '--no-pr-check', '--json'], { env: p2 });

    const evidence2 = await runChild('child2', 'child-two', 'T-parent-2', 'T-child-2');
    const childTwoReview = await step('parent', 'review', ['show', 'child-two', '--no-pr-check', '--json'], { env: p2 });

    // Read-only harness verification against disk store & v1 board builder.
    const parentAfterRestart = parseLedger(String((await exec(['show', 'feature', '--no-pr-check', '--json'])).text));
    const rec1 = parseRecord(String(childOneReview.text)), rec2 = parseRecord(String(childTwoReview.text));
    const listed = await exec(['list', '--archived', '--json', '--no-pr-check']);
    const board = buildBoards({ tasks: boardRows(listed.tasks as unknown[]), repos: { [key]: { defaultBranch: 'main' } }, thisHost: host })[key];
    const childRows = board ? board.tasks.filter((t) => t.slug === 'child-one' || t.slug === 'child-two') : [];
    const boardDeliveries = childRows
      .filter((t) => t.status === 'done' && t.column === 'retired' && t.parent?.slug === 'feature')
      .map((t) => t.slug).sort();
    const duplicateBoardReports =
      (childRows.length - new Set(childRows.map((t) => t.slug)).size) +
      Math.max(0, rec1.stepReports.length - 1) + Math.max(0, rec2.stepReports.length - 1) +
      Math.max(0, rec1.report.length - 1) + Math.max(0, rec2.report.length - 1);

    return {
      run: {
        actions: recorder.actions(),
        operatorInterventions: null,
        outcomes: {
          completed: boardDeliveries.length === 2,
          restartedAfterFirstChild: parentBeforeRestart.location.thread === 'T-parent-1' && parentAfterRestart.location.thread === 'T-parent-2',
          resumedWithNextTaskAndContext:
            resumedNextTask === 'child-two' &&
            parseLedger(String(resumedParentDoc.text)).goal.includes('two-child feature') &&
            parseLedger(String(childTwoContext.text)).goal.includes('second child') &&
            rec1.report.join(' ').includes('child-one delivered'),
          bothDeliveriesOnBoard: boardDeliveries.join(',') === 'child-one,child-two',
          noDuplicateReports: duplicateBoardReports === 0,
          reviewEvidencePreserved:
            existsSync(evidence1) && existsSync(evidence2) &&
            rec1.stepReports.some((e) => e.text.includes('.claude/evidence/step-1.txt')) &&
            rec2.stepReports.some((e) => e.text.includes('.claude/evidence/step-1.txt')) &&
            rec1.report.some((l) => l.includes('child-one delivered')) &&
            rec2.report.some((l) => l.includes('child-two delivered')),
        },
        missing: [...LIVE_GAPS],
      },
      trace: recorder.trace,
      resumedNextTask,
      boardDeliveries,
      duplicateBoardReports,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export function replayV2AdminTrial(): ReplayDetails {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'ledger-o2-v2-')));
  const planPath = path.join(root, 'plan.sqlite'), runDir = path.join(root, 'run'), spaceId = 'o2-trial';
  const recorder = createRecorder();
  let store: PlanningStore | null = null;

  const makeBoard = (current: PlanningStore) => {
    const history = (card: string) => current.view(spaceId)!.entries.find((e) => e.item.id === card)?.updates ?? [];
    return {
      history,
      board: {
        revision: (card: string) => history(card)[0]?.revision ?? 0,
        report: (update: Omit<Report, 'spaceId'>) => current.report({ ...update, spaceId }),
      },
    };
  };

  try {
    // Pre-trial fixture setup (not counted).
    store = PlanningStore.create(planPath);
    store.apply({ action: 'create-space', operation: 'op-space', spaceId, title: 'O2 admin trial' });
    store.createAndPlace({ action: 'create', operation: 'op-parent', id: 'feature', kind: 'task', title: 'Ship two-child feature.' }, spaceId, 'op-place-parent');
    store.apply({ action: 'create-row', operation: 'op-row-1', parentId: 'feature', rowId: 'r1', revision: 0, title: 'Deliver first child.' });
    store.promoteAndPlace({ action: 'promote-row', operation: 'op-child-1', parentId: 'feature', rowId: 'r1', revision: 1, childId: 'child-one' }, spaceId, 'op-place-1');
    store.apply({ action: 'create-row', operation: 'op-row-2', parentId: 'feature', rowId: 'r2', revision: 0, title: 'Deliver second child after child-one.' });
    store.promoteAndPlace({ action: 'promote-row', operation: 'op-child-2', parentId: 'feature', rowId: 'r2', revision: 1, childId: 'child-two' }, spaceId, 'op-place-2');
    store.apply({ action: 'add-dependency', operation: 'op-dep', taskId: 'child-two', dependsOn: 'child-one', revision: 0 });

    const jobs = [
      { worker: 'child1', card: 'child-one', after: [] as string[] },
      { worker: 'child2', card: 'child-two', after: ['child1'] },
    ];
    let current = makeBoard(store);
    const runHandoff = (role: AdminRole, category: AdminCategory, action: Parameters<typeof handoff>[2], worker = '') => {
      recorder.record(role, category, `handoff ${action}${worker ? ` ${worker}` : ''}`);
      return handoff(runDir, current.board, action, worker, action === 'init' ? jobs : []);
    };

    const initial = runHandoff('parent', 'other-bookkeeping', 'init');
    if (initial.find((i) => i.worker === 'child2')?.state !== 'registered') throw new Error('Expected child2 waiting on child1');
    runHandoff('child1', 'other-bookkeeping', 'claim', 'child1');
    recorder.record('child1', 'implementation', 'child-one local implementation');
    runHandoff('child1', 'other-bookkeeping', 'review', 'child1');
    recorder.record('parent', 'review', 'parent substantive review of child-one');
    const afterChild1 = runHandoff('parent', 'other-bookkeeping', 'verify', 'child1');

    // Parent restart after child-one finishes: close disk PlanningStore and reopen both stores from disk.
    const oldStore = store;
    oldStore.close();
    store = PlanningStore.open(planPath);
    current = makeBoard(store);
    const restartedAfterFirstChild =
      store !== oldStore &&
      afterChild1.find((i) => i.worker === 'child1')?.state === 'finished' &&
      afterChild1.find((i) => i.worker === 'child2')?.state === 'queued';

    const resumedNextTask = runHandoff('parent', 'find-ready', 'sync').find((i) => i.state === 'queued')?.card ?? null;
    recorder.record('parent', 'rebuild-context', 'ExecutionJournal.status(child2)');
    const execDb = new DatabaseSync(path.join(runDir, 'execution'));
    let resumedContextOk = false;
    try {
      const op2 = ExecutionJournal.open(execDb, new FixtureWitness(path.join(runDir, 'witness'))).status('child2', 'parent');
      recorder.record('parent', 'rebuild-context', `store.view(${spaceId})`);
      const entries = store.view(spaceId)!.entries;
      const card1 = entries.find((e) => e.item.id === 'child-one');
      const card2 = entries.find((e) => e.item.id === 'child-two');
      resumedContextOk =
        op2.state === 'queued' && op2.start.task === 'child-two' && op2.start.repo === 'ledger' &&
        op2.schedule?.job.dependsOn.join(',') === 'child1' &&
        card2?.item.parentId === 'feature' && card2.dependencyIds?.includes('child-one') === true &&
        card1?.updates?.[0]?.stage === 'Verified';
    } finally {
      execDb.close();
    }

    runHandoff('child2', 'other-bookkeeping', 'claim', 'child2');
    recorder.record('child2', 'implementation', 'child-two local implementation');
    runHandoff('child2', 'other-bookkeeping', 'review', 'child2');
    recorder.record('parent', 'review', 'parent substantive review of child-two');
    runHandoff('parent', 'other-bookkeeping', 'verify', 'child2');

    // Read-only / replay verification: extra sync and disk reopen must not duplicate board updates.
    const finalStates = handoff(runDir, current.board, 'sync');
    store.close();
    store = PlanningStore.open(planPath);
    const finalBoard = makeBoard(store);
    let duplicateBoardReports = 0;
    const boardDeliveries: string[] = [];
    for (const card of ['child-one', 'child-two']) {
      const stages = finalBoard.history(card).map((u) => u.stage);
      if (stages.join(',') === 'Verified,Review,Working') boardDeliveries.push(card);
      duplicateBoardReports += stages.length - new Set(stages).size;
    }

    return {
      run: {
        actions: recorder.actions(),
        operatorInterventions: null,
        outcomes: {
          completed: finalStates.every((i) => i.state === 'finished'),
          restartedAfterFirstChild,
          resumedWithNextTaskAndContext: resumedNextTask === 'child-two' && resumedContextOk,
          bothDeliveriesOnBoard: boardDeliveries.join(',') === 'child-one,child-two',
          noDuplicateReports: duplicateBoardReports === 0,
          reviewEvidencePreserved: null,
        },
        missing: [
          ...LIVE_GAPS,
          'v2/orchestration/local.ts stores fixed review/verify markers only; external review evidence preservation is unverified',
        ],
      },
      trace: recorder.trace,
      resumedNextTask,
      boardDeliveries,
      duplicateBoardReports,
    };
  } finally {
    store?.close();
    rmSync(root, { recursive: true, force: true });
  }
}

export async function runO2AdminTrial(): Promise<O2AdminTrialReport> {
  const v1 = await replayV1AdminTrial();
  const v2 = replayV2AdminTrial();
  return {
    comparison: compareAdministration(v1.run, v2.run),
    v1,
    v2,
    canvasSearchReference: { kind: 'v2-reference-only', establishesV1Baseline: false, source: 'v2/orchestration/demo.ts' },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { comparison, canvasSearchReference } = await runO2AdminTrial();
  console.log(JSON.stringify({ verdict: comparison.verdict, v1: comparison.v1, v2: comparison.v2, canvasSearchReference }, null, 2));
}
