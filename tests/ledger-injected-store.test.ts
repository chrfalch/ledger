import assert from 'node:assert/strict';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fakeRepository, fakeWorktreeTask, home, ledgerText, lineWith, ok, repoKeyOf, runInProcessWith, useFakeGit, worktreeOf } from './ledger-core-fixtures.js';
import type { LedgerStore } from '../tools/ledger/store.js';
import { memoryStore } from './memory-store.js';

/**
 * A HOME whose only ledgers are in a memory store, which each run is given in place of the store the settings name, and
 * a fake repo app: a command that reads any other store finds nothing. The run's store counts its closes, as the memory
 * store has no close of its own, and a run must leave the store it was given open.
 */
function injected(t: TestContext) {
  const h = home(t);
  const app = fakeRepository(useFakeGit(t), h, path.join(h, 'repos/app'));
  const store = memoryStore({ home: h, hostLabels: true });
  let closes = 0;
  const given: LedgerStore = { ...store, close: () => void closes++ };
  const run = (cwd: string, ...args: string[]) => runInProcessWith(h, cwd, { store: given }, ...args);
  return { h, app, key: repoKeyOf(app), store, run, closes: () => closes };
}

test('the status line reads the injected store', async (t) => {
  const { h, app, store, run, closes } = injected(t);
  fakeWorktreeTask(useFakeGit(t), h, app, { slug: 'live' }, { store });

  assert.match(ok(await run(app, 'statusline', worktreeOf(app, 'live'))), /\blive\b/);
  assert.equal(closes(), 0, 'the run closed the store it was given');
});

test('ledger hosts lists the host records of the injected store', async (t) => {
  const { app, store, run, closes } = injected(t);
  store.hosts.write({ host: 'studio', claims: [], repos: {}, writtenAt: '2026-12-01T10:00:00.000Z' });

  const { hosts } = JSON.parse(ok(await run(app, 'hosts', '--json'))) as { hosts: { host: string }[] };
  assert.deepEqual(
    hosts.map(({ host }) => host),
    ['studio'],
  );
  assert.equal(closes(), 0, 'the run closed the store it was given');
});

test('store migrate --repo-ids --dry-run plans the moves of the ledgers in the injected store', async (t) => {
  const { app, store, run, closes } = injected(t);
  store.backlog.write('app', 'fix-login', ledgerText({ slug: 'fix-login', main: app }));

  const ran = await run(app, 'store', 'migrate', '--repo-ids', '--dry-run');
  assert.match(lineWith(ran.stdout, 'fix-login'), /would move/);
  assert.equal(closes(), 0, 'the run closed the store it was given');
});

test('store migrate --pending names the moves the ledgers of the injected store wait for', async (t) => {
  const { app, key, store, run, closes } = injected(t);
  store.backlog.write('app', 'fix-login', ledgerText({ slug: 'fix-login', main: app }));

  const { moves } = JSON.parse(ok(await run(app, 'store', 'migrate', '--pending', '--json'))) as { moves: { from: string; to: string }[] };
  const move = moves.find(({ from }) => from.includes('fix-login')) ?? assert.fail(`no move names fix-login: ${JSON.stringify(moves)}`);
  assert.ok(move.to.includes(key), JSON.stringify(move));
  assert.equal(closes(), 0, 'the run closed the store it was given');
});

test('store repair reports an active task of the injected store whose folder is gone', async (t) => {
  const { app, key, store, run, closes } = injected(t);
  const worktree = worktreeOf(app, 'fix-login');
  store.active.write(key, 'fix-login', ledgerText({ slug: 'fix-login', main: app, worktree, branch: 'me/fix-login' }));

  const ran = await run(app, 'store', 'repair');
  assert.equal(ran.status, 1, `${ran.stdout}${ran.stderr}`);
  assert.ok(lineWith(ran.stdout, 'fix-login').includes(worktree), ran.stdout);
  assert.equal(closes(), 0, 'the run closed the store it was given');
});
