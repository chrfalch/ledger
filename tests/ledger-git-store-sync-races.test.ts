import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { clearStatus, readStatus, recordProblem, SyncProblem } from '../tools/ledger/clone.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import { commandEnv, git, home, ok, shortLimits } from './ledger-core-fixtures.js';
import { answerGh, APP, APP_PATTERN, failed, gitRan, GITHUB_TOKEN, hookContext, hookContextHere, holdUntil, ledgerOk, ledgerOkHere, machine, needsOperator, PASSWORD, plainClone, pushFrom, quietEnv, remote, remoteFiles, remoteHead, remoteText, run, runHere, setUpHere, until, URL } from './ledger-git-fixtures.js';
import { ASKS_THE_OPERATOR, assertOwnHook, HOOK_MS, PULL_MS, shortLockWait, timed, started, remoteHook } from './ledger-git-store-shared.js';

test('during a rebase a person has not finished, ledger store sync refuses, pushes nothing and leaves the rebase as it is', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  await ledgerOkHere(a, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
  await ledgerOkHere(a, 'store', 'sync');
  const b = machine(t, bare);
  answerGh(b.h, { visibility: 'PRIVATE', isEmpty: false });
  await setUpHere(b);
  await ledgerOkHere(a, 'task', 'park', 'fix-login', '--reason', 'parked on A');
  await ledgerOkHere(a, 'store', 'sync');
  ok(await runHere(b, ['task', 'park', 'fix-login', '--reason', 'parked on B'], { cwd: a.app }));
  git(b.h, b.clone, 'fetch', '--quiet', 'origin');
  assert.notEqual(gitRan(b.h, b.clone, 'rebase', 'origin/main').status, 0, 'the rebase stops');

  const output = needsOperator(await runHere(b, ['store', 'sync']));
  assert.match(output, /rebase/);
  assert.match(output, ASKS_THE_OPERATOR);

  assert.ok(existsSync(path.join(b.clone, '.git/rebase-merge')), 'the rebase was aborted');
  assert.doesNotMatch(remoteText(bare, `backlog/${APP}/fix-login.json`), /parked on B/);
});

// --------------------------------------------------------------------------------------------------------------- locks

test('the clone lock of a process that still runs is kept, also after a minute', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  const lock = path.join(a.h, '.claude/ledger-data.lock');
  writeFileSync(lock, JSON.stringify({ pid: process.pid, since: new Date(Date.now() - 2 * 60_000).toISOString() }));

  const ran = await runHere(a, ['task', 'new', 'fix-login', '--goal', 'Users cannot log in.'], { env: shortLockWait(a) });

  assert.equal(ran.status, 1, ran.stdout);
  assert.ok(ran.stderr.includes(lock), ran.stderr);
  assert.equal(existsSync(path.join(a.clone, `backlog/${APP}/fix-login.json`)), false);
});

test('a background sync that gives up waiting for the clone lock prints nothing and records why', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  await ledgerOkHere(a, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
  writeFileSync(path.join(a.h, '.claude/ledger-data.lock'), JSON.stringify({ pid: process.pid, since: new Date().toISOString() }));

  const quiet = await runHere(a, ['store', 'sync', '--quiet'], { env: shortLockWait(a) });

  assert.equal(quiet.status, 1);
  assert.equal(`${quiet.stdout}${quiet.stderr}`, '');
  assert.match(JSON.parse(readFileSync(a.status, 'utf8')).message, /ledger-data\.lock/);
});

test('a background sync that starts while another runs exits at once, and the running one pushes the newer commit too', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  await ledgerOkHere(a, 'task', 'new', 'first', '--goal', 'First.');
  const release = path.join(a.h, 'release-push');
  remoteHook(bare, 'pre-receive', ['touch receiving', holdUntil(release)]);
  const first = started(a, ['store', 'sync', '--quiet']);
  await until(() => existsSync(path.join(bare, 'receiving')), 'the first push');
  await ledgerOkHere(a, 'task', 'new', 'second', '--goal', 'Second.');

  const [second, ms] = timed(() => run(a, ['store', 'sync', '--quiet']));

  assert.equal(second.status, 0, second.stderr);
  assert.equal(`${second.stdout}${second.stderr}`, '');
  assert.ok(ms < 1500, `the second sync took ${ms} ms`);
  writeFileSync(release, '');
  const done = await first;
  assert.equal(done.status, 0, done.stderr);
  for (const file of [`backlog/${APP}/first.json`, `backlog/${APP}/second.json`]) assert.ok(remoteFiles(bare).includes(file), file);
});

