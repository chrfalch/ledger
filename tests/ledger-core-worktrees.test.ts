import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { deleteInBackground } from '../tools/ledger/worktrees.js';
import { snapshot } from './helpers.js';
import { backlogTask, fakeCheckoutAt, fakeGitForFile, git, home, runInProcess, lineWith, ok, type Ran } from './ledger-core-fixtures.js';
import { addWorktree, run } from '../tools/ledger/git.js';

/**
 * The git of every test of this file but those that call useRealGit(): those of a process, or of a stub git, and those
 * whose point is which folders git's ignore rules list.
 */
const { fake, realGit: useRealGit, isReal, repository, worktreeTask } = fakeGitForFile();

/** Declares what `git status` lists in the checkout `folder`, which real git reads from the disk. */
function gitLists(folder: string, ...lines: string[]): void {
  if (!isReal()) fakeCheckoutAt(fake, folder).checkout.status = lines;
}

/** A HOME with the repo ~/repos/app, whose build output and .claude/ folders git ignores. */
function setup(t: TestContext) {
  const h = home(t);
  const app = repository(h, path.join(h, 'repos/app'));
  writeFileSync(path.join(app, '.git/info/exclude'), '.claude/\nbuild/\nnode_modules/\n.cache/\n');
  return { h, app };
}

const worktreeOf = (main: string, slug: string): string => path.join(main, '.claude/worktrees', slug);
const buildRoot = (main: string): string => path.join(realpathSync(main), '.claude/worktrees/.build');

/** A file of `megabytes` MB of real blocks, so du counts it; the prune floor is 0.05 GB. */
function bigFile(file: string, megabytes = 55): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, Buffer.alloc(megabytes * 1_000_000, 1));
}

/** The table row of the worktree `name`: the line that starts with it. */
const row = (output: string, name: string): string =>
  output.split('\n').find((line) => line.startsWith(`${name} `)) ?? assert.fail(`no row for ${name} in:\n${output}`);

function smallFile(file: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, 'small');
}

function stubGh(h: string, script: string): void {
  const file = path.join(h, 'stub-bin/gh');
  writeFileSync(file, `#!/bin/sh\n${script}\n`);
  chmodSync(file, 0o755);
}

