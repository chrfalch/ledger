import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { git } from './ledger-core-fixtures.js';
import { failed, hookContext, ledgerOk, needsOperator, remoteHead, run, type Machine } from './ledger-git-fixtures.js';
import { ASKS_THE_OPERATOR, parentAndChild, archivedKid, failingGit, stallingGit, assertUndone } from './ledger-git-sync-rebase-shared.js';

/** A retired kid and synced; B then pushed a new task, and A changed kid's archive copy in a commit of its own. */
function archiveChangedOnA(t: TestContext): { a: Machine; pushed: string; head: string } {
  const { a, b, bare } = parentAndChild(t);
  ledgerOk(a, 'task', 'retire', 'kid');
  ledgerOk(a, 'store', 'sync');
  ledgerOk(b, 'store', 'sync');
  ledgerOk(b, 'task', 'new', 'other', '--goal', 'Made on B.');
  ledgerOk(b, 'store', 'sync');
  const file = path.join(a.clone, archivedKid());
  writeFileSync(file, readFileSync(file, 'utf8').replace('"Child."', '"Changed on A."'));
  git(a.h, a.clone, 'commit', '--quiet', '-am', 'Change an archive copy');
  return { a, pushed: remoteHead(bare), head: git(a.h, a.clone, 'rev-parse', 'HEAD') };
}

const PUT_BACK_STEPS: [step: string, failOn: (incoming: string) => string][] = [
  ['lists the archive copies to put back', () => '--diff-filter=M'],
  ['checks them out', (incoming) => `checkout ${incoming} -- `],
  ['commits them', () => 'Keep the archive copies'],
];

for (const [step, failOn] of PUT_BACK_STEPS) {
  test(`ledger store sync goes back to the commits made here, pushes nothing, and exits 1 for a retry, when git fails as it ${step}`, (t) => {
    const { a, pushed, head } = archiveChangedOnA(t);
    failingGit(a, failOn(pushed));

    const output = failed(run(a, ['store', 'sync']));

    assert.match(output, /injected failure/);
    assert.doesNotMatch(output, ASKS_THE_OPERATOR);
    assertUndone(a, pushed, head);
  });
}

test('ledger store sync names the reset to run by hand when it can neither put back the archive copies nor go back to the commits made here', (t) => {
  const { a, pushed, head } = archiveChangedOnA(t);
  failingGit(a, 'Keep the archive copies', `reset --quiet --hard ${head}`);

  const output = needsOperator(run(a, ['store', 'sync']));

  assert.ok(output.includes(`git reset --hard ${head}`), `the message names no reset to ${head}:\n${output}`);
  assert.match(output, ASKS_THE_OPERATOR);
  assert.equal(remoteHead(a.bare), pushed, 'the sync pushed');
});

test('the session-start pull that runs out of time while it puts back an archive copy goes back to the commits made here, and records no problem', (t) => {
  const { a, pushed, head } = archiveChangedOnA(t);
  const stalled = path.join(a.h, 'stalled');
  stallingGit(a, 'Keep the archive copies', stalled);

  hookContext(a);

  assert.ok(existsSync(stalled), 'the pull put back no archive copy, so this proves nothing');
  assertUndone(a, pushed, head);
  assert.equal(existsSync(a.status), false, 'running out of time was recorded as a problem to fix');
});