test('a sync that started earlier neither clears nor replaces the problem a later sync recorded', (t) => {
  const paths = ledgerPaths(home(t));
  recordProblem(paths, new SyncProblem('conflict', 'newer'), 200);
  clearStatus(paths, 100);
  assert.equal(readStatus(paths)?.message, 'newer');
  recordProblem(paths, new SyncProblem('network', 'older'), 150);
  assert.equal(readStatus(paths)?.message, 'newer');
  clearStatus(paths, 300);
  assert.equal(readStatus(paths), undefined);
});

// ------------------------------------------------------------------------------------------------------ session start

test('the session-start pull stops within its time limit and leaves no half rebase', async (t) => {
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
  const local = git(b.h, b.clone, 'rev-parse', 'HEAD');
  // git rebase runs post-rewrite before it removes its state, so a rebase stopped here is half done.
  const slow = path.resolve(b.clone, git(b.h, b.clone, 'rev-parse', '--git-path', 'hooks/post-rewrite'));
  const rewriting = path.join(b.h, 'rewriting');
  mkdirSync(path.dirname(slow), { recursive: true });
  writeFileSync(slow, `#!/bin/sh\nexec >/dev/null 2>&1 </dev/null\ntouch '${rewriting}'\nsleep 30\n`);
  chmodSync(slow, 0o755);
  // A session start with nothing to rebase, so the difference is the time the pull spends on the rebase.
  const [, baseline] = timed(() => hookContext(a, a.h, { ...quietEnv(a), ...shortLimits({ hookMs: HOOK_MS }) }));

  const [, ms] = timed(() => hookContext(b, b.h, { ...quietEnv(b), ...shortLimits({ hookMs: HOOK_MS }) }));

  assert.ok(existsSync(rewriting), 'the session start did not rebase');
  assert.ok(ms < HOOK_MS + 10_000, `the session start took ${ms} ms`);
  assert.ok(ms - baseline < PULL_MS + 250, `the pull took ${ms - baseline} ms of the ${HOOK_MS} ms the whole session start has`);
  for (const folder of ['rebase-merge', 'rebase-apply']) assert.equal(existsSync(path.join(b.clone, '.git', folder)), false, `${folder} is left`);
  assert.equal(git(b.h, b.clone, 'rev-parse', 'HEAD'), local);
  assert.equal(git(b.h, b.clone, 'status', '--porcelain'), '');
});

// ----------------------------------------------------------------------------------------------- races and push retry

test('a ledger command that runs while a sync pushes is not held up, and the next sync pushes it', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  await ledgerOkHere(a, 'task', 'new', 'first', '--goal', 'First.');
  const release = path.join(a.h, 'release-push');
  remoteHook(bare, 'pre-receive', ['touch receiving', holdUntil(release)]);
  const syncing = started(a, ['store', 'sync']);
  await until(() => existsSync(path.join(bare, 'receiving')), 'the push');

  const [ran, ms] = timed(() => run(a, ['task', 'new', 'second', '--goal', 'Second.']));

  assert.equal(ran.status, 0, ran.stderr);
  assert.ok(ms < 1500, `the command waited ${ms} ms`);
  writeFileSync(release, '');
  const synced = await syncing;
  assert.equal(synced.status, 0, synced.stderr);
  ledgerOk(a, 'store', 'sync');
  for (const file of [`backlog/${APP}/first.json`, `backlog/${APP}/second.json`]) assert.ok(remoteFiles(bare).includes(file), file);
  assert.equal(git(a.h, a.clone, 'status', '--porcelain'), '');
});

