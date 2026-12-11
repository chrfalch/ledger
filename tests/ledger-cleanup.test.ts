import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs, { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { snapshot } from './helpers.js';
import { until } from './ledger-git-fixtures.js';
import { commandEnv, fakeCheckoutAt, fakeClock, fakeGitForFile, git, home, LEDGER_BIN, ledger, ledgerText, ok, putActive, readLedgerFile, runInProcess, runInProcessWith, storeFolder, writeLedgerFile, type Fields } from './ledger-core-fixtures.js';
import { onScratchMeasuredForTests } from '../tools/ledger/cleanup.js';
import { addWorktree } from '../tools/ledger/git.js';
import { withLock } from '../tools/ledger/lock.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** The git of every test of this file but those of realHome(), which run a process that runs git. */
const { fake, realHome, isReal, repository, worktreeTask } = fakeGitForFile();

/** What git status --ignored lists in a worktree whose .claude and build folders .git/info/exclude names. */
const IGNORED_BUILD = ['!! .claude/', '!! build/'];

/** Points origin of the repo at `main` under the HOME `h` at `url`, as `git remote set-url` does. */
function setOrigin(h: string, main: string, url: string): void {
  if (isReal()) git(h, main, 'remote', 'set-url', 'origin', url);
  else (fakeCheckoutAt(fake, main).repo.remotes?.origin ?? assert.fail(`no origin at ${main}`)).url = url;
}

/** Where commandEnv points LEDGER_SCRATCH_ROOT: a stand-in for /private/tmp/claude-<uid> inside the test HOME. */
const scratchRoot = (h: string): string => path.join(h, 'tmp-claude');

const worktreeOf = (main: string, slug: string): string => path.join(main, '.claude/worktrees', slug);
const buildRoot = (main: string): string => path.join(realpathSync(main), '.claude/worktrees/.build');

/** A file of `megabytes` MB of real blocks, so du counts it. */
function bigFile(file: string, megabytes = 55): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, Buffer.alloc(megabytes * 1_000_000, 1));
}

/** The repo <h>/repos/<name> with the task `live`, and in its build root an orphan, the live task's folder and .main. */
function repoWithOrphan(h: string, name: string, live: string) {
  const main = repository(h, path.join(h, 'repos', name));
  writeFileSync(path.join(main, '.git/info/exclude'), '.claude/\n');
  worktreeTask(h, main, { slug: live });
  const root = buildRoot(main);
  bigFile(path.join(root, 'gone', 'Debug-sim/Build/app.o'));
  for (const kept of ['.main', live]) bigFile(path.join(root, kept, 'Debug-sim/Build/app.o'), 1);
  return { main, root };
}

// Orphan build folders in every repo the store knows

test('auto-clean deletes the orphan build folders of every repo the store knows with a checkout here, keeps live ones and .main, and names what it freed', async (t) => {
  const h = home(t);
  const app = repoWithOrphan(h, 'app', 'fix-login');
  const web = repoWithOrphan(h, 'web', 'epic');

  const stdout = ok(await runInProcess(h, h, 'worktrees', 'auto-clean'));

  for (const { root } of [app, web]) {
    assert.equal(existsSync(path.join(root, 'gone')), false, root);
    assert.ok(existsSync(path.join(root, '.main')), root);
  }
  assert.ok(existsSync(path.join(app.root, 'fix-login')));
  assert.ok(existsSync(path.join(web.root, 'epic')));
  assert.equal(stdout, 'Freed 0.1 GB: orphan build folders 0.1 GB (app, web).\n');
});

test('auto-clean skips a repo the store knows that has no checkout on this machine, without an error', async (t) => {
  const h = home(t);
  const app = repoWithOrphan(h, 'app', 'fix-login');
  const elsewhere = repository(h, path.join(h, 'repos', 'elsewhere'));
  worktreeTask(h, elsewhere, { slug: 'away' });
  rmSync(elsewhere, { recursive: true, force: true });

  const ran = await runInProcess(h, h, 'worktrees', 'auto-clean');

  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stderr, '');
  assert.equal(existsSync(path.join(app.root, 'gone')), false);
});

test('auto-clean with nothing to free prints nothing and changes nothing', async (t) => {
  const h = home(t);
  const main = repository(h, path.join(h, 'repos', 'app'));
  worktreeTask(h, main, { slug: 'fix-login' });
  bigFile(path.join(buildRoot(main), 'fix-login', 'Debug-sim/Build/app.o'), 1);
  const before = snapshot(h);

  assert.deepEqual(await runInProcess(h, h, 'worktrees', 'auto-clean'), { status: 0, stdout: '', stderr: '' });
  assert.deepEqual(snapshot(h), before);
});

test('a retire deletes the orphan build folders of every repo the store knows, and says what that freed', async (t) => {
  const h = home(t);
  const app = repoWithOrphan(h, 'app', 'fix-login');
  const web = repoWithOrphan(h, 'web', 'epic');

  const stdout = ok(await runInProcess(h, worktreeOf(app.main, 'fix-login'), 'task', 'retire'));

  assert.equal(existsSync(path.join(app.root, 'gone')), false);
  assert.equal(existsSync(path.join(web.root, 'gone')), false);
  assert.ok(existsSync(path.join(web.root, 'epic')));
  assert.ok(existsSync(path.join(app.root, '.main')));
  assert.match(stdout, /^Freed \d+\.\d GB: orphan build folders \d+\.\d GB \(app, web\)\.$/m);
});

// Old session scratch folders

const SESSION = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const THIRD = '33333333-3333-4333-8333-333333333333';

/** Sets the time of `file` and of everything below it to `daysAgo` days before now. */
function age(file: string, daysAgo: number): void {
  const when = new Date(Date.now() - daysAgo * DAY_MS);
  const visit = (entry: string): void => {
    if (statSync(entry).isDirectory()) for (const name of readdirSync(entry)) visit(path.join(entry, name));
    utimesSync(entry, when, when);
  };
  visit(file);
}

/** A session folder <root>/<project>/<id> with a scratchpad file of `megabytes` MB, all `daysAgo` days old. */
function sessionFolder(h: string, project: string, id: string, daysAgo: number, megabytes = 1): string {
  const folder = path.join(scratchRoot(h), project, id);
  bigFile(path.join(folder, 'scratchpad', 'notes.bin'), megabytes);
  age(folder, daysAgo);
  return folder;
}

/** The clean-up of the scratch that auto-clean leaves to a process of its own, run here and now. */
const cleanScratchNow = (h: string) => runInProcess(h, h, 'worktrees', 'clean-scratch', '--session', SESSION);