function failed(ran: Ran, pattern: RegExp): void {
  assert.equal(ran.status, 1, `exit 1 expected; stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  assert.match(ran.stderr, pattern);
}

test('ledger worktrees --help names the table and each subcommand, and each subcommand has its own --help', async (t) => {
  const { h } = setup(t);
  const stdout = ok(await runInProcess(h, h, 'worktrees', '--help'));
  for (const command of ['prune', 'prune-orphans']) assert.match(stdout, new RegExp(`^\\s+${command}\\b`, 'm'));
  assert.doesNotMatch(stdout, /derived-data/);
  assert.match(ok(await runInProcess(h, h, 'worktrees', 'prune', '--help')), /--all[\s\S]*--dry-run|--dry-run[\s\S]*--all/);
  assert.match(ok(await runInProcess(h, h, 'worktrees', 'prune-orphans', '--help')), /--dry-run/);
  assert.match(ok(await runInProcess(h, h, '--help')), /^\s+worktrees\b/m);
});

test('ledger worktrees shows each linked worktree with its last commit, dirty files, ledger role and PR; not the main checkout', async (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'epic', children: ['- part'] });
  backlogTask(h, app, { slug: 'part', parent: 'epic' });
  worktreeTask(h, app, { slug: 'child', parent: 'epic' });
  assert.equal(addWorktree(app, worktreeOf(app, 'bare'), 'me/bare', 'main'), undefined);
  writeFileSync(path.join(worktreeOf(app, 'epic'), 'scratch.txt'), 'x');
  gitLists(worktreeOf(app, 'epic'), '?? scratch.txt');
  stubGh(h, `case "$*" in *"--head me/epic "*) echo '[{"state":"OPEN","number":3}]' ;; *) echo '[]' ;; esac`);
  const stdout = ok(await runInProcess(h, app, 'worktrees'));
  assert.match(stdout, /^Worktrees · 3 worktrees/m);
  const date = run(app, ['log', '-1', '--format=%cs']).stdout.trim();
  const epic = row(stdout, 'epic');
  for (const cell of [date, 'parent of 1', 'OPEN #3']) assert.ok(epic.includes(cell), `${cell} in: ${epic}`);
  assert.match(epic, /\s1\s/);
  assert.ok(row(stdout, 'child').includes('child of epic'));
  assert.match(row(stdout, 'bare'), /\bno\b.*\bnone$/);
  assert.doesNotMatch(stdout, /^app\s/m);
});

test('ledger worktrees shows ? for a PR gh cannot look up, and says why', async (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'epic' });
  const stdout = ok(await runInProcess(h, app, 'worktrees'));
  assert.match(row(stdout, 'epic'), /\?$/);
  assert.match(stdout, /gh pr list/);
});

test("ledger worktrees prune --dry-run lists the ignored build folders and the worktree's folder in .claude/worktrees/.build above 0.05 GB, and changes nothing; prune deletes them", async (t) => {
  useRealGit(t);
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  const worktree = worktreeOf(app, 'fix-login');
  bigFile(path.join(worktree, 'build/out.bin'));
  bigFile(path.join(worktree, 'node_modules/pkg/build/out.bin'));
  smallFile(path.join(worktree, '.cache/small.txt'));
  const xcode = path.join(buildRoot(app), 'fix-login');
  bigFile(path.join(xcode, 'Debug-sim/Build/app.o'));
  const otherXcode = [path.join(buildRoot(app), 'fix-login-2'), path.join(buildRoot(app), '.main')];
  for (const other of otherXcode) bigFile(path.join(other, 'Debug-sim/Build/app.o'));

  const before = snapshot(h);
  const plan = ok(await runInProcess(h, app, 'worktrees', 'prune', 'fix-login', '--dry-run'));
  assert.deepEqual(snapshot(h), before);
  assert.match(plan, /dry run/i);
  assert.match(lineWith(plan, 'build'), /0\.1/);
  assert.match(lineWith(plan, '.claude/worktrees/.build/fix-login '), /0\.1/);
  for (const kept of ['node_modules', '.cache', '.build/fix-login-2', '.build/.main']) assert.ok(!plan.includes(kept) || /never|kept/.test(lineWith(plan, kept)), `${kept} is not planned`);

  const pruned = ok(await runInProcess(h, app, 'worktrees', 'prune', 'fix-login'));
  assert.match(pruned, /freed/);
  assert.equal(existsSync(path.join(worktree, 'build')), false);
  assert.equal(existsSync(xcode), false);
  assert.ok(existsSync(path.join(worktree, 'node_modules/pkg/build/out.bin')));
  assert.ok(existsSync(path.join(worktree, '.cache/small.txt')));
  for (const other of otherXcode) assert.ok(existsSync(other), other);
});

/** The folders whose symbolic link would send a delete in the build root outside the main checkout. */
const LINKABLE = ['.claude', '.claude/worktrees', '.claude/worktrees/.build'];

/** Makes `<app>/<linked>` a symbolic link to an empty folder outside the repo, and returns that folder. */
function linkOut(h: string, app: string, linked: string): string {
  const target = path.join(h, 'elsewhere', linked);
  mkdirSync(target, { recursive: true });
  mkdirSync(path.dirname(path.join(app, linked)), { recursive: true });
  symlinkSync(target, path.join(app, linked));
  return target;
}

test('ledger worktrees prune exits 1 and deletes no build folder in .claude/worktrees/.build when it, or a folder above it, is a symbolic link', async (t) => {
  for (const linked of LINKABLE) {
    const { h, app } = setup(t);
    linkOut(h, app, linked);
    worktreeTask(h, app, { slug: 'fix-login' });
    const object = path.join(app, '.claude/worktrees/.build/fix-login/Debug-sim/Build/app.o');
    bigFile(object);
    const ran = await runInProcess(h, app, 'worktrees', 'prune', 'fix-login');
    assert.equal(ran.status, 1, `${linked}: ${ran.stdout}${ran.stderr}`);
    assert.match(ran.stdout, /is a symbolic link/, linked);
    assert.ok(existsSync(object), linked);
  }
});

test('ledger worktrees prune keeps the build folder of a worktree whose name another worktree shares regardless of case, or whose name is .main', async (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  assert.equal(addWorktree(app, path.join(h, 'elsewhere/Fix-Login'), 'me/other', 'main'), undefined);
  assert.equal(addWorktree(app, worktreeOf(app, '.main'), 'me/dot', 'main'), undefined);
  for (const name of ['fix-login', '.main']) {
    const object = path.join(buildRoot(app), name, 'Debug-sim/Build/app.o');
    bigFile(object);
    const stdout = ok(await runInProcess(h, app, 'worktrees', 'prune', name));
    assert.ok(stdout.includes(`Skipped ${path.join(buildRoot(app), name)}: `), stdout);
    assert.ok(existsSync(object), name);
  }
});

test("ledger worktrees prune skips the worktree's build folder in .claude/worktrees/.build when that folder is a symbolic link, and leaves the link and its target as they were", async (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  const target = path.join(h, 'precious');
  smallFile(path.join(target, 'keep.txt'));
  const link = path.join(buildRoot(app), 'fix-login');
  mkdirSync(path.dirname(link), { recursive: true });
  symlinkSync(target, link);
  // A du that reports 60 MB for any folder, so the link passes the 0.05 GB floor and reaches the safety check.
  writeFileSync(path.join(h, 'stub-bin/du'), '#!/bin/sh\nprintf "58594\\t%s\\n" "$2"\n');
  chmodSync(path.join(h, 'stub-bin/du'), 0o755);
  const stdout = ok(await runInProcess(h, app, 'worktrees', 'prune', 'fix-login'));
  assert.ok(stdout.includes(`Skipped ${link}: it is a symbolic link.`), stdout);
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.ok(existsSync(path.join(target, 'keep.txt')));
});

test('ledger worktrees prune never deletes an ignored build folder of the worktree that is a symbolic link, nor what it points to', async (t) => {
  useRealGit(t);
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  const target = path.join(h, 'precious');
  smallFile(path.join(target, 'keep.txt'));
  const link = path.join(worktreeOf(app, 'fix-login'), 'build');
  symlinkSync(target, link);
  writeFileSync(path.join(h, 'stub-bin/du'), '#!/bin/sh\nprintf "58594\\t%s\\n" "$2"\n');
  chmodSync(path.join(h, 'stub-bin/du'), 0o755);
  for (const args of [['fix-login'], ['--all']]) {
    ok(await runInProcess(h, app, 'worktrees', 'prune', ...args));
    assert.ok(lstatSync(link).isSymbolicLink());
    assert.ok(existsSync(path.join(target, 'keep.txt')));
  }
});

test('ledger worktrees prune exits 1 when a folder could not be deleted, and still prints the report', { skip: process.getuid?.() === 0 }, async (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  const locked = path.join(worktreeOf(app, 'fix-login'), 'build/locked');
  smallFile(path.join(locked, 'out.o'));
  gitLists(worktreeOf(app, 'fix-login'), '!! .claude/', '!! build/');
  writeFileSync(path.join(h, 'stub-bin/du'), '#!/bin/sh\nprintf "58594\\t%s\\n" "$2"\n');
  chmodSync(path.join(h, 'stub-bin/du'), 0o755);
  chmodSync(locked, 0o555);
  // Here, not in t.after: the HOME cleanup registered earlier runs first and could not delete the locked folder.
  try {
    for (const args of [['fix-login'], ['--all']]) {
      const ran = await runInProcess(h, app, 'worktrees', 'prune', ...args);
      assert.equal(ran.status, 1, `prune ${args.join(' ')}: ${ran.stdout}${ran.stderr}`);
      assert.match(ran.stdout, /^Could not delete build: /m);
      assert.ok(existsSync(path.join(locked, 'out.o')));
    }
  } finally {
    chmodSync(locked, 0o755);
  }
});

test('ledger worktrees prune --all --dry-run covers every linked worktree; a worktree with nothing to prune says so', async (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'one' });
  worktreeTask(h, app, { slug: 'two' });
  assert.match(ok(await runInProcess(h, app, 'worktrees', 'prune', '--all', '--dry-run')), /Nothing to prune in any linked worktree\./);
  smallFile(path.join(worktreeOf(app, 'two'), 'build/x'));
  gitLists(worktreeOf(app, 'two'), '!! .claude/', '!! build/');
  assert.match(ok(await runInProcess(h, app, 'worktrees', 'prune', '--all')), /Nothing to prune in any linked worktree\./);
  assert.ok(existsSync(path.join(worktreeOf(app, 'two'), 'build/x')), 'below the floor, so kept');
});

test('ledger worktrees prune refuses an unknown name, a name with --all, and neither', async (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'one' });
  failed(await runInProcess(h, app, 'worktrees', 'prune', 'nosuch'), /^No linked worktree named "nosuch"\. Worktrees: one/m);
  failed(await runInProcess(h, app, 'worktrees', 'prune', 'one', '--all'), /either/i);
  failed(await runInProcess(h, app, 'worktrees', 'prune'), /either/i);
});

/** The build folders of the main checkout, of the linked worktree fix-login, and of the removed worktree gone. */
function orphanWorld(t: TestContext) {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  const root = buildRoot(app);
  for (const name of ['.main', 'fix-login', 'gone']) smallFile(path.join(root, name, 'Debug-sim/info.plist'));
  return { h, app, root };
}

test('ledger worktrees derived-data is gone', async (t) => {
  const { h, app } = setup(t);
  const ran = await runInProcess(h, app, 'worktrees', 'derived-data');
  assert.notEqual(ran.status, 0);
});

test('ledger worktrees prune-orphans --dry-run lists only the build folders no worktree matches and changes nothing; without it, it deletes them', async (t) => {
  const { h, app, root } = orphanWorld(t);
  const before = snapshot(h);
  const plan = ok(await runInProcess(h, app, 'worktrees', 'prune-orphans', '--dry-run'));
  assert.deepEqual(snapshot(h), before);
  assert.match(plan, /dry run/i);
  assert.match(plan, /^gone\s/m);
  for (const kept of ['.main', 'fix-login']) assert.doesNotMatch(plan, new RegExp(`^${kept.replace('.', '\\.')}\\s`, 'm'), `${kept} is no orphan`);
  const pruned = ok(await runInProcess(h, app, 'worktrees', 'prune-orphans'));
  assert.match(pruned, /freed/);
  assert.equal(existsSync(path.join(root, 'gone')), false);
  for (const kept of ['.main', 'fix-login']) assert.ok(existsSync(path.join(root, kept)), kept);
});

test('ledger worktrees prune-orphans from a linked worktree prunes the build folders of its repo', async (t) => {
  const { h, app, root } = orphanWorld(t);
  ok(await runInProcess(h, worktreeOf(app, 'fix-login'), 'worktrees', 'prune-orphans'));
  assert.equal(existsSync(path.join(root, 'gone')), false);
  assert.ok(existsSync(path.join(root, 'fix-login')));
});

test('ledger worktrees prune-orphans exits 1 and deletes nothing while git lists a worktree whose folder is missing, and names it', async (t) => {
  const { h, app, root } = orphanWorld(t);
  rmSync(worktreeOf(app, 'fix-login'), { recursive: true, force: true });
  for (const args of [[], ['--dry-run']]) {
    const ran = await runInProcess(h, app, 'worktrees', 'prune-orphans', ...args);
    assert.equal(ran.status, 1, ran.stdout + ran.stderr);
    assert.match(ran.stdout + ran.stderr, /worktrees\/fix-login, whose folder is missing.*so nothing was pruned\./);
  }
  for (const name of ['fix-login', 'gone']) assert.ok(existsSync(path.join(root, name)), name);
});

test('ledger worktrees prune-orphans keeps a folder that is or holds a git checkout, and says so', async (t) => {
  useRealGit(t);
  const { h, app, root } = orphanWorld(t);
  const unfinished = path.join(root, 'group/unfinished');
  git(h, app, 'worktree', 'add', '--quiet', '-b', 'unfinished', unfinished);
  smallFile(path.join(unfinished, 'uncommitted.txt'));
  smallFile(path.join(root, 'clone/.git/HEAD'));

  const stdout = ok(await runInProcess(h, app, 'worktrees', 'prune-orphans'));

  for (const name of ['group', 'clone']) assert.ok(stdout.includes(`Skipped ${path.join(root, name)}: it holds a git checkout`), stdout);
  for (const kept of ['group/unfinished/uncommitted.txt', 'clone/.git/HEAD']) assert.ok(existsSync(path.join(root, kept)), kept);
  assert.equal(existsSync(path.join(root, 'gone')), false);
});

test('ledger worktrees prune-orphans skips an orphan that is a symbolic link, and leaves the link and its target as they were', async (t) => {
  const { h, app, root } = orphanWorld(t);
  const target = path.join(h, 'precious');
  smallFile(path.join(target, 'keep.txt'));
  const link = path.join(root, 'linked');
  symlinkSync(target, link);
  const stdout = ok(await runInProcess(h, app, 'worktrees', 'prune-orphans'));
  assert.ok(stdout.includes(`Skipped ${link}: it is a symbolic link.`), stdout);
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.ok(existsSync(path.join(target, 'keep.txt')));
});

test('ledger worktrees prune-orphans exits 1 and deletes nothing when git cannot list the worktrees', async (t) => {
  useRealGit(t);
  const { h, app, root } = orphanWorld(t);
  const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  // A git that fails only for `worktree list`, so the CLI still finds the repo.
  writeFileSync(path.join(h, 'stub-bin/git'), `#!/bin/sh\ncase "$*" in *"worktree list"*) echo "fatal: no list" >&2; exit 128 ;; esac\nexec ${JSON.stringify(realGit)} "$@"\n`);
  chmodSync(path.join(h, 'stub-bin/git'), 0o755);
  const before = snapshot(h);
  for (const args of [[], ['--dry-run']]) {
    const ran = await runInProcess(h, app, 'worktrees', 'prune-orphans', ...args);
    assert.equal(ran.status, 1, `prune-orphans ${args.join(' ')}: ${ran.stdout}${ran.stderr}`);
    assert.ok(`${ran.stdout}${ran.stderr}`.includes('Could not list the worktrees of ~/repos/app, so nothing was pruned.'), ran.stdout + ran.stderr);
  }
  assert.deepEqual(snapshot(h), before);
  for (const name of ['.main', 'fix-login', 'gone']) assert.ok(existsSync(path.join(root, name)), name);
});

