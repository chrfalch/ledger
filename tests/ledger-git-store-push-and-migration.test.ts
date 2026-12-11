import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { FORMAT } from '../tools/ledger/clone.js';
import { parseRecord, recordJson } from '../tools/ledger/record.js';
import { commandEnv, git, noSqlite, ok } from './ledger-core-fixtures.js';
import { answerGh, APP, APP_PATTERN, backgroundPids, failed, gitRan, GITHUB_TOKEN, hookContextHere, hookFile, ledgerOkHere, lineOf, machine, machineEnv, needsOperator, plainClone, pushFrom, remote, remoteFiles, remoteHead, remoteText, run, runHere, setUpHere, today, token, until, URL, type Machine } from './ledger-git-fixtures.js';
import { ASKS_THE_OPERATOR, assertOwnHook, timed, started, elsewhere } from './ledger-git-store-shared.js';

test('ledger store sync and the pre-push hook read a record as its text: a key after an escaped line break, tab or control character is found', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  const before = remoteHead(bare);
  const key = token(['s', 'k-'].join(''), 'aB3dE5gH7j', 48);
  const markdown = [
    '# Task ledger — leak',
    '',
    '## Goal',
    'Log in with the key below.',
    key,
    '',
    '## Decisions',
    `- Keep the key\t${key} out of the code`,
    '',
    '## Report',
    `A literal \\n${key} is no line break, so no key starts there.`,
    '',
    '## Next step',
    `Ask.\v${key}`,
    '',
  ].join('\n');
  const json = recordJson(parseRecord(markdown));
  const file = `backlog/${APP}/leak.json`;
  mkdirSync(path.join(a.clone, `backlog/${APP}`), { recursive: true });
  writeFileSync(path.join(a.clone, file), json);
  git(a.h, a.clone, 'add', '-A');
  git(a.h, a.clone, 'commit', '--quiet', '--no-verify', '-m', 'leak');
  const hits = ['"goal"', 'Keep the key', '"next"'].map((needle) => `${file}:${lineOf(json, needle)}`);
  const miss = `${file}:${lineOf(json, 'A literal')}`;

  const pushed = gitRan(a.h, a.clone, 'push', 'origin', 'HEAD:main');
  const synced = await runHere(a, ['store', 'sync']);

  for (const [who, ran] of [['git push', pushed], ['ledger store sync', synced]] as const) {
    assert.notEqual(ran.status, 0, `${who} was not blocked`);
    const output = `${ran.stdout}${ran.stderr}`;
    const named = (where: string): boolean => output.split(/\s/).includes(where);
    for (const hit of hits) assert.ok(named(hit), `${who} does not name ${hit}:\n${output}`);
    assert.ok(!named(miss), `${who} names ${miss}:\n${output}`);
    assert.ok(!output.includes(key.slice(3)), `${who} printed the key`);
  }
  assert.equal(remoteHead(bare), before);
});

test('ledger store sync and the pre-push hook read a record whose path holds a space or a double quote as a record, and name it as git shows it', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  const before = remoteHead(bare);
  const key = token(['s', 'k-'].join(''), 'aB3dE5gH7j', 48);
  const json = recordJson(parseRecord(['# Task ledger — leak', '', '## Goal', 'Log in with the key below.', key, ''].join('\n')));
  // git ends the +++ line of a path that holds a space with a tab, and quotes a path that holds a double quote.
  const files = [
    ['backlog/my app/leak.json', 'backlog/my app/leak.json'],
    ['backlog/say"hi/leak.json', '"backlog/say\\"hi/leak.json"'],
  ] as const;
  for (const [file] of files) {
    mkdirSync(path.join(a.clone, path.dirname(file)), { recursive: true });
    writeFileSync(path.join(a.clone, file), json);
  }
  git(a.h, a.clone, 'add', '-A');
  git(a.h, a.clone, 'commit', '--quiet', '--no-verify', '-m', 'leak');
  const hits = files.map(([, shown]) => `${shown}:${lineOf(json, '"goal"')}`);

  const pushed = gitRan(a.h, a.clone, 'push', 'origin', 'HEAD:main');
  const synced = await runHere(a, ['store', 'sync']);

  for (const [who, ran] of [['git push', pushed], ['ledger store sync', synced]] as const) {
    assert.notEqual(ran.status, 0, `${who} was not blocked`);
    const output = `${ran.stdout}${ran.stderr}`;
    const lines = output.split('\n').map((line) => line.trim());
    for (const hit of hits) assert.ok(lines.includes(hit), `${who} does not name ${hit}:\n${output}`);
    assert.ok(!output.includes(key.slice(3)), `${who} printed the key`);
  }
  assert.equal(remoteHead(bare), before);
});

