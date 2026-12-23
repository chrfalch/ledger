import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { PlanningStore } from '../core/planning.js';
import { startFixtureServer } from './server.js';

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'new-task-'));
  const store = PlanningStore.create(join(dir, 'planning.sqlite'));
  for (const spaceId of ['s', 'z']) store.apply({ action: 'create-space', operation: spaceId, spaceId, title: 'Space ' + spaceId });
  for (const [id, space] of [['parent', 's'], ['first', 's'], ['elsewhere', 'z']])
    store.createAndPlace({ action: 'create', operation: id, id, kind: 'task', title: id }, space, 'place-' + id);
  const { server, url } = await startFixtureServer(store, dir, 0);
  t.after(() => { server.closeAllConnections(); server.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  async function send(command: object) {
    const response = await fetch(url + '/api/commands', { method: 'POST', body: JSON.stringify(command),
      headers: { origin: url, 'content-type': 'application/json', 'x-ledger-fixture': '1' } });
    return { status: response.status, body: await response.json() };
  }
  const history = async (id: string) => (await fetch(`${url}/api/spaces/s/items/${id}/history`)).json();
  const entry = (id: string) => store.view('s')!.entries.find(e => e.item.id === id);
  return { store, send, history, entry, count: () => store.view('s')!.entries.length };
}
const description = { goal: 'Goal', context: '', acceptanceCriteria: 'One\nTwo', links: ['https://example.com/'] };

test('a new task arrives with its parent, description and prerequisites, once', async t => {
  const { send, entry, count } = await fixture(t);
  const command = { action: 'create-tree', operation: randomUUID(), spaceId: 's', parentId: 'parent',
    children: [{ id: 'new', title: 'New', description, dependsOn: ['first'] }] };
  const first = await send(command);
  assert.equal(first.status, 200);
  assert.deepEqual(first.body, { operation: command.operation, created: ['new'] });
  assert.deepEqual(await send(command), first, 'a retry after a lost reply');
  assert.equal(count(), 3);
  assert.equal(entry('new')?.item.parentId, 'parent');
  assert.deepEqual(entry('new')?.item.description, description);
  assert.deepEqual(entry('new')?.dependencyIds, ['first']);
  assert.equal((await send({ ...command, children: [{ ...command.children[0], title: 'Other' }] })).status, 409);
});

test('nothing is created when any part is refused', async t => {
  const { send, count, store } = await fixture(t);
  const root = { id: 'new', title: 'New', description };
  const base = { action: 'create-tree', operation: randomUUID(), spaceId: 's' };
  for (const bad of [
    { ...base, root: { ...root, dependsOn: ['missing'] } },
    { ...base, root: { ...root, dependsOn: ['elsewhere'] } },
    { ...base, root: { ...root, description: { ...description, links: ['no link'] } } },
    { ...base, parentId: 'missing', children: [root] },
    { ...base, spaceId: 'Space s', root },
    { ...base, root: { ...root, kind: 'idea', dependsOn: ['first'] } },
  ]) assert.notEqual((await send(bad)).status, 200, JSON.stringify(bad));
  assert.equal(count(), 2);
  assert.equal(store.get('new'), undefined);
  assert.equal((await send({ ...base, root: { ...root, kind: 'idea' } })).status, 200, 'the same operation is still free');
});

test('activity and history show one entry for each typing session', async t => {
  const { store, history } = await fixture(t);
  let revision = 1;
  let save = 0;
  const type = (session: string, saves: number) => {
    for (let n = 0; n < saves; n++) store.apply({ action: 'set-description', id: 'first', revision: revision++,
      operation: `typing-${session}-${++save}`, description: { ...description, goal: session + save } });
  };
  const [a, b] = [randomUUID(), randomUUID()];
  type(a, 3);
  store.apply({ action: 'rename', operation: 'agent', id: 'first', revision: revision++, title: 'Renamed' });
  type(a, 1);
  type(b, 2);
  const page = store.activity('s', { limit: 4 })!;
  assert.deepEqual(page.entries.map(({ action, revision, saves }) => ({ action, revision, saves })), [
    { action: 'set-description', revision: 8, saves: 2 },
    { action: 'set-description', revision: 6, saves: undefined },
    { action: 'rename', revision: 5, saves: undefined },
    { action: 'set-description', revision: 4, saves: 3 },
  ]);
  assert.equal(store.activity('s', { limit: 4, before: page.nextBefore })!.entries.length, 2);
  assert.equal(store.history('first').length, 8, 'every save stays in the journal');
  const listed = await history('first');
  assert.deepEqual(listed.map((entry: { typing?: string }) => entry.typing?.slice(7)), [undefined, a, a, a, undefined, a, b, b]);
});
