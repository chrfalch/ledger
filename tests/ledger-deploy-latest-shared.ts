import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { type TestContext } from 'node:test';
import { freshHome, REPO } from './helpers.js';

type DeployRun = { code: number; stdout: string; stderr: string };

type LaunchctlRun = { code: number; stdout: string; stderr: string };

type ServeAgent = { platform: NodeJS.Platform; uid: number; launchctl: (args: readonly string[]) => LaunchctlRun };

type DeployOptions = { repo: string; json?: boolean; timeLimitMs?: number; serveAgent?: ServeAgent };

type DeployLatest = (options: DeployOptions) => DeployRun | Promise<DeployRun>;

export type Deployed = { commit: string; subject: string; from: string; to: string; reinstalled: string[]; installed: string[]; warnings: string[]; needsReload: boolean; restartedServe: boolean };

export type Report = ({ ok: true } & Deployed) | { ok: false; error: string } | ({ ok: false; error: string } & Deployed);

// A computed specifier, so the suite type-checks and each test fails on its own until the module exists.
const DEPLOY_LATEST = new URL('../tools/ledger/deploy-latest.js', import.meta.url).href;

/** A launchctl that runs nothing and records each call; `print` and `kickstart` give the exit code of those subcommands. */
export function fakeLaunchctl({ print = 113, kickstart = 0 }: { print?: number; kickstart?: number } = {}) {
  const calls: string[][] = [];
  const launchctl = (args: readonly string[]): LaunchctlRun => {
    calls.push([...args]);
    const code = args[0] === 'print' ? print : args[0] === 'kickstart' ? kickstart : 0;
    return { code, stdout: '', stderr: code === 0 ? '' : `${args[0]} failed: boom` };
  };
  return { calls, launchctl };
}

export const UID = 501;

// No test runs the real launchctl: on a Mac with the agent loaded, a deploy that moves main would restart it. A test
// that runs bin/ledger gets the fake launchctl of cliEnv on its PATH.
export async function deployLatest(options: DeployOptions): Promise<DeployRun> {
  const module: { deployLatest: DeployLatest } = await import(DEPLOY_LATEST);
  return module.deployLatest({ serveAgent: { platform: 'darwin', uid: UID, launchctl: fakeLaunchctl().launchctl }, ...options });
}

export async function deployLatestJson(repo: string, options: Omit<DeployOptions, 'repo' | 'json'> = {}): Promise<{ code: number; report: Report }> {
  const { code, stdout, stderr } = await deployLatest({ repo, json: true, ...options });
  assert.equal(stderr, '');
  return { code, report: JSON.parse(stdout) as Report };
}

export function succeeded(run: { code: number; report: Report }): Extract<Report, { ok: true }> {
  assert.equal(run.code, 0, JSON.stringify(run.report));
  assert.equal(run.report.ok, true, JSON.stringify(run.report));
  return run.report as Extract<Report, { ok: true }>;
}

export function stopped(run: { code: number; report: Report }): string {
  assert.notEqual(run.code, 0);
  assert.equal(run.report.ok, false, JSON.stringify(run.report));
  return (run.report as Extract<Report, { ok: false }>).error;
}

export const oneLine = (text: string): void => assert.match(text, /^[^\n]+$/, JSON.stringify(text));

/** `child` is a shell script the stub runs and waits for, as tools/deploy.ts waits for claude plugin install. */
type StubConfig = { stdout?: string[]; stderr?: string[]; exitCode?: number; readStdin?: boolean; sleepMs?: number; child?: string; ignoreTerm?: boolean };

type StubRun = { cwd: string; argv: string[]; stdinTty: boolean; stdin?: string; pullCheck: string | null; repoVariables: string[] };

/**
 * Stands in for tools/deploy.ts. bin/deploy changes into its checkout first, so the stub finds its settings and logs
 * each run in the folder that holds the checkout, outside the repository it deploys.
 */
export const STUB_DEPLOY = `import { spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { isatty } from 'node:tty';

export function main(argv: string[]): void {
  const folder = path.dirname(process.cwd());
  const stub = JSON.parse(readFileSync(path.join(folder, 'deploy-stub.json'), 'utf8'));
  const stdin = stub.readStdin ? readFileSync(0, 'utf8') : undefined;
  if (stub.ignoreTerm) process.on('SIGTERM', () => {});
  const repoVariables = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE'].filter((name) => name in process.env);
  const run = { cwd: process.cwd(), argv, stdinTty: isatty(0), stdin, pullCheck: process.env.DEPLOY_PULL_CHECK ?? null, repoVariables };
  appendFileSync(path.join(folder, 'deploy-runs.jsonl'), JSON.stringify(run) + '\\n');
  for (const line of stub.stdout ?? []) console.log(line);
  for (const line of stub.stderr ?? []) console.error(line);
  if (stub.child) spawnSync('sh', ['-c', stub.child], { stdio: 'inherit' });
  if (stub.sleepMs) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, stub.sleepMs);
  process.exitCode = stub.exitCode ?? 0;
}
`;