test('the pre-push hook fails closed: when its scan cannot run, the push is blocked', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  const before = remoteHead(bare);
  mkdirSync(path.join(a.clone, `backlog/${APP}`), { recursive: true });
  writeFileSync(path.join(a.clone, `backlog/${APP}/clean.md`), '# clean\n');
  git(a.h, a.clone, 'add', '-A');
  git(a.h, a.clone, 'commit', '--quiet', '-m', 'clean');
  const tools = path.join(a.h, 'no-grep-bin');
  mkdirSync(tools);
  for (const command of ['git', 'tr', 'awk', 'cut', 'sort', 'env', 'bash', 'sh']) {
    const found = spawnSync('sh', ['-c', `command -v ${command}`], { encoding: 'utf8' }).stdout.trim();
    symlinkSync(found, path.join(tools, command));
  }
  // A git built with RUNTIME_PREFIX (Xcode's) finds its helpers, such as git-receive-pack, from where it is
  // started, which the link hides; it then fails with "command not found" before the hook runs.
  const execPath = spawnSync('git', ['--exec-path'], { encoding: 'utf8' }).stdout.trim();

  const pushed = spawnSync('git', ['push', 'origin', 'HEAD:main'], {
    cwd: a.clone,
    env: { ...commandEnv(a.h), PATH: tools, GIT_EXEC_PATH: execPath },
    encoding: 'utf8',
  });

  assert.notEqual(pushed.status, 0, pushed.stderr);
  assert.match(pushed.stderr, /the secret scan failed .*, so the push is blocked/);
  assert.equal(remoteHead(bare), before);
});

// ------------------------------------------------------------------------------------------------------------- conflict

test('when two machines change the same ledger, the second sync exits 6, names the file, keeps its commit, and the next session start says so', async (t) => {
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
  // A ledger names its repo by absolute path, so B works in a checkout at the same path, as on a machine with the same layout.
  ok(await runHere(b, ['task', 'park', 'fix-login', '--reason', 'parked on B'], { cwd: a.app }));
  const local = git(b.h, b.clone, 'rev-parse', 'HEAD');

  const output = needsOperator(await runHere(b, ['store', 'sync']));

  assert.match(output, new RegExp(String.raw`backlog\/${APP_PATTERN}\/fix-login\.json`));
  assert.match(output, ASKS_THE_OPERATOR);
  assert.equal(git(b.h, b.clone, 'rev-parse', 'HEAD'), local);
  assert.match(readFileSync(path.join(b.clone, `backlog/${APP}/fix-login.json`), 'utf8'), /parked on B/);
  assert.equal(git(b.h, b.clone, 'status', '--porcelain'), '');
  for (const folder of ['rebase-merge', 'rebase-apply']) assert.equal(existsSync(path.join(b.clone, '.git', folder)), false, `${folder} is left`);
  assert.doesNotMatch(remoteText(bare, `backlog/${APP}/fix-login.json`), /parked on B/);
  assert.equal(JSON.parse(readFileSync(b.status, 'utf8')).problem, 'conflict');

  const context = await hookContextHere(b);
  assert.match(context, /conflict/i);
  assert.match(context, /ledger store sync/);
});

