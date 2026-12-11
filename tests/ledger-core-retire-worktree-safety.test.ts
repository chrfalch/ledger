import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { REPO, snapshot } from './helpers.js';
import { archivedTask, backlogTask, git, LEDGER_BIN, runInProcess, ledgerText, lineWith, ok, repoKeyOf, repository, worktreeTask } from './ledger-core-fixtures.js';
import { fileStore } from '../tools/ledger/file-store.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import { shellWord } from '../tools/ledger/write.js';
import { setup, read, worktreeOf, archiveFolder, archiveList, today, stubGh, noPr, failed, needsOperator, commitIn, escapeRegExp, retireCommand } from './ledger-core-retire-shared.js';

const mergedPr = (h: string, head: string): void => stubGh(h, `echo '[{"number":7,"headRefOid":"${head}"}]'`);

test('ledger retire refuses uncommitted changes without --force, and --force retires anyway', async (t) => {
  const { h, app } = setup(t);
  const file = worktreeTask(h, app, { slug: 'fix-login' });
  writeFileSync(path.join(worktreeOf(app, 'fix-login'), 'scratch.txt'), 'not committed\n');
  needsOperator(await runInProcess(h, app, 'task', 'retire', 'fix-login'), /^Not retired: it has 1 uncommitted change\. Add --force to retire it anyway\. Uncommitted changes are lost with the worktree\.$/m);
  assert.ok(existsSync(file));
  assert.deepEqual(archiveList(h, app), []);
  ok(await runInProcess(h, app, 'task', 'retire', 'fix-login', '--force'));
  assert.equal(existsSync(worktreeOf(app, 'fix-login')), false);
  assert.deepEqual(archiveList(h, app), [`${today()}-fix-login.json`]);
});

test('ledger retire refuses an unmerged branch without --force; --force retires and keeps the branch', async (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  const head = commitIn(h, worktreeOf(app, 'fix-login'));
  noPr(h);
  needsOperator(await runInProcess(h, app, 'task', 'retire', 'fix-login'), /^Not retired: its branch is not merged\. Add --force/m);
  assert.ok(existsSync(worktreeOf(app, 'fix-login')));
  const stdout = ok(await runInProcess(h, app, 'task', 'retire', 'fix-login', '--force'));
  assert.match(stdout, /kept +branch me\/fix-login, because it is not merged/);
  assert.equal(git(h, app, 'rev-parse', 'me/fix-login'), head);
});

test('ledger retire lists every reason together when a worktree is both dirty and unmerged', async (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  commitIn(h, worktreeOf(app, 'fix-login'));
  writeFileSync(path.join(worktreeOf(app, 'fix-login'), 'a.txt'), 'x');
  writeFileSync(path.join(worktreeOf(app, 'fix-login'), 'b.txt'), 'x');
  noPr(h);
  needsOperator(await runInProcess(h, app, 'task', 'retire', 'fix-login'), /^Not retired: it has 2 uncommitted changes; its branch is not merged\. Add --force/m);
});

/** Ignores `patterns` in every checkout of the repo, as a .gitignore would, without changing a tracked file. */
function ignoreIn(app: string, patterns: string[]): void {
  writeFileSync(path.join(app, '.git/info/exclude'), ['.claude/', ...patterns, ''].join('\n'));
}

test('ledger retire refuses ignored files that would be deleted, names them, and keeps the worktree; --force retires anyway', async (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  ignoreIn(app, ['.env.local', 'node_modules/']);
  const worktree = worktreeOf(app, 'fix-login');
  writeFileSync(path.join(worktree, '.env.local'), 'SECRET=1\n');
  mkdirSync(path.join(worktree, 'node_modules'));
  writeFileSync(path.join(worktree, 'node_modules/x.js'), '');
  needsOperator(
    await runInProcess(h, app, 'task', 'retire', 'fix-login'),
    /^Not retired: it holds 1 ignored file or folder that would be deleted: \.env\.local\. Add --force to retire it anyway\. Ignored files are lost with the worktree\.$/m,
  );
  assert.ok(existsSync(path.join(worktree, '.env.local')));
  assert.deepEqual(archiveList(h, app), []);
  ok(await runInProcess(h, app, 'task', 'retire', 'fix-login', '--force'));
  assert.equal(existsSync(worktree), false);
  assert.deepEqual(archiveList(h, app), [`${today()}-fix-login.json`]);
});

