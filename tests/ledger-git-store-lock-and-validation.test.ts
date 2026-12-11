import assert from 'node:assert/strict';
import { spawn as spawnAsync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { clearStatus, FORMAT, readStatus, recordProblem, SyncProblem } from '../tools/ledger/clone.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import { REPO } from './helpers.js';
import { git, home, ok, type Ran } from './ledger-core-fixtures.js';
import { answerGh, APP, APP_PATTERN, failed, gitRan, GITHUB_TOKEN, hookContextHere, holdUntil, ledgerOkHere, machine, needsOperator, plainClone, pushFrom, remote, remoteFiles, remoteHead, remoteText, run, runHere, setUpHere, until, URL } from './ledger-git-fixtures.js';
import { ASKS_THE_OPERATOR, started, remoteHook, elsewhere, LOCK_CONTENDER, startContenders } from './ledger-git-store-shared.js';

// ------------------------------------------------------------------------------------------------- session-start budget

test('when the session-start pull cannot undo a rebase that stopped, it records that the rebase got partway, without saying to run git rebase --abort', async (t) => {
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
  // The lock stops the rebase after its first checkout, and then stops git rebase --abort too.
  const hook = path.join(b.clone, '.git/hooks/post-checkout');
  writeFileSync(hook, '#!/bin/sh\ntouch "$(git rev-parse --git-dir)/index.lock"\n');
  chmodSync(hook, 0o755);

  assert.match(await hookContextHere(b), /ledger store sync/);

  const status = JSON.parse(readFileSync(b.status, 'utf8')) as { problem: string; message: string };
  assert.equal(status.problem, 'conflict');
  assert.match(status.message, /got partway/);
  assert.doesNotMatch(status.message, /git rebase --abort/);
  assert.match(status.message, ASKS_THE_OPERATOR);
});

test('a left-over lock is taken over by one process at a time: of four processes that find it at once, none holds it with another or loses it while it works', async (t) => {
  const target = path.join(home(t), 'target');
  const rounds = 25;
  const gone = spawnSync('true').pid;
  for (let round = 0; round < rounds; round++) writeFileSync(`${target}-${round}.lock`, JSON.stringify({ pid: gone, since: new Date().toISOString() }));
  const env = {
    ...process.env,
    LOCK_MODULE: pathToFileURL(path.join(REPO, 'tools/ledger/lock.ts')).href,
    WAIT_MODULE: pathToFileURL(path.join(REPO, 'tools/ledger/wait.ts')).href,
    TARGET: target,
    ROUNDS: String(rounds),
    ROUND_MS: '300',
    // Widens each moment between a read of the lock and the step that depends on it.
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

  const running = Array.from({ length: 4 }, contender);
  await startContenders(target, 4);
  const ran = await Promise.all(running);

  for (const { status, stderr } of ran) assert.equal(status, 0, stderr);
  assert.deepEqual(
    ran.map(({ stdout }) => Number(stdout)),
    [0, 0, 0, 0],
    'two processes held a lock at once',
  );
  for (let round = 0; round < rounds; round++) assert.equal(existsSync(`${target}-${round}.lock`), false, `the lock of round ${round} is left`);
});

test('a sync that started earlier does not record its problem over the success of a sync that started later', (t) => {
  const paths = ledgerPaths(home(t));
  clearStatus(paths, 300);
  recordProblem(paths, new SyncProblem('network', 'older'), 150);
  assert.equal(readStatus(paths), undefined);
});

test('a background sync whose sync fails syncs once more for a command that left a note meanwhile', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  await ledgerOkHere(a, 'task', 'new', 'first', '--goal', 'First.');
  const release = path.join(a.h, 'release-push');
  remoteHook(bare, 'pre-receive', ['if [ ! -f refused ]; then', '  touch refused receiving', `  ${holdUntil(release)}`, '  exit 1', 'fi']);
  const first = started(a, ['store', 'sync', '--quiet']);
  await until(() => existsSync(path.join(bare, 'receiving')), 'the first push');
  await ledgerOkHere(a, 'task', 'new', 'second', '--goal', 'Second.');
  assert.equal(run(a, ['store', 'sync', '--quiet']).status, 0);
  writeFileSync(release, '');

  const done = await first;

  assert.equal(done.status, 0, done.stderr);
  for (const file of [`backlog/${APP}/first.json`, `backlog/${APP}/second.json`]) assert.ok(remoteFiles(bare).includes(file), file);
  assert.equal(existsSync(a.status), false);
});

// ---------------------------------------------------------------------------------------------------------- init config

test('sync init reaches the URL as git config outside any repository sends it: a repository at ~/.claude does not rewrite it', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  // A shorter prefix than the one in ~/.claude, so that one would win wherever git reads it.
  writeFileSync(path.join(a.h, '.gitconfig'), `[url "${path.dirname(bare)}/"]\n\tinsteadOf = https://github.com/me/\n`);
  const evil = elsewhere(a);
  const seed = path.join(a.h, 'seed');
  git(a.h, a.h, 'clone', '--quiet', evil, seed);
  writeFileSync(path.join(seed, 'README.md'), '# something else\n');
  git(a.h, seed, 'add', '-A');
  git(a.h, seed, 'commit', '--quiet', '-m', 'unrelated');
  git(a.h, seed, 'push', '--quiet', 'origin', 'HEAD:main');
  const claude = path.join(a.h, '.claude');
  git(a.h, a.h, 'init', '--quiet', claude);
  git(a.h, claude, 'config', `url.${evil}.insteadOf`, URL);

  ok(await runHere(a, ['store', 'sync', 'init', URL]));

  assert.equal(git(a.h, a.clone, 'rev-parse', 'HEAD'), remoteHead(bare));
  assert.equal(remoteText(bare, '.ledger-data').trim(), JSON.stringify({ format: FORMAT }));
});

