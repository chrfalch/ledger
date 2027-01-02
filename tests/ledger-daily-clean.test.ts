// The daily clean-up that the session start hook of settings.policy.json starts while the v1 task list is off.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { startDailyClean } from '../tools/ledger/cleanup.js';
import { inRun } from '../tools/ledger/run-io.js';
import { commandEnv, fakeClock, fakeGitForFile, git, home, LEDGER_BIN, ok, runInProcess, runInProcessWith } from './ledger-core-fixtures.js';
import { until } from './ledger-git-fixtures.js';

const { realHome, repository } = fakeGitForFile();

const SESSION = '11111111-1111-4111-8111-111111111111';
const OLD_SESSION = '22222222-2222-4222-8222-222222222222';
const hookInput = (cwd: string): string => JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', session_id: SESSION, cwd });

function bigFile(file: string, megabytes = 55): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, Buffer.alloc(megabytes * 1_000_000, 1));
}

const buildFolder = (main: string, worktree: string): string => path.join(realpathSync(main), '.claude/worktrees/.build', worktree);

function oldSession(h: string): string {
  const folder = path.join(h, 'tmp-claude/-Users-me-app', OLD_SESSION);
  const file = path.join(folder, 'notes.bin');
  bigFile(file);
  const when = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  for (const entry of [file, folder]) utimesSync(entry, when, when);
  return folder;
}

/** A repo no task names, with a T3 Code worktree `t3-live` and the build folders of it, of a removed one and of the main checkout. */
function t3Repo(h: string, name: string): string {
  const main = repository(h, path.join(h, 'repos', name));
  const worktree = path.join(h, '.t3/worktrees', name, 't3-live');
  mkdirSync(path.dirname(worktree), { recursive: true });
  git(h, main, 'worktree', 'add', '--quiet', '-b', 't3-live', worktree);
  for (const folder of ['t3-live', '.main']) bigFile(path.join(buildFolder(main, folder), 'Debug-sim/app.o'), 1);
  bigFile(path.join(buildFolder(main, 't3-gone'), 'Debug-sim/app.o'));
  return main;
}

const line = async (h: string): Promise<string> => ok(await runInProcessWith(h, h, { input: hookInput(h) }, 'hook', 'safeguard-report'));

test('a session start cleans in the background, and a later one says once what that freed', async (t) => {
  const h = realHome(t);
  const main = t3Repo(h, 'app');
  const old = oldSession(h);

  const started = spawnSync(LEDGER_BIN, ['hook', 'safeguard-report'], { cwd: h, env: { ...commandEnv(h), LEDGER_TEST_NO_BACKGROUND_CLEAN: '' }, input: hookInput(h), encoding: 'utf8' });
  assert.deepEqual({ status: started.status, stdout: started.stdout, stderr: started.stderr }, { status: 0, stdout: '', stderr: '' });
  await until(() => existsSync(path.join(h, '.claude/ledger-daily-clean-freed.txt')), 'the daily clean-up');

  assert.equal(existsSync(old), false);
  assert.equal(existsSync(buildFolder(main, 't3-gone')), false);
  for (const kept of ['t3-live', '.main']) assert.ok(existsSync(buildFolder(main, kept)), kept);
  assert.deepEqual(JSON.parse(await line(h)), { systemMessage: 'Freed 0.1 GB: orphan build folders 0.1 GB (app), old session scratch 0.1 GB (1 session).' });
  assert.equal(await line(h), '');
});

test('the daily clean-up finds the repo of the folder a session starts in, also with no task and no T3 Code worktree', async (t) => {
  const h = realHome(t);
  const main = repository(h, path.join(h, 'repos', 'web'));
  bigFile(path.join(buildFolder(main, 'gone'), 'Debug-sim/app.o'));
  ok(await runInProcess(h, h, 'worktrees', 'daily-clean', '--session', SESSION, '--folder', main));
  assert.equal(existsSync(buildFolder(main, 'gone')), false);
});

test('the daily clean-up deletes no build folder of a repo with a worktree moved by plain mv, which git lists at its old path, and cleans the other repos', async (t) => {
  const h = realHome(t);
  const main = t3Repo(h, 'app');
  const other = t3Repo(h, 'web');
  const old = path.join(h, '.t3/worktrees/app/t3-old');
  git(h, main, 'worktree', 'add', '--quiet', '-b', 't3-old', old);
  renameSync(old, path.join(h, '.t3/worktrees/app/t3-moved'));
  for (const name of ['t3-old', 't3-moved']) bigFile(path.join(buildFolder(main, name), 'Debug-sim/app.o'), 1);
  ok(await runInProcess(h, h, 'worktrees', 'daily-clean', '--session', SESSION));
  for (const kept of ['t3-old', 't3-moved', 't3-gone']) assert.ok(existsSync(buildFolder(main, kept)), kept);
  assert.match(git(h, main, 'worktree', 'list'), /t3-old/);
  assert.equal(existsSync(buildFolder(other, 't3-gone')), false);
});

test('the daily clean-up keeps a live worktree with an uncommitted file that lies among the build folders', async (t) => {
  const h = realHome(t);
  const main = t3Repo(h, 'app');
  const unfinished = buildFolder(main, 'group/unfinished');
  git(h, main, 'worktree', 'add', '--quiet', '-b', 'unfinished', unfinished);
  writeFileSync(path.join(unfinished, 'uncommitted.txt'), 'work');
  ok(await runInProcess(h, h, 'worktrees', 'daily-clean', '--session', SESSION));
  assert.equal(readFileSync(path.join(unfinished, 'uncommitted.txt'), 'utf8'), 'work');
  assert.equal(existsSync(buildFolder(main, 't3-gone')), false);
});

test('a daily clean-up that freed nothing leaves no line for the next session start', async (t) => {
  const h = home(t);
  ok(await runInProcess(h, h, 'worktrees', 'daily-clean', '--session', SESSION));
  assert.equal(await line(h), '');
});

test('the daily clean-up starts once a day, and not in a run that may start none', (t) => {
  const h = home(t);
  const clock = fakeClock('2027-01-02T10:00:00Z');
  const started: string[][] = [];
  const start = (env: NodeJS.ProcessEnv = {}) =>
    inRun({ env: { ...commandEnv(h), LEDGER_TEST_NO_BACKGROUND_CLEAN: '', ...env }, console, clock }, () => startDailyClean(h, { session: SESSION, folder: h }, (args) => started.push(args)));

  start({ LEDGER_TEST_NO_BACKGROUND_CLEAN: '1' });
  assert.equal(started.length, 0);
  start();
  start();
  assert.deepEqual(started, [['worktrees', 'daily-clean', '--folder', h, '--session', SESSION]]);
  clock.advance(24 * 60 * 60 * 1000);
  start();
  assert.equal(started.length, 2);
});

test('a daily clean-up that fails is told at the next session start as a hook failure is', async (t) => {
  const h = home(t);
  mkdirSync(path.join(h, '.claude/ledger-daily-clean-freed.txt'), { recursive: true });
  writeFileSync(path.join(h, '.claude/ledger-daily-clean-freed.txt/in-the-way'), '');
  oldSession(h);
  await runInProcess(h, h, 'worktrees', 'daily-clean', '--session', SESSION);
  assert.match(readFileSync(path.join(h, '.claude/ledger-hook-failures.log'), 'utf8'), /\tledger worktrees daily-clean\t/);
});
