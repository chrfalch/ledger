import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, before, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { runLedger } from '../tools/ledger/cli.js';
import type { Clock } from '../tools/ledger/clock.js';
import { fileStore } from '../tools/ledger/file-store.js';
import { replaceGitForTests, run, type GitRunner } from '../tools/ledger/git.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import { parseRecord, readRecordJson, recordJson, renderRecord } from '../tools/ledger/record.js';
import { repoKey } from '../tools/ledger/repo-key.js';
import { hostLabel } from '../tools/ledger/settings.js';
import type { LedgerStore } from '../tools/ledger/store.js';
import { fakeGit, type FakeCheckout, type FakeGit, type FakeRepo, type FakeWorktree } from './fixtures/fake-git.js';
import { replay } from './git-fixture-copies.js';
import { freshHome, REPO } from './helpers.js';

export const LEDGER_BIN = path.join(REPO, 'bin/ledger');

/** The host label every active record a command of these tests starts names, as no fixture sets "host". */
export const THIS_HOST = hostLabel(os.hostname());

/**
 * Why the SQLite store cannot run on the Node at `node`, or false where it can: the skip reason of its tests. A child
 * process loads node:sqlite through require, as the store does, so this process neither loads it nor prints its warning.
 */
export function noSqliteOn(node: string): string | false {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  const probe = spawnSync(node, ['-e', "process.stdout.write(process.versions.node); require('node:sqlite')"], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  if (probe.error) throw probe.error;
  return probe.status !== 0 && `node:sqlite loads without a flag only from Node 22.13, and from 23.4 on Node 23; this is Node ${probe.stdout}`;
}

export const noSqlite = noSqliteOn(process.execPath);

export type Ran = { status: number | null; stdout: string; stderr: string };

export type Fields = {
  slug: string;
  goal?: string;
  worktree?: string;
  branch?: string;
  base?: string;
  main?: string;
  parent?: string;
  children?: string[];
  next?: string;
  report?: string[];
};

/** A ledger in the shape of ledger.template.md, filled in the way a real task fills it. */
export function ledgerText(fields: Fields): string {
  const location = [
    ...(fields.main === undefined ? [] : [`- main: ${fields.main}`]),
    `- worktree: ${fields.worktree ?? '<path>'}`,
    `- branch: ${fields.branch ?? '<name>'}`,
    `- base: ${fields.base ?? '<branch/commit>'}`,
    '- design refs: none',
    ...(fields.parent === undefined ? [] : [`- parent: ${fields.parent}`]),
  ];
  const children = fields.children === undefined ? [] : ['## Children', ...fields.children, ''];
  return [
    `# Task ledger — ${fields.slug}`,
    '',
    'Read this first in every fresh session. Update it at every pipeline boundary.',
    'Facts, not narrative. Keep under ~4k tokens.',
    '',
    '## Goal',
    fields.goal ?? `Goal of ${fields.slug}.`,
    '',
    '## Location',
    ...location,
    '',
    '## Plan (approved 2026-11-01)',
    '| # | step | status | owner | note |',
    '|---|------|--------|-------|------|',
    '| 1 | write the tests | done | opus-implementer | seen failing |',
    '| 2 | implement | todo | opus-implementer | |',
    '',
    '## Decisions',
    '- Keep the old format — because real ledgers use it [observed]',
    '',
    '## Constraints discovered',
    '- <constraint> — found in <file/report> [observed]',
    '',
    '## Subagent reports',
    '<paste the structured report for each step; replace with one line once the step is reviewed>',
    '',
    '## Open questions',
    '- <question> — blocks step <#>?',
    '',
    ...children,
    '## Report',
    ...(fields.report ?? ['<3–5 lines for the parent task: outcome, PR link, what the parent must know>']),
    '',
    '## Next step',
    fields.next ?? `Next step of ${fields.slug}.`,
    '',
  ].join('\n');
}

/** The environment of a command run against the fake HOME `home`, in no session: `ledger go` claims for a known one. */
export function commandEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    NO_COLOR: '1',
    PATH: `${path.join(home, 'stub-bin')}${path.delimiter}${process.env.PATH ?? ''}`,
    GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'),
    // Off, so that the free space of the machine never changes what a command prints.
    LEDGER_DISK_WARN_GB: '0',
    // Unknown, so that the hardware of the machine never changes a host record.
    LEDGER_TEST_CHIP: '',
    LEDGER_TEST_PERF_CORES: '',
    LEDGER_TEST_MEMORY_GB: '',
    // Unknown, so that the commit of this checkout never changes a host record.
    LEDGER_TEST_COMMIT: '',
    LEDGER_TEST_XCODE: '',
    // Inside the fake HOME, so that no test cleans the session folders of the real /tmp/claude-<uid>.
    LEDGER_SCRATCH_ROOT: path.join(home, 'tmp-claude'),
    // So that no clean-up of the scratch runs on after its test, in a HOME the test removes; a test runs clean-scratch itself.
    LEDGER_TEST_NO_BACKGROUND_CLEAN: '1',
    // So that no write with git storage leaves a store sync running on after its test, in a HOME the test removes; a
    // test of the sync runs with machineEnv, which notes each one and stops it.
    LEDGER_TEST_NO_BACKGROUND_SYNC: '1',
    // Off, so that a write leaves the HOME as tests compare it; a test of the activity log switches it on.
    LEDGER_ACTIVITY: 'off',
  };
  delete env.CLAUDE_CODE_SESSION_ID;
  // A test run inside a T3 Code thread would otherwise record that thread on every claim.
  delete env.T3CODE_THREAD_ID;
  delete env.T3CODE_HOME;
  return env;
}