test('ledger retire does not count ignored files that come back on their own: build and package folders, .DS_Store, logs', async (t) => {
  const { h, app } = setup(t);
  // Tracked files in ios/ and packages/a/, as in a real app, so git lists the ignored folders inside them, not the folders.
  for (const file of ['ios/Podfile', 'packages/a/package.json']) {
    mkdirSync(path.dirname(path.join(app, file)), { recursive: true });
    writeFileSync(path.join(app, file), '');
    git(h, app, 'add', file);
  }
  git(h, app, 'commit', '--quiet', '-m', 'app');
  git(h, app, 'push', '--quiet', 'origin', 'main');
  worktreeTask(h, app, { slug: 'fix-login' });
  ignoreIn(app, ['node_modules/', 'build/', 'Pods/', 'dist/', '.DS_Store', '*.log', '*.tsbuildinfo']);
  const worktree = worktreeOf(app, 'fix-login');
  for (const folder of ['node_modules', 'build', 'ios/Pods', 'packages/a/dist']) {
    mkdirSync(path.join(worktree, folder), { recursive: true });
    writeFileSync(path.join(worktree, folder, 'x'), '');
  }
  for (const file of ['.DS_Store', 'ios/.DS_Store', 'npm-debug.log', 'tsconfig.tsbuildinfo']) writeFileSync(path.join(worktree, file), '');
  ok(await runInProcess(h, app, 'task', 'retire', 'fix-login'));
  assert.equal(existsSync(worktree), false);
});

test('ledger retire does not count an ignored .claude/evidence/ as lost, since it archives it', async (t) => {
  const { h, app } = setup(t);
  // A tracked file in .claude/, as in a repo that ships skills, so git lists the ignored evidence folder, not .claude/.
  mkdirSync(path.join(app, '.claude'));
  writeFileSync(path.join(app, '.claude/settings.json'), '{}\n');
  git(h, app, 'add', '--force', '.claude/settings.json');
  git(h, app, 'commit', '--quiet', '-m', 'settings');
  git(h, app, 'push', '--quiet', 'origin', 'main');
  writeFileSync(path.join(app, '.git/info/exclude'), '.claude/evidence/\n.claude/worktrees/\n');
  worktreeTask(h, app, { slug: 'fix-login' });
  const evidence = path.join(worktreeOf(app, 'fix-login'), '.claude/evidence');
  mkdirSync(path.join(evidence, 'logs'), { recursive: true });
  writeFileSync(path.join(evidence, 'red.txt'), 'failing\n');
  writeFileSync(path.join(evidence, 'logs/build.log'), 'built\n');
  ok(await runInProcess(h, app, 'task', 'retire', 'fix-login'));
  assert.equal(existsSync(worktreeOf(app, 'fix-login')), false);
  assert.equal(read(path.join(archiveFolder(h, app), `${today()}-fix-login`, 'red.txt')), 'failing\n');
});