/** auto-clean, once the clean-up of the scratch it leaves to a process of its own has run. */
const clean = async (h: string, ...args: string[]) => {
  ok(await runInProcess(h, h, 'worktrees', 'clean-scratch', ...args));
  return await runInProcess(h, h, 'worktrees', 'auto-clean', ...args);
};

test('auto-clean deletes a session folder whose newest file is 7 days old or more, then its project folder once empty, and names what it freed', async (t) => {
  const h = home(t);
  const old = sessionFolder(h, '-Users-me-app', OTHER, 8, 120);

  const stdout = ok(await clean(h, '--session', SESSION));

  assert.equal(existsSync(old), false);
  assert.equal(existsSync(path.dirname(old)), false);
  assert.ok(existsSync(scratchRoot(h)));
  assert.equal(stdout, 'Freed 0.1 GB: old session scratch 0.1 GB (1 session).\n');
});

test('auto-clean keeps a recent session folder, and a project folder that still holds one', async (t) => {
  const h = home(t);
  const recent = sessionFolder(h, '-Users-me-app', OTHER, 2);
  const old = sessionFolder(h, '-Users-me-app', THIRD, 9);

  ok(await clean(h, '--session', SESSION));

  assert.ok(existsSync(recent));
  assert.equal(existsSync(old), false);
});

test('auto-clean keeps an old session folder that holds one recent file, however deep', async (t) => {
  const h = home(t);
  const folder = sessionFolder(h, '-Users-me-app', OTHER, 30);
  const fresh = path.join(folder, 'scratchpad/deep/er/still.txt');
  mkdirSync(path.dirname(fresh), { recursive: true });
  writeFileSync(fresh, 'x');
  age(path.join(folder, 'scratchpad/deep'), 30);
  utimesSync(fresh, new Date(), new Date());

  assert.deepEqual(await clean(h, '--session', SESSION), { status: 0, stdout: '', stderr: '' });
  assert.ok(existsSync(fresh));
});

test("auto-clean keeps the current session's folder however old it is", async (t) => {
  const h = home(t);
  const own = sessionFolder(h, '-Users-me-app', SESSION, 30);

  assert.deepEqual(await clean(h, '--session', SESSION), { status: 0, stdout: '', stderr: '' });
  assert.ok(existsSync(own));
});

test('auto-clean keeps an old session folder whose session holds a live claim on a task', async (t) => {
  const h = home(t);
  const main = repository(h, path.join(h, 'repos', 'app'));
  worktreeTask(h, main, { slug: 'epic' });
  ok(await runInProcess(h, worktreeOf(main, 'epic'), 'task', 'claim', '--session', OTHER));
  const claimed = sessionFolder(h, '-Users-me-app', OTHER, 30);

  ok(await clean(h, '--session', SESSION));

  assert.ok(existsSync(claimed));
});

test('auto-clean refuses a session folder that is a symbolic link, and one whose project folder links outside the root, and leaves both targets', async (t) => {
  const h = home(t);
  const outside = path.join(h, 'outside');
  const target = path.join(outside, 'session');
  bigFile(path.join(target, 'scratchpad/notes.bin'), 1);
  age(target, 30);
  mkdirSync(path.join(scratchRoot(h), '-Users-me-app'), { recursive: true });
  symlinkSync(target, path.join(scratchRoot(h), '-Users-me-app', OTHER));
  const project = path.join(outside, 'project');
  bigFile(path.join(project, THIRD, 'scratchpad/notes.bin'), 1);
  age(project, 30);
  symlinkSync(project, path.join(scratchRoot(h), '-Users-me-web'));

  assert.deepEqual(await clean(h, '--session', SESSION), { status: 0, stdout: '', stderr: '' });
  assert.ok(existsSync(path.join(target, 'scratchpad/notes.bin')));
  assert.ok(existsSync(path.join(project, THIRD, 'scratchpad/notes.bin')));
});

test('auto-clean leaves alone a regular file, and a link to a file, whose name is a session id', async (t) => {
  const h = home(t);
  const project = path.join(scratchRoot(h), '-Users-me-app');
  mkdirSync(project, { recursive: true });
  const file = path.join(project, OTHER);
  writeFileSync(file, Buffer.alloc(1_000_000, 1));
  const target = path.join(h, 'outside.bin');
  writeFileSync(target, 'kept');
  symlinkSync(target, path.join(project, THIRD));
  age(project, 30);
  age(target, 30);

  assert.deepEqual(await clean(h, '--session', SESSION), { status: 0, stdout: '', stderr: '' });
  assert.ok(existsSync(file));
  assert.ok(existsSync(path.join(project, THIRD)));
  assert.equal(readFileSync(target, 'utf8'), 'kept');
});

test('clean-scratch deletes a session folder whose newest entry is exactly 7 days old', async (t) => {
  const h = home(t);
  const folder = sessionFolder(h, '-Users-me-app', OTHER, 0);
  const then = new Date('2026-11-01T12:00:00.000Z');
  const visit = (entry: string): void => {
    if (statSync(entry).isDirectory()) for (const name of readdirSync(entry)) visit(path.join(entry, name));
    utimesSync(entry, then, then);
  };
  visit(folder);

  ok(await runInProcessWith(h, h, { clock: fakeClock('2026-11-08T12:00:00.000Z') }, 'worktrees', 'clean-scratch', '--session', SESSION));

  assert.equal(existsSync(folder), false);
});

test('auto-clean leaves alone a folder in a project whose name is not a session id', async (t) => {
  const h = home(t);
  const other = sessionFolder(h, '-Users-me-app', 'tasks', 30);

  assert.deepEqual(await clean(h, '--session', SESSION), { status: 0, stdout: '', stderr: '' });
  assert.ok(existsSync(other));
});

test('auto-clean names the orphans and the old scratch it freed in one line', async (t) => {
  const h = home(t);
  repoWithOrphan(h, 'app', 'fix-login');
  sessionFolder(h, '-Users-me-app', OTHER, 8, 120);
  sessionFolder(h, '-Users-me-app', THIRD, 8, 1);

  const stdout = ok(await clean(h, '--session', SESSION));

  assert.equal(stdout, 'Freed 0.2 GB: orphan build folders 0.1 GB (app), old session scratch 0.1 GB (2 sessions).\n');
});

