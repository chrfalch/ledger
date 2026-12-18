import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { FollowStore } from '../follow/store.js';
import { openFixture } from './fixture.js';
import { startFixtureServer } from './server.js';

async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-view-'));
  const store = openFixture(dir);
  const file = join(dir, 'pr-inbox.sqlite');
  const { server, url } = await startFixtureServer(store, dir, 0, undefined, undefined, undefined, undefined, undefined, undefined, file);
  t.after(() => { server.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  const get = (path: string) => fetch(url + path);
  const post = (path: string, data: unknown, marker = '1') => fetch(url + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Ledger-Fixture': marker }, body: JSON.stringify(data),
  });
  return { get, post, store, file };
}

test('explicit agent selection is independent of layout and cannot overwrite a newer choice', async t => {
  const { get, post, store } = await setup(t);
  const path = '/api/spaces/canvas/agent-selection';
  const before = store.view('canvas');
  const edit = { itemId: 'shared-layout', revision: 0 };
  assert.deepEqual(await (await get(path)).json(), { itemId: null, revision: 0 });
  assert.equal((await post(path, edit, '0')).status, 403);
  for (const body of [{ ...edit, extra: true }, { ...edit, revision: -1 }, { ...edit, itemId: 'baseline' },
    { ...edit, itemId: 'inbox' }, { revision: 0 }]) assert.equal((await post(path, body)).status, 400);
  assert.deepEqual(await (await post(path, edit)).json(), { itemId: 'shared-layout', revision: 1 });
  assert.equal((await post(path, { revision: 0, itemId: null })).status, 409);
  assert.deepEqual(await (await get('/api/spaces/release/agent-selection')).json(), { itemId: null, revision: 0 });
  assert.equal((await get('/api/spaces/gone/agent-selection')).status, 404);
  store.agentSelection('canvas', { itemId: 'keyboard', revision: 1 });
  assert.deepEqual(await (await get(path)).json(), { itemId: 'keyboard', revision: 2 });
  assert.deepEqual(await (await post(path, { itemId: null, revision: 2 })).json(), { itemId: null, revision: 3 });
  assert.deepEqual(store.view('canvas'), before);
});

test('PR inbox serves only summaries, and a read receipt changes no PR state', async t => {
  const { get, post, file } = await setup(t);
  const path = '/api/pr-inbox';
  const read = path + '/read';
  assert.deepEqual(await (await get(path)).json(), { unread: 0, cursor: 0, items: [] });
  const db = new DatabaseSync(file);
  const store = new FollowStore(db);
  const ref = { repo: 'test/project', repoId: 'repo', number: 1 };
  store.follow(ref, 'keyboard');
  store.observe(ref, { at: 1, head: 'a'.repeat(40), state: 'open', checks: 'unknown', reviews: 'private', comments: 'private' });
  const before = store.get(ref);
  const page = await (await get(path + '?after=0')).json();
  assert.equal(page.unread, 1);
  assert.equal(page.items[0].url, 'https://github.com/test/project/pull/1');
  assert.doesNotMatch(JSON.stringify(page), /private/);
  const entry = { cursor: page.cursor };
  assert.equal((await post(read, entry, '0')).status, 403);
  assert.equal((await post(read, { ...entry, merge: true })).status, 400);
  assert.equal((await post(read, { cursor: 1 })).status, 404);
  for (let i = 0; i < 2; i++) assert.deepEqual(await (await post(read, entry)).json(), { ...entry, read: true });
  assert.equal((await (await get(path)).json()).unread, 0);
  assert.deepEqual(store.get(ref), before);
  assert.equal(store.unread('other').unread, 1);
  db.close();
});
