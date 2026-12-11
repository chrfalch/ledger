import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs, { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { recordProblem, SyncProblem } from '../tools/ledger/clone.js';
import { fileStore } from '../tools/ledger/file-store.js';
import { gitStore } from '../tools/ledger/git-store.js';
import { withLock } from '../tools/ledger/lock.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import type { LedgerStore } from '../tools/ledger/store.js';
import { git, home, ledgerText, ok, shortLimits, type Ran } from './ledger-core-fixtures.js';
import { answerGh, APP, APP_KEY, backgroundPids, backgroundSyncDone, failed, gitRan, GITHUB_TOKEN, hookContextHere, ledgerOkHere, machine, machineEnv, needsOperator, quietEnv, remote, remoteFiles, remoteHead, run, runHere, runs, setUpHere, token, until, URL, type Machine } from './ledger-git-fixtures.js';
import { HOOK_MS, shortLockWait, timed, started, remoteHook, holderOf } from './ledger-git-store-shared.js';

for (const slow of ['opens', 'closes'] as const) {
  test(`the whole session start stays within its 5 s when git hangs while git storage ${slow}`, async (t) => {
    const bare = remote(t);
    const a = machine(t, bare);
    await setUpHere(a);
    await ledgerOkHere(a, 'task', 'new', 'mine', '--goal', 'Made here.');
    await ledgerOkHere(a, 'go', 'mine');
    // Opening reads core.hooksPath to check the pre-push hook; closing counts the commits not pushed yet.
    const hangs = slow === 'opens' ? '*" --get-all core.hooksPath "*' : '*" rev-list --count "*';
    const stubs = path.join(a.h, 'hanging-git');
    mkdirSync(stubs);
    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
    writeFileSync(path.join(stubs, 'git'), `#!/bin/sh\ncase " $* " in ${hangs}) exec sleep 10 ;; esac\nexec '${realGit}' "$@"\n`, { mode: 0o755 });
    const env = { ...quietEnv(a), PATH: `${stubs}${path.delimiter}${quietEnv(a).PATH ?? ''}`, ...shortLimits({ hookMs: HOOK_MS }) };
    const [, startUp] = timed(() => run(a, ['--help'], { env }));

    const [ran, ms] = timed(() => run(a, ['hook', 'session-start'], { cwd: a.app, env, input: JSON.stringify({ hook_event_name: 'SessionStart', cwd: a.app }) }));

    assert.equal(ran.status, 0, ran.stderr);
    assert.ok(ms - startUp < HOOK_MS + 1000, `the session start took ${ms - startUp} ms after start-up`);
  });
}

test('a command starts the push while origin lacks a commit on the branch the clone pushes to, also when another branch of origin has it', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  await ledgerOkHere(a, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
  git(a.h, a.clone, 'push', '--quiet', 'origin', 'HEAD:refs/heads/side');
  assert.ok(!remoteFiles(bare).includes(`backlog/${APP}/fix-login.json`));

  ok(run(a, ['list'], { env: machineEnv(a) }));

  await until(() => remoteFiles(bare).includes(`backlog/${APP}/fix-login.json`) && backgroundSyncDone(a), 'the background push', 10_000);
});

test('sync init stops before it writes the pre-push hook through a hooks folder that a git template made a symbolic link', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  const template = path.join(a.h, 'git-template');
  const outside = path.join(a.h, 'outside-hooks');
  mkdirSync(template);
  mkdirSync(outside);
  symlinkSync(outside, path.join(template, 'hooks'));
  appendFileSync(path.join(a.h, '.gitconfig'), `[init]\n\ttemplateDir = ${template}\n`);

  assert.match(failed(await runHere(a, ['store', 'sync', 'init', URL])), /hooks is a symbolic link/);

  assert.deepEqual(readdirSync(outside), []);
  assert.equal(existsSync(a.clone), false);
  assert.equal(remoteHead(bare), '');
});

