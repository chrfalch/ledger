import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { commonDir, gitTimedOut, limitGitCalls, resetGitLimits } from '../tools/ledger/git.js';
import { REPO } from './helpers.js';
import { type Deployed, type Report, fakeLaunchctl, UID, deployLatest, deployLatestJson, succeeded, stopped, oneLine, STUB_DEPLOY, useEnv, deployRepo, fetchMeanwhile, PARTIAL_DEPLOY } from './ledger-deploy-latest-shared.js';

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Whether `check` holds within `ms`, asked every 50 ms. */
async function eventually(check: () => boolean, ms = 3000): Promise<boolean> {
  for (const until = Date.now() + ms; Date.now() < until; await delay(50)) if (check()) return true;
  return check();
}

/** Makes the stub's bin/deploy wait for a child, as for claude plugin install; the child's pid is in `pidFile`. */
function stubWithChild(fixture: ReturnType<typeof deployRepo>): string {
  const pidFile = path.join(fixture.home, 'install.pid');
  fixture.stub({ child: `echo $$ > '${pidFile}'; exec sleep 30` });
  return pidFile;
}

function childStarted(t: TestContext, pidFile: string): number {
  const pid = Number(readFileSync(pidFile, 'utf8'));
  t.after(() => {
    if (running(pid)) process.kill(pid, 'SIGKILL');
  });
  return pid;
}

test('deploy --latest stops bin/deploy and every process it started when the time runs out', async (t) => {
  const fixture = deployRepo(t);
  const pidFile = stubWithChild(fixture);
  assert.match(stopped(await deployLatestJson(fixture.repo, { timeLimitMs: 4000 })), /bin\/deploy ran out of time/);
  const install = childStarted(t, pidFile);
  assert.ok(await eventually(() => !running(install)), `process ${install}, which bin/deploy started, still runs`);
});

test('deploy --latest kills what ignores SIGTERM at the time limit once a short grace is over', async (t) => {
  const fixture = deployRepo(t);
  const pidFile = path.join(fixture.home, 'install.pid');
  fixture.stub({ ignoreTerm: true, child: `trap '' TERM; echo $$ > '${pidFile}'; exec sleep 30` });
  const timeLimitMs = 4000;
  const started = Date.now();
  assert.match(stopped(await deployLatestJson(fixture.repo, { timeLimitMs })), /bin\/deploy ran out of time/);
  // The time limit, the grace of a tenth of it, and some slack.
  assert.ok(Date.now() - started < timeLimitMs * 1.1 + 1500, `${Date.now() - started} ms`);
  const install = childStarted(t, pidFile);
  assert.ok(await eventually(() => !running(install)), `process ${install}, which bin/deploy started, still runs`);
});

/** From the moment `marker` exists, Date.now, by which the time limit is kept, reads `jumpMs` later than the time is. */
function clockJumpsOnce(t: TestContext, marker: string, jumpMs: number): void {
  const now = Date.now;
  t.mock.method(Date, 'now', () => now() + (existsSync(marker) ? jumpMs : 0));
}

test('deploy --latest does not start bin/deploy when the fast-forward used up the time, and says so', async (t) => {
  const fixture = deployRepo(t);
  const latest = fixture.pushed('Remote commit');
  const merged = path.join(fixture.home, 'merged');
  writeFileSync(path.join(fixture.repo, '.git/hooks/post-merge'), `#!/bin/sh\ntouch '${merged}'\n`, { mode: 0o755 });
  clockJumpsOnce(t, merged, 120_000);
  const run = await deployLatestJson(fixture.repo, { timeLimitMs: 120_000 });
  const error = stopped(run);
  oneLine(error);
  assert.match(error, /^Nothing deployed: git fetch and git merge used up the 2 minutes .*bin\/deploy did not start/);
  const report = run.report as Extract<Report, { ok: false }> & Partial<Deployed>;
  assert.deepEqual({ from: report.from, to: report.to }, { from: fixture.short(fixture.initial), to: fixture.short(latest) });
  assert.equal(fixture.head(), latest);
  assert.deepEqual(fixture.runs(), []);
});

test('deploy --latest names the check after the fetch when the time runs out in it', async (t) => {
  const fixture = deployRepo(t);
  fixture.pushed('Remote commit');
  const fetched = path.join(fixture.home, 'fetched');
  fetchMeanwhile(t, fixture, `touch '${fetched}'`);
  clockJumpsOnce(t, fetched, 120_000);
  const error = stopped(await deployLatestJson(fixture.repo, { timeLimitMs: 120_000 }));
  assert.equal(error, 'Nothing deployed: git status ran out of time; ledger deploy --latest has 2 minutes in all.');
  assert.equal(fixture.head(), fixture.initial);
  assert.deepEqual(fixture.runs(), []);
});

