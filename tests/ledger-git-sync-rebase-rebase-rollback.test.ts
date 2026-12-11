import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { git } from './ledger-core-fixtures.js';
import { APP, failed, ledgerOkHere, remoteFiles, remoteHead, remoteText, runHere } from './ledger-git-fixtures.js';
import { ASKS_THE_OPERATOR, parentAndChild, startOnB, backlogKid, archivedKid, activeKid, assertAborted, failingGit, assertPullUndone } from './ledger-git-sync-rebase-shared.js';

test('ledger store sync aborts the rebase when git fails while it settles a conflict, keeps the commits made here, and exits 1', async (t) => {
  const { a, b, bare } = await parentAndChild(t);
  await startOnB(b, { rewrite: true });
  await ledgerOkHere(b, 'task', 'retire', 'kid', '--force');
  await ledgerOkHere(b, 'store', 'sync');
  const pushed = remoteHead(bare);
  await ledgerOkHere(a, 'notes', 'label', 'add', 'extra', '--task', 'par');
  const head = git(a.h, a.clone, 'rev-parse', 'HEAD');
  failingGit(a, ' rm --quiet --force ');

  assertPullUndone(await runHere(a, ['store', 'sync']));

  assert.equal(remoteHead(bare), pushed, 'the sync pushed');
  assert.equal(git(a.h, a.clone, 'rev-parse', 'HEAD'), head, 'the commits made here moved');
  assert.equal(existsSync(path.join(a.clone, '.git/rebase-merge')), false, 'the rebase was left half done');
  assert.equal(git(a.h, a.clone, 'status', '--porcelain'), '');
});

test('ledger store sync leaves the branch whole, pushes nothing and exits 1 when git fails while it puts back an archive copy, and the next sync pushes', async (t) => {
  const { a, b, bare } = await parentAndChild(t);
  await ledgerOkHere(a, 'task', 'retire', 'kid');
  await ledgerOkHere(a, 'store', 'sync');
  await ledgerOkHere(b, 'store', 'sync');
  await ledgerOkHere(b, 'task', 'new', 'other', '--goal', 'Made on B.');
  await ledgerOkHere(b, 'store', 'sync');
  const pushed = remoteHead(bare);
  const file = path.join(a.clone, archivedKid());
  writeFileSync(file, readFileSync(file, 'utf8').replace('"Child."', '"Changed on A."'));
  failingGit(a, 'Keep the archive copies');

  const output = failed(await runHere(a, ['store', 'sync']));

  assert.match(output, /injected failure/);
  assert.doesNotMatch(output, ASKS_THE_OPERATOR);
  assert.equal(remoteHead(bare), pushed, 'the sync pushed');
  assert.equal(git(a.h, a.clone, 'status', '--porcelain'), '', 'the put-back was left half done');
  assert.equal(existsSync(path.join(a.clone, '.git/rebase-merge')), false);
  rmSync(path.join(a.h, 'stub-bin/git'));
  await ledgerOkHere(a, 'store', 'sync');
  assert.equal(remoteText(bare, archivedKid()).includes('Changed on A.'), false, 'the next sync pushed the changed archive copy');
});

test('ledger store sync puts back an archive copy that a commit made here changed, when it rebases', async (t) => {
  const { a, b, bare } = await parentAndChild(t);
  await ledgerOkHere(a, 'task', 'retire', 'kid');
  await ledgerOkHere(a, 'store', 'sync');
  const archived = remoteText(bare, archivedKid());
  await ledgerOkHere(b, 'store', 'sync');
  await ledgerOkHere(b, 'task', 'new', 'other', '--goal', 'Made on B.');
  await ledgerOkHere(b, 'store', 'sync');
  const file = path.join(a.clone, archivedKid());
  writeFileSync(file, readFileSync(file, 'utf8').replace('"Child."', '"Changed on A."'));

  await ledgerOkHere(a, 'store', 'sync');

  assert.equal(git(a.h, a.clone, 'rev-parse', 'HEAD'), remoteHead(bare));
  assert.equal(remoteText(bare, archivedKid()), archived, 'the archive copy changed');
  assert.ok(remoteFiles(bare).includes(`backlog/${APP}/other.json`), 'what B pushed is gone from the remote');
});

test('ledger store sync stops when the remote deleted a backlog ledger edited here, and only a commit made here holds its active ledger', async (t) => {
  const { a, b, bare } = await parentAndChild(t);
  await ledgerOkHere(b, 'task', 'discard', 'kid');
  await ledgerOkHere(b, 'store', 'sync');
  const pushed = remoteHead(bare);
  const backlog = path.join(a.clone, backlogKid);
  mkdirSync(path.join(a.clone, path.dirname(activeKid)), { recursive: true });
  writeFileSync(path.join(a.clone, activeKid), readFileSync(backlog, 'utf8'));
  git(a.h, a.clone, 'add', '--', activeKid);
  git(a.h, a.clone, 'commit', '--quiet', '-m', 'Add an active ledger of kid');
  writeFileSync(backlog, readFileSync(backlog, 'utf8').replace('"Child."', '"Edited on A."'));
  git(a.h, a.clone, 'commit', '--quiet', '-am', 'Edit the backlog ledger of kid');
  const head = git(a.h, a.clone, 'rev-parse', 'HEAD');

  assertAborted(a, await runHere(a, ['store', 'sync']), pushed, head, backlogKid);
});