/** NODE_OPTIONS that load the test preload, which reads the LEDGER_TEST_* variables ledger itself ignores, into a ledger command. */
export const PRELOAD_OPTIONS = `${process.env.NODE_OPTIONS ?? ''} --import ${pathToFileURL(path.join(REPO, 'tests/fixtures/git-test-remote.mjs')).href}`.trim();

/** Time limits a test of a hang lowers, so that it does not wait as long as ledger does in use. */
export type ShortLimits = { hookMs?: number; prCheckMs?: number; lockWaitMs?: number; busyWaitMs?: number };

const LIMIT_VARIABLES = {
  hookMs: 'LEDGER_TEST_HOOK_TIME_MS',
  prCheckMs: 'LEDGER_TEST_PR_CHECK_TIME_MS',
  lockWaitMs: 'LEDGER_TEST_LOCK_WAIT_MS',
  busyWaitMs: 'LEDGER_TEST_BUSY_WAIT_MS',
} as const satisfies Record<keyof ShortLimits, string>;

/** The variables to add to the environment of a ledger command, so that it runs with `limits`. */
export function shortLimits(limits: ShortLimits): NodeJS.ProcessEnv {
  const variables = Object.entries(limits).map(([name, ms]) => [LIMIT_VARIABLES[name as keyof ShortLimits], String(ms)]);
  return { NODE_OPTIONS: PRELOAD_OPTIONS, ...Object.fromEntries(variables) };
}

/** Runs git and gh in this process as the CLI runs them under the HOME `h`, with its stub gh first on PATH. */
export function asCli(t: TestContext, h: string): void {
  const saved = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL };
  process.env.PATH = `${path.join(h, 'stub-bin')}${path.delimiter}${saved.PATH ?? ''}`;
  process.env.GIT_CONFIG_GLOBAL = path.join(h, '.gitconfig');
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

