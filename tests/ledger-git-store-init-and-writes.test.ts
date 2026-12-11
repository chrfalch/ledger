import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { FORMAT } from '../tools/ledger/clone.js';
import { git, ok } from './ledger-core-fixtures.js';
import { answerGh, APP, APP_PATTERN, backgroundPids, backgroundSyncDone, failed, gitRan, GITHUB_TOKEN, hookContextHere, holdUntil, ledgerOkHere, lineOf, machine, machineEnv, needsOperator, PASSWORD, plainClone, pushFrom, quietEnv, remote, remoteFiles, remoteHead, remoteLedger, remoteText, run, runHere, setUpHere, SSH_URL, today, token, until, URL, URL_WITH_USERINFO, useGitStorage } from './ledger-git-fixtures.js';
import { assertOwnHook, timed, remoteHook } from './ledger-git-store-shared.js';

const SAMPLES = [
  GITHUB_TOKEN,
  token(['gh', 'o_'].join(''), 'Z9y8X7', 36),
  token(['gh', 'u_'].join(''), 'Q1w2E3', 36),
  token(['gh', 's_'].join(''), 'R4t5Y6', 36),
  token(['gh', 'r_'].join(''), 'U7i8O9', 36),
  token(['github', '_pat_'].join(''), 'Ab1_Cd2_Ef3', 82),
  token(['AK', 'IA'].join(''), 'QWERTY2345', 16),
  `slack ${token(['xo', 'xb-'].join(''), '1234-abcd-', 30)}`,
  ['-----BEGIN RSA PRIVATE', 'KEY-----'].join(' '),
  ['-----BEGIN', 'PRIVATE KEY-----'].join(' '),
  `key=${token(['s', 'k-'].join(''), 'aB3dE5gH7j', 48)}`,
  `key: ${token(['s', 'k-ant-'].join(''), 'api03-Xy9_Zw8-Vu7', 95)}`,
  `"${token(['s', 'k-proj-'].join(''), 'Pq1-Rs2_Tu3', 60)}"`,
];

/** Text a scan must let through: prose and slugs that only look a little like a key. */
const NEAR_MISSES = [
  `${['gh', 'p_'].join('')}short`,
  'the task-disk-cache-eviction-on-low-memory-devices-and-more-words is a slug',
  `${['AK', 'IA'].join('')}123`,
  'ask-the-operator-about-the-plan-before-any-more-work-starts',
];

const ALLOWED = /^(\.ledger-data|\.gitignore|(backlog|archive)\/[^/]+\/[^/]+\.(md|json))$/;

// ---------------------------------------------------------------------------------------------------------------- init

test('sync init on a private, empty repository clones it, writes the marker and layout, pushes them, and leaves the storage setting alone', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);

  const stdout = ok(await runHere(a, ['store', 'sync', 'init', URL]));

  assert.match(stdout, /github\.com\/me\/ledgers/);
  assert.deepEqual(readFileSync(path.join(a.h, 'gh-calls'), 'utf8').trim().split(' '), ['repo', 'view', 'github.com/me/ledgers', '--json', 'visibility,isEmpty']);
  assert.deepEqual(JSON.parse(readFileSync(path.join(a.clone, '.ledger-data'), 'utf8')), { format: FORMAT });
  assert.deepEqual(remoteFiles(bare).sort(), ['.gitignore', '.ledger-data']);
  assert.deepEqual(JSON.parse(remoteText(bare, '.ledger-data')), { format: FORMAT });
  assertOwnHook(a);
  assert.equal(git(a.h, a.clone, 'rev-parse', 'HEAD'), remoteHead(bare));
  for (const folder of ['backlog', 'archive']) assert.ok(lstatSync(path.join(a.clone, folder)).isDirectory(), `${folder}/ is made`);
  assert.equal(existsSync(path.join(a.h, '.claude/ledger-settings.json')), false);
});

