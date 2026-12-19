import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { FollowStore, type Followed } from './store.js';
import { run } from './cli.js';

test('explicit reads only, standalone and linked, offline recovery, identity guard and local unfollow', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = new FollowStore(db);
  const target = 'owner/Example#42';
  const ref = { repoId: 'repo1', repo: 'owner/example', number: 42 };
  const observation = { at: 1, head: 'a'.repeat(40), state: 'open' as const, checks: 'PENDING', reviews: 'a', comments: 'b' };
  let calls = 0;
  const read = async () => { calls++; return { ref, observation }; };
  await run(store, ['follow', target], read);
  await run(store, ['follow', target, 'task'], read);
  const cursor = store.changes().cursor;
  await run(store, ['check', target], read);
  assert.deepEqual(await run(store, ['changes', String(cursor)], read), { cursor, events: [] });
  await assert.rejects(run(store, ['check', target], async () => { throw Error('offline'); }), /offline/);
  await assert.rejects(run(store, ['check', target], async () => ({ ref: { ...ref, repoId: 'other' }, observation })), /identity/);
  assert.ok(store.get(ref)?.gapAt);
  observation.at = Date.now() + 100;
  await run(store, ['check', target], read);
  assert.deepEqual(store.changes(cursor).events.map(e => e.kind), ['gap', 'reconnect']);
  await run(store, ['unfollow', target, 'task'], read);
  assert.equal((await run(store, ['list'], read) as Followed[])[0].standalone, true);
  await run(store, ['unfollow', target], read);
  await assert.rejects(run(store, ['check', target], read), /not followed/);
  assert.equal(calls, 4);
});

test('local inbox pages existing changes once and preserves independent read receipts across restart', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-inbox-'));
  const file = join(dir, 'follow.sqlite');
  let db = new DatabaseSync(file);
  t.after(() => { db.close(); rmSync(dir, { recursive: true }); });
  let store = new FollowStore(db);
  const local = (...args: string[]) => run(store, args, async () => assert.fail('unexpected GitHub read'));
  const ref = { repoId: 'R1', repo: 'owner/example', number: 42 };
  const snapshot = { at: 1, head: 'a', state: 'open' as const, checks: 'ok', reviews: 'r', comments: 'c' };
  store.follow(ref);
  store.observe(ref, snapshot);
  store.follow(ref, 'one');
  store.follow(ref, 'two');
  store.observe(ref, { ...snapshot, at: 2 });
  store.gap(ref, 3);
  store.gap(ref, 4);
  store.observe(ref, { ...snapshot, at: 5 });
  store.unfollow(ref, 'one');
  const history = store.changes();
  assert.deepEqual(await local('unread', 'a'), { unread: 3 });
  const url = 'https://github.com/owner/example/pull/42';
  assert.deepEqual(store.inbox('a', 0, 1), { cursor: 2, items: [
    { cursor: 2, kind: 'observe', standalone: true, tasks: [], url, at: 1 },
  ] });
  assert.deepEqual(await local('inbox', 'a', '2'), store.inbox('a', 2));
  assert.deepEqual(store.inbox('a', 2).items.map(i => i.kind), ['gap', 'reconnect']);
  assert.deepEqual(await local('item', 'a', '5', 'my space'), {
    cursor: 5, read: false, kind: 'gap', url, record: history.events[4].record,
    links: ['#my%20space?task=one', '#my%20space?task=two'],
  });
  assert.deepEqual(await local('unread', 'a'), { unread: 3 });
  for (const cursor of ['1', '99', '-1', '0', '1e1'])
    await assert.rejects(local('mark-read', 'a', cursor));
  await assert.rejects(local('unread', ''));
  await local('mark-read', 'a', '5');
  db.close();
  db = new DatabaseSync(file);
  store = new FollowStore(db);
  assert.equal(store.item('a', 5).read, true);
  assert.deepEqual(await local('mark-read', 'a', '5'), { cursor: 5, read: true });
  assert.deepEqual(store.inbox('a').items.map(i => i.cursor), [2, 6]);
  assert.equal(store.unread('a').unread, 2);
  assert.equal(store.unread('b').unread, 3);
  assert.equal(store.item('b', 5).read, false);
  assert.deepEqual(store.changes(), history);
});

test('connector identity requires a matching numeric repository ID', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = new FollowStore(db);
  const ref = { repoId: '123', repo: 'owner/example', number: 42 };
  store.follow(ref);
  const read = async () => ({ ref: { ...ref, repoId: 'R_opaque' }, databaseId: 123,
    observation: { at: 1, head: 'a'.repeat(40), state: 'open' as const, checks: 'unknown', reviews: 'a', comments: 'b' } });
  const args = ['check', 'owner/example#42'];
  await run(store, args, read);
  assert.equal(store.get(ref)?.observation?.state, 'open');
  await assert.rejects(run(store, args, async () => ({ ...await read(), databaseId: 124 })), /identity/);
});

test('only explicit check-required fetches branch rules and a later plain refresh drops prior evidence', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = new FollowStore(db);
  const ref = { repo: 'org/demo', repoId: 'R_1', number: 2 };
  const target = 'org/demo#2';
  const head = 'a'.repeat(40);
  let at = 10;
  const read = async () => ({ ref, observation: { at: at++, head, base: 'main', merged: false,
    state: 'open' as const, draft: false, checks: 'SUCCESS', comments: 'c', reviews: 'r' } });
  let calls = 0;
  const connection = (nodes: object[]) => ({ nodes, totalCount: nodes.length, pageInfo: { hasNextPage: false } });
  const runner = async () => {
    calls++;
    return JSON.stringify({ data: { repository: { id: ref.repoId, pullRequest: {
      number: ref.number, headRefOid: head, baseRefName: 'main',
      baseRef: { branchProtectionRule: { requiresStatusChecks: true, requiredStatusChecks: [{ context: 'test', app: null }] },
        rules: connection([]) },
      commits: { nodes: [{ commit: { oid: head, statusCheckRollup: { contexts: connection([
        { __typename: 'StatusContext', context: 'test', isRequired: true, state: 'PENDING' },
      ]) } } }] },
    } } } });
  };
  await run(store, ['follow', target], read, runner);
  assert.equal(calls, 0);
  await run(store, ['check-required', target], read, runner);
  assert.deepEqual(store.get(ref)?.observation?.checksEvidence?.required, ['pending']);
  await run(store, ['check', target], read, runner);
  assert.equal(store.get(ref)?.observation?.checksEvidence, undefined);
  assert.equal(calls, 1);
});