export function spawn(home: string, cwd: string, command: string, args: string[]): Ran {
  const result = spawnSync(command, args, {
    cwd,
    env: commandEnv(home),
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
  });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** Spawns bin/ledger. Use it only when the test checks process behavior: runInProcess is faster. */
export function ledger(home: string, cwd: string, ...args: string[]): Ran {
  return spawn(home, cwd, LEDGER_BIN, args);
}

/** Runs the ledger command line as `ledger` does, but inside this process, without the cost of starting one. */
export const runInProcess = (home: string, cwd: string, ...args: string[]): Promise<Ran> => runInProcessWith(home, cwd, {}, ...args);

/**
 * What a test may give an in-process run: the clock it reads, variables added to its environment, its stdin, the store it
 * uses in place of the one the settings name, and whether its stdout and its stdin count as terminals.
 */
export type InProcessOptions = { clock?: Clock; env?: NodeJS.ProcessEnv; input?: string; store?: LedgerStore; tty?: boolean; stdinTty?: boolean };

/** runInProcess with the clock, extra environment, stdin, store and terminals of `options`. */
export async function runInProcessWith(home: string, cwd: string, { clock, env, input, store, tty, stdinTty }: InProcessOptions, ...args: string[]): Promise<Ran> {
  const { code, stdout, stderr } = await runLedger(args, { home, cwd, env: { ...commandEnv(home), ...env }, clock, stdin: input, store, tty, stdinTty });
  return { status: code, stdout, stderr };
}

/** A clock that stands still at `startIso` until the test moves it. */
export type FakeClock = Clock & { advance(ms: number): void; set(iso: string): void };

export function fakeClock(startIso: string): FakeClock {
  const parse = (iso: string): number => {
    const time = Date.parse(iso);
    assert.ok(Number.isFinite(time), `not a time: ${iso}`);
    return time;
  };
  let at = parse(startIso);
  const now = (): Date => new Date(at);
  return {
    now,
    today: () => {
      const date = now();
      return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((part) => String(part).padStart(2, '0')).join('-');
    },
    advance: (ms) => {
      at += ms;
    },
    set: (iso) => {
      at = parse(iso);
    },
  };
}

export function ok(ran: Ran): string {
  assert.equal(ran.status, 0, ran.stderr);
  return ran.stdout;
}

export function git(home: string, cwd: string, ...args: string[]): string {
  const ran = spawn(home, cwd, 'git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args]);
  assert.equal(ran.status, 0, ran.stderr);
  return ran.stdout.trim();
}

/** A temporary HOME, as a real path because git reports /var as /private/var, with a `gh` that always fails. */
export function home(t: TestContext): string {
  const folder = realpathSync(freshHome(t));
  const stubs = path.join(folder, 'stub-bin');
  mkdirSync(stubs);
  writeFileSync(path.join(stubs, 'gh'), '#!/bin/sh\necho "gh: not logged in" >&2\nexit 4\n');
  chmodSync(path.join(stubs, 'gh'), 0o755);
  return folder;
}

/**
 * A main checkout with one commit, pushed to a bare origin whose HEAD is main. After the first in a process, it is a
 * copy of the first, so every such repository has the same commit. The sample hooks are removed: their text names
 * words such as "app", and a copy is refused when a file names a root's folder. The folder's name and the git config
 * in `h` are part of the step's name: a name such as "main" that cannot be copied must not stop other names copying.
 */
export function repository(h: string, main: string): string {
  const origin = path.join(h, 'remotes', `${path.basename(main)}.git`);
  mkdirSync(origin, { recursive: true });
  mkdirSync(main, { recursive: true });
  const gitconfig = path.join(h, '.gitconfig');
  const config = existsSync(gitconfig) ? readFileSync(gitconfig, 'utf8') : '';
  const replayed = replay(`repository ${path.basename(main)}\0${config}`, [origin, main]);
  if (replayed.copied) return main;
  git(h, origin, 'init', '--quiet', '--bare', '-b', 'main');
  git(h, main, 'init', '--quiet', '-b', 'main');
  for (const hooks of [path.join(origin, 'hooks'), path.join(main, '.git/hooks')]) rmSync(hooks, { recursive: true, force: true });
  git(h, main, 'commit', '--quiet', '--allow-empty', '-m', 'first');
  git(h, main, 'remote', 'add', 'origin', origin);
  git(h, main, 'push', '--quiet', '-u', 'origin', 'main');
  git(h, main, 'remote', 'set-head', 'origin', 'main');
  replayed.record();
  return main;
}

const fakes = new WeakMap<TestContext, FakeGit>();
let fakeInUse: FakeGit | undefined;

/** A fake git in place of git.ts's git until the test ends, with no repository declared yet; a second call in the same test gives the same fake. */
export function useFakeGit(t: TestContext): FakeGit {
  const existing = fakes.get(t);
  if (existing) return existing;
  const fake = fakeGit({ repos: {} });
  const previous = { runner: replaceGitForTests(fake.runner), fake: fakeInUse };
  fakeInUse = fake;
  t.after(() => {
    replaceGitForTests(previous.runner);
    fakeInUse = previous.fake;
  });
  fakes.set(t, fake);
  return fake;
}

/** The git of a test file that calls fakeGitForFile(). */
export type FileGit = {
  fake: FakeGit;
  /** Brings real git back until the test `t` ends, for a test of git itself or of a process that runs git. */
  realGit: (t: TestContext) => void;
  /** home(t), with realGit(t). */
  realHome: (t: TestContext) => string;
  /** Whether the test that runs now called realGit(). */
  isReal: () => boolean;
  /** repository(), declared to the fake, or made by real git in a test that called realGit(). */
  repository: (h: string, main: string) => string;
  /** worktreeTask(), declared to the fake, or made by real git in a test that called realGit(). */
  worktreeTask: (h: string, main: string, fields: Omit<Fields, 'worktree' | 'branch' | 'base'>, seeding?: Seeding) => string;
};

/**
 * One fake git in place of git.ts's git for every test of the file whose top level calls this, from its first test to
 * its last, in which every folder under the temp folder, where each HOME is, is in no repository until a test declares
 * a repo there. The tests of a file run one at a time, so which git the running test uses can be one flag.
 */
export function fakeGitForFile(): FileGit {
  const fake = fakeGit({ repos: {}, outside: [realpathSync(os.tmpdir())] });
  let previous: { runner: GitRunner | undefined; fake: FakeGit | undefined } | undefined;
  before(() => {
    previous = { runner: replaceGitForTests(fake.runner), fake: fakeInUse };
    fakeInUse = fake;
  });
  after(() => {
    replaceGitForTests(previous?.runner);
    fakeInUse = previous?.fake;
  });
  let real = false;
  const realGit = (t: TestContext): void => {
    if (real) return;
    const runner = replaceGitForTests(undefined);
    fakeInUse = undefined;
    real = true;
    t.after(() => {
      replaceGitForTests(runner);
      fakeInUse = fake;
      real = false;
    });
  };
  const isReal = (): boolean => real;
  return {
    fake,
    realGit,
    realHome: (t) => {
      realGit(t);
      return home(t);
    },
    isReal,
    repository: (h, main) => (isReal() ? repository(h, main) : fakeRepository(fake, h, main)),
    worktreeTask: (h, main, fields, seeding) => (isReal() ? worktreeTask(h, main, fields, seeding) : fakeWorktreeTask(fake, h, main, fields, seeding)),
  };
}

const FAKE_REPOSITORY_COMMIT = 'f1257c0b6e1d2a3c4b5a69788796a5b4c3d2e1f0';

/**
 * repository() as the ledger sees it through git.ts, declared to `fake`, with the commit every fake repository shares
 * and `h` outside any repository; on disk only the folders `main` and <main>/.git/info. `origin` is the address of its
 * origin, which gives its repo key, so two machines' clones of one repo can share it.
 */
export function fakeRepository(fake: FakeGit, h: string, main: string, origin = path.join(h, 'remotes', `${path.basename(main)}.git`)): string {
  fake.state.repos[main] = {
    branch: 'main',
    originHead: 'origin/main',
    remotes: { origin: { url: origin, branches: { main: FAKE_REPOSITORY_COMMIT } } },
    refs: { 'refs/heads/main': FAKE_REPOSITORY_COMMIT, 'refs/remotes/origin/main': FAKE_REPOSITORY_COMMIT },
    commits: { [FAKE_REPOSITORY_COMMIT]: { subject: 'first', date: '2026-11-01' } },
  };
  fakeOutside(fake, h);
  mkdirSync(path.join(main, '.git/info'), { recursive: true });
  return main;
}

/** `git init` and one commit at `main`, declared to `fake`: a repo with no remote, so its repo key is its folder. */
export function fakeInit(fake: FakeGit, main: string, branch = 'main'): string {
  fake.state.repos[main] = { branch, refs: { [`refs/heads/${branch}`]: FAKE_REPOSITORY_COMMIT }, commits: { [FAKE_REPOSITORY_COMMIT]: { subject: 'initial', date: '2026-11-01' } } };
  mkdirSync(path.join(main, '.git'), { recursive: true });
  return main;
}

/** Declares to `fake` a repository at the address `url` that a clone copies, with main at the commit of every fake repository. */
export function fakeServer(fake: FakeGit, url: string): void {
  (fake.state.servers ??= {})[url] = { head: 'main', branches: { main: FAKE_REPOSITORY_COMMIT }, commits: { [FAKE_REPOSITORY_COMMIT]: { subject: 'first', date: '2026-11-01' } } };
}

/** Declares `folder` to `fake` as in no repository, as is a HOME with no repo; gives `folder`. */
export function fakeOutside(fake: FakeGit, folder: string): string {
  const outside = (fake.state.outside ??= []);
  if (!outside.includes(folder)) outside.push(folder);
  return folder;
}

/**
 * worktreeTask() in a fakeRepository, with `fake` in place of git. On disk only the worktree with its .claude folder and
 * the .git file the ledger looks for to tell a worktree is on this machine, and the worktree's git folder.
 */
export function fakeWorktreeTask(fake: FakeGit, h: string, main: string, fields: Omit<Fields, 'worktree' | 'branch' | 'base'>, seeding: Seeding = {}): string {
  const repo = fake.state.repos[main] ?? assert.fail(`no fake repository at ${main}`);
  const commit = repo.refs?.['refs/heads/main'] ?? assert.fail(`the fake repository at ${main} has no refs/heads/main to branch the worktree from`);
  const worktree = worktreeOf(main, fields.slug);
  const branch = `me/${fields.slug}`;
  const added = fake.runner(main, ['worktree', 'add', '--quiet', '-b', branch, worktree, 'main'], process.env);
  assert.ok(added.ok, added.stderr);
  mkdirSync(path.join(worktree, '.claude'));
  return putActive(h, main, fields.slug, ledgerText({ ...fields, worktree, branch, base: `origin/main @ ${commit.slice(0, 7)}` }), repoKey(main), seeding);
}

/** The checkout of `fake` whose top folder on disk is `folder`, main or linked, with the repo that holds it, and for a linked one its worktree. */
export function fakeCheckoutAt(fake: FakeGit, folder: string): { repo: FakeRepo; checkout: FakeCheckout; worktree?: FakeWorktree } {
  for (const [main, repo] of Object.entries(fake.state.repos)) {
    if (main === folder) return { repo, checkout: repo };
    const worktree = repo.worktrees?.find((each) => (each.moved ?? each.path) === folder);
    if (worktree !== undefined) return { repo, checkout: worktree, worktree };
  }
  return assert.fail(`no fake checkout at ${folder}`);
}

/**
 * A commit on the branch checked out at `folder`, or on its detached HEAD, as `git commit` there makes, with the files
 * of its parent and `files`, dated today as git dates it; gives its commit. Each of `files` that is on disk in `folder`
 * is committed with its text, which a new worktree of the commit then has. Nothing changes on disk.
 */
export function fakeCommit(fake: FakeGit, folder: string, subject = 'work', files: string[] = []): string {
  const { repo, checkout } = fakeCheckoutAt(fake, folder);
  const commits = (repo.commits ??= {});
  const refs = (repo.refs ??= {});
  const parent = checkout.branch === undefined ? checkout.head : refs[`refs/heads/${checkout.branch}`];
  const sha = createHash('sha1').update(`${parent}\0${subject}\0${Object.keys(commits).length}`).digest('hex');
  const before = parent === undefined ? undefined : commits[parent];
  const contents = { ...before?.contents, ...Object.fromEntries(files.filter((file) => existsSync(path.join(folder, file))).map((file) => [file, readFileSync(path.join(folder, file), 'utf8')])) };
  commits[sha] = { subject, date: localDate(new Date()), parent, files: [...(before?.files ?? []), ...files], contents };
  if (checkout.branch === undefined) checkout.head = sha;
  else refs[`refs/heads/${checkout.branch}`] = sha;
  return sha;
}

const localDate = (date: Date): string => [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((part) => String(part).padStart(2, '0')).join('-');

export type RepoFixtures = { addRepo: (main: string) => string; addTask: (main: string, fields: Omit<Fields, 'worktree' | 'branch' | 'base'>) => string };

/**
 * repository() and worktreeTask() under the HOME `h`, as fakeRepository() and fakeWorktreeTask() in the fake git of `t`;
 * with `realGit`, made by real git, for a ledger run as a child process or a test of what git reads from the disk. Each
 * task's active record goes to `store`, by default the file store.
 */
export function repoFixtures(t: TestContext, h: string, { realGit = false, store }: { realGit?: boolean } & Seeding = {}): RepoFixtures {
  if (realGit) return { addRepo: (main) => repository(h, main), addTask: (main, fields) => worktreeTask(h, main, fields, { store }) };
  const fake = useFakeGit(t);
  return { addRepo: (main) => fakeRepository(fake, h, main), addTask: (main, fields) => fakeWorktreeTask(fake, h, main, fields, { store }) };
}

/** A linked worktree at <main>/.claude/worktrees/<slug> on branch me/<slug>, with a .claude folder and its active record in the file store, or in `store`; gives the record's file or location. */
export function worktreeTask(h: string, main: string, fields: Omit<Fields, 'worktree' | 'branch' | 'base'>, seeding: Seeding = {}): string {
  const worktree = worktreeOf(main, fields.slug);
  git(h, main, 'worktree', 'add', '--quiet', '-b', `me/${fields.slug}`, worktree, 'main');
  const short = git(h, main, 'rev-parse', '--short', 'main');
  mkdirSync(path.join(worktree, '.claude'), { recursive: true });
  return putActive(h, main, fields.slug, ledgerText({ ...fields, worktree, branch: `me/${fields.slug}`, base: `origin/main @ ${short}` }), repoKey(main), seeding);
}

/** Writes `markdown` as the new active record `slug` of the repo at `main`, or of the repo key `repo`, in the file store or `store`; gives its file or location. A slug that is taken fails, as in the store. */
export function putActive(h: string, main: string, slug: string, markdown: string, repo = repoKey(main), { store = fileStore(ledgerPaths(h)) }: Seeding = {}): string {
  const { active } = store;
  assert.ok(active.create(repo, slug, markdown), `the active ledger ${slug} of ${repo} is taken`);
  return active.location(repo, slug);
}

/**
 * The store a fixture seeds through. Without one, it writes the files of the file store under the HOME, the backlog and
 * archive as Markdown from before task records, as most tests read those files back.
 */
export type Seeding = { store?: LedgerStore };

/** The file of the active record `slug` of the repo at `main` in the file store, or its location in `store`. */
export const activeFile = (h: string, main: string, slug: string, { store = fileStore(ledgerPaths(h)) }: Seeding = {}): string => store.active.location(repoKey(main), slug);

export const worktreeOf = (main: string, slug: string): string => path.join(main, '.claude/worktrees', slug);

/**
 * The store key of the repo at `main`: the address of its origin, which every fixture repo has as a local bare repo,
 * so that path without .git; the main path for a repo without origin, or under real git a folder that is gone. It finds the origin
 * apart from repoKey, whose answer it checks: in the state of the fake git in use, else with a git command of its own.
 */
export function repoKeyOf(main: string): string {
  const url = fakeInUse === undefined ? originUrl(main) : fakeInUse.state.repos[main]?.remotes?.origin?.url;
  if (url === undefined) return main;
  assert.ok(path.isAbsolute(url), `the fixture knows only local origins, not ${url}`);
  return url.replace(/\.git$/, '');
}

function originUrl(main: string): string | undefined {
  const origin = run(main, ['remote', 'get-url', 'origin']);
  return origin.ok ? origin.stdout.trim() : undefined;
}

/** The file store's folder of the repo at `main` in `place`. */
export const storeFolder = (h: string, place: 'ledger-backlog' | 'ledger-archive', main: string): string =>
  path.join(h, '.claude', place, encodeURIComponent(repoKeyOf(main)));

/** A backlog ledger; gives its file, or its location in `store`. */
export function backlogTask(h: string, main: string, fields: Omit<Fields, 'main'>, { store }: Seeding = {}): string {
  const text = ledgerText({ ...fields, main, branch: fields.branch ?? fields.slug });
  if (store !== undefined) {
    const repo = repoKeyOf(main);
    store.backlog.write(repo, fields.slug, text);
    return store.backlog.location(repo, fields.slug);
  }
  const file = path.join(storeFolder(h, 'ledger-backlog', main), `${fields.slug}.md`);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
}

/** An archive copy named <date>-<name>, modified at noon UTC on `date`; `name` defaults to the slug. Its worktree is gone. Gives its file, or its location in `store`. */
export function archivedTask(h: string, main: string, date: string, fields: Fields, name = fields.slug, { store }: Seeding = {}): string {
  const worktree = path.join(main, '.claude/worktrees', name);
  const text = ledgerText({ worktree, branch: `me/${name}`, base: 'origin/main @ 1234567', ...fields });
  const time = new Date(`${date}T12:00:00Z`);
  if (store !== undefined) {
    const { archive } = store;
    const repo = repoKeyOf(main);
    const copy = `${date}-${name}`;
    assert.ok(archive.setModified, 'the store cannot set the time of an archive copy');
    archive.write(repo, copy, text);
    archive.setModified(repo, copy, time.getTime());
    return archive.location(repo, copy);
  }
  const file = path.join(storeFolder(h, 'ledger-archive', main), `${date}-${name}.md`);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  utimesSync(file, time, time);
  return file;
}

/** <name>.json, where the file store kept <name>.md before task records. */
export const recordFile = (file: string): string => file.replace(/\.md$/, '.json');

/**
 * The text of a ledger file as a reader of the store sees it: a task record <name>.json rendered to Markdown, and a
 * <name>.md that a record replaced read as that record. Any other file as it is.
 */
export function readLedgerFile(file: string): string {
  const record = file.endsWith('.json') ? file : recordFile(file);
  return existsSync(record) && (record !== file || file.endsWith('.json')) ? renderRecord(readRecordJson(readFileSync(record, 'utf8'), record)) : readFileSync(file, 'utf8');
}

/**
 * Writes `markdown` to a ledger file of the file store as the store keeps it: a task record for <name>.json, else as it
 * is. With `store`, `file` is the location of a backlog or active ledger there, which is written through the store.
 */
export function writeLedgerFile(file: string, markdown: string, { store }: Seeding = {}): void {
  if (store === undefined) return writeFileSync(file, file.endsWith('.json') ? recordJson(parseRecord(markdown)) : markdown);
  for (const place of ['backlog', 'active'] as const) {
    const found = store[place].repos().flatMap((repo) => store[place].list(repo)).find(({ location }) => location === file);
    if (found !== undefined) return store[place].write(found.repo, found.name, markdown);
  }
  assert.fail(`The store has no backlog or active ledger at ${file}.`);
}

/** Whether the store holds the ledger of `file`, as <name>.md from before task records or as its record <name>.json. */
export const hasLedgerFile = (file: string): boolean => existsSync(file) || existsSync(recordFile(file));

export function touch(file: string, iso: string): void {
  const time = new Date(iso);
  utimesSync(file, time, time);
}

export const lineWith = (output: string, text: string): string =>
  output.split('\n').find((line) => line.includes(text)) ?? assert.fail(`no line contains "${text}" in:\n${output}`);

/**
 * The seam: the SQLite store loads node:sqlite with import() or require, never process.getBuiltinModule, so a module
 * resolve hook preloaded with NODE_OPTIONS=--import can make it fail to load, as an older Node would. An older Node
 * itself needs no hook.
 */
export function withoutSqlite(h: string): NodeJS.ProcessEnv {
  if (noSqlite) return { ...process.env, HOME: h, NO_COLOR: '1', GIT_CONFIG_GLOBAL: path.join(h, '.gitconfig') };
  const hook = path.join(h, 'no-sqlite.mjs');
  writeFileSync(
    hook,
    [
      "import { registerHooks } from 'node:module';",
      'registerHooks({',
      '  resolve(specifier, context, nextResolve) {',
      "    if (specifier === 'node:sqlite') throw Object.assign(new Error(`No such built-in module: ${specifier}`), { code: 'ERR_UNKNOWN_BUILTIN_MODULE' });",
      '    return nextResolve(specifier, context);',
      '  },',
      '});',
      '',
    ].join('\n'),
  );
  const env = { ...process.env, HOME: h, NO_COLOR: '1', GIT_CONFIG_GLOBAL: path.join(h, '.gitconfig'), NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import ${pathToFileURL(hook).href}`.trim() };
  const probe = spawnSync(process.execPath, ['--input-type=module', '-e', "await import('node:sqlite')"], { env, encoding: 'utf8' });
  assert.notEqual(probe.status, 0, 'the resolve hook did not stop node:sqlite from loading');
  return env;
}

export const ledgerIn = (env: NodeJS.ProcessEnv, cwd: string, ...args: string[]): Ran => {
  const result = spawnSync(process.execPath, [LEDGER_BIN, ...args], { cwd, env, encoding: 'utf8' });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
};

const noRegisterHooks = typeof module.registerHooks !== 'function' && 'module.registerHooks, which the fixture needs, came in Node 22.15 and 23.5';
export const cannotHideSqlite = !noSqlite && noRegisterHooks;