test('auto-clean --json gives what it freed and the line', async (t) => {
  const h = home(t);
  sessionFolder(h, '-Users-me-app', OTHER, 8, 120);
  ok(await cleanScratchNow(h));
  const answer = JSON.parse(ok(await runInProcess(h, h, 'worktrees', 'auto-clean', '--session', SESSION, '--json'))) as { ok: boolean; message?: string };
  assert.equal(answer.ok, true);
  assert.equal(answer.message, 'Freed 0.1 GB: old session scratch 0.1 GB (1 session).');
  const none = JSON.parse(ok(await runInProcess(h, h, 'worktrees', 'auto-clean', '--session', SESSION, '--json'))) as { ok: boolean; message?: string };
  assert.equal(none.ok, true);
  assert.equal(none.message, undefined);
});

// Recording a PR opened outside `ledger task pr`

const PR = 'https://github.com/me/app/pull/7';

function stubGh(h: string, script: string): void {
  const file = path.join(h, 'stub-bin/gh');
  writeFileSync(file, `#!/bin/sh\n${script}\n`);
  chmodSync(file, 0o755);
}

const ONE_PR = `[{"state":"OPEN","number":7,"isCrossRepository":false,"url":"${PR}"}]`;

/**
 * The task epic with an ignored build folder in its worktree, in a repo whose origin is `origin`, and a gh that logs
 * each call, lists `prs` for the branch me/epic, and answers `gh repo view` by running `repoView`.
 */
function openedPr(t: TestContext, prs: string, { origin = 'git@github.com:me/app.git', repoView = `echo '{"defaultBranchRef":{"name":"main"}}'`, h = home(t) } = {}) {
  const main = repository(h, path.join(h, 'repos', 'app'));
  setOrigin(h, main, origin);
  writeFileSync(path.join(main, '.git/info/exclude'), '.claude/\nbuild/\n');
  const file = worktreeTask(h, main, { slug: 'epic' });
  const worktree = worktreeOf(main, 'epic');
  bigFile(path.join(worktree, 'build/out.bin'));
  if (!isReal()) fakeCheckoutAt(fake, worktree).checkout.status = IGNORED_BUILD;
  stubGh(h, `echo "$*" >> '${path.join(h, 'gh-calls')}'\ncase "$*" in "repo view"*) ${repoView} ;; *"pr list --head me/epic "*) echo '${prs}' ;; *) echo '[]' ;; esac`);
  return { h, main, file, worktree };
}

const ghCalls = (h: string): string[] => readFileSync(path.join(h, 'gh-calls'), 'utf8').trim().split('\n');

test('task auto-pr records the open PR gh lists for the task branch, as task pr does: the task waits and its worktree is shed', async (t) => {
  const { h, file, worktree } = openedPr(t, `[{"state":"OPEN","number":7,"isCrossRepository":false,"url":"${PR}"}]`);

  const stdout = ok(await runInProcess(h, worktree, 'task', 'auto-pr', worktree));

  const ledgerText = readLedgerFile(file);
  assert.match(ledgerText, new RegExp(`^- pr: ${PR}$`, 'm'));
  assert.match(ledgerText, /^- status: waiting /m);
  assert.equal(existsSync(path.join(worktree, 'build')), false);
  assert.match(stdout, new RegExp(`^Recorded PR ${PR} on epic; the task is waiting\\.$`, 'm'));
});

test('task auto-pr leaves a task with a recorded PR alone, and does not ask gh', async (t) => {
  const { h, file, worktree } = openedPr(t, `[{"state":"OPEN","number":8,"url":"https://github.com/me/app/pull/8"}]`);
  ok(await runInProcess(h, worktree, 'task', 'pr', PR));
  bigFile(path.join(worktree, 'build/out.bin'));
  const before = readLedgerFile(file);
  rmSync(path.join(h, 'gh-calls'), { force: true });

  assert.deepEqual(await runInProcess(h, worktree, 'task', 'auto-pr', worktree), { status: 0, stdout: '', stderr: '' });
  assert.equal(readLedgerFile(file), before);
  assert.ok(existsSync(path.join(worktree, 'build/out.bin')));
  assert.equal(existsSync(path.join(h, 'gh-calls')), false);
});

test('task auto-pr with no open PR for the branch, or a gh that fails, does nothing and prints nothing', async (t) => {
  for (const prs of ['[]', `[{"state":"MERGED","number":3,"url":"https://github.com/me/app/pull/3"}]`, 'not json']) {
    const { h, file, worktree } = openedPr(t, prs);
    const before = readLedgerFile(file);
    assert.deepEqual(await runInProcess(h, worktree, 'task', 'auto-pr', worktree), { status: 0, stdout: '', stderr: '' }, prs);
    assert.equal(readLedgerFile(file), before);
    assert.ok(existsSync(path.join(worktree, 'build/out.bin')));
  }
});

test('task auto-pr records a PR only from the same repo: one from a fork, or one gh does not say is from the same repo, is left', async (t) => {
  for (const cross of ['"isCrossRepository":true,', '']) {
    const { h, file, worktree } = openedPr(t, `[{"state":"OPEN","number":7,${cross}"url":"${PR}"}]`);
    const before = readLedgerFile(file);
    assert.deepEqual(await runInProcess(h, worktree, 'task', 'auto-pr', worktree), { status: 0, stdout: '', stderr: '' }, cross);
    assert.equal(readLedgerFile(file), before);
  }
});

test('task auto-pr asks gh about the GitHub repo that origin names, whatever the form of its address', async (t) => {
  for (const origin of ['git@github.com:me/app.git', 'https://github.com/me/app.git', 'ssh://git@github.com/me/app', 'https://github.com/me/app/']) {
    const { h, file, worktree } = openedPr(t, ONE_PR, { origin });

    ok(await runInProcess(h, worktree, 'task', 'auto-pr', worktree));

    assert.match(readLedgerFile(file), new RegExp(`^- pr: ${PR}$`, 'm'), origin);
    assert.ok(ghCalls(h).includes('repo view me/app --json defaultBranchRef'), ghCalls(h).join('\n'));
    assert.ok(
      ghCalls(h).some((call) => call.startsWith('pr list --head me/epic ') && call.endsWith(' --repo me/app')),
      ghCalls(h).join('\n'),
    );
  }
});

test('task auto-pr records nothing, and asks gh nothing, when origin names no repo on github.com', async (t) => {
  for (const origin of ['/srv/git/app.git', 'https://gitlab.com/me/app.git', 'https://github.com/me']) {
    const { h, file, worktree } = openedPr(t, ONE_PR, { origin });
    const before = readLedgerFile(file);

    assert.deepEqual(await runInProcess(h, worktree, 'task', 'auto-pr', worktree), { status: 0, stdout: '', stderr: '' }, origin);
    assert.equal(readLedgerFile(file), before, origin);
    assert.ok(existsSync(path.join(worktree, 'build/out.bin')), origin);
    assert.equal(existsSync(path.join(h, 'gh-calls')), false, origin);
  }
});

