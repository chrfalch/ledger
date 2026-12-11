import assert from 'node:assert/strict';
import { spawn as spawnAsync, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { limitCloneGitCalls, setUpClone } from '../tools/ledger/clone.js';
import { Failure } from '../tools/ledger/failure.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import { allowRemoteForTests, pullForSession } from '../tools/ledger/sync.js';
import { REPO } from './helpers.js';
import { git, home, ok, type Ran } from './ledger-core-fixtures.js';
import { answerGh, APP, backgroundSyncDone, failed, gitRan, GITHUB_TOKEN, hookFile, ledgerOkHere, machine, machineEnv, needsOperator, quietEnv, remote, remoteFiles, remoteHead, run, runHere, setUpHere, until, URL, type Machine } from './ledger-git-fixtures.js';
import { ASKS_THE_OPERATOR, assertOwnHook, timed, remoteHook, LOCK_CONTENDER, startContenders, holderOf } from './ledger-git-store-shared.js';

/** Runs `count` LOCK_CONTENDER processes on `target`, each round at the same moment, and gives each one's count of wrongs. */
async function contendFor(target: string, rounds: number, count: number): Promise<number[]> {
  const env = {
    ...process.env,
    LOCK_MODULE: pathToFileURL(path.join(REPO, 'tools/ledger/lock.ts')).href,
    WAIT_MODULE: pathToFileURL(path.join(REPO, 'tools/ledger/wait.ts')).href,
    TARGET: target,
    ROUNDS: String(rounds),
    ROUND_MS: '300',
    LEDGER_TEST_DELAY_MS: '20',
  };
  const contender = (): Promise<Ran> =>
    new Promise((resolve, reject) => {
      const child = spawnAsync(process.execPath, ['--input-type=module', '-e', LOCK_CONTENDER], { cwd: REPO, env });
      let [stdout, stderr] = ['', ''];
      child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
      child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
      child.on('error', reject);
      child.on('close', (status) => resolve({ status, stdout, stderr }));
    });
  const running = Array.from({ length: count }, contender);
  await startContenders(target, count);
  const ran = await Promise.all(running);
  for (const { status, stderr } of ran) assert.equal(status, 0, stderr);
  return ran.map(({ stdout }) => Number(stdout));
}

test('a left-over lock behind a left-over reclaim guard is taken over by one process at a time: of eight that find both at once, none holds the lock with another', async (t) => {
  const target = path.join(home(t), 'target');
  const rounds = 40;
  const gone = spawnSync('true').pid ?? 0;
  for (let round = 0; round < rounds; round++) {
    writeFileSync(`${target}-${round}.lock`, holderOf(gone, 0));
    writeFileSync(`${target}-${round}.lock.reclaim`, holderOf(gone, 0));
  }

  assert.deepEqual(await contendFor(target, rounds, 8), [0, 0, 0, 0, 0, 0, 0, 0], 'two processes held a lock at once');
  for (let round = 0; round < rounds; round++) {
    assert.equal(existsSync(`${target}-${round}.lock`), false, `the lock of round ${round} is left`);
    assert.equal(existsSync(`${target}-${round}.lock.reclaim`), false, `the guard of round ${round} is left`);
  }
});

test('a clone whose .git is a symbolic link is no git storage: a command exits 6 and says why', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  const moved = path.join(a.h, 'moved.git');
  renameSync(path.join(a.clone, '.git'), moved);
  symlinkSync(moved, path.join(a.clone, '.git'));

  assert.match(needsOperator(await runHere(a, ['task', 'new', 'fix-login', '--goal', 'Users cannot log in.'])), /\.git is not a folder/);
  assert.equal(existsSync(path.join(a.clone, `backlog/${APP}/fix-login.json`)), false);
});

test('a clone whose git names another top folder is no git storage: a command exits 6 and says why', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  const other = path.join(a.h, 'other-tree');
  mkdirSync(other);
  git(a.h, a.clone, 'config', 'core.worktree', other);

  assert.match(needsOperator(await runHere(a, ['task', 'new', 'fix-login', '--goal', 'Users cannot log in.'])), /top folder/);
  assert.equal(existsSync(path.join(a.clone, `backlog/${APP}/fix-login.json`)), false);
  assert.deepEqual(readdirSync(other), []);
});