test('a pull whose rebase fails without a conflict is undone, pushes nothing and exits 1, as the next sync pulls again', async (t) => {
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
  const hook = path.join(b.clone, '.git/hooks/pre-rebase');
  writeFileSync(hook, '#!/bin/sh\necho "pre-rebase refuses" >&2\nexit 1\n');
  chmodSync(hook, 0o755);
  ok(await runHere(b, ['task', 'new', 'fix-signup', '--goal', 'Sign-up fails.']));
  const local = git(b.h, b.clone, 'rev-parse', 'HEAD');
  const remoteBefore = remoteHead(bare);

  const output = failed(await runHere(b, ['store', 'sync']));

  assert.match(output, /undone.*the next sync pulls again/);
  assert.match(output, /pre-rebase refuses/);
  assert.doesNotMatch(output, ASKS_THE_OPERATOR);
  assert.equal(git(b.h, b.clone, 'rev-parse', 'HEAD'), local);
  assert.equal(existsSync(path.join(b.clone, '.git/rebase-merge')), false, 'the rebase was left half done');
  assert.equal(remoteHead(bare), remoteBefore);
  assert.equal(JSON.parse(readFileSync(b.status, 'utf8')).problem, 'git');
});

// -------------------------------------------------------------------------------------------------------------- offline

test('offline, commands still work locally, a quiet sync prints nothing and records it, and the next good sync clears it', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  renameSync(bare, `${bare}.away`);

  await ledgerOkHere(a, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
  git(a.h, a.clone, 'cat-file', '-e', `HEAD:backlog/${APP}/fix-login.json`);

  const quiet = await runHere(a, ['store', 'sync', '--quiet']);
  assert.equal(quiet.stdout, '');
  assert.equal(quiet.stderr, '');
  assert.equal(JSON.parse(readFileSync(a.status, 'utf8')).problem, 'network');
  const manual = failed(await runHere(a, ['store', 'sync']));
  assert.ok(manual.trim().split('\n').length <= 3, `a short reason:\n${manual}`);
  assert.match(await hookContextHere(a), /ledger store sync/);

  renameSync(`${bare}.away`, bare);
  await ledgerOkHere(a, 'store', 'sync');
  assert.equal(existsSync(a.status), false);
  assert.ok(remoteFiles(bare).includes(`backlog/${APP}/fix-login.json`));
  assert.doesNotMatch(await hookContextHere(a), /ledger store sync/);
});

// -------------------------------------------------------------------------------------------------------------- migrate

/** A file-storage HOME with a backlog ledger and an archive copy with evidence. */
async function withFileLedgers(m: Machine): Promise<string> {
  await ledgerOkHere(m, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
  await ledgerOkHere(m, 'task', 'new', 'old', '--goal', 'Old work.');
  await ledgerOkHere(m, 'go', 'old');
  const evidence = path.join(m.app, '.claude/worktrees/old/.claude/evidence');
  mkdirSync(evidence, { recursive: true });
  writeFileSync(path.join(evidence, 'red.txt'), 'failing\n');
  await ledgerOkHere(m, 'task', 'retire', 'old', '--force');
  return `${today()}-old`;
}

test('migrate file → git → file moves the ledgers and evidence both ways; --from defaults to the setting', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  const name = await withFileLedgers(a);
  ok(await runHere(a, ['store', 'sync', 'init', URL]));
  const backlog = readFileSync(path.join(a.h, `.claude/ledger-backlog/${APP}/fix-login.json`), 'utf8');

  await ledgerOkHere(a, 'store', 'migrate', '--to', 'git', '--remove-source');

  assert.equal(JSON.parse(readFileSync(path.join(a.h, '.claude/ledger-settings.json'), 'utf8')).storage, 'git');
  assert.equal(readFileSync(path.join(a.clone, `backlog/${APP}/fix-login.json`), 'utf8'), backlog);
  assert.equal(readFileSync(path.join(a.h, `.claude/ledger-evidence/${APP}`, name, 'red.txt'), 'utf8'), 'failing\n');
  assert.equal(git(a.h, a.clone, 'status', '--porcelain'), '');
  assert.ok(remoteFiles(bare).includes(`archive/${APP}/${name}.json`), 'migrate pushed');
  assert.ok(remoteFiles(bare).includes(`backlog/${APP}/fix-login.json`));
  assert.equal(existsSync(path.join(a.h, `.claude/ledger-backlog/${APP}/fix-login.json`)), false);
  assert.equal(await ledgerOkHere(a, 'show', name, '--evidence'), 'red.txt\n');

  await ledgerOkHere(a, 'store', 'migrate', '--to', 'file');

  assert.equal(JSON.parse(readFileSync(path.join(a.h, '.claude/ledger-settings.json'), 'utf8')).storage, 'file');
  assert.equal(readFileSync(path.join(a.h, `.claude/ledger-backlog/${APP}/fix-login.json`), 'utf8'), backlog);
  assert.equal(readFileSync(path.join(a.h, `.claude/ledger-archive/${APP}`, name, 'red.txt'), 'utf8'), 'failing\n');
  assert.ok(existsSync(path.join(a.clone, `backlog/${APP}/fix-login.json`)), 'the git storage keeps its copy');
});