test('sync init accepts the ssh form of a GitHub URL', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  ok(await runHere(a, ['store', 'sync', 'init', SSH_URL]));
  assert.ok(remoteFiles(bare).includes('.ledger-data'));
  assert.match(readFileSync(path.join(a.h, 'gh-calls'), 'utf8'), /repo view github\.com\/me\/ledgers /);
});

test('sync init refuses a public repository: exit 6, no clone, nothing pushed', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  answerGh(a.h, { visibility: 'PUBLIC', isEmpty: true });

  const output = needsOperator(await runHere(a, ['store', 'sync', 'init', URL]));

  assert.match(output, /private/i);
  assert.match(output, /PUBLIC/);
  assert.equal(existsSync(a.clone), false);
  assert.equal(remoteHead(bare), '');
});

test('sync init keeps exit 6 when its first push stops for a reason a person must act on', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  // A not-private marker left by an earlier check makes the first sync ask gh again, which now says PUBLIC.
  writeFileSync(path.join(a.h, '.claude/ledger-data.not-private'), '');
  const gh = path.join(a.h, 'stub-bin/gh');
  writeFileSync(
    gh,
    [
      '#!/bin/sh',
      'if [ -f "$HOME/gh-asked" ]; then echo \'{"visibility":"PUBLIC","isEmpty":false}\'; exit 0; fi',
      'touch "$HOME/gh-asked"',
      'echo \'{"visibility":"PRIVATE","isEmpty":true}\'',
      '',
    ].join('\n'),
  );
  chmodSync(gh, 0o755);

  const output = needsOperator(await runHere(a, ['store', 'sync', 'init', URL]));

  assert.match(output, /its first push to .* failed: .*PUBLIC/);
  assert.equal(remoteHead(bare), '');
});

test('sync init exits 6 with the reason when gh is not signed in, and when gh is not installed', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  answerGh(a.h, 'fail');
  assert.match(needsOperator(await runHere(a, ['store', 'sync', 'init', URL])), /gh/);
  assert.equal(existsSync(a.clone), false);

  const tools = path.join(a.h, 'tools-bin');
  mkdirSync(tools);
  symlinkSync(process.execPath, path.join(tools, 'node'));
  const noGh = { ...quietEnv(a), PATH: [tools, '/usr/bin', '/bin'].join(path.delimiter) };
  assert.equal(spawnSync('sh', ['-c', 'command -v gh'], { env: noGh }).status, 1, 'gh must not be on this PATH');
  const output = needsOperator(await runHere(a, ['store', 'sync', 'init', URL], { env: noGh }));
  assert.match(output, /gh/);
  assert.equal(existsSync(a.clone), false);
  assert.equal(remoteHead(bare), '');
});

test('sync init refuses a URL whose host is not github.com, as it cannot check that it is private', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  const output = failed(await runHere(a, ['store', 'sync', 'init', bare]));
  assert.match(output, /github\.com/);
  assert.equal(existsSync(a.clone), false);
  assert.equal(existsSync(path.join(a.h, 'gh-calls')), false);
});

test('sync init refuses a repository with commits but no .ledger-data marker: exit 1, the clone is removed, the remote is unchanged', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  const other = path.join(a.h, 'other');
  git(a.h, a.h, 'clone', '--quiet', bare, other);
  writeFileSync(path.join(other, 'README.md'), '# something else\n');
  git(a.h, other, 'add', '-A');
  git(a.h, other, 'commit', '--quiet', '-m', 'unrelated');
  git(a.h, other, 'push', '--quiet', 'origin', 'HEAD:main');
  const before = remoteHead(bare);
  answerGh(a.h, { visibility: 'PRIVATE', isEmpty: false });

  const output = failed(await runHere(a, ['store', 'sync', 'init', URL]));

  assert.match(output, /\.ledger-data/);
  assert.equal(existsSync(a.clone), false);
  assert.equal(remoteHead(bare), before);
  assert.deepEqual(remoteFiles(bare), ['README.md']);
});

