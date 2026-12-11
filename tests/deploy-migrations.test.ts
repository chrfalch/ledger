import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileStore } from '../tools/ledger/file-store.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import { deployHereWith, deployHereWithoutClaude } from './deploy-here.js';
import { freshHome, REPO, runWithoutClaude, snapshot } from './helpers.js';
import { git, home as fixtureHome, ledgerText, repoKeyOf, repository, worktreeOf } from './ledger-core-fixtures.js';

/** A HOME whose old task list names the .claude/ledger.md of a linked worktree of ~/repos/app, from before active records. */
function homeWithUnmovedLedger(t: TestContext, markdown = ledgerText({ slug: 'task' })) {
  const home = fixtureHome(t);
  const app = repository(home, path.join(home, 'repos/app'));
  const folder = worktreeOf(app, 'task');
  git(home, app, 'worktree', 'add', '--quiet', '-b', 'me/task', folder);
  mkdirSync(path.join(folder, '.claude'));
  const file = path.join(folder, '.claude/ledger.md');
  writeFileSync(file, markdown);
  const entry = { repo: 'x', slug: 'task', path: file, branch: 'me/task', status: 'active', main: app, created: '2026-10-01T00:00:00.000Z', updated: '2026-10-01T00:00:00.000Z' };
  writeFileSync(path.join(home, '.claude/ledgers.json'), JSON.stringify([entry]));
  return { home, file, folder, app };
}

test('deploy moves each .claude/ledger.md into the ledger store once, and prints what moved', (t) => {
  const { home, file, folder } = homeWithUnmovedLedger(t);

  const deployed = deployHereWithoutClaude(home, '--no-codex');

  assert.equal(deployed.status, 0, deployed.stderr);
  assert.match(deployed.stdout, /^ledgers +moved .*\.claude\/ledger\.md to active app task/m);
  assert.equal(existsSync(file), false);
  assert.ok(fileStore(ledgerPaths(home)).active.byWorktree(folder), 'no active record names the worktree');
});

test('deploy --dry-run moves no .claude/ledger.md', (t) => {
  const { home, file } = homeWithUnmovedLedger(t);

  const deployed = deployHereWithoutClaude(home, '--dry-run', '--no-codex');

  assert.equal(deployed.status, 0, deployed.stderr);
  assert.ok(existsSync(file));
});

test('a deploy whose move of the ledgers leaves one says so, names the command to run again, and still exits 0', (t) => {
  const { home, file } = homeWithUnmovedLedger(t, '## Goal\nA ledger whose heading names no slug.\n');

  const deployed = deployHereWithoutClaude(home, '--no-codex');

  assert.equal(deployed.status, 0, deployed.stderr);
  assert.match(deployed.stdout, /^ledgers +left .*its heading names no task slug/m);
  assert.match(deployed.stdout, /ledger store migrate --active/);
  assert.ok(existsSync(file));
});

/** Adds a backlog ledger kept as Markdown, from before task records, to the store of `home`, for the repo at `app`. */
function addMarkdownBacklogLedger(home: string, app: string): string {
  const location = fileStore(ledgerPaths(home)).backlog.repoLocation(repoKeyOf(app));
  mkdirSync(location, { recursive: true });
  const file = path.join(location, 'stray.md');
  writeFileSync(file, ledgerText({ slug: 'stray', main: app }));
  return file;
}

test('--migrate runs each pending move, prints what moved, and deploys no files', (t) => {
  const { home, file, folder, app } = homeWithUnmovedLedger(t);
  const markdown = addMarkdownBacklogLedger(home, app);

  const migrated = deployHereWithoutClaude(home, '--migrate');

  assert.equal(migrated.status, 0, migrated.stderr);
  assert.match(migrated.stdout, /^ledgers +moved .*\.claude\/ledger\.md to active app task/m);
  assert.match(migrated.stdout, /^ledgers +converted backlog .* stray/m);
  assert.equal(existsSync(file), false);
  assert.equal(existsSync(markdown), false);
  assert.ok(fileStore(ledgerPaths(home)).active.byWorktree(folder), 'no active record names the worktree');
  assert.equal(existsSync(path.join(home, '.local/bin/ledger')), false);
  assert.equal(existsSync(path.join(home, '.claude/.ledger-manifest')), false);
});

