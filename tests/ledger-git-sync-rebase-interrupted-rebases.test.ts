import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { git } from './ledger-core-fixtures.js';
import { ledgerOkHere, remoteFiles, remoteHead, runHere } from './ledger-git-fixtures.js';
import { type Behind, behindOrigin, rebaseMerge, leaveRebase, unpushedCount, started, assertRefused } from './ledger-git-sync-rebase-shared.js';

// A rebase starts only for commits made here, so a rebase that git was stopped in always has a commit not pushed yet.
const UNPUSHED_LEFTOVERS: [what: string, files: (s: Behind, mine: string) => Record<string, string>][] = [
  ['an empty rebase-merge', () => ({})],
  ['orig-head at the branch tip', (s, mine) => started(s, mine)],
];

for (const [what, files] of UNPUSHED_LEFTOVERS) {
  test(`ledger store sync clears a leftover rebase with ${what} while a ledger commit is not pushed, then pushes the commit`, async (t) => {
    const s = await behindOrigin(t);
    await ledgerOkHere(s.b, 'task', 'new', 'mine', '--goal', 'Made on B.');
    assert.equal(unpushedCount(s), 1);
    const mine = git(s.b.h, s.b.clone, 'rev-parse', 'HEAD');
    leaveRebase(s.b, files(s, mine));

    await ledgerOkHere(s.b, 'store', 'sync');

    assert.equal(existsSync(rebaseMerge(s.b)), false, 'the leftover rebase is still there');
    assert.equal(git(s.b.h, s.b.clone, 'symbolic-ref', '--short', 'HEAD'), s.branch);
    assert.equal(git(s.b.h, s.b.clone, 'status', '--porcelain'), '');
    assert.equal(git(s.b.h, s.b.clone, 'rev-parse', 'HEAD'), remoteHead(s.b.bare));
    assert.equal(git(s.b.h, s.b.clone, 'rev-parse', `${remoteHead(s.b.bare)}^`), s.origin);
    assert.ok(remoteFiles(s.b.bare).some((name) => name.endsWith('/mine.json')), 'the commit made on B is not on the remote');
    assert.match(await ledgerOkHere(s.b, 'show', 'mine', '--repo', 'app'), /Made on B\./);
    assert.match(await ledgerOkHere(s.b, 'show', 'later', '--repo', 'app'), /Comes later\./);
  });
}

// ----------------------------------------------------------------------------------------------------- leftover refused

test('ledger store sync keeps a leftover rebase that started from another commit than the branch tip, without saying to continue it', async (t) => {
  const s = await behindOrigin(t);
  await ledgerOkHere(s.b, 'task', 'new', 'mine', '--goal', 'Made on B.');
  leaveRebase(s.b, started(s));

  const output = assertRefused(s, await runHere(s.b, ['store', 'sync']), { partway: false });

  assert.match(output, /moved since the rebase started/);
});

test('ledger store sync keeps a leftover rebase of another branch than the one checked out, without saying to continue it', async (t) => {
  const s = await behindOrigin(t);
  leaveRebase(s.b, { 'head-name': 'refs/heads/other\n' });

  assertRefused(s, await runHere(s.b, ['store', 'sync']), { partway: false });
});

test('ledger store sync keeps what git am left in .git/rebase-apply, and asks the operator without a git error', async (t) => {
  const s = await behindOrigin(t);
  const state = path.join(s.b.clone, '.git/rebase-apply');
  mkdirSync(state);
  writeFileSync(path.join(state, 'applying'), '');

  const output = assertRefused(s, await runHere(s.b, ['store', 'sync']), { partway: false, state });

  assert.match(output, /git am/);
});

test('ledger store sync keeps a rebase that got partway, with HEAD detached, and names the branch', async (t) => {
  const s = await behindOrigin(t);
  await ledgerOkHere(s.b, 'task', 'new', 'mine', '--goal', 'Made on B.');
  const mine = git(s.b.h, s.b.clone, 'rev-parse', 'HEAD');
  git(s.b.h, s.b.clone, 'checkout', '--quiet', '--detach', s.origin);
  git(s.b.h, s.b.clone, 'cherry-pick', mine);
  leaveRebase(s.b, { ...started(s, mine), done: `pick ${mine} Update ledgers\n`, 'git-rebase-todo': '', msgnum: '1', end: '1' });

  const output = assertRefused(s, await runHere(s.b, ['store', 'sync']), { partway: true });

  assert.match(output, /partway/);
  assert.match(output, new RegExp(String.raw`\b${s.branch}\b`));
});

test('ledger store sync keeps a leftover rebase that stopped at a commit', async (t) => {
  const s = await behindOrigin(t);
  leaveRebase(s.b, { ...started(s), 'stopped-sha': `${s.tip}\n` });

  assertRefused(s, await runHere(s.b, ['store', 'sync']), { partway: true });
});

test('ledger store sync keeps a leftover rebase that rebased a commit, with HEAD on the branch', async (t) => {
  const s = await behindOrigin(t);
  await ledgerOkHere(s.b, 'task', 'new', 'mine', '--goal', 'Made on B.');
  const mine = git(s.b.h, s.b.clone, 'rev-parse', 'HEAD');
  leaveRebase(s.b, { ...started(s, mine), done: `pick ${mine} Update ledgers\n` });

  const output = assertRefused(s, await runHere(s.b, ['store', 'sync']), { partway: true });

  assert.match(output, /partway/);
});