test('ledger retire does not count top-level ignored ios/ and android/, which expo prebuild makes again, but counts a nested ios/', async (t) => {
  const { h, app } = setup(t);
  mkdirSync(path.join(app, 'packages/a'), { recursive: true });
  writeFileSync(path.join(app, 'packages/a/package.json'), '');
  git(h, app, 'add', 'packages/a/package.json');
  git(h, app, 'commit', '--quiet', '-m', 'app');
  git(h, app, 'push', '--quiet', 'origin', 'main');
  worktreeTask(h, app, { slug: 'fix-login' });
  worktreeTask(h, app, { slug: 'nested' });
  ignoreIn(app, ['ios/', 'android/']);
  for (const slug of ['fix-login', 'nested']) {
    const worktree = worktreeOf(app, slug);
    for (const file of ['ios/Podfile.lock', 'android/app/build.gradle']) {
      mkdirSync(path.dirname(path.join(worktree, file)), { recursive: true });
      writeFileSync(path.join(worktree, file), '');
    }
  }
  mkdirSync(path.join(worktreeOf(app, 'nested'), 'packages/a/ios'));
  writeFileSync(path.join(worktreeOf(app, 'nested'), 'packages/a/ios/Podfile.lock'), '');
  ok(await runInProcess(h, app, 'task', 'retire', 'fix-login'));
  assert.equal(existsSync(worktreeOf(app, 'fix-login')), false);
  needsOperator(await runInProcess(h, app, 'task', 'retire', 'nested'), /^Not retired: it holds 1 ignored file or folder that would be deleted: packages\/a\/ios\/\. Add --force/m);
});

test('ledger retire refuses and names ignored files whose names git quotes: a space, a non-ASCII letter', async (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  ignoreIn(app, ['secret notes.txt', 'nøkkel.env']);
  const worktree = worktreeOf(app, 'fix-login');
  for (const name of ['secret notes.txt', 'nøkkel.env']) {
    writeFileSync(path.join(worktree, name), 'SECRET=1\n');
    needsOperator(await runInProcess(h, app, 'task', 'retire', 'fix-login'), new RegExp(`^Not retired: it holds 1 ignored file or folder that would be deleted: ${escapeRegExp(name)}\\. Add --force`, 'm'));
    rmSync(path.join(worktree, name));
  }
  assert.ok(existsSync(worktree));
});

test('ledger retire does not count ignored files that tools make again: Xcode, Gradle, Expo, Python, ESLint, vendor/bundle', async (t) => {
  const { h, app } = setup(t);
  mkdirSync(path.join(app, 'vendor'));
  writeFileSync(path.join(app, 'vendor/README'), '');
  git(h, app, 'add', 'vendor/README');
  git(h, app, 'commit', '--quiet', '-m', 'vendor');
  git(h, app, 'push', '--quiet', 'origin', 'main');
  worktreeTask(h, app, { slug: 'fix-login' });
  worktreeTask(h, app, { slug: 'bundled' });
  const folders = ['xcuserdata', '.cxx', '.kotlin', '__pycache__', '.venv', '.pytest_cache', 'vendor/bundle'];
  const files = ['.xcode.env.local', 'local.properties', 'expo-env.d.ts', '.eslintcache'];
  ignoreIn(app, [...folders.map((folder) => `/${folder}/`), ...files, '/bundle/']);
  const worktree = worktreeOf(app, 'fix-login');
  for (const folder of folders) {
    mkdirSync(path.join(worktree, folder), { recursive: true });
    writeFileSync(path.join(worktree, folder, 'x'), '');
  }
  for (const file of files) writeFileSync(path.join(worktree, file), '');
  ok(await runInProcess(h, app, 'task', 'retire', 'fix-login'));
  assert.equal(existsSync(worktree), false);
  mkdirSync(path.join(worktreeOf(app, 'bundled'), 'bundle'));
  writeFileSync(path.join(worktreeOf(app, 'bundled'), 'bundle/x'), '');
  needsOperator(await runInProcess(h, app, 'task', 'retire', 'bundled'), /^Not retired: it holds 1 ignored file or folder that would be deleted: bundle\/\. Add --force/m);
});

