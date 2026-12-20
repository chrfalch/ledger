import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { PlanningStore } from '../core/planning.js';
import { startFixtureServer } from '../server/server.js';

const { resolveArgs } = await import(new URL('./spaces.mjs', import.meta.url).href);

test('default commands stay offline and malformed scope never falls back', async () => {
  const resolve = (...args: string[]) => resolveArgs('offline', 'pilot', args);
  for (const args of [['doctor'], ['selected'], ['submit', 'draft']])
    assert.deepEqual(await resolve(...args), { space: 'pilot', args });
  for (const args of [['--space'], ['--space', 'foo'], ['--space', ' ', 'selected'],
    ['--space', 'foo', '--space', 'bar', 'activity'], ['show', 'task', '--space', 'foo'],
    ['--space', 'foo', 'spaces'], ['spaces', 'extra']])
    await assert.rejects(resolve(...args), /Expected/);
});

test('list public summaries and resolve exact IDs or unique titles per command', async t => {
  const store = PlanningStore.memory();
  t.after(() => store.close());
  const { server, url } = await startFixtureServer(store, '.');
  t.after(() => { server.close(); });
  const resolve = (...args: string[]) => resolveArgs(url, 'pilot', args);
  assert.deepEqual(await resolve('spaces'), { result: { spaces: [] } });
  const entries = [['a', 'Project Alpha'], ['b', 'Demo'], ['c', 'demo'], ['d', 'a']];
  for (const [spaceId, title] of entries) store.apply({ action: 'create-space', operation: spaceId, spaceId, title });
  assert.deepEqual(await resolve('spaces'), { result: { spaces: entries.map(([id, title]) =>
    ({ id, title, revision: 1, url: url + '/#' + id })) } });
  store.apply({ action: 'rename-space', operation: 'repo', spaceId: 'a', title: 'Project Alpha',
    revision: 1, repositories: ['org/project'] });
  assert.deepEqual((await resolve('spaces')).result.spaces[0].repositories, ['org/project']);
  for (const ref of ['a', ' PROJECT Alpha '])
    assert.deepEqual(await resolve('--space', ref, 'find', 'Some text'), { space: 'a', args: ['find', 'Some text'] });
  await assert.rejects(resolve('--space', 'Demo', 'selected'), /Ambiguous.*b, c/);
  await assert.rejects(resolve('--space', 'Project', 'selected'), /Unknown/);
  assert.deepEqual(await resolve('selected'), { space: 'pilot', args: ['selected'] });
});

test('directory reads reject redirects, HTTP failures, malformed and duplicate entries', async t => {
  const requests: string[] = [];
  const entry = { id: 's', title: 'Title', revision: 1 };
  const replies = [
    [302, 'text/html', ''], [403, 'application/json', '[]'], [200, 'text/plain', '[]'],
    ...['{', '{}', '[null]', JSON.stringify([entry, entry]),
      JSON.stringify([{ ...entry, parentSpaceId: 't' }, { ...entry, id: 't', parentSpaceId: 's' }]),
      ...[{ parentSpaceId: 'absent' }, { parentSpaceId: null }, { parentSpaceId: 3 }, { id: '../evil' }, { revision: 0 }, { title: 42 }, { repositories: ['bad'] }, { repositories: 'org/project' }]
      .map(change => JSON.stringify([{ ...entry, ...change }]))].map(body => [200, 'application/json', body]),
  ] as [number, string, string][];
  const server = createServer((req, res) => {
    const [status, type, body] = replies[requests.length] ?? [400, 'text/plain', ''];
    requests.push(req.method + ' ' + req.url);
    res.writeHead(status, { 'Content-Type': type, Location: '/other' }).end(body);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  for (const _ of replies)
    await assert.rejects(resolveArgs('http://127.0.0.1:' + address.port, 'pilot', ['spaces']), /Redirects|HTTP 403|Expected|Invalid/);
  assert.deepEqual(requests, replies.map(() => 'GET /api/spaces'));
});