test('sync init refuses a marker with an unknown format and removes its clone', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  const other = path.join(a.h, 'other');
  git(a.h, a.h, 'clone', '--quiet', bare, other);
  writeFileSync(path.join(other, '.ledger-data'), `${JSON.stringify({ format: FORMAT + 1 })}\n`);
  git(a.h, other, 'add', '-A');
  git(a.h, other, 'commit', '--quiet', '-m', 'newer');
  git(a.h, other, 'push', '--quiet', 'origin', 'HEAD:main');
  answerGh(a.h, { visibility: 'PRIVATE', isEmpty: false });

  assert.match(failed(await runHere(a, ['store', 'sync', 'init', URL])), /format/);
  assert.equal(existsSync(a.clone), false);
});

test('sync init on a second machine accepts a repository with the marker and installs the pre-push hook', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  ok(await runHere(a, ['store', 'sync', 'init', URL]));
  const before = remoteHead(bare);
  const b = machine(t, bare);
  answerGh(b.h, { visibility: 'PRIVATE', isEmpty: false });

  ok(await runHere(b, ['store', 'sync', 'init', URL]));

  assert.equal(remoteHead(bare), before);
  assert.equal(git(b.h, b.clone, 'rev-parse', 'HEAD'), before);
  assertOwnHook(b);
});

test('sync init again on the same clone changes nothing; another URL or a folder that is no clone is refused with exit 6, for a person to move it away', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  ok(await runHere(a, ['store', 'sync', 'init', URL]));
  const head = git(a.h, a.clone, 'rev-parse', 'HEAD');

  const again = ok(await runHere(a, ['store', 'sync', 'init', URL]));
  assert.match(again, /already/);
  assert.equal(git(a.h, a.clone, 'rev-parse', 'HEAD'), head);
  assert.equal(remoteHead(bare), head);

  assert.match(needsOperator(await runHere(a, ['store', 'sync', 'init', 'https://github.com/me/other.git'])), /ledger-data/);
  assert.equal(git(a.h, a.clone, 'config', 'remote.origin.url'), URL);

  const b = machine(t, bare);
  mkdirSync(b.clone);
  writeFileSync(path.join(b.clone, 'mine.txt'), 'keep\n');
  assert.match(needsOperator(await runHere(b, ['store', 'sync', 'init', URL])), /ledger-data/);
  assert.deepEqual(readdirSync(b.clone), ['mine.txt']);
});

test('sync init again exits 1, and takes the clone for no other one, when git fails to read its origin', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  ok(await runHere(a, ['store', 'sync', 'init', URL]));
  const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  writeFileSync(
    path.join(a.h, 'stub-bin/git'),
    `#!/bin/sh\ncase "$*" in *"config --get remote.origin.url"*) echo "injected failure" >&2; exit 3;; esac\nexec '${realGit}' "$@"\n`,
    { mode: 0o755 },
  );

  const output = failed(await runHere(a, ['store', 'sync', 'init', URL]));

  assert.match(output, /injected failure/);
  assert.doesNotMatch(output, /is not a clone of it/);
});

// git config --get exits 1 for an unset key, and for some read errors too; only the error writes to stderr.
test('sync init again exits 1, and takes the clone for no other one, when git fails to read its origin with exit 1 and an error', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  ok(await runHere(a, ['store', 'sync', 'init', URL]));
  const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  writeFileSync(
    path.join(a.h, 'stub-bin/git'),
    `#!/bin/sh\ncase "$*" in *"config --get remote.origin.url"*) echo "error: could not read the config" >&2; exit 1;; esac\nexec '${realGit}' "$@"\n`,
    { mode: 0o755 },
  );

  const output = failed(await runHere(a, ['store', 'sync', 'init', URL]));

  assert.match(output, /git could not read the origin of .*could not read the config/);
  assert.doesNotMatch(output, /is not a clone of it|Move .* away/);
});

