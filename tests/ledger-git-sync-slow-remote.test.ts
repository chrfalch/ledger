import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { git, ok } from './ledger-core-fixtures.js';
import { APP, gitRan, holdUntil, ledgerOkHere, machine, plainClone, pushFrom, quietEnv, remote, remoteFiles, remoteHead, runHere, setUpHere, until, type Machine } from './ledger-git-fixtures.js';
import { shortLockWait, started } from './ledger-git-store-shared.js';
import { stubGit } from './ledger-other-machines-shared.js';

/** A machine with git storage whose first task is pushed, and a plain clone of the remote that stands in for another machine. */
async function synced(t: TestContext): Promise<{ a: Machine; bare: string; other: string }> {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  await ledgerOkHere(a, 'task', 'new', 'first', '--goal', 'First.');
  await ledgerOkHere(a, 'store', 'sync');
  return { a, bare, other: plainClone(a) };
}

function pushFile(a: Machine, other: string, name: string): void {
  writeFileSync(path.join(other, `backlog/${APP}/${name}.md`), `# ${name}\n`);
  pushFrom(a, other, name);
}

/** Each download of new commits from now on creates `at`, and sends nothing until `release` exists: git has connected and waits. */
function holdTransfers(a: Machine): { at: string; release: string } {
  const [at, release, hook] = ['transfer-started', 'transfer-release', 'pack-objects-hook'].map((name) => path.join(a.h, name));
  writeFileSync(hook, `#!/bin/sh\ntouch '${at}'\n${holdUntil(release)}\nexec "$@"\n`);
  chmodSync(hook, 0o755);
  appendFileSync(path.join(a.h, '.gitconfig'), `[uploadpack]\n\tpackObjectsHook = ${hook}\n`);
  return { at, release };
}

const lockFile = (a: Machine): string => path.join(a.h, '.claude/ledger-data.lock');
const downloads = (a: Machine): string[] => {
  const worktrees = path.join(a.clone, '.git/worktrees');
  return existsSync(worktrees) ? readdirSync(worktrees) : [];
};

for (const command of [['store', 'sync'], ['store', 'pull']]) {
  test(`a write goes through while ledger ${command.join(' ')} waits for the remote, and nothing is lost`, async (t) => {
    const { a, bare, other } = await synced(t);
    pushFile(a, other, 'elsewhere');
    const { at, release } = holdTransfers(a);

    const syncing = started(a, command);
    await until(() => existsSync(at), 'the transfer');
    assert.equal(existsSync(lockFile(a)), false, 'the clone lock is held while the remote is waited for');
    const wrote = await runHere(a, ['task', 'new', 'meanwhile', '--goal', 'Made during the download.'], { env: shortLockWait(a) });
    writeFileSync(release, '');

    assert.equal(wrote.status, 0, wrote.stderr);
    assert.equal(wrote.stderr, '', 'the write was committed');
    ok(await syncing);
    await ledgerOkHere(a, 'store', 'sync');
    for (const file of ['first.json', 'elsewhere.md', 'meanwhile.json']) assert.ok(remoteFiles(bare).includes(`backlog/${APP}/${file}`), file);
    assert.equal(git(a.h, a.clone, 'rev-parse', 'HEAD'), remoteHead(bare));
    assert.equal(git(a.h, a.clone, 'status', '--porcelain'), '');
    assert.deepEqual(downloads(a), []);
  });
}

test('a remote-tracking branch that moves on during a download never looks like a remote that lost commits: the download is made again', async (t) => {
  const { a, bare, other } = await synced(t);
  pushFile(a, other, 'one');
  const calls = path.join(a.h, 'downloads');
  // Once the first download has what the remote held, a newer commit reaches the remote and, as by another process, this clone's ref.
  const overtake = [
    `echo x >> '${calls}'`,
    'if [ "$(wc -l < "$HOME/downloads")" -eq 1 ]; then "$REAL" "$@" || exit 1',
    `echo '# two' > '${other}/backlog/${APP}/two.md'`,
    `"$REAL" -C '${other}' add -A && "$REAL" -C '${other}' -c user.name=t -c user.email=t@example.com commit --quiet -m two && "$REAL" -C '${other}' push --quiet --no-verify origin HEAD:main || exit 1`,
    `"$REAL" -C '${a.clone}' fetch --quiet '${bare}' +refs/heads/main:refs/remotes/origin/main; exit 0; fi`,
  ].join('\n');
  const real = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  stubGit(a, '*" fetch "*', `REAL='${real}'\n${overtake}`);

  await ledgerOkHere(a, 'task', 'new', 'mine', '--goal', 'Made here.');
  assert.match(await ledgerOkHere(a, 'store', 'sync'), /Pushed 1 commit/);

  assert.equal(readFileSync(calls, 'utf8').trim().split('\n').length, 2);
  for (const file of ['one.md', 'two.md', 'mine.json']) assert.ok(remoteFiles(bare).includes(`backlog/${APP}/${file}`), file);
});

