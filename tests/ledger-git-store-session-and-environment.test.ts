import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { cloneEnv } from '../tools/ledger/clone.js';
import { withLock } from '../tools/ledger/lock.js';
import { sqliteStore } from '../tools/ledger/sqlite-store.js';
import { git, home, noSqlite, ok, shortLimits } from './ledger-core-fixtures.js';
import { answerGh, APP, APP_KEY, failed, ledgerOk, ledgerOkHere, machine, quietEnv, remote, remoteFiles, remoteHead, run, runHere, setUpHere, today, URL } from './ledger-git-fixtures.js';
import { HOOK_MS, PULL_MS, timed, elsewhere, holderOf } from './ledger-git-store-shared.js';

test('the whole session start in a linked worktree stays within its 5 s, when the pull uses its share and git then hangs in the main checkout', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  await ledgerOkHere(a, 'task', 'new', 'first', '--goal', 'First.');
  await ledgerOkHere(a, 'store', 'sync');
  const b = machine(t, bare);
  answerGh(b.h, { visibility: 'PRIVATE', isEmpty: false });
  await setUpHere(b);
  await ledgerOkHere(a, 'task', 'new', 'later', '--goal', 'Comes later.');
  await ledgerOkHere(a, 'store', 'sync');
  await ledgerOkHere(b, 'task', 'new', 'mine', '--goal', 'Made on B.');
  await ledgerOkHere(b, 'go', 'mine');
  const rewriting = path.join(b.h, 'rewriting');
  const slow = path.join(b.clone, '.git/hooks/post-rewrite');
  writeFileSync(slow, `#!/bin/sh\nexec >/dev/null 2>&1 </dev/null\ntouch '${rewriting}'\nsleep 30\n`);
  chmodSync(slow, 0o755);
  const stubs = path.join(b.h, 'hanging-git');
  mkdirSync(stubs);
  const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  // Only the main checkout hangs, so the session finds its own active task first, and then lists every task.
  writeFileSync(path.join(stubs, 'git'), `#!/bin/sh\nfor arg in "$@"; do case "$arg" in '${b.app}') exec sleep 30 ;; esac; done\nexec '${realGit}' "$@"\n`, { mode: 0o755 });
  const env = { ...quietEnv(b), PATH: `${stubs}${path.delimiter}${quietEnv(b).PATH ?? ''}`, ...shortLimits({ hookMs: HOOK_MS }) };
  const [, startUp] = timed(() => run(b, ['--help'], { env }));
  const mine = path.join(b.app, '.claude/worktrees/mine');

  const [ran, ms] = timed(() => run(b, ['hook', 'session-start'], { cwd: mine, env, input: JSON.stringify({ hook_event_name: 'SessionStart', cwd: mine }) }));

  assert.equal(ran.status, 0, ran.stderr);
  assert.match((JSON.parse(ran.stdout) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext, /^Task mine in \S+ — /m);
  assert.ok(existsSync(rewriting), 'the session start did not rebase');
  // The limit starts when the hook starts its work. The second on top is for the work after the last git call, which
  // reads files only, and for start-up times that differ between runs; without one deadline the hook takes about 9 s.
  assert.ok(ms - startUp < HOOK_MS + 1000, `the session start took ${ms - startUp} ms after start-up`);
});

test('a waiting task whose PR gh says is merged after the session start used up its git time is still marked done and committed', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  await ledgerOkHere(a, 'task', 'new', 'first', '--goal', 'First.');
  await ledgerOkHere(a, 'store', 'sync');
  const b = machine(t, bare);
  answerGh(b.h, { visibility: 'PRIVATE', isEmpty: false });
  await setUpHere(b);
  await ledgerOkHere(a, 'task', 'new', 'later', '--goal', 'Comes later.');
  await ledgerOkHere(a, 'store', 'sync');
  await ledgerOkHere(b, 'task', 'new', 'mine', '--goal', 'Made on B.');
  await ledgerOkHere(b, 'go', 'mine');
  const pr = 'https://github.com/acme/app/pull/7';
  await ledgerOkHere(b, 'task', 'pr', pr, '--task', 'mine');
  // The pull hangs in its rebase until its share of the hook's time is up; gh then answers after the end of that time.
  const slow = path.join(b.clone, '.git/hooks/post-rewrite');
  writeFileSync(slow, '#!/bin/sh\nexec >/dev/null 2>&1 </dev/null\nsleep 30\n', { mode: 0o755 });
  const stubs = path.join(b.h, 'pr-stubs');
  mkdirSync(stubs);
  const merged = JSON.stringify({ state: 'MERGED', reviewDecision: 'APPROVED', statusCheckRollup: [] });
  const ghSeconds = ((HOOK_MS - PULL_MS) * 1.5) / 1000;
  writeFileSync(path.join(stubs, 'gh'), `#!/bin/sh\n[ "$1 $2 $3" = "pr view ${pr}" ] || exec "$HOME/stub-bin/gh" "$@"\nsleep ${ghSeconds}\nprintf '%s\\n' '${merged}'\n`, { mode: 0o755 });
  const env = { ...quietEnv(b), PATH: `${stubs}${path.delimiter}${quietEnv(b).PATH ?? ''}`, ...shortLimits({ hookMs: HOOK_MS }) };
  const mine = path.join(b.app, '.claude/worktrees/mine');

  const ran = run(b, ['hook', 'session-start'], { cwd: mine, env, input: JSON.stringify({ hook_event_name: 'SessionStart', cwd: mine }) });

  assert.equal(ran.status, 0, ran.stderr);
  const context = (JSON.parse(ran.stdout) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
  assert.match(context, /^Needs you:\n- mine: PR merged; the task is done\./m);
  assert.match(ledgerOk(b, 'show', 'mine', '--repo', 'app'), new RegExp(`^- status: done ${today()}$`, 'm'));
  assert.equal(git(b.h, b.clone, 'status', '--porcelain'), '');
});

