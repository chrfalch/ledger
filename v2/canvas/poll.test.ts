import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { PlanningStore } from '../core/planning.js';
import { startFixtureServer } from '../server/server.js';
import { load } from './api.js';

/** The page's own client, with every address sent to one server. */
function page(t: TestContext, base: () => string) {
  const real = globalThis.fetch;
  const seen: { path: string; status: number }[] = [];
  Object.assign(globalThis, { location: { hash: '' } });
  globalThis.fetch = async (path, init) => {
    assert.equal(init?.cache, 'no-store', 'the browser must not store plan data');
    const response = await real(base() + path, init);
    seen.push({ path: String(path), status: response.status });
    return response;
  };
  t.after(() => { globalThis.fetch = real; Reflect.deleteProperty(globalThis, 'location'); });
  return () => seen.splice(0).map(({ status }) => status);
}

test('an unchanged poll returns the very same view, a change and a space switch return the right one', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'poll-'));
  const store = PlanningStore.create(join(dir, 'planning.sqlite'));
  for (const id of ['one', 'two']) {
    store.apply({ action: 'create-space', operation: id, spaceId: id, title: id });
    store.createAndPlace({ action: 'create', operation: 'c' + id, id: 'in-' + id, kind: 'task', title: 'Task of ' + id }, id, 'p' + id);
  }
  let running = await startFixtureServer(store, dir);
  const stop = () => new Promise<void>(resolve => { running.server.close(() => resolve()); running.server.closeAllConnections(); });
  t.after(async () => { await stop(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  const statuses = page(t, () => running.url);
  const first = await load('one');
  assert.deepEqual(statuses(), [200, 200]);
  const same = await load('one');
  assert.deepEqual(statuses(), [304, 304]);
  assert.equal(same.view, first.view);
  assert.equal(same.spaces, first.spaces);
  assert.equal(same.viewTag, first.viewTag);
  assert.equal(same.trial, true);

  store.apply({ action: 'rename', operation: 'rename', id: 'in-one', revision: 1, title: 'New title' });
  const changed = await load('one');
  assert.deepEqual(statuses(), [304, 200]);
  assert.equal(changed.view!.entries[0].item.title, 'New title');
  assert.equal(first.view!.entries[0].item.title, 'Task of one');
  assert.notEqual(changed.viewTag, first.viewTag);

  assert.equal((await load('two')).view!.space.id, 'two');
  assert.deepEqual(statuses(), [304, 200]);
  assert.equal((await load('one')).view, changed.view);
  assert.deepEqual(statuses(), [304, 304]);
  await stop();
  await assert.rejects(load('one'));
  running = await startFixtureServer(store, dir);
  assert.equal((await load('one')).view, changed.view);
  assert.deepEqual(statuses(), [304, 304]);
});

test('a half-received, damaged or aborted body never becomes the remembered copy', async t => {
  const body = (title: string) => JSON.stringify({ space: { id: 'cut' }, entries: [{ item: { id: 't', title } }] });
  let reply: (response: ServerResponse) => void;
  const asked: (string | undefined)[] = [];
  const server = createServer((request, response) => {
    if (request.url === '/api/spaces') return void response.end('[{"id":"cut"}]');
    asked.push(request.headers['if-none-match']);
    reply(response);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); server.closeAllConnections(); });
  page(t, () => 'http://127.0.0.1:' + (server.address() as AddressInfo).port);
  const send = (title: string, tag: string) => (response: ServerResponse) => { response.setHeader('ETag', tag); response.end(body(title)); };
  const head = (response: ServerResponse, length: number) => response.writeHead(200, { ETag: 'W/"bad"', 'Content-Length': length });

  reply = response => { head(response, 500); response.write(body('half').slice(0, 30), () => response.destroy()); };
  await assert.rejects(load('cut'));
  reply = send('good', 'W/"good"');
  const good = await load('cut');
  assert.deepEqual(asked.splice(0), [undefined, undefined]);

  reply = response => { head(response, 500); response.write(body('half').slice(0, 30), () => response.destroy()); };
  await assert.rejects(load('cut'));
  reply = response => { head(response, 30); response.end(body('half').slice(0, 30)); };
  await assert.rejects(load('cut'));
  const controller = new AbortController();
  reply = response => { head(response, 500); response.write(body('half').slice(0, 30), () => controller.abort()); };
  await assert.rejects(load('cut', controller.signal));
  reply = response => { response.writeHead(304, { ETag: '"good"' }).end(); };
  assert.equal((await load('cut')).view, good.view);
  assert.deepEqual(asked, Array(4).fill('W/"good"'));
});

test('a 304 that does not name the held copy and its plan falls back to one full read', async t => {
  const body = (title: string) => JSON.stringify({ space: { id: 'odd' }, entries: [{ item: { id: 't', title } }] });
  const asked: (string | undefined)[] = [];
  let odd: Record<string, string> | undefined, current = 'one';
  const server = createServer((request, response) => {
    if (request.url === '/api/spaces') return void response.end('[{"id":"odd"}]');
    const tag = request.headers['if-none-match'];
    asked.push(tag);
    if (odd && (tag || odd.always)) return void response.writeHead(304, odd).end();
    response.writeHead(200, { ETag: '"' + current + '"', 'X-Ledger-View': 'plan-' + current }).end(body(current));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); server.closeAllConnections(); });
  page(t, () => 'http://127.0.0.1:' + (server.address() as AddressInfo).port);
  const title = async () => { const { view, viewTag } = await load('odd'); return [view!.entries[0].item.title, viewTag]; };

  assert.deepEqual(await title(), ['one', 'plan-one']);
  asked.length = 0;
  for (const [what, headers] of Object.entries<Record<string, string>>({
    'no tag': { 'X-Ledger-View': 'plan-one' },
    'other tag': { ETag: '"other"', 'X-Ledger-View': 'plan-one' },
    'other plan': { ETag: '"one"', 'X-Ledger-View': 'plan-other' },
    'no plan': { ETag: '"one"' },
  })) {
    odd = headers;
    current = 'one';
    assert.deepEqual(await title(), ['one', 'plan-one'], what);
    assert.deepEqual(asked.splice(0), ['"one"', undefined], what);
  }
  odd = { ETag: 'W/"one"', 'X-Ledger-View': 'plan-one' };
  assert.deepEqual(await title(), ['one', 'plan-one']);
  assert.deepEqual(asked.splice(0), ['"one"'], 'a weak mark names the same body');

  odd = { ETag: '"two"', 'X-Ledger-View': 'plan-two' };
  current = 'two';
  assert.deepEqual(await title(), ['two', 'plan-two']);
  // A 304 to a request without a tag is an error, never an old plan or a loop.
  odd = { always: '1' };
  asked.length = 0;
  await assert.rejects(load('odd'));
  assert.deepEqual(asked.splice(0), ['"two"', undefined]);
  await assert.rejects(load('odd'));
  odd = undefined;
  assert.deepEqual(await title(), ['two', 'plan-two']);
});