test('--migrate --dry-run prints the pending moves and changes nothing', (t) => {
  const { home, file } = homeWithUnmovedLedger(t);
  const before = snapshot(home);

  const migrated = deployHereWithoutClaude(home, '--migrate', '--dry-run');

  assert.equal(migrated.status, 0, migrated.stderr);
  assert.ok(migrated.stdout.split('\n').some((line) => line.includes(`${file} → active app task`)), migrated.stdout);
  assert.doesNotMatch(migrated.stdout, /^ledgers +moved/m);
  assert.deepEqual(snapshot(home), before);
});

test('--migrate moves every task it can, names each task that stays and why, exits 6 as the move left one for a person, and never runs a move with nothing it can do', (t) => {
  const { home, app, file } = homeWithUnmovedLedger(t);
  const stuck = worktreeOf(app, 'stuck');
  git(home, app, 'worktree', 'add', '--quiet', '-b', 'me/stuck', stuck);
  mkdirSync(path.join(stuck, '.claude'));
  writeFileSync(path.join(stuck, '.claude/ledger.md'), '## Goal\nA ledger whose heading names no slug.\n');

  const migrated = deployHereWithoutClaude(home, '--migrate');

  assert.equal(migrated.status, 6, migrated.stdout);
  assert.equal(existsSync(file), false);
  assert.match(migrated.stdout, /^ledgers +moved .* to active app task/m);
  assert.match(migrated.stdout, /^moves +active +.*stuck.* stays: its heading names no task slug/m);
  assert.doesNotMatch(migrated.stdout, /Convert (repo keys|backlog and archive)/);
});

/**
 * A HOME with three finished tasks under folder names whose repo is gone or unknown, as a second machine has them: notes
 * with no ledger, a ledger whose main is `.`, and one whose main is gone and carries a note. With `stuck`, also a backlog
 * ledger whose main is gone, which needs a person; with `movable`, also a backlog ledger of the live repo ~/repos/app.
 */
function homeWithFinishedLeftovers(t: TestContext, { stuck = false, movable = false } = {}) {
  const home = fixtureHome(t);
  const store = fileStore(ledgerPaths(home));
  const notes = store.archive.evidenceLocation('expo', '2026-10-14-core-only-evidence');
  mkdirSync(notes, { recursive: true });
  writeFileSync(path.join(notes, 'red.txt'), 'failing\n');
  store.archive.write('jev-sim-controller', '2026-10-12-keychain-keys', ledgerText({ slug: 'keychain-keys', main: '.' }));
  const gone = path.join(home, 'repos/react-native-netinfo/react-native-netinfo');
  mkdirSync(path.dirname(gone), { recursive: true });
  store.archive.write('react-native-netinfo', '2026-10-28-spm-package', ledgerText({ slug: 'spm-package', main: `${gone} (lib fork clone; ledger moved here 2026-10-27, operator option 1)` }));
  if (stuck) store.backlog.write('react-native-netinfo', 'later', ledgerText({ slug: 'later', main: gone }));
  if (movable) store.backlog.write('app', 'next', ledgerText({ slug: 'next', main: repository(home, path.join(home, 'repos/app')) }));
  return { home, gone };
}

const FINISHED = ['2026-10-14-core-only-evidence', '2026-10-12-keychain-keys', '2026-10-28-spm-package'];

