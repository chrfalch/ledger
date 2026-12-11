import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { git } from './ledger-core-fixtures.js';
import { APP, gitRan, ledgerOkHere, remoteFiles, remoteHead, remoteLedger, remoteText, type Machine } from './ledger-git-fixtures.js';
import { parentAndChild, startOnB, backlogKid, archivedKid, activeKid, cascadeAndSyncOnA, assertSyncedWithoutKid } from './ledger-git-sync-rebase-shared.js';

/** How git sees what happened to the backlog ledger kid between what A last pushed and the remote now: renamed, or deleted. */
function kidSeenByGit(a: Machine): string {
  const pushedByA = git(a.h, a.clone, 'rev-parse', 'HEAD');
  return git(path.dirname(a.bare), a.bare, 'diff', '-M', '--name-status', pushedByA, 'refs/heads/main', '--', backlogKid, `archive/${APP}`, `active/${APP}`);
}

test('ledger store sync drops an edit to a backlog ledger that another machine retired meanwhile, and keeps the edit that caused it', async (t) => {
  const { a, b } = await parentAndChild(t);
  await startOnB(b, { rewrite: true });
  await ledgerOkHere(b, 'task', 'retire', 'kid', '--force');
  await ledgerOkHere(b, 'store', 'sync');
  const archived = remoteText(b.bare, archivedKid());
  assert.match(kidSeenByGit(a), new RegExp(`^D\\t${backlogKid}$`, 'm'), 'git sees a rename, which the rename test covers');

  assertSyncedWithoutKid(a, await cascadeAndSyncOnA(a));

  assert.equal(remoteText(a.bare, archivedKid()), archived, 'the archive copy changed');
});

test('ledger store sync drops an edit to a backlog ledger that another machine started meanwhile, and leaves its active ledger as it is', async (t) => {
  const { a, b } = await parentAndChild(t);
  await startOnB(b);
  await ledgerOkHere(b, 'store', 'sync');
  const active = remoteText(b.bare, activeKid);

  assertSyncedWithoutKid(a, await cascadeAndSyncOnA(a));

  assert.equal(remoteText(a.bare, activeKid), active, 'the active ledger changed');
});

test('ledger store sync never writes an edit to a retired backlog ledger into its archive copy, when git sees the archive copy as the ledger renamed', async (t) => {
  const { a, b } = await parentAndChild(t);
  await startOnB(b);
  await ledgerOkHere(b, 'task', 'retire', 'kid', '--force');
  await ledgerOkHere(b, 'store', 'sync');
  const archived = remoteText(b.bare, archivedKid());
  assert.match(kidSeenByGit(a), new RegExp(`^R\\d*\\t${backlogKid}\\t${archivedKid()}$`, 'm'), 'git sees no rename, so this proves nothing');

  assertSyncedWithoutKid(a, await cascadeAndSyncOnA(a));

  assert.equal(remoteText(a.bare, archivedKid()), archived, 'the archive copy changed');
  const remoteBytes = gitRan(path.dirname(a.bare), a.bare, 'show', `refs/heads/main:${archivedKid()}`).stdout;
  assert.equal(readFileSync(path.join(a.clone, archivedKid()), 'utf8'), remoteBytes, 'the archive copy in the clone of A differs from the remote');
});

test('ledger store sync still pushes an edit to a backlog ledger no other machine moved, with what the other machine pushed', async (t) => {
  const { a, b, bare } = await parentAndChild(t);
  await ledgerOkHere(b, 'task', 'new', 'other', '--goal', 'Made on B.');
  await ledgerOkHere(b, 'store', 'sync');

  await ledgerOkHere(a, 'task', 'park', 'kid', '--reason', 'waits for design');
  await ledgerOkHere(a, 'store', 'sync');

  assert.equal(git(a.h, a.clone, 'rev-parse', 'HEAD'), remoteHead(bare));
  assert.match(remoteLedger(bare, backlogKid), /^- status: parked .* — waits for design$/m);
  assert.ok(remoteFiles(bare).includes(`backlog/${APP}/other.json`), 'what B pushed is gone from the remote');
  assert.match(await ledgerOkHere(a, 'show', 'other', '--repo', 'app'), /Made on B\./);
});
