import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { ActivityPage, Space, SpaceView } from '../core/planning.js';
import { signal, signalSpace } from './attention.js';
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
      assert.deepEqual(await (await fetch(url + '/api/fleet')).json(), { machines: [], events: [] });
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

async function rowFixture(t: TestContext) {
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
  const pair = { ...promote, action: 'promote-and-place', spaceId: 'canvas', placementOperation: 'place' };
  return { store, url, send, parentId, childId, promote, pair };
}

test('HTTP creation and placement roll back and replay together', async t => {
  const { store, send } = await rowFixture(t);
  const command = {
    action: 'create-and-place', operation: 'new-card', id: 'card', kind: 'idea', title: 'Plan',
    spaceId: 'canvas', placementOperation: 'place-card',
  };
  assert.equal((await send({ ...command, spaceId: 'missing' })).status, 404);
  assert.equal(store.get(command.id), undefined);
  assert.equal((await send(command)).status, 200);
  assert.equal((await send(command)).status, 200);
  assert.equal((await send({ ...command, spaceId: 'release' })).status, 409);
  assert.equal(store.getPlacement('release', command.id), undefined);
  assert.equal(store.activity('canvas')!.entries.filter(e => e.itemId === command.id).length, 1);
});

test('HTTP promotion rolls back the row, child and receipts if placement fails', async t => {
  const { store, send, pair, childId } = await rowFixture(t);
  const before = store.view('canvas');
  assert.equal((await send({ ...pair, placementOperation: undefined })).status, 400);
  assert.equal((await send({ ...pair, extra: true })).status, 400);
  assert.equal((await send({ ...pair, spaceId: 'missing' })).status, 404);
  assert.equal((await send({ ...pair, placementOperation: 'row' })).status, 409);
  assert.deepEqual(store.view('canvas'), before);
  assert.equal(store.get(childId), undefined);
  assert.equal(store.getPlacement('canvas', childId), undefined);
  assert.equal((await send(pair)).status, 200);
});

test('HTTP promotion replays the pair after a lost reply and binds both operations to the destination', async t => {
  const { store, send, pair, childId, promote, parentId } = await rowFixture(t);
  const parent = store.getPlacement('canvas', parentId);
  const lost = await send(pair);
  assert.equal(lost.status, 200);
  await lost.body?.cancel();
  const placement = { spaceId: 'canvas', itemId: childId, revision: 1, position: null, folded: false, bookmarked: false };
  assert.deepEqual(store.getPlacement('canvas', childId), placement);
  const pinned = store.apply({
    ...placement, action: 'update-placement', operation: 'move', position: { x: 72, y: 345 },
  });

  const retry = await send(pair);
  assert.equal(retry.status, 200);
  const row = store.view('canvas')!.entries.find(e => e.item.id === parentId)!.rows![0];
  assert.equal(row.revision, 2);
  assert.deepEqual(await retry.json(), { row, child: store.get(childId) });
  assert.equal((await send({ ...pair, spaceId: 'release' })).status, 409);
  assert.equal((await send({ ...pair, placementOperation: 'other' })).status, 409);
  assert.equal((await send(promote)).status, 409);
  assert.equal((await send({
    action: 'add-placement', operation: pair.placementOperation, spaceId: 'canvas', itemId: childId, revision: 0,
  })).status, 409);
  assert.deepEqual(store.getPlacement('canvas', parentId), parent);
  assert.deepEqual(store.getPlacement('canvas', childId), pinned);
  assert.equal(store.getPlacement('release', childId), undefined);
});