const finishedLines = (gone: string): string[] => [
  'moves    3 finished tasks stay under their old repo folder name, as that folder is gone or unknown. Nothing to do: they stay readable in the archive.',
  'moves    expo/2026-10-14-core-only-evidence: notes of a finished task whose ledger is not in the store',
  'moves    jev-sim-controller/2026-10-12-keychain-keys: its saved main checkout "." is a relative path, so its repo folder cannot be recovered',
  `moves    react-native-netinfo/2026-10-28-spm-package: its repo folder ${gone} is gone`,
];

for (const dry of [false, true]) {
  test(`--migrate${dry ? ' --dry-run' : ''} names the finished tasks that stay under a gone folder name as nothing to do, and exits 0`, (t) => {
    const { home, gone } = homeWithFinishedLeftovers(t);

    const migrated = deployHereWithoutClaude(home, '--migrate', ...(dry ? ['--dry-run'] : []));

    assert.equal(migrated.status, 0, migrated.stdout);
    assert.deepEqual(migrated.stdout.trimEnd().split('\n'), finishedLines(gone));
  });
}

test('--migrate names the tasks that need a person apart from the finished tasks that stay, and exits 6 as it can move none', (t) => {
  const { home, gone } = homeWithFinishedLeftovers(t, { stuck: true });

  const migrated = deployHereWithoutClaude(home, '--migrate');

  assert.equal(migrated.status, 6, migrated.stdout);
  assert.deepEqual(migrated.stdout.trimEnd().split('\n'), [
    'moves    1 task needs a person to move it:',
    `moves    repo-ids backlog react-native-netinfo/later stays: its repo folder ${gone} is gone`,
    ...finishedLines(gone),
    'Nothing deploy can move: each task above stays for the reason it names.',
  ]);
});

test('--migrate --dry-run names the tasks that need a person and exits 0, as it moves nothing anyway', (t) => {
  const { home } = homeWithFinishedLeftovers(t, { stuck: true });

  const migrated = deployHereWithoutClaude(home, '--migrate', '--dry-run');

  assert.equal(migrated.status, 0, migrated.stdout);
  assert.match(migrated.stdout, /^moves {4}1 task needs a person to move it:$/m);
});

test('--migrate that moves a task names each task that stays once, under one line for the finished ones, and exits 6 as one still needs a person', (t) => {
  const { home } = homeWithFinishedLeftovers(t, { movable: true, stuck: true });

  const migrated = deployHereWithoutClaude(home, '--migrate');

  assert.equal(migrated.status, 6, migrated.stdout);
  const lines = migrated.stdout.split('\n');
  assert.match(migrated.stdout, /^ledgers +moved backlog app\/next to /m);
  for (const name of [...FINISHED, 'react-native-netinfo/later']) assert.equal(lines.filter((line) => line.includes(name)).length, 1, `${name}:\n${migrated.stdout}`);
  assert.equal(lines.filter((line) => /\d+ finished tasks? /.test(line)).length, 1, migrated.stdout);
});

test('runMoves, as the wizard runs it, exits 6 as --migrate does when a task its last check names still needs a person', (t) => {
  const { home } = homeWithFinishedLeftovers(t, { movable: true, stuck: true });
  const deployModule = JSON.stringify(path.join(REPO, 'tools/deploy.ts'));

  const ran = runWithoutClaude(home, [process.execPath, '--import', 'tsx', '--input-type=module', '-e', `const { runMoves } = await import(${deployModule}); process.exitCode = runMoves(process.env.HOME);`]);

  assert.equal(ran.status, 6, ran.stdout + ran.stderr);
  assert.match(ran.stdout, /^ledgers +moved backlog app\/next to /m);
});

