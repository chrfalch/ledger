import assert from 'node:assert/strict';
import { test } from 'node:test';
import { serveLab } from './server.js';
import type { Plan, Principal, Result } from './types.js';

test('lab serves a credential-free card and authenticates bounded same-origin commands', async t => {
  const run = { run: 'r', operation: '</script><script>bad()', revision: 1 };
  const reader: Principal = { role: 'reader', installation: 'local' };
  const result: Result = { plan: { ...run, task: 'Example' } as Plan, state: 'approved',
    version: 1, next: 'admit', events: [] };
  const calls: unknown[] = [];
  const server = await serveLab((principal, command) => {
    calls.push([principal, command]);
    if (command.action === 'admit') throw Error('stale version');
    return result;
  }, new Map([['private-reader', reader], ['private-parent', { ...reader, role: 'parent' }]]), run);
  t.after(server.close);
  assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  const page = await fetch(server.url);
  const html = await page.text();
  assert.match(html, /Reader token/);
  assert.doesNotMatch(html, /private-reader|private-parent|<script>bad|localStorage|sessionStorage/);
  assert.match(page.headers.get('content-security-policy')!, /frame-ancestors 'none'/);
  const command = { ...run, action: 'history' };
  const body = JSON.stringify(command);
  const post = (data = body, extra = {}) => fetch(server.url + '/lab', { method: 'POST', body: data,
    headers: { authorization: 'Bearer private-reader', 'content-type': 'application/json', ...extra } });
  const denied = await post(body, { origin: 'https://example.org' });
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get('access-control-allow-origin'), null);
  assert.equal((await post(body, { authorization: 'Bearer unknown' })).status, 401);
  assert.equal((await post('{')).status, 400);
  assert.equal((await post('x'.repeat(1024 * 1024 + 1))).status, 413);
  const write = JSON.stringify({ ...run, action: 'admit' });
  assert.equal((await post(write)).status, 403);
  const parent = { authorization: 'Bearer private-parent' };
  assert.equal((await post(body, { ...parent, 'x-lab-card': '1' })).status, 403);
  assert.deepEqual(await (await post(body, { origin: server.url, 'x-lab-card': '1' })).json(), result);
  assert.deepEqual(calls, [[reader, command]]);
  const conflict = await post(write, parent);
  assert.equal(conflict.status, 409);
  assert.deepEqual(await conflict.json(), { error: 'stale version' });
});
