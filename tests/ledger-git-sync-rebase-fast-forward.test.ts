import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { git } from './ledger-core-fixtures.js';
import { hookContextHere, ledgerOkHere, remoteFiles, remoteHead, remoteText, runHere, type Machine } from './ledger-git-fixtures.js';
import { behindOrigin, rebaseMerge, leaveRebase, unpushedCount, started, assertPulled, assertRefused } from './ledger-git-sync-rebase-shared.js';

function trackedLedger(m: Machine, slug: string): string {
  const ledger = git(m.h, m.clone, 'ls-files', '--', 'backlog', 'active')
    .split('\n')
    .find((file) => file.endsWith(`/${slug}.json`)) ?? '';
  assert.match(ledger, /^backlog\//, `${slug} is not a backlog ledger`);
  return ledger;
}

test('ledger store sync keeps a leftover rebase with a conflict in the index, without saying to continue it', async (t) => {
  const s = await behindOrigin(t);
  const ledger = trackedLedger(s.b, 'first');
  const blob = git(s.b.h, s.b.clone, 'rev-parse', `HEAD:${ledger}`);
  const index = spawnSync('git', ['-C', s.b.clone, 'update-index', '--index-info'], {
    encoding: 'utf8',
    input: [`0 ${'0'.repeat(40)}\t${ledger}`, ...[1, 2, 3].map((stage) => `100644 ${blob} ${stage}\t${ledger}`)].join('\n') + '\n',
  });
  assert.equal(index.status, 0, index.stderr);
  assert.match(git(s.b.h, s.b.clone, 'diff', '--name-only', '--diff-filter=U'), new RegExp(ledger));
  leaveRebase(s.b, started(s));

  const output = assertRefused(s, await runHere(s.b, ['store', 'sync']), { partway: false });

  assert.match(output, /conflict/);
});

// A stuck clone keeps taking the writes of ledger commands, and git rebase --quit leaves the working tree as it is.
test('ledger store sync clears a leftover rebase while a ledger has uncommitted changes, then commits and pushes them', async (t) => {
  const s = await behindOrigin(t);
  const ledger = trackedLedger(s.b, 'first');
  const file = path.join(s.b.clone, ledger);
  writeFileSync(file, readFileSync(file, 'utf8').replace('First.', 'Changed on B.'));
  assert.equal(unpushedCount(s), 0);
  leaveRebase(s.b, {});

  await ledgerOkHere(s.b, 'store', 'sync');

  assert.equal(existsSync(rebaseMerge(s.b)), false, 'the leftover rebase is still there');
  assert.equal(git(s.b.h, s.b.clone, 'symbolic-ref', '--short', 'HEAD'), s.branch);
  assert.equal(git(s.b.h, s.b.clone, 'status', '--porcelain'), '');
  assert.equal(git(s.b.h, s.b.clone, 'rev-parse', 'HEAD'), remoteHead(s.b.bare));
  assert.match(remoteText(s.b.bare, ledger), /Changed on B\./);
  assert.ok(remoteFiles(s.b.bare).some((name) => name.endsWith('/later.json')), 'the ledger A pushed is gone from the remote');
  assert.match(await ledgerOkHere(s.b, 'show', 'later', '--repo', 'app'), /Comes later\./);
});

// --------------------------------------------------------------------------------------------------------- fast-forward

/** A pre-rebase hook in the folder core.hooksPath of the clone names, which notes in `marker` that it ran. */
function preRebaseHook(m: Machine, exit: 0 | 1): string {
  const marker = path.join(m.h, 'pre-rebase-ran');
  const hook = path.join(m.clone, '.git/hooks/pre-rebase');
  writeFileSync(hook, `#!/bin/sh\ntouch "${marker}"\nexit ${exit}\n`);
  chmodSync(hook, 0o755);
  return marker;
}

test('ledger store sync fast-forwards when nothing is unpushed, without starting a rebase', async (t) => {
  const s = await behindOrigin(t);
  assert.equal(unpushedCount(s), 0);
  const marker = preRebaseHook(s.b, 1);

  await ledgerOkHere(s.b, 'store', 'sync');

  assert.equal(existsSync(marker), false, 'a rebase was started');
  await assertPulled(s);
});

test('the session-start pull fast-forwards when nothing is unpushed, without starting a rebase', async (t) => {
  const s = await behindOrigin(t);
  const marker = preRebaseHook(s.b, 1);

  await hookContextHere(s.b);

  assert.equal(existsSync(marker), false, 'a rebase was started');
  await assertPulled(s);
});

test('the pre-rebase hook of the clone runs when ledger store sync rebases a commit not pushed yet', async (t) => {
  const s = await behindOrigin(t);
  await ledgerOkHere(s.b, 'task', 'new', 'mine', '--goal', 'Made on B.');
  assert.equal(unpushedCount(s), 1);
  const marker = preRebaseHook(s.b, 0);

  await ledgerOkHere(s.b, 'store', 'sync');

  assert.ok(existsSync(marker), 'the hook did not run, so the tests that it does not run prove nothing');
  assert.equal(git(s.b.h, s.b.clone, 'rev-parse', `${remoteHead(s.b.bare)}^`), s.origin);
});

// The apply backend does not run post-commit, so a post-commit hook that sees .git/rebase-merge proves the merge backend.
test('ledger store sync rebases with the merge backend when the clone sets rebase.backend to apply', async (t) => {
  const s = await behindOrigin(t);
  await ledgerOkHere(s.b, 'task', 'new', 'mine', '--goal', 'Made on B.');
  git(s.b.h, s.b.clone, 'config', 'rebase.backend', 'apply');
  const marker = path.join(s.b.h, 'merge-backend-ran');
  const hook = path.join(s.b.clone, '.git/hooks/post-commit');
  writeFileSync(hook, `#!/bin/sh\n[ -d "$(git rev-parse --git-dir)/rebase-merge" ] && touch "${marker}"\nexit 0\n`);
  chmodSync(hook, 0o755);

  await ledgerOkHere(s.b, 'store', 'sync');

  assert.ok(existsSync(marker), 'the rebase did not use the merge backend');
  assert.equal(existsSync(path.join(s.b.clone, '.git/rebase-apply')), false);
  assert.equal(git(s.b.h, s.b.clone, 'rev-parse', `${remoteHead(s.b.bare)}^`), s.origin);
  assert.ok(remoteFiles(s.b.bare).some((name) => name.endsWith('/mine.json')), 'the commit made on B is not on the remote');
});