test('task auto-pr records nothing when gh lists two open PRs from the same repo for the branch', async (t) => {
  const { h, file, worktree } = openedPr(t, `[{"state":"OPEN","number":7,"isCrossRepository":false,"url":"${PR}"},{"state":"OPEN","number":8,"isCrossRepository":false,"url":"https://github.com/me/app/pull/8"}]`);
  const before = readLedgerFile(file);

  assert.deepEqual(await runInProcess(h, worktree, 'task', 'auto-pr', worktree), { status: 0, stdout: '', stderr: '' });
  assert.equal(readLedgerFile(file), before);
  assert.ok(existsSync(path.join(worktree, 'build/out.bin')));
});

test('task auto-pr asks gh for more than its default 30 PRs, and records nothing when a second open PR from the same repo comes after them', async (t) => {
  const { h, file, worktree } = openedPr(t, ONE_PR);
  const second = `{"state":"OPEN","number":8,"isCrossRepository":false,"url":"https://github.com/me/app/pull/8"}`;
  stubGh(h, `echo "$*" >> '${path.join(h, 'gh-calls')}'\ncase "$*" in "repo view"*) echo '{"defaultBranchRef":{"name":"main"}}' ;; *"pr list --head me/epic "*"--limit 100"*) echo '[${ONE_PR.slice(1, -1)},${second}]' ;; *"pr list --head me/epic "*) echo '${ONE_PR}' ;; *) echo '[]' ;; esac`);
  const before = readLedgerFile(file);

  assert.deepEqual(await runInProcess(h, worktree, 'task', 'auto-pr', worktree), { status: 0, stdout: '', stderr: '' });
  assert.equal(readLedgerFile(file), before);
});

test('task auto-pr records the one PR from the same repo when a fork has an open PR from a branch of that name too', async (t) => {
  const { h, file, worktree } = openedPr(t, `[{"state":"OPEN","number":9,"isCrossRepository":true,"url":"https://github.com/me/app/pull/9"},${ONE_PR.slice(1, -1)}]`);

  ok(await runInProcess(h, worktree, 'task', 'auto-pr', worktree));

  assert.match(readLedgerFile(file), new RegExp(`^- pr: ${PR}$`, 'm'));
});

test('task auto-pr takes the default branch from gh before origin/HEAD, and records no PR from the branch gh names', async (t) => {
  const { h, file, worktree } = openedPr(t, ONE_PR, { repoView: `echo '{"defaultBranchRef":{"name":"me/epic"}}'` });
  const before = readLedgerFile(file);

  assert.deepEqual(await runInProcess(h, worktree, 'task', 'auto-pr', worktree), { status: 0, stdout: '', stderr: '' });
  assert.equal(readLedgerFile(file), before);
  assert.ok(existsSync(path.join(worktree, 'build/out.bin')));
});

test('task auto-pr takes the default branch from origin/HEAD when gh cannot name it, and records nothing when neither can', async (t) => {
  const fallback = openedPr(t, ONE_PR, { repoView: 'exit 1' });
  ok(await runInProcess(fallback.h, fallback.worktree, 'task', 'auto-pr', fallback.worktree));
  assert.match(readLedgerFile(fallback.file), new RegExp(`^- pr: ${PR}$`, 'm'));

  const unknown = openedPr(t, ONE_PR, { repoView: 'exit 1' });
  delete fakeCheckoutAt(fake, unknown.main).repo.originHead;
  const before = readLedgerFile(unknown.file);
  assert.deepEqual(await runInProcess(unknown.h, unknown.worktree, 'task', 'auto-pr', unknown.worktree), { status: 0, stdout: '', stderr: '' });
  assert.equal(readLedgerFile(unknown.file), before);
});

test('task auto-pr writes nothing and sheds nothing when the worktree changed branch while gh was asked', async (t) => {
  const { h, file, worktree } = openedPr(t, '[]', { h: realHome(t) });
  stubGh(h, `case "$*" in "repo view"*) echo '{"defaultBranchRef":{"name":"main"}}' ;; *"pr list --head me/epic "*) git checkout --quiet -b me/other; echo '${ONE_PR}' ;; *) echo '[]' ;; esac`);
  const before = readLedgerFile(file);

  assert.deepEqual(await runInProcess(h, worktree, 'task', 'auto-pr', worktree), { status: 0, stdout: '', stderr: '' });
  assert.equal(readLedgerFile(file), before);
  assert.ok(existsSync(path.join(worktree, 'build/out.bin')));
});

test('task auto-pr leaves a task worked in the main checkout alone', async (t) => {
  const h = home(t);
  const main = repository(h, path.join(h, 'repos', 'app'));
  setOrigin(h, main, 'git@github.com:me/app.git');
  const { repo } = fakeCheckoutAt(fake, main);
  repo.refs = { ...repo.refs, 'refs/heads/me/epic': repo.refs?.['refs/heads/main'] ?? assert.fail('no main branch') };
  repo.branch = 'me/epic';
  const file = putActive(h, main, 'epic', ledgerText({ slug: 'epic', worktree: main, branch: 'me/epic', base: 'origin/main @ 1234567' }));
  stubGh(h, `case "$*" in *"pr list --head me/epic "*) echo '[{"state":"OPEN","number":7,"isCrossRepository":false,"url":"${PR}"}]' ;; *) echo '[]' ;; esac`);
  const before = readLedgerFile(file);

  assert.deepEqual(await runInProcess(h, main, 'task', 'auto-pr', main), { status: 0, stdout: '', stderr: '' });
  assert.equal(readLedgerFile(file), before);
});

test('task auto-pr leaves a task whose worktree is on the default branch alone', async (t) => {
  const { h, file, worktree } = openedPr(t, '[]');
  const main = path.dirname(path.dirname(path.dirname(worktree)));
  const { repo } = fakeCheckoutAt(fake, main);
  repo.head = repo.refs?.['refs/heads/main'] ?? assert.fail('no main branch');
  delete repo.branch;
  fakeCheckoutAt(fake, worktree).checkout.branch = 'main';
  stubGh(h, `case "$*" in *"pr list --head main "*) echo '[{"state":"OPEN","number":7,"isCrossRepository":false,"url":"${PR}"}]' ;; *) echo '[]' ;; esac`);
  const before = readLedgerFile(file);

  assert.deepEqual(await runInProcess(h, worktree, 'task', 'auto-pr', worktree), { status: 0, stdout: '', stderr: '' });
  assert.equal(readLedgerFile(file), before);
});