test('a git that does not finish while it checks the clone fails with exit 1, as it says nothing of the clone; a git that finds no repository there still exits 6', async (t) => {
  const a = machine(t, remote(t));
  await setUpHere(a);
  const exitOf = (): { exitCode: number; message: string } => {
    try {
      setUpClone(ledgerPaths(a.h));
    } catch (error) {
      if (error instanceof Failure) return error;
      throw error;
    }
    return assert.fail('setUpClone did not throw');
  };

  limitCloneGitCalls(Date.now() - 1);
  let outOfTime: { exitCode: number; message: string };
  try {
    outOfTime = exitOf();
  } finally {
    limitCloneGitCalls(Infinity);
  }
  assert.equal(outOfTime.exitCode, 1, outOfTime.message);
  assert.match(outOfTime.message, /the time for it was up/);
  assert.doesNotMatch(outOfTime.message, /sync init/);

  rmSync(path.join(a.clone, '.git/HEAD'));
  const noRepository = exitOf();
  assert.equal(noRepository.exitCode, 6, noRepository.message);
  assert.match(noRepository.message, /ledger store sync init/);
});

test('a clone whose .git/hooks is a symbolic link is no git storage: ledger store sync exits 6 and writes no hook through it', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  const outside = path.join(a.h, 'outside-hooks');
  renameSync(path.join(a.clone, '.git/hooks'), outside);
  rmSync(path.join(outside, 'pre-push'));
  symlinkSync(outside, path.join(a.clone, '.git/hooks'));

  assert.match(needsOperator(await runHere(a, ['store', 'sync'])), /hooks is a symbolic link/);
  assert.equal(existsSync(path.join(outside, 'pre-push')), false);
});

test('ledger store sync refuses to rebase a merge commit made in the clone, which a rebase would drop: exit 6, the merge stays, nothing is pushed', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  await ledgerOkHere(a, 'task', 'new', 'first', '--goal', 'First.');
  await ledgerOkHere(a, 'store', 'sync');
  const b = machine(t, bare);
  answerGh(b.h, { visibility: 'PRIVATE', isEmpty: false });
  await setUpHere(b);
  git(b.h, b.clone, 'checkout', '--quiet', '-b', 'side');
  writeFileSync(path.join(b.clone, `backlog/${APP}/side.md`), '# side\n');
  git(b.h, b.clone, 'add', '-A');
  git(b.h, b.clone, 'commit', '--quiet', '-m', 'side');
  git(b.h, b.clone, 'checkout', '--quiet', 'main');
  writeFileSync(path.join(b.clone, `backlog/${APP}/main.md`), '# main\n');
  git(b.h, b.clone, 'add', '-A');
  git(b.h, b.clone, 'commit', '--quiet', '-m', 'main');
  git(b.h, b.clone, 'merge', '--quiet', '--no-ff', '-m', 'merge side', 'side');
  const merge = git(b.h, b.clone, 'rev-parse', 'HEAD');
  await ledgerOkHere(a, 'task', 'new', 'later', '--goal', 'Comes later.');
  await ledgerOkHere(a, 'store', 'sync');
  const before = remoteHead(bare);

  const output = needsOperator(await runHere(b, ['store', 'sync']));
  assert.match(output, /merge commit/);
  assert.match(output, ASKS_THE_OPERATOR);

  assert.equal(git(b.h, b.clone, 'rev-parse', 'HEAD'), merge);
  assert.equal(remoteHead(bare), before);
});

/** The pull of the session start, in this process, so no other step of the session start, such as opening the store, repairs anything. */
function pullHere(m: Machine): void {
  const before = process.env.HOME;
  // The git config of HOME sends the GitHub URL of these tests to the bare repository.
  process.env.HOME = m.h;
  allowRemoteForTests(m.bare);
  try {
    pullForSession(ledgerPaths(m.h), Date.now() + 5000);
  } finally {
    process.env.HOME = before;
  }
}

for (const when of ['a ledger command', 'the session-start pull'] as const) {
  test(`${when} puts back a pre-push hook that was changed, and the core.hooksPath that names it`, async (t) => {
    const bare = remote(t);
    const a = machine(t, bare);
    await setUpHere(a);
    writeFileSync(hookFile(a), '#!/bin/sh\nexit 0\n');
    git(a.h, a.clone, 'config', 'core.hooksPath', path.join(a.h, 'elsewhere'));

    if (when === 'a ledger command') await ledgerOkHere(a, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
    else pullHere(a);

    assertOwnHook(a);
  });
}

test('a path whose name holds a line break is outside the allowlist of ledger store sync and of the pre-push hook', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  const before = remoteHead(bare);
  mkdirSync(path.join(a.clone, `backlog/${APP}`), { recursive: true });
  writeFileSync(path.join(a.clone, `backlog/${APP}/a\nb.md`), '# a\n');
  git(a.h, a.clone, 'add', '-A');
  git(a.h, a.clone, 'commit', '--quiet', '-m', 'line break');

  const pushed = gitRan(a.h, a.clone, 'push', 'origin', 'HEAD:main');
  const synced = await runHere(a, ['store', 'sync']);

  assert.notEqual(pushed.status, 0, 'git push was not blocked');
  assert.match(pushed.stderr, /ledger pre-push: the push is blocked/);
  const output = needsOperator(synced);
  assert.match(output, /these paths are not ledgers/);
  assert.doesNotMatch(output, /ledger pre-push/);
  assert.equal(remoteHead(bare), before);
});

