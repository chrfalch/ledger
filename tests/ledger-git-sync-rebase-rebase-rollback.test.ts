import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { git } from './ledger-core-fixtures.js';
import { APP, failed, ledgerOk, remoteFiles, remoteHead, remoteText, run } from './ledger-git-fixtures.js';
import { ASKS_THE_OPERATOR, parentAndChild, startOnB, backlogKid, archivedKid, activeKid, assertAborted, failingGit, assertPullUndone } from './ledger-git-sync-rebase-shared.js';

test('ledger store sync aborts the rebase when git fails while it settles a conflict, keeps the commits made here, and exits 1', (t) => {
  const { a, b, bare } = parentAndChild(t);
  startOnB(b, { rewrite: true });
  ledgerOk(b, 'task', 'retire', 'kid', '--force');
  ledgerOk(b, 'store', 'sync');
  const pushed = remoteHead(bare);
  ledgerOk(a, 'notes', 'label', 'add', 'extra', '--task', 'par');
  const head = git(a.h, a.clone, 'rev-parse', 'HEAD');
  failingGit(a, ' rm --quiet --force ');

  assertPullUndone(run(a, ['store', 'sync']));

  assert.equal(remoteHead(bare), pushed, 'the sync pushed');
  assert.equal(git(a.h, a.clone, 'rev-parse', 'HEAD'), head, 'the commits made here moved');
  assert.equal(existsSync(path.join(a.clone, '.git/rebase-merge')), false, 'the rebase was left half done');
  assert.equal(git(a.h, a.clone, 'status', '--porcelain'), '');
});

test('ledger store sync leaves the branch whole, pushes nothing and exits 1 when git fails while it puts back an archive copy, and the next sync pushes', (t) => {
  const { a, b, bare } = parentAndChild(t);
  ledgerOk(a, 'task', 'retire', 'kid');
  ledgerOk(a, 'store', 'sync');
  ledgerOk(b, 'store', 'sync');
  ledgerOk(b, 'task', 'new', 'other', '--goal', 'Made on B.');
  ledgerOk(b, 'store', 'sync');
  const pushed = remoteHead(bare);
  const file = path.join(a.clone, archivedKid());
  writeFileSync(file, readFileSync(file, 'utf8').replace('"Child."', '"Changed on A."'));
  failingGit(a, 'Keep the archive copies');

  const output = failed(run(a, ['store', 'sync']));

  assert.match(output, /injected failure/);
  assert.doesNotMatch(output, ASKS_THE_OPERATOR);
  assert.equal(remoteHead(bare), pushed, 'the sync pushed');
  assert.equal(git(a.h, a.clone, 'status', '--porcelain'), '', 'the put-back was left half done');
  assert.equal(existsSync(path.join(a.clone, '.git/rebase-merge')), false);
  rmSync(path.join(a.h, 'stub-bin/git'));
  ledgerOk(a, 'store', 'sync');
  assert.equal(remoteText(bare, archivedKid()).includes('Changed on A.'), false, 'the next sync pushed the changed archive copy');
});

test('ledger store sync puts back an archive copy that a commit made here changed, when it rebases', (t) => {
  const { a, b, bare } = parentAndChild(t);
  ledgerOk(a, 'task', 'retire', 'kid');
  ledgerOk(a, 'store', 'sync');
  const archived = remoteText(bare, archivedKid());
  ledgerOk(b, 'store', 'sync');
  ledgerOk(b, 'task', 'new', 'other', '--goal', 'Made on B.');
  ledgerOk(b, 'store', 'sync');
  const file = path.join(a.clone, archivedKid());
  writeFileSync(file, readFileSync(file, 'utf8').replace('"Child."', '"Changed on A."'));

  ledgerOk(a, 'store', 'sync');

  assert.equal(git(a.h, a.clone, 'rev-parse', 'HEAD'), remoteHead(bare));
  assert.equal(remoteText(bare, archivedKid()), archived, 'the archive copy changed');
  assert.ok(remoteFiles(bare).includes(`backlog/${APP}/other.json`), 'what B pushed is gone from the remote');
});

test('ledger store sync stops when the remote deleted a backlog ledger edited here, and only a commit made here holds its active ledger', (t) => {
  const { a, b, bare } = parentAndChild(t);
  ledgerOk(b, 'task', 'discard', 'kid');
  ledgerOk(b, 'store', 'sync');
  const pushed = remoteHead(bare);
  const backlog = path.join(a.clone, backlogKid);
  mkdirSync(path.join(a.clone, path.dirname(activeKid)), { recursive: true });
  writeFileSync(path.join(a.clone, activeKid), readFileSync(backlog, 'utf8'));
  git(a.h, a.clone, 'add', '--', activeKid);
  git(a.h, a.clone, 'commit', '--quiet', '-m', 'Add an active ledger of kid');
  writeFileSync(backlog, readFileSync(backlog, 'utf8').replace('"Child."', '"Edited on A."'));
  git(a.h, a.clone, 'commit', '--quiet', '-am', 'Edit the backlog ledger of kid');
  const head = git(a.h, a.clone, 'rev-parse', 'HEAD');

  assertAborted(a, run(a, ['store', 'sync']), pushed, head, backlogKid);
});