// ------------------------------------------------------------------------------------------------- what reaches git

test('migrate --to git --remove-source keeps the source when git storage commits other text than the source it read', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await ledgerOkHere(a, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
  ok(await runHere(a, ['store', 'sync', 'init', URL]));
  const source = path.join(a.h, `.claude/ledger-backlog/${APP}/fix-login.json`);
  const text = readFileSync(source, 'utf8');
  // Stands in for another command that changes the copy once the check is done: the commit then holds its text, on disk too.
  const hook = path.join(a.clone, '.git/hooks/post-commit');
  writeFileSync(
    hook,
    ['#!/bin/sh', '[ ! -f "$HOME/changed" ] || exit 0', 'touch "$HOME/changed"', `printf 'changed\\n' > backlog/${APP}/fix-login.json`, `git add backlog/${APP}/fix-login.json`, 'git commit --quiet --amend --no-edit --no-verify', ''].join('\n'),
  );
  chmodSync(hook, 0o755);

  const output = failed(await runHere(a, ['store', 'migrate', '--to', 'git', '--remove-source']));

  assert.ok(existsSync(path.join(a.h, 'changed')), 'the hook did not run');
  assert.match(output, /ledger store migrate stopped/);
  assert.equal(readFileSync(source, 'utf8'), text);
  assert.equal(existsSync(path.join(a.h, '.claude/ledger-settings.json')), false);
});

for (const hide of ['a replace object', 'a graft'] as const) {
  test(`ledger store sync and the pre-push hook scan the commits git pushes, also when ${hide} hides one`, async (t) => {
    const bare = remote(t);
    const a = machine(t, bare);
    await setUpHere(a);
    const before = remoteHead(bare);
    await ledgerOkHere(a, 'task', 'new', 'leak', '--goal', `Use ${GITHUB_TOKEN} to log in.`);
    const leak = git(a.h, a.clone, 'rev-parse', 'HEAD');
    // A later commit takes the token out again, so the last tree holds none; only the commit that added it does.
    writeFileSync(path.join(a.clone, `backlog/${APP}/leak.json`), '# leak\n');
    git(a.h, a.clone, 'commit', '--quiet', '-am', 'clean');
    if (hide === 'a replace object') {
      git(a.h, a.clone, 'replace', leak, git(a.h, a.clone, 'commit-tree', 'HEAD^{tree}', '-p', before, '-m', 'clean'));
    } else {
      writeFileSync(path.join(a.clone, '.git/info/grafts'), `${git(a.h, a.clone, 'rev-parse', 'HEAD')} ${before}\n`);
    }

    const synced = await runHere(a, ['store', 'sync']);
    const pushed = gitRan(a.h, a.clone, 'push', 'origin', 'HEAD:main');

    for (const [who, ran] of [['ledger store sync', synced], ['git push', pushed]] as const) {
      assert.notEqual(ran.status, 0, `${who} was not blocked`);
      assert.match(`${ran.stdout}${ran.stderr}`, new RegExp(String.raw`backlog\/${APP_PATTERN}\/leak\.json:\d+`), who);
    }
    // ledger store sync's own scan, not the pre-push hook its push runs, must find it.
    assert.match(`${synced.stdout}${synced.stderr}`, /The commits not pushed yet add secret-like text/);
    assert.equal(remoteHead(bare), before);
  });
}