test('ledger retire lists at most five ignored paths, then how many more, folders with their slash', async (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  ignoreIn(app, ['*.local', 'secrets/']);
  const worktree = worktreeOf(app, 'fix-login');
  mkdirSync(path.join(worktree, 'secrets'));
  writeFileSync(path.join(worktree, 'secrets/key'), '');
  writeFileSync(path.join(worktree, 'a.local'), '');
  needsOperator(await runInProcess(h, app, 'task', 'retire', 'fix-login'), /it holds 2 ignored files and folders that would be deleted: a\.local, secrets\/\. Add --force/m);
  for (const name of ['b', 'c', 'd', 'e', 'f']) writeFileSync(path.join(worktree, `${name}.local`), '');
  needsOperator(await runInProcess(h, app, 'task', 'retire', 'fix-login'), /it holds 7 ignored files and folders that would be deleted: a\.local, b\.local, c\.local, d\.local, e\.local and 2 more\. Add --force/m);
});

test('ledger retire names uncommitted changes and ignored files together when a worktree has both', async (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  ignoreIn(app, ['.env.local']);
  writeFileSync(path.join(worktreeOf(app, 'fix-login'), '.env.local'), '');
  writeFileSync(path.join(worktreeOf(app, 'fix-login'), 'scratch.txt'), '');
  needsOperator(
    await runInProcess(h, app, 'task', 'retire', 'fix-login'),
    /^Not retired: it has 1 uncommitted change; it holds 1 ignored file or folder that would be deleted: \.env\.local\. Add --force to retire it anyway\. Uncommitted changes and ignored files are lost with the worktree\.$/m,
  );
});

test('ledger retire --dry-run --json shows ignored files as a blocker --force lifts', async (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  ignoreIn(app, ['.env.local']);
  writeFileSync(path.join(worktreeOf(app, 'fix-login'), '.env.local'), '');
  const plan = JSON.parse((await runInProcess(h, app, 'task', 'retire', 'fix-login', '--dry-run', '--json')).stdout);
  assert.deepEqual(plan.blockers, [{ kind: 'ignored', reason: 'it holds 1 ignored file or folder that would be deleted: .env.local', forceable: true }]);
});

test('ledger task abandon refuses ignored files without --force too', async (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  ignoreIn(app, ['.env.local']);
  writeFileSync(path.join(worktreeOf(app, 'fix-login'), '.env.local'), '');
  needsOperator(await runInProcess(h, app, 'task', 'abandon', 'fix-login', '--reason', 'no longer needed'), /^Not abandoned: it holds 1 ignored file or folder that would be deleted: \.env\.local\. Add --force to abandon it anyway\./m);
  assert.ok(existsSync(worktreeOf(app, 'fix-login')));
});

test('ledger retire counts a merged PR that ends at HEAD as merged: no --force, and the branch is deleted', async (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  const head = commitIn(h, worktreeOf(app, 'fix-login'));
  mergedPr(h, head);
  const stdout = ok(await runInProcess(h, app, 'task', 'retire', 'fix-login'));
  assert.match(stdout, /deleted +branch me\/fix-login/);
  assert.equal(git(h, app, 'branch', '--list', 'me/fix-login'), '');
});

test('ledger retire does not count a merged PR that ends at another commit: it needs --force and keeps the branch', async (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  const merged = commitIn(h, worktreeOf(app, 'fix-login'), 'one.txt');
  const head = commitIn(h, worktreeOf(app, 'fix-login'), 'two.txt');
  mergedPr(h, merged);
  needsOperator(await runInProcess(h, app, 'task', 'retire', 'fix-login'), /^Not retired: its branch is not merged\./m);
  const stdout = ok(await runInProcess(h, app, 'task', 'retire', 'fix-login', '--force'));
  assert.match(stdout, /kept +branch me\/fix-login, because/);
  assert.equal(git(h, app, 'rev-parse', 'me/fix-login'), head);
});

test('ledger retire fetches the default branch first, so work merged on origin since the last fetch counts', async (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  const worktree = worktreeOf(app, 'fix-login');
  commitIn(h, worktree);
  noPr(h);
  // Pushed by URL, so this checkout's origin/main stays where it was until a fetch.
  git(h, worktree, 'push', '--quiet', path.join(h, 'remotes/app.git'), 'HEAD:main');
  const stdout = ok(await runInProcess(h, app, 'task', 'retire', 'fix-login'));
  assert.match(stdout, /deleted +branch me\/fix-login/);
});