test('ledger worktrees prune-orphans stops and exits 1 when git cannot list the worktrees again before a delete', async (t) => {
  useRealGit(t);
  const { h, app, root } = orphanWorld(t);
  smallFile(path.join(root, 'gone-2/Debug-sim/info.plist'));
  const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  const [calls, limit] = [path.join(h, 'list-calls'), path.join(h, 'list-limit')];
  // A git that counts each `worktree list` and fails every one after the number in list-limit.
  writeFileSync(
    path.join(h, 'stub-bin/git'),
    `#!/bin/sh\ncase "$*" in *"worktree list"*) echo x >> ${JSON.stringify(calls)}; if [ "$(wc -l < ${JSON.stringify(calls)})" -gt "$(cat ${JSON.stringify(limit)} 2>/dev/null || echo 1000)" ]; then echo "fatal: no list" >&2; exit 128; fi ;; esac\nexec ${JSON.stringify(realGit)} "$@"\n`,
  );
  chmodSync(path.join(h, 'stub-bin/git'), 0o755);
  // A dry run lists as often as a prune does before its first delete; one more list lets exactly one delete through.
  ok(await runInProcess(h, app, 'worktrees', 'prune-orphans', '--dry-run'));
  const beforeTheDeletes = readFileSync(calls, 'utf8').trim().split('\n').length;
  rmSync(calls);
  writeFileSync(limit, String(beforeTheDeletes + 1));
  const ran = await runInProcess(h, app, 'worktrees', 'prune-orphans');
  assert.equal(ran.status, 1, ran.stdout + ran.stderr);
  assert.match(ran.stdout, /Could not list the worktrees/);
  assert.equal(['gone', 'gone-2'].filter((name) => existsSync(path.join(root, name))).length, 1);
});