test('standalone HTTP promotion remains replayable and separate from placement', async t => {
  const { store, url, send, parentId, childId, promote, pair } = await rowFixture(t);
  const lost = await send(promote);
  await lost.body?.cancel();
  const retry = await send(promote);
  assert.equal(retry.status, 200);
  assert.equal((await retry.json() as { child: { id: string } }).child.id, childId);
  assert.equal((await send({ ...promote, operation: 'second' })).status, 409);
  assert.equal((await send(pair)).status, 409);
  assert.equal(store.getPlacement('canvas', childId), undefined);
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

test('item history endpoint returns allowlisted revisions for placed items without linked private data', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ledger-history-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = openFixture(directory);
  t.after(() => store.close());
  const { server, url } = await startFixtureServer(store, directory, 0, undefined, undefined, directory);
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));

  const file = join(directory, 'canvas/shared-layout.json');
  const endpoint = url + '/api/spaces/canvas/items/shared-layout/execution';
  assert.equal(await (await fetch(endpoint)).json(), null);
  await mkdir(join(directory, 'canvas'));
  await writeFile(file, JSON.stringify({ run: '12121212-1234-5678-9012-121212121212', token: 'private',
    events: [{ sequence: 1, at: 10, source: 'worker', action: 'progress', state: 'claimed',
      label: 'private', reason: 'private', commit: 'private' }] }));
  const projection = await (await fetch(endpoint)).text();
  assert.match(projection, /Worker reported progress/);
  assert.doesNotMatch(projection, /private/);
  await writeFile(file, '{}');
  assert.equal((await fetch(endpoint)).status, 503);

  // Rename and promote an idea; layout, row, and dependency edits must not appear in item history.
  store.apply({ action: 'rename', operation: 'rename-inbox', id: 'inbox', revision: 1, title: 'Triage inbox notes' });
  store.apply({ action: 'promote', operation: 'promote-inbox', id: 'inbox', revision: 2 });
  store.apply({
    action: 'update-placement', operation: 'move-inbox', spaceId: 'canvas', itemId: 'inbox', revision: 2,
    position: { x: 40, y: 60 }, folded: true, bookmarked: true,
  });
  store.apply({ action: 'create-row', operation: 'inbox-row', parentId: 'inbox', rowId: 'row-1', revision: 0, title: 'Step' });
  store.apply({ action: 'add-dependency', operation: 'inbox-dep', taskId: 'inbox', dependsOn: 'keyboard', revision: 0 });

  const inboxHistory = await fetch(url + '/api/spaces/canvas/items/inbox/history');
  assert.equal(inboxHistory.status, 200);
  assert.deepEqual(await inboxHistory.json(), [
    { revision: 1, kind: 'idea', title: 'Preview captured inbox notes before promotion' },
    { revision: 2, kind: 'idea', title: 'Triage inbox notes' },
    { revision: 3, kind: 'task', title: 'Triage inbox notes' },
  ]);

  // Promoted child placed without its parent must omit parentId, sourceRowId, link, and completed.
  const secretParent = store.apply({
    action: 'create', operation: 'secret-parent', id: 'private-parent', kind: 'task', title: 'Private parent',
  });
  store.apply({
    action: 'create-row', operation: 'secret-row', parentId: secretParent.id, rowId: 'private-origin-row',
    revision: 0, title: 'Initial child', link: 'https://example.invalid/private-thread', completed: true,
  });
  store.apply({
    action: 'promote-row', operation: 'promote-secret', parentId: secretParent.id, rowId: 'private-origin-row',
    revision: 1, childId: 'public-child',
  });
  store.apply({
    action: 'rename', operation: 'rename-child', id: 'public-child', revision: 1, title: 'Public child',
  });
  const placed = store.apply({
    action: 'add-placement', operation: 'place-child', spaceId: 'canvas', itemId: 'public-child', revision: 0,
  });

  const childResponse = await fetch(url + '/api/spaces/canvas/items/public-child/history');
  assert.equal(childResponse.status, 200);
  const childText = await childResponse.text();
  assert.doesNotMatch(childText, /private-parent|private-origin-row|private-thread|parentId|sourceRowId|link|completed/);
  assert.deepEqual(JSON.parse(childText), [
    { revision: 1, kind: 'task', title: 'Initial child' },
    { revision: 2, kind: 'task', title: 'Public child' },
  ]);

  // Unplaced, cross-space, removed, unknown, invalid, and non-GET requests are rejected.
  store.apply({
    action: 'remove-placement', operation: 'remove-child', spaceId: 'canvas', itemId: 'public-child',
    revision: placed.revision,
  });
  for (const path of [
    '/api/spaces/canvas/items/private-parent/execution',
    '/api/spaces/canvas/items/public-child/execution',
    '/api/spaces/canvas/items/private-parent/history',
    '/api/spaces/canvas/items/baseline/history',
    '/api/spaces/canvas/items/public-child/history',
    '/api/spaces/canvas/items/missing/history',
    '/api/spaces/missing/items/inbox/history',
    '/api/spaces/canvas/items/inbox/history?extra=1',
  ]) {
    const response = await fetch(url + path);
    assert.equal(response.status, 404, path);
    assert.equal(typeof (await response.json()).error, 'string');
  }
  assert.equal((await fetch(url + '/api/spaces/canvas/items/inbox/history', {
    method: 'POST', headers: { 'X-Ledger-Fixture': '1', 'Content-Type': 'application/json' }, body: '{}',
  })).status, 404);
  assert.equal((await fetch(url + '/api/spaces/canvas/items/inbox/history', {
    headers: { Origin: 'http://evil.example' },
  })).status, 403);
});

