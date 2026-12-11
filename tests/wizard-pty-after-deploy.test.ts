import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileStore } from '../tools/ledger/file-store.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import { ledgerText } from './ledger-core-fixtures.js';
import { skip, ENTER, answer, DEFAULT_SELECTIONS, wizard, homeWithUnmovedLedger } from './wizard-pty-shared.js';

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
