import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileStore } from '../tools/ledger/file-store.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import { freshHome, REPO, snapshot } from './helpers.js';
import { git, home as fixtureHome, ledgerText, noSqlite, repoKeyOf, repository, worktreeOf } from './ledger-core-fixtures.js';

const EXPECT = '/usr/bin/expect';
const skip = existsSync(EXPECT) ? false : `${EXPECT} is missing, and these tests need it to drive the wizard through a terminal`;

const ENTER = '\\r';
const DOWN = '\\033\\[B';
const CTRL_C = '\\003';

// A wait that times out fails the run, so a wizard that hangs fails the test instead of stalling it.
const SCRIPT_HEAD = `
set timeout 30
log_user 1
set stty_init "rows 40 cols 120"
proc wait_for {text} {
  expect {
    -ex $text {}
    timeout { puts stderr "TIMEOUT waiting for: $text"; exit 124 }
    eof { puts stderr "EOF waiting for: $text"; exit 125 }
  }
}
spawn bin/deploy
`;
const SCRIPT_TAIL = `
expect {
  eof {}
  timeout { puts stderr "TIMEOUT waiting for the wizard to exit"; exit 124 }
}
lassign [wait] pid spawn_id os_error status
exit $status
`;

function answer(prompt: string, ...keys: string[]): string {
  return [`wait_for {${prompt}}`, ...keys.map((key) => `send -- "${key}"`)].join('\nsleep 0.2\n');
}

const DEFAULT_SELECTIONS = [
  answer('What do you want to do?', ENTER),
  answer('Which components should deploy install?', ENTER),
  answer('Which agents?', ENTER),
  answer('Which models should the routing rules keep?', ENTER),
];

// The wizard runs `gh extension list`, and gh 2.102 writes $XDG_STATE_HOME/gh/device-id. That file
// is gh's, not deploy's, so it goes outside HOME and the HOME snapshots see only deploy's writes.
const GH_STATE = mkdtempSync(path.join(tmpdir(), 'ledger-gh-state-'));
after(() => rmSync(GH_STATE, { recursive: true, force: true }));