for (const where of ['origin', 'a URL rewrite'] as const) {
  test(`a refused remote URL is printed and recorded without secret-like words: ${where}`, async (t) => {
    const bare = remote(t);
    const a = machine(t, bare);
    await setUpHere(a);
    if (where === 'origin') git(a.h, a.clone, 'config', 'remote.origin.url', `https://example.com/${GITHUB_TOKEN}.git`);
    else git(a.h, a.clone, 'config', `url.https://example.com/${GITHUB_TOKEN}/.pushInsteadOf`, 'https://github.com/me/');

    const output = needsOperator(await runHere(a, ['store', 'sync']));

    assert.match(output, /nothing was pulled or pushed/);
    for (const [what, text] of [['output', output], ['status file', readFileSync(a.status, 'utf8')]]) assert.ok(!text.includes(GITHUB_TOKEN), `the ${what} holds the secret-like word`);
  });
}

test('ledger store sync and the session start write the privacy check and the hook setting only while they hold the clone lock', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  const writes = path.join(a.h, 'config-writes');
  const stubs = path.join(a.h, 'logging-git');
  mkdirSync(stubs);
  const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  writeFileSync(
    path.join(stubs, 'git'),
    [
      '#!/bin/sh',
      'case " $* " in',
      '  *" --get"*) ;;',
      `  *" config "*ledger.checkedPrivate*|*" config "*core.hooksPath*) if [ -e "$HOME/.claude/ledger-data.lock" ]; then echo locked; else echo unlocked; fi >> '${writes}' ;;`,
      'esac',
      `exec '${realGit}' "$@"`,
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  const env = { ...quietEnv(a), PATH: `${stubs}${path.delimiter}${quietEnv(a).PATH ?? ''}` };
  git(a.h, a.clone, 'config', 'core.hooksPath', path.join(a.h, 'elsewhere'));

  ok(await runHere(a, ['store', 'sync'], { env }));
  git(a.h, a.clone, 'config', 'core.hooksPath', path.join(a.h, 'elsewhere'));
  assert.equal((await runHere(a, ['hook', 'session-start'], { env, input: JSON.stringify({ hook_event_name: 'SessionStart', cwd: a.h }) })).status, 0);

  const seen = readFileSync(writes, 'utf8').trim().split('\n');
  assert.ok(seen.length >= 3, seen.join(', '));
  assert.deepEqual(
    seen.filter((write) => write !== 'locked'),
    [],
    `a config write ran without the clone lock: ${seen.join(', ')}`,
  );
});

test('after a push, ledger store sync never moves the remote-tracking branch back from a newer commit a fetch found meanwhile', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  await ledgerOkHere(a, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
  remoteHook(bare, 'post-receive', [
    '[ ! -f "$HOME/moved" ] || exit 0',
    'touch "$HOME/moved"',
    'unset GIT_DIR GIT_QUARANTINE_PATH',
    `new=$(git -C '${bare}' -c user.name=test -c user.email=test@example.com commit-tree 'refs/heads/main^{tree}' -p refs/heads/main -m later)`,
    `git -C '${bare}' update-ref refs/heads/main "$new"`,
    `git -C '${a.clone}' fetch --quiet '${bare}' +refs/heads/main:refs/remotes/origin/main`,
  ]);

  await ledgerOkHere(a, 'store', 'sync');

  assert.ok(existsSync(path.join(a.h, 'moved')), 'the remote hook did not run');
  assert.equal(git(a.h, a.clone, 'rev-parse', 'refs/remotes/origin/main'), remoteHead(bare));
});

test('a command that commits nothing still starts the push while the clone has commits the remote lacks', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  await ledgerOkHere(a, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
  assert.ok(!remoteFiles(bare).includes(`backlog/${APP}/fix-login.json`));

  ok(run(a, ['list'], { env: machineEnv(a) }));

  await until(() => remoteFiles(bare).includes(`backlog/${APP}/fix-login.json`) && backgroundSyncDone(a), 'the background push', 10_000);
});

test('a command starts the push when git cannot count the commits the remote lacks', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  await ledgerOkHere(a, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
  const stubs = path.join(a.h, 'failing-git');
  mkdirSync(stubs);
  const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  // Only the count a closing store makes fails; the sync it starts runs git as usual.
  writeFileSync(path.join(stubs, 'git'), `#!/bin/sh\ncase " $* " in *" rev-list --count --ignore-missing "*) exit 128 ;; esac\nexec '${realGit}' "$@"\n`, { mode: 0o755 });

  ok(run(a, ['list'], { env: { ...machineEnv(a), PATH: `${stubs}${path.delimiter}${machineEnv(a).PATH ?? ''}` } }));

  await until(() => remoteFiles(bare).includes(`backlog/${APP}/fix-login.json`) && backgroundSyncDone(a), 'the background push', 10_000);
});

test('ledger store sync and sync init stop waiting for a gh that does not answer, exit 1 and say so, and push nothing', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  await ledgerOkHere(a, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
  const b = machine(t, bare);
  answerGh(b.h, { visibility: 'PRIVATE', isEmpty: false });
  const before = remoteHead(bare);

  for (const [m, args] of [
    [a, ['store', 'sync']],
    [b, ['store', 'sync', 'init', URL]],
  ] as const) {
    writeFileSync(path.join(m.h, 'gh-delay'), '10');
    const [ran, ms] = timed(() => run(m, [...args], { env: { ...quietEnv(m), LEDGER_TEST_GH_TIMEOUT_MS: '500' } }));
    assert.match(failed(ran), /gh did not answer/, args.join(' '));
    assert.ok(ms < 5000, `${args.join(' ')} took ${ms} ms`);
  }
  assert.equal(remoteHead(bare), before);
  assert.equal(existsSync(b.clone), false);
});

test('sync init of a repository with the marker makes the backlog and archive folders, which git does not keep while empty', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  const b = machine(t, bare);
  answerGh(b.h, { visibility: 'PRIVATE', isEmpty: false });

  ok(await runHere(b, ['store', 'sync', 'init', URL]));

  for (const folder of ['backlog', 'archive']) assert.ok(lstatSync(path.join(b.clone, folder), { throwIfNoEntry: false })?.isDirectory(), `${folder} is no folder`);
});