test('ledger worktrees prune-orphans exits 1 and deletes nothing when .claude/worktrees/.build, or a folder above it, is a symbolic link', async (t) => {
  for (const linked of LINKABLE) {
    const { h, app } = setup(t);
    const target = linkOut(h, app, linked);
    const orphan = path.join(app, '.claude/worktrees/.build/gone/Debug-sim/info.plist');
    smallFile(orphan);
    for (const args of [[], ['--dry-run']]) {
      const ran = await runInProcess(h, app, 'worktrees', 'prune-orphans', ...args);
      assert.equal(ran.status, 1, `${linked} ${args.join(' ')}: ${ran.stdout}${ran.stderr}`);
      assert.match(ran.stdout + ran.stderr, /is a symbolic link, so nothing was pruned/, linked);
    }
    assert.ok(existsSync(orphan), linked);
    assert.ok(existsSync(target), linked);
  }
});

test('ledger worktrees prune-orphans keeps a build folder whose name differs from its worktree only in case', async (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  const folder = path.join(buildRoot(app), 'Fix-Login');
  smallFile(path.join(folder, 'Debug-sim/info.plist'));
  assert.match(ok(await runInProcess(h, app, 'worktrees', 'prune-orphans', '--dry-run')), /^Nothing to prune: no orphans in /);
  ok(await runInProcess(h, app, 'worktrees', 'prune-orphans'));
  assert.ok(existsSync(path.join(folder, 'Debug-sim/info.plist')));
});