test('HTTP activity validates the entire query and serves only loopback GETs for known spaces', async t => {
  const { url, store } = await rowFixture(t);
  const path = url + '/api/spaces/canvas/activity';
  for (const query of [
    'limit=0', 'limit=101', 'limit=-1', 'limit=1.2', 'limit=1&limit=2', 'before=', 'before=0',
    'before=9007199254740992', 'before=2e1', 'before=+2', 'before=1&before=1', 'limit=2&bad=1',
    'before=1%00', 'limit=1&&before=2', 'limit=2&', 'constructor=1',
  ]) {
    const response = await fetch(path + '?' + query);
    assert.equal(response.status, 400, query);
    assert.equal(typeof (await response.json()).error, 'string');
  }
  assert.equal((await fetch(path, { method: 'POST' })).status, 404);
  assert.equal((await fetch(path, { headers: { Origin: 'https://example.invalid' } })).status, 403);
  assert.equal((await fetch(url + '/api/spaces/unknown/activity')).status, 404);
  assert.equal((await fetch(url + '/api/spaces/canvas%2Frelease/activity')).status, 404);
  const response = await fetch(path + '?before=9007199254740991&limit=100');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), store.activity('canvas'));
  store.apply({ action: 'create-space', operation: 'empty', spaceId: 'empty', title: 'Empty' });
  assert.deepEqual(await (await fetch(url + '/api/spaces/empty/activity')).json(), { entries: [] });
});

test('HTTP activity pages exclude hidden endpoints, raw commands and links, and reject a stale view', async t => {
  const { url, store, send, pair, childId, parentId } = await rowFixture(t);
  assert.equal((await send(pair)).status, 200);
  store.apply({ action: 'create-row', operation: 'private-op', parentId: childId, rowId: 'check',
    revision: 0, title: 'Child step', link: 'https://example.invalid/private' });
  store.apply({ action: 'add-dependency', operation: 'child-edge', taskId: 'keyboard', dependsOn: childId, revision: 0 });
  store.apply({ action: 'add-dependency', operation: 'other-edge', taskId: 'keyboard', dependsOn: 'baseline', revision: 0 });

  const path = url + '/api/spaces/canvas';
  const tag = (await fetch(path)).headers.get('x-ledger-view')!;
  const headers = { 'X-Ledger-View': tag };
  const read = async (query = '', space = 'canvas') => {
    const response = await fetch(url + '/api/spaces/' + space + '/activity' + query);
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.doesNotMatch(text, /private|example\.invalid|link|operation|request|result|timestamp|actor/);
    return JSON.parse(text) as ActivityPage;
  };
  const all = await read();
  assert.deepEqual(all.entries.map(e => e.action),
    ['add-dependency', 'create-row', 'promote-row', 'create-row', 'create', 'create', 'create']);
  assert.doesNotMatch(JSON.stringify(all), /baseline|handoff/);
  assert.doesNotMatch(JSON.stringify(await read('', 'release')), /layout-child|Child step|promote-row|keyboard|inbox/);
  const first = await read('?limit=2');
  assert.deepEqual(first, { entries: all.entries.slice(0, 2), nextBefore: all.entries[1].sequence });
  const older = '?limit=5&before=' + first.nextBefore;
  assert.equal((await fetch(path + '/activity' + older, { headers })).status, 200);
  store.apply({ action: 'rename', operation: 'newer', id: 'keyboard', revision: 1, title: 'New name' });
  assert.deepEqual(await read(older), { entries: all.entries.slice(2) });

  store.apply({ action: 'update-placement', operation: 'fold', itemId: parentId, spaceId: 'canvas',
    revision: 2, folded: true, bookmarked: false, position: null });
  const stale = await fetch(path + '/activity' + older, { headers });
  assert.equal(stale.status, 409);
  assert.deepEqual(await stale.json(), { error: 'Space view changed' });
  assert.doesNotMatch(JSON.stringify(await read()), /layout-child|Child step|promote-row|dependency/);
  assert.deepEqual((await read(older)).entries, all.entries.slice(3));
  store.apply({ action: 'remove-placement', operation: 'remove', itemId: childId, spaceId: 'canvas', revision: 1 });
  assert.doesNotMatch(JSON.stringify(await read()), /layout-child|Child step|promote-row|dependency/);
});