test('when gh says the repository is no longer private but the clone lock is busy, no later sync trusts the earlier check', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  await ledgerOkHere(a, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
  const before = remoteHead(bare);
  answerGh(a.h, { visibility: 'PUBLIC', isEmpty: false });
  const lock = path.join(a.h, '.claude/ledger-data.lock');
  writeFileSync(lock, JSON.stringify({ pid: process.pid, since: new Date().toISOString() }));
  needsOperator(await runHere(a, ['store', 'sync'], { env: shortLockWait(a) }));
  rmSync(lock);

  // A background sync asks gh at most once a day.
  await runHere(a, ['store', 'sync', '--quiet']);

  assert.equal(remoteHead(bare), before);
  assert.match(readFileSync(a.status, 'utf8'), /PUBLIC/);
});

test('a fetch never moves the remote-tracking branch back after the remote lost commits: ledger store sync and the session start refuse and say why', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  await ledgerOkHere(a, 'task', 'new', 'first', '--goal', 'First.');
  await ledgerOkHere(a, 'store', 'sync');
  const older = remoteHead(bare);
  await ledgerOkHere(a, 'task', 'new', 'second', '--goal', 'Second.');
  await ledgerOkHere(a, 'store', 'sync');
  const fetched = remoteHead(bare);
  git(path.dirname(bare), bare, 'update-ref', 'refs/heads/main', older);

  const output = needsOperator(await runHere(a, ['store', 'sync']));
  // So the warning can only come from the session start's own pull.
  rmSync(a.status);
  const context = await hookContextHere(a);

  assert.match(output, /lost commits/);
  assert.match(context, /^Ledger sync needs attention: \S+ lost commits that this clone fetched before/);
  assert.equal(git(a.h, a.clone, 'rev-parse', 'refs/remotes/origin/main'), fetched);
  assert.equal(remoteHead(bare), older);
});

for (const [what, prepare] of [
  ['the clone sets fetch.showForcedUpdates=false', (a: Machine) => (git(a.h, a.clone, 'config', 'fetch.showForcedUpdates', 'false'), quietEnv(a))],
  ['git speaks German', (a: Machine) => ({ ...quietEnv(a), LANG: 'de_DE.UTF-8', LC_ALL: 'de_DE.UTF-8', LANGUAGE: 'de' })],
] as const) {
  test(`a remote that lost commits is refused by their ancestry, not by what git says: ${what}`, async (t) => {
    const bare = remote(t);
    const a = machine(t, bare);
    await setUpHere(a);
    await ledgerOkHere(a, 'task', 'new', 'first', '--goal', 'First.');
    await ledgerOkHere(a, 'store', 'sync');
    const older = remoteHead(bare);
    await ledgerOkHere(a, 'task', 'new', 'second', '--goal', 'Second.');
    await ledgerOkHere(a, 'store', 'sync');
    const fetched = remoteHead(bare);
    git(path.dirname(bare), bare, 'update-ref', 'refs/heads/main', older);
    const env = prepare(a);

    const output = needsOperator(await runHere(a, ['store', 'sync'], { env }));
    rmSync(a.status);
    const hook = await runHere(a, ['hook', 'session-start'], { cwd: a.h, env, input: JSON.stringify({ hook_event_name: 'SessionStart', cwd: a.h }) });
    needsOperator(await runHere(a, ['store', 'sync'], { env }));

    assert.equal(hook.status, 0, hook.stderr);
    const context = (JSON.parse(hook.stdout) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
    assert.match(context, /^Ledger sync needs attention: \S+ lost commits that this clone fetched before/);
    assert.match(output, /lost commits/);
    assert.equal(git(a.h, a.clone, 'rev-parse', 'refs/remotes/origin/main'), fetched);
    assert.equal(remoteHead(bare), older);
  });
}

test('after the remote lost commits, git fetch --force origin in the clone and then ledger store sync push the commits made here again', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  await ledgerOkHere(a, 'task', 'new', 'first', '--goal', 'First.');
  await ledgerOkHere(a, 'store', 'sync');
  const older = remoteHead(bare);
  await ledgerOkHere(a, 'task', 'new', 'second', '--goal', 'Second.');
  await ledgerOkHere(a, 'store', 'sync');
  const fetched = remoteHead(bare);
  git(path.dirname(bare), bare, 'update-ref', 'refs/heads/main', older);
  needsOperator(await runHere(a, ['store', 'sync']));

  git(a.h, a.clone, 'fetch', '--quiet', '--force', 'origin');
  await ledgerOkHere(a, 'store', 'sync');

  assert.equal(remoteHead(bare), fetched);
});