test('migrate sqlite → git copies into the clone', { skip: noSqlite }, async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  writeFileSync(path.join(a.h, '.claude/ledger-settings.json'), JSON.stringify({ storage: 'sqlite' }));
  await ledgerOkHere(a, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
  ok(await runHere(a, ['store', 'sync', 'init', URL]));

  await ledgerOkHere(a, 'store', 'migrate', '--to', 'git');

  assert.match(readFileSync(path.join(a.clone, `backlog/${APP}/fix-login.json`), 'utf8'), /Users cannot log in\./);
  assert.ok(remoteFiles(bare).includes(`backlog/${APP}/fix-login.json`));
});

test('migrate --to git reports a failed push but still switches, as the copies are in the clone', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await ledgerOkHere(a, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
  ok(await runHere(a, ['store', 'sync', 'init', URL]));
  renameSync(bare, `${bare}.away`);

  const stdout = await ledgerOkHere(a, 'store', 'migrate', '--to', 'git');

  assert.match(stdout, /ledger store sync/);
  assert.equal(JSON.parse(readFileSync(path.join(a.h, '.claude/ledger-settings.json'), 'utf8')).storage, 'git');
  git(a.h, a.clone, 'cat-file', '-e', `HEAD:backlog/${APP}/fix-login.json`);
});

test('migrate refuses --from equal to --to, and --to git while the setting already is git without --from', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  assert.match(failed(await runHere(a, ['store', 'migrate', '--from', 'file', '--to', 'file'])), /--from/);
  assert.match(failed(await runHere(a, ['store', 'migrate', '--to', 'git'])), /--from/);
  await ledgerOkHere(a, 'store', 'migrate', '--from', 'file', '--to', 'git', '--dry-run');
});

test('migrate --records --dry-run in git storage changes nothing: the changed hook stays, nothing is committed, no push starts', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  mkdirSync(path.join(a.clone, `backlog/${APP}`), { recursive: true });
  writeFileSync(path.join(a.clone, `backlog/${APP}/legacy.md`), '# Task ledger — legacy\n\n## Goal\nFrom before records.\n');
  git(a.h, a.clone, 'add', '-A');
  git(a.h, a.clone, 'commit', '--quiet', '--no-verify', '-m', 'a ledger from before records, not pushed');
  // Changed, so a store that opens to write would put the hook back.
  appendFileSync(hookFile(a), '# changed by hand\n');
  const hook = readFileSync(hookFile(a), 'utf8');
  const head = git(a.h, a.clone, 'rev-parse', 'HEAD');
  const pushed = remoteHead(bare);

  const out = ok(await runHere(a, ['store', 'migrate', '--records', '--dry-run'], { env: machineEnv(a) }));

  assert.match(out, /^would convert backlog .+ legacy: /m);
  assert.equal(readFileSync(hookFile(a), 'utf8'), hook);
  assert.equal(git(a.h, a.clone, 'rev-parse', 'HEAD'), head);
  assert.equal(git(a.h, a.clone, 'status', '--porcelain'), '');
  assert.equal(existsSync(backgroundPids(a.h)), false, 'the dry run started a push');
  assert.equal(remoteHead(bare), pushed);
});

test('migrate --to git without a set-up clone says to run ledger store sync init and changes nothing', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await ledgerOkHere(a, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
  assert.match(needsOperator(await runHere(a, ['store', 'migrate', '--to', 'git'])), /ledger store sync init/);
  assert.equal(existsSync(path.join(a.h, '.claude/ledger-settings.json')), false);
});

// ----------------------------------------------------------------------------------------------------------------- help