test('Serve mode requires the configured host and login, and same-origin browser writes', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ledger-serve-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = openFixture(directory);
  t.after(() => store.close());
  const host = 'lab.example.ts.net:8444';
  const { server, url } = await startFixtureServer(store, directory, 0, { host, login: 'owner' });
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  let trial: unknown;
  function call(login?: string, origin?: string, post = false, domain = host) {
    return new Promise<number | undefined>((resolve, reject) => {
      const req = request(url + (post ? '/api/commands' : '/api/spaces'), {
        method: post ? 'POST' : 'GET',
        headers: { Host: domain, ...(login && { 'Tailscale-User-Login': login }), ...(origin && { Origin: origin }),
          'X-Ledger-Fixture': '1', 'Content-Type': 'application/json' },
      }, res => { res.resume(); trial = res.headers['x-ledger-trial']; resolve(res.statusCode); });
      req.on('error', reject);
      req.end(post ? JSON.stringify({ action: 'create-space', operation: 'create', spaceId: 'demo', title: 'Demo' }) : undefined);
    });
  }
  assert.equal(await call(), 403);
  assert.equal(await call('other'), 403);
  assert.equal(await call('owner', undefined, false, 'other.example.ts.net:8444'), 403);
  assert.equal(await call('owner'), 200);
  assert.equal(trial, undefined, 'The live board has no trial label');
  assert.equal(await call('owner', undefined, true), 403);
  assert.equal(await call('owner', 'https://other.example.ts.net', true), 403);
  assert.equal(await call('owner', 'https://' + host, true), 200);
});

test('a server without a login, or on a temporary fixture, says that it is a trial', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ledger-trial-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = openFixture(directory);
  t.after(() => store.close());
  const host = 'lab.example.ts.net:8444';
  for (const serve of [undefined, { host, login: 'owner', trial: true }]) {
    const { server, url } = await startFixtureServer(store, directory, 0, serve);
    t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
    const trial = await new Promise((resolve, reject) => request(url + '/api/spaces', {
      headers: serve && { Host: host, 'Tailscale-User-Login': 'owner' },
    }, res => { res.resume(); resolve(res.headers['x-ledger-trial']); }).on('error', reject).end());
    assert.equal(trial, '1');
  }
});

test('fleet GET rereads a fixed file and exposes only validated machine and delivery fields', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ledger-fleet-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = openFixture(directory);
  t.after(() => store.close());
  const file = join(directory, 'private-fleet.json');
  const { server, url } = await startFixtureServer(store, directory, 0, undefined, file);
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const path = url + '/api/fleet';
  const empty = { machines: [], events: [] };
  assert.deepEqual(await (await fetch(path)).json(), empty);
  assert.equal((await fetch(path, { method: 'POST' })).status, 404);
  assert.equal((await fetch(path + '?file=other')).status, 404);
  assert.equal((await fetch(path, { headers: { Origin: 'https://other.example' } })).status, 403);

  const machine = { id: 'lab', lastSeen: Date.now(), capabilities: ['build'], runningTasks: 0, subscriptionRemaining: 12.5 };
  const event = { id: 'n1', at: Date.now(), from: 'lab', to: 'desk', state: 'queued' };
  await writeFile(file, JSON.stringify({
    token: 'hidden', machines: [{ ...machine, secret: 'hidden' }],
    events: [{ ...event, body: 'hidden', payload: { text: 'hidden' }, token: 'hidden' }],
  }));
  const response = await fetch(path);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), { machines: [machine], events: [event] });

  for (const invalid of [
    '{"secret":"hidden"', '{}', JSON.stringify({ ...empty, events: [null] }),
    ...[{ id: '' }, { capabilities: [{ secret: 'hidden' }] }, { lastSeen: -1 }, { runningTasks: -1 },
      { runningTasks: 0.2 }, { subscriptionRemaining: 101 }, { subscriptionRemaining: undefined }]
      .map(fields => JSON.stringify({ ...empty, machines: [{ ...machine, ...fields }] })),
    ...[{ at: 'now' }, { from: { secret: 'hidden' } }, { to: null }, { state: 'hidden' }]
      .map(fields => JSON.stringify({ ...empty, events: [{ ...event, ...fields }] })),
  ]) {
    await writeFile(file, invalid);
    const failed = await fetch(path);
    assert.equal(failed.status, 503);
    assert.deepEqual(await failed.json(), { error: 'Machine feed unavailable' });
  }
  await writeFile(file, JSON.stringify(empty));
  assert.deepEqual(await (await fetch(path)).json(), empty);
});