test('ledger retire warns when the fetch fails and still decides on origin/main as it was', async (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  // Moved rather than renamed in the config, so the repo keeps its key, which comes from the origin's address.
  renameSync(path.join(h, 'remotes/app.git'), path.join(h, 'remotes/moved.git'));
  const ran = await runInProcess(h, app, 'task', 'retire', 'fix-login');
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stderr, /^warning: .*fetch.*origin main/m);
  assert.equal(existsSync(worktreeOf(app, 'fix-login')), false);
});

test('ledger retire warns when gh cannot tell about PRs, and decides on the commit count alone', async (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  const ran = await runInProcess(h, app, 'task', 'retire', 'fix-login');
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stderr, /^warning: .*gh pr list/m);
});

/** A worktree task whose folder holds bin/ledger, tracked in the repo, as one that deploy ran from does. */
function deployedFromWorktree(t: TestContext) {
  const { h, app } = setup(t);
  mkdirSync(path.join(app, 'bin'));
  writeFileSync(path.join(app, 'bin/ledger'), '');
  git(h, app, 'add', 'bin/ledger');
  git(h, app, 'commit', '--quiet', '-m', 'add bin/ledger');
  git(h, app, 'push', '--quiet', 'origin', 'main');
  worktreeTask(h, app, { slug: 'fix-login' });
  const worktree = worktreeOf(app, 'fix-login');
  mkdirSync(path.join(h, '.local/bin'), { recursive: true });
  mkdirSync(path.join(h, '.claude/bin'), { recursive: true });
  return { h, app, worktree };
}

const relinkWarning = (app: string, worktree: string): RegExp =>
  new RegExp(`^warning: ~/\\.local/bin/ledger points into ${escapeRegExp(worktree)}, which retire removes.*cd ${escapeRegExp(shellWord(app))} && bin/deploy$`, 'm');

test('ledger retire warns, in its dry run too, when the installed ledger links into the worktree it removes, and names the main checkout to deploy from', async (t) => {
  const { h, app, worktree } = deployedFromWorktree(t);
  symlinkSync(path.join(worktree, 'bin/ledger'), path.join(h, '.local/bin/ledger'));
  const dryRun = await runInProcess(h, app, 'task', 'retire', 'fix-login', '--dry-run');
  assert.equal(dryRun.status, 0, dryRun.stderr);
  assert.match(dryRun.stderr, relinkWarning(app, worktree));
  const ran = await runInProcess(h, app, 'task', 'retire', 'fix-login');
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stderr, relinkWarning(app, worktree));
  assert.equal(ran.stderr.split('\n').filter((line) => line.includes('bin/deploy')).length, 1);
  assert.equal(existsSync(worktree), false);
});

test('ledger retire does not warn about the installed ledger when its links point elsewhere or nowhere', async (t) => {
  const { h, app, worktree } = deployedFromWorktree(t);
  symlinkSync(LEDGER_BIN, path.join(h, '.claude/bin/ledger'));
  symlinkSync(path.join(h, 'gone/bin/ledger'), path.join(h, '.local/bin/ledger'));
  const ran = await runInProcess(h, app, 'task', 'retire', 'fix-login');
  assert.equal(ran.status, 0, ran.stderr);
  assert.doesNotMatch(ran.stderr, /bin\/deploy/);
  assert.equal(existsSync(worktree), false);
});

