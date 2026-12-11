import assert from 'node:assert/strict';
import { renameSync } from 'node:fs';
import test from 'node:test';
import { setLocationBullet } from '../tools/ledger/edit.js';
import { parseLedger } from '../tools/ledger/format.js';
import { openStore } from '../tools/ledger/open-store.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import { git } from './ledger-core-fixtures.js';
import { APP_KEY, failed, ledgerOkHere, runHere, type Machine } from './ledger-git-fixtures.js';
import { worktreeOf, shown, locationOf, startedOnA, onAAndB } from './ledger-task-move-shared.js';

// ------------------------------------------------------------------------------------------------- store timing

/** Moves the store's remote away, so that every sync of `m` fails. */
const storeUnreachable = (m: Machine): void => renameSync(m.bare, `${m.bare}.away`);

test('ledger task move pushes the store before it returns, so B sees the move on its next pull', async (t) => {
  const slug = 'move-store-pushed';
  const { a, b } = await onAAndB(t, slug);

  await ledgerOkHere(a, 'task', 'move', slug, '--to', 'machine-b');
  await ledgerOkHere(b, 'store', 'pull');

  const { location } = parseLedger(await shown(b, slug));
  assert.equal(location.host, 'machine-b');
  assert.equal(location.moved?.from, 'machine-a');
});

test('ledger task move whose store push fails still moves the task, and says B must wait for the store sync, and why', async (t) => {
  const slug = 'move-store-unpushed';
  const { a } = await onAAndB(t, slug);
  storeUnreachable(a);

  const ran = await runHere(a, ['task', 'move', slug, '--to', 'machine-b', '--json']);

  assert.equal(ran.status, 0, ran.stderr);
  const result = JSON.parse(ran.stdout) as { ok: boolean; to: string; unsynced?: string };
  assert.equal(result.to, 'machine-b');
  assert.ok(result.unsynced !== undefined && result.unsynced !== '', ran.stdout);
  assert.equal((await locationOf(a, slug)).host, 'machine-b');
});

test('ledger task move without --json says when the store did not sync, and that B must wait for it', async (t) => {
  const slug = 'move-store-unpushed-text';
  const { a } = await onAAndB(t, slug);
  storeUnreachable(a);

  const ran = await runHere(a, ['task', 'move', slug, '--to', 'machine-b']);

  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stdout, /store/);
  assert.match(ran.stdout, /machine-b cannot see the move until/);
  assert.match(ran.stdout, /ledger store sync/);
});

test('ledger task move on a store with no remote moves the task, and says B sees the move only if it shares this store', async (t) => {
  const slug = 'move-local-store';
  const { a } = await startedOnA(t, slug);

  const ran = await runHere(a, ['task', 'move', slug, '--to', 'machine-b', '--json']);

  assert.equal(ran.status, 0, ran.stderr);
  const result = JSON.parse(ran.stdout) as { unsynced?: string; localStore?: string };
  assert.equal(result.unsynced, undefined, ran.stdout);
  assert.match(result.localStore ?? '', /no remote/, ran.stdout);
  assert.match(result.localStore ?? '', /machine-b sees the move only if it shares this store/, ran.stdout);
  assert.equal((await locationOf(a, slug)).host, 'machine-b');
});

test('ledger task move without --json on a store with no remote says B sees the move only if it shares this store', async (t) => {
  const slug = 'move-local-store-text';
  const { a } = await startedOnA(t, slug);

  const ran = await runHere(a, ['task', 'move', slug, '--to', 'machine-b']);

  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stdout, /machine-b sees the move only if it shares this store/);
  assert.match(ran.stdout, new RegExp(`On machine-b, run: ledger go ${slug}`));
});

test('ledger go on B pulls the store once when the task names another machine, and so takes a move B has not pulled yet', async (t) => {
  const slug = 'move-go-pulls';
  const { a, b, commit } = await onAAndB(t, slug);
  await ledgerOkHere(a, 'task', 'move', slug, '--to', 'machine-b');
  await ledgerOkHere(a, 'store', 'sync');

  const ran = await runHere(b, ['go', slug, '--session', 'b-session']);

  assert.equal(ran.status, 0, `stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  assert.equal(git(b.h, worktreeOf(b, slug), 'rev-parse', 'HEAD'), commit);
  assert.equal((await locationOf(b, slug)).claim?.session, 'b-session');
});

/** The commit the store clone of `m` is at. */
const storeHead = (m: Machine): string => git(m.h, m.clone, 'rev-parse', 'HEAD');

test('ledger go on B of a task active on A and never moved pulls the store once, and still refuses it', async (t) => {
  const slug = 'move-pull-other';
  const { a, b } = await onAAndB(t, slug);
  await ledgerOkHere(a, 'task', 'new', `${slug}-later`, '--goal', 'Written on A since B last pulled.');
  await ledgerOkHere(a, 'store', 'sync');

  const message = failed(await runHere(b, ['go', slug, '--session', 'b-session']));

  assert.match(message, /on machine-a, which is not on this machine/, message);
  assert.equal(storeHead(b), storeHead(a), 'go did not pull the store');
});

for (const [kind, slug, spoil] of [
  [
    'that is lost',
    'move-no-pull-lost',
    async (a: Machine, lost: string): Promise<void> => {
      git(a.h, a.app, 'worktree', 'remove', '--force', worktreeOf(a, lost));
      await ledgerOkHere(a, 'store', 'repair', lost, '--lost');
    },
  ],
  ['whose worktree is gone', 'move-no-pull-gone', async (a: Machine, gone: string): Promise<void> => void git(a.h, a.app, 'worktree', 'remove', '--force', worktreeOf(a, gone))],
  [
    'whose worktree is gone and whose record names no host',
    'move-no-pull-hostless',
    async (a: Machine, hostless: string): Promise<void> => {
      git(a.h, a.app, 'worktree', 'remove', '--force', worktreeOf(a, hostless));
      const store = openStore(ledgerPaths(a.h), 'git', { backgroundSync: false });
      assert.ok(store.active.update(APP_KEY, hostless, (text) => setLocationBullet(text, 'host', undefined)));
      store.close?.();
      await ledgerOkHere(a, 'store', 'sync');
    },
  ],
] as const) {
  test(`ledger go on A of its task ${kind} refuses it with no pull of the store, as the record names no other machine`, async (t) => {
    const { a, b } = await onAAndB(t, slug);
    await spoil(a, slug);
    await ledgerOkHere(b, 'task', 'new', `${slug}-on-b`, '--goal', 'Written on B since A last pulled.');
    await ledgerOkHere(b, 'store', 'sync');
    const before = storeHead(a);

    const ran = await runHere(a, ['go', slug, '--session', 'a2-session']);

    assert.notEqual(ran.status, 0, `go started the task:\n${ran.stdout}`);
    assert.equal(storeHead(a), before, 'go pulled the store');
  });
}