function gitEnv(home: string): NodeJS.ProcessEnv {
  return {
    HOME: home,
    GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Deploy Test',
    GIT_AUTHOR_EMAIL: 'deploy@example.test',
    GIT_COMMITTER_NAME: 'Deploy Test',
    GIT_COMMITTER_EMAIL: 'deploy@example.test',
    DEPLOY_PULL_CHECK: undefined,
    DEPLOY_FROM_WORKTREE: undefined,
  };
}

/** Points this process's git and HOME at `home` for one test, since deployLatest runs git and bin/deploy from here. */
function useHome(t: TestContext, home: string): void {
  useEnv(t, gitEnv(home));
}

export function useEnv(t: TestContext, overrides: NodeJS.ProcessEnv): void {
  const saved = Object.fromEntries(Object.keys(overrides).map((name) => [name, process.env[name]]));
  const apply = (values: NodeJS.ProcessEnv) => {
    for (const [name, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  apply(overrides);
  t.after(() => apply(saved));
}

/**
 * An origin, the main checkout `repo` cloned from it with bin/deploy over the stub tools/deploy.ts, and a peer clone
 * that pushes commits the main checkout has not fetched. `files` fills the checkout before its first commit.
 */
export function deployRepo(t: TestContext, files: (repo: string) => void = stubFiles) {
  const home = freshHome(t);
  useHome(t, home);
  const env = { ...process.env, ...gitEnv(home) };
  const origin = path.join(home, 'origin.git');
  const repo = path.join(home, 'repo');
  const peer = path.join(home, 'peer');
  const git = (cwd: string, ...args: string[]): string => {
    const result = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git(home, 'init', '--quiet', '--bare', '--initial-branch=main', origin);
  git(home, 'clone', '--quiet', origin, repo);
  files(repo);
  symlinkSync(path.join(REPO, 'node_modules'), path.join(repo, 'node_modules'));
  appendFileSync(path.join(repo, '.git/info/exclude'), '/node_modules\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '--quiet', '-m', 'Initial deploy stub');
  git(repo, 'push', '--quiet', '-u', 'origin', 'main');
  git(repo, 'remote', 'set-head', 'origin', 'main');
  git(home, 'clone', '--quiet', origin, peer);
  const commit = (cwd: string, subject: string): string => {
    appendFileSync(path.join(cwd, 'history.txt'), `${subject}\n`);
    git(cwd, 'add', 'history.txt');
    git(cwd, 'commit', '--quiet', '-m', subject);
    return git(cwd, 'rev-parse', 'HEAD');
  };
  const pushed = (subject: string): string => {
    const sha = commit(peer, subject);
    git(peer, 'push', '--quiet');
    return sha;
  };
  const stub = (config: StubConfig): void => writeFileSync(path.join(home, 'deploy-stub.json'), JSON.stringify(config));
  const runs = (): StubRun[] => {
    const log = path.join(home, 'deploy-runs.jsonl');
    return existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as StubRun) : [];
  };
  stub({ stdout: ['mods     ledger@ledger already installed'] });
  const head = (): string => git(repo, 'rev-parse', 'HEAD');
  const short = (sha: string): string => git(repo, 'rev-parse', '--short', sha);
  return { home, origin, repo, peer, env, git, commit, pushed, stub, runs, head, short, initial: head() };
}

function stubFiles(repo: string): void {
  mkdirSync(path.join(repo, 'bin'));
  mkdirSync(path.join(repo, 'tools'));
  for (const file of ['package.json', 'bin/package.json', 'bin/deploy', 'tools/deploy-mods-lines.ts']) copyFileSync(path.join(REPO, file), path.join(repo, file));
  writeFileSync(path.join(repo, 'tools/deploy.ts'), STUB_DEPLOY);
  writeFileSync(path.join(repo, 'notes.txt'), 'tracked\n');
}

/** Serves the fetch from the real origin through a stand-in ssh, which first runs `meanwhile` in the main checkout. */
export function fetchMeanwhile(t: TestContext, fixture: ReturnType<typeof deployRepo>, meanwhile: string): void {
  sshOrigin(t, fixture, `cd '${fixture.repo}' && ${meanwhile}\nexec git upload-pack '${fixture.origin}'\n`);
  // Otherwise git first runs the stand-in with -G, to learn whether it is OpenSSH, and `meanwhile` runs twice.
  useEnv(t, { GIT_SSH_VARIANT: 'simple' });
}

export const PARTIAL_DEPLOY: StubConfig = {
  stdout: ['mods     reinstalled ledger@ledger (installed copy differed from mods/ledger)', 'mods     skipped (no claude CLI on PATH)'],
  stderr: ['deploy: links failed: boom'],
  exitCode: 1,
};

/** Points origin at an ssh address served by `script`, a shell script run in place of ssh. */
export function sshOrigin(t: TestContext, fixture: ReturnType<typeof deployRepo>, script: string): void {
  const ssh = path.join(fixture.home, 'fake-ssh.sh');
  writeFileSync(ssh, script);
  fixture.git(fixture.repo, 'remote', 'set-url', 'origin', 'ssh://deploy.invalid/origin.git');
  useEnv(t, { GIT_SSH_COMMAND: `sh '${ssh}'` });
}