function wizard(home: string, steps: string[]) {
  const result = spawnSync(EXPECT, ['-c', SCRIPT_HEAD + steps.join('\n') + SCRIPT_TAIL], {
    cwd: REPO,
    env: { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'), XDG_STATE_HOME: GH_STATE },
    encoding: 'utf8',
    timeout: 120_000,
  });
  if (result.error) throw result.error;
  return { status: result.status, output: result.stdout + result.stderr };
}

function homeWithOwnTemplate(t: Parameters<typeof freshHome>[0]): { home: string; template: string } {
  const home = freshHome(t);
  const template = path.join(home, '.claude/ledger.template.md');
  writeFileSync(template, 'MY OWN TEMPLATE\n');
  return { home, template };
}

test('asking for each file reads the answer, and n skips the file', { skip }, (t) => {
  const { home, template } = homeWithOwnTemplate(t);
  const { status, output } = wizard(home, [
    ...DEFAULT_SELECTIONS,
    answer('What should deploy do with them?', DOWN, ENTER),
    answer('[y/N]', `n${ENTER}`),
  ]);
  assert.equal(status, 0, output);
  assert.match(output, /skipped  ~\/\.claude\/ledger\.template\.md/);
  assert.ok(!lstatSync(template).isSymbolicLink());
  assert.equal(readFileSync(template, 'utf8'), 'MY OWN TEMPLATE\n');
});

test('asking for each file reads the answer, and y backs the file up and links it', { skip }, (t) => {
  const { home, template } = homeWithOwnTemplate(t);
  const { status, output } = wizard(home, [
    ...DEFAULT_SELECTIONS,
    answer('What should deploy do with them?', DOWN, ENTER),
    answer('[y/N]', `y${ENTER}`),
  ]);
  assert.equal(status, 0, output);
  assert.match(output, /linked   ~\/\.claude\/ledger\.template\.md/);
  assert.equal(readlinkSync(template), path.join(REPO, 'ledger.template.md'));
  const [backup] = readdirSync(path.join(home, '.claude/backups'));
  assert.equal(readFileSync(path.join(home, '.claude/backups', backup, '.claude/ledger.template.md'), 'utf8'), 'MY OWN TEMPLATE\n');
});

test('replacing all files backs them up and links them without asking', { skip }, (t) => {
  const { home, template } = homeWithOwnTemplate(t);
  const { status, output } = wizard(home, [
    ...DEFAULT_SELECTIONS,
    answer('What should deploy do with them?', ENTER),
  ]);
  assert.equal(status, 0, output);
  assert.match(output, /same as: bin\/deploy .*--force/);
  assert.doesNotMatch(output, /\[y\/N\]/);
  assert.equal(readlinkSync(template), path.join(REPO, 'ledger.template.md'));
  const [backup] = readdirSync(path.join(home, '.claude/backups'));
  assert.equal(readFileSync(path.join(home, '.claude/backups', backup, '.claude/ledger.template.md'), 'utf8'), 'MY OWN TEMPLATE\n');
});

test('Ctrl-C exits 1 and leaves HOME as it was', { skip }, (t) => {
  const { home } = homeWithOwnTemplate(t);
  const before = snapshot(home);
  const { status, output } = wizard(home, [
    answer('What do you want to do?', ENTER),
    answer('Which components should deploy install?', ENTER),
    answer('Which agents?', CTRL_C),
  ]);
  assert.equal(status, 1, output);
  assert.match(output, /Nothing was written\./);
  assert.deepEqual(snapshot(home), before);
});

test('cancelling after the preview exits 1 and leaves HOME as it was', { skip }, (t) => {
  const home = freshHome(t);
  const before = snapshot(home);
  const { status, output } = wizard(home, [
    ...DEFAULT_SELECTIONS,
    answer('Apply these changes?', 'n'),
  ]);
  assert.equal(status, 1, output);
  assert.match(output, /DRY RUN -- nothing was written\./);
  assert.match(output, /Nothing was written\./);
  assert.deepEqual(snapshot(home), before);
});

test('cancelling at the choice for files of your own exits 1 and leaves HOME as it was', { skip }, (t) => {
  const { home } = homeWithOwnTemplate(t);
  const before = snapshot(home);
  const { status, output } = wizard(home, [
    ...DEFAULT_SELECTIONS,
    answer('What should deploy do with them?', DOWN, DOWN, ENTER),
  ]);
  assert.equal(status, 1, output);
  assert.match(output, /REPLACE  ~\/\.claude\/ledger\.template\.md/);
  assert.match(output, /Nothing was written\./);
  assert.deepEqual(snapshot(home), before);
});

test('a deploy that fails after the preview reports the error and its status', { skip }, (t) => {
  const home = freshHome(t);
  const gitConfigDir = path.join(home, '.config/git');
  mkdirSync(gitConfigDir, { recursive: true });
  chmodSync(gitConfigDir, 0o555);
  // After hooks run in registration order, so freshHome's cleanup may already have removed it.
  t.after(() => existsSync(gitConfigDir) && chmodSync(gitConfigDir, 0o755));
  const { status, output } = wizard(home, [
    ...DEFAULT_SELECTIONS,
    answer('Apply these changes?', ENTER),
  ]);
  assert.equal(status, 1, output);
  assert.match(output, /EACCES: permission denied, mkdir '.*\/\.config\/git\/hooks'/);
  assert.match(output, /Deploy exited with status 1\./);
  assert.match(output, /└(?:\u001b\[\d+m)*  Deploy exited with status 1\./, 'the outro closes the frame');
});

test('a preview that throws is reported, and the wizard says nothing was written', { skip }, (t) => {
  const home = freshHome(t);
  writeFileSync(path.join(home, '.claude/backups'), 'a file where revert expects a directory\n');
  const { status, output } = wizard(home, [answer('What do you want to do?', DOWN, DOWN, ENTER)]);
  assert.equal(status, 1, output);
  assert.match(output, /ENOTDIR/);
  assert.match(output, /Nothing was written\./);
});

/**
 * A HOME whose old task list names the .claude/ledger.md of a linked worktree of ~/repos/app, from before active records, and
 * with `markdown` a backlog ledger kept as Markdown, from before task records.
 */
function homeWithUnmovedLedger(t: Parameters<typeof freshHome>[0], markdown = false): { home: string; app: string; file: string; markdownFile: string } {
  const home = fixtureHome(t);
  const app = repository(home, path.join(home, 'repos/app'));
  const folder = worktreeOf(app, 'task');
  git(home, app, 'worktree', 'add', '--quiet', '-b', 'me/task', folder);
  mkdirSync(path.join(folder, '.claude'));
  const file = path.join(folder, '.claude/ledger.md');
  writeFileSync(file, ledgerText({ slug: 'task' }));
  const entry = { repo: repoKeyOf(app), slug: 'task', path: file, branch: 'me/task', status: 'active', main: app, created: '2026-10-01T00:00:00.000Z', updated: '2026-10-01T00:00:00.000Z' };
  writeFileSync(path.join(home, '.claude/ledgers.json'), JSON.stringify([entry]));
  const backlog = fileStore(ledgerPaths(home)).backlog.repoLocation(repoKeyOf(app));
  const markdownFile = path.join(backlog, 'stray.md');
  if (markdown) {
    mkdirSync(backlog, { recursive: true });
    writeFileSync(markdownFile, ledgerText({ slug: 'stray', main: app }));
  }
  return { home, app, file, markdownFile };
}

const MIGRATE = answer('What do you want to do?', DOWN, ENTER);
/** The Migrate screen asks "What do you want to do?" as the first screen does, so the wait is for an option of its own. */
const MIGRATE_CHOICE = 'Switch the store type';
const settings = (home: string): string => path.join(home, '.claude/ledger-settings.json');

test('after a deploy, the wizard moves the .claude/ledger.md files without asking, and asks nothing when no other move is pending', { skip }, (t) => {
  const { home, file } = homeWithUnmovedLedger(t);
  const { status, output } = wizard(home, [...DEFAULT_SELECTIONS, answer('Apply these changes?', ENTER)]);
  assert.equal(status, 0, output);
  assert.match(output, /ledgers +moved .* to active app task/);
  assert.doesNotMatch(output, /Run these moves now\?/);
  assert.equal(existsSync(file), false);
});

test('after a deploy, the wizard lists the other pending moves and yes runs them', { skip }, (t) => {
  const { home, file, markdownFile } = homeWithUnmovedLedger(t, true);
  const { status, output } = wizard(home, [
    ...DEFAULT_SELECTIONS,
    answer('Apply these changes?', ENTER),
    answer('Run these moves now?', ENTER),
  ]);
  assert.equal(status, 0, output);
  assert.match(output, /Markdown backlog app stray → task record/);
  assert.match(output, /ledgers +converted backlog app stray/);
  assert.equal(existsSync(file), false);
  assert.equal(existsSync(markdownFile), false);
});

test('after a deploy, yes runs the other moves and says a task needs a person, not that a move failed, when one is left', { skip }, (t) => {
  const { home, markdownFile } = homeWithUnmovedLedger(t, true);
  const gone = path.join(home, 'repos/gone/gone');
  mkdirSync(path.dirname(gone), { recursive: true });
  fileStore(ledgerPaths(home)).backlog.write('gone', 'later', ledgerText({ slug: 'later', main: gone }));
  const { status, output } = wizard(home, [
    ...DEFAULT_SELECTIONS,
    answer('Apply these changes?', ENTER),
    answer('Run these moves now?', ENTER),
  ]);
  assert.equal(status, 0, output);
  assert.equal(existsSync(markdownFile), false);
  assert.match(output, /Deployed\. A task needs you; see above\./);
  assert.doesNotMatch(output, /A move failed/);
});

test('after a deploy, no leaves the other pending moves as they are and names deploy --migrate', { skip }, (t) => {
  const { home, file, markdownFile } = homeWithUnmovedLedger(t, true);
  const { status, output } = wizard(home, [
    ...DEFAULT_SELECTIONS,
    answer('Apply these changes?', ENTER),
    answer('Run these moves now?', 'n'),
  ]);
  assert.equal(status, 0, output);
  assert.doesNotMatch(output, /ledgers +converted/);
  assert.match(output, /deploy --migrate to move them\./);
  assert.equal(existsSync(file), false);
  assert.ok(existsSync(markdownFile));
});

test('Migrate lists the pending moves and runs them, without deploying files', { skip }, (t) => {
  const { home, file } = homeWithUnmovedLedger(t);
  const { status, output } = wizard(home, [MIGRATE, answer(MIGRATE_CHOICE, ENTER)]);
  assert.equal(status, 0, output);
  assert.match(output, /Run the pending moves/);
  assert.doesNotMatch(output, /What should migrate do\?/);
  assert.match(output, /ledgers +moved .* to active app task/);
  assert.equal(existsSync(file), false);
  assert.equal(existsSync(path.join(home, '.local/bin/ledger')), false);
});

test('Migrate that runs the moves but leaves a task that needs a person exits 6 and says so', { skip }, (t) => {
  const { home, file } = homeWithUnmovedLedger(t);
  const gone = path.join(home, 'repos/gone/gone');
  mkdirSync(path.dirname(gone), { recursive: true });
  fileStore(ledgerPaths(home)).backlog.write('gone', 'later', ledgerText({ slug: 'later', main: gone }));
  const { status, output } = wizard(home, [MIGRATE, answer(MIGRATE_CHOICE, ENTER)]);
  assert.equal(status, 6, output);
  assert.match(output, /ledgers +moved .* to active app task/);
  assert.match(output, /A task needs you; see above\./);
  assert.doesNotMatch(output, /A move failed/);
  assert.equal(existsSync(file), false);
});

test('Migrate with nothing to move offers only the store switch, and a store switch whose preview fails changes nothing', { skip }, (t) => {
  const home = freshHome(t);
  const before = snapshot(home);
  const { status, output } = wizard(home, [
    MIGRATE,
    answer('Nothing to move.'),
    answer(MIGRATE_CHOICE, ENTER),
    answer('Which store should they move to?', DOWN, ENTER),
  ]);
  assert.notEqual(status, 0, output);
  assert.doesNotMatch(output, /Run the pending moves/);
  assert.match(output, /Git storage is not set up/);
  assert.doesNotMatch(output, /Move the ledgers to/);
  assert.deepEqual(snapshot(home), before);
});

test('Migrate whose check fails shows only the warning, and still offers the store switch and Cancel', { skip }, (t) => {
  const home = freshHome(t);
  writeFileSync(settings(home), '{ not json');
  const { status, output } = wizard(home, [MIGRATE, answer(MIGRATE_CHOICE, DOWN, ENTER)]);
  assert.equal(status, 1, output);
  assert.match(output, /Could not check for stored task data to move: .*not valid JSON/);
  assert.doesNotMatch(output, /Nothing to move\./);
  assert.doesNotMatch(output, /Run the pending moves/);
  assert.match(output, /Cancel/);
  assert.match(output, /Nothing was written\./);
});

test('a store switch shows what the move would copy, and no leaves the store as it is', { skip: skip || noSqlite }, (t) => {
  const home = freshHome(t);
  const before = snapshot(home);
  const { status, output } = wizard(home, [
    MIGRATE,
    answer(MIGRATE_CHOICE, ENTER),
    answer('Which store should they move to?', ENTER),
    answer('Move the ledgers to SQLite?', 'n'),
  ]);
  assert.equal(status, 1, output);
  assert.match(output, /would switch "storage" from "file" to "sqlite"/);
  assert.deepEqual(snapshot(home), before);
});

test('a store switch that is confirmed moves the ledgers and sets the storage', { skip: skip || noSqlite }, (t) => {
  const home = freshHome(t);
  const { status, output } = wizard(home, [
    MIGRATE,
    answer(MIGRATE_CHOICE, ENTER),
    answer('Which store should they move to?', ENTER),
    answer('Move the ledgers to SQLite?', ENTER),
  ]);
  assert.equal(status, 0, output);
  assert.deepEqual(JSON.parse(readFileSync(settings(home), 'utf8')), { storage: 'sqlite' });
});

test('after a deploy, the wizard shows the tasks that stay, with why, and asks nothing when none can move', { skip }, (t) => {
  const { home, app } = homeWithUnmovedLedger(t);
  const stuck = worktreeOf(app, 'stuck');
  git(home, app, 'worktree', 'add', '--quiet', '-b', 'me/stuck', stuck);
  mkdirSync(path.join(stuck, '.claude'));
  writeFileSync(path.join(stuck, '.claude/ledger.md'), '## Goal\nA ledger whose heading names no slug.\n');
  const { status, output } = wizard(home, [...DEFAULT_SELECTIONS, answer('Apply these changes?', ENTER)]);
  assert.equal(status, 0, output);
  assert.match(output, /Left for you to move/);
  assert.match(output, / stays: its heading/);
  assert.doesNotMatch(output, /Run these moves now\?/);
});

test('after a deploy, the wizard shows no moves when only finished tasks of a gone repo stay under its folder name', { skip }, (t) => {
  const home = fixtureHome(t);
  mkdirSync(path.join(home, 'repos'));
  fileStore(ledgerPaths(home)).archive.write('gone', '2026-10-12-keychain-keys', ledgerText({ slug: 'keychain-keys', main: path.join(home, 'repos/gone') }));
  const { status, output } = wizard(home, [...DEFAULT_SELECTIONS, answer('Apply these changes?', ENTER)]);
  assert.equal(status, 0, output);
  assert.doesNotMatch(output, /Left for you to move|Stored task data to move|keychain-keys/);
});

test('after a deploy, yes runs the other moves and names no finished task of a gone repo', { skip }, (t) => {
  const { home, markdownFile } = homeWithUnmovedLedger(t, true);
  fileStore(ledgerPaths(home)).archive.write('gone', '2026-10-12-keychain-keys', ledgerText({ slug: 'keychain-keys', main: path.join(home, 'repos/gone') }));
  const { status, output } = wizard(home, [
    ...DEFAULT_SELECTIONS,
    answer('Apply these changes?', ENTER),
    answer('Run these moves now?', ENTER),
  ]);
  assert.equal(status, 0, output);
  assert.equal(existsSync(markdownFile), false);
  assert.doesNotMatch(output, /keychain-keys|finished task/);
});
