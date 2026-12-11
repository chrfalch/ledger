import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { parseLedger } from '../tools/ledger/format.js';
import { openStore } from '../tools/ledger/open-store.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import type { LedgerStore } from '../tools/ledger/store.js';
import { git, ok } from './ledger-core-fixtures.js';
import { failed, ledgerOkHere, needsOperator, quietEnv, runHere, type Machine } from './ledger-git-fixtures.js';
import { worktreeOf, shown, locationOf, onAAndB, movedToB } from './ledger-task-move-shared.js';

/** A store of `m` that notes each text it writes to the active record of `slug`, in order, in `written`. */
function notingWrites(t: TestContext, m: Machine, slug: string): { store: LedgerStore; written: string[] } {
  const real = openStore(ledgerPaths(m.h), 'git', { backgroundSync: false });
  t.after(() => real.close?.());
  const written: string[] = [];
  const update: LedgerStore['active']['update'] = (repo, name, change) =>
    real.active.update(repo, name, (text) => {
      const changed = change(text);
      if (name === slug && changed !== undefined) written.push(changed);
      return changed;
    });
  return { store: { ...real, active: { ...real.active, update } }, written };
}

test('ledger go on B ends the move in the same record write that gives B\'s session the claim, so no record is left moved in and held by A\'s session', async (t) => {
  const slug = 'move-one-write';
  const { b } = await movedToB(t, slug);
  const { store, written } = notingWrites(t, b, slug);

  const ran = await runHere(b, ['go', slug, '--session', 'b-session'], { store });

  assert.equal(ran.status, 0, `stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  assert.ok(written.length > 0, 'go wrote no record');
  for (const text of written) {
    const { moved, claim } = parseLedger(text).location;
    assert.ok(moved !== undefined || claim?.session === 'b-session', `a write ended the move while ${claim?.session ?? 'no session'} held the claim:\n${text}`);
  }
});

test('ledger go on B refuses a moved task when B fails what it requires, exits 6, makes no worktree, and changes nothing', async (t) => {
  const slug = 'move-arrive-unmet';
  const { a, b } = await onAAndB(t, slug);
  await ledgerOkHere(a, 'task', 'requires', slug, 'xcode>=27.3');
  await ledgerOkHere(a, 'task', 'move', slug, '--to', 'machine-b');
  await ledgerOkHere(a, 'store', 'sync');
  await ledgerOkHere(b, 'store', 'sync');

  const message = needsOperator(await runHere(b, ['go', slug, '--session', 'b-session'], { env: { ...quietEnv(b), LEDGER_TEST_XCODE: '27.2' } }));

  assert.match(message, /needs xcode>=27\.3, has 27\.2/);
  assert.equal(existsSync(worktreeOf(b, slug)), false, 'a worktree was made');
  const { location } = parseLedger(await shown(b, slug));
  assert.equal(location.moved?.from, 'machine-a');
  assert.equal(location.claim?.session, 'a-session');

  const ran = await runHere(b, ['go', slug, '--session', 'b-session'], { env: { ...quietEnv(b), LEDGER_TEST_XCODE: '27.3' } });
  assert.equal(ran.status, 0, ran.stderr);
  assert.ok(existsSync(worktreeOf(b, slug)), 'no worktree on B');
});

test('ledger go on B with no session known ends the move and makes the worktree, and the claim of A\'s session stays', async (t) => {
  const slug = 'move-no-session';
  const { b, commit } = await movedToB(t, slug);

  const ran = await runHere(b, ['go', slug]);

  assert.equal(ran.status, 0, `stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  assert.equal(git(b.h, worktreeOf(b, slug), 'rev-parse', 'HEAD'), commit);
  const { location } = parseLedger(await shown(b, slug));
  assert.equal(location.moved, undefined);
  assert.equal(location.worktree, worktreeOf(b, slug));
  assert.equal(location.claim?.session, 'a-session');
});

for (const [kind, slug, before] of [
  ['a branch B did not have', 'move-hook-new-branch', (): void => {}],
  ['a branch B had', 'move-hook-old-branch', (b: Machine, branch: string): void => void git(b.h, b.app, 'branch', branch, 'origin/main')],
] as const) {
  test(`ledger go on B removes the worktree it made on ${kind} when git fails after making it, and changes nothing`, async (t) => {
    const { b } = await movedToB(t, slug);
    before(b, slug);
    const branchBefore = git(b.h, b.app, 'branch', '--list', slug);
    const hook = path.join(b.app, '.git/hooks/post-checkout');
    mkdirSync(path.dirname(hook), { recursive: true });
    writeFileSync(hook, '#!/bin/sh\necho "post-checkout refused" >&2\nexit 1\n');
    chmodSync(hook, 0o755);

    const message = failed(await runHere(b, ['go', slug, '--session', 'b-session']));

    assert.match(message, /post-checkout refused/, message);
    assert.equal(existsSync(worktreeOf(b, slug)), false, 'the worktree is left');
    assert.equal(git(b.h, b.app, 'branch', '--list', slug), branchBefore, 'the branch changed');
    const { location } = parseLedger(await shown(b, slug));
    assert.equal(location.moved?.from, 'machine-a');
    assert.equal(location.claim?.session, 'a-session');
  });
}

test('ledger go on B deletes the branch it made when git fails before it makes the worktree folder, and changes nothing', async (t) => {
  const slug = 'move-no-folder';
  const { b } = await movedToB(t, slug);
  // git lists a worktree at the task's path whose folder is gone, so git worktree add fails after it made the branch.
  git(b.h, b.app, 'worktree', 'add', '--quiet', '-b', `${slug}-other`, worktreeOf(b, slug));
  rmSync(worktreeOf(b, slug), { recursive: true, force: true });

  const message = failed(await runHere(b, ['go', slug, '--session', 'b-session']));

  assert.match(message, /already registered worktree/, message);
  assert.equal(git(b.h, b.app, 'branch', '--list', slug), '', 'the branch git made is left');
  const { location } = parseLedger(await shown(b, slug));
  assert.equal(location.moved?.from, 'machine-a');
  assert.equal(location.claim?.session, 'a-session');
});

test('ledger go on B takes up the worktree B has of the task branch at a path of its own, fast-forwarded, and names that path', async (t) => {
  const slug = 'move-own-path';
  const { b, commit } = await movedToB(t, slug);
  const own = path.join(b.h, 'elsewhere', slug);
  git(b.h, b.app, 'branch', slug, 'origin/main');
  git(b.h, b.app, 'worktree', 'add', '--quiet', own, slug);

  const ran = await runHere(b, ['go', slug, '--session', 'b-session']);

  assert.equal(ran.status, 0, `stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  assert.equal(git(b.h, own, 'rev-parse', 'HEAD'), commit);
  assert.equal(existsSync(worktreeOf(b, slug)), false, 'a second worktree was made');
  const { location } = parseLedger(await shown(b, slug));
  assert.equal(location.worktree, own);
  assert.equal(location.moved, undefined);
  assert.equal(location.claim?.session, 'b-session');
});

test('ledger go on B refuses the worktree B has of the task branch when another task on B names it, and changes nothing', async (t) => {
  const slug = 'move-held-path';
  const { b } = await movedToB(t, slug);
  const held = path.join(b.h, 'elsewhere', slug);
  git(b.h, b.app, 'branch', slug, 'origin/main');
  git(b.h, b.app, 'worktree', 'add', '--quiet', held, slug);
  ok(await runHere(b, ['task', 'new', '--here', 'move-holder'], { cwd: held }));

  const ran = await runHere(b, ['go', slug, '--session', 'b-session']);

  assert.notEqual(ran.status, 0, ran.stdout);
  assert.match(ran.stderr, /move-holder/);
  assert.equal(existsSync(worktreeOf(b, slug)), false, 'a worktree was made');
  const location = await locationOf(b, slug);
  assert.notEqual(location.moved, undefined);
  assert.equal(location.claim?.session, 'a-session');
  assert.equal((await locationOf(b, 'move-holder')).worktree, held);
});