test('task auto-pr keeps a PR that ledger task pr recorded while it asked gh', async (t) => {
  const { h, file, worktree } = openedPr(t, '[]', { h: realHome(t) });
  const theirs = 'https://github.com/me/app/pull/8';
  stubGh(
    h,
    `case "$*" in *"pr list --head me/epic "*) "${LEDGER_BIN}" task pr ${theirs} >/dev/null 2>&1; echo '[{"state":"OPEN","number":7,"isCrossRepository":false,"url":"${PR}"}]' ;; *) echo '[]' ;; esac`,
  );

  assert.deepEqual(await runInProcess(h, worktree, 'task', 'auto-pr', worktree), { status: 0, stdout: '', stderr: '' });
  assert.match(readLedgerFile(file), new RegExp(`^- pr: ${theirs}$`, 'm'));
});

// Safety of the scratch root and of each delete

test('auto-clean does nothing when the scratch root is a symbolic link', async (t) => {
  const h = home(t);
  const real = path.join(h, 'elsewhere');
  const old = path.join(real, '-Users-me-app', OTHER);
  bigFile(path.join(old, 'scratchpad/notes.bin'), 1);
  age(old, 30);
  symlinkSync(real, scratchRoot(h));

  assert.deepEqual(await clean(h, '--session', SESSION), { status: 0, stdout: '', stderr: '' });
  assert.ok(existsSync(old));
});

test('auto-clean does nothing when the scratch root belongs to another user', async (t) => {
  const h = home(t);
  const old = sessionFolder(h, '-Users-me-app', OTHER, 30);
  const { getuid } = process;
  const uid = getuid?.() ?? 0;
  process.getuid = () => uid + 1;
  try {
    assert.deepEqual(await runInProcess(h, h, 'worktrees', 'clean-scratch', '--session', SESSION), { status: 0, stdout: '', stderr: '' });
  } finally {
    process.getuid = getuid;
  }
  assert.ok(existsSync(old));
});

test('auto-clean matches session ids regardless of case: it keeps the own and the claimed session in upper case', async (t) => {
  const h = home(t);
  const main = repository(h, path.join(h, 'repos', 'app'));
  worktreeTask(h, main, { slug: 'epic' });
  const current = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const claimer = 'ffffffff-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  ok(await runInProcess(h, worktreeOf(main, 'epic'), 'task', 'claim', '--session', claimer.toUpperCase()));
  const own = sessionFolder(h, '-Users-me-app', current.toUpperCase(), 30);
  const claimed = sessionFolder(h, '-Users-me-web', claimer, 30);

  ok(await clean(h, '--session', current));

  assert.ok(existsSync(own));
  assert.ok(existsSync(claimed));
});

/** clean in this process, with `between` run after each session folder is measured and before it is deleted. */
async function cleanWith(t: TestContext, h: string, between: (folder: string) => void) {
  onScratchMeasuredForTests(between);
  t.after(() => onScratchMeasuredForTests(undefined));
  ok(await runInProcess(h, h, 'worktrees', 'clean-scratch', '--session', SESSION));
  return runInProcess(h, h, 'worktrees', 'auto-clean', '--session', SESSION);
}

