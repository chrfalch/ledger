import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PlanningStore } from '../core/planning.js';
import { startFixtureServer } from './server.js';

test('npm link routes refuse cross-task, cross-space, unsigned-origin and stale edits', async t => {
  const store = PlanningStore.memory();
  const spaceId = 'canvas', taskId = 'release';
  store.apply({ action: 'create-space', operation: 's', spaceId, title: 'Releases' });
  store.createAndPlace({ action: 'create', operation: 't', id: taskId, kind: 'task', title: 'Release' }, spaceId, 'place');
  const { server, url } = await startFixtureServer(store, process.cwd(), 0);
  t.after(() => { server.close(); store.close(); });
  const route = url + '/api/spaces/canvas/items/release/npm-links';
  const command = { action: 'link-npm', taskId, revision: 0, operation: 'attach',
    name: '@team/pkg', version: '1.0.0', kind: 'delivery' };
  const post = async (extra: object, headers = {}) => (await fetch(route, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Ledger-Fixture': '1', ...headers },
    body: JSON.stringify({ ...command, ...extra }),
  })).status;
  assert.equal(await post({}, { origin: 'https://other.example' }), 403);
  assert.equal(await post({}, { 'X-Ledger-Key': 'test' }), 403);
  assert.equal(await post({ taskId: 'other' }), 400);
  assert.equal(await post({ spaceId: 'other' }), 400);
  assert.equal(await post({ action: 'link-pr' }), 400);
  assert.equal((await fetch(route.replace('/release/', '/absent/'))).status, 404);
  assert.deepEqual(await (await fetch(route)).json(), []);
  assert.equal(await post({}), 200);
  assert.equal(await post({}), 200);
  assert.equal(await post({ operation: 'new' }), 409);
  assert.equal(store.readNpmRequirements(spaceId, taskId)[0].revision, 1);
});
