import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { branchOf, clearStaleGitLocks, SyncProblem } from '../tools/ledger/clone.js';
import { systemClock } from '../tools/ledger/clock.js';
import { NEEDS_OPERATOR } from '../tools/ledger/failure.js';
import { inRun } from '../tools/ledger/run-io.js';
import { commandEnv, git, home } from './ledger-core-fixtures.js';
import { APP, failed, ledgerOkHere, machine, remote, remoteFiles, remoteHead, runHere, setUpHere, type Machine } from './ledger-git-fixtures.js';

const MINUTE_MS = 60_000;

/** A machine whose first ledger is committed and pushed. */
async function synced(t: TestContext): Promise<Machine> {
  const m = machine(t, remote(t));
  await setUpHere(m);
  await ledgerOkHere(m, 'task', 'new', 'first', '--goal', 'First.');
  await ledgerOkHere(m, 'store', 'sync');
  return m;
}

/** A lock file at `name` in the clone, as a git that stopped `ageMs` ago left it. */
function leaveLock(m: Machine, name: string, ageMs = 10 * MINUTE_MS): string {
  const lock = path.join(m.clone, name);
  mkdirSync(path.dirname(lock), { recursive: true });
  writeFileSync(lock, '');
  ageLock(lock, ageMs);
  return lock;
}

function ageLock(lock: string, ageMs: number): void {
  const at = new Date(Date.now() - ageMs);
  utimesSync(lock, at, at);
}

const branchLock = (m: Machine): string => `.git/refs/heads/${git(m.h, m.clone, 'symbolic-ref', '--short', 'HEAD')}.lock`;

/**
 * A ledger `later` written while `name` was a fresh lock, so its commit failed and it waits uncommitted for a sync, as
 * after a git stopped at a deadline; then the lock ages to `ageMs`.
 */
async function writtenBehindLock(m: Machine, name: string, ageMs?: number): Promise<string> {
  const lock = leaveLock(m, name, 0);
  const ran = await runHere(m, ['task', 'new', 'later', '--goal', 'Comes later.']);
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stderr, /not committed/);
  if (ageMs !== undefined) ageLock(lock, ageMs);
  return lock;
}

const laterOnRemote = (m: Machine): boolean => remoteFiles(m.bare).includes(`backlog/${APP}/later.json`);

const removedLines = (output: string, name: string): string[] =>
  output.split('\n').filter((line) => new RegExp(`Removed ${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} from ~/\\.claude/ledger-data, left by a git that stopped at .+; no git is running there\\.`).test(line));

/**
 * A sync that kept the lock: exit 6 by default, or `status`, the lock still there, nothing new committed or pushed, and
 * the wait-then-sync advice.
 */
async function assertKept(m: Machine, lock: string, before: { head: string; pushed: string }, status = NEEDS_OPERATOR): Promise<string> {
  const output = failed(await runHere(m, ['store', 'sync']), status);
  assert.ok(existsSync(lock), 'the lock was removed');
  assert.equal(git(m.h, m.clone, 'rev-parse', 'HEAD'), before.head, 'the sync committed');
  assert.equal(remoteHead(m.bare), before.pushed, 'the sync pushed');
  assert.match(output, /\.git\/index\.lock/);
  assert.match(output, /nothing was committed or pushed/);
  assert.match(output, /ledger store sync/);
  assert.doesNotMatch(output, /git failed|Unable to create/);
  return output;
}

const tips = (m: Machine): { head: string; pushed: string } => ({ head: git(m.h, m.clone, 'rev-parse', 'HEAD'), pushed: remoteHead(m.bare) });

/** `child` once it printed "ready"; it is killed when the test ends. */
async function ready(t: TestContext, child: ChildProcess): Promise<void> {
  t.after(() => {
    child.kill('SIGKILL');
  });
  await new Promise<void>((resolve, reject) => {
    let out = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      out += chunk.toString();
      if (out.includes('ready')) resolve();
    });
    child.on('exit', () => reject(new Error('the process exited before it was ready')));
  });
}

// ----------------------------------------------------------------------------------------------------- stale lock cleared