test('when gh says the repository is no longer private but git cannot change the clone config, no later sync trusts the earlier check', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  await ledgerOkHere(a, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
  const before = remoteHead(bare);
  answerGh(a.h, { visibility: 'PUBLIC', isEmpty: false });
  const configLock = path.join(a.clone, '.git/config.lock');
  writeFileSync(configLock, '');
  assert.match(needsOperator(await runHere(a, ['store', 'sync'])), /PUBLIC/);
  rmSync(configLock);

  // A background sync asks gh at most once a day.
  await runHere(a, ['store', 'sync', '--quiet']);

  assert.equal(remoteHead(bare), before);
  assert.match(readFileSync(a.status, 'utf8'), /PUBLIC/);
});

test('the pre-push hook names a path with a line break and a path with a ? in its place as two paths', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  const before = remoteHead(bare);
  for (const file of ['a\nb', 'a?b']) writeFileSync(path.join(a.clone, file), 'x\n');
  git(a.h, a.clone, '--literal-pathspecs', 'add', '-f', '--', 'a\nb', 'a?b');
  git(a.h, a.clone, 'commit', '--quiet', '-m', 'two names');

  const pushed = gitRan(a.h, a.clone, 'push', 'origin', 'HEAD:main');

  assert.notEqual(pushed.status, 0, 'git push was not blocked');
  const named = pushed.stderr.split('\n').filter((line) => line.startsWith('  '));
  assert.deepEqual(named, ['  "a\\nb"', '  a?b']);
  assert.equal(remoteHead(bare), before);
});

test("a reclaim that stalls past its guard's time limit, while another process takes the lock, does not delete that lock", (t) => {
  const target = path.join(home(t), 'target');
  const lock = `${target}.lock`;
  writeFileSync(lock, holderOf(spawnSync('true').pid ?? 0, 0));
  const newOwner = JSON.stringify({ pid: process.pid, since: new Date().toISOString(), nonce: 'new owner' });
  // What such a stall lets happen: the guard runs out, another process reclaims the lock, and a new owner takes it.
  let stalled = false;
  const stallBefore = (file: unknown): void => {
    if (stalled || file !== lock) return;
    stalled = true;
    writeFileSync(lock, newOwner);
  };
  const [realRm, realRename] = [fs.rmSync, fs.renameSync];
  t.mock.method(fs, 'rmSync', ((file: string, options?: fs.RmOptions) => (stallBefore(file), realRm(file, options))) as typeof fs.rmSync);
  t.mock.method(fs, 'renameSync', ((from: string, to: string) => (stallBefore(from), realRename(from, to))) as typeof fs.renameSync);
  syncBuiltinESMExports();
  try {
    assert.throws(() => withLock(target, () => {}, { waitMs: 200 }), /Gave up waiting/);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }

  assert.ok(stalled, 'the reclaim neither deleted nor moved the lock');
  assert.equal(readFileSync(lock, 'utf8'), newOwner);
});

test('the test helper remoteFiles throws when the remote cannot be read, rather than report no files', (t) => {
  const notARepository = path.join(home(t), 'not-a-repository');
  mkdirSync(notARepository);
  assert.throws(() => remoteFiles(notARepository));
});

// ------------------------------------------------------------------------------------------- secret after a line break