test('--migrate words its leftovers as ledger store migrate --pending does', (t) => {
  const { home } = homeWithFinishedLeftovers(t, { stuck: true });

  const pending = runWithoutClaude(home, [path.join(REPO, 'bin/ledger')], 'store', 'migrate', '--pending');
  const migrated = deployHereWithoutClaude(home, '--migrate', '--dry-run');

  assert.equal(pending.status, 0, pending.stderr);
  const unindented = (lines: string[]): string[] => lines.filter((line) => !line.startsWith(' '));
  assert.deepEqual(
    unindented(migrated.stdout.trimEnd().split('\n').filter((line) => /^moves +\d/.test(line)).map((line) => line.replace(/^moves +/, ''))),
    unindented(pending.stdout.trimEnd().split('\n')),
  );
  assert.deepEqual(
    migrated.stdout.split('\n').filter((line) => FINISHED.some((name) => line.includes(name))).map((line) => line.replace(/^moves +/, '')),
    pending.stdout.split('\n').filter((line) => FINISHED.some((name) => line.includes(name))).map((line) => line.trim()),
  );
});

for (const dry of [false, true]) {
  test(`plain deploy${dry ? ' --dry-run' : ''} prints nothing for finished tasks that stay under a gone folder name`, (t) => {
    const { home } = homeWithFinishedLeftovers(t);

    const deployed = deployHereWithoutClaude(home, '--no-codex', ...(dry ? ['--dry-run'] : []));

    assert.equal(deployed.status, 0, deployed.stderr);
    assert.doesNotMatch(deployed.stdout, /^moves /m);
    assert.doesNotMatch(deployed.stdout, /keychain-keys|spm-package|core-only-evidence/);
  });
}

/**
 * Runs deploy --migrate against a stub bin/ledger: --pending lists one records move, and the move exits `status`. After
 * the move, --pending lists nothing, unless `sticky`; with `once`, it lists nothing after its first answer. With
 * `spawned`, deploy runs as a process of its own.
 */