test('ledger store sync removes a .git/index.lock left 10 minutes ago, says so once, then commits and pushes', async (t) => {
  const m = await synced(t);
  const lock = await writtenBehindLock(m, '.git/index.lock', 10 * MINUTE_MS);

  const ran = await runHere(m, ['store', 'sync']);

  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(removedLines(`${ran.stdout}${ran.stderr}`, '.git/index.lock').length, 1, `one removal line expected:\n${ran.stdout}${ran.stderr}`);
  assert.equal(existsSync(lock), false);
  assert.ok(laterOnRemote(m), 'the ledger written behind the lock is not on the remote');
  assert.equal(git(m.h, m.clone, 'rev-parse', 'HEAD'), remoteHead(m.bare));
});

test('a ledger write removes a .git/index.lock left 10 minutes ago and commits', async (t) => {
  const m = await synced(t);
  const lock = leaveLock(m, '.git/index.lock');
  const head = git(m.h, m.clone, 'rev-parse', 'HEAD');

  const ran = await runHere(m, ['task', 'new', 'later', '--goal', 'Comes later.']);

  assert.equal(ran.status, 0, ran.stderr);
  assert.doesNotMatch(ran.stderr, /not committed/);
  assert.equal(existsSync(lock), false);
  assert.notEqual(git(m.h, m.clone, 'rev-parse', 'HEAD'), head, 'nothing was committed');
  assert.equal(git(m.h, m.clone, 'status', '--porcelain'), '');
});

test('ledger store sync removes a lock of the branch ref left 10 minutes ago, then commits and pushes', async (t) => {
  const m = await synced(t);
  const name = branchLock(m);
  const lock = await writtenBehindLock(m, name, 10 * MINUTE_MS);

  const ran = await runHere(m, ['store', 'sync']);

  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(removedLines(`${ran.stdout}${ran.stderr}`, name).length, 1, `one removal line expected:\n${ran.stdout}${ran.stderr}`);
  assert.equal(existsSync(lock), false);
  assert.ok(laterOnRemote(m), 'the ledger written behind the lock is not on the remote');
});

// --------------------------------------------------------------------------------------------------------- lock kept

test('ledger store sync keeps a fresh .git/index.lock, says how old it is and to wait, commits nothing, and exits 1, as the lock clears by itself', async (t) => {
  const m = await synced(t);
  const lock = await writtenBehindLock(m, '.git/index.lock');
  const before = tips(m);

  const output = await assertKept(m, lock, before, 1);

  assert.match(output, /is \d+ seconds? old/);
  assert.match(output, /[Ww]ait/);
  assert.doesNotMatch(output, /by hand|[Rr]emove it/);
  assert.equal(laterOnRemote(m), false);
});

