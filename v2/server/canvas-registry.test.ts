import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { CanvasRegistry } from '../core/canvas-registry.js';
import { PlanningStore } from '../core/planning.js';
import { startFixtureServer } from './server.js';

const a = 'a'.repeat(32), b = 'b'.repeat(32);
function seed(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'canvas-port-'));
  const path = join(root, 'planning.sqlite');
  const store = PlanningStore.create(path);
  t.after(() => { store.close(); rmSync(root, { recursive: true }); });
  for (const spaceId of ['s', 'elsewhere']) store.apply({ action: 'create-space', operation: spaceId, spaceId, title: spaceId });
  for (const id of ['x', 'y', 'note', 'other'])
    store.createAndPlace({ action: 'create', id, operation: id, title: id, kind: id === 'note' ? 'idea' : 'task' },
      id === 'other' ? 'elsewhere' : 's', id + '-place');
  return { store, path };
}

test('closed tabs go offline despite agent traffic and recycled numbers reject former identities', t => {
  const { path } = seed(t);
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  let now = 100;
  const registry = new CanvasRegistry(db, () => now);
  const one = registry.sync(a, 's');
  const target = { identity: one.identity, spaceId: 's', action: 'highlight', target: 'x' };
  assert.equal(one.revision, 0);
  now += 1000;
  assert.ok(registry.send(one.number, target).cue);
  now += 15_000;
  assert.equal(registry.read(one.number).cue, null);
  now += 4000;
  assert.throws(() => registry.read(one.number), /unavailable/);
  assert.throws(() => registry.send(one.number, target), /unavailable/);
  assert.notEqual(registry.sync(b, 's').number, one.number);
  assert.deepEqual(registry.sync(a, 's'), one);
  now += 86_400_001;
  const reused = registry.sync('c'.repeat(32), 's');
  assert.equal(reused.number, one.number);
  assert.notEqual(reused.identity, one.identity);
  assert.throws(() => registry.send(one.number, target), /Stale/);
});

test('shared database with nested rollback, read-only reader and placement removal fencing', t => {
  const { path, store } = seed(t);
  const one = store.canvases.sync(a, 's');
  const reader = PlanningStore.openReadOnly(path);
  t.after(() => reader.close());
  assert.deepEqual(reader.canvases.read(one.number), one);
  const update = { revision: 0, itemIds: ['x','y'] };
  assert.throws(() => store.writeBatch(() => {
    store.canvases.sync(a, 's', update);
    assert.equal(store.canvases.read(one.number).revision, 1);
    throw Error('rollback');
  }), /rollback/);
  assert.deepEqual(store.canvases.read(one.number), one);
  store.canvases.sync(a, 's', update);
  store.apply({ action: 'remove-placement', operation: 'remove', itemId: 'x', spaceId: 's', revision: 1 });
  store.apply({ action: 'add-placement', operation: 'restore', itemId: 'x', spaceId: 's', revision: 2 });
  assert.deepEqual(reader.canvases.read(one.number), { ...one, itemIds: ['y'], revision: 2 });
});

test('two addressed HTTP tabs share tasks but isolate selection and navigation', async t => {
  const { store } = seed(t);
  const { server, url } = await startFixtureServer(store, '.');
  t.after(() => { server.close(); });
  const path = url + '/api/canvases';
  async function post(body: unknown, suffix = '', status = 200) {
    const response = await fetch(path + suffix, { method: 'POST', headers: {
      origin: url, 'content-type': 'application/json', 'x-ledger-fixture': '1',
    }, body: JSON.stringify(body) });
    assert.equal(response.status, status);
    return response.json();
  }
  const registration = { session: a, spaceId: 's' };
  const first = await post(registration);
  assert.equal(first.identity.length, 36);
  assert.equal('session' in first, false);
  const second = await post({ ...registration, session: b });
  assert.notEqual(first.number, second.number);
  const dest = '/' + String(first.number).padStart(3, '0');
  const target = { spaceId: 's', identity: first.identity };
  for (const itemIds of [['other'], ['note'], ['x','x'], [null]])
    await post({ ...registration, itemIds, revision: 0 }, '', 400);
  const selected = await post({ ...registration, itemIds: ['x'], revision: 0 });
  assert.deepEqual(selected.itemIds, ['x']);
  assert.deepEqual(await (await fetch(path + dest)).json(), selected);
  await post({ ...target, itemIds: [], revision: 0 }, dest, 409);
  const multi = await post({ ...target, itemIds: ['y','x'], revision: 1 }, dest);
  assert.deepEqual(multi.itemIds, ['y','x']);
  for (const action of ['highlight','focus','open']) {
    const result = await post({ ...target, action, target: action === 'open' ? 'elsewhere' : 'x' }, dest);
    const current = await post(registration);
    assert.equal(current.cue, result.cue);
    assert.equal(JSON.parse(result.cue).action, action);
    assert.deepEqual(await post({ ...registration, session: b }), second);
  }
  const moved = await post({ ...registration, spaceId: 'elsewhere' });
  assert.deepEqual(moved.itemIds, []);
  assert.equal(moved.cue, null);
  assert.equal(moved.revision, 3);
  await post({ ...target, action: 'focus', target: 'x' }, dest, 409);
  await post({ ...registration, revision: 2, itemIds: ['y'] }, '', 409);
  assert.equal((await fetch(url + '/api/spaces/s/agent-selection')).status, 404);
  assert.equal((await fetch(path, { method: 'POST', body: JSON.stringify(registration) })).status, 403);
});