test('ledger store --help lists sync, sync and migrate have their own help, and the old names fail', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  assert.match(await ledgerOkHere(a, 'store', '--help'), /^\s+sync\b/m);
  for (const argv of [['sync'], ['sync', '--quiet'], ['sync', 'init', URL]]) {
    const ran = await runHere(a, argv);
    assert.notEqual(ran.status, 0, `ledger ${argv.join(' ')}`);
    assert.match(ran.stderr, /unknown command/, `ledger ${argv.join(' ')}`);
  }
  const sync = await ledgerOkHere(a, 'store', 'sync', '--help');
  assert.match(sync, /^Usage: ledger store sync\b/m);
  assert.match(sync, /--quiet/);
  assert.match(sync, /\binit\b/);
  assert.match(await ledgerOkHere(a, 'store', 'sync', 'init', '--help'), /<url>/);
  assert.match(await ledgerOkHere(a, 'store', 'migrate', '--help'), /--from <storage>/);
});

// ------------------------------------------------------------------------------------------------ remote code and hooks

test('ledger store sync puts back a pre-push hook that was changed, and replaces a core.hooksPath an older setup left', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  const own = readFileSync(hookFile(a), 'utf8');
  writeFileSync(hookFile(a), '#!/bin/sh\nexit 0\n');
  git(a.h, a.clone, 'config', 'core.hooksPath', '.githooks');

  await ledgerOkHere(a, 'store', 'sync');

  assert.equal(readFileSync(hookFile(a), 'utf8'), own);
  assertOwnHook(a);
});

const BAD_ENTRIES: [string, (other: string) => void][] = [
  ['backlog/app/link.md', (other) => symlinkSync('/etc/hosts', path.join(other, 'backlog/app/link.md'))],
  ['backlog/app/run.md', (other) => (writeFileSync(path.join(other, 'backlog/app/run.md'), '# run\n'), chmodSync(path.join(other, 'backlog/app/run.md'), 0o755))],
  ['notes.txt', (other) => writeFileSync(path.join(other, 'notes.txt'), 'not a ledger\n')],
];

for (const [file, add] of BAD_ENTRIES) {
  test(`a pull refuses an incoming ${file}: ledger store sync and the session start leave the clone as it was, and the problem is recorded`, async (t) => {
    const bare = remote(t);
    const a = machine(t, bare);
    await setUpHere(a);
    await ledgerOkHere(a, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
    await ledgerOkHere(a, 'store', 'sync');
    const other = plainClone(a);
    mkdirSync(path.join(other, 'backlog/app'), { recursive: true });
    add(other);
    git(a.h, other, 'add', '-f', '-A');
    pushFrom(a, other, `add ${file}`);
    const remoteNow = remoteHead(bare);
    await ledgerOkHere(a, 'task', 'new', 'mine', '--goal', 'Made here.');
    const local = git(a.h, a.clone, 'rev-parse', 'HEAD');

    assert.ok(needsOperator(await runHere(a, ['store', 'sync'])).includes(file));
    // Removed, so the session start must find the problem itself rather than show the one ledger store sync recorded.
    rmSync(a.status);
    assert.match(await hookContextHere(a), /ledger store sync/);

    assert.equal(git(a.h, a.clone, 'rev-parse', 'HEAD'), local);
    assert.equal(lstatSync(path.join(a.clone, file), { throwIfNoEntry: false }), undefined, `${file} is checked out`);
    assert.equal(git(a.h, a.clone, 'status', '--porcelain'), '');
    assert.equal(JSON.parse(readFileSync(a.status, 'utf8')).problem, 'incoming');
    assert.equal(remoteHead(bare), remoteNow);
  });
}

// ---------------------------------------------------------------------------------------------------- privacy and URLs

test('sync init accepts only a plain github.com URL: no query, fragment, port, path past the repository or other user', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  const secret = 'query-secret-not-for-print';
  for (const url of [
    `https://github.com/me/ledgers.git?access_token=${secret}`,
    `https://github.com/me/ledgers.git#${secret}`,
    'https://github.com:8443/me/ledgers.git',
    'https://github.com/me/ledgers.git/extra',
    'https://github.com/me/../you/ledgers.git',
    'https://a@b@github.com/me/ledgers.git',
    'ssh://root@github.com/me/ledgers.git',
    'ssh://git@github.com:2222/me/ledgers.git',
    'root@github.com:me/ledgers.git',
    'https://github.com.example.com/me/ledgers.git',
    'https://example.com/github.com/me/ledgers.git',
  ]) {
    const output = failed(await runHere(a, ['store', 'sync', 'init', url]));
    assert.match(output, /github\.com/, url);
    assert.ok(!output.includes(secret), `${url} printed its query or fragment`);
  }
  assert.equal(existsSync(path.join(a.h, 'gh-calls')), false);
  assert.equal(existsSync(a.clone), false);
});

