import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { REPO } from './helpers.js';
import { archivedTask, asCli, backlogTask, git, runInProcess, ledgerText, ok, putActive, repoKeyOf, runInProcessWith, spawn, THIS_HOST, writeLedgerFile } from './ledger-core-fixtures.js';
import { Failure } from '../tools/ledger/failure.js';
import { fileStore } from '../tools/ledger/file-store.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import { executeRetire, planRetire, readRetire } from '../tools/ledger/retire.js';
import { type Context } from '../tools/ledger/write.js';
import { addWorktree } from '../tools/ledger/git.js';
import { setup, realSetup, read, worktreeOf, archiveFolder, archiveList, today, stubGh, failed, needsOperator, retireCommand } from './ledger-core-retire-shared.js';

const buildRoot = (main: string): string => path.join(realpathSync(main), '.claude/worktrees/.build');

test('ledger retire refuses a parent with active children, names them, and --force retires it', async (t) => {
  const { h, app, addTask } = setup(t);
  const epic = addTask({ slug: 'epic', children: ['- a', '- b (started 2026-11-01)', '- done (retired 2026-11-02)'] });
  backlogTask(h, app, { slug: 'a', parent: 'epic' });
  addTask({ slug: 'b', parent: 'epic' });
  archivedTask(h, app, '2026-11-02', { slug: 'done', parent: 'epic' });
  needsOperator(await runInProcess(h, app, 'task', 'retire', 'epic'), /^epic has active children: a, b\. Retire them first, or pass --force\.$/m);
  assert.ok(existsSync(epic));
  assert.deepEqual(archiveList(h, app), ['2026-11-02-done.md']);
  ok(await runInProcess(h, app, 'task', 'retire', 'epic', '--force'));
  assert.equal(existsSync(worktreeOf(app, 'epic')), false);
});

test('ledger retire reads child status from disk: children archived with no (retired) mark do not block', async (t) => {
  const { h, app, addTask } = setup(t);
  addTask({ slug: 'epic', children: ['- a', '- b (started 2026-11-01)'] });
  archivedTask(h, app, '2026-11-03', { slug: 'a', parent: 'epic' });
  archivedTask(h, app, '2026-11-04', { slug: 'b', parent: 'epic' });
  ok(await runInProcess(h, app, 'task', 'retire', 'epic'));
  assert.equal(existsSync(worktreeOf(app, 'epic')), false);
});

test('ledger retire of a backlog parent with an active child is refused too', async (t) => {
  const { h, app, addTask } = setup(t);
  const file = backlogTask(h, app, { slug: 'epic', children: ['- part'] });
  addTask({ slug: 'part', parent: 'epic' });
  needsOperator(await runInProcess(h, app, 'task', 'retire', 'epic'), /^epic has active children: part\. Retire them first, or pass --force\.$/m);
  assert.ok(existsSync(file));
});

const HAND_BACK = 'Hand back to epic: continue it in its own session.';