const ANTHROPIC_KEY = token(['s', 'k-ant-'].join(''), 'api03-Xy9_Zw8-Vu7', 95);

const ANTHROPIC_KEY_BODY = ANTHROPIC_KEY.slice('sk-ant-'.length);

for (const [what, text] of [
  ['', 'x\n'],
  [', also when the file adds a secret', `${GITHUB_TOKEN}\n`],
] as const) {
  test(`the pre-push hook withholds a path whose secret-like part follows a line break, and never prints the secret${what}`, async (t) => {
    const bare = remote(t);
    const a = machine(t, bare);
    await setUpHere(a);
    const before = remoteHead(bare);
    const name = `x\n${ANTHROPIC_KEY}`;
    writeFileSync(path.join(a.clone, name), text);
    git(a.h, a.clone, '--literal-pathspecs', 'add', '-f', '--', name);
    git(a.h, a.clone, 'commit', '--quiet', '-m', 'odd name');

    const pushed = gitRan(a.h, a.clone, 'push', 'origin', 'HEAD:main');

    assert.notEqual(pushed.status, 0, 'git push was not blocked');
    assert.ok(!pushed.stderr.includes(ANTHROPIC_KEY_BODY), `the hook printed the secret:\n${pushed.stderr}`);
    assert.ok(!pushed.stderr.includes(GITHUB_TOKEN), `the hook printed the secret:\n${pushed.stderr}`);
    assert.match(pushed.stderr, /these paths are not:\n {2}<file name withheld>\n/);
    assert.equal(remoteHead(bare), before);
  });
}

// ------------------------------------------------------------------------------------------------ not private, sticky

test('after gh says the repository is not private, no sync trusts the earlier check, also when git cannot forget it and a later problem of another kind replaces the recorded one, until gh says PRIVATE again', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  await ledgerOkHere(a, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
  const before = remoteHead(bare);
  const calls = (): number => readFileSync(path.join(a.h, 'gh-calls'), 'utf8').trim().split('\n').length;
  const checked = (): boolean => gitRan(a.h, a.clone, 'config', '--get', 'ledger.checkedPrivate').status === 0;
  answerGh(a.h, { visibility: 'PUBLIC', isEmpty: false });
  const configLock = path.join(a.clone, '.git/config.lock');
  writeFileSync(configLock, '');

  assert.match(needsOperator(await runHere(a, ['store', 'sync'])), /PUBLIC/);
  assert.ok(checked(), 'git forgot the earlier check, so this test forces nothing');
  needsOperator(await runHere(a, ['store', 'sync', '--quiet']));
  assert.equal(remoteHead(bare), before, 'a background sync pushed after the forget failed');

  recordProblem(ledgerPaths(a.h), new SyncProblem('git', 'Could not commit in ~/.claude/ledger-data.'));
  const asked = calls();
  needsOperator(await runHere(a, ['store', 'sync', '--quiet']));
  assert.equal(remoteHead(bare), before, 'a background sync pushed after another problem replaced the recorded one');
  assert.equal(calls(), asked + 1, 'the background sync did not ask gh again');

  rmSync(configLock);
  answerGh(a.h, { visibility: 'PRIVATE', isEmpty: false });
  ok(await runHere(a, ['store', 'sync', '--quiet']));
  assert.ok(remoteFiles(bare).includes(`backlog/${APP}/fix-login.json`), 'a PRIVATE answer did not allow the push');
  assert.equal(existsSync(path.join(a.h, '.claude/ledger-data.not-private')), false);

  answerGh(a.h, 'fail');
  await ledgerOkHere(a, 'task', 'new', 'second', '--goal', 'Second.');
  ok(await runHere(a, ['store', 'sync', '--quiet']));
  assert.ok(remoteFiles(bare).includes(`backlog/${APP}/second.json`), 'after a PRIVATE answer, a background sync trusts it for a day again');
});

