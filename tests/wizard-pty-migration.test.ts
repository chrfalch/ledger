import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileStore } from '../tools/ledger/file-store.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import { freshHome, snapshot } from './helpers.js';
import { git, home as fixtureHome, ledgerText, noSqlite, worktreeOf } from './ledger-core-fixtures.js';
import { skip, ENTER, DOWN, answer, DEFAULT_SELECTIONS, wizard, homeWithUnmovedLedger } from './wizard-pty-shared.js';

const MIGRATE = answer('What do you want to do?', DOWN, ENTER);

/** The Migrate screen asks "What do you want to do?" as the first screen does, so the wait is for an option of its own. */
const MIGRATE_CHOICE = 'Switch the store type';

const settings = (home: string): string => path.join(home, '.claude/ledger-settings.json');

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
