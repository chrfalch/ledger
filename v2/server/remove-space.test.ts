import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openFixture } from './fixture.js';
import { startFixtureServer } from './server.js';

test('space removal checks the snapshot, preserves shared placements and survives restart', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'remove-space-'));
  let store = openFixture(dir);
  const { server, url } = await startFixtureServer(store, dir);
  t.after(async () => {
    server.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const endpoint = url + '/api/removed-spaces';
  const change = (action: string, revision: number, tag?: string | null) => fetch(endpoint, {
    method: 'POST', headers: { 'X-Ledger-Fixture': '1', 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'canvas', action, revision, tag }),
  });
  const get = () => fetch(url + '/api/spaces/canvas');
  const stale = (await get()).headers.get('X-Ledger-View');
  store.apply({ action: 'rename', operation: 'edit', id: 'keyboard', title: 'Edited', revision: 1 });
  assert.equal((await change('remove', 1, stale)).status, 409);
  const session = 'a'.repeat(32);
  const canvas = store.canvases.sync(session, 'canvas');
  const before = store.view('canvas')!;
  const other = store.view('release');
  const tag = (await get()).headers.get('X-Ledger-View');
  assert.equal((await change('remove', 1, tag)).status, 200);
  assert.equal((await get()).status, 404);
  assert.throws(() => store.canvases.read(canvas.number), /unavailable/);
  assert.throws(() => store.canvases.sync(session, 'canvas'), /Unknown space/);
  assert.equal(store.canvases.sync(session, 'release').spaceId, 'release');
  assert.equal(store.getPlacement('canvas', 'keyboard'), undefined);
  assert.equal((await change('restore', 1)).status, 409);
  assert.equal((await change('restore', 2)).status, 200);
  assert.equal((await change('remove', 1, tag)).status, 409);
  store.setSpaceRemoved('canvas', 3, true);
  store.close();
  store = openFixture(dir);
  assert.deepEqual(store.listSpaces().map(s => s.id), ['release']);
  assert.equal(store.removedSpaces()[0].revision, 4);
  assert.deepEqual(store.view('release'), other);
  assert.throws(() => store.apply({ action: 'rename-space', operation: 'late', spaceId: 'canvas', title: 'Late', revision: 4 }), /removed/);
  store.setSpaceRemoved('canvas', 4, false);
  assert.deepEqual(store.view('canvas')!.entries, before.entries);
  assert.deepEqual(store.removedSpaces(), []);
});

test('space removal protects a newly added branch and enforces parent-first restore', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'remove-branch-'));
  const store = openFixture(dir);
  const { server, url } = await startFixtureServer(store, dir);
  t.after(async () => {
    server.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const change = (id: string, action: string, revision: number, tag?: string | null) =>
    fetch(url + '/api/removed-spaces', {
      method: 'POST', headers: { 'X-Ledger-Fixture': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, action, revision, tag }),
    });
  const tag = (await fetch(url + '/api/spaces/canvas')).headers.get('X-Ledger-View');
  store.apply({ action: 'create-space', operation: 'add-child', spaceId: 'child', title: 'Child', parentSpaceId: 'canvas' });
  const refusal = await change('canvas', 'remove', 1, tag);
  assert.equal(refusal.status, 409);
  assert.match(await refusal.text(), /child spaces/);
  store.setSpaceRemoved('child', 1, true);
  store.setSpaceRemoved('canvas', 1, true);
  const restore = await change('child', 'restore', 2);
  assert.equal(restore.status, 409);
  assert.match(await restore.text(), /parent space/);
  assert.equal((await change('canvas', 'restore', 2)).status, 200);
  assert.equal((await change('child', 'restore', 2)).status, 200);
  assert.equal(store.view('child')?.space.parentSpaceId, 'canvas');
});