/** Makes lstat say, for the rest of the test, that another user owns `file`. */
function ownedByAnother(t: TestContext, file: string): void {
  const real = fs.lstatSync as (...args: unknown[]) => fs.Stats | undefined;
  t.mock.method(fs, 'lstatSync', (...args: unknown[]) => {
    const stat = real(...args);
    if (stat !== undefined && args[0] === file) stat.uid += 1;
    return stat;
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
}

test('auto-clean keeps a session folder in which a file deep inside was written after the folder was measured', async (t) => {
  const h = home(t);
  const old = sessionFolder(h, '-Users-me-app', OTHER, 30);
  const deep = path.join(old, 'scratchpad/deep/er/notes.txt');
  mkdirSync(path.dirname(deep), { recursive: true });
  writeFileSync(deep, 'old');
  age(old, 30);

  const ran = await cleanWith(t, h, () => writeFileSync(deep, 'written since'));

  assert.equal(ran.stdout, '');
  assert.equal(readFileSync(deep, 'utf8'), 'written since');
});

test('clean-scratch does nothing when LEDGER_SCRATCH_ROOT names a symbolic link with a trailing slash', async (t) => {
  const h = home(t);
  const real = path.join(h, 'elsewhere');
  const old = path.join(real, '-Users-me-app', OTHER);
  bigFile(path.join(old, 'scratchpad/notes.bin'), 1);
  age(old, 30);
  symlinkSync(real, scratchRoot(h));

  const ran = await runInProcessWith(h, h, { env: { LEDGER_SCRATCH_ROOT: `${scratchRoot(h)}/` } }, 'worktrees', 'clean-scratch', '--session', SESSION);

  assert.deepEqual(ran, { status: 0, stdout: '', stderr: '' });
  assert.ok(existsSync(old));
});

test('clean-scratch does nothing when a folder above LEDGER_SCRATCH_ROOT is a symbolic link', async (t) => {
  const h = home(t);
  const real = path.join(h, 'elsewhere');
  const old = path.join(real, 'tmp-claude', '-Users-me-app', OTHER);
  bigFile(path.join(old, 'scratchpad/notes.bin'), 1);
  age(old, 30);
  symlinkSync(real, path.join(h, 'link'));

  const ran = await runInProcessWith(h, h, { env: { LEDGER_SCRATCH_ROOT: path.join(h, 'link', 'tmp-claude') } }, 'worktrees', 'clean-scratch', '--session', SESSION);

  assert.deepEqual(ran, { status: 0, stdout: '', stderr: '' });
  assert.ok(existsSync(old));
});

test('clean-scratch keeps a session folder that holds an entry of another user, however deep', async (t) => {
  const h = home(t);
  const old = sessionFolder(h, '-Users-me-app', OTHER, 30);
  const theirs = path.join(old, 'scratchpad/deep/theirs.txt');
  mkdirSync(path.dirname(theirs), { recursive: true });
  writeFileSync(theirs, 'x');
  age(old, 30);
  ownedByAnother(t, theirs);

  ok(await runInProcess(h, h, 'worktrees', 'clean-scratch', '--session', SESSION));

  assert.ok(existsSync(theirs));
});

test('clean-scratch keeps a session folder whose project folder belongs to another user', async (t) => {
  const h = home(t);
  const old = sessionFolder(h, '-Users-me-app', OTHER, 30);
  ownedByAnother(t, path.dirname(old));

  ok(await runInProcess(h, h, 'worktrees', 'clean-scratch', '--session', SESSION));

  assert.ok(existsSync(path.join(old, 'scratchpad/notes.bin')));
});

test('clean-scratch deletes nothing while the folder of the active ledgers cannot be read, as the claims in it are then not known', async (t) => {
  const h = home(t);
  const main = repository(h, path.join(h, 'repos', 'app'));
  worktreeTask(h, main, { slug: 'epic' });
  const active = path.join(h, '.claude', 'ledger-active');
  const old = sessionFolder(h, '-Users-me-app', OTHER, 30);
  chmodSync(active, 0o000);

  try {
    ok(await cleanScratchNow(h));
  } finally {
    chmodSync(active, 0o755);
  }

  assert.ok(existsSync(old));
});

test('clean-scratch deletes an old session folder when there is no folder of active ledgers at all', async (t) => {
  const h = home(t);
  const old = sessionFolder(h, '-Users-me-app', OTHER, 30);
  assert.equal(existsSync(path.join(h, '.claude', 'ledger-active')), false);

  ok(await cleanScratchNow(h));

  assert.equal(existsSync(old), false);
});

test('clean-scratch deletes nothing while an active ledger cannot be read, as a claim it holds is then not known', async (t) => {
  const h = home(t);
  const main = repository(h, path.join(h, 'repos', 'app'));
  writeFileSync(worktreeTask(h, main, { slug: 'epic' }), 'not a task record\n');
  const old = sessionFolder(h, '-Users-me-app', OTHER, 30);

  ok(await cleanScratchNow(h));

  assert.ok(existsSync(old));
});

test('auto-clean keeps a session folder whose session claimed a task after the folder was measured', async (t) => {
  const h = realHome(t);
  const main = repository(h, path.join(h, 'repos', 'app'));
  worktreeTask(h, main, { slug: 'epic' });
  const old = sessionFolder(h, '-Users-me-app', OTHER, 30);

  const ran = await cleanWith(t, h, () => ok(ledger(h, worktreeOf(main, 'epic'), 'task', 'claim', '--session', OTHER)));

  assert.equal(ran.stdout, '');
  assert.ok(existsSync(old));
});

test('auto-clean keeps a session folder that was used after it was measured', async (t) => {
  const h = home(t);
  const old = sessionFolder(h, '-Users-me-app', OTHER, 30);

  const ran = await cleanWith(t, h, (folder) => utimesSync(folder, new Date(), new Date()));

  assert.equal(ran.stdout, '');
  assert.ok(existsSync(old));
});

test('auto-clean keeps what a session folder resolves to once its project folder became a link outside the root after it was measured', async (t) => {
  const h = home(t);
  const old = sessionFolder(h, '-Users-me-app', OTHER, 30);
  const outside = path.join(h, 'outside-project');

  await cleanWith(t, h, (folder) => {
    renameSync(path.dirname(folder), outside);
    symlinkSync(outside, path.dirname(folder));
  });

  assert.ok(existsSync(path.join(old, 'scratchpad/notes.bin')));
});

test('auto-clean never deletes a session folder in place when it cannot move it to the trash', async (t) => {
  const h = home(t);
  const old = sessionFolder(h, '-Users-me-app', OTHER, 30);
  chmodSync(scratchRoot(h), 0o555);
  let ran;
  try {
    ran = await clean(h, '--session', SESSION);
  } finally {
    chmodSync(scratchRoot(h), 0o755);
  }

  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stdout, '');
  assert.ok(existsSync(path.join(old, 'scratchpad/notes.bin')));
});

test('auto-clean keeps a session folder that is not owned by the user it runs as', async (t) => {
  const h = home(t);
  const old = sessionFolder(h, '-Users-me-app', OTHER, 30);
  const { getuid } = process;
  const uid = getuid?.() ?? 0;
  t.after(() => {
    process.getuid = getuid;
  });

  const ran = await cleanWith(t, h, () => {
    process.getuid = () => uid + 1;
  });

  assert.equal(ran.stdout, '');
  assert.ok(existsSync(path.join(old, 'scratchpad/notes.bin')));
});

// The scratch, cleaned in a process of its own

const lockOf = (h: string): string => path.join(h, '.claude', 'ledger-scratch-clean.lock');

test('auto-clean deletes no session folder itself', async (t) => {
  const h = home(t);
  const old = sessionFolder(h, '-Users-me-app', OTHER, 30);

  assert.deepEqual(await runInProcessWith(h, h, { env: { LEDGER_TEST_NO_BACKGROUND_CLEAN: '1' } }, 'worktrees', 'auto-clean', '--session', SESSION), { status: 0, stdout: '', stderr: '' });
  assert.ok(existsSync(old));
});

/** Whether a clean-up of the scratch that keeps the folder of `session` still runs. */
const cleaningFor = (session: string): boolean => spawnSync('ps', ['-A', '-ww', '-o', 'command='], { encoding: 'utf8' }).stdout.includes(`clean-scratch --session ${session}`);

test('auto-clean starts a process that deletes an old session folder of more than 20,000 files and the old ones after it, and the next auto-clean names what that freed', async (t) => {
  const h = home(t);
  const session = randomUUID();
  t.after(() => until(() => !cleaningFor(session), 'the end of the clean-up of the scratch'));
  const large = sessionFolder(h, '-Users-me-app', OTHER, 30);
  for (let folder = 0; folder < 101; folder += 1) {
    const files = path.join(large, 'scratchpad', `part-${folder}`);
    mkdirSync(files, { recursive: true });
    for (let file = 0; file < 200; file += 1) writeFileSync(path.join(files, `${file}.txt`), '');
  }
  age(large, 30);
  sessionFolder(h, '-Users-me-web', THIRD, 30, 120);

  const started = spawnSync(LEDGER_BIN, ['worktrees', 'auto-clean', '--session', session], { cwd: h, env: { ...commandEnv(h), LEDGER_TEST_NO_BACKGROUND_CLEAN: '' }, encoding: 'utf8' });
  await until(() => readdirSync(scratchRoot(h)).length === 0 && !existsSync(lockOf(h)), 'the clean-up of the scratch');

  assert.deepEqual({ status: started.status, stdout: started.stdout, stderr: started.stderr }, { status: 0, stdout: '', stderr: '' });
  assert.match(ok(await runInProcess(h, h, 'worktrees', 'auto-clean', '--session', SESSION)), /^Freed \d+\.\d GB: old session scratch \d+\.\d GB \(2 sessions\)\.\n$/);
});

test('clean-scratch deletes what it moved to the trash before it returns, with no rm process to wait for', async (t) => {
  const h = home(t);
  sessionFolder(h, '-Users-me-app', OTHER, 30);
  writeFileSync(path.join(h, 'stub-bin/rm'), '#!/bin/sh\nexit 0\n');
  chmodSync(path.join(h, 'stub-bin/rm'), 0o755);

  ok(await cleanScratchNow(h));

  assert.deepEqual(readdirSync(scratchRoot(h)), []);
});

test('the next auto-clean names no session folder that clean-scratch could not delete whole', async (t) => {
  const h = home(t);
  const stuck = sessionFolder(h, '-Users-me-app', OTHER, 30, 120);
  const locked = path.join(stuck, 'scratchpad/locked');
  bigFile(path.join(locked, 'kept.bin'), 1);
  chmodSync(locked, 0o555);
  age(stuck, 30);

  try {
    ok(await cleanScratchNow(h));

    assert.equal(ok(await runInProcess(h, h, 'worktrees', 'auto-clean', '--session', SESSION)), '');
  } finally {
    spawnSync('chmod', ['-R', 'u+w', scratchRoot(h)]);
  }
});

test('a clean-up of the scratch that cannot write what it freed keeps what the earlier ones freed for the next auto-clean', async (t) => {
  const h = home(t);
  sessionFolder(h, '-Users-me-app', OTHER, 8, 120);
  ok(await cleanScratchNow(h));
  sessionFolder(h, '-Users-me-web', THIRD, 8, 1);
  const result = path.join(h, '.claude', 'ledger-scratch-freed.json');
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (to === result) throw Object.assign(new Error(`EIO: i/o error, rename '${String(from)}' -> '${result}'`), { code: 'EIO' });
    rename(from, to);
  });
  syncBuiltinESMExports();
  try {
    await runInProcess(h, h, 'worktrees', 'clean-scratch', '--session', SESSION).catch(() => undefined);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }

  assert.equal(ok(await runInProcess(h, h, 'worktrees', 'auto-clean', '--session', SESSION)), 'Freed 0.1 GB: old session scratch 0.1 GB (1 session).\n');
});

