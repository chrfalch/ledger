import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { preference } from '../preferences/store.js';
import { workflow } from '../procedures/shared.js';
import { openFixture } from './fixture.js';
import { startFixtureServer } from './server.js';

const serve = { host: 'canvas.example.ts.net:8444', login: 'operator@example.org' };
const operator = createHash('sha256').update(serve.login).digest('hex');
const repo = 'team/project';
const scope = { repo, role: 'reviewer', context: 'sdk-duty' };
const headers = {
  host: serve.host, origin: 'https://' + serve.host, 'tailscale-user-login': serve.login,
  'x-ledger-fixture': '1', 'content-type': 'application/json',
};

async function setup(t: TestContext, enabled = true) {
  const dir = mkdtempSync(join(tmpdir(), 'learning-route-'));
  const store = openFixture(dir);
  store.apply({ action: 'create-space', operation: 'learn', spaceId: 'learn', title: 'Learn', repositories: [repo] });
  const { server, url } = await startFixtureServer(store, dir, 0, serve, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, undefined, enabled ? join(dir, 'grants.json') : undefined);
  t.after(async () => {
    await new Promise(done => server.close(done));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  function post(route: string, body: unknown, expected = 200, overrides: Record<string,string> = {}, space = 'learn') {
    return new Promise<ReturnType<typeof JSON.parse>>((resolve, reject) => {
      const req = request(url + '/api/spaces/' + space + '/' + route, {
        method: 'POST', headers: { ...headers, ...overrides },
      }, res => {
        let payload = '';
        res.setEncoding('utf8').on('data', data => { payload += data; }).on('end', () => {
          try {
            assert.equal(res.statusCode, expected, payload);
            resolve(JSON.parse(payload));
          } catch (error) { reject(error); }
        });
      });
      req.on('error', reject);
      req.end(JSON.stringify(body));
    });
  }
  return { post, dir };
}

test('learning routes require the Serve identity, origin, same-host JSON guards and configured space', async t => {
  const { post } = await setup(t);
  const unavailable = await setup(t, false);
  for (const route of ['operator-preferences', 'workflows']) {
    const body = route === 'workflows' ? { action: 'list' } : { action: 'history' };
    await post(route, body, 403, { 'tailscale-user-login': 'other' });
    await post(route, body, 403, { origin: 'https://other.example' });
    await post(route, body, 403, { host: 'other.example' });
    await post(route, body, 403, { 'x-ledger-fixture': '0' });
    await post(route, body, 403, { 'x-ledger-key': 'key' });
    await post(route, body, 415, { 'content-type': 'text/plain' });
    await post(route, body, 404, {}, 'missing');
    await unavailable.post(route, body, 503);
    await post(route, { ...body, operator: 'other' }, 400);
    const invalid = await post(route, { action: 'history', ...(route === 'workflows' ? scope : {}), repo: 'unknown/project' }, 400);
    assert.equal(invalid.error, 'Expected a registered repository');
  }
});

test('preference previews are scoped, cancellable, and share the CLI operator store', async t => {
  const { post, dir } = await setup(t);
  const route = 'operator-preferences';
  const edit = { action: 'propose', key: 'questions', value: 'widget' };
  const preview = await post(route, edit);
  assert.equal(preview.scope, 'global');
  assert.equal((await post(route, { action: 'history' })).current.version, 0);
  const save = { action: 'decide', ticket: preview.ticket, answer: 'OK' };
  await post(route, { ...save, repo }, 404);
  const changed = await post(route, save);
  assert.deepEqual(changed.current, { version: 1, values: { questions: 'widget' } });
  const file = join(dir, 'operator-preferences.sqlite');
  assert.deepEqual(preference(file, operator, [repo], { action: 'history' }).current, changed.current);
  const override = await post(route, { ...edit, repo, value: 'text' });
  assert.equal(override.scope, repo);
  assert.equal(override.changes[0].inherited, preview.changes[0].after);
  await post(route, { ...save, repo, ticket: override.ticket, answer: 'Cancel' });
  await post(route, { ...save, repo, ticket: override.ticket }, 409);
  assert.equal((await post(route, { action: 'history', repo })).current.version, 0);
  const restore = await post(route, { action: 'rollback', version: 0 });
  const remove = await post(route, { action: 'remove', key: 'questions' });
  await post(route, { ...save, ticket: restore.ticket });
  await post(route, { ...save, ticket: remove.ticket }, 409);
  assert.deepEqual((await post(route, { action: 'history' })).current.values, {});
});

test('canvas preserves legacy history, rejects old edits and requires a confirmed conversion', async t => {
  const { post, dir } = await setup(t);
  const route = 'workflows';
  const file = join(dir, 'workflows.sqlite');
  const propose = { ...scope, action: 'propose', steps: ['triage', 'review'] };
  const { ticket } = workflow(file, operator, [repo], propose);
  const save = { ...scope, action: 'decide', ticket, answer: 'OK' };
  workflow(file, operator, [repo], save);
  const read = { action: 'history', ...scope };
  const original = workflow(file, operator, [repo], read);
  for (const edit of [propose, save, { ...scope, action: 'rollback', version: 0 }, { ...scope, action: 'suggest' }])
    await post(route, edit, 400);
  const convert = { ...scope, action: 'convert' };
  const preview = await post(route, convert);
  assert.deepEqual((await post(route, { action: 'catalog' })).items, []);
  await post(route, { ...convert, confirm: '0'.repeat(64) }, 409);
  await post(route, { ...convert, confirm: preview.digest });
  const catalog = await post(route, { action: 'catalog' });
  assert.deepEqual(catalog.legacy, []);
  assert.deepEqual(catalog.items[0].plan.children.map((c: {key:string}) => c.key), propose.steps);
  assert.deepEqual(await post(route, read), original);
});
