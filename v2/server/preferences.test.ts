import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openFixture } from './fixture.js';
import { startFixtureServer } from './server.js';

test('view settings survive reopen without leaking across spaces, viewers or planning history', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-preferences-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const viewer = 'a'.repeat(32);
  const prefs = { flow: true, flowCamera: { x: 1, y: 2, zoom: 0.8 }, states: ['working'], camera: { x: 2, y: -15.5, zoom: 0.2 },
    filterLayout: [['keyboard', 17, 54]], collapsed: true, related: 'shared-layout', panel: 'activity' };
  const store = openFixture(dir);
  const before = store.view('canvas');
  const history = store.activity('canvas');
  const { server, url } = await startFixtureServer(store, dir);
  const get = (space: string, id = viewer) => fetch(url + '/api/preferences/' + space, {
    headers: { 'X-Ledger-Viewer': id },
  });
  const save = (value: unknown, fixture = '1') => fetch(url + '/api/preferences/canvas', {
    method: 'POST', body: JSON.stringify(value),
    headers: { 'Content-Type': 'application/json', 'X-Ledger-Fixture': fixture, 'X-Ledger-Viewer': viewer },
  });
  try {
    assert.equal(await (await get('canvas')).json(), null);
    assert.equal((await get('missing')).status, 404);
    assert.equal((await get('canvas', 'bad')).status, 400);
    assert.equal((await save(prefs, '0')).status, 403);
    assert.equal((await save(prefs)).status, 200);
    const selection = { states: ['working'], collapsed: false, selected: 'shared-layout' };
    assert.equal((await save(selection)).status, 200);
    assert.deepEqual(await (await get('canvas')).json(), selection);
    assert.equal((await save({ ...selection, selected: '../' })).status, 400);
    assert.equal((await save(prefs)).status, 200);
    for (const patch of [{ filterLayout: [['keyboard', 1, 2], ['keyboard', 3, 4]] },
      { filterLayout: [['bad/id', 0, 0]] }, { filterLayout: [['keyboard', '1', 0]] },
      { flow: 1 }, { flowCamera: { ...prefs.camera, zoom: -1 } }, { camera: { ...prefs.camera, zoom: -1 } }, { states: ['unknown'] },
      { states: ['idea', 'idea'] }, { panel: 'details' }, { selected: 'shared-layout' }, { placement: {} }, { related: '../' }]) {
      assert.equal((await save({ ...prefs, ...patch })).status, 400);
    }
    assert.deepEqual(await (await get('canvas')).json(), prefs);
    assert.equal(await (await get('canvas', 'b'.repeat(32))).json(), null);
    assert.equal(await (await get('release')).json(), null);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
  }
  const reopened = openFixture(dir);
  try {
    assert.deepEqual(reopened.preferences('canvas', viewer), prefs);
    assert.deepEqual(reopened.view('canvas'), before);
    assert.deepEqual(reopened.activity('canvas'), history);
  } finally {
    reopened.close();
  }
});