test('when the remote moves between the fetch and the push, ledger store sync pulls again and pushes', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  await ledgerOkHere(a, 'task', 'new', 'first', '--goal', 'First.');
  await ledgerOkHere(a, 'store', 'sync');
  const other = plainClone(a);
  writeFileSync(path.join(other, `backlog/${APP}/other.md`), '# other\n');
  git(a.h, other, 'add', '-f', `backlog/${APP}/other.md`);
  git(a.h, other, 'commit', '--quiet', '-m', 'other');
  remoteHook(bare, 'pre-receive', [
    'if [ ! -f moved ]; then',
    '  touch moved',
    `  env -u GIT_DIR -u GIT_QUARANTINE_PATH -u GIT_OBJECT_DIRECTORY -u GIT_ALTERNATE_OBJECT_DIRECTORIES git -C '${other}' push --quiet --no-verify origin HEAD:main`,
    '  exit 1',
    'fi',
  ]);
  await ledgerOkHere(a, 'task', 'new', 'mine', '--goal', 'Made here.');

  assert.match(await ledgerOkHere(a, 'store', 'sync'), /Pushed/);

  for (const file of [`backlog/${APP}/other.md`, `backlog/${APP}/mine.json`]) assert.ok(remoteFiles(bare).includes(file), file);
  assert.equal(remoteHead(bare), git(a.h, a.clone, 'rev-parse', 'HEAD'));
});

// --------------------------------------------------------------------------------------------------- migrate and git

test('migrate --to git --remove-source stops before it removes or switches anything when git storage cannot commit, and keeps the exit 6 of a file in the clone that is not a ledger', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await ledgerOkHere(a, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
  ok(await runHere(a, ['store', 'sync', 'init', URL]));
  writeFileSync(path.join(a.clone, 'notes.txt'), 'private\n');
  git(a.h, a.clone, 'add', '-f', 'notes.txt');

  assert.match(needsOperator(await runHere(a, ['store', 'migrate', '--to', 'git', '--remove-source'])), /notes\.txt/);

  assert.ok(existsSync(path.join(a.h, `.claude/ledger-backlog/${APP}/fix-login.json`)), 'the source was removed');
  assert.equal(existsSync(path.join(a.h, '.claude/ledger-settings.json')), false);
  assert.equal(existsSync(path.join(a.clone, `backlog/${APP}/fix-login.json`)), false, 'the copy stays in the clone');
});

// -------------------------------------------------------------------------------------------------------- names as paths

test('a ledger or repo named . or .. is outside the allowlist: a staged archive/app/...md stops the sync', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  const before = remoteHead(bare);
  for (const file of ['archive/app/...md', 'backlog/app/..md']) {
    mkdirSync(path.dirname(path.join(a.clone, file)), { recursive: true });
    writeFileSync(path.join(a.clone, file), '# dots\n');
  }
  git(a.h, a.clone, 'add', '-f', '--', 'archive/app/...md', 'backlog/app/..md');

  const output = needsOperator(await runHere(a, ['store', 'sync']));

  assert.ok(output.includes('archive/app/...md'), output);
  assert.equal(remoteHead(bare), before);
  assert.equal(JSON.parse(readFileSync(a.status, 'utf8')).problem, 'allowlist');
});

test('migrate --remove-source removes no more than one copy and its evidence: a file named ...md in the archive is no ledger', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  const archive = path.join(a.h, '.claude/ledger-archive');
  mkdirSync(path.join(archive, 'app'), { recursive: true });
  writeFileSync(path.join(archive, 'app/...md'), '# dots\n');
  writeFileSync(path.join(archive, 'keep.txt'), 'not a ledger\n');
  ok(await runHere(a, ['store', 'sync', 'init', URL]));

  await runHere(a, ['store', 'migrate', '--to', 'git', '--remove-source']);

  assert.equal(readFileSync(path.join(archive, 'keep.txt'), 'utf8'), 'not a ledger\n');
  assert.ok(existsSync(path.join(archive, 'app/...md')));
  assert.equal(existsSync(path.join(a.clone, 'archive/app/...md')), false);
});

// ------------------------------------------------------------------------------------------------------ ignored ledgers