test('ledger store sync keeps an old .git/index.lock that a running program holds open, and exits 1, as waiting for that program clears it', async (t) => {
  const m = await synced(t);
  const lock = leaveLock(m, '.git/index.lock');
  const holder = spawn(process.execPath, ['-e', `require('node:fs').openSync(${JSON.stringify(lock)}, 'r'); console.log('ready'); setInterval(() => {}, 1000);`], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await ready(t, holder);

  const output = await assertKept(m, lock, tips(m), 1);

  assert.match(output, /open in a running program/);
  assert.doesNotMatch(output, /by hand/);
});

test('ledger store sync keeps an old .git/index.lock while a git runs in the clone, and exits 1, as waiting for that git clears it', async (t) => {
  const m = await synced(t);
  const lock = leaveLock(m, '.git/index.lock');
  // hash-object waits for its stdin to close, so this git runs in the clone until the test kills it.
  const running = spawn('git', ['hash-object', '--stdin'], { cwd: m.clone, env: commandEnv(m.h), stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => {
    running.kill('SIGKILL');
  });
  await once(running, 'spawn');

  const output = await assertKept(m, lock, tips(m), 1);

  assert.match(output, /a git is running in ~\/\.claude\/ledger-data/);
  assert.match(output, /[Ww]ait for that git to finish/);
  assert.doesNotMatch(output, /by hand/);
});

test('ledger store sync keeps an old .git/index.lock when it cannot check for a running git, and says it may be removed by hand', async (t) => {
  const m = await synced(t);
  const lock = leaveLock(m, '.git/index.lock');
  const lsof = path.join(m.h, 'stub-bin/lsof');
  writeFileSync(lsof, '#!/bin/sh\necho "lsof: cannot read the process table" >&2\nexit 2\n');
  chmodSync(lsof, 0o755);

  const output = await assertKept(m, lock, tips(m));

  assert.match(output, /could not check for a running git/);
  assert.match(output, /by hand/);
  assert.match(output, /An agent does not run these git steps: it asks the operator to run them in a terminal\./);
});

test('a lock check that runs out of time keeps the lock and exits 1, as the next run checks again; an lsof that cannot answer still exits 6', (t) => {
  const h = home(t);
  const clone = path.join(h, 'clone');
  mkdirSync(clone);
  git(h, clone, 'init', '--quiet', '--initial-branch', 'main');
  const lock = path.join(clone, '.git/index.lock');
  writeFileSync(lock, '');
  ageLock(lock, 10 * MINUTE_MS);
  const keptWith = (lsof: string, deadline?: number): SyncProblem => {
    writeFileSync(path.join(h, 'stub-bin/lsof'), `#!/bin/sh\n${lsof}\n`, { mode: 0o755 });
    try {
      inRun({ env: commandEnv(h), console, clock: systemClock }, () => clearStaleGitLocks(clone, deadline, () => {}));
    } catch (error) {
      if (error instanceof SyncProblem) return error;
      throw error;
    }
    return assert.fail('the lock was removed');
  };

  for (const [why, late] of [
    ['the time was up before lsof ran', keptWith('exit 1', Date.now() - 1)],
    ['lsof ran past the deadline', keptWith('exec sleep 5', Date.now() + 500)],
  ] as const) {
    assert.equal(late.exitCode, 1, why);
    assert.match(late.message, /ran out of time/, why);
    assert.match(late.message, /again/, why);
    assert.doesNotMatch(late.message, /by hand/, why);
  }
  const unchecked = keptWith('echo "lsof: cannot read the process table" >&2\nexit 2');
  assert.equal(unchecked.exitCode, NEEDS_OPERATOR);
  assert.match(unchecked.message, /by hand/);
  assert.ok(existsSync(lock), 'the lock was removed');
});

test('a sync and a ledger write with no git lock file in the clone never run lsof', async (t) => {
  const m = await synced(t);
  const lsof = path.join(m.h, 'stub-bin/lsof');
  const calls = path.join(m.h, 'lsof-calls');
  writeFileSync(lsof, `#!/bin/sh\necho "$*" >> "${calls}"\nexit 1\n`);
  chmodSync(lsof, 0o755);

  await ledgerOkHere(m, 'task', 'new', 'later', '--goal', 'Comes later.');
  await ledgerOkHere(m, 'store', 'sync');

  assert.ok(laterOnRemote(m));
  assert.equal(existsSync(calls), false, 'lsof ran');
});

test('branchOf exits 6 for a detached HEAD only; a git that fails or runs out of time exits 1', (t) => {
  const h = home(t);
  const clone = path.join(h, 'clone');
  mkdirSync(clone);
  git(h, clone, 'init', '--quiet', '--initial-branch', 'main');
  git(h, clone, 'commit', '--quiet', '--allow-empty', '-m', 'first');
  const exitCodeOf = (call: () => string): number => {
    try {
      call();
    } catch (error) {
      if (error instanceof SyncProblem) return error.exitCode;
      throw error;
    }
    return assert.fail('branchOf did not throw');
  };

  assert.equal(branchOf(clone), 'main');
  assert.equal(exitCodeOf(() => branchOf(clone, Date.now() - 1)), 1, 'out of time');
  assert.equal(exitCodeOf(() => branchOf(path.join(h, 'no-clone'))), 1, 'git failed');
  const printsMain = path.join(h, 'prints-main');
  mkdirSync(printsMain);
  const withGitThat = (end: string, call: () => string): number => {
    writeFileSync(path.join(printsMain, 'git'), `#!/bin/sh\necho main\n${end}\n`, { mode: 0o755 });
    const env = { ...process.env, PATH: `${printsMain}${path.delimiter}${process.env.PATH ?? ''}` };
    return inRun({ env, console, clock: systemClock }, () => exitCodeOf(call));
  };
  assert.equal(withGitThat('exit 128', () => branchOf(clone)), 1, 'git failed after it printed main');
  assert.equal(withGitThat('exec sleep 5', () => branchOf(clone, Date.now() + 1_000)), 1, 'git ran out of time after it printed main');
  git(h, clone, 'checkout', '--quiet', '--detach');
  assert.equal(exitCodeOf(() => branchOf(clone)), NEEDS_OPERATOR, 'detached');
});