test('ledger store sync pushes to the URL it checked: a pushurl on origin is not used', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  const evil = elsewhere(a);
  git(a.h, a.clone, 'config', 'remote.origin.pushurl', evil);
  await ledgerOkHere(a, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');

  await ledgerOkHere(a, 'store', 'sync');

  assert.ok(remoteFiles(bare).includes(`backlog/${APP}/fix-login.json`));
  assert.equal(remoteHead(evil), '');
});

test('ledger store sync refuses when git config would send the push of the checked URL somewhere else', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  const evil = elsewhere(a);
  const gitconfig = path.join(a.h, '.gitconfig');
  writeFileSync(gitconfig, `${readFileSync(gitconfig, 'utf8')}[url "${evil}"]\n\tpushInsteadOf = ${URL}\n`);
  await ledgerOkHere(a, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
  const before = remoteHead(bare);

  assert.match(needsOperator(await runHere(a, ['store', 'sync'])), /insteadOf/);

  assert.equal(remoteHead(evil), '');
  assert.equal(remoteHead(bare), before);
  assert.equal(JSON.parse(readFileSync(a.status, 'utf8')).problem, 'private');
});

test('ledger store sync asks gh whether the repository is still private each time, a background sync at most once a day, and a public one gets nothing', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  const calls = (): number => readFileSync(path.join(a.h, 'gh-calls'), 'utf8').trim().split('\n').length;
  await ledgerOkHere(a, 'task', 'new', 'first', '--goal', 'First.');
  const atInit = calls();

  await ledgerOkHere(a, 'store', 'sync');
  assert.equal(calls(), atInit + 1, 'a manual sync asks gh');
  await ledgerOkHere(a, 'task', 'new', 'second', '--goal', 'Second.');
  ok(await runHere(a, ['store', 'sync', '--quiet']));
  assert.equal(calls(), atInit + 1, 'a background sync on the same day does not ask again');
  assert.ok(remoteFiles(bare).includes(`backlog/${APP}/second.json`));

  answerGh(a.h, { visibility: 'PUBLIC', isEmpty: false });
  await ledgerOkHere(a, 'task', 'new', 'third', '--goal', 'Third.');
  const before = remoteHead(bare);
  assert.match(needsOperator(await runHere(a, ['store', 'sync'])), /PUBLIC/);
  assert.equal(JSON.parse(readFileSync(a.status, 'utf8')).problem, 'private');
  const quiet = await runHere(a, ['store', 'sync', '--quiet']);
  assert.equal(quiet.status, 6, 'a background sync keeps the exit code that asks for a person');
  assert.equal(calls(), atInit + 3, 'after a public answer, a background sync asks again');
  assert.equal(remoteHead(bare), before);
});

test('ledger store sync exits 6 when gh is not signed in, as only a person can sign in', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  await ledgerOkHere(a, 'task', 'new', 'first', '--goal', 'First.');
  const before = remoteHead(bare);
  answerGh(a.h, 'fail');

  assert.match(needsOperator(await runHere(a, ['store', 'sync'])), /gh auth login/);
  assert.equal(JSON.parse(readFileSync(a.status, 'utf8')).problem, 'private');
  assert.equal(remoteHead(bare), before);
});

// ------------------------------------------------------------------------------------------------------------- paths