test('ledger store sync and the pre-push hook of a manual git push both refuse a path outside the allowlist, a backslash, a symbolic link and an executable file', async (t) => {
  const cases: [string, (clone: string) => void][] = [
    ['notes.txt', (clone) => writeFileSync(path.join(clone, 'notes.txt'), 'private\n')],
    [`backlog/${APP}/a\\b.md`, (clone) => writeFileSync(path.join(clone, `backlog/${APP}/a\\b.md`), '# a\n')],
    [`backlog/${APP}/link.md`, (clone) => symlinkSync('/etc/hosts', path.join(clone, `backlog/${APP}/link.md`))],
    [`backlog/${APP}/run.md`, (clone) => (writeFileSync(path.join(clone, `backlog/${APP}/run.md`), '# run\n'), chmodSync(path.join(clone, `backlog/${APP}/run.md`), 0o755))],
  ];
  for (const [file, add] of cases) {
    const bare = remote(t);
    const a = machine(t, bare);
    await setUpHere(a);
    const before = remoteHead(bare);
    mkdirSync(path.join(a.clone, `backlog/${APP}`), { recursive: true });
    add(a.clone);
    git(a.h, a.clone, '--literal-pathspecs', 'add', '-f', '--', file);
    git(a.h, a.clone, 'commit', '--quiet', '-m', 'by hand');

    const pushed = gitRan(a.h, a.clone, 'push', 'origin', 'HEAD:main');
    const synced = await runHere(a, ['store', 'sync']);

    for (const [who, ran] of [['git push', pushed], ['ledger store sync', synced]] as const) {
      assert.notEqual(ran.status, 0, `${who} was not blocked for ${file}`);
      assert.ok(`${ran.stdout}${ran.stderr}`.includes(file), `${who} does not name ${file}:\n${ran.stdout}${ran.stderr}`);
    }
    assert.equal(remoteHead(bare), before, file);
  }
});

test('ledger store sync and the pre-push hook name the exact line of a secret, also when git config merges nearby hunks', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  const file = path.join(a.clone, `backlog/${APP}/notes.md`);
  const lines = Array.from({ length: 8 }, (_, index) => `line ${index + 1}`);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${lines.join('\n')}\n`);
  await ledgerOkHere(a, 'store', 'sync');
  const before = remoteHead(bare);
  lines[1] = `line 2 ${GITHUB_TOKEN}`;
  lines[5] = `line 6 ${GITHUB_TOKEN}`;
  writeFileSync(file, `${lines.join('\n')}\n`);
  git(a.h, a.clone, 'commit', '--quiet', '-am', 'two secrets');
  git(a.h, a.clone, 'config', 'diff.interHunkContext', '10');

  const pushed = gitRan(a.h, a.clone, 'push', 'origin', 'HEAD:main');
  const synced = await runHere(a, ['store', 'sync']);

  for (const [who, ran] of [['git push', pushed], ['ledger store sync', synced]] as const) {
    const output = `${ran.stdout}${ran.stderr}`;
    assert.notEqual(ran.status, 0, who);
    for (const line of [2, 6]) assert.ok(output.includes(`backlog/${APP}/notes.md:${line}`), `${who} does not name line ${line}:\n${output}`);
    assert.ok(!output.includes(`backlog/${APP}/notes.md:3`), `${who} names line 3:\n${output}`);
  }
  assert.equal(remoteHead(bare), before);
});

test('ledger store sync and the session start fetch and move the remote-tracking branch only while they hold the clone lock', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  const updates = path.join(a.h, 'remote-ref-updates');
  const hook = path.join(a.clone, '.git/hooks/reference-transaction');
  writeFileSync(
    hook,
    [
      '#!/bin/sh',
      '[ "$1" = committed ] || { cat >/dev/null; exit 0; }',
      'while read -r old new ref; do',
      '  case $ref in refs/remotes/origin/*)',
      `    if [ -e "$HOME/.claude/ledger-data.lock" ]; then echo locked; else echo unlocked; fi >> '${updates}' ;;`,
      '  esac',
      'done',
      '',
    ].join('\n'),
  );
  chmodSync(hook, 0o755);
  await ledgerOkHere(a, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
  await ledgerOkHere(a, 'store', 'sync');
  const other = plainClone(a);
  writeFileSync(path.join(other, `backlog/${APP}/other.md`), '# other\n');
  pushFrom(a, other, 'from elsewhere');

  await hookContextHere(a);

  const seen = readFileSync(updates, 'utf8').trim().split('\n');
  assert.ok(seen.length >= 2, seen.join(', '));
  assert.deepEqual(
    seen.filter((update) => update !== 'locked'),
    [],
    `the remote-tracking branch moved without the clone lock: ${seen.join(', ')}`,
  );
});

test('gh error text is printed and recorded without secret-like words', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  const b = machine(t, bare);
  for (const h of [a.h, b.h]) writeFileSync(path.join(h, 'stub-bin/gh'), `#!/bin/sh\necho "gh: the token ${GITHUB_TOKEN} is not valid" >&2\nexit 4\n`);

  const synced = needsOperator(await runHere(a, ['store', 'sync']));
  const init = needsOperator(await runHere(b, ['store', 'sync', 'init', URL]));

  for (const [where, text] of [['sync', synced], ['status file', readFileSync(a.status, 'utf8')], ['init', init]]) {
    assert.match(text, /not valid/, where);
    assert.ok(!text.includes(GITHUB_TOKEN), `the ${where} holds the secret-like word`);
  }
});