const ghCalls = (m: Machine): number => readFileSync(path.join(m.h, 'gh-calls'), 'utf8').trim().split('\n').length;

test('when gh says the repository is not private and neither the marker nor the clone config can be written, no later sync trusts the earlier check', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  await ledgerOkHere(a, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
  const before = remoteHead(bare);
  const [claude, gh, lockAfterAnswer] = [path.join(a.h, '.claude'), path.join(a.h, 'stub-bin/gh'), path.join(a.h, 'lock-claude-after-answer')];
  renameSync(gh, `${gh}-answer`);
  writeFileSync(gh, `#!/bin/sh\n"$0-answer" "$@"\nanswered=$?\n[ ! -f '${lockAfterAnswer}' ] || { rm '${lockAfterAnswer}'; chmod 555 "$HOME/.claude"; }\nexit $answered\n`, { mode: 0o755 });
  writeFileSync(lockAfterAnswer, '');
  answerGh(a.h, { visibility: 'PUBLIC', isEmpty: false });
  const configLock = path.join(a.clone, '.git/config.lock');
  writeFileSync(configLock, '');

  let ran: Ran;
  try {
    ran = await runHere(a, ['store', 'sync']);
  } finally {
    chmodSync(claude, 0o755);
  }
  rmSync(configLock);

  assert.equal(existsSync(lockAfterAnswer), false, 'gh was not asked, so this test forces nothing');
  assert.equal(gitRan(a.h, a.clone, 'config', '--get', 'ledger.checkedPrivate').status, 0, 'git forgot the earlier check, so this test forces nothing');
  assert.match(needsOperator(ran), /PUBLIC/);
  // A background sync asks gh at most once a day.
  needsOperator(await runHere(a, ['store', 'sync', '--quiet']));
  assert.equal(remoteHead(bare), before);
});

test('a sync that cannot write the not-private marker stops before it asks gh, so no answer that the repository is not private goes unrecorded', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  await ledgerOkHere(a, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
  const before = remoteHead(bare);
  mkdirSync(path.join(a.h, '.claude/ledger-data.not-private/occupied'), { recursive: true });
  const asked = ghCalls(a);

  const ran = await runHere(a, ['store', 'sync']);

  assert.equal(ghCalls(a), asked, 'gh was asked though the marker cannot be written');
  assert.match(needsOperator(ran), /could not write \S*ledger-data\.not-private/);
  assert.equal(remoteHead(bare), before);
});

test('a PRIVATE answer to a check that started before another check found the repository not private leaves the marker of that later check', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  await ledgerOkHere(a, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
  const [marker, hold] = [path.join(a.h, '.claude/ledger-data.not-private'), path.join(a.h, 'gh-hold')];
  const asked = ghCalls(a);
  writeFileSync(hold, '');
  const earlier = started(a, ['store', 'sync']);
  await until(() => ghCalls(a) > asked, 'the gh call of the earlier sync');
  rmSync(hold);
  answerGh(a.h, { visibility: 'PUBLIC', isEmpty: false });

  assert.match(needsOperator(run(a, ['store', 'sync'])), /PUBLIC/);
  answerGh(a.h, { visibility: 'PRIVATE', isEmpty: false });
  writeFileSync(path.join(a.h, 'gh-release'), '');
  ok(await earlier);

  assert.ok(existsSync(marker), 'the PRIVATE answer of the earlier check cleared the marker of the later one');
  const before = ghCalls(a);
  answerGh(a.h, 'fail');
  needsOperator(run(a, ['store', 'sync', '--quiet']));
  assert.equal(ghCalls(a), before + 1, 'a background sync trusted the check of the earlier sync');
});

// ------------------------------------------------------------------------------------------------ background teardown