test('git in the clone ignores GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE and GIT_CONFIG_* of the environment ledger runs in', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  const appHead = git(a.h, a.app, 'rev-parse', 'HEAD');
  const env = {
    ...quietEnv(a),
    GIT_DIR: path.join(a.app, '.git'),
    GIT_WORK_TREE: a.app,
    GIT_INDEX_FILE: path.join(a.h, 'other-index'),
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'remote.origin.url',
    GIT_CONFIG_VALUE_0: elsewhere(a),
  };

  ok(await runHere(a, ['task', 'new', 'fix-login', '--goal', 'Users cannot log in.'], { env }));
  ok(await runHere(a, ['store', 'sync'], { env }));

  git(a.h, a.clone, 'cat-file', '-e', `HEAD:backlog/${APP}/fix-login.json`);
  assert.equal(git(a.h, a.app, 'rev-parse', 'HEAD'), appHead);
  assert.ok(remoteFiles(bare).includes(`backlog/${APP}/fix-login.json`));
});

test('sync init asks gh for the visibility and whether the repository is empty, and refuses when gh and git disagree on empty', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  answerGh(a.h, { visibility: 'PRIVATE', isEmpty: false });

  assert.match(failed(await runHere(a, ['store', 'sync', 'init', URL])), /empty/);

  assert.match(readFileSync(path.join(a.h, 'gh-calls'), 'utf8'), /--json visibility,isEmpty/);
  assert.equal(existsSync(a.clone), false);
  assert.equal(remoteHead(bare), '');
});

for (const flag of ['--assume-unchanged', '--skip-worktree']) {
  test(`a ledger the clone's index marks ${flag.slice(2)} is not committed: the command warns and records it`, async (t) => {
    const bare = remote(t);
    const a = machine(t, bare);
    await setUpHere(a);
    await ledgerOkHere(a, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
    git(a.h, a.clone, 'update-index', flag, `backlog/${APP}/fix-login.json`);

    const ran = await runHere(a, ['task', 'park', 'fix-login', '--reason', 'waits for design']);

    assert.match(ran.stderr, /not committed/);
    assert.equal(JSON.parse(readFileSync(a.status, 'utf8')).problem, 'git');
    assert.doesNotMatch(git(a.h, a.clone, 'show', `HEAD:backlog/${APP}/fix-login.json`), /waits for design/);
  });
}

test('migrate git → sqlite --remove-source moves the ledgers, removes them from git storage and pushes that', { skip: noSqlite }, async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  await ledgerOkHere(a, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
  await ledgerOkHere(a, 'task', 'new', 'old', '--goal', 'Old work.');
  await ledgerOkHere(a, 'task', 'retire', 'old');
  await ledgerOkHere(a, 'store', 'sync');
  const archived = `archive/${APP}/${today()}-old.json`;
  assert.ok(remoteFiles(bare).includes(archived));

  await ledgerOkHere(a, 'store', 'migrate', '--to', 'sqlite', '--remove-source');

  const store = sqliteStore({ home: a.h });
  t.after(() => store.close?.());
  assert.match(store.backlog.read(APP_KEY, 'fix-login')?.text ?? '', /Users cannot log in\./);
  assert.ok(store.archive.has(APP_KEY, `${today()}-old`));
  assert.deepEqual(JSON.parse(readFileSync(path.join(a.h, '.claude/ledger-settings.json'), 'utf8')), { storage: 'sqlite' });
  const files = remoteFiles(bare);
  for (const file of [`backlog/${APP}/fix-login.json`, archived]) assert.ok(!files.includes(file), `${file} is still pushed`);
  assert.equal(git(a.h, a.clone, 'status', '--porcelain'), '');
});

// ------------------------------------------------------------------------------------------------- clone and its lock

test('git in the clone ignores GIT_ALTERNATE_OBJECT_DIRECTORIES of the environment ledger runs in', () => {
  const before = process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
  process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES = '/elsewhere/objects';
  try {
    assert.equal(cloneEnv().GIT_ALTERNATE_OBJECT_DIRECTORIES, undefined);
  } finally {
    if (before === undefined) delete process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
    else process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES = before;
  }
});

test('a reclaim guard older than its time limit is taken over, also while a process with its pid runs, so a left-over lock behind it is reclaimed', (t) => {
  const target = path.join(home(t), 'target');
  writeFileSync(`${target}.lock`, holderOf(spawnSync('true').pid ?? 0, 0));
  writeFileSync(`${target}.lock.reclaim`, holderOf(process.pid, 10 * 60_000));

  assert.equal(
    withLock(target, () => 'ran', { waitMs: 2000 }),
    'ran',
  );
  assert.equal(existsSync(`${target}.lock`), false);
  assert.equal(existsSync(`${target}.lock.reclaim`), false);
});

test('a lock wait that runs out names the lock and its reclaim guard', async (t) => {
  const target = path.join(home(t), 'target');
  writeFileSync(`${target}.lock`, holderOf(process.pid, 0));

  assert.throws(
    () => withLock(target, () => 'ran', { waitMs: 50 }),
    (error: Error) => error.message.includes(`${target}.lock `) && error.message.includes(`${target}.lock.reclaim`),
  );
});