/** Puts a git first on PATH that fails each call with `failing` among its arguments, and hands the others to git. */
function failGitCalls(t: TestContext, fixture: ReturnType<typeof deployRepo>, failing: string): void {
  const git = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  const bin = path.join(fixture.home, 'failing-git');
  mkdirSync(bin);
  writeFileSync(path.join(bin, 'git'), `#!/bin/sh\ncase " $* " in *' ${failing} '*) echo 'fatal: stand-in failure' >&2; exit 128 ;; esac\nexec '${git}' "$@"\n`, { mode: 0o755 });
  useEnv(t, { PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}` });
}

test('deploy --latest stops, rather than report HEAD as a commit, when git cannot read the commits', async (t) => {
  const fixture = deployRepo(t);
  fixture.pushed('Remote commit');
  failGitCalls(t, fixture, 'rev-parse --short');
  const run = await deployLatestJson(fixture.repo);
  oneLine(stopped(run));
  assert.ok(!JSON.stringify(run.report).includes('"HEAD"'), JSON.stringify(run.report));
  assert.equal(fixture.head(), fixture.initial);
  assert.deepEqual(fixture.runs(), []);
});

test('deploy --latest gives the git failure, not a detached HEAD, when git cannot name the branch of the main checkout', async (t) => {
  const fixture = deployRepo(t);
  fixture.pushed('Remote commit');
  failGitCalls(t, fixture, 'branch --show-current');
  const error = stopped(await deployLatestJson(fixture.repo));
  oneLine(error);
  assert.match(error, /git branch --show-current failed .*stand-in failure/);
  assert.doesNotMatch(error, /detached/);
  assert.equal(fixture.head(), fixture.initial);
  assert.deepEqual(fixture.runs(), []);
});

test('deploy --latest started in a linked worktree fast-forwards and deploys the main checkout', async (t) => {
  const fixture = deployRepo(t);
  const worktree = path.join(fixture.home, 'task worktree');
  fixture.git(fixture.repo, 'worktree', 'add', '--quiet', '-b', 'task', worktree, 'origin/main');
  const latest = fixture.pushed('Remote commit');
  const report = succeeded(await deployLatestJson(worktree));
  assert.equal(report.commit, fixture.short(latest));
  assert.equal(fixture.head(), latest);
  assert.equal(fixture.git(worktree, 'rev-parse', 'HEAD'), fixture.initial);
  assert.deepEqual(fixture.runs().map(({ cwd }) => cwd), [realpathSync(fixture.repo)]);
});

test('deploy --latest deploys the main checkout also with the GIT_DIR, GIT_WORK_TREE and GIT_INDEX_FILE of a worktree, as in a git hook', async (t) => {
  const fixture = deployRepo(t);
  const worktree = path.join(fixture.home, 'task worktree');
  fixture.git(fixture.repo, 'worktree', 'add', '--quiet', '-b', 'task', worktree, 'origin/main');
  const latest = fixture.pushed('Remote commit');
  const gitDir = fixture.git(worktree, 'rev-parse', '--absolute-git-dir');
  useEnv(t, { GIT_DIR: gitDir, GIT_WORK_TREE: worktree, GIT_INDEX_FILE: path.join(gitDir, 'index') });
  const report = succeeded(await deployLatestJson(worktree));
  assert.equal(report.commit, fixture.short(latest));
  assert.equal(fixture.head(), latest);
  assert.deepEqual(fixture.runs().map(({ cwd, repoVariables }) => ({ cwd, repoVariables })), [{ cwd: realpathSync(fixture.repo), repoVariables: [] }]);
});

test('deploy --latest leaves the git limits of the process as it found them', async (t) => {
  const fixture = deployRepo(t);
  const elsewhere = path.join(fixture.home, 'elsewhere');
  mkdirSync(elsewhere);
  t.after(resetGitLimits);
  limitGitCalls(60_000, Date.now() - 1);
  assert.equal(commonDir(elsewhere), undefined);
  succeeded(await deployLatestJson(fixture.repo));
  assert.ok(gitTimedOut(elsewhere), 'a folder that did not answer before still counts as one');
  assert.equal(commonDir(fixture.repo), undefined, 'git calls still end at the deadline set before');
});

/** Copies this repo's files, uncommitted ones too, so a bin/ledger run from the copy acts on the copy and never on this repo. */
function ledgerCopy(repo: string): void {
  const listed = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: REPO, encoding: 'utf8' });
  assert.equal(listed.status, 0, listed.stderr);
  for (const file of listed.stdout.split('\0')) {
    if (!file || file.startsWith('.claude/') || !existsSync(path.join(REPO, file))) continue;
    mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    copyFileSync(path.join(REPO, file), path.join(repo, file));
  }
  writeFileSync(path.join(repo, 'tools/deploy.ts'), STUB_DEPLOY);
  writeFileSync(path.join(repo, 'notes.txt'), 'tracked\n');
}

/**
 * The environment of a bin/ledger run, with a launchctl first on PATH that logs its arguments, one call a line, to
 * the returned `calls` file, and exits 113 as for an agent that is not loaded.
 */
function cliEnv(fixture: ReturnType<typeof deployRepo>): { env: NodeJS.ProcessEnv; calls: string } {
  const bin = path.join(fixture.home, 'fake-bin');
  const calls = path.join(fixture.home, 'launchctl-calls.txt');
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(bin, 'launchctl'), `#!/bin/sh\necho "$*" >> '${calls}'\nexit 113\n`, { mode: 0o755 });
  return { env: { ...fixture.env, NO_COLOR: '1', PATH: `${bin}${path.delimiter}${fixture.env.PATH ?? ''}` }, calls };
}

const launchctlCalls = (file: string): string[] => (existsSync(file) ? readFileSync(file, 'utf8').trimEnd().split('\n') : []);

function ledgerIn(fixture: ReturnType<typeof deployRepo>, args: string[], input: string) {
  const { env, calls } = cliEnv(fixture);
  const result = { ...spawnSync(path.join(fixture.repo, 'bin/ledger'), args, { cwd: fixture.home, env, input, encoding: 'utf8' }), launchctlCalls: () => launchctlCalls(calls) };
  assert.ifError(result.error);
  return result;
}

test('ledger deploy --latest --json deploys the latest main of the checkout that holds bin/ledger, with stdin closed', async (t) => {
  const fixture = deployRepo(t, ledgerCopy);
  fixture.stub({ stdout: ['mods     ledger@ledger already installed'], readStdin: true });
  const latest = fixture.pushed('Remote commit');
  const result = ledgerIn(fixture, ['deploy', '--latest', '--json'], 'y\n');
  assert.equal(result.status, 0, result.stderr);
  const report = succeeded({ code: result.status ?? 1, report: JSON.parse(result.stdout) as Report });
  assert.equal(report.commit, fixture.short(latest));
  assert.equal(fixture.head(), latest);
  const [run, ...more] = fixture.runs();
  assert.deepEqual(more, []);
  assert.deepEqual({ cwd: run.cwd, stdin: run.stdin, force: run.argv.includes('--force') }, { cwd: realpathSync(fixture.repo), stdin: '', force: false });
  assert.deepEqual(result.launchctlCalls(), process.platform === 'darwin' ? [`print gui/${process.getuid?.()}/ledger.serve`] : []);
});

test('ledger deploy without --latest passes its arguments to bin/deploy and pulls nothing', async (t) => {
  const fixture = deployRepo(t, ledgerCopy);
  fixture.pushed('Remote commit');
  const result = ledgerIn(fixture, ['deploy', '--agents', 'researcher,runner'], '');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fixture.head(), fixture.initial);
  assert.deepEqual(fixture.runs().map(({ argv }) => argv), [['--agents', 'researcher,runner']]);
});