test('a background sync that still runs when its test ends, after the wait for it ran out, is stopped before the test removes HOME', async (t) => {
  let pids: number[] = [];
  let h = '';
  await t.test('a wait for the background push that runs out', async (st) => {
    const bare = remote(st);
    const a = machine(st, bare);
    h = a.h;
    await setUpHere(a);
    remoteHook(bare, 'pre-receive', ['sleep 30']);
    ok(run(a, ['task', 'new', 'fix-login', '--goal', 'Users cannot log in.'], { env: machineEnv(a) }));
    pids = readFileSync(backgroundPids(a.h), 'utf8').split('\n').filter(Boolean).map(Number);

    await assert.rejects(until(() => remoteFiles(bare).includes(`backlog/${APP}/fix-login.json`), 'the background push', 500), /did not happen/);
  });

  assert.equal(pids.length, 1);
  assert.deepEqual(pids.filter(runs), [], 'a background sync outlived its test');
  assert.equal(existsSync(h), false);
});

// ------------------------------------------------------------------------------------------------------------ rewinds

test('after the remote lost commits on purpose, the refusal says how to accept that, and doing so pushes none of the lost commits back', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  await ledgerOkHere(a, 'task', 'new', 'first', '--goal', 'First.');
  await ledgerOkHere(a, 'store', 'sync');
  const older = remoteHead(bare);
  await ledgerOkHere(a, 'task', 'new', 'second', '--goal', 'Second.');
  await ledgerOkHere(a, 'store', 'sync');
  git(path.dirname(bare), bare, 'update-ref', 'refs/heads/main', older);
  await ledgerOkHere(a, 'task', 'new', 'third', '--goal', 'Third.');

  const output = needsOperator(await runHere(a, ['store', 'sync']));

  assert.match(output, /To push the lost commits back: run git fetch --force origin in \S+, then ledger store sync\./);
  assert.match(output, /git fetch --force origin, then git reset --hard origin\/main/);
  git(a.h, a.clone, 'fetch', '--quiet', '--force', 'origin');
  git(a.h, a.clone, 'reset', '--quiet', '--hard', 'origin/main');
  assert.match(await ledgerOkHere(a, 'store', 'sync'), /Nothing to push/);
  assert.equal(remoteHead(bare), older);
  assert.deepEqual(remoteFiles(bare).filter((file) => file.startsWith('backlog/')), [`backlog/${APP}/first.json`]);
  assert.equal(existsSync(path.join(a.clone, `backlog/${APP}/third.json`)), false, 'the reset keeps a change that was not pushed');
});

test('when git cannot check whether the remote lost commits, ledger store sync says so and does not report lost commits', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  await ledgerOkHere(a, 'task', 'new', 'first', '--goal', 'First.');
  await ledgerOkHere(a, 'store', 'sync');
  const older = remoteHead(bare);
  await ledgerOkHere(a, 'task', 'new', 'second', '--goal', 'Second.');
  await ledgerOkHere(a, 'store', 'sync');
  git(path.dirname(bare), bare, 'update-ref', 'refs/heads/main', older);
  const stubs = path.join(a.h, 'failing-git');
  mkdirSync(stubs);
  const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  writeFileSync(path.join(stubs, 'git'), `#!/bin/sh\ncase " $* " in *" merge-base --is-ancestor "*) echo "fatal: stub" >&2; exit 128 ;; esac\nexec '${realGit}' "$@"\n`, { mode: 0o755 });

  const output = failed(await runHere(a, ['store', 'sync'], { env: { ...quietEnv(a), PATH: `${stubs}${path.delimiter}${quietEnv(a).PATH ?? ''}` } }));

  assert.doesNotMatch(output, /lost commits that/);
  assert.match(output, /Could not check whether \S+ lost commits/);
  assert.equal(JSON.parse(readFileSync(a.status, 'utf8')).problem, 'git');
  assert.equal(remoteHead(bare), older);
});