test('a .gitignore from the remote that ignores ledgers keeps none out of the commit or the push', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  const other = plainClone(a);
  appendFileSync(path.join(other, '.gitignore'), '/backlog/*/*.md\n/backlog/*/*.json\n');
  pushFrom(a, other, 'ignore the ledgers');
  await ledgerOkHere(a, 'store', 'sync');

  await ledgerOkHere(a, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');

  git(a.h, a.clone, 'cat-file', '-e', `HEAD:backlog/${APP}/fix-login.json`);
  await ledgerOkHere(a, 'store', 'sync');
  assert.ok(remoteFiles(bare).includes(`backlog/${APP}/fix-login.json`));
});

test('migrate --to git --remove-source commits every copy before it removes anything, also one an exclude file ignores', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await ledgerOkHere(a, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
  ok(await runHere(a, ['store', 'sync', 'init', URL]));
  writeFileSync(path.join(a.clone, '.git/info/exclude'), 'backlog/\n');
  const source = path.join(a.h, `.claude/ledger-backlog/${APP}/fix-login.json`);
  const commits = path.join(a.h, 'commits');
  // git runs post-commit also for a commit with --no-verify; it notes whether the source was still there.
  const hook = path.join(a.clone, '.git/hooks/post-commit');
  writeFileSync(hook, `#!/bin/sh\nif [ -f '${source}' ]; then echo source; else echo removed; fi >> '${commits}'\n`);
  chmodSync(hook, 0o755);

  await ledgerOkHere(a, 'store', 'migrate', '--to', 'git', '--remove-source');

  assert.equal(readFileSync(commits, 'utf8').split('\n')[0], 'source', 'the first commit came after the source was removed');
  assert.equal(existsSync(source), false);
  git(a.h, a.clone, 'cat-file', '-e', `HEAD:backlog/${APP}/fix-login.json`);
  assert.ok(remoteFiles(bare).includes(`backlog/${APP}/fix-login.json`));
});

// ------------------------------------------------------------------------------------------------------ incoming commits

test('ledger store sync pushes against the commit it fetched, even when the remote-tracking branch moves while it rebases', async (t) => {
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
  // Stands in for another process that fetches while this sync rebases.
  const hook = path.join(b.clone, '.git/hooks/post-rewrite');
  writeFileSync(hook, '#!/bin/sh\ngit update-ref refs/remotes/origin/main HEAD\n');
  chmodSync(hook, 0o755);

  await ledgerOkHere(b, 'store', 'sync');

  assert.ok(remoteFiles(bare).includes(`backlog/${APP}/mine.json`));
  assert.equal(remoteHead(bare), git(b.h, b.clone, 'rev-parse', 'HEAD'));
});

test('a pull refuses incoming history that held a path ledger never checks out, also when a later commit removed it', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  await ledgerOkHere(a, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
  await ledgerOkHere(a, 'store', 'sync');
  const other = plainClone(a);
  writeFileSync(path.join(other, 'notes.txt'), 'not a ledger\n');
  git(a.h, other, 'add', '-f', 'notes.txt');
  git(a.h, other, 'commit', '--quiet', '-m', 'add notes');
  git(a.h, other, 'rm', '--quiet', 'notes.txt');
  pushFrom(a, other, 'remove notes');
  const remoteNow = remoteHead(bare);
  await ledgerOkHere(a, 'task', 'new', 'mine', '--goal', 'Made here.');
  const local = git(a.h, a.clone, 'rev-parse', 'HEAD');

  assert.match(needsOperator(await runHere(a, ['store', 'sync'])), /notes\.txt/);

  assert.equal(git(a.h, a.clone, 'rev-parse', 'HEAD'), local);
  assert.equal(JSON.parse(readFileSync(a.status, 'utf8')).problem, 'incoming');
  assert.equal(remoteHead(bare), remoteNow);
  rmSync(a.status);
  await hookContextHere(a);
  assert.equal(JSON.parse(readFileSync(a.status, 'utf8')).problem, 'incoming');
  assert.equal(git(a.h, a.clone, 'rev-parse', 'HEAD'), local);
});