test('ledger deploy --latest refuses any option but --json, and deploys nothing', async (t) => {
  const fixture = deployRepo(t, ledgerCopy);
  fixture.pushed('Remote commit');
  const result = ledgerIn(fixture, ['deploy', '--latest', '--force'], '');
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.stderr.trim(), 'ledger deploy --latest takes only --json, not --force.');
  assert.equal(fixture.head(), fixture.initial);
  assert.deepEqual(fixture.runs(), []);
});

test('ledger deploy --latest passes a signal it gets on to bin/deploy and every process bin/deploy started', async (t) => {
  const fixture = deployRepo(t, ledgerCopy);
  const pidFile = stubWithChild(fixture);
  const ledger = spawn(path.join(fixture.repo, 'bin/ledger'), ['deploy', '--latest', '--json'], { cwd: fixture.home, env: cliEnv(fixture).env, stdio: 'ignore' });
  t.after(() => ledger.kill('SIGKILL'));
  const exited = once(ledger, 'exit');
  assert.ok(await eventually(() => existsSync(pidFile) && Number(readFileSync(pidFile, 'utf8')) > 0, 30_000), 'bin/deploy started its child');
  const install = childStarted(t, pidFile);
  ledger.kill('SIGINT');
  await exited;
  assert.ok(await eventually(() => !running(install)), `process ${install}, which bin/deploy started, still runs`);
});