function migrateWithStubLedger(t: TestContext, status: number, { sticky = false, once = false, spawned = false } = {}) {
  const repo = mkdtempSync(path.join(tmpdir(), 'ledger-stub-repo-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  mkdirSync(path.join(repo, 'bin'));
  const move = { kind: 'records', from: 'Markdown backlog app stray', to: 'task record', auto: true };
  writeFileSync(path.join(repo, 'bin/pending.json'), JSON.stringify({ moves: [move] }));
  writeFileSync(path.join(repo, 'bin/status'), String(status));
  if (sticky) writeFileSync(path.join(repo, 'bin/sticky'), '');
  if (once) writeFileSync(path.join(repo, 'bin/once'), '');
  const nothing = `echo '{"moves":[]}' > "$here/pending.json"`;
  writeFileSync(
    path.join(repo, 'bin/ledger'),
    [
      '#!/bin/sh',
      'here=$(dirname "$0")',
      'case "$*" in',
      `  *--pending*) cat "$here/pending.json"; if [ -e "$here/once" ]; then ${nothing}; fi ;;`,
      `  *) echo "ran $*"; if [ ! -e "$here/sticky" ]; then ${nothing}; fi; exit "$(cat "$here/status")" ;;`,
      'esac',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  const ran = deployMigrate(t, repo, spawned);
  return { ...ran, moved: /^ledgers +ran store migrate --records$/m.test(ran.stdout) };
}

/**
 * Runs deploy --migrate with the bin/ledger of `repo`. In this process deploy is given that ledger; `spawned`, deploy
 * finds it itself through DEPLOY_REPO, as bin/deploy sets it.
 */
function deployMigrate(t: TestContext, repo: string, spawned = false) {
  if (!spawned) {
    const ledger = (home: string, args: string[]) => spawnSync(path.join(repo, 'bin/ledger'), args, { cwd: home, encoding: 'utf8' });
    return deployHereWith(freshHome(t), { ledger }, '--migrate');
  }
  const deployModule = JSON.stringify(path.join(REPO, 'tools/deploy.ts'));
  return spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `const { main } = await import(${deployModule}); main(['--migrate']);`], {
    cwd: REPO,
    env: { ...process.env, HOME: freshHome(t), DEPLOY_REPO: repo },
    encoding: 'utf8',
  });
}

/** What `ledger store migrate --pending --json` prints, and the code it exits with. */
type Check = { status: number; stdout: string };

const refusal = (status: number): Check => ({ status, stdout: JSON.stringify({ ok: false, error: 'the check stopped', ...(status === 6 ? { needsOperator: true } : {}) }) });

/**
 * A stub bin/ledger for deploy --migrate: --pending lists a move of each kind in `pending` that has not run, or answers
 * `check` when it is set; each move exits with its kind's status in `exits`, 0 by default, and from then on --pending
 * answers `checkAfterMove` when that is set. Gives deploy's run and the kinds whose move it ran, in order.
 */
function migrateWithScriptedLedger(t: TestContext, script: { pending: string[]; exits?: Record<string, number>; check?: Check; checkAfterMove?: Check }) {
  const repo = mkdtempSync(path.join(tmpdir(), 'ledger-stub-repo-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  mkdirSync(path.join(repo, 'bin'));
  writeFileSync(path.join(repo, 'bin/script.json'), JSON.stringify({ exits: {}, ...script }));
  writeFileSync(
    path.join(repo, 'bin/stub.cjs'),
    [
      "const fs = require('node:fs');",
      "const file = require('node:path').join(__dirname, 'script.json');",
      "const script = JSON.parse(fs.readFileSync(file, 'utf8'));",
      'const args = process.argv.slice(2);',
      "if (args.includes('--pending')) {",
      "  const check = script.check ?? { status: 0, stdout: JSON.stringify({ moves: script.pending.map((kind) => ({ kind, from: `${kind} task`, to: 'its new place', auto: true })) }) };",
      '  process.stdout.write(check.stdout);',
      '  process.exitCode = check.status;',
      '} else {',
      '  const kind = args[args.length - 1].slice(2);',
      "  console.log(`ran ${args.join(' ')}`);",
      '  script.pending = script.pending.filter((each) => each !== kind);',
      '  if (script.checkAfterMove) script.check = script.checkAfterMove;',
      '  fs.writeFileSync(file, JSON.stringify(script));',
      '  process.exitCode = script.exits[kind] ?? 0;',
      '}',
      '',
    ].join('\n'),
  );
  writeFileSync(path.join(repo, 'bin/ledger'), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$(dirname "$0")/stub.cjs" "$@"\n`, { mode: 0o755 });
  const ran = deployMigrate(t, repo);
  return { ...ran, moved: [...ran.stdout.matchAll(/^ledgers +ran store migrate --(\S+)$/gm)].map(([, kind]) => kind) };
}

test('--migrate exits 0 when a move exits 1 and leaves nothing it could move', (t) => {
  // Spawned, so that it also shows deploy runs the bin/ledger of the repo DEPLOY_REPO names.
  const ran = migrateWithStubLedger(t, 1, { spawned: true });
  assert.equal(ran.status, 0, ran.stdout);
  assert.ok(ran.moved, ran.stdout);
});

test('--migrate exits 1 when a move exits above 1, and says so', (t) => {
  const ran = migrateWithStubLedger(t, 2);
  assert.equal(ran.status, 1, ran.stdout);
  assert.ok(ran.moved, ran.stdout);
  assert.match(ran.stdout, /ledger store migrate --records exited 2/);
});

test('--migrate exits 6 when a move exits 6, as a task it left needs a person, and calls no move failed', (t) => {
  const ran = migrateWithStubLedger(t, 6);
  assert.equal(ran.status, 6, ran.stdout);
  assert.ok(ran.moved, ran.stdout);
  assert.doesNotMatch(ran.stdout, /exited 6/);
});

test('--migrate exits 6, and runs no move, when the check for moves exits 6, as a person must act first', (t) => {
  const ran = migrateWithScriptedLedger(t, { pending: ['records'], check: refusal(6) });
  assert.equal(ran.status, 6, ran.stdout);
  assert.deepEqual(ran.moved, []);
  assert.match(ran.stdout, /could not check for moves: the check stopped/);
});

test('--migrate exits 1, not 0, when the check for moves fails another way or exits 0 with no list', (t) => {
  for (const check of [refusal(1), refusal(2), { status: 0, stdout: 'no JSON' }]) {
    const ran = migrateWithScriptedLedger(t, { pending: ['records'], check });
    assert.equal(ran.status, 1, `${JSON.stringify(check)}\n${ran.stdout}`);
    assert.deepEqual(ran.moved, []);
  }
});

test('--migrate exits 6 when a move exits 6 and a check after it fails, before the next kind or at the end', (t) => {
  for (const kind of ['repo-ids', 'records']) {
    const ran = migrateWithScriptedLedger(t, { pending: [kind], exits: { [kind]: 6 }, checkAfterMove: refusal(1) });
    assert.equal(ran.status, 6, `${kind}\n${ran.stdout}`);
    assert.deepEqual(ran.moved, [kind]);
    assert.match(ran.stdout, /could not check for moves: the check stopped/);
  }
});

test('--migrate exits 6 when one move exits 6 and another breaks, in either order, and names the one that broke', (t) => {
  for (const exits of [{ 'repo-ids': 6, records: 2 }, { 'repo-ids': 2, records: 6 }]) {
    const ran = migrateWithScriptedLedger(t, { pending: ['repo-ids', 'records'], exits });
    assert.equal(ran.status, 6, `${JSON.stringify(exits)}\n${ran.stdout}`);
    assert.deepEqual(ran.moved, ['repo-ids', 'records']);
    assert.match(ran.stdout, new RegExp(`ledger store migrate --${exits['repo-ids'] === 2 ? 'repo-ids' : 'records'} exited 2`));
  }
});

test('--migrate exits 1 when a move it ran is still to do after the run', (t) => {
  const ran = migrateWithStubLedger(t, 0, { sticky: true });
  assert.equal(ran.status, 1, ran.stdout);
  assert.ok(ran.moved, ran.stdout);
  assert.match(ran.stdout, /^moves +records +Markdown backlog app stray → task record$/m);
});

test('--migrate checks again before each kind, and runs no move the fresh check no longer lists', (t) => {
  const ran = migrateWithStubLedger(t, 0, { once: true });
  assert.equal(ran.status, 0, ran.stdout);
  assert.ok(!ran.moved, ran.stdout);
});

test('plain deploy moves the .claude/ledger.md files, then names the other pending moves and how to run them', (t) => {
  const { home, file, app } = homeWithUnmovedLedger(t);
  const markdown = addMarkdownBacklogLedger(home, app);

  const deployed = deployHereWithoutClaude(home, '--no-codex');

  assert.equal(deployed.status, 0, deployed.stderr);
  assert.equal(existsSync(file), false);
  assert.ok(existsSync(markdown), 'deploy converted the Markdown ledger without being asked');
  assert.ok(deployed.stdout.split('\n').some((line) => line.includes('Markdown backlog app stray → task record')), deployed.stdout);
  assert.doesNotMatch(deployed.stdout, /\.claude\/ledger\.md → /);
  assert.match(deployed.stdout, /deploy --migrate to move them\./);
});

test('plain deploy with no other pending moves gives no --migrate hint', (t) => {
  const { home } = homeWithUnmovedLedger(t);
  const deployed = deployHereWithoutClaude(home, '--no-codex');
  assert.equal(deployed.status, 0, deployed.stderr);
  assert.doesNotMatch(deployed.stdout, /--migrate/);
});

test('deploy --dry-run lists the moves still to do', (t) => {
  const { home, file } = homeWithUnmovedLedger(t);

  const deployed = deployHereWithoutClaude(home, '--dry-run', '--no-codex');

  assert.equal(deployed.status, 0, deployed.stderr);
  assert.match(deployed.stdout, /^moves +still to do:$/m);
  assert.ok(deployed.stdout.split('\n').some((line) => line.includes(`${file} → active app task`)), deployed.stdout);
});