test('sync init refuses a repository whose history held a symbolic link, though its last commit holds none', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  const other = plainClone(a);
  mkdirSync(path.join(other, `backlog/${APP}`), { recursive: true });
  symlinkSync('/etc/hosts', path.join(other, `backlog/${APP}/link.md`));
  git(a.h, other, 'add', '-f', `backlog/${APP}/link.md`);
  git(a.h, other, 'commit', '--quiet', '-m', 'add a link');
  git(a.h, other, 'rm', '--quiet', `backlog/${APP}/link.md`);
  pushFrom(a, other, 'remove the link');
  const b = machine(t, bare);
  answerGh(b.h, { visibility: 'PRIVATE', isEmpty: false });

  assert.match(needsOperator(await runHere(b, ['store', 'sync', 'init', URL])), new RegExp(String.raw`backlog\/${APP_PATTERN}\/link\.md`));

  assert.equal(existsSync(b.clone), false);
});

// -------------------------------------------------------------------------------------------------------- test remote

test('no environment variable lets a URL rewrite send the checked URL to a local repository', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  await ledgerOkHere(a, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
  const before = remoteHead(bare);
  const env = { ...commandEnv(a.h), LEDGER_TEST_REMOTE: a.bare, LEDGER_TEST_NO_BACKGROUND_SYNC: '1' };

  assert.match(needsOperator(run(a, ['store', 'sync'], { env })), /insteadOf/);

  assert.equal(remoteHead(bare), before);
});

// --------------------------------------------------------------------------------------------------------- manual push

test('a manual git push in the clone runs the pre-push hook of ledger, also when the global git config sets core.hooksPath', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  const globalHooks = path.join(a.h, 'global-hooks');
  mkdirSync(globalHooks);
  appendFileSync(path.join(a.h, '.gitconfig'), `[core]\n\thooksPath = ${globalHooks}\n`);
  await setUpHere(a);
  const before = remoteHead(bare);
  await ledgerOkHere(a, 'task', 'new', 'leak', '--goal', `Use ${GITHUB_TOKEN} to log in.`);

  const pushed = gitRan(a.h, a.clone, 'push', 'origin', 'HEAD:main');

  assert.notEqual(pushed.status, 0, 'the push went through without the scan');
  assert.match(pushed.stderr, new RegExp(String.raw`backlog\/${APP_PATTERN}\/leak\.json:\d+`));
  assert.equal(remoteHead(bare), before);
  assertOwnHook(a);
});

// -------------------------------------------------------------------------------------------------------- scan options

test('a secret in a root commit is found by ledger store sync and the pre-push hook, also when git config hides root commits from git log', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  appendFileSync(path.join(a.h, '.gitconfig'), '[log]\n\tshowRoot = false\n');
  await setUpHere(a);
  const before = remoteHead(bare);
  git(a.h, a.clone, 'checkout', '--quiet', '--orphan', 'side');
  git(a.h, a.clone, 'rm', '-r', '-f', '--quiet', '.');
  mkdirSync(path.join(a.clone, `backlog/${APP}`), { recursive: true });
  writeFileSync(path.join(a.clone, `backlog/${APP}/leak.md`), `Use ${GITHUB_TOKEN} to log in.\n`);
  git(a.h, a.clone, 'add', '-f', `backlog/${APP}/leak.md`);
  git(a.h, a.clone, 'commit', '--quiet', '-m', 'root');
  git(a.h, a.clone, 'rm', '--quiet', `backlog/${APP}/leak.md`);
  git(a.h, a.clone, 'commit', '--quiet', '-m', 'gone again');
  git(a.h, a.clone, 'checkout', '--quiet', 'main');
  git(a.h, a.clone, 'merge', '--quiet', '--allow-unrelated-histories', '--no-edit', 'side');

  const pushed = gitRan(a.h, a.clone, 'push', 'origin', 'HEAD:main');
  const synced = await runHere(a, ['store', 'sync']);

  for (const [who, ran] of [['git push', pushed], ['ledger store sync', synced]] as const) {
    assert.notEqual(ran.status, 0, `${who} was not blocked`);
    assert.ok(`${ran.stdout}${ran.stderr}`.includes(`backlog/${APP}/leak.md:1`), `${who} does not name backlog/${APP}/leak.md:1`);
    assert.ok(!`${ran.stdout}${ran.stderr}`.includes(GITHUB_TOKEN), `${who} printed the secret`);
  }
  assert.equal(remoteHead(bare), before);
});