test('a branch other than the one the clone pushes to, which the remote moved back, does not stop ledger store sync', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  await ledgerOkHere(a, 'task', 'new', 'first', '--goal', 'First.');
  await ledgerOkHere(a, 'store', 'sync');
  const older = remoteHead(bare);
  await ledgerOkHere(a, 'task', 'new', 'second', '--goal', 'Second.');
  await ledgerOkHere(a, 'store', 'sync');
  git(path.dirname(bare), bare, 'update-ref', 'refs/heads/side', remoteHead(bare));
  await ledgerOkHere(a, 'store', 'sync');
  assert.equal(git(a.h, a.clone, 'rev-parse', 'refs/remotes/origin/side'), remoteHead(bare), 'the clone did not fetch side');
  git(path.dirname(bare), bare, 'update-ref', 'refs/heads/side', older);
  await ledgerOkHere(a, 'task', 'new', 'third', '--goal', 'Third.');

  await ledgerOkHere(a, 'store', 'sync');

  assert.ok(remoteFiles(bare).includes(`backlog/${APP}/third.json`));
  assert.equal(git(a.h, a.clone, 'rev-parse', 'refs/remotes/origin/main'), remoteHead(bare));
});

test('when the remote lacks the branch the clone pushes to and another branch lost commits, ledger store sync says the branch is missing, and its advice pushes the branch again', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  await ledgerOkHere(a, 'task', 'new', 'first', '--goal', 'First.');
  await ledgerOkHere(a, 'store', 'sync');
  const older = remoteHead(bare);
  await ledgerOkHere(a, 'task', 'new', 'second', '--goal', 'Second.');
  await ledgerOkHere(a, 'store', 'sync');
  git(path.dirname(bare), bare, 'update-ref', 'refs/heads/side', remoteHead(bare));
  await ledgerOkHere(a, 'store', 'sync');
  git(path.dirname(bare), bare, 'update-ref', 'refs/heads/side', older);
  git(path.dirname(bare), bare, 'update-ref', '-d', 'refs/heads/main');

  const output = needsOperator(await runHere(a, ['store', 'sync']));

  assert.doesNotMatch(output, /Could not reach/);
  assert.match(output, /has no branch main, which this clone pushes to/);
  assert.match(output, /run git fetch --force origin in \S+, then ledger store sync/);
  assert.notEqual(JSON.parse(readFileSync(a.status, 'utf8')).problem, 'network');
  git(a.h, a.clone, 'fetch', '--quiet', '--force', 'origin');
  await ledgerOkHere(a, 'store', 'sync');
  assert.equal(remoteHead(bare), git(a.h, a.clone, 'rev-parse', 'HEAD'));
});

// --- Repo keys (LLP 0001 D10) in git storage ---

const gitAliases = (m: Machine): string => path.join(m.h, '.claude/ledger-aliases-git.json');

const openGit = (m: Machine): LedgerStore => gitStore(ledgerPaths(m.h), { backgroundSync: false });

test('git storage keeps repo aliases in ~/.claude/ledger-aliases-git.json, apart from those of file storage, and pushes none', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  const store = openGit(a);
  store.aliases.add('app', APP_KEY);
  store.close?.();

  const reopened = openGit(a);
  t.after(() => reopened.close?.());
  assert.deepEqual([...reopened.aliases.read()], [['app', APP_KEY]]);
  assert.deepEqual(JSON.parse(readFileSync(gitAliases(a), 'utf8')), { app: APP_KEY });
  assert.equal(fileStore(ledgerPaths(a.h)).aliases.read().size, 0);
  await ledgerOkHere(a, 'store', 'sync');
  assert.deepEqual(remoteFiles(bare).filter((file) => file.includes('alias')), []);

  reopened.aliases.remove('app', APP_KEY);
  assert.equal(reopened.aliases.read().size, 0);
  writeFileSync(gitAliases(a), '[]\n');
  assert.match(reopened.aliases.problem() ?? '', /ledger-aliases-git\.json is not a JSON object of repo aliases/);
});