test('ledger worktrees prune-orphans with no build folders, or only those of live checkouts, has nothing to prune', async (t) => {
  const { h, app } = setup(t);
  assert.match(ok(await runInProcess(h, app, 'worktrees', 'prune-orphans')), /^Nothing to prune: no orphans in /);
  worktreeTask(h, app, { slug: 'fix-login' });
  smallFile(path.join(buildRoot(app), 'fix-login/Debug-sim/info.plist'));
  smallFile(path.join(buildRoot(app), '.main/Debug-sim/info.plist'));
  assert.match(ok(await runInProcess(h, app, 'worktrees', 'prune-orphans', '--dry-run')), /^Nothing to prune: no orphans in /);
});

test('deleteInBackground warns, and does not crash, when the background rm cannot start', async (t) => {
  const { h } = setup(t);
  const trashParent = path.join(h, 'trash-parent');
  const folder = path.join(trashParent, 'fix-login');
  mkdirSync(folder, { recursive: true });
  const saved = process.env.PATH;
  process.env.PATH = path.join(h, 'no-programs-here');
  t.after(() => {
    process.env.PATH = saved;
  });
  const warnings: string[] = [];
  t.mock.method(console, 'error', (text: string) => warnings.push(text));
  deleteInBackground([folder], trashParent);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(existsSync(folder), false);
  assert.match(warnings.join('\n'), /^warning: .*rm/m);
});

