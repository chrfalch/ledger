import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { freshHome, REPO, snapshot } from './helpers.js';
import { skip, ENTER, DOWN, answer, DEFAULT_SELECTIONS, wizard } from './wizard-pty-shared.js';

const CTRL_C = '\\003';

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