test('the next auto-clean names what each clean-up of the scratch since the last freed, summed, and the one after names it no more', async (t) => {
  const h = home(t);
  sessionFolder(h, '-Users-me-app', OTHER, 8, 120);
  ok(await cleanScratchNow(h));
  sessionFolder(h, '-Users-me-web', THIRD, 8, 1);
  ok(await cleanScratchNow(h));

  assert.equal(ok(await runInProcess(h, h, 'worktrees', 'auto-clean', '--session', SESSION)), 'Freed 0.1 GB: old session scratch 0.1 GB (2 sessions).\n');
  assert.equal(ok(await runInProcess(h, h, 'worktrees', 'auto-clean', '--session', SESSION)), '');
});

test('a clean-up of the scratch does nothing while another holds its lock', async (t) => {
  const h = home(t);
  const old = sessionFolder(h, '-Users-me-app', OTHER, 30);

  withLock(path.join(h, '.claude', 'ledger-scratch-clean'), () => ok(ledger(h, h, 'worktrees', 'clean-scratch', '--session', SESSION)));

  assert.ok(existsSync(old));
  assert.equal(ok(await runInProcess(h, h, 'worktrees', 'auto-clean', '--session', SESSION)), '');
});

test('a clean-up of the scratch takes over a lock whose process is gone', async (t) => {
  const h = home(t);
  const old = sessionFolder(h, '-Users-me-app', OTHER, 30);
  writeFileSync(lockOf(h), JSON.stringify({ pid: spawnSync('true').pid, since: new Date().toISOString() }));

  ok(await cleanScratchNow(h));

  assert.equal(existsSync(old), false);
  assert.equal(existsSync(lockOf(h)), false);
});

// Orphans: the main checkout and every repo

test('auto-clean keeps the build folder of the main checkout whatever the case of its name', async (t) => {
  const h = home(t);
  const main = repository(h, path.join(h, 'repos', 'app'));
  worktreeTask(h, main, { slug: 'fix-login' });
  const kept = path.join(buildRoot(main), '.Main');
  bigFile(path.join(kept, 'Debug-sim/Build/app.o'), 1);

  assert.deepEqual(await clean(h), { status: 0, stdout: '', stderr: '' });
  assert.ok(existsSync(kept));
});

test('auto-clean finds a repo whose checkout a stale task of another repo also names', async (t) => {
  const h = home(t);
  const app = repoWithOrphan(h, 'app', 'fix-login');
  const stale: Fields = { slug: 'stale', worktree: worktreeOf(app.main, 'stale'), branch: 'me/stale', base: 'origin/main @ 1234567' };
  putActive(h, app.main, 'stale', ledgerText(stale), '/0-a-repo-gone-since');

  ok(await clean(h));

  assert.equal(existsSync(path.join(app.root, 'gone')), false);
});

test("auto-clean finds the repo of a child task whose checkout only its parent's Children entry names", async (t) => {
  const h = home(t);
  const app = repository(h, path.join(h, 'repos', 'app'));
  const web = repository(h, path.join(h, 'repos', 'web'));
  const epic = worktreeTask(h, app, { slug: 'epic' });
  writeLedgerFile(epic, ledgerText({ slug: 'epic', worktree: worktreeOf(app, 'epic'), branch: 'me/epic', base: 'origin/main @ 1234567', children: [`- kid @ ${web}`] }));
  const kid = path.join(storeFolder(h, 'ledger-backlog', web), 'kid.md');
  mkdirSync(path.dirname(kid), { recursive: true });
  writeFileSync(kid, ledgerText({ slug: 'kid', branch: 'kid', parent: `epic @ ${app}` }));
  const orphan = path.join(buildRoot(web), 'gone');
  bigFile(path.join(orphan, 'Debug-sim/Build/app.o'));

  ok(await clean(h));

  assert.equal(existsSync(orphan), false);
});

// One line for all a clean-up freed

const finishedText = (fields: Fields): string => ledgerText(fields).replace('| 2 | implement | todo |', '| 2 | implement | done |');

