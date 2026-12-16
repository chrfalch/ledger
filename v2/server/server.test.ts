import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Space, SpaceView } from '../core/planning.js';
import { openFixture } from './fixture.js';
import { startFixtureServer } from './server.js';

test('loopback fixture serves planning data, validates requests, and persists commands', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ledger-server-test-'));
  const fixture = join(directory, 'fixture');
  const dist = join(directory, 'dist');
  try {
    await mkdir(join(dist, 'assets'), { recursive: true });
    await writeFile(join(dist, 'index.html'), '<h1>Canvas</h1>');
    await writeFile(join(dist, 'assets', 'canvas-hash.js'), 'export {};');
    await writeFile(join(dist, 'debug.txt'), 'private');
    await symlink(join(dist, 'debug.txt'), join(dist, 'assets', 'debug.js'));
    await symlink(join(directory, 'fixture', 'planning.sqlite'), join(dist, 'assets', 'outside.js'));

    const run = async (check: (url: string) => Promise<void>) => {
      const store = openFixture(fixture);
      try {
        const { server, url } = await startFixtureServer(store, dist);
        try {
          assert.equal(new URL(url).hostname, '127.0.0.1');
          await check(url);
        } finally {
          await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        }
      } finally {
        store.close();
      }
    };

    const command = { action: 'rename', operation: 'test-rename', id: 'shared-layout', revision: 1, title: 'Review layout' };
    const headers = { 'X-Ledger-Fixture': '1', 'Content-Type': 'application/json' };
    const post = (url: string, body: string, requestHeaders = headers) =>
      fetch(url + '/api/commands', { method: 'POST', headers: requestHeaders, body });
    const result = { id: 'shared-layout', kind: 'task', revision: 2, title: 'Review layout' };

    await run(async url => {
      const spaces = await (await fetch(url + '/api/spaces')).json() as Space[];
      assert.deepEqual(spaces.map(space => space.id), ['canvas', 'release']);
      const views = await Promise.all(spaces.map(async space =>
        await (await fetch(url + '/api/spaces/' + space.id)).json() as SpaceView));
      for (const { entries } of views) {
        const positions = entries.map(entry => JSON.stringify(entry.placement.position));
        assert.equal(new Set(positions).size, entries.length, 'seed cards need distinct positions');
      }
      const shared = views.map(view => view.entries.find(entry => entry.item.id === command.id)!);
      assert.deepEqual(shared[0].item, shared[1].item);
      assert.notDeepEqual(shared[0].placement.position, shared[1].placement.position);
      assert.equal(await (await fetch(url)).text(), '<h1>Canvas</h1>');
      assert.equal(await (await fetch(url + '/assets/canvas-hash.js')).text(), 'export {};');
      for (const path of ['/debug.txt', '/assets/debug.js', '/assets/outside.js', '/assets/%2foutside.js', '/api/spaces/missing']) {
        const response = await fetch(url + path);
        assert.equal(response.status, 404);
        assert.equal(typeof (await response.json()).error, 'string');
      }
      assert.equal((await fetch(url + '/api/spaces', { headers: { Origin: 'http://evil.example' } })).status, 403);
      assert.equal(await new Promise((resolve, reject) => {
        request(url + '/api/spaces', { headers: { Host: 'localhost:' + new URL(url).port } }, response => {
          response.resume();
          resolve(response.statusCode);
        }).on('error', reject).end();
      }), 403);
      assert.equal((await post(url, '{}', { ...headers, 'X-Ledger-Fixture': '0' })).status, 403);
      assert.equal((await post(url, '{}', { ...headers, 'Content-Type': 'text/plain' })).status, 415);
      assert.equal((await post(url, '{')).status, 400);
      assert.equal((await post(url, ' '.repeat(17_000))).status, 413);
      assert.equal(await new Promise((resolve, reject) => {
        const oversized = request(url + '/api/commands', { method: 'POST', headers }, response => {
          response.resume();
          resolve(response.statusCode);
        }).on('error', reject);
        oversized.write(' '.repeat(17_000));
        oversized.end();
      }), 413);
      const renamed = await fetch(url + '/api/commands', {
        method: 'POST', headers: { ...headers, Origin: url }, body: JSON.stringify(command),
      });
      assert.equal(renamed.status, 200);
      assert.deepEqual(await renamed.json(), result);
      assert.equal((await post(url, JSON.stringify({ ...command, operation: 'stale' }))).status, 409);
    });

    await run(async url => {
      const view = await (await fetch(url + '/api/spaces/release')).json() as SpaceView;
      assert.deepEqual(view.entries.find(entry => entry.item.id === command.id)?.item, result);
      assert.deepEqual(await (await post(url, JSON.stringify(command))).json(), result);
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('HTTP promotion survives a lost response and links only in the selected space', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ledger-row-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = openFixture(directory);
  t.after(() => store.close());
  const { server, url } = await startFixtureServer(store, directory);
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const send = (command: object) => fetch(url + '/api/commands', {
    method: 'POST', headers: { 'X-Ledger-Fixture': '1', 'Content-Type': 'application/json', Origin: url },
    body: JSON.stringify(command),
  });
  const parentId = 'shared-layout';
  const rowId = 'test-layout';
  const childId = 'layout-child';
  const create = { action: 'create-row', operation: 'row', parentId, rowId, revision: 0, title: 'Verify layout' };
  assert.equal((await send(create)).status, 200);
  const promote = { action: 'promote-row', operation: 'promote', parentId, rowId, revision: 1, childId };
  const lost = await send(promote);
  await lost.body?.cancel();
  const retry = await send(promote);
  assert.equal(retry.status, 200);
  assert.equal((await retry.json() as { child: { id: string } }).child.id, childId);
  assert.equal((await send({ ...promote, operation: 'second' })).status, 409);
  assert.equal((await send({
    action: 'add-placement', operation: 'place', spaceId: 'canvas', itemId: childId, revision: 0,
  })).status, 200);
  for (const space of ['canvas', 'release']) {
    const view = await (await fetch(url + '/api/spaces/' + space)).json() as SpaceView;
    const row = view.entries.find(entry => entry.item.id === parentId)?.rows?.[0];
    assert.equal(row?.promoted, true);
    assert.equal(row?.childId, space === 'canvas' ? childId : undefined);
    assert.equal(view.entries.filter(entry => entry.item.id === childId).length, space === 'canvas' ? 1 : 0);
  }
});

test('a cycle through an unplaced task never exposes its path to the canvas', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ledger-cycle-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = openFixture(directory);
  t.after(() => store.close());
  const { server, url } = await startFixtureServer(store, directory);
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const edge = { action: 'add-dependency', revision: 0 } as const;
  store.apply({ ...edge, operation: 'first', taskId: 'keyboard', dependsOn: 'baseline' });
  store.apply({ ...edge, operation: 'second', taskId: 'baseline', dependsOn: 'shared-layout' });
  const view = await fetch(url + '/api/spaces/canvas');
  assert.doesNotMatch(await view.text(), /baseline|dependencyIds|dependencyRevisions/);
  const rejected = await fetch(url + '/api/commands', {
    method: 'POST', headers: { 'X-Ledger-Fixture': '1', 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...edge, operation: 'third', taskId: 'shared-layout', dependsOn: 'keyboard' }),
  });
  assert.equal(rejected.status, 400);
  assert.deepEqual(await rejected.json(), { error: 'This change would create a cycle' });
  assert.equal(store.getDependency('shared-layout', 'keyboard'), undefined);
});
