import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { git } from './ledger-core-fixtures.js';
import { APP, ledgerOkHere, plainClone, pushFrom, remoteFiles, remoteHead, remoteLedger, runHere } from './ledger-git-fixtures.js';
import { parentAndChild, backlogKid, archivedKid, cascadeAndSyncOnA, assertSyncedWithoutKid, assertAborted, assertKeepDeletion, backlogMarkdown, asMarkdown } from './ledger-git-sync-rebase-shared.js';

test('ledger store sync stops when another machine discarded a revived backlog ledger edited here, though an archive copy it revived exists', async (t) => {
  const { a, b, bare } = await parentAndChild(t);
  await ledgerOkHere(a, 'task', 'retire', 'kid');
  await ledgerOkHere(a, 'task', 'new', 'kid', '--revive', '--goal', 'Again.');
  await ledgerOkHere(a, 'store', 'sync');
  await ledgerOkHere(b, 'store', 'sync');
  await ledgerOkHere(b, 'task', 'discard', 'kid');
  await ledgerOkHere(b, 'store', 'sync');
  const pushed = remoteHead(bare);
  await ledgerOkHere(a, 'notes', 'note', 'Worth keeping.', '--task', 'kid');
  const head = git(a.h, a.clone, 'rev-parse', 'HEAD');

  const output = assertAborted(a, await runHere(a, ['store', 'sync']), pushed, head, backlogKid);

  assertKeepDeletion(output, /Worth keeping\./);
});

test('ledger store sync drops an edit to a revived backlog ledger that another machine retired again', async (t) => {
  const { a, b, bare } = await parentAndChild(t);
  await ledgerOkHere(a, 'task', 'retire', 'kid');
  await ledgerOkHere(a, 'task', 'new', 'kid', '--revive', '--goal', 'Again.');
  await ledgerOkHere(a, 'store', 'sync');
  await ledgerOkHere(b, 'store', 'sync');
  await ledgerOkHere(b, 'task', 'retire', 'kid');
  await ledgerOkHere(b, 'store', 'sync');
  await ledgerOkHere(a, 'notes', 'note', 'Worth keeping.', '--task', 'kid');

  const ran = await runHere(a, ['store', 'sync']);

  assert.equal(ran.status, 0, `the sync failed; stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  assert.equal(git(a.h, a.clone, 'rev-parse', 'HEAD'), remoteHead(bare));
  assert.equal(existsSync(path.join(a.clone, backlogKid)), false, 'the stale backlog kid is still in the clone of A');
  assert.ok(!remoteFiles(bare).includes(backlogKid), 'the stale backlog kid is on the remote again');
});

test('ledger store sync stops when another machine discarded a revived backlog ledger edited here and deleted the archive copy it revived, and only an older copy is left', async (t) => {
  const { a, b, bare } = await parentAndChild(t);
  await ledgerOkHere(a, 'task', 'retire', 'kid');
  const older = `archive/${APP}/2026-10-01-kid.json`;
  writeFileSync(path.join(a.clone, older), readFileSync(path.join(a.clone, archivedKid()), 'utf8'));
  git(a.h, a.clone, 'add', '--', older);
  git(a.h, a.clone, 'commit', '--quiet', '-m', 'Add an older archive copy of kid');
  await ledgerOkHere(a, 'task', 'new', 'kid', '--revive', '--goal', 'Again.');
  await ledgerOkHere(a, 'store', 'sync');
  await ledgerOkHere(b, 'store', 'sync');
  await ledgerOkHere(b, 'task', 'discard', 'kid');
  // ledger task discard never deletes an archive copy, so a person did.
  rmSync(path.join(b.clone, archivedKid()));
  await ledgerOkHere(b, 'store', 'sync');
  assert.deepEqual(remoteFiles(bare).filter((file) => file.includes('kid')), [older], 'B left more than the older archive copy of kid, so this proves nothing');
  const pushed = remoteHead(bare);
  await ledgerOkHere(a, 'notes', 'note', 'Worth keeping.', '--task', 'kid');
  const head = git(a.h, a.clone, 'rev-parse', 'HEAD');

  const output = assertAborted(a, await runHere(a, ['store', 'sync']), pushed, head, backlogKid);

  assertKeepDeletion(output, /Worth keeping\./);
});

test('ledger store sync drops an edit to a backlog ledger that the remote retired as an archive copy named after its branch', async (t) => {
  const { a } = await parentAndChild(t);
  const other = plainClone(a);
  const named = `archive/${APP}/2026-10-21-feature-kid.json`;
  mkdirSync(path.join(other, path.dirname(named)), { recursive: true });
  writeFileSync(path.join(other, named), readFileSync(path.join(other, backlogKid), 'utf8'));
  rmSync(path.join(other, backlogKid));
  pushFrom(a, other, 'Retire kid as a copy named after its branch');

  assertSyncedWithoutKid(a, await cascadeAndSyncOnA(a));
});

// Whether the task moved on there or was discarded, the record a write here made of the Markdown would bring it back.
for (const [what, command] of [
  ['retired', 'retire'],
  ['discarded, never archived,', 'discard'],
] as const) {
  test(`ledger store sync stops when another machine ${what} a backlog ledger that a write here turned from Markdown into a record, says to keep the deletion, and shows the edit`, async (t) => {
    const { a, b, bare } = await parentAndChild(t);
    await asMarkdown(a, b, 'kid');
    await ledgerOkHere(b, 'task', command, 'kid');
    await ledgerOkHere(b, 'store', 'sync');
    const pushed = remoteHead(bare);
    await ledgerOkHere(a, 'notes', 'label', 'add', 'extra', '--task', 'par');
    const head = git(a.h, a.clone, 'rev-parse', 'HEAD');

    const output = assertAborted(a, await runHere(a, ['store', 'sync']), pushed, head, backlogKid);

    assertKeepDeletion(output, /^\+- labels: .*\bextra\b/m);
  });
}

test('ledger store sync stops, and keeps the decision made here, when another machine discarded a Markdown ledger filed under the slug of an archived task', async (t) => {
  const { a, b, bare } = await parentAndChild(t);
  const other = plainClone(a, 'keep');
  const unrelated = `archive/${APP}/2026-10-01-kid.json`;
  mkdirSync(path.join(other, path.dirname(unrelated)), { recursive: true });
  writeFileSync(path.join(other, unrelated), readFileSync(path.join(other, backlogKid), 'utf8'));
  writeFileSync(path.join(other, backlogMarkdown('kid')), remoteLedger(a.bare, backlogKid).replace(/^# Task ledger — kid$/m, '# Task ledger — keep'));
  rmSync(path.join(other, backlogKid));
  pushFrom(a, other, 'File the task keep as kid.md, beside an archive copy of kid');
  await ledgerOkHere(a, 'store', 'sync');
  await ledgerOkHere(b, 'store', 'sync');
  await ledgerOkHere(b, 'task', 'discard', 'keep');
  await ledgerOkHere(b, 'store', 'sync');
  const pushed = remoteHead(bare);
  await ledgerOkHere(a, 'notes', 'decide', 'Keep files', '--because', 'they are simple', '--tag', 'observed', '--task', 'keep');
  const head = git(a.h, a.clone, 'rev-parse', 'HEAD');

  const output = assertAborted(a, await runHere(a, ['store', 'sync']), pushed, head, backlogKid);

  assertKeepDeletion(output, /^\+.*Keep files/m);
  assert.match(readFileSync(path.join(a.clone, backlogKid), 'utf8'), /Keep files/, 'the decision made here is gone');
});