test('sync init again exits 1, and takes the clone for no other one, when git fails to find the top folder of the clone', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  ok(await runHere(a, ['store', 'sync', 'init', URL]));
  const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  writeFileSync(
    path.join(a.h, 'stub-bin/git'),
    `#!/bin/sh\ncase "$*" in *"rev-parse --show-toplevel"*) echo "fatal: bad config line 1 in file .git/config" >&2; exit 128;; esac\nexec '${realGit}' "$@"\n`,
    { mode: 0o755 },
  );

  const output = failed(await runHere(a, ['store', 'sync', 'init', URL]));

  assert.match(output, /bad config line 1/);
  assert.doesNotMatch(output, /is not a clone of it|Move .* away/);
  assert.equal(git(a.h, a.clone, 'config', 'remote.origin.url'), URL);
});

test('sync init refuses a repository with a symbolic link, an executable file or a path outside the allowlist, before any of it is checked out', async (t) => {
  const cases: [string, (other: string) => void][] = [
    ['backlog/app/link.md', (other) => symlinkSync('/etc/hosts', path.join(other, 'backlog/app/link.md'))],
    ['backlog/app/run.md', (other) => (writeFileSync(path.join(other, 'backlog/app/run.md'), '# run\n'), chmodSync(path.join(other, 'backlog/app/run.md'), 0o755))],
    ['.githooks/pre-push', (other) => (mkdirSync(path.join(other, '.githooks')), writeFileSync(path.join(other, '.githooks/pre-push'), '#!/bin/sh\n'))],
  ];
  for (const [file, add] of cases) {
    const bare = remote(t);
    const a = machine(t, bare);
    ok(await runHere(a, ['store', 'sync', 'init', URL]));
    const other = plainClone(a);
    mkdirSync(path.join(other, 'backlog/app'), { recursive: true });
    add(other);
    git(a.h, other, 'add', '-f', '-A');
    pushFrom(a, other, `add ${file}`);
    const b = machine(t, bare);
    answerGh(b.h, { visibility: 'PRIVATE', isEmpty: false });

    assert.ok(needsOperator(await runHere(b, ['store', 'sync', 'init', URL])).includes(file), file);
    assert.equal(existsSync(b.clone), false, file);
  }
});

test('sync never prints the user name or password of a URL, also when it fails', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  const init = ok(await runHere(a, ['store', 'sync', 'init', URL_WITH_USERINFO]));
  assert.match(init, /https:\/\/github\.com\/me\/ledgers\.git/);
  assert.doesNotMatch(init, new RegExp(PASSWORD));
  assert.doesNotMatch(init, /me:/);
  assert.match(readFileSync(path.join(a.h, 'gh-calls'), 'utf8'), /repo view github\.com\/me\/ledgers /);
  useGitStorage(a);
  await ledgerOkHere(a, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
  renameSync(bare, `${bare}.away`);

  const output = failed(await runHere(a, ['store', 'sync']));

  assert.doesNotMatch(output, new RegExp(PASSWORD));
  assert.doesNotMatch(output, /me:/);
  const answer = needsOperator(await runHere(a, ['store', 'sync', 'init', 'https://me:other-secret@github.com/me/other.git']));
  assert.doesNotMatch(answer, /other-secret/);
});

// ---------------------------------------------------------------------------------------------------- commands and sync

test('ledger commands under git storage need a set-up clone and say to run ledger store sync init; a hook still exits 0', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  useGitStorage(a);

  assert.match(needsOperator(await runHere(a, ['list'])), /ledger store sync init/);
  assert.match(needsOperator(await runHere(a, ['store', 'sync'])), /ledger store sync init/);
  assert.equal(await hookContextHere(a), '');
});

