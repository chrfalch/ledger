import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { hookContext, ledgerOk, needsOperator, run } from './ledger-git-fixtures.js';
import { parentAndChild, stallingGit, assertUndone, staleEditOnA } from './ledger-git-sync-rebase-shared.js';

test('the session-start pull keeps the time to abort the rebase when settling a conflict runs out of time', (t) => {
  const { a, pushed, head } = staleEditOnA(t);
  const stalled = path.join(a.h, 'stalled');
  stallingGit(a, 'ls-files --unmerged', stalled);

  hookContext(a);

  assert.ok(existsSync(stalled), 'the pull settled no conflict, so this proves nothing');
  assertUndone(a, pushed, head);
  assert.equal(existsSync(a.status), false, 'running out of time was recorded as a problem to fix');
});

test('ledger store sync gives the rebase of the hand-merge steps with -X no-renames', (t) => {
  const { a, b } = parentAndChild(t);
  ledgerOk(b, 'task', 'park', 'kid', '--reason', 'parked on B');
  ledgerOk(b, 'store', 'sync');
  ledgerOk(a, 'task', 'park', 'kid', '--reason', 'parked on A');

  assert.match(needsOperator(run(a, ['store', 'sync'])), /; git rebase -X no-renames origin\/main; /);
});
