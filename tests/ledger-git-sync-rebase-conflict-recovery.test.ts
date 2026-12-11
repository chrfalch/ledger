import assert from 'node:assert/strict';
import test from 'node:test';
import { Failure } from '../tools/ledger/failure.js';
import { stoppedSettling } from '../tools/ledger/sync.js';
import { git } from './ledger-core-fixtures.js';
import { ledgerOk, remoteHead, run } from './ledger-git-fixtures.js';
import { ASKS_THE_OPERATOR, parentAndChild, backlogKid, assertAborted, assertKeepDeletion, failingGit, assertPullUndone, assertUndone, staleEditOnA, backlogRecord, asMarkdown, followHandMerge } from './ledger-git-sync-rebase-shared.js';

test('ledger store sync that stops at a conflict also names a record a write here made of Markdown that another machine deleted, and its steps, followed with a sync between any two, do not push it', (t) => {
  const { a, b, bare } = parentAndChild(t);
  asMarkdown(a, b, 'kid');
  ledgerOk(b, 'task', 'retire', 'kid');
  ledgerOk(b, 'task', 'park', 'par', '--reason', 'parked on B');
  ledgerOk(b, 'store', 'sync');
  const pushed = remoteHead(bare);
  ledgerOk(a, 'notes', 'label', 'add', 'extra', '--task', 'par');
  ledgerOk(a, 'task', 'park', 'par', '--reason', 'parked on A');
  const head = git(a.h, a.clone, 'rev-parse', 'HEAD');

  const output = assertAborted(a, run(a, ['store', 'sync']), pushed, head, backlogRecord('par'));

  assertKeepDeletion(output, /^\+- labels: .*\bextra\b/m);
  followHandMerge(a, output, { dropped: [backlogKid], conflicted: [backlogRecord('par')] });
});

test('ledger store sync stops when another machine discarded a revived Markdown ledger that a write here turned into a record, says to keep the deletion, and shows the edit', (t) => {
  const { a, b, bare } = parentAndChild(t);
  ledgerOk(a, 'task', 'retire', 'kid');
  ledgerOk(a, 'task', 'new', 'kid', '--revive', '--goal', 'Again.');
  ledgerOk(a, 'store', 'sync');
  asMarkdown(a, b, 'kid');
  ledgerOk(b, 'task', 'discard', 'kid');
  ledgerOk(b, 'store', 'sync');
  const pushed = remoteHead(bare);
  ledgerOk(a, 'notes', 'note', 'Worth keeping.', '--task', 'kid');
  const head = git(a.h, a.clone, 'rev-parse', 'HEAD');

  const output = assertAborted(a, run(a, ['store', 'sync']), pushed, head, backlogKid);

  assertKeepDeletion(output, /Worth keeping\./);
});

test('ledger store sync aborts the rebase, and takes no side, when git fails to read one side of a label conflict, and exits 1', (t) => {
  const { a, b, bare } = parentAndChild(t);
  ledgerOk(a, 'task', 'new', 'on-a', '--goal', 'On A.', '--label', 'shared');
  ledgerOk(b, 'task', 'new', 'on-b', '--goal', 'On B.', '--label', 'shared');
  ledgerOk(b, 'store', 'sync');
  const pushed = remoteHead(bare);
  const head = git(a.h, a.clone, 'rev-parse', 'HEAD');
  failingGit(a, 'show :3:labels/');

  assertPullUndone(run(a, ['store', 'sync']));

  assertUndone(a, pushed, head);
});

test('ledger store sync aborts the rebase when git fails to tell whether a settled commit still changes anything, and exits 1', (t) => {
  const { a, pushed, head } = staleEditOnA(t);
  failingGit(a, 'diff --cached --quiet');

  assertPullUndone(run(a, ['store', 'sync']));

  assertUndone(a, pushed, head);
});

test('ledger store sync aborts the rebase when git rebase --continue or --skip fails after a conflict was settled, and exits 1', (t) => {
  const { a, pushed, head } = staleEditOnA(t);
  failingGit(a, 'rebase --continue', 'rebase --skip');

  assertPullUndone(run(a, ['store', 'sync']));

  assertUndone(a, pushed, head);
});

test('a pull undone after settling a conflict stopped asks the operator only when what stopped it needs a person', () => {
  const remote = { shown: 'github.com/me/ledgers' };

  const forPerson = stoppedSettling(remote, new Failure('Two machines wrote one label.', 6));
  const forRetry = stoppedSettling(remote, new Failure('git failed in the clone: injected failure'));

  assert.equal(forPerson.exitCode, 6);
  assert.match(forPerson.message, /undone[\s\S]*Two machines wrote one label\./);
  assert.match(forPerson.message, ASKS_THE_OPERATOR);
  assert.equal(forRetry.exitCode, 1);
  assert.match(forRetry.message, /undone.*the next sync pulls again[\s\S]*injected failure/);
  assert.doesNotMatch(forRetry.message, ASKS_THE_OPERATOR);
});
