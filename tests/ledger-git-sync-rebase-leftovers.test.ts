import assert from 'node:assert/strict';
import test from 'node:test';
import { hookContextHere, ledgerOkHere } from './ledger-git-fixtures.js';
import { type Behind, behindOrigin, leaveRebase, unpushedCount, started, assertPulled } from './ledger-git-sync-rebase-shared.js';

// The check reads only head-name, stopped-sha, done and orig-head of a leftover, so one without any of them and one with
// head-name and orig-head as a rebase that just started writes them take each way through it.
const LEFTOVERS: [what: string, files: (s: Behind) => Record<string, string>][] = [
  ['an empty rebase-merge', () => ({})],
  ['head-name, onto and orig-head but no todo', (s) => started(s)],
];

// ----------------------------------------------------------------------------------------------------- leftover cleared

for (const [what, files] of LEFTOVERS) {
  test(`ledger store sync clears a leftover rebase with ${what} when nothing is unpushed, and pulls`, async (t) => {
    const s = await behindOrigin(t);
    assert.equal(unpushedCount(s), 0);
    leaveRebase(s.b, files(s));

    await ledgerOkHere(s.b, 'store', 'sync');

    await assertPulled(s);
  });
}

// The pull of session-start clears a leftover by the same check as ledger store sync, so one shape shows it is called;
// it is the one with every file a rebase writes, which the tests above leave out.
test('the session-start pull clears a leftover rebase with every file, with a todo of nothing to apply when nothing is unpushed, and pulls', async (t) => {
  const s = await behindOrigin(t);
  leaveRebase(s.b, { ...started(s), 'git-rebase-todo': 'noop\n', 'git-rebase-todo.backup': 'noop\n', interactive: '', quiet: '', msgnum: '0', end: '0' });

  await hookContextHere(s.b);

  await assertPulled(s);
});