test('legacy attention files cannot broadcast open or highlight to any canvas', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ledger-attention-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = openFixture(directory);
  t.after(() => store.close());
  const attentionFile = join(directory, 'planning.sqlite.attention');
  const { server, url } = await startFixtureServer(store, directory, 0, undefined, undefined, undefined, attentionFile);
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const spaces = store.listSpaces();
  const canvas = spaces.find(s => s.id === 'canvas')!;
  const release = spaces.find(s => s.id === 'release')!;
  const header = async (spaceId: string) => (await fetch(`${url}/api/spaces/${spaceId}`)).headers.get('x-ledger-attention');

  signalSpace(attentionFile, canvas);
  assert.equal(await header(release.id), null);
  assert.equal(await header(canvas.id), null);
  const canvasView = store.view(canvas.id)!;
  signal(attentionFile, canvasView, 'highlight', canvasView.entries[0].item.id);
  assert.equal(await header(release.id), null);
  assert.equal(await header(canvas.id), null);
});

test('HTTP reparent strips description, returns 409 on stale revision and 400 on cycles without leaking unplaced tasks', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ledger-reparent-http-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = openFixture(directory);
  t.after(() => store.close());
  const { server, url } = await startFixtureServer(store, directory);
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));

  store.apply({
    action: 'set-description', operation: 'd-sl', id: 'shared-layout', revision: 1,
    description: { context: 'Private note', goal: 'g', acceptanceCriteria: 'ac', links: [] },
  });
  store.apply({ action: 'add-dependency', operation: 'dep-kb', taskId: 'baseline', dependsOn: 'keyboard', revision: 0 });
  store.apply({ action: 'add-dependency', operation: 'dep-ks', taskId: 'keyboard', dependsOn: 'shared-layout', revision: 0 });

  const post = (body: unknown) => fetch(url + '/api/commands', {
    method: 'POST', headers: { 'X-Ledger-Fixture': '1', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  const stale = await post({ action: 'reparent', operation: 'rp-stale', id: 'shared-layout', revision: 1, parentId: 'baseline', rowId: 'r1' });
  assert.equal(stale.status, 409);

  const selfCycle = await post({ action: 'reparent', operation: 'rp-self', id: 'shared-layout', revision: 2, parentId: 'shared-layout', rowId: 'r2' });
  assert.equal(selfCycle.status, 400);
  assert.deepEqual(await selfCycle.json(), { error: 'This change would create a cycle' });

  const hiddenCycle = await post({ action: 'reparent', operation: 'rp-cycle', id: 'shared-layout', revision: 2, parentId: 'baseline', rowId: 'r3' });
  assert.equal(hiddenCycle.status, 400);
  assert.deepEqual(await hiddenCycle.json(), { error: 'This change would create a cycle' });

  store.apply({ action: 'create', operation: 'c-rp', id: 'release-planning', kind: 'task', title: 'release planning' });
  const ok = await post({ action: 'reparent', operation: 'rp-ok', id: 'shared-layout', revision: 2, parentId: 'release-planning', rowId: 'r4' });
  assert.equal(ok.status, 200);
  const receipt = await ok.json() as Record<string, unknown>;
  assert.equal(receipt.parentId, 'release-planning');
  assert.equal('description' in receipt, false);
});