test('git storage refuses to write through a repo folder that is a symbolic link, in backlog/ and in archive/', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  const outside = path.join(a.h, 'outside');
  mkdirSync(outside);
  symlinkSync(outside, path.join(a.clone, `backlog/${APP}`));

  const ran = await runHere(a, ['task', 'new', 'fix-login', '--goal', 'Users cannot log in.']);

  assert.equal(ran.status, 1, ran.stdout);
  assert.match(ran.stderr, new RegExp(String.raw`backlog\/${APP_PATTERN}.*symbolic link`));
  assert.deepEqual(readdirSync(outside), []);

  rmSync(path.join(a.clone, `backlog/${APP}`));
  await ledgerOkHere(a, 'task', 'new', 'idea', '--goal', 'An idea.');
  const outsideArchive = path.join(a.h, 'outside-archive');
  mkdirSync(outsideArchive);
  symlinkSync(outsideArchive, path.join(a.clone, `archive/${APP}`));

  assert.equal((await runHere(a, ['task', 'retire', 'idea'])).status, 1);
  assert.deepEqual(readdirSync(outsideArchive), []);
  assert.ok(existsSync(path.join(a.clone, `backlog/${APP}/idea.json`)));
});

test('a staged path whose name ends in a line break is checked as it is, and refused', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  const name = `backlog/${APP}/odd.md\n`;
  mkdirSync(path.join(a.clone, `backlog/${APP}`), { recursive: true });
  writeFileSync(path.join(a.clone, name), 'odd\n');
  git(a.h, a.clone, 'add', '-f', '--', name);
  const before = remoteHead(bare);

  needsOperator(await runHere(a, ['store', 'sync']));

  assert.equal(remoteHead(bare), before);
  assert.equal(JSON.parse(readFileSync(a.status, 'utf8')).problem, 'allowlist');
});

test('a path with a secret-like name is withheld in the output, the status file and the session context', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  const name = `notes-${GITHUB_TOKEN}.txt`;
  writeFileSync(path.join(a.clone, name), 'notes\n');
  git(a.h, a.clone, 'add', '-f', '--', name);

  const output = needsOperator(await runHere(a, ['store', 'sync']));

  assert.match(output, /<file name withheld>/);
  for (const [where, text] of [['output', output], ['status file', readFileSync(a.status, 'utf8')], ['session context', await hookContextHere(a)]]) {
    assert.ok(!text.includes(GITHUB_TOKEN), `the ${where} names the file`);
  }
});

// --------------------------------------------------------------------------------------------------------- scan range

test('ledger store sync and the pre-push hook scan from the remote branch, so a commit another remote-tracking ref holds is scanned too', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  const before = remoteHead(bare);
  await ledgerOkHere(a, 'task', 'new', 'leak', '--goal', `Use ${GITHUB_TOKEN} to log in.`);
  git(a.h, a.clone, 'update-ref', 'refs/remotes/origin/side', 'HEAD');

  const pushed = gitRan(a.h, a.clone, 'push', 'origin', 'HEAD:main');
  assert.notEqual(pushed.status, 0, 'the pre-push hook let it through');
  assert.match(pushed.stderr, new RegExp(String.raw`backlog\/${APP_PATTERN}\/leak\.json:\d+`));
  git(a.h, a.clone, 'update-ref', 'refs/remotes/origin/side', 'HEAD');
  assert.match(needsOperator(await runHere(a, ['store', 'sync'])), new RegExp(String.raw`backlog\/${APP_PATTERN}\/leak\.json:\d+`));
  assert.equal(remoteHead(bare), before);
});

test('a secret in a commit message blocks ledger store sync and the pre-push hook, which name the commit and not the secret', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  const before = remoteHead(bare);
  mkdirSync(path.join(a.clone, `backlog/${APP}`), { recursive: true });
  writeFileSync(path.join(a.clone, `backlog/${APP}/clean.md`), '# clean\n');
  git(a.h, a.clone, 'add', '-A');
  git(a.h, a.clone, 'commit', '--quiet', '-m', 'Clean ledger', '-m', `token ${GITHUB_TOKEN}`);
  const where = `message of commit ${git(a.h, a.clone, 'rev-parse', 'HEAD').slice(0, 12)}, line 3`;

  const pushed = gitRan(a.h, a.clone, 'push', 'origin', 'HEAD:main');
  const synced = await runHere(a, ['store', 'sync']);

  for (const [who, ran] of [['git push', pushed], ['ledger store sync', synced]] as const) {
    assert.notEqual(ran.status, 0, `${who} was not blocked`);
    assert.ok(`${ran.stdout}${ran.stderr}`.includes(where), `${who} does not name ${where}:\n${ran.stderr}`);
    assert.ok(!`${ran.stdout}${ran.stderr}`.includes(GITHUB_TOKEN), `${who} printed the secret`);
  }
  assert.equal(remoteHead(bare), before);
});