test('with --json, ledger show and ledger session under git storage that is not set up print needsOperator: true and exit 6', async (t) => {
  const a = machine(t, remote(t));
  useGitStorage(a);

  for (const args of [['show', 'fix-login'], ['session']]) {
    const ran = await runHere(a, [...args, '--json']);
    assert.equal(ran.status, 6, `${args[0]}: ${ran.stdout}${ran.stderr}`);
    const answer = JSON.parse(ran.stdout) as { ok: boolean; error: string; needsOperator?: boolean };
    assert.equal(answer.ok, false, args[0]);
    assert.equal(answer.needsOperator, true, args[0]);
    assert.match(answer.error, /ledger store sync init/, args[0]);
  }
});

test('task, park, parent add and retire under git storage each commit in the clone, and ledger store sync pushes them', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  const commits = (): number => Number(git(a.h, a.clone, 'rev-list', '--count', 'HEAD'));
  const start = commits();

  await ledgerOkHere(a, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
  assert.equal(commits(), start + 1);
  assert.equal(git(a.h, a.clone, 'status', '--porcelain'), '');
  assert.ok(!remoteFiles(bare).includes(`backlog/${APP}/fix-login.json`), 'no push without a sync');

  await ledgerOkHere(a, 'task', 'park', 'fix-login', '--reason', 'waits for design');
  await ledgerOkHere(a, 'task', 'new', 'epic', '--goal', 'All of it.');
  await ledgerOkHere(a, 'tree', 'add', 'epic', 'fix-login');
  await ledgerOkHere(a, 'task', 'new', 'idea', '--goal', 'An idea.');
  await ledgerOkHere(a, 'task', 'retire', 'idea');
  assert.equal(commits(), start + 6);
  assert.equal(git(a.h, a.clone, 'status', '--porcelain'), '');

  await ledgerOkHere(a, 'store', 'sync');

  assert.equal(remoteHead(bare), git(a.h, a.clone, 'rev-parse', 'HEAD'));
  const files = remoteFiles(bare);
  for (const file of [`backlog/${APP}/fix-login.json`, `backlog/${APP}/epic.json`, `archive/${APP}/${today()}-idea.json`]) assert.ok(files.includes(file), `${file} in ${files.join(', ')}`);
  assert.ok(!files.includes(`backlog/${APP}/idea.json`));
  assert.match(remoteLedger(bare, `backlog/${APP}/fix-login.json`), /^- status: parked .* — waits for design$/m);
  assert.match(remoteLedger(bare, `backlog/${APP}/fix-login.json`), /- parent: epic/);
  assert.match(remoteLedger(bare, `backlog/${APP}/epic.json`), /fix-login/);
  assert.equal(existsSync(a.status), false);
});

