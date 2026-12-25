import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { PlanningStore } from '../core/planning.js';
import { encodingFor } from './reply.js';
import { startFixtureServer } from './server.js';

const script = 'export const text = "' + 'canvas '.repeat(400) + '";';
const serve = { host: 'canvas.example.ts.net:8444', login: 'operator@example.org' };

async function setup(t: TestContext, options: { serve?: typeof serve } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'reply-'));
  const store = PlanningStore.create(join(dir, 'planning.sqlite'));
  store.apply({ action: 'create-space', operation: 'space', spaceId: 'one', title: 'One' });
  for (let i = 0; i < 12; i++) store.createAndPlace({ action: 'create', operation: 'c' + i, id: 't' + i, kind: 'task', title: 'Water the garden bed ' + i }, 'one', 'p' + i);
  const dist = join(dir, 'dist'), timelines = join(dir, 'timelines');
  mkdirSync(join(dist, 'assets'), { recursive: true });
  mkdirSync(join(timelines, 'one'), { recursive: true });
  writeFileSync(join(dist, 'index.html'), '<h1>Canvas</h1>' + ' '.repeat(2000));
  writeFileSync(join(dist, 'assets/index-DZZc73TN.js'), script);
  writeFileSync(join(dist, 'assets/plain.js'), script);
  writeFileSync(join(dist, 'assets/logo-DZZc73TN.png'), Buffer.alloc(3000));
  const start = () => startFixtureServer(store, dist, 0, options.serve, undefined, timelines);
  let running = await start();
  const stop = () => new Promise<void>(resolve => { running.server.close(() => resolve()); running.server.closeAllConnections(); });
  t.after(async () => { await stop(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  // fetch hides the encoding and asks for one by itself, so read the wire.
  const get = (path: string, headers: Record<string, string> = {}, method = 'GET') => new Promise<{ status: number; headers: IncomingMessage['headers']; body: Buffer }>((resolve, reject) => {
    request(running.url + path, { method, headers, agent: false }, async response => {
      const chunks: Buffer[] = [];
      for await (const chunk of response) chunks.push(chunk);
      resolve({ status: response.statusCode!, headers: response.headers, body: Buffer.concat(chunks) });
    }).on('error', reject).end();
  });
  return { store, dist, timelines, get, restart: async () => { await stop(); running = await start(); } };
}
const view = '/api/spaces/one';
const sha = (body: Buffer) => createHash('sha256').update(body).digest('hex');

test('an unchanged GET is an empty 304 that still names the plan, also after a restart', async t => {
  const { get, restart } = await setup(t);
  const first = await get(view);
  assert.equal(first.status, 200);
  assert.equal(first.headers['cache-control'], 'no-store');
  assert.equal(first.headers['x-ledger-view'], sha(first.body));
  const again = await get(view, { 'If-None-Match': first.headers.etag! });
  assert.equal(again.status, 304);
  assert.equal(again.body.length, 0);
  assert.equal(again.headers['x-ledger-view'], first.headers['x-ledger-view']);
  assert.equal(again.headers['cache-control'], 'no-store');
  assert.equal(again.headers.etag, first.headers.etag);
  await restart();
  assert.equal((await get(view, { 'If-None-Match': '"other", ' + first.headers.etag })).status, 304);
  const spaces = await get('/api/spaces');
  const unchanged = await get('/api/spaces', { 'If-None-Match': spaces.headers.etag! });
  assert.deepEqual([unchanged.status, unchanged.headers['x-ledger-trial']], [304, '1']);
});

test('a changed plan gives a new body and a new tag', async t => {
  const { get, store } = await setup(t);
  const first = await get(view);
  store.apply({ action: 'rename', operation: 'rename', id: 't1', revision: 1, title: 'Mow the lawn' });
  const next = await get(view, { 'If-None-Match': first.headers.etag! });
  assert.equal(next.status, 200);
  assert.match(next.body.toString(), /Mow the lawn/);
  assert.notEqual(next.headers.etag, first.headers.etag);
  assert.notEqual(next.headers['x-ledger-view'], first.headers['x-ledger-view']);
});

test('a change of only the workers is sent, although the plan tag stays', async t => {
  const { get, timelines } = await setup(t);
  const first = await get(view);
  const at = Date.now();
  writeFileSync(join(timelines, 'one/t1.json'), JSON.stringify({ run: '12121212-1234-5678-9012-121212121212', events: [
    { sequence: 1, at, source: 'worker', action: 'claim', state: 'claimed' }] }));
  const next = await get(view, { 'If-None-Match': first.headers.etag! });
  assert.equal(next.status, 200);
  assert.equal(JSON.parse(next.body.toString()).workers?.length, 1, next.body.toString().slice(-200));
  assert.notEqual(next.headers.etag, first.headers.etag);
  assert.equal(next.headers['x-ledger-view'], first.headers['x-ledger-view']);
  rmSync(join(timelines, 'one/t1.json'));
  assert.equal((await get(view, { 'If-None-Match': next.headers.etag! })).status, 200);
});

test('compresses only for a client that asks, with the same bytes and tag inside', async t => {
  const { get, store } = await setup(t);
  const plain = await get(view);
  assert.equal(plain.headers['content-encoding'], undefined);
  assert.equal(plain.headers.vary, 'Accept-Encoding');
  assert.deepEqual(JSON.parse(plain.body.toString()), JSON.parse(JSON.stringify(store.view('one'))));
  for (const [accept, encoding, open] of [['gzip, deflate', 'gzip', gunzipSync], ['gzip, deflate, br, zstd', 'br', brotliDecompressSync]] as const) {
    const packed = await get(view, { 'Accept-Encoding': accept });
    assert.equal(packed.headers['content-encoding'], encoding);
    assert.equal(packed.headers.vary, 'Accept-Encoding');
    assert.equal(Number(packed.headers['content-length']), packed.body.length);
    assert.ok(packed.body.length * 3 < plain.body.length);
    assert.deepEqual(open(packed.body), plain.body);
    assert.equal(packed.headers.etag, plain.headers.etag);
    assert.equal((await get(view, { 'Accept-Encoding': accept, 'If-None-Match': packed.headers.etag! })).status, 304);
  }
  assert.equal((await get(view, { 'Accept-Encoding': 'identity' })).headers['content-encoding'], undefined);
  assert.equal((await get('/api/spaces', { 'Accept-Encoding': 'gzip' })).headers['content-encoding'], undefined, 'small body');
  assert.deepEqual(['br;q=0, gzip', 'gzip;q=0', 'GZIP;q=0.5', '*', undefined].map(encodingFor), ['gzip', undefined, 'gzip', undefined, undefined]);
});

test('errors, HEAD and Range behave as before', async t => {
  const { get } = await setup(t);
  const missing = await get('/api/spaces/none', { 'Accept-Encoding': 'gzip', 'If-None-Match': '*' });
  assert.deepEqual([missing.status, missing.headers.etag, missing.headers['cache-control']], [404, undefined, 'no-store']);
  assert.equal((await get(view, {}, 'HEAD')).status, 404);
  assert.equal((await get('/assets/index-DZZc73TN.js', {}, 'HEAD')).status, 404);
  const range = await get('/assets/index-DZZc73TN.js', { Range: 'bytes=0-9' });
  assert.deepEqual([range.status, range.body.toString()], [200, script]);
});

test('only assets with a content hash are immutable, and a replaced file is compressed again', async t => {
  const { get, dist } = await setup(t);
  const asset = '/assets/index-DZZc73TN.js';
  const plain = await get(asset);
  assert.deepEqual([plain.headers['cache-control'], plain.headers['content-encoding'], plain.body.toString()],
    ['private, max-age=31536000, immutable', undefined, script]);
  const br = { 'Accept-Encoding': 'br' };
  for (const packed of await Promise.all([get(asset, br), get(asset, br)])) {
    assert.equal(packed.headers['content-encoding'], 'br');
    assert.equal(packed.headers.vary, 'Accept-Encoding');
    assert.equal(brotliDecompressSync(packed.body).toString(), script);
  }
  writeFileSync(join(dist, asset), script + '//2');
  assert.equal(brotliDecompressSync((await get(asset, br)).body).toString(), script + '//2');
  for (const path of ['/', '/index.html', '/assets/plain.js', '/assets/gone-DZZc73TN.js'])
    assert.equal((await get(path, br)).headers['cache-control'], 'no-store', path);
  const image = await get('/assets/logo-DZZc73TN.png', br);
  assert.deepEqual([image.headers['content-encoding'], image.body.length], [undefined, 3000]);
});

test('a tag never replaces the login check', async t => {
  const { get } = await setup(t, { serve });
  const own = { Host: serve.host, 'Tailscale-User-Login': serve.login };
  const { headers: { etag } } = await get(view, own);
  assert.equal((await get(view, { ...own, 'If-None-Match': etag! })).status, 304);
  assert.equal((await get(view, { ...own, 'Tailscale-User-Login': 'other@example.org', 'If-None-Match': etag! })).status, 403);
});