test('ledger retire --dry-run prints the plan and changes nothing, blockers included', async (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login', parent: 'epic' });
  worktreeTask(h, app, { slug: 'epic', children: ['- fix-login'] });
  const evidence = path.join(worktreeOf(app, 'fix-login'), '.claude/evidence');
  mkdirSync(evidence, { recursive: true });
  writeFileSync(path.join(evidence, 'red.txt'), 'failing\n');
  writeFileSync(path.join(worktreeOf(app, 'fix-login'), 'scratch.txt'), 'x');
  const before = snapshot(h);
  const stdout = ok(await runInProcess(h, app, 'task', 'retire', 'fix-login', '--dry-run'));
  assert.deepEqual(snapshot(h), before);
  assert.match(stdout, /dry run/i);
  assert.match(lineWith(stdout, `${today()}-fix-login.json`), /archive/);
  assert.match(stdout, /evidence/);
  assert.match(stdout, /epic/);
  assert.match(stdout, /--force/);
  assert.match(stdout, /1 uncommitted change/);
});

test('ledger retire --dry-run of a parent lists its active children', async (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'epic', children: ['- part'] });
  backlogTask(h, app, { slug: 'part', parent: 'epic' });
  const before = snapshot(h);
  const stdout = ok(await runInProcess(h, app, 'task', 'retire', 'epic', '--dry-run'));
  assert.deepEqual(snapshot(h), before);
  assert.match(stdout, /active children: part/);
});

test('ledger retire of a backlog task archives and deletes its ledger, and never asks git or gh about a branch', async (t) => {
  const { h, app } = setup(t);
  const file = backlogTask(h, app, { slug: 'later' });
  const text = read(file);
  stubGh(h, `touch ${JSON.stringify(path.join(h, 'gh-was-called'))}; exit 1`);
  const stdout = ok(await runInProcess(h, app, 'task', 'retire', 'later'));
  assert.equal(existsSync(file), false);
  assert.equal(read(path.join(archiveFolder(h, app), `${today()}-later.json`)), text);
  assert.match(stdout, /removed +.*later\.md/);
  assert.equal(existsSync(path.join(h, 'gh-was-called')), false);
});

test('ledger retire refuses a backlog task whose slug is archived already, archives nothing, and names ledger task discard', async (t) => {
  const { h, app } = setup(t);
  const file = backlogTask(h, app, { slug: 'kid' });
  const text = read(file);
  archivedTask(h, app, '2026-11-02', { slug: 'kid' });

  needsOperator(await runInProcess(h, app, 'task', 'retire', 'kid'), /ledger task discard kid/);

  assert.deepEqual(archiveList(h, app), ['2026-11-02-kid.md']);
  assert.equal(read(file), text);
});

test('ledger retire of a revived backlog task with content archives it as usual, next to the copy it revived', async (t) => {
  const { h, app } = setup(t);
  copyFileSync(path.join(REPO, 'ledger.template.md'), path.join(h, '.claude/ledger.template.md'));
  archivedTask(h, app, '2026-11-02', { slug: 'kid' });
  ok(await runInProcess(h, app, 'task', 'new', 'kid', '--revive', '--goal', 'Again.'));
  ok(await runInProcess(h, app, 'notes', 'plan', 'add', 'write the tests', '--owner', 'opus-implementer', '--task', 'kid'));

  ok(await runInProcess(h, app, 'task', 'retire', 'kid'));

  assert.deepEqual(archiveList(h, app), ['2026-11-02-kid.md', `${today()}-kid.json`]);
});

test('ledger retire --force refuses a backlog task whose slug is archived already too', async (t) => {
  const { h, app } = setup(t);
  const file = backlogTask(h, app, { slug: 'kid' });
  archivedTask(h, app, '2026-11-02', { slug: 'kid' });

  needsOperator(await runInProcess(h, app, 'task', 'retire', 'kid', '--force'), /ledger task discard kid/);

  assert.deepEqual(archiveList(h, app), ['2026-11-02-kid.md']);
  assert.ok(existsSync(file));
});

