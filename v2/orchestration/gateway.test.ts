import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test, type TestContext } from 'node:test';
import { workerGateway } from './gateway.js';

const token = 'a'.repeat(64);
const headers = { authorization: 'Bearer ' + token };

async function fixture(t: TestContext, until = Date.now() + 60000, fail = false) {
  const calls: string[] = [];
  const server = workerGateway(token, until, action => {
    calls.push(action);
    if (fail) throw Error('private diagnostic');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const send = (path: string, options: RequestInit = {}) =>
    fetch('http://127.0.0.1:' + address.port + path, { method: 'POST', headers, ...options });
  return { calls, send };
}

test('missing, wrong and expired grants cannot dispatch', async t => {
  const active = await fixture(t);
  const expired = await fixture(t, Date.now());
  assert.equal((await active.send('/claim', { headers: {} })).status, 403);
  assert.equal((await active.send('/claim', { headers: { authorization: 'Bearer ' + 'b'.repeat(64) } })).status, 403);
  assert.equal((await expired.send('/review')).status, 403);
  assert.deepEqual([...active.calls, ...expired.calls], []);
});

test('only empty worker POSTs dispatch, excluding verification and caller-selected assignments', async t => {
  const { calls, send } = await fixture(t);
  for (const path of ['/verify', '/claim?worker=other', '/review/']) {
    assert.equal((await send(path)).status, 400);
  }
  assert.equal((await send('/claim', { method: 'GET' })).status, 400);
  assert.equal((await send('/review', { body: '{"worker":"other"}' })).status, 400);
  assert.equal((await send('/claim')).status, 204);
  assert.equal((await send('/review')).status, 204);
  assert.deepEqual(calls, ['claim', 'review']);
});

test('uncertain effects produce a conflict without retry or private diagnostics', async t => {
  const { calls, send } = await fixture(t, Date.now() + 60000, true);
  const response = await send('/claim');
  assert.equal(response.status, 409);
  assert.equal(await response.text(), '');
  assert.deepEqual(calls, ['claim']);
});