test('ledger worktrees outside a git repository says so', async (t) => {
  const { h } = setup(t);
  failed(await runInProcess(h, h, 'worktrees'), /not inside a git repository/);
});

/**
 * The linked worktree fix-login with an ignored root node_modules (one inside another) and ios/Pods, the nested ignored
 * apps/x/node_modules, example/node_modules and example/ios/Pods, build, and its Xcode build folder; with a tracked
 * lib/node_modules, an untracked keep/node_modules that is not ignored, and .claude/evidence and .claude/node_modules.
 * A package-lock.json at the root picks the install that brings node_modules back; `lockfile: false` leaves it out.
 * `kept` is what shed keeps: with `workspace`, a package.json that names workspaces makes it delete the nested
 * node_modules too. Real git: what shed deletes is what git's ignore rules list.
 */
function shedWorld(t: TestContext, { workspace = false, lockfile = true } = {}) {
  useRealGit(t);
  const { h, app } = setup(t);
  writeFileSync(path.join(app, '.git/info/exclude'), '.claude/\nbuild/\nnode_modules/\n.cache/\nPods/\n!/keep/node_modules/\n');
  worktreeTask(h, app, { slug: 'fix-login' });
  const worktree = worktreeOf(app, 'fix-login');
  // Tracked files in example/ and example/ios/, as git lists a folder that holds only ignored files as one entry.
  const tracked = ['ios/Podfile', 'apps/x/package.json', 'example/package.json', 'example/ios/Podfile', 'lib/node_modules/keep.js'];
  for (const file of tracked) smallFile(path.join(worktree, file));
  git(h, worktree, 'add', '-f', ...tracked);
  git(h, worktree, 'commit', '--quiet', '-m', 'app');
  if (workspace) writeFileSync(path.join(worktree, 'package.json'), '{"name":"app","workspaces":["apps/*","example"]}\n');
  if (lockfile) writeFileSync(path.join(worktree, 'package-lock.json'), '{}\n');
  const nestedModules = ['apps/x/node_modules/y/index.js', 'example/node_modules/z/index.js'];
  const shed = ['node_modules/pkg/node_modules/dep/index.js', 'ios/Pods/Manifest.lock', ...(workspace ? nestedModules : [])];
  const kept = [...tracked, 'keep/node_modules/z/index.js', '.claude/evidence/red.txt', '.claude/node_modules/a.js', 'example/ios/Pods/Manifest.lock', ...(workspace ? [] : nestedModules)];
  for (const file of [...shed, ...kept]) smallFile(path.join(worktree, file));
  bigFile(path.join(worktree, 'build/out.bin'));
  const xcode = path.join(buildRoot(app), 'fix-login');
  bigFile(path.join(xcode, 'Debug-sim/Build/app.o'));
  return { h, app, worktree, xcode, kept };
}

/** What shed deletes outside a workspace: only the package folders the next ledger go brings back, and the build folder. */
const SHED_LABELS = ['node_modules', 'ios/Pods', 'build'];

const NESTED_PACKAGE_LABELS = ['apps/x/node_modules', 'example/node_modules', 'example/ios/Pods'];

