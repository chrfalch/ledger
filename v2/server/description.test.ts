import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PlanningStore } from '../core/planning.js';
import { startFixtureServer } from './server.js';

const description = { context: 'private notes\n  line two 📝', goal: 'Ship', acceptanceCriteria: 'Pass',
  links: ['https://example.org/', 't3-thread://v2/example'] };
const edit = { action: 'set-description' as const, id: 'card', revision: 1, operation: 'edit', description };

test('shared idea notes survive task promotion, restart, replay and clearing', t => {
  const dir = mkdtempSync(join(tmpdir(), 'description-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const path = join(dir, 'fixture.db');
  const fixture = PlanningStore.create(path);
  fixture.apply({ action: 'create', operation: 'create', id: 'card', kind: 'idea', title: 'Idea' });
  for (const spaceId of ['a', 'b']) {
    fixture.apply({ action: 'create-space', operation: spaceId, spaceId, title: spaceId });
    fixture.apply({ action: 'add-placement', operation: spaceId + 'place', spaceId, itemId: 'card', revision: 0 });
  }
  fixture.close();
  const store = PlanningStore.open(path);
  assert.equal(Object.hasOwn(store.get('card')!, 'description'), false);
  for (const patch of [{ links: ['javascript:alert(1)'] }, { goal: null }, { extra: true },
    { context: 'x\0y' }, { acceptanceCriteria: '📝'.repeat(4000) }, { links: [42] }]) {
    assert.throws(() => store.apply({ ...edit, description: { ...description, ...patch } } as typeof edit), /Invalid|exceeds/);
  }
  const receipt = store.apply(edit);
  assert.equal(receipt.kind, 'idea');
  assert.deepEqual(receipt.description, description);
  assert.throws(() => store.apply({ ...edit, operation: 'stale' }), /Stale/);
  assert.throws(() => store.apply({ ...edit, description: { ...description, goal: 'Other' } }), /reused/);
  store.apply({ action: 'promote', operation: 'promote', id: 'card', revision: 2 });
  store.close();
  const opened = PlanningStore.open(path);
  t.after(() => opened.close());
  assert.deepEqual(opened.apply(edit), receipt);
  for (const space of ['a', 'b']) {
    const item = opened.view(space)!.entries[0].item;
    assert.equal(item.kind, 'task');
    assert.deepEqual(item.description, description);
    assert.equal(opened.activity(space)!.entries.filter(e => e.action === 'set-description').length, 1);
    assert.doesNotMatch(JSON.stringify(opened.activity(space)), /private notes/);
  }
  const blank = { context: '', goal: '', acceptanceCriteria: '', links: [] };
  opened.apply({ ...edit, operation: 'clear', revision: 3, description: blank });
  assert.deepEqual(opened.get('card')!.description, blank);
  assert.deepEqual(opened.view('a')!.entries[0].item.description, blank);
});

test('HTTP edits are revision checked and folded notes stay out of unrelated responses', async t => {
  const store = PlanningStore.memory();
  t.after(() => store.close());
  store.apply({ action: 'create-space', operation: 's', spaceId: 's', title: 'Space' });
  store.createAndPlace({ action: 'create', operation: 'create', id: 'p', kind: 'task', title: 'Parent' }, 's', 'place');
  store.apply({ action: 'create-row', parentId: 'p', rowId: 'r', revision: 0, operation: 'row', title: 'Child' });
  store.promoteAndPlace({ action: 'promote-row', parentId: 'p', rowId: 'r', revision: 1,
    operation: 'child', childId: 'card' }, 's', 'add');
  const { server, url } = await startFixtureServer(store, '.');
  t.after(() => { server.close(); });
  const post = (command: unknown) => fetch(url + '/api/commands', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Ledger-Fixture': '1' },
    body: JSON.stringify(command),
  });
  const read = async (suffix = '') => (await fetch(url + '/api/spaces/s' + suffix)).text();
  assert.equal((await post(edit)).status, 200);
  assert.equal((await post(edit)).status, 200);
  assert.equal((await post({ ...edit, operation: 'other' })).status, 409);
  assert.equal((await post({ ...edit, description: {} })).status, 400);
  assert.match(await read(), /private notes/);
  const layout = { action: 'update-placement' as const, spaceId: 's', itemId: 'p', position: null, bookmarked: false };
  store.apply({ ...layout, revision: 1, operation: 'fold', folded: true });
  for (const suffix of ['', '/activity', '/items/card/history']) assert.doesNotMatch(await read(suffix), /private notes/);
  const renamed = await post({ action: 'rename', operation: 'rename', id: 'card', revision: 2, title: 'New' });
  assert.equal(renamed.status, 200);
  assert.doesNotMatch(await renamed.text(), /private notes/);
  store.apply({ ...layout, revision: 2, operation: 'unfold', folded: false });
  assert.match(await read(), /private notes/);
});

test('repository hints and notes survive sharing, renaming and promotion', async t => {
  const store = PlanningStore.memory();
  t.after(() => store.close());
  const repositories = ['expo/expo', 'facebook/react-native'];
  store.apply({ action: 'create-space', spaceId: 'first', operation: 'first', title: 'Expo', repositories });
  store.apply({ action: 'rename-space', spaceId: 'first', operation: 'rename', revision: 1, title: 'SDK' });
  assert.deepEqual(store.listSpaces()[0].repositories, repositories);
  assert.deepEqual(store.view('first')!.space.repositories, repositories);
  store.apply({ action: 'create-space', spaceId: 'second', operation: 'second', title: 'Second' });
  const input = { action: 'create' as const, kind: 'idea' as const, id: 'note', title: 'Research', operation: 'idea', description };
  store.createAndPlace(input, 'first', 'place-note');
  assert.throws(() => store.createAndPlace({ ...input, description: { ...description, context: 'other' } }, 'first', 'place-note'));
  store.apply({ action: 'promote', id: 'note', operation: 'promote-note', revision: 1 });
  store.apply({ action: 'add-placement', itemId: 'note', spaceId: 'second', revision: 0, operation: 'share' });
  assert.deepEqual(store.view('second')!.entries[0].item.description, description);
  assert.throws(() => store.apply({ action: 'rename-space', spaceId: 'first', operation: 'bad',
    revision: 2, title: 'SDK', repositories: ['../private'] }));
});