test('a sync whose downloads are overtaken each time ends all the same: the fourth holds the clone lock', async (t) => {
  const { a, bare, other } = await synced(t);
  const calls = path.join(a.h, 'downloads');
  const real = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  // A ref of its own each time, so what the download found never matches what the clone holds after it.
  const overtake = `if [ -e '${lockFile(a)}' ]; then echo locked >> '${calls}'; else '${real}' "$@" || exit 1; echo unlocked >> '${calls}'; '${real}' -C '${a.clone}' update-ref "refs/remotes/origin/moved-$(wc -l < '${calls}' | tr -d ' ')" HEAD; exit 0; fi`;
  stubGit(a, '*" fetch "*', overtake);
  pushFile(a, other, 'one');

  await ledgerOkHere(a, 'store', 'pull');

  assert.deepEqual(readFileSync(calls, 'utf8').trim().split('\n'), ['unlocked', 'unlocked', 'unlocked', 'locked']);
  assert.equal(git(a.h, a.clone, 'rev-parse', 'HEAD'), remoteHead(bare));
  assert.equal(git(a.h, a.clone, 'for-each-ref', 'refs/remotes/origin/moved-1'), '', 'pruned, as the remote has no such branch');
});

test('a download that was killed leaves its folder, which does not stop the next sync and is removed once it is old', async (t) => {
  const { a, bare, other } = await synced(t);
  const [old, young] = ['ledger-fetch-old', 'ledger-fetch-young'].map((name) => path.join(a.clone, '.git/worktrees', name));
  for (const folder of [old, young]) {
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, 'HEAD'), 'ref: refs/worktree/none\n');
    writeFileSync(path.join(folder, 'packed-refs.lock'), '');
  }
  const hourAgo = new Date(Date.now() - 3_600_000);
  utimesSync(old, hourAgo, hourAgo);
  pushFile(a, other, 'one');

  await ledgerOkHere(a, 'task', 'new', 'mine', '--goal', 'Made here.');
  await ledgerOkHere(a, 'store', 'sync');

  assert.equal(git(a.h, a.clone, 'rev-parse', 'HEAD'), remoteHead(bare));
  assert.deepEqual(downloads(a), ['ledger-fetch-young']);
  assert.equal(git(a.h, a.clone, 'worktree', 'list', '--porcelain').match(/^worktree /gm)?.length, 1);
});

/** The one git call that fetched under the clone lock before downloads were made apart from it. */
const ONE_FETCH = ['fetch', '--quiet', '--prune', '--no-tags', '--show-forced-updates'];

const MAIN = 'HEAD:refs/heads/main';

/** What another machine pushes, a list of arguments a push, with 'fetch' where this clone fetches in between. */
const REMOTE_CHANGES: [what: string, change: ('fetch' | string[])[]][] = [
  ['nothing changed', []],
  ['main moved on and a branch is new', [['origin', MAIN, 'HEAD:refs/heads/side']]],
  ['a branch is gone', [['origin', 'HEAD~1:refs/heads/gone'], 'fetch', ['--delete', 'origin', 'gone']]],
  ['a branch a gave way to a/b', [['origin', 'HEAD~1:refs/heads/a'], 'fetch', ['--delete', 'origin', 'a'], ['origin', 'HEAD:refs/heads/a/b']]],
  ['another branch was moved back', [['origin', 'HEAD:refs/heads/side'], 'fetch', ['--force', 'origin', 'HEAD~1:refs/heads/side', MAIN, 'HEAD:refs/heads/new']]],
  ['main was moved back, and a branch is new', [['origin', MAIN], 'fetch', ['--force', 'origin', 'HEAD~1:refs/heads/main', 'HEAD:refs/heads/new']]],
];

for (const [what, change] of REMOTE_CHANGES) {
  test(`a download and the move of the refs after it leave the refs as one git fetch does: ${what}`, async (t) => {
    const { a, bare, other } = await synced(t);
    writeFileSync(path.join(other, `backlog/${APP}/more.md`), '# more\n');
    git(a.h, other, 'add', '-A');
    git(a.h, other, 'commit', '--quiet', '-m', 'more');
    git(a.h, a.clone, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
    for (const step of change) {
      if (step === 'fetch') gitRan(a.h, a.clone, ...ONE_FETCH, bare, 'refs/heads/*:refs/remotes/origin/*');
      else git(a.h, other, 'push', '--quiet', '--no-verify', ...step);
    }
    const twin = path.join(a.h, 'twin');
    cpSync(a.clone, twin, { recursive: true });
    const refs = (clone: string): string => git(a.h, clone, 'for-each-ref', '--format=%(refname) %(objectname) %(symref)');
    const oldFetch = gitRan(a.h, twin, ...ONE_FETCH, bare, 'refs/heads/*:refs/remotes/origin/*');

    const pulled = await runHere(a, ['store', 'pull'], { env: quietEnv(a) });

    const mainMovedBack = what.startsWith('main was moved back');
    assert.equal(pulled.status === 0, !mainMovedBack, pulled.stderr);
    // The old fetch left it to a second one to say whether the branch that failed is the clone's own.
    if (oldFetch.status !== 0) assert.match(what, /moved back/);
    const tracking = (text: string): string => text.split('\n').filter((line) => line.startsWith('refs/remotes/')).join('\n');
    assert.equal(tracking(refs(a.clone)), tracking(refs(twin)));
  });
}

test('git storage syncs a clone that keeps its refs in reftables', async (t) => {
  const { a, bare, other } = await synced(t);
  if (gitRan(a.h, a.clone, 'refs', 'migrate', '--ref-format=reftable').status !== 0) return t.skip('this git has no git refs migrate');
  pushFile(a, other, 'one');
  await ledgerOkHere(a, 'task', 'new', 'mine', '--goal', 'Made here.');

  await ledgerOkHere(a, 'store', 'sync');

  for (const file of ['one.md', 'mine.json']) assert.ok(remoteFiles(bare).includes(`backlog/${APP}/${file}`), file);
});