test('ledger retire marks the child retired in its parent, copies its report, and with no parent thread hands back to the parent instead of finalizing it', async (t) => {
  const { h, app, addTask } = setup(t);
  const epic = addTask({ slug: 'epic', children: ['- part (started 2026-11-01)', '- other'] });
  addTask({ slug: 'part', parent: 'epic', report: ['PR #12 merged.', '# not a heading'] });
  archivedTask(h, app, '2026-11-02', { slug: 'other', parent: 'epic' });
  const stdout = ok(await runInProcess(h, app, 'task', 'retire', 'part'));
  const text = read(epic);
  assert.match(text, new RegExp(`^- part \\(retired ${today()}\\)$`, 'm'));
  assert.match(text, /^- other$/m);
  assert.match(text, /## Child reports\n### part\nPR #12 merged\.\n\\# not a heading\n/);
  assert.ok(stdout.split('\n').includes(HAND_BACK), stdout);
  assert.doesNotMatch(stdout, /Finalize|finalize|no active children left/);
});

test('ledger retire keeps a hand-written suffix when it marks the parent line, and hands back to the parent while a sibling is active too', async (t) => {
  const { h, app, addTask } = setup(t);
  const epic = addTask({ slug: 'epic', children: ['- part (started 2026-11-01; PR #12)', '- sibling'] });
  addTask({ slug: 'part', parent: 'epic' });
  backlogTask(h, app, { slug: 'sibling', parent: 'epic' });
  const stdout = ok(await runInProcess(h, app, 'task', 'retire', 'part'));
  assert.match(read(epic), new RegExp(`^- part \\(retired ${today()}; PR #12\\)$`, 'm'));
  assert.ok(stdout.split('\n').includes(HAND_BACK), stdout);
  assert.doesNotMatch(stdout, /Start |sibling/);
});

test('ledger retire marks a child retired in a parent in another repo, copies its report there, and hands back to it', async (t) => {
  const { h, app, addTask, addRepo } = setup(t);
  const lib = addRepo(path.join(h, 'repos/lib'));
  writeFileSync(path.join(lib, '.git/info/exclude'), '.claude/\n');
  const epic = addTask({ slug: 'epic', children: [`- part @ ${app}`] }, lib);
  addTask({ slug: 'part', parent: `epic @ ${lib}`, report: ['Done in app.'] });
  const stdout = ok(await runInProcess(h, app, 'task', 'retire', 'part'));
  const text = read(epic);
  assert.match(text, new RegExp(`^- part @ ${app.replaceAll('/', '\\/')} \\(retired ${today()}\\)$`, 'm'));
  assert.match(text, new RegExp(`### part@${app.replaceAll('/', '\\/')}\\nDone in app\\.`));
  assert.ok(stdout.split('\n').includes(HAND_BACK), stdout);
  assert.doesNotMatch(stdout, /Finalize|finalize|no active children left/);
});

/** The line that tells the agent to wake the parent's thread, which goes on with /ledger:go of the parent. */
const wakeLine = (thread: string, child: string, parent: string, environment?: string): string =>
  `Wake the thread of ${parent}: call t3_thread_send with threadId "${thread}", ${environment === undefined ? '' : `environmentId "${environment}", `}mode "queue" and message "Child ${child} of ${parent} was retired. Run /ledger:go ${parent}."`;

/** The parent signal of a child its parent's run started (LLP 0004 "Parent signal"), in the old form, whose parent is its parent line's. */
const STARTED_BY = '- started by: T-start@E-start';

// Until the wake is a message (retire-wake-messages), it goes only to the thread the parent records.
test('ledger retire of a child whose parent records no thread hands back to the parent, and wakes not the thread its started by names', async (t) => {
  const { h, app, addTask } = setup(t);
  addTask({ slug: 'epic', children: ['- part'] });
  withLocation(addTask({ slug: 'part', parent: 'epic' }), `- started by: ${repoKeyOf(app)}/epic T-start@E-start`);
  const stdout = ok(await runInProcess(h, app, 'task', 'retire', 'part'));
  assert.doesNotMatch(stdout, /t3_thread_send|T-start/);
  assert.ok(stdout.split('\n').includes(HAND_BACK), stdout);
});

test('ledger retire of a child with no started by wakes nothing, though its parent records a thread, and hands back to the parent', async (t) => {
  const { h, app, addTask } = setup(t);
  withLocation(addTask({ slug: 'epic', children: ['- part'] }), '- thread: T-loc', '- environment: E-loc');
  addTask({ slug: 'part', parent: 'epic' });
  const stdout = ok(await runInProcess(h, app, 'task', 'retire', 'part'));
  assert.doesNotMatch(stdout, /t3_thread_send|T-loc/);
  assert.ok(stdout.split('\n').includes(HAND_BACK), stdout);
});

test('ledger retire of a child whose started by names another parent wakes nothing and hands back to the parent', async (t) => {
  const { h, app, addTask } = setup(t);
  withLocation(addTask({ slug: 'epic', children: ['- part'] }), '- thread: T-loc', '- environment: E-loc');
  withLocation(addTask({ slug: 'part', parent: 'epic' }), `- started by: ${repoKeyOf(app)}/umbrella T-start@E-start`);
  const stdout = ok(await runInProcess(h, app, 'task', 'retire', 'part'));
  assert.doesNotMatch(stdout, /t3_thread_send|T-loc|T-start/);
  assert.ok(stdout.split('\n').includes(HAND_BACK), stdout);
});

test('ledger retire of a child wakes the thread its parent Location names, with its environment, and tells it to run /ledger:go of the parent', async (t) => {
  const { h, app, addTask } = setup(t);
  const epic = addTask({ slug: 'epic', children: ['- part', '- sibling'] });
  withLocation(addTask({ slug: 'part', parent: 'epic' }), STARTED_BY);
  backlogTask(h, app, { slug: 'sibling', parent: 'epic' });
  withLocation(epic, '- thread: T-loc', '- environment: E-loc');
  ok(await runInProcess(h, app, 'notes', 'note', '--task', 'epic', 'fleet thread T-fleet'));
  const stdout = ok(await runInProcess(h, app, 'task', 'retire', 'part'));
  assert.ok(stdout.split('\n').includes(wakeLine('T-loc', 'part', 'epic', 'E-loc')), stdout);
  assert.doesNotMatch(stdout, /T-fleet|Hand back|Finalize|\/ledger-t3:fleet|Continue epic from its ledger/);
});

/** A child `part` of `epic`, which is active on another machine: this machine has only a read-only copy of its ledger. */
function remoteParent(t: TestContext, ...bullets: string[]) {
  const { h, app, addTask } = setup(t);
  const parent = ledgerText({ slug: 'epic', main: app, worktree: worktreeOf(app, 'epic'), children: ['- part'] });
  const epic = putActive(h, app, 'epic', parent.replace('- design refs: none', ['- design refs: none', '- host: other-mac', ...bullets].join('\n')));
  const part = addTask({ slug: 'part', parent: 'epic', report: ['Done.'] });
  return { h, app, epic, part };
}

test('ledger retire of a child whose parent is active on another machine still wakes the parent thread, and says to mark it there', async (t) => {
  const { h, app, epic, part } = remoteParent(t, '- thread: T-far', '- environment: E-far');
  withLocation(part, STARTED_BY);
  const before = read(epic);
  const ran = await runInProcess(h, app, 'task', 'retire', 'part');
  const stdout = ok(ran);
  assert.ok(stdout.split('\n').includes(wakeLine('T-far', 'part', 'epic', 'E-far')), stdout);
  assert.match(ran.stderr, /the parent epic is active on other-mac, and this machine has only a read-only copy of its ledger, so no ## Children line is marked and the report is not copied\. Do both there\./);
  assert.equal(read(epic), before);
  assert.equal(existsSync(worktreeOf(app, 'part')), false);
});

test('ledger retire of a child whose parent on another machine names no thread hands back to the parent', async (t) => {
  const { h, app } = remoteParent(t);
  const stdout = ok(await runInProcess(h, app, 'task', 'retire', 'part'));
  assert.ok(stdout.split('\n').includes(HAND_BACK), stdout);
  assert.doesNotMatch(stdout, /t3_thread_send|Finalize/);
});

/** A child `part` of the active task `epic`, which has the backlog child `sibling` too and records `bullets` under ## Location. */
function childOfEpic(t: TestContext, ...bullets: string[]) {
  const { h, app, addTask } = setup(t);
  withLocation(addTask({ slug: 'epic', children: ['- part', '- sibling'] }), ...bullets);
  const part = addTask({ slug: 'part', parent: 'epic' });
  backlogTask(h, app, { slug: 'sibling', parent: 'epic' });
  return { h, app, part };
}

test('ledger retire of a child whose parent records its thread only in a fleet thread note wakes nothing and hands back to the parent', async (t) => {
  const { h, app } = childOfEpic(t);
  ok(await runInProcess(h, app, 'notes', 'note', '--task', 'epic', 'fleet thread T-1 environment E-1'));
  const stdout = ok(await runInProcess(h, app, 'task', 'retire', 'part'));
  assert.doesNotMatch(stdout, /t3_thread_send|T-1/);
  assert.ok(stdout.split('\n').includes(HAND_BACK), stdout);
});

test('ledger retire of a child whose parent records no thread wakes nothing and hands back to the parent', async (t) => {
  const { h, app } = childOfEpic(t);
  const stdout = ok(await runInProcess(h, app, 'task', 'retire', 'part'));
  assert.doesNotMatch(stdout, /t3_thread_send|fleet/);
  assert.ok(stdout.split('\n').includes(HAND_BACK), stdout);
});

test("ledger retire run in the parent's own thread wakes nothing", async (t) => {
  const { h, app, part } = childOfEpic(t, '- thread: T-1');
  withLocation(part, STARTED_BY);
  const stdout = ok(await runInProcessWith(h, app, { env: { T3CODE_THREAD_ID: 'T-1' } }, 'task', 'retire', 'part'));
  assert.doesNotMatch(stdout, /t3_thread_send|Hand back/);
  assert.equal(existsSync(worktreeOf(app, 'part')), false);
});

test('ledger task abandon of a child and ledger retire --dry-run wake no parent thread', async (t) => {
  const { h, app, part } = childOfEpic(t, '- thread: T-1');
  withLocation(part, STARTED_BY);
  assert.doesNotMatch(ok(await runInProcess(h, app, 'task', 'retire', 'part', '--dry-run')), /t3_thread_send/);
  const abandoned = await runInProcess(h, app, 'task', 'abandon', 'part', '--reason', 'not needed');
  assert.equal(abandoned.status, 0, abandoned.stderr);
  assert.doesNotMatch(abandoned.stdout + abandoned.stderr, /t3_thread_send/);
  assert.equal(existsSync(worktreeOf(app, 'part')), false);
});

test('ledger task abandon of a child hands back to the parent, with or without a parent thread, and wakes nothing', async (t) => {
  for (const bullets of [[], ['- thread: T-loc', '- environment: E-loc']]) {
    const { h, app, addTask } = setup(t);
    withLocation(addTask({ slug: 'epic', children: ['- part'] }), ...bullets);
    withLocation(addTask({ slug: 'part', parent: 'epic' }), STARTED_BY);
    const abandoned = await runInProcess(h, app, 'task', 'abandon', 'part', '--reason', 'not needed');
    assert.equal(abandoned.status, 0, abandoned.stderr);
    assert.ok(abandoned.stdout.split('\n').includes(HAND_BACK), abandoned.stdout);
    assert.doesNotMatch(abandoned.stdout + abandoned.stderr, /t3_thread_send|T-loc/);
  }
});

test('ledger task abandon --dry-run of a child shows the hand-back line it would print', async (t) => {
  const { h, app, part } = childOfEpic(t, '- thread: T-1');
  withLocation(part, STARTED_BY);
  const stdout = ok(await runInProcess(h, app, 'task', 'abandon', 'part', '--reason', 'not needed', '--dry-run'));
  assert.ok(stdout.split('\n').includes(`Then it prints: ${HAND_BACK}`), stdout);
  assert.doesNotMatch(stdout, /t3_thread_send/);
});

test('ledger retire of a child whose parent has no live ledger warns, and still hands back to the parent', async (t) => {
  const { h, app, addTask } = setup(t);
  addTask({ slug: 'part', parent: 'epic' });
  const ran = await runInProcess(h, app, 'task', 'retire', 'part');
  assert.ok(ok(ran).split('\n').includes(HAND_BACK), ran.stdout);
  assert.match(ran.stderr, /the parent epic has no live ledger, so no ## Children line is marked and the report is not copied\./);
});

test('ledger retire of a child whose parent has two live ledgers warns, and still wakes the thread of the parent', async (t) => {
  const { h, app, addTask } = setup(t);
  withLocation(addTask({ slug: 'epic', children: ['- part'] }), '- thread: T-loc');
  withLocation(putActive(h, app, 'epic-copy', ledgerText({ slug: 'epic', worktree: worktreeOf(app, 'epic-copy'), children: ['- part'] })), '- thread: T-loc');
  withLocation(addTask({ slug: 'part', parent: 'epic' }), STARTED_BY);
  const ran = await runInProcess(h, app, 'task', 'retire', 'part');
  assert.ok(ok(ran).split('\n').includes(wakeLine('T-loc', 'part', 'epic')), ran.stdout);
  assert.match(ran.stderr, /the parent epic has 2 ledgers \(.*\), so no ## Children line is marked and the report is not copied\./);
});

test('ledger retire of a child whose parent repo has no checkout here warns, and still wakes the thread of the parent on that machine', async (t) => {
  const { h, app, addTask } = setup(t);
  const far = path.join(h, 'far-machine/lib');
  const parent = ledgerText({ slug: 'umbrella', main: far, worktree: worktreeOf(far, 'umbrella'), children: [`- part @ ${app}`] });
  putActive(h, far, 'umbrella', parent.replace('- design refs: none', '- design refs: none\n- host: far-machine\n- thread: T-far\n- environment: E-far'), 'github.com/me/lib');
  withLocation(addTask({ slug: 'part', parent: `umbrella @ ${far}` }), STARTED_BY);
  const ran = await runInProcess(h, app, 'task', 'retire', 'part');
  assert.ok(ok(ran).split('\n').includes(wakeLine('T-far', `part @ ${app}`, 'umbrella', 'E-far')), ran.stdout);
  assert.match(ran.stderr, /no ## Children line of the parent umbrella is marked and the report is not copied/);
});

/** Adds `bullets` under ## Location of the ledger `file`. */
function withLocation(file: string, ...bullets: string[]): void {
  writeLedgerFile(file, read(file).replace('- design refs: none\n', `- design refs: none\n${bullets.map((bullet) => `${bullet}\n`).join('')}`));
}

const settleLines = (stdout: string): string[] => stdout.split('\n').filter((line) => line.startsWith('settle-thread'));

test('ledger retire settles the T3 thread the ledger records, with one line after it deleted the active ledger, when the task is on this machine', async (t) => {
  for (const host of [[], [`- host: ${THIS_HOST}`]]) {
    const { h, app, addTask } = setup(t);
    const file = addTask({ slug: 'fix-login' });
    withLocation(file, ...host, '- thread: T-1');
    const lines = ok(await runInProcess(h, app, 'task', 'retire', 'fix-login')).split('\n');
    assert.deepEqual(settleLines(lines.join('\n')), ['settle-thread T-1']);
    const removedActive = lines.findIndex((line) => line === `removed  ${file}`);
    assert.ok(removedActive !== -1 && lines.indexOf('settle-thread T-1') > removedActive, lines.join('\n'));
  }
});

test('ledger task retire --help and ledger task abandon --help name settling the T3 thread', async (t) => {
  const { h } = setup(t);
  for (const verb of ['retire', 'abandon']) assert.match(ok(await runInProcess(h, h, 'task', verb, '--help')).replace(/\s+/g, ' '), /T3 thread/);
});

test('ledger retire run in the thread it settles still prints the line, as T3 settles the calling thread when its turn ends', async (t) => {
  const { h, app, addTask } = setup(t);
  withLocation(addTask({ slug: 'fix-login' }), '- thread: T-1');
  const stdout = ok(await runInProcessWith(h, app, { env: { T3CODE_THREAD_ID: 'T-1' } }, 'task', 'retire', 'fix-login'));
  assert.deepEqual(settleLines(stdout), ['settle-thread T-1']);
});

test('ledger task abandon settles the T3 thread the ledger records too', async (t) => {
  const { h, app, addTask } = setup(t);
  withLocation(addTask({ slug: 'fix-login' }), '- thread: T-1');
  assert.deepEqual(settleLines(ok(await runInProcess(h, app, 'task', 'abandon', 'fix-login', '--reason', 'not needed'))), ['settle-thread T-1']);
});

test('ledger retire --dry-run lists settling the T3 thread as a step after deleting the active ledger, and prints no settle-thread line', async (t) => {
  const { h, app, addTask } = setup(t);
  withLocation(addTask({ slug: 'fix-login' }), '- thread: T-1');
  const stdout = ok(await runInProcess(h, app, 'task', 'retire', 'fix-login', '--dry-run'));
  assert.match(stdout, /^\d+\. delete the active ledger .*\n\d+\. settle the T3 thread T-1$/m);
  assert.deepEqual(settleLines(stdout), []);
});

test('ledger retire settles no thread when the ledger records none', async (t) => {
  const { h, app, addTask } = setup(t);
  addTask({ slug: 'fix-login' });
  assert.doesNotMatch(ok(await runInProcess(h, app, 'task', 'retire', 'fix-login', '--dry-run')), /thread/);
  assert.deepEqual(settleLines(ok(await runInProcess(h, app, 'task', 'retire', 'fix-login'))), []);
});

test('ledger retire settles no thread that another active task of the repo records, as that task still works in it', async (t) => {
  const { h, app, addTask } = setup(t);
  withLocation(addTask({ slug: 'fix-login' }), '- thread: T-1');
  withLocation(addTask({ slug: 'next-up' }), '- thread: T-1');
  assert.doesNotMatch(ok(await runInProcess(h, app, 'task', 'retire', 'fix-login', '--dry-run')), /thread/);
  assert.deepEqual(settleLines(ok(await runInProcess(h, app, 'task', 'retire', 'fix-login'))), []);
  assert.deepEqual(settleLines(ok(await runInProcess(h, app, 'task', 'retire', 'next-up'))), ['settle-thread T-1']);
});

test('a retire plan settles the thread of a ledger that names a host, also while this machine has no host label to match it', (t) => {
  const { h, app, addTask } = setup(t);
  withLocation(addTask({ slug: 'fix-login' }), `- host: ${THIS_HOST}`, '- thread: T-1');
  asCli(t, h);
  const paths = ledgerPaths(h);
  const kinds = (store: Context['store']): string[] => planRetire(readRetire({ paths, cwd: app, store }, 'fix-login'), { force: false }).actions.map(({ kind }) => kind);
  assert.ok(kinds(fileStore(paths)).includes('settle-thread'));
  assert.ok(kinds({ ...fileStore(paths), host: undefined, ownHosts: undefined }).includes('settle-thread'));
});

test('ledger retire --force of a task on another machine queues its thread with the environment it runs in there, and prints the line', async (t) => {
  const { h, app } = setup(t);
  const worktree = path.join(h, 'other-machine/app/.claude/worktrees/far');
  putActive(h, app, 'far', ledgerText({ slug: 'far', main: app, worktree }).replace('- design refs: none\n', '- design refs: none\n- host: other-machine\n- thread: T-1\n- environment: E-far\n'));
  assert.deepEqual(settleLines(ok(await runInProcess(h, app, 'task', 'retire', 'far', '--force'))), ['settle-thread T-1']);
  assert.deepEqual(queued(h).map(withoutNonce), [{ thread: 'T-1', environment: 'E-far' }]);
});

const settleFolder = (h: string): string => path.join(h, '.claude', 'ledger-t3-settle');

/** The entries of the settle queue, one file each, which a retire or abandon adds and the ledger-t3 hooks drain; oldest first. */
function queued(h: string): Record<string, unknown>[] {
  const folder = settleFolder(h);
  return existsSync(folder) ? readdirSync(folder).sort().map((name) => JSON.parse(readFileSync(path.join(folder, name), 'utf8'))) : [];
}

function withoutNonce(entry: Record<string, unknown>): Record<string, unknown> {
  const { nonce, ...rest } = entry;
  assert.ok(typeof nonce === 'string' && nonce !== '', `entry ${JSON.stringify(entry)} has a nonce`);
  return rest;
}

test('ledger retire queues one settle entry with the thread and environment the ledger records, and still prints the line', async (t) => {
  const { h, app, addTask } = setup(t);
  withLocation(addTask({ slug: 'fix-login' }), '- thread: T-1', '- environment: E-1');
  assert.deepEqual(settleLines(ok(await runInProcess(h, app, 'task', 'retire', 'fix-login'))), ['settle-thread T-1']);
  assert.deepEqual(queued(h).map(withoutNonce), [{ thread: 'T-1', environment: 'E-1' }]);
});

test('ledger retire queues the thread with no environment when the ledger records none', async (t) => {
  const { h, app, addTask } = setup(t);
  withLocation(addTask({ slug: 'fix-login' }), '- thread: T-1');
  ok(await runInProcess(h, app, 'task', 'retire', 'fix-login'));
  assert.deepEqual(queued(h).map(withoutNonce), [{ thread: 'T-1' }]);
});

test('ledger task abandon queues the thread the ledger records too', async (t) => {
  const { h, app, addTask } = setup(t);
  withLocation(addTask({ slug: 'fix-login' }), '- thread: T-1', '- environment: E-1');
  ok(await runInProcess(h, app, 'task', 'abandon', 'fix-login', '--reason', 'not needed'));
  assert.deepEqual(queued(h).map(withoutNonce), [{ thread: 'T-1', environment: 'E-1' }]);
});

test('ledger retire --dry-run and ledger task abandon --dry-run queue nothing', async (t) => {
  const { h, app, addTask } = setup(t);
  withLocation(addTask({ slug: 'fix-login' }), '- thread: T-1', '- environment: E-1');
  ok(await runInProcess(h, app, 'task', 'retire', 'fix-login', '--dry-run'));
  ok(await runInProcess(h, app, 'task', 'abandon', 'fix-login', '--reason', 'not needed', '--dry-run'));
  assert.deepEqual(queued(h), []);
});

test('a retire leaves nothing in the settle queue folder but its entry, a whole JSON file it renamed in', async (t) => {
  const { h, app, addTask } = setup(t);
  withLocation(addTask({ slug: 'fix-login' }), '- thread: T-1');
  ok(await runInProcess(h, app, 'task', 'retire', 'fix-login'));
  const names = readdirSync(settleFolder(h));
  assert.equal(names.length, 1, names.join(', '));
  assert.match(names[0] ?? '', /^[^.].*\.json$/);
});

const logFile = (h: string): string => path.join(h, '.claude', 'ledger-t3.log');
const logLines = (h: string): string[] => (existsSync(logFile(h)) ? read(logFile(h)).split('\n').filter(Boolean) : []);

test('ledger retire that skips a thread another active task records says so in ~/.claude/ledger-t3.log, after its ISO time and a tab', async (t) => {
  const { h, app, addTask } = setup(t);
  withLocation(addTask({ slug: 'fix-login' }), '- thread: T-1');
  withLocation(addTask({ slug: 'next-up' }), '- thread: T-1');
  ok(await runInProcess(h, app, 'task', 'retire', 'fix-login'));
  const lines = logLines(h);
  assert.equal(lines.length, 1, lines.join('\n'));
  assert.match(lines[0] ?? '', /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\t.*T-1.*next-up/);
});

test('the skip line keeps ~/.claude/ledger-t3.log to its newest 1000 lines', async (t) => {
  const { h, app, addTask } = setup(t);
  mkdirSync(path.dirname(logFile(h)), { recursive: true });
  writeFileSync(logFile(h), Array.from({ length: 1000 }, (_, at) => `2026-12-01T00:00:00.000Z\told ${at}\n`).join(''));
  withLocation(addTask({ slug: 'fix-login' }), '- thread: T-1');
  withLocation(addTask({ slug: 'next-up' }), '- thread: T-1');
  ok(await runInProcess(h, app, 'task', 'retire', 'fix-login'));
  const lines = logLines(h);
  assert.equal(lines.length, 1000);
  assert.equal(lines[0], '2026-12-01T00:00:00.000Z\told 1');
  assert.match(lines[999] ?? '', /T-1/);
});

test('ledger retire that cannot queue its thread still retires, warns, and says so in ~/.claude/ledger-t3.log', async (t) => {
  const { h, app, addTask } = setup(t);
  withLocation(addTask({ slug: 'fix-login' }), '- thread: T-1');
  mkdirSync(path.dirname(settleFolder(h)), { recursive: true });
  writeFileSync(settleFolder(h), 'a file where the queue folder goes\n');
  const ran = await runInProcess(h, app, 'task', 'retire', 'fix-login');
  assert.deepEqual(settleLines(ok(ran)), ['settle-thread T-1']);
  assert.match(ran.stderr, /could not queue the settle of the T3 thread T-1/);
  const lines = logLines(h).filter((line) => line.includes('T-1'));
  assert.equal(lines.length, 1, logLines(h).join('\n'));
  assert.match(lines[0] ?? '', /^\d{4}-\d{2}-\d{2}T[\d:.]+Z\t.*could not queue/i);
});

test('ledger retire queues nothing for a ledger with no thread, or one whose thread another active task of the repo records', async (t) => {
  const { h, app, addTask } = setup(t);
  addTask({ slug: 'no-thread' });
  withLocation(addTask({ slug: 'fix-login' }), '- thread: T-1');
  withLocation(addTask({ slug: 'next-up' }), '- thread: T-1');
  ok(await runInProcess(h, app, 'task', 'retire', 'no-thread'));
  ok(await runInProcess(h, app, 'task', 'retire', 'fix-login'));
  assert.deepEqual(queued(h), []);
});

test('each retire appends an entry of its own to the settle queue, with a nonce no other entry has', async (t) => {
  const { h, app, addTask } = setup(t);
  withLocation(addTask({ slug: 'fix-login' }), '- thread: T-1');
  withLocation(addTask({ slug: 'next-up' }), '- thread: T-2');
  ok(await runInProcess(h, app, 'task', 'retire', 'fix-login'));
  ok(await runInProcess(h, app, 'task', 'retire', 'next-up'));
  const entries = queued(h);
  assert.deepEqual(entries.map(withoutNonce), [{ thread: 'T-1' }, { thread: 'T-2' }]);
  assert.notEqual(entries[0]?.nonce, entries[1]?.nonce);
});

test('ledger retire only warns when the parent named in the ledger is not found', async (t) => {
  const { h, app, addTask } = setup(t);
  addTask({ slug: 'part', parent: 'nowhere' });
  const ran = await runInProcess(h, app, 'task', 'retire', 'part');
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stderr, /^warning: .*nowhere/m);
  assert.equal(existsSync(worktreeOf(app, 'part')), false);
});

test('ledger retire resolves no slug in the main checkout, an unknown slug and a shared slug to messages', async (t) => {
  const { h, app } = setup(t);
  failed(await runInProcess(h, app, 'task', 'retire'), new RegExp(`^No task ledger in or above .*Give a slug: ${retireCommand} <slug>\\.$`, 'm'));
  failed(await runInProcess(h, app, 'task', 'retire', 'nothing'), /^No task ledger is named "nothing"/m);
  // One repo files one active ledger per slug, so the second is under an old key of the repo, as a conversion can leave it.
  fileStore(ledgerPaths(h)).aliases.add('app', repoKeyOf(app));
  for (const [folder, key] of [['one', undefined], ['two', 'app']] as const) {
    const worktree = worktreeOf(app, folder);
    assert.equal(addWorktree(app, worktree, `me/${folder}`, 'main'), undefined);
    putActive(h, app, 'same', ledgerText({ slug: 'same', worktree, branch: `me/${folder}` }), key);
  }
  needsOperator(await runInProcess(h, app, 'task', 'retire', 'same'), /^Several task ledgers are named "same"/m);
  assert.deepEqual(archiveList(h, app), []);
});

test('ledger retire refuses the main checkout', async (t) => {
  const { h, app } = setup(t);
  const file = putActive(h, app, 'in-main', ledgerText({ slug: 'in-main', worktree: app }));
  needsOperator(await runInProcess(h, app, 'task', 'retire', 'in-main', '--force'), /is the main checkout, not a linked worktree/);
  needsOperator(await runInProcess(h, app, 'task', 'abandon', 'in-main', '--reason', 'not needed'), /is the main checkout, not a linked worktree/);
  assert.ok(existsSync(file));
  assert.deepEqual(archiveList(h, app), []);
});

test('ownXcodeFolders is the folder <main>/.claude/worktrees/.build/<worktree name> once it exists', async (t) => {
  // Imported here, so the other tests of this file run while the module is missing.
  const { ownXcodeFolders } = await import('../tools/ledger/worktrees.js');
  const { h, app, addTask } = setup(t);
  asCli(t, h);
  addTask({ slug: 'fix-login' });
  const inside = path.join(worktreeOf(app, 'fix-login'), '.claude');
  assert.deepEqual(ownXcodeFolders(inside), []);
  mkdirSync(path.join(buildRoot(app), 'fix-login/Debug-sim'), { recursive: true });
  assert.deepEqual(ownXcodeFolders(inside), [path.join(buildRoot(app), 'fix-login')]);
});

test('ledger retire deletes the whole build folder bin/cc-dd-path made for the worktree, and no other', async (t) => {
  // Real git, as bin/cc-dd-path runs git in a process of its own.
  const { h, app, addTask } = realSetup(t);
  addTask({ slug: 'fix-login' });
  addTask({ slug: 'fix-login-2' });
  const worktree = worktreeOf(app, 'fix-login');
  const printed = ['Debug-sim', 'Release-sim'].map((config) => ok(spawn(h, worktree, path.join(REPO, 'bin/cc-dd-path'), [config])).trim());
  assert.deepEqual(printed, [path.join(buildRoot(app), 'fix-login/Debug-sim'), path.join(buildRoot(app), 'fix-login/Release-sim')]);
  const kept = [ok(spawn(h, worktreeOf(app, 'fix-login-2'), path.join(REPO, 'bin/cc-dd-path'), ['Debug-sim'])).trim(), ok(spawn(h, app, path.join(REPO, 'bin/cc-dd-path'), ['Debug-sim'])).trim()];

  ok(await runInProcess(h, app, 'task', 'retire', 'fix-login'));
  assert.equal(existsSync(path.join(buildRoot(app), 'fix-login')), false);
  for (const folder of kept) assert.ok(existsSync(folder), folder);
});

test('ledger retire deletes no build folder, and warns, when .claude/worktrees/.build or a folder above it is a symbolic link', async (t) => {
  for (const linked of ['.claude', '.claude/worktrees', '.claude/worktrees/.build']) {
    const { h, app, addTask } = setup(t);
    const target = path.join(h, 'elsewhere', linked);
    mkdirSync(target, { recursive: true });
    mkdirSync(path.dirname(path.join(app, linked)), { recursive: true });
    symlinkSync(target, path.join(app, linked));
    addTask({ slug: 'fix-login' });
    const object = path.join(app, '.claude/worktrees/.build/fix-login/Debug-sim/app.o');
    mkdirSync(path.dirname(object), { recursive: true });
    writeFileSync(object, 'object');
    const ran = await runInProcess(h, app, 'task', 'retire', 'fix-login');
    assert.match(ran.stdout + ran.stderr, /is a symbolic link/, linked);
    assert.ok(existsSync(object), linked);
  }
});

test('ledger retire keeps the build folder of a worktree whose name another worktree shares regardless of case, and warns', async (t) => {
  const { h, app, addTask } = setup(t);
  addTask({ slug: 'fix-login' });
  assert.equal(addWorktree(app, path.join(h, 'elsewhere/Fix-Login'), 'me/other', 'main'), undefined);
  const folder = path.join(buildRoot(app), 'fix-login/Debug-sim');
  mkdirSync(folder, { recursive: true });
  const ran = await runInProcess(h, app, 'task', 'retire', 'fix-login');
  assert.match(ran.stdout + ran.stderr, /Fix-Login/);
  assert.ok(existsSync(folder));
});

test("ledger retire moves the worktree's own build folder to a trash folder and deletes it without waiting", async (t) => {
  const { h, app, addTask } = setup(t);
  addTask({ slug: 'fix-login' });
  const own = path.join(buildRoot(app), 'fix-login');
  const other = path.join(buildRoot(app), '.main');
  for (const folder of [own, other]) {
    mkdirSync(path.join(folder, 'Debug-sim/Build'), { recursive: true });
    writeFileSync(path.join(folder, 'Debug-sim/Build/app.o'), 'object');
  }
  // An rm that takes 8 s on anything in the build folders, so a delete in the foreground would hold retire up.
  writeFileSync(path.join(h, 'stub-bin/rm'), '#!/bin/sh\ncase "$*" in */.claude/worktrees/.build/*) sleep 8 ;; esac\nexec /bin/rm "$@"\n');
  chmodSync(path.join(h, 'stub-bin/rm'), 0o755);
  const started = Date.now();
  const stdout = ok(await runInProcess(h, app, 'task', 'retire', 'fix-login'));
  assert.ok(Date.now() - started < 6000, 'retire does not wait for the delete');
  assert.match(stdout, new RegExp(`deleted +${own.replaceAll('/', '\\/').replaceAll('.', '\\.')}$`, 'm'));
  assert.equal(existsSync(own), false);
  assert.ok(existsSync(other));
  assert.ok(readdirSync(buildRoot(app)).some((name) => name.startsWith('.cc-trash-')), 'the folder waits in a trash folder');
});

test('ledger retire never takes an archive <name>.md that is a symbolic link to the live ledger for a copy: it writes a real one', async (t) => {
  const { h, app, addTask } = setup(t);
  const file = addTask({ slug: 'fix-login' });
  const later = backlogTask(h, app, { slug: 'later' });
  const texts = [read(file), read(later)];
  mkdirSync(archiveFolder(h, app), { recursive: true });
  symlinkSync(file, path.join(archiveFolder(h, app), '2026-01-02-fix-login.md'));
  symlinkSync(later, path.join(archiveFolder(h, app), '2026-01-02-later.md'));
  for (const [slug, text] of [['fix-login', texts[0]], ['later', texts[1]]]) {
    const stdout = ok(await runInProcess(h, app, 'task', 'retire', slug));
    assert.doesNotMatch(stdout, /already archived/);
    const copy = path.join(archiveFolder(h, app), `${today()}-${slug}.json`);
    assert.ok(lstatSync(copy).isFile(), `${copy} is a file`);
    assert.equal(read(copy), text);
  }
});

/**
 * A forced retire of `slug`, planned in this process; carrying it out runs `meanwhile` right after the archive copy is
 * written, or, with `beforeRemoval`, right before the store is asked to delete the backlog or active ledger.
 */
function retireWithChange(t: TestContext, h: string, app: string, slug: string, meanwhile: () => void, beforeRemoval = false): () => void {
  asCli(t, h);
  const paths = ledgerPaths(h);
  const real = fileStore(paths);
  const store = {
    ...real,
    archive: {
      ...real.archive,
      write: (...args: Parameters<typeof real.archive.write>) => {
        real.archive.write(...args);
        if (!beforeRemoval) meanwhile();
      },
    },
    backlog: {
      ...real.backlog,
      remove: (...args: Parameters<typeof real.backlog.remove>) => {
        if (beforeRemoval) meanwhile();
        return real.backlog.remove(...args);
      },
    },
    active: {
      ...real.active,
      remove: (...args: Parameters<typeof real.active.remove>) => {
        if (beforeRemoval) meanwhile();
        return real.active.remove(...args);
      },
    },
  };
  const context: Context = { paths, cwd: app, store };
  const plan = planRetire(readRetire(context, slug), { force: true });
  assert.equal(plan.blocked, false);
  return () => executeRetire(context, plan, { line: () => {}, warn: () => {} });
}

function stopsWith(run: () => void, pattern: RegExp): void {
  assert.throws(run, (error) => {
    assert.ok(error instanceof Failure);
    assert.equal(error.exitCode, 1);
    assert.match(error.message, pattern);
    assert.match(error.message, new RegExp(`Nothing was removed\\. Run ${retireCommand} again\\.$`));
    return true;
  });
}

test('ledger retire stops, even with --force, and keeps the worktree when the ledger changes after the archive copy is written', (t) => {
  const { h, app, addTask } = setup(t);
  const file = addTask({ slug: 'fix-login' });
  const run = retireWithChange(t, h, app, 'fix-login', () => writeLedgerFile(file, `${read(file)}- a late decision\n`));
  stopsWith(run, /^Stopped before removing the worktree .*\/fix-login: the ledger .*\/fix-login\.json changed after the archive copy .*\/[0-9-]+-fix-login\.json was written\./);
  assert.ok(existsSync(worktreeOf(app, 'fix-login')));
  assert.match(read(file), /a late decision/);
});

test('ledger retire stops, even with --force, and keeps the worktree when the evidence changes after the archive copy is written', (t) => {
  const { h, app, addTask } = setup(t);
  addTask({ slug: 'fix-login' });
  const evidence = path.join(worktreeOf(app, 'fix-login'), '.claude/evidence');
  mkdirSync(evidence, { recursive: true });
  writeFileSync(path.join(evidence, 'red.txt'), 'failing\n');
  const run = retireWithChange(t, h, app, 'fix-login', () => writeFileSync(path.join(evidence, 'late.txt'), 'late\n'));
  stopsWith(run, /^Stopped before removing the worktree .*: the evidence .*\/\.claude\/evidence\/ changed after the archive copy .* was written\./);
  assert.ok(existsSync(path.join(evidence, 'late.txt')));
});

test('ledger retire stops and keeps the backlog ledger when it changes after the archive copy is written', (t) => {
  const { h, app } = setup(t);
  const file = backlogTask(h, app, { slug: 'later' });
  const run = retireWithChange(t, h, app, 'later', () => writeFileSync(file, `${read(file)}- a late note\n`));
  stopsWith(run, /^Stopped before removing the backlog ledger .*\/later\.md: the ledger .*\/later\.md changed after the archive copy .*-later\.json was written\./);
  assert.match(read(file), /a late note/);
});

test('ledger retire keeps the backlog ledger when it changes between the check and the removal', (t) => {
  const { h, app } = setup(t);
  const file = backlogTask(h, app, { slug: 'later' });
  const run = retireWithChange(t, h, app, 'later', () => writeFileSync(file, `${read(file)}- a late note\n`), true);
  stopsWith(run, /^Stopped before removing the backlog ledger .*\/later\.md: the ledger .*\/later\.md changed after the archive copy .*-later\.json was written\./);
  assert.match(read(file), /a late note/);
});

test('ledger retire leaves the active ledger, and says so, when it changes after the worktree is removed', (t) => {
  const { h, app, addTask } = setup(t);
  const file = addTask({ slug: 'fix-login' });
  const run = retireWithChange(t, h, app, 'fix-login', () => writeLedgerFile(file, `${read(file)}- a late note\n`), true);
  assert.throws(run, (error) => error instanceof Failure && /^The worktree is removed and the ledger archived, but the active ledger .*fix-login\.json is left: it changed after the archive copy .* was written\. Retire it with .* task retire fix-login --force\.$/.test(error.message));
  assert.equal(existsSync(worktreeOf(app, 'fix-login')), false);
  assert.match(read(file), /a late note/);
});

test('ledger retire refuses a parent whose child has no ledger anywhere, even when its line says retired; --force retires it', async (t) => {
  const { h, app, addTask } = setup(t);
  addTask({ slug: 'epic', children: [`- lost @ ${app} (retired 2026-10-01)`] });
  needsOperator(await runInProcess(h, app, 'task', 'retire', 'epic'), /^Not retired: child lost has no ledger anywhere\. Remove its line under ## Children, or pass --force\.$/m);
  assert.ok(existsSync(worktreeOf(app, 'epic')));
  assert.match(ok(await runInProcess(h, app, 'task', 'retire', 'epic', '--dry-run')), /^Retiring it needs --force: child lost has no ledger anywhere\.$/m);
  ok(await runInProcess(h, app, 'task', 'retire', 'epic', '--force'));
  assert.equal(existsSync(worktreeOf(app, 'epic')), false);
});

test('ledger retire asks gh for the default branch when origin/HEAD is not set', async (t) => {
  const { h, app, fake, addTask } = setup(t);
  addTask({ slug: 'fix-login' });
  const repo = fake.state.repos[app];
  const main = repo.refs?.['refs/heads/main'] ?? assert.fail('no main');
  repo.remotes = { origin: { url: repo.remotes?.origin.url ?? assert.fail('no origin'), branches: { main, trunk: main } } };
  Object.assign(repo.refs ?? {}, { 'refs/remotes/origin/trunk': main });
  delete repo.originHead;
  stubGh(h, `case "$1 $2" in "repo view") echo '{"defaultBranchRef":{"name":"trunk"}}' ;; *) echo '[]' ;; esac`);
  const ran = await runInProcess(h, app, 'task', 'retire', 'fix-login', '--dry-run');
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stdout, /^branch +me\/fix-login · no commits ahead of origin\/trunk · /m);
  assert.doesNotMatch(ran.stderr, /default branch/);
});

test('ledger retire guesses main, with a warning that names the guess, when neither origin/HEAD nor gh names the default branch', async (t) => {
  const { h, app, fake, addTask } = setup(t);
  addTask({ slug: 'fix-login' });
  delete fake.state.repos[app].originHead;
  const ran = await runInProcess(h, app, 'task', 'retire', 'fix-login', '--dry-run');
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stderr, /^warning: .*default branch.*gh repo view failed.*guess(es)? main\b/m);
  assert.match(ran.stdout, /^branch +me\/fix-login · no commits ahead of origin\/main · /m);
});

test('ledger retire asks gh for merged PRs by head branch and merged state, with a limit far above the default 30', async (t) => {
  const { h, app, addTask } = setup(t);
  addTask({ slug: 'fix-login' });
  const calls = path.join(h, 'gh-calls');
  stubGh(h, `echo "$@" >> ${JSON.stringify(calls)}\necho '[]'`);
  ok(await runInProcess(h, app, 'task', 'retire', 'fix-login'));
  const lines = read(calls).trim().split('\n');
  const prList = lines.find((line) => line.startsWith('pr list ')) ?? assert.fail(lines.join('\n'));
  assert.match(prList, /--head me\/fix-login\b/);
  assert.match(prList, /--state merged\b/);
  const limit = /--limit (\d+)/.exec(prList)?.[1];
  assert.ok(limit !== undefined && Number(limit) >= 1000, prList);
  assert.equal(lines.some((line) => line.startsWith('repo view')), false, 'origin/HEAD is set, so gh is not asked for the default branch');
});

test('ledger retire --dry-run --json names the open PR of a branch that is not merged, and asks for none once it is', async (t) => {
  const { h, app, addTask, commit } = setup(t);
  addTask({ slug: 'fix-login' });
  addTask({ slug: 'shipped' });
  const calls = path.join(h, 'gh-calls');
  stubGh(h, `echo "$@" >> ${JSON.stringify(calls)}\ncase "$*" in *"--state all"*) echo '[{"state":"CLOSED","number":11},{"state":"OPEN","number":12}]' ;; *) echo '[]' ;; esac`);
  commit(worktreeOf(app, 'fix-login'));

  const open = JSON.parse((await runInProcess(h, app, 'task', 'retire', 'fix-login', '--dry-run', '--json')).stdout);
  assert.equal(open.worktree.merged, false);
  assert.equal(open.worktree.openPr, 12);

  rmSync(calls);
  const merged = JSON.parse((await runInProcess(h, app, 'task', 'retire', 'shipped', '--dry-run', '--json')).stdout);
  assert.equal(merged.worktree.merged, true);
  assert.equal(merged.worktree.openPr, undefined);
  assert.equal(read(calls).includes('--state all'), false, read(calls));
});