test('a commit of git storage names its machine in a Ledger-Host trailer after its message, and a machine with no host label adds none', async (t) => {
  const a = machine(t, remote(t));
  await setUpHere(a);
  const settings = path.join(a.h, '.claude/ledger-settings.json');
  writeFileSync(settings, JSON.stringify({ storage: 'git', host: 'machine-a' }));
  await ledgerOkHere(a, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
  assert.equal(git(a.h, a.clone, 'log', '-1', '--format=%B'), 'Update ledgers\n\nLedger-Host: machine-a');

  writeFileSync(settings, JSON.stringify({ storage: 'git', host: 'Not a label' }));
  await ledgerOkHere(a, 'task', 'new', 'idea', '--goal', 'An idea.');
  assert.equal(git(a.h, a.clone, 'log', '-1', '--format=%B'), 'Update ledgers');
});

test('a retire under git storage that cannot delete the backlog ledger keeps its archive copy, says so, and a retry finishes', { skip: process.getuid?.() === 0 }, async (t) => {
  const a = machine(t, remote(t));
  await setUpHere(a);
  await ledgerOkHere(a, 'task', 'new', 'idea', '--goal', 'An idea.');
  const backlog = path.join(a.clone, 'backlog', APP);
  const archived = path.join(a.clone, 'archive', APP, `${today()}-idea.json`);
  chmodSync(backlog, 0o555);
  // A retire that goes through removes the folder with its last ledger.
  t.after(() => existsSync(backlog) && chmodSync(backlog, 0o755));

  const retire = await runHere(a, ['task', 'retire', 'idea']);
  chmodSync(backlog, 0o755);

  assert.match(failed(retire), /Could not delete the backlog ledger .* Its archive copy is written\./);
  assert.ok(existsSync(archived), 'the failed retire removed its archive copy');
  assert.ok(existsSync(path.join(backlog, 'idea.json')), 'the backlog ledger is gone');
  await ledgerOkHere(a, 'task', 'retire', 'idea');
  assert.equal(existsSync(path.join(backlog, 'idea.json')), false, 'the retry left the backlog ledger');
  assert.ok(existsSync(archived), 'the retry left no archive copy');
});

test('a second machine sees the ledgers after ledger store sync, and again after its session-start hook pulls', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  await ledgerOkHere(a, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
  await ledgerOkHere(a, 'store', 'sync');
  const b = machine(t, bare);
  answerGh(b.h, { visibility: 'PRIVATE', isEmpty: false });
  await setUpHere(b);

  assert.match(await ledgerOkHere(b, 'show', 'fix-login', '--repo', 'app'), /Users cannot log in\./);

  await ledgerOkHere(a, 'task', 'new', 'later', '--goal', 'Comes later.');
  await ledgerOkHere(a, 'store', 'sync');
  assert.notEqual((await runHere(b, ['show', 'later', '--repo', 'app'])).status, 0, 'B has not pulled yet');
  await hookContextHere(b);
  assert.match(await ledgerOkHere(b, 'show', 'later', '--repo', 'app'), /Comes later\./);
});

test('without the test switch a command returns first, prints only its own output, and pushes in the background', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  const quiet = run(a, ['task', 'new', 'quiet-twin', '--goal', 'Users cannot log in.']);
  const release = path.join(a.h, 'release-push');
  remoteHook(bare, 'pre-receive', [holdUntil(release)]);

  const [ran, ms] = timed(() => run(a, ['task', 'new', 'fix-login', '--goal', 'Users cannot log in.'], { env: machineEnv(a) }));

  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stderr, '');
  assert.equal(ran.stdout, quiet.stdout.replaceAll('quiet-twin', 'fix-login'));
  assert.ok(ms < 2500, `the command waited ${ms} ms for the push`);
  assert.ok(!remoteFiles(bare).includes(`backlog/${APP}/fix-login.json`), 'the push was not done yet when the command returned');
  writeFileSync(release, '');
  const head = git(a.h, a.clone, 'rev-parse', 'HEAD');
  await until(() => remoteHead(bare) === head && git(a.h, a.clone, 'rev-parse', 'refs/remotes/origin/main') === head && backgroundSyncDone(a), 'the background push');
  assert.ok(remoteFiles(bare).includes(`backlog/${APP}/fix-login.json`));
});

