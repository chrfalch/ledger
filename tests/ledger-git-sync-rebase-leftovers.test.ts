import assert from 'node:assert/strict';
import test from 'node:test';
import { hookContextHere, ledgerOkHere } from './ledger-git-fixtures.js';
import { type Behind, behindOrigin, leaveRebase, unpushedCount, started, assertPulled } from './ledger-git-sync-rebase-shared.js';

const LEFTOVERS: [what: string, files: (s: Behind) => Record<string, string>][] = [
  ['an empty rebase-merge', () => ({})],
  ['only onto', (s) => ({ onto: `${s.origin}\n` })],
  ['only head-name', (s) => ({ 'head-name': `refs/heads/${s.branch}\n` })],
  ['head-name, onto and orig-head but no todo', (s) => started(s)],
  [
    'every file, with a todo of nothing to apply',
    (s) => ({ ...started(s), 'git-rebase-todo': 'noop\n', 'git-rebase-todo.backup': 'noop\n', interactive: '', quiet: '', msgnum: '0', end: '0' }),
  ],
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

// The pull of session-start clears a leftover by the same check as ledger store sync, so one shape shows it is called.
const [sessionWhat, sessionFiles] = LEFTOVERS[LEFTOVERS.length - 1];

test(`the session-start pull clears a leftover rebase with ${sessionWhat} when nothing is unpushed, and pulls`, async (t) => {
  const s = await behindOrigin(t);
  leaveRebase(s.b, sessionFiles(s));

  await hookContextHere(s.b);

  await assertPulled(s);
});