test('ledger retire --repo refuses a backlog task whose slug is archived already, from any folder', async (t) => {
  const { h, app } = setup(t);
  const file = backlogTask(h, app, { slug: 'kid' });
  archivedTask(h, app, '2026-11-02', { slug: 'kid' });

  needsOperator(await runInProcess(h, h, 'task', 'retire', 'kid', '--repo', repoKeyOf(app)), /ledger task discard kid/);

  assert.deepEqual(archiveList(h, app), ['2026-11-02-kid.md']);
  assert.ok(existsSync(file));
});

test('ledger retire refuses a backlog task whose slug is archived under the key that this repo key is an old alias of', async (t) => {
  const { h, app } = setup(t);
  const file = backlogTask(h, app, { slug: 'kid' });
  const key = 'github.com/me/app';
  const store = fileStore(ledgerPaths(h));
  store.aliases.add(repoKeyOf(app), key);
  store.archive.write(key, '2026-11-02-kid', ledgerText({ slug: 'kid', main: app, branch: 'me/kid' }));

  needsOperator(await runInProcess(h, app, 'task', 'retire', 'kid'), /ledger task discard kid/);

  assert.deepEqual(archiveList(h, app), []);
  assert.ok(existsSync(file));
});

test('ledger retire run again finishes when the archive copy it wrote is under the key that this repo key is an old alias of', async (t) => {
  const { h, app } = setup(t);
  const file = backlogTask(h, app, { slug: 'kid' });
  const key = 'github.com/me/app';
  const store = fileStore(ledgerPaths(h));
  store.aliases.add(repoKeyOf(app), key);
  store.archive.write(key, `${today()}-kid`, read(file));

  ok(await runInProcess(h, app, 'task', 'retire', 'kid'));

  assert.equal(existsSync(file), false);
  assert.deepEqual(store.archive.list(key).map(({ name }) => name), [`${today()}-kid`]);
  assert.deepEqual(archiveList(h, app), []);
});

test('ledger retire takes no archive name that a copy under the key this repo key is an old alias of holds, on the same day', async (t) => {
  const { h, app } = setup(t);
  const key = 'github.com/me/app';
  const store = fileStore(ledgerPaths(h));
  store.aliases.add(repoKeyOf(app), key);
  store.archive.write(key, `${today()}-kid`, ledgerText({ slug: 'kid', main: app, branch: 'me/kid' }));
  store.backlog.write(repoKeyOf(app), 'kid', ledgerText({ slug: 'kid', main: app, branch: 'kid' }).replace('## Next step', `## Notes\n${today()} revived ${today()}-kid\n\n## Next step`));

  ok(await runInProcess(h, app, 'task', 'retire', 'kid'));

  assert.deepEqual(archiveList(h, app), [`${today()}-kid-2.json`]);
  assert.deepEqual(store.archive.list(key).map(({ name }) => name), [`${today()}-kid`]);
});

test('ledger retire of a backlog task whose slug is archived only in another repo archives it as usual', async (t) => {
  const { h, app } = setup(t);
  const lib = repository(h, path.join(h, 'repos/lib'));
  const file = backlogTask(h, app, { slug: 'kid' });
  archivedTask(h, lib, '2026-11-02', { slug: 'kid' });

  ok(await runInProcess(h, app, 'task', 'retire', 'kid'));

  assert.equal(existsSync(file), false);
  assert.deepEqual(archiveList(h, app), [`${today()}-kid.json`]);
});

test('ledger retire stops with a message when the backlog ledger cannot be deleted, and names the command to run again', { skip: process.getuid?.() === 0 }, async (t) => {
  const { h, app } = setup(t);
  const file = backlogTask(h, app, { slug: 'later' });
  chmodSync(path.dirname(file), 0o555);
  try {
    failed(await runInProcess(h, app, 'task', 'retire', 'later'), new RegExp(`^Could not delete the backlog ledger .*later\\.md: .*Fix the cause, then run ${retireCommand} again\\.$`, 'm'));
    assert.ok(existsSync(file));
  } finally {
    chmodSync(path.dirname(file), 0o755);
  }
});