const tableRow = (label: string): RegExp => new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s`, 'm');

test('ledger worktrees shed --dry-run lists the ignored root node_modules and ios/Pods, the build folders and the Xcode build folder, and changes nothing', async (t) => {
  const { h, app } = shedWorld(t);
  const before = snapshot(h);
  const plan = ok(await runInProcess(h, app, 'worktrees', 'shed', 'fix-login', '--dry-run'));
  assert.deepEqual(snapshot(h), before);
  assert.match(plan, /dry run/i);
  for (const label of SHED_LABELS) assert.match(plan, tableRow(label), label);
  assert.ok(plan.includes('.claude/worktrees/.build/fix-login '), plan);
  for (const kept of ['node_modules/pkg/node_modules', 'lib/node_modules', 'keep/node_modules', '.claude/node_modules', '.claude/evidence', ...NESTED_PACKAGE_LABELS]) {
    assert.doesNotMatch(plan, tableRow(kept), kept);
  }
});

test('ledger worktrees shed outside a workspace keeps every nested node_modules and Pods, as the next ledger go would not bring them back', async (t) => {
  const { h, app, worktree, kept } = shedWorld(t);
  ok(await runInProcess(h, app, 'worktrees', 'shed', 'fix-login'));
  for (const label of NESTED_PACKAGE_LABELS) assert.ok(existsSync(path.join(worktree, label)), label);
  for (const file of kept) assert.ok(existsSync(path.join(worktree, file)), file);
});

test('ledger worktrees shed in a workspace deletes the nested node_modules too, which the install brings back, and still keeps a nested Pods', async (t) => {
  const { h, app, worktree, kept } = shedWorld(t, { workspace: true });
  const plan = ok(await runInProcess(h, app, 'worktrees', 'shed', 'fix-login', '--dry-run'));
  for (const label of [...SHED_LABELS, 'apps/x/node_modules', 'example/node_modules']) assert.match(plan, tableRow(label), label);
  assert.doesNotMatch(plan, tableRow('example/ios/Pods'));
  ok(await runInProcess(h, app, 'worktrees', 'shed', 'fix-login'));
  for (const label of [...SHED_LABELS, 'apps/x/node_modules', 'example/node_modules']) assert.equal(existsSync(path.join(worktree, label)), false, label);
  for (const file of kept) assert.ok(existsSync(path.join(worktree, file)), file);
  assert.ok(existsSync(path.join(worktree, '.claude/packages-shed')));
});

test('ledger worktrees shed keeps every node_modules when no lockfile at the worktree root picks an install, as nothing would bring it back', async (t) => {
  for (const workspace of [false, true]) {
    const { h, app, worktree } = shedWorld(t, { workspace, lockfile: false });
    const modules = ['node_modules', 'apps/x/node_modules', 'example/node_modules'];
    const plan = ok(await runInProcess(h, app, 'worktrees', 'shed', 'fix-login', '--dry-run'));
    for (const label of modules) assert.doesNotMatch(plan, tableRow(label), `${label}, workspace ${workspace}`);
    assert.match(plan, tableRow('ios/Pods'));
    ok(await runInProcess(h, app, 'worktrees', 'shed', 'fix-login'));
    for (const label of modules) assert.ok(existsSync(path.join(worktree, label)), `${label}, workspace ${workspace}`);
    assert.equal(existsSync(path.join(worktree, 'ios/Pods')), false);
  }
});

test('ledger worktrees shed deletes the ignored node_modules, Pods and build folders and the Xcode build folder, keeps .claude and folders git does not ignore, and marks the worktree', async (t) => {
  const { h, app, worktree, xcode, kept } = shedWorld(t);
  const stdout = ok(await runInProcess(h, app, 'worktrees', 'shed', 'fix-login'));
  assert.match(stdout, /freed/);
  for (const label of SHED_LABELS) assert.equal(existsSync(path.join(worktree, label)), false, label);
  assert.equal(existsSync(xcode), false);
  for (const file of kept) assert.ok(existsSync(path.join(worktree, file)), file);
  assert.ok(existsSync(path.join(worktree, '.claude/packages-shed')));
});

test('ledger worktrees shed with no name sheds the worktree it runs in, and --json lists the folders', async (t) => {
  const { h, worktree } = shedWorld(t);
  assert.match(ok(await runInProcess(h, h, 'worktrees', '--help')), /^\s+shed\b/m);
  const shown = JSON.parse(ok(await runInProcess(h, path.join(worktree, 'ios'), 'worktrees', 'shed', '--json'))) as { ok: boolean; dryRun: boolean; name: string; folders: { label: string }[] };
  assert.equal(shown.ok, true);
  assert.equal(shown.dryRun, false);
  assert.equal(shown.name, 'fix-login');
  for (const label of SHED_LABELS) assert.ok(shown.folders.some((folder) => folder.label === label), label);
  assert.equal(existsSync(path.join(worktree, 'node_modules')), false);
});

test('ledger worktrees shed never deletes a node_modules that is a symbolic link, nor what it points to, and leaves no mark', async (t) => {
  useRealGit(t);
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  const worktree = worktreeOf(app, 'fix-login');
  writeFileSync(path.join(worktree, 'package-lock.json'), '{}\n');
  const target = path.join(h, 'precious');
  smallFile(path.join(target, 'keep.txt'));
  const link = path.join(worktree, 'node_modules');
  symlinkSync(target, link);
  assert.doesNotMatch(ok(await runInProcess(h, app, 'worktrees', 'shed', 'fix-login', '--dry-run')), tableRow('node_modules'));
  ok(await runInProcess(h, app, 'worktrees', 'shed', 'fix-login'));
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.ok(existsSync(path.join(target, 'keep.txt')));
  assert.equal(existsSync(path.join(worktree, '.claude/packages-shed')), false);
});

test('ledger worktrees shed refuses the main checkout and an unknown name, and deletes nothing', async (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  const modules = path.join(app, 'node_modules/pkg/index.js');
  smallFile(modules);
  failed(await runInProcess(h, app, 'worktrees', 'shed'), /main checkout/);
  failed(await runInProcess(h, app, 'worktrees', 'shed', 'nosuch'), /^No linked worktree named "nosuch"\. Worktrees: fix-login/m);
  assert.ok(existsSync(modules));
});

test('ledger worktrees marks a worktree whose packages were shed, and gives the free disk space beside the total', async (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  worktreeTask(h, app, { slug: 'waiting' });
  smallFile(path.join(worktreeOf(app, 'waiting'), '.claude/packages-shed'));
  const stdout = ok(await runInProcess(h, app, 'worktrees'));
  assert.match(stdout, /^Worktrees · 2 worktrees, largest first · \d+\.\d GB total, \d+\.\d GB free$/m);
  assert.match(row(stdout, 'waiting (shed)'), /^waiting \(shed\)\s/);
  assert.doesNotMatch(row(stdout, 'fix-login'), /shed/);

  type Listed = { ok: boolean; freeGb: number; worktrees: { name: string; shed: boolean }[] };
  const listed = JSON.parse(ok(await runInProcess(h, app, 'worktrees', '--json'))) as Listed;
  assert.ok(listed.freeGb > 0, `freeGb: ${listed.freeGb}`);
  assert.deepEqual(Object.fromEntries(listed.worktrees.map(({ name, shed }) => [name, shed])), { 'fix-login': false, waiting: true });
});

test('the shed mark and the shed dry run say how each package folder they delete comes back, with no pod install', async (t) => {
  const { h, app, worktree } = shedWorld(t);
  const plan = ok(await runInProcess(h, app, 'worktrees', 'shed', 'fix-login', '--dry-run'));
  ok(await runInProcess(h, app, 'worktrees', 'shed', 'fix-login'));
  const mark = readFileSync(path.join(worktree, '.claude/packages-shed'), 'utf8');
  for (const text of [plan, mark]) {
    assert.doesNotMatch(text, /pod install/);
    assert.match(text, /node_modules comes back on the next `ledger go`\. On macOS it is cloned from the main checkout when the lockfile there is the same; else it is installed\./);
    assert.match(text, /A workspace always installs, which brings back the node_modules of its packages too\./);
    assert.match(text, /ios\/Pods is cloned back the same way when ios\/Podfile\.lock is the same; else it comes back on the next Pods install\./);
  }
  assert.match(plan, /Other node_modules and Pods folders are kept, as `ledger go` would not bring them back\./);
});

test('ledger worktrees shed sizes no package folder with du, and counts the package folders apart from the sized build folders', async (t) => {
  const { h, app } = shedWorld(t);
  const log = path.join(h, 'du.log');
  writeFileSync(path.join(h, 'stub-bin/du'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec /usr/bin/du "$@"\n`, { mode: 0o755 });
  const plan = ok(await runInProcess(h, app, 'worktrees', 'shed', 'fix-login', '--dry-run'));
  assert.match(plan, /GB in 2 folders, and 2 package folders/);
  const shed = ok(await runInProcess(h, app, 'worktrees', 'shed', 'fix-login'));
  assert.match(shed, /GB freed in 2 folders, and 2 package folders/);
  const sized = readFileSync(log, 'utf8').trim().split('\n');
  assert.ok(sized.length > 0);
  assert.ok(!sized.some((args) => /(node_modules|Pods)$/.test(args)), sized.join('\n'));
});
