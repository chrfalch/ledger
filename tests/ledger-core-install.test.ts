import assert from 'node:assert/strict';
import { accessSync, chmodSync, constants, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { cloneAnywhereForTests } from '../tools/ledger/install.js';
import { REPO } from './helpers.js';
import { activeFile, commandEnv, fakeCheckoutAt, fakeCommit, fakeGitForFile, hasLedgerFile, home, ok, readLedgerFile, runInProcessWith, storeFolder, worktreeOf, type Ran } from './ledger-core-fixtures.js';

const { fake, repository, worktreeTask } = fakeGitForFile();

/** A HOME with ~/.claude/ledger.template.md and the repo ~/repos/app. */
function setup(t: TestContext) {
  const h = home(t);
  copyFileSync(path.join(REPO, 'ledger.template.md'), path.join(h, '.claude/ledger.template.md'));
  const app = repository(h, path.join(h, 'repos/app'));
  return { h, app };
}

const installLog = (h: string): string => path.join(h, 'installs.log');

/** Each install the stubs ran, as `<tool> <args> in <folder>`. */
const installs = (h: string): string[] => (existsSync(installLog(h)) ? readFileSync(installLog(h), 'utf8').trim().split('\n') : []);

/**
 * A stub for each package manager in <home>/stub-bin: it logs its arguments and folder, prints a line to stdout, and makes
 * node_modules, as a real install does. A tool in `failing` prints 15 numbered lines and exits 1 instead, after it made
 * a partial node_modules, as an install that fails partway does.
 */
function stubInstallers(h: string, failing: string[] = []): void {
  for (const tool of ['bun', 'pnpm', 'yarn', 'npm']) {
    const file = path.join(h, 'stub-bin', tool);
    const log = `printf '%s\\n' "${tool} $* in $PWD" >> "$HOME/installs.log"`;
    const body = failing.includes(tool)
      ? ['mkdir -p node_modules/partial', 'i=1', 'while [ $i -le 15 ]; do echo "line $i"; i=$((i+1)); done >&2', 'exit 1']
      : ['echo "noisy install output"', 'mkdir -p node_modules'];
    writeFileSync(file, ['#!/bin/sh', log, ...body, ''].join('\n'));
    chmodSync(file, 0o755);
  }
}

type RunOptions = { session?: string; env?: NodeJS.ProcessEnv; cloneAnywhere?: boolean };

/**
 * `ledger` inside this process, with no session from the environment the tests run in, and `session` when given;
 * `cloneAnywhere` lets it clone on any platform, as it does on macOS, so that the stub cp stands in for APFS clonefile.
 */
async function run(h: string, cwd: string, { session, env: extra = {}, cloneAnywhere = false }: RunOptions, ...args: string[]): Promise<Ran> {
  const env = { ...commandEnv(h), ...extra };
  if (session !== undefined) env.CLAUDE_CODE_SESSION_ID = session;
  const replaced = cloneAnywhereForTests(cloneAnywhere);
  try {
    return await runInProcessWith(h, cwd, { env }, ...args);
  } finally {
    cloneAnywhereForTests(replaced);
  }
}

/** Commits `files` to main and pushes them, so a worktree made from origin/main has them at its root. */
function commitFiles(app: string, ...files: string[]): void {
  for (const file of files) writeFileSync(path.join(app, file), '{}\n');
  const sha = fakeCommit(fake, app, 'lockfiles', files);
  const { repo } = fakeCheckoutAt(fake, app);
  (repo.remotes?.origin ?? assert.fail(`no origin at ${app}`)).branches.main = sha;
  repo.refs = { ...repo.refs, 'refs/remotes/origin/main': sha };
}

const goJson = async (h: string, app: string, slug: string, session?: string) => JSON.parse(ok(await run(h, app, { ...(session === undefined ? {} : { session }) }, 'go', slug, '--json')));

for (const [lockfile, command] of [
  ['bun.lock', 'bun install --frozen-lockfile'],
  ['bun.lockb', 'bun install --frozen-lockfile'],
  ['pnpm-lock.yaml', 'pnpm install --frozen-lockfile'],
  ['yarn.lock', 'yarn install --frozen-lockfile'],
  ['package-lock.json', 'npm ci'],
  ['npm-shrinkwrap.json', 'npm ci'],
] as const) {
  test(`ledger go of a backlog task with ${lockfile} runs ${command} once, in the new worktree, and names it in the result`, async (t) => {
    const { h, app } = setup(t);
    stubInstallers(h);
    commitFiles(app, lockfile);
    ok(await run(h, app, {}, 'task', 'new', 'fix-login'));
    const started = await goJson(h, app, 'fix-login');
    const worktree = worktreeOf(app, 'fix-login');
    assert.deepEqual(installs(h), [`${command} in ${worktree}`]);
    assert.equal(started.packages.installed, command);
    assert.equal(existsSync(path.join(worktree, 'node_modules')), true);
  });
}

const LOCKFILES = ['bun.lock', 'bun.lockb', 'pnpm-lock.yaml', 'yarn.lock', 'package-lock.json', 'npm-shrinkwrap.json'];

test('the first lockfile in the order bun, pnpm, yarn, npm picks the package manager', async (t) => {
  const { h, app } = setup(t);
  stubInstallers(h);
  commitFiles(app, 'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lockb');
  for (const [slug, kept, expected] of [
    ['all', ['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lockb'], 'bun install --frozen-lockfile'],
    ['no-bun', ['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml'], 'pnpm install --frozen-lockfile'],
    ['no-pnpm', ['package-lock.json', 'yarn.lock'], 'yarn install --frozen-lockfile'],
  ] as const) {
    worktreeTask(h, app, { slug });
    const worktree = worktreeOf(app, slug);
    for (const lockfile of LOCKFILES.filter((name) => !(kept as readonly string[]).includes(name))) rmSync(path.join(worktree, lockfile), { force: true });
    assert.equal((await goJson(h, app, slug)).packages.installed, expected);
  }
});

test('ledger go runs no install without a lockfile, and none when node_modules exists; the result names no clone and no install', async (t) => {
  const { h, app } = setup(t);
  stubInstallers(h);
  ok(await run(h, app, {}, 'task', 'new', 'plain'));
  const plain = await goJson(h, app, 'plain');
  assert.deepEqual(plain.packages, { cloned: [] });
  worktreeTask(h, app, { slug: 'has-modules' });
  const worktree = worktreeOf(app, 'has-modules');
  writeFileSync(path.join(worktree, 'package-lock.json'), '{}\n');
  mkdirSync(path.join(worktree, 'node_modules'));
  const present = await goJson(h, app, 'has-modules');
  assert.deepEqual(present.packages, { cloned: [] });
  assert.deepEqual(installs(h), []);
});

test('ledger go to a task that has a worktree installs when node_modules is missing, and not again once it exists', async (t) => {
  const { h, app } = setup(t);
  stubInstallers(h);
  worktreeTask(h, app, { slug: 'fix-login' });
  const worktree = worktreeOf(app, 'fix-login');
  writeFileSync(path.join(worktree, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
  const first = await run(h, app, {}, 'go', 'fix-login');
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /^packages pnpm install --frozen-lockfile$/m);
  assert.doesNotMatch(first.stdout + first.stderr, /noisy install output/, 'the install output is captured, not shown');
  ok(await run(h, app, {}, 'go', 'fix-login'));
  assert.deepEqual(installs(h), [`pnpm install --frozen-lockfile in ${worktree}`]);
});

test('a failed install exits 5, names the command and its last 10 lines, keeps the worktree and ledger, and a later go installs again', async (t) => {
  const { h, app } = setup(t);
  stubInstallers(h, ['npm']);
  commitFiles(app, 'package-lock.json');
  ok(await run(h, app, {}, 'task', 'new', 'fix-login'));
  const backlog = path.join(storeFolder(h, 'ledger-backlog', app), 'fix-login.json');
  const failed = await run(h, app, { session: 's1' }, 'go', 'fix-login');
  assert.equal(failed.status, 5, failed.stderr);
  assert.match(failed.stderr, /npm ci/);
  for (let line = 6; line <= 15; line += 1) assert.match(failed.stderr, new RegExp(`^line ${line}$`, 'm'));
  assert.doesNotMatch(failed.stderr, /^line 5$/m, 'only the last 10 lines');
  const worktree = worktreeOf(app, 'fix-login');
  assert.equal(existsSync(worktree) && hasLedgerFile(activeFile(h, app, 'fix-login')), true, 'the worktree and its ledger stay');
  assert.equal(existsSync(backlog), false, 'the ledger is not moved back');
  assert.match(readLedgerFile(activeFile(h, app, 'fix-login')), /^- claim: session s1 /m);

  const json = JSON.parse((await run(h, app, { session: 's1' }, 'go', 'fix-login', '--json')).stdout);
  assert.equal(json.ok, false);
  assert.match(json.error, /npm ci/);

  stubInstallers(h);
  const retried = await goJson(h, app, 'fix-login', 's1');
  assert.equal(retried.packages.installed, 'npm ci');
  assert.equal(installs(h).length, 3);
});

test('an install whose command is not on PATH is a failed install: exit 5, naming the command', async (t) => {
  const { h, app } = setup(t);
  const bin = path.join(h, 'only-bin');
  mkdirSync(bin);
  // The real binary, not the node on PATH: a version-manager shim (mise) fails once PATH is narrowed.
  symlinkSync(process.execPath, path.join(bin, 'node'));
  symlinkSync(onPath('git') ?? assert.fail('git is not on PATH'), path.join(bin, 'git'));
  const searched = [path.join(h, 'stub-bin'), bin, '/usr/bin', '/bin'];
  if (searched.some((folder) => isExecutable(path.join(folder, 'bun')))) return t.skip('bun is installed in a system folder');
  worktreeTask(h, app, { slug: 'fix-login' });
  writeFileSync(path.join(worktreeOf(app, 'fix-login'), 'bun.lock'), '{}\n');
  const ran = await run(h, app, { env: { PATH: searched.join(path.delimiter) } }, 'go', 'fix-login');
  assert.equal(ran.status, 5, ran.stderr);
  assert.match(ran.stderr, /bun install --frozen-lockfile/);
});

function isExecutable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const onPath = (name: string): string | undefined =>
  (process.env.PATH ?? '')
    .split(path.delimiter)
    .map((folder) => path.join(folder, name))
    .find(isExecutable);

test('ledger go to a worktree whose packages were shed installs them and removes the mark; a failed install keeps it', async (t) => {
  const { h, app } = setup(t);
  stubInstallers(h, ['npm']);
  worktreeTask(h, app, { slug: 'fix-login' });
  const worktree = worktreeOf(app, 'fix-login');
  writeFileSync(path.join(worktree, 'package-lock.json'), '{}\n');
  const marker = path.join(worktree, '.claude/packages-shed');
  writeFileSync(marker, 'shed\n');
  assert.equal((await run(h, app, {}, 'go', 'fix-login')).status, 5);
  assert.ok(existsSync(marker), 'a failed install keeps the mark');
  stubInstallers(h);
  assert.equal((await goJson(h, app, 'fix-login')).packages.installed, 'npm ci');
  assert.equal(existsSync(marker), false);
});

const cloneLog = (h: string): string => path.join(h, 'clones.log');

/** Each copy the stub cp made, as `cp <args>`. */
const clones = (h: string): string[] => (existsSync(cloneLog(h)) ? readFileSync(cloneLog(h), 'utf8').trim().split('\n') : []);

/**
 * A stub cp in <home>/stub-bin that logs its arguments and copies as cp -R does; with `failing`, it leaves a partial copy
 * and exits 1, as a clone that fails partway does.
 */
function stubCp(h: string, { failing = false } = {}): void {
  const file = path.join(h, 'stub-bin/cp');
  const body = failing ? ['mkdir -p "$3/partial"', 'echo "cp: clonefile failed: Operation not supported" >&2', 'echo "second line" >&2', 'exit 1'] : ['exec /bin/cp -R "$2" "$3"'];
  writeFileSync(file, ['#!/bin/sh', `printf '%s\\n' "cp $*" >> "$HOME/clones.log"`, ...body, ''].join('\n'));
  chmodSync(file, 0o755);
}

const goCloning = async (h: string, app: string, slug: string) => JSON.parse(ok(await run(h, app, { cloneAnywhere: true }, 'go', slug, '--json')));

/**
 * The task fix-login with a worktree, and the main checkout with node_modules and ios/Pods; both checkouts have the
 * same package-lock.json and ios/Podfile.lock, which `lockfiles` may change in the worktree.
 */
function cloneWorld(t: TestContext, lockfiles: { npm?: string; pods?: string } = {}) {
  const { h, app } = setup(t);
  stubInstallers(h);
  stubCp(h);
  writeFileSync(path.join(app, '.git/info/exclude'), 'node_modules/\nios/\n');
  worktreeTask(h, app, { slug: 'fix-login' });
  const worktree = worktreeOf(app, 'fix-login');
  for (const [folder, npm, pods] of [
    [app, '{"lockfileVersion":3}\n', 'PODS: []\n'],
    [worktree, lockfiles.npm ?? '{"lockfileVersion":3}\n', lockfiles.pods ?? 'PODS: []\n'],
  ]) {
    writeFileSync(path.join(folder, 'package-lock.json'), npm);
    mkdirSync(path.join(folder, 'ios'), { recursive: true });
    writeFileSync(path.join(folder, 'ios/Podfile.lock'), pods);
  }
  for (const file of ['node_modules/pkg/index.js', 'ios/Pods/Manifest.lock']) {
    mkdirSync(path.dirname(path.join(app, file)), { recursive: true });
    writeFileSync(path.join(app, file), 'from main\n');
  }
  return { h, app, worktree };
}

test('ledger go clones node_modules and ios/Pods from the main checkout when its lockfiles are the same, and installs nothing', async (t) => {
  const { h, app, worktree } = cloneWorld(t);
  const marker = path.join(worktree, '.claude/packages-shed');
  writeFileSync(marker, 'shed\n');
  const started = await goCloning(h, app, 'fix-login');
  assert.deepEqual(started.packages, { cloned: ['node_modules', 'ios/Pods'] });
  assert.deepEqual(clones(h), [`cp -cR ${app}/node_modules ${worktree}/node_modules.cc-clone`, `cp -cR ${app}/ios/Pods ${worktree}/ios/Pods.cc-clone`]);
  for (const temp of ['node_modules.cc-clone', 'ios/Pods.cc-clone']) assert.equal(existsSync(path.join(worktree, temp)), false, `${temp} is renamed into place`);
  assert.deepEqual(installs(h), []);
  assert.equal(readFileSync(path.join(worktree, 'node_modules/pkg/index.js'), 'utf8'), 'from main\n');
  assert.equal(readFileSync(path.join(worktree, 'ios/Pods/Manifest.lock'), 'utf8'), 'from main\n');
  assert.equal(existsSync(marker), false, 'a clone removes the shed mark, as an install does');
  assert.doesNotMatch(ok(await run(h, app, { cloneAnywhere: true }, 'go', 'fix-login')), /^packages/m, 'a second go has nothing to restore');
});

test('ledger go names the clone in its text output', async (t) => {
  const { h, app } = cloneWorld(t);
  assert.match(ok(await run(h, app, { cloneAnywhere: true }, 'go', 'fix-login')), /^packages cloned node_modules and ios\/Pods from the main checkout$/m);
});

test('ledger go installs node_modules when its lockfile differs from the main checkout, and skips ios/Pods when Podfile.lock differs', async (t) => {
  const { h, app, worktree } = cloneWorld(t, { npm: '{"lockfileVersion":3,"changed":true}\n', pods: 'PODS: [changed]\n' });
  const started = await goCloning(h, app, 'fix-login');
  assert.deepEqual(started.packages, { cloned: [], installed: 'npm ci' });
  assert.deepEqual(clones(h), []);
  assert.deepEqual(installs(h), [`npm ci in ${worktree}`]);
  assert.equal(existsSync(path.join(worktree, 'ios/Pods')), false);
});

for (const [kind, workspace] of [
  ['package.json with a workspaces field', { 'package.json': '{"name":"app","workspaces":["packages/*"]}\n' }],
  ['pnpm-workspace.yaml', { 'package.json': '{"name":"app"}\n', 'pnpm-workspace.yaml': 'packages:\n  - packages/*\n' }],
] as const) {
  test(`ledger go installs node_modules, and clones none, in a workspace repo with ${kind}, as a clone would miss the nested node_modules a shed deleted`, async (t) => {
    const { h, app, worktree } = cloneWorld(t);
    for (const [file, text] of Object.entries(workspace)) for (const folder of [app, worktree]) writeFileSync(path.join(folder, file), text);
    for (const folder of [app, worktree]) mkdirSync(path.join(folder, 'packages/lib'), { recursive: true });
    mkdirSync(path.join(app, 'packages/lib/node_modules/dep'), { recursive: true });
    const started = await goCloning(h, app, 'fix-login');
    assert.deepEqual(started.packages, { cloned: ['ios/Pods'], installed: 'npm ci' });
    assert.deepEqual(installs(h), [`npm ci in ${worktree}`]);
    assert.ok(!clones(h).some((clone) => clone.includes('node_modules')), clones(h).join('\n'));
  });
}

test('a clone removes a temporary folder an earlier clone left behind, and never puts a partial copy in place', async (t) => {
  const { h, app, worktree } = cloneWorld(t);
  mkdirSync(path.join(worktree, 'node_modules.cc-clone/stale'), { recursive: true });
  assert.deepEqual((await goCloning(h, app, 'fix-login')).packages, { cloned: ['node_modules', 'ios/Pods'] });
  assert.equal(existsSync(path.join(worktree, 'node_modules/stale')), false);
  assert.equal(existsSync(path.join(worktree, 'node_modules/pkg/index.js')), true);
  assert.equal(existsSync(path.join(worktree, 'node_modules.cc-clone')), false);
});

test('ledger go installs when the main checkout has no node_modules, and skips ios/Pods the worktree already has', async (t) => {
  const { h, app, worktree } = cloneWorld(t);
  rmSync(path.join(app, 'node_modules'), { recursive: true });
  mkdirSync(path.join(worktree, 'ios/Pods'));
  const started = await goCloning(h, app, 'fix-login');
  assert.deepEqual(started.packages, { cloned: [], installed: 'npm ci' });
  assert.deepEqual(clones(h), []);
});

test('a clone that fails removes its partial copy and falls back to the install; a failed Pods clone is skipped', async (t) => {
  const { h, app, worktree } = cloneWorld(t);
  stubCp(h, { failing: true });
  const started = await goCloning(h, app, 'fix-login');
  assert.deepEqual(started.packages, { cloned: [], installed: 'npm ci' });
  assert.equal(clones(h).length, 2);
  assert.deepEqual(installs(h), [`npm ci in ${worktree}`]);
  for (const partial of ['node_modules/partial', 'node_modules.cc-clone', 'ios/Pods', 'ios/Pods.cc-clone']) assert.equal(existsSync(path.join(worktree, partial)), false, `${partial} is gone`);
});

test('on macOS, ledger go clones with the system cp even when GNU cp comes first on PATH', { skip: process.platform !== 'darwin' }, async (t) => {
  const { h, app, worktree } = cloneWorld(t);
  const gnuCp = path.join(h, 'stub-bin/cp');
  const rejectC = `case "$1" in -*c*) echo "cp: invalid option -- 'c'" >&2; exit 1;; esac`;
  writeFileSync(gnuCp, ['#!/bin/sh', `printf '%s\\n' "cp $*" >> "$HOME/clones.log"`, rejectC, 'exec /bin/cp "$@"', ''].join('\n'));
  const started = await goJson(h, app, 'fix-login');
  assert.deepEqual(started.packages, { cloned: ['node_modules', 'ios/Pods'] });
  assert.deepEqual(started.warnings ?? [], []);
  assert.deepEqual(clones(h), [], 'the cp on PATH is not run');
  assert.deepEqual(installs(h), []);
  assert.equal(readFileSync(path.join(worktree, 'node_modules/pkg/index.js'), 'utf8'), 'from main\n');
});

test('ledger go reports no clone and no install when nothing needs restoring', async (t) => {
  const { h, app, worktree } = cloneWorld(t);
  mkdirSync(path.join(worktree, 'node_modules'));
  mkdirSync(path.join(worktree, 'ios/Pods'));
  assert.deepEqual((await goCloning(h, app, 'fix-login')).packages, { cloned: [] });
  assert.deepEqual([...clones(h), ...installs(h)], []);
});

test('a clone of node_modules that fails gives the first line of its error as a warning beside the install that ran instead', async (t) => {
  const { h, app } = cloneWorld(t, { pods: 'PODS: [changed]\n' });
  stubCp(h, { failing: true });
  const started = await goCloning(h, app, 'fix-login');
  assert.equal(started.packages.installed, 'npm ci');
  const [warning, ...rest] = started.warnings as string[];
  assert.deepEqual(rest, []);
  assert.match(warning, /node_modules/);
  assert.match(warning, /cp: clonefile failed: Operation not supported/);
  assert.doesNotMatch(warning, /second line/);
});