test('auto-clean --worktree prunes the build folders of its finished task too, and names all it freed in one line', async (t) => {
  const h = home(t);
  const main = repository(h, path.join(h, 'repos', 'app'));
  writeFileSync(path.join(main, '.git/info/exclude'), '.claude/\nbuild/\n');
  const file = worktreeTask(h, main, { slug: 'epic' });
  const worktree = worktreeOf(main, 'epic');
  writeLedgerFile(file, finishedText({ slug: 'epic', worktree, branch: 'me/epic', base: 'origin/main @ 1234567' }));
  bigFile(path.join(buildRoot(main), 'gone', 'Debug-sim/Build/app.o'));
  bigFile(path.join(worktree, 'build/out.bin'), 120);
  fakeCheckoutAt(fake, worktree).checkout.status = IGNORED_BUILD;
  sessionFolder(h, '-Users-me-app', OTHER, 8, 120);
  ok(await cleanScratchNow(h));

  const answer = JSON.parse(ok(await runInProcess(h, h, 'worktrees', 'auto-clean', '--session', SESSION, '--worktree', worktree, '--json'))) as { finished?: boolean; message?: string };

  assert.equal(existsSync(path.join(worktree, 'build')), false);
  assert.equal(answer.finished, true);
  assert.match(
    String(answer.message),
    /^Freed \d+\.\d GB: build folders of the finished task \d+\.\d GB \(epic\), orphan build folders \d+\.\d GB \(app\), old session scratch \d+\.\d GB \(1 session\)\.$/,
  );
});

test('auto-clean --worktree of an unfinished task prunes nothing of it, says it is not finished, and prints nothing when nothing else was freed', async (t) => {
  const h = home(t);
  const main = repository(h, path.join(h, 'repos', 'app'));
  writeFileSync(path.join(main, '.git/info/exclude'), '.claude/\nbuild/\n');
  worktreeTask(h, main, { slug: 'epic' });
  const worktree = worktreeOf(main, 'epic');
  bigFile(path.join(worktree, 'build/out.bin'), 1);

  const answer = JSON.parse(ok(await runInProcess(h, h, 'worktrees', 'auto-clean', '--session', SESSION, '--worktree', worktree, '--json'))) as { finished?: boolean; message?: string };

  assert.equal(answer.finished, false);
  assert.equal(answer.message, undefined);
  assert.ok(existsSync(path.join(worktree, 'build/out.bin')));
});

test('auto-clean prints no line when what it freed comes to less than 0.1 GB, and still deletes it', async (t) => {
  const h = home(t);
  const main = repository(h, path.join(h, 'repos', 'app'));
  worktreeTask(h, main, { slug: 'fix-login' });
  const orphan = path.join(buildRoot(main), 'gone');
  bigFile(path.join(orphan, 'Debug-sim/Build/app.o'), 1);
  const old = sessionFolder(h, '-Users-me-app', OTHER, 8, 1);

  assert.deepEqual(await clean(h, '--session', SESSION), { status: 0, stdout: '', stderr: '' });
  assert.equal(existsSync(orphan), false);
  assert.equal(existsSync(old), false);
});

test('auto-clean prints only its own line for a build folder it could not delete when nothing else shows as freed', async (t) => {
  const h = home(t);
  const app = repository(h, path.join(h, 'repos', 'app'));
  const file = worktreeTask(h, app, { slug: 'epic' });
  const worktree = worktreeOf(app, 'epic');
  writeLedgerFile(file, finishedText({ slug: 'epic', worktree, branch: 'me/epic', base: 'origin/main @ 1234567' }));
  const elsewhere = path.join(h, 'elsewhere');
  bigFile(path.join(elsewhere, 'epic/Debug-sim/Build/app.o'));
  symlinkSync(elsewhere, path.join(app, '.claude/worktrees/.build'));
  const web = repository(h, path.join(h, 'repos', 'web'));
  worktreeTask(h, web, { slug: 'fix-login' });
  bigFile(path.join(buildRoot(web), 'gone', 'Debug-sim/Build/app.o'), 1);

  const stdout = ok(await runInProcess(h, h, 'worktrees', 'auto-clean', '--worktree', worktree));

  assert.equal(stdout, '1 build folder of epic could not be deleted; run `ledger worktrees prune epic` to see why.\n');
  assert.ok(existsSync(path.join(elsewhere, 'epic/Debug-sim/Build/app.o')));
});

test('auto-clean prints a build folder it could not delete on a line of its own, after the line on what it freed', async (t) => {
  const h = home(t);
  const app = repository(h, path.join(h, 'repos', 'app'));
  const file = worktreeTask(h, app, { slug: 'epic' });
  const worktree = worktreeOf(app, 'epic');
  writeLedgerFile(file, finishedText({ slug: 'epic', worktree, branch: 'me/epic', base: 'origin/main @ 1234567' }));
  const elsewhere = path.join(h, 'elsewhere');
  bigFile(path.join(elsewhere, 'epic/Debug-sim/Build/app.o'));
  symlinkSync(elsewhere, path.join(app, '.claude/worktrees/.build'));
  const web = repository(h, path.join(h, 'repos', 'web'));
  worktreeTask(h, web, { slug: 'fix-login' });
  bigFile(path.join(buildRoot(web), 'gone', 'Debug-sim/Build/app.o'), 120);

  const stdout = ok(await runInProcess(h, h, 'worktrees', 'auto-clean', '--worktree', worktree));

  assert.equal(stdout, 'Freed 0.1 GB: orphan build folders 0.1 GB (web).\n1 build folder of epic could not be deleted; run `ledger worktrees prune epic` to see why.\n');
});

test('auto-clean prints nothing for a build folder of a finished task that a safety rule kept, as another worktree may use it', async (t) => {
  const h = home(t);
  const app = repository(h, path.join(h, 'repos', 'app'));
  const file = worktreeTask(h, app, { slug: 'epic' });
  const worktree = worktreeOf(app, 'epic');
  assert.equal(addWorktree(app, path.join(h, 'elsewhere/EPIC'), 'me/other', 'main'), undefined);
  const kept = path.join(buildRoot(app), 'epic/Debug-sim/Build/app.o');
  bigFile(kept);
  writeLedgerFile(file, finishedText({ slug: 'epic', worktree, branch: 'me/epic', base: 'origin/main @ 1234567' }));

  assert.deepEqual(await runInProcess(h, h, 'worktrees', 'auto-clean', '--worktree', worktree), { status: 0, stdout: '', stderr: '' });
  assert.ok(existsSync(kept));
});