test('with LEDGER_NO_BACKGROUND_SYNC a read starts no background sync, even while the clone has commits its remote lacks', async (t) => {
  const a = machine(t, remote(t));
  await setUpHere(a);
  await ledgerOkHere(a, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
  const list = ['list', '--json', '--no-pr-check'];

  ok(await runHere(a, list, { env: { ...machineEnv(a), LEDGER_NO_BACKGROUND_SYNC: '1' } }));
  assert.equal(existsSync(backgroundPids(a.h)), false, 'the read started a background sync');
  ok(await runHere(a, list, { env: machineEnv(a) }));
  assert.equal(existsSync(backgroundPids(a.h)), true, 'without it, the same read starts the sync that pushes the new task');
});

// ------------------------------------------------------------------------------------------------------------ allowlist

test('only allowlisted paths reach the remote: no evidence, lock or temporary file', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  await ledgerOkHere(a, 'task', 'new', 'old', '--goal', 'Old work.');
  await ledgerOkHere(a, 'go', 'old');
  const evidence = path.join(a.app, '.claude/worktrees/old/.claude/evidence');
  mkdirSync(evidence, { recursive: true });
  writeFileSync(path.join(evidence, 'red.txt'), 'failing\n');
  await ledgerOkHere(a, 'task', 'retire', 'old', '--force');
  await ledgerOkHere(a, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
  writeFileSync(path.join(a.clone, `backlog/${APP}/fix-login.json.lock`), '{}');
  writeFileSync(path.join(a.clone, `backlog/${APP}/fix-login.json.tmp-123`), 'half');
  writeFileSync(path.join(a.clone, 'notes.txt'), 'private\n');

  await ledgerOkHere(a, 'store', 'sync');

  const name = `${today()}-old`;
  assert.equal(readFileSync(path.join(a.h, `.claude/ledger-evidence/${APP}`, name, 'red.txt'), 'utf8'), 'failing\n');
  assert.equal(existsSync(path.join(a.clone, `archive/${APP}`, name)), false, 'no evidence in the clone');
  const files = remoteFiles(bare);
  assert.ok(files.includes(`archive/${APP}/${name}.json`));
  for (const file of files) assert.match(file, ALLOWED);
});

test('a file a nested .gitignore un-ignores is refused: the sync exits 6, names it, and pushes nothing', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  await ledgerOkHere(a, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
  writeFileSync(path.join(a.clone, `backlog/${APP}/.gitignore`), '!*\n');
  writeFileSync(path.join(a.clone, `backlog/${APP}/evil.txt`), 'un-ignored\n');
  const before = remoteHead(bare);

  const output = needsOperator(await runHere(a, ['store', 'sync']));

  assert.match(output, new RegExp(String.raw`backlog\/${APP_PATTERN}\/evil\.txt`));
  assert.equal(remoteHead(bare), before);
  assert.equal(JSON.parse(readFileSync(a.status, 'utf8')).problem, 'allowlist');
  assert.ok(!remoteFiles(bare).includes(`backlog/${APP}/evil.txt`));
});

test('a non-allowlisted file committed or staged in the clone blocks the push and is named', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  await ledgerOkHere(a, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
  writeFileSync(path.join(a.clone, 'notes.txt'), 'private\n');
  git(a.h, a.clone, 'add', '-f', 'notes.txt');
  const before = remoteHead(bare);

  assert.match(needsOperator(await runHere(a, ['store', 'sync'])), /notes\.txt/);
  assert.equal(remoteHead(bare), before);

  git(a.h, a.clone, 'commit', '--quiet', '-m', 'by hand');
  assert.match(needsOperator(await runHere(a, ['store', 'sync'])), /notes\.txt/);
  assert.equal(remoteHead(bare), before);
  assert.equal(JSON.parse(readFileSync(a.status, 'utf8')).problem, 'allowlist');
});

// ---------------------------------------------------------------------------------------------------------- secret scan

test('a token in a backlog ledger blocks the push: file:line is named, the token is not printed, the commit stays local', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  const before = remoteHead(bare);
  await ledgerOkHere(a, 'task', 'new', 'leak', '--goal', `Use ${GITHUB_TOKEN} to log in.`);
  const line = lineOf(readFileSync(path.join(a.clone, `backlog/${APP}/leak.json`), 'utf8'), GITHUB_TOKEN);

  const output = needsOperator(await runHere(a, ['store', 'sync']));

  assert.ok(output.includes(`backlog/${APP}/leak.json:${line}`), output);
  assert.ok(!output.includes(GITHUB_TOKEN), 'the token is printed');
  assert.equal(remoteHead(bare), before);
  git(a.h, a.clone, 'cat-file', '-e', `HEAD:backlog/${APP}/leak.json`);
  const status = readFileSync(a.status, 'utf8');
  assert.equal(JSON.parse(status).problem, 'secret');
  assert.ok(!status.includes(GITHUB_TOKEN));
});