test('git storage files a task under its repo key, URI-encoded as one folder, and pushes it there', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);

  await ledgerOkHere(a, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
  await ledgerOkHere(a, 'store', 'sync');

  assert.ok(remoteFiles(bare).includes(`backlog/${APP}/fix-login.json`), remoteFiles(bare).join('\n'));
});

test('git storage refuses to write through the folder of a repo key that is a symbolic link', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  const outside = path.join(a.h, 'outside');
  mkdirSync(outside);
  mkdirSync(path.join(a.clone, 'backlog'), { recursive: true });
  symlinkSync(outside, path.join(a.clone, 'backlog', APP));

  const ran = await runHere(a, ['task', 'new', 'fix-login', '--goal', 'Users cannot log in.']);

  assert.equal(ran.status, 1, ran.stdout);
  assert.match(ran.stderr, /symbolic link/);
  assert.deepEqual(readdirSync(outside), []);
});

test('git storage lists evidence in ~/.claude/ledger-evidence that has no archive copy as orphan evidence', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  const left = path.join(a.h, '.claude/ledger-evidence/app/2026-01-02-gone');
  mkdirSync(left, { recursive: true });
  writeFileSync(path.join(left, 'red.txt'), 'failing\n');

  const store = openGit(a);
  t.after(() => store.close?.());

  assert.deepEqual(store.archive.orphanEvidence(), [{ repo: 'app', name: '2026-01-02-gone' }]);
});

test('ledger store migrate --repo-ids with git storage moves clone ledgers and their evidence to the repo key, commits and pushes the move, and keeps the alias out of the clone', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  const evidence = path.join(a.h, 'evidence');
  mkdirSync(evidence);
  writeFileSync(path.join(evidence, 'red.txt'), 'failing\n');
  const store = openGit(a);
  store.backlog.write('app', 'idea', ledgerText({ slug: 'idea', main: a.app }));
  store.archive.write('app', '2026-01-01-old', ledgerText({ slug: 'old', main: a.app }), evidence);
  store.close?.();
  await ledgerOkHere(a, 'store', 'sync');
  assert.ok(remoteFiles(bare).includes('backlog/app/idea.json'));

  await ledgerOkHere(a, 'store', 'migrate', '--repo-ids');
  await ledgerOkHere(a, 'store', 'sync');

  const ledgers = remoteFiles(bare).filter((file) => /^(backlog|archive)\//.test(file));
  assert.deepEqual(ledgers, [`archive/${APP}/2026-01-01-old.json`, `backlog/${APP}/idea.json`]);
  assert.equal(git(a.h, a.clone, 'status', '--porcelain'), '');
  assert.equal(readFileSync(path.join(a.h, '.claude/ledger-evidence', APP, '2026-01-01-old/red.txt'), 'utf8'), 'failing\n');
  assert.equal(existsSync(path.join(a.h, '.claude/ledger-evidence/app')), false);
  assert.deepEqual(JSON.parse(readFileSync(gitAliases(a), 'utf8')), { app: APP_KEY });
});

test('migrate file → git copies the repo aliases into git storage, and a git storage alias that cannot be read stops it with nothing changed and exit 6', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  fileStore(ledgerPaths(a.h)).aliases.add('app', APP_KEY);
  await ledgerOkHere(a, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
  ok(await runHere(a, ['store', 'sync', 'init', URL]));
  writeFileSync(gitAliases(a), '[]\n');

  assert.match(needsOperator(await runHere(a, ['store', 'migrate', '--to', 'git'])), /stopped, and nothing changed/);
  assert.equal(existsSync(path.join(a.clone, 'backlog', APP)), false);

  rmSync(gitAliases(a));
  await ledgerOkHere(a, 'store', 'migrate', '--to', 'git');

  assert.deepEqual(JSON.parse(readFileSync(gitAliases(a), 'utf8')), { app: APP_KEY });
  assert.ok(remoteFiles(bare).includes(`backlog/${APP}/fix-login.json`));
  assert.deepEqual(remoteFiles(bare).filter((file) => file.includes('alias')), []);
});