test('/ledger:deploy reads the report by the names of its fields, all of them and no others', async (t) => {
  const fixture = deployRepo(t);
  // A deploy that fails after the fast-forward reports every field.
  fixture.stub(PARTIAL_DEPLOY);
  fixture.pushed('Remote commit');
  const { report } = await deployLatestJson(fixture.repo);
  const prompt = readFileSync(path.join(REPO, 'mods/ledger/commands/deploy.md'), 'utf8');
  // Steps 1 and 2 read the report, step 3 calls T3; `timeout` is the Bash parameter that step 1 sets.
  const reading = prompt.slice(0, prompt.indexOf('\n3. '));
  const named = new Set([...reading.matchAll(/`"?(\w+)"?(?::[^`]*)?`/g)].map(([, name]) => name).filter((name) => name !== 'timeout'));
  assert.deepEqual([...named].sort(), Object.keys(report).sort());
});

const SERVICE = `gui/${UID}/ledger.serve`;

test('deploy --latest that moves main restarts a loaded ledger serve launch agent', async (t) => {
  const fixture = deployRepo(t);
  fixture.pushed('Remote commit');
  const fake = fakeLaunchctl({ print: 0 });
  const report = succeeded(await deployLatestJson(fixture.repo, { serveAgent: { platform: 'darwin', uid: UID, launchctl: fake.launchctl } }));
  assert.deepEqual(fake.calls, [['print', SERVICE], ['kickstart', '-k', SERVICE]]);
  assert.equal(report.restartedServe, true);
  assert.deepEqual(report.warnings, []);
});

test('deploy --latest says in plain text that it restarted ledger serve', async (t) => {
  const fixture = deployRepo(t);
  fixture.pushed('Remote commit');
  const { stdout } = await deployLatest({ repo: fixture.repo, serveAgent: { platform: 'darwin', uid: UID, launchctl: fakeLaunchctl({ print: 0 }).launchctl } });
  assert.ok(stdout.includes('Restarted ledger serve, so the task page runs the new version.'), stdout);
});

test('deploy --latest restarts no ledger serve launch agent that launchd has not loaded', async (t) => {
  const fixture = deployRepo(t);
  fixture.pushed('Remote commit');
  const fake = fakeLaunchctl({ print: 113 });
  const report = succeeded(await deployLatestJson(fixture.repo, { serveAgent: { platform: 'darwin', uid: UID, launchctl: fake.launchctl } }));
  assert.ok(!fake.calls.some(([command]) => command === 'kickstart'), JSON.stringify(fake.calls));
  assert.equal(report.restartedServe, false);
});

test('deploy --latest restarts no ledger serve when main was already up to date', async (t) => {
  const fixture = deployRepo(t);
  const fake = fakeLaunchctl({ print: 0 });
  const report = succeeded(await deployLatestJson(fixture.repo, { serveAgent: { platform: 'darwin', uid: UID, launchctl: fake.launchctl } }));
  assert.ok(!fake.calls.some(([command]) => command === 'kickstart'), JSON.stringify(fake.calls));
  assert.equal(report.restartedServe, false);
});

test('deploy --latest runs no launchctl outside macOS', async (t) => {
  const fixture = deployRepo(t);
  fixture.pushed('Remote commit');
  const fake = fakeLaunchctl({ print: 0 });
  const report = succeeded(await deployLatestJson(fixture.repo, { serveAgent: { platform: 'linux', uid: UID, launchctl: fake.launchctl } }));
  assert.deepEqual(fake.calls, []);
  assert.equal(report.restartedServe, false);
});

test('deploy --latest restarts no ledger serve when bin/deploy fails', async (t) => {
  const fixture = deployRepo(t);
  fixture.stub(PARTIAL_DEPLOY);
  fixture.pushed('Remote commit');
  const fake = fakeLaunchctl({ print: 0 });
  stopped(await deployLatestJson(fixture.repo, { serveAgent: { platform: 'darwin', uid: UID, launchctl: fake.launchctl } }));
  assert.deepEqual(fake.calls, []);
});

test('deploy --latest that cannot restart ledger serve still succeeds, and warns with the command to run by hand', async (t) => {
  const fixture = deployRepo(t);
  fixture.pushed('Remote commit');
  const fake = fakeLaunchctl({ print: 0, kickstart: 1 });
  const report = succeeded(await deployLatestJson(fixture.repo, { serveAgent: { platform: 'darwin', uid: UID, launchctl: fake.launchctl } }));
  assert.equal(report.restartedServe, false);
  const warning = report.warnings.find((text) => text.includes(`launchctl kickstart -k ${SERVICE}`));
  assert.ok(warning?.includes('kickstart failed: boom'), JSON.stringify(report.warnings));
});