test('ledger store sync and the pre-push hook of a manual git push find the same secrets, in binary text and file names too', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  const before = remoteHead(bare);
  const lines = ['# samples', ...SAMPLES, ...NEAR_MISSES, `bin\0ary\0 ${GITHUB_TOKEN}`, ''];
  mkdirSync(path.join(a.clone, `backlog/${APP}`), { recursive: true });
  writeFileSync(path.join(a.clone, `backlog/${APP}/samples.md`), lines.join('\n'));
  const named = `backlog/${APP}/${GITHUB_TOKEN}.md`;
  writeFileSync(path.join(a.clone, named), 'nothing secret inside\n');
  git(a.h, a.clone, 'add', '-A');
  git(a.h, a.clone, 'commit', '--quiet', '-m', 'samples');
  const expected = [...SAMPLES.map((_, index) => index + 2), lines.length - 1].map((line) => `backlog/${APP}/samples.md:${line}`);
  const missed = NEAR_MISSES.map((_, index) => `backlog/${APP}/samples.md:${SAMPLES.length + index + 2}`);

  const pushed = gitRan(a.h, a.clone, 'push', 'origin', 'HEAD:main');
  const synced = await runHere(a, ['store', 'sync']);

  for (const [who, ran] of [['git push', pushed], ['ledger store sync', synced]] as const) {
    assert.notEqual(ran.status, 0, `${who} was not blocked`);
    const output = `${ran.stdout}${ran.stderr}`;
    for (const hit of expected) assert.ok(output.split(/\s/).includes(hit) || output.includes(`${hit}\n`), `${who} does not name ${hit}:\n${output}`);
    for (const miss of missed) assert.ok(!output.includes(`${miss}\n`) && !output.split(/\s/).includes(miss), `${who} names ${miss}:\n${output}`);
    assert.match(output, /<file name withheld>/, who);
    for (const sample of [GITHUB_TOKEN, ...SAMPLES.slice(1, 7)]) assert.ok(!output.includes(sample), `${who} printed a secret`);
  }
  assert.equal(remoteHead(bare), before);
});

test('a token added in a merge resolution is caught by ledger store sync and by the pre-push hook', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  await ledgerOkHere(a, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
  await ledgerOkHere(a, 'store', 'sync');
  const before = remoteHead(bare);
  const file = path.join(a.clone, `backlog/${APP}/fix-login.json`);
  const original = readFileSync(file, 'utf8');
  git(a.h, a.clone, 'checkout', '--quiet', '-b', 'side');
  writeFileSync(file, original.replace('Users cannot log in.', 'Users cannot log in on the side.'));
  git(a.h, a.clone, 'commit', '--quiet', '-am', 'side');
  git(a.h, a.clone, 'checkout', '--quiet', 'main');
  writeFileSync(file, original.replace('Users cannot log in.', 'Users cannot log in on main.'));
  git(a.h, a.clone, 'commit', '--quiet', '-am', 'main');
  assert.notEqual(gitRan(a.h, a.clone, 'merge', '--quiet', 'side').status, 0, 'the merge conflicts');
  const resolved = original.replace('Users cannot log in.', `Users cannot log in; use ${GITHUB_TOKEN}.`);
  writeFileSync(file, resolved);
  git(a.h, a.clone, 'commit', '--quiet', '-am', 'merge side');
  const hit = `backlog/${APP}/fix-login.json:${lineOf(resolved, GITHUB_TOKEN)}`;

  const pushed = gitRan(a.h, a.clone, 'push', 'origin', 'HEAD:main');
  assert.notEqual(pushed.status, 0);
  assert.ok(pushed.stderr.includes(hit), pushed.stderr);
  const synced = needsOperator(await runHere(a, ['store', 'sync']));
  assert.ok(synced.includes(hit), synced);
  assert.ok(!`${pushed.stderr}${synced}`.includes(GITHUB_TOKEN));
  assert.equal(remoteHead(bare), before);
});