test('no tag is pushed: ledger store sync leaves tags out under push.followTags, and the pre-push hook blocks a push of one', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  appendFileSync(path.join(a.h, '.gitconfig'), '[push]\n\tfollowTags = true\n');
  await setUpHere(a);
  await ledgerOkHere(a, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
  git(a.h, a.clone, 'tag', '-a', 'v1', '-m', `token ${GITHUB_TOKEN}`);
  const tags = (): string => gitRan(path.dirname(bare), bare, 'tag', '--list').stdout;

  await ledgerOkHere(a, 'store', 'sync');
  assert.equal(tags(), '');

  const pushed = gitRan(a.h, a.clone, 'push', 'origin', 'refs/tags/v1');
  assert.notEqual(pushed.status, 0, 'the tag was pushed');
  assert.match(pushed.stderr, /blocked/);
  assert.ok(!pushed.stderr.includes(GITHUB_TOKEN), 'the hook printed the secret');
  assert.equal(tags(), '');
});

// ------------------------------------------------------------------------------------------------------- modes and types

test('a symbolic link or an executable file at a ledger path is never committed or pushed', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  await ledgerOkHere(a, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
  await ledgerOkHere(a, 'store', 'sync');
  const before = remoteHead(bare);
  const link = path.join(a.clone, `backlog/${APP}/link.md`);
  symlinkSync('/etc/hosts', link);

  assert.match(needsOperator(await runHere(a, ['store', 'sync'])), new RegExp(String.raw`backlog\/${APP_PATTERN}\/link\.md`));
  assert.equal(JSON.parse(readFileSync(a.status, 'utf8')).problem, 'allowlist');
  assert.equal(remoteHead(bare), before);

  rmSync(link);
  const executable = path.join(a.clone, `backlog/${APP}/run.md`);
  writeFileSync(executable, '# run\n');
  chmodSync(executable, 0o755);
  git(a.h, a.clone, 'add', `backlog/${APP}/run.md`);
  git(a.h, a.clone, 'commit', '--quiet', '-m', 'by hand');

  assert.match(needsOperator(await runHere(a, ['store', 'sync'])), new RegExp(String.raw`backlog\/${APP_PATTERN}\/run\.md`));
  assert.equal(JSON.parse(readFileSync(a.status, 'utf8')).problem, 'allowlist');
  assert.equal(remoteHead(bare), before);
});

// ------------------------------------------------------------------------------------------------------------ redaction

test('git error text is printed and recorded without secret-like words or credentials', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  await ledgerOkHere(a, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
  remoteHook(bare, 'pre-receive', [`echo "refused backlog/${APP}/${GITHUB_TOKEN}.md from https://me:${PASSWORD}@example.com/x" >&2`, 'exit 1']);

  const output = failed(await runHere(a, ['store', 'sync']));

  assert.match(output, /refused/);
  for (const [where, text] of [['output', output], ['status file', readFileSync(a.status, 'utf8')]]) {
    assert.ok(!text.includes(GITHUB_TOKEN), `the ${where} holds the secret-like word`);
    assert.ok(!text.includes(PASSWORD), `the ${where} holds the password`);
  }
});

test('migrate withholds a secret-like name when it names a name the target already has', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  const file = `backlog/${APP}/notes-${GITHUB_TOKEN}.md`;
  mkdirSync(path.join(a.h, `.claude/ledger-backlog/${APP}`), { recursive: true });
  writeFileSync(path.join(a.h, `.claude/ledger-${file}`), '# notes\n');
  ok(await runHere(a, ['store', 'sync', 'init', URL]));
  mkdirSync(path.join(a.clone, `backlog/${APP}`), { recursive: true });
  writeFileSync(path.join(a.clone, file), '# notes\n');

  const output = needsOperator(await runHere(a, ['store', 'migrate', '--to', 'git']));

  assert.ok(!output.includes(GITHUB_TOKEN), 'migrate printed the secret-like name');
  assert.match(output, /already has 1 name/);
  assert.match(output, /<file name withheld>/);
});