test('a manual git push of a path whose whole name is a line break is blocked by the pre-push hook', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  const before = remoteHead(bare);
  writeFileSync(path.join(a.clone, '\n'), '# a\n');
  git(a.h, a.clone, 'add', '-f', '--', '\n');
  git(a.h, a.clone, 'commit', '--quiet', '-m', 'line break');

  const pushed = gitRan(a.h, a.clone, 'push', 'origin', 'HEAD:main');

  assert.notEqual(pushed.status, 0, 'git push was not blocked');
  assert.match(pushed.stderr, /these paths are not:/);
  assert.equal(remoteHead(bare), before);
});

test('sync init again on a set-up clone makes no backlog or archive folder', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  for (const folder of ['backlog', 'archive']) rmSync(path.join(a.clone, folder), { recursive: true, force: true });

  assert.match(ok(await runHere(a, ['store', 'sync', 'init', URL])), /already set up/);

  for (const folder of ['backlog', 'archive']) assert.equal(existsSync(path.join(a.clone, folder)), false, `${folder} was made`);
});

test('sync init never prints a secret-like part of a URL, of the repository gh checks, of its answer or of an existing clone', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  const tokenUrl = `https://example.com/${GITHUB_TOKEN}.git`;
  const tokenRepoUrl = `https://github.com/me/${GITHUB_TOKEN}.git`;
  const outputs: [string, string][] = [];
  outputs.push(['a URL that is not GitHub', failed(await runHere(a, ['store', 'sync', 'init', tokenUrl]))]);
  answerGh(a.h, { visibility: 'PUBLIC', isEmpty: true });
  outputs.push(['a GitHub repository name', needsOperator(await runHere(a, ['store', 'sync', 'init', tokenRepoUrl]))]);
  answerGh(a.h, { visibility: GITHUB_TOKEN, isEmpty: true });
  outputs.push(['the visibility gh names', needsOperator(await runHere(a, ['store', 'sync', 'init', URL]))]);
  answerGh(a.h, { visibility: 'PRIVATE', isEmpty: true });
  outputs.push(['a repository git cannot reach', failed(await runHere(a, ['store', 'sync', 'init', tokenRepoUrl]))]);
  await setUpHere(a);
  git(a.h, a.clone, 'config', 'remote.origin.url', tokenUrl);
  outputs.push(['the origin of the clone', needsOperator(await runHere(a, ['store', 'sync', 'init', URL]))]);

  for (const [what, output] of outputs) {
    assert.match(output, /ledger store sync init stopped/, what);
    assert.ok(!output.includes(GITHUB_TOKEN), `${what} is printed with the secret-like word:\n${output}`);
  }
});
