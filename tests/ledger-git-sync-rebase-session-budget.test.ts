import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { ledgerOkHere, needsOperator, runHere } from './ledger-git-fixtures.js';
import { parentAndChild, sessionStartOutOfTime, stallingGit, assertUndone, staleEditOnA } from './ledger-git-sync-rebase-shared.js';

test('the session-start pull keeps the time to abort the rebase when settling a conflict runs out of time', async (t) => {
  const { a, pushed, head } = await staleEditOnA(t);
  const stalled = path.join(a.h, 'stalled');
  stallingGit(a, 'ls-files --unmerged', stalled);

  await sessionStartOutOfTime(a);

  assert.ok(existsSync(stalled), 'the pull settled no conflict, so this proves nothing');
  assertUndone(a, pushed, head);
  assert.equal(existsSync(a.status), false, 'running out of time was recorded as a problem to fix');
});

test('ledger store sync gives the rebase of the hand-merge steps with -X no-renames', async (t) => {
  const { a, b } = await parentAndChild(t);
  await ledgerOkHere(b, 'task', 'park', 'kid', '--reason', 'parked on B');
  await ledgerOkHere(b, 'store', 'sync');
  await ledgerOkHere(a, 'task', 'park', 'kid', '--reason', 'parked on A');

  assert.match(needsOperator(await runHere(a, ['store', 'sync'])), /; git rebase -X no-renames origin\/main; /);
});