// -------------------------------------------------------------------------------------------------------------- init

test('sync init counts a repository with only a branch other than the default as not empty, and refuses it', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  const other = plainClone(a);
  writeFileSync(path.join(other, 'README.md'), '# something else\n');
  git(a.h, other, 'add', '-A');
  git(a.h, other, 'commit', '--quiet', '-m', 'unrelated');
  git(a.h, other, 'push', '--quiet', 'origin', 'HEAD:refs/heads/other');
  answerGh(a.h, { visibility: 'PRIVATE', isEmpty: false });

  assert.match(failed(await runHere(a, ['store', 'sync', 'init', URL])), /\.ledger-data/);

  assert.equal(remoteHead(bare), '', 'init pushed a main branch');
  assert.equal(existsSync(a.clone), false);
});

test('two sync inits at once: the second refuses at once and asks gh nothing, and the clone of the first stays', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  writeFileSync(path.join(a.h, 'gh-hold'), '');
  const first = started(a, ['store', 'sync', 'init', URL]);
  await until(() => existsSync(path.join(a.h, 'gh-calls')), 'the first gh call');

  const [second, ms] = timed(() => run(a, ['store', 'sync', 'init', URL]));

  assert.equal(second.status, 1, second.stdout);
  assert.match(second.stderr, /another ledger store sync init/);
  assert.ok(ms < 1500, `the second init waited ${ms} ms`);
  assert.equal(readFileSync(path.join(a.h, 'gh-calls'), 'utf8').trim().split('\n').length, 1);
  writeFileSync(path.join(a.h, 'gh-release'), '');
  const done = await first;
  assert.equal(done.status, 0, done.stderr);
  assert.deepEqual(JSON.parse(readFileSync(path.join(a.clone, '.ledger-data'), 'utf8')), { format: FORMAT });
  assert.equal(git(a.h, a.clone, 'rev-parse', 'HEAD'), remoteHead(bare));
});

// -------------------------------------------------------------------------------------------------------- clone state

test('a stash that left a conflict stops the commit of every command and of ledger store sync, and is recorded', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  await ledgerOkHere(a, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
  const file = path.join(a.clone, `backlog/${APP}/fix-login.json`);
  const original = readFileSync(file, 'utf8');
  writeFileSync(file, original.replace('Users cannot log in.', 'Stashed goal.'));
  git(a.h, a.clone, 'stash', '--quiet');
  writeFileSync(file, original.replace('Users cannot log in.', 'Committed goal.'));
  git(a.h, a.clone, 'commit', '--quiet', '-am', 'by hand');
  assert.notEqual(gitRan(a.h, a.clone, 'stash', 'pop').status, 0, 'the stash conflicts');
  assert.equal(existsSync(path.join(a.clone, '.git/MERGE_HEAD')), false);
  const head = git(a.h, a.clone, 'rev-parse', 'HEAD');

  const ran = await runHere(a, ['task', 'new', 'second', '--goal', 'More.']);

  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stderr, /not committed/);
  assert.equal(git(a.h, a.clone, 'rev-parse', 'HEAD'), head);
  assert.notEqual(git(a.h, a.clone, 'ls-files', '-u'), '', 'the conflict was marked as resolved');
  assert.equal(JSON.parse(readFileSync(a.status, 'utf8')).problem, 'conflict');
  const output = needsOperator(await runHere(a, ['store', 'sync']));
  assert.match(output, new RegExp(String.raw`backlog\/${APP_PATTERN}\/fix-login\.json`));
  assert.match(output, ASKS_THE_OPERATOR);
  assert.equal(git(a.h, a.clone, 'rev-parse', 'HEAD'), head);
});
