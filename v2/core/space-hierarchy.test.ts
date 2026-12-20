import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { PlanningStore } from './planning.js';

function database(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'space-tree-'));
  t.after(() => rmSync(dir, { recursive: true }));
  return join(dir, 'planning.sqlite');
}

function create(spaceId: string, parentSpaceId?: string | null) {
  return {
    action: 'create-space' as const, operation: 'create-' + spaceId, spaceId, title: spaceId,
    ...(parentSpaceId === undefined ? {} : { parentSpaceId }),
  };
}

function move(spaceId: string, parentSpaceId: string | null, revision = 1) {
  return {
    action: 'rename-space' as const, operation: 'move-' + spaceId + '-' + revision,
    spaceId, title: spaceId, parentSpaceId, revision,
  };
}

test('flat spaces stay roots until explicitly moved, and replay preserves the original receipt across restart', t => {
  const path = database(t);
  const store = PlanningStore.create(path);
  const root = store.apply(create('expo'));
  const flat = store.apply({ ...create('expo-sdk'), repositories: ['expo/expo'] });
  store.close();
  const reader = PlanningStore.openReadOnly(path);
  assert.deepEqual(reader.listSpaces(), [root, flat]);
  assert.ok(!Object.hasOwn(reader.view('expo-sdk')!.space, 'parentSpaceId'));
  reader.close();

  const writer = PlanningStore.open(path);
  const command = move('expo-sdk', 'expo');
  const receipt = writer.apply(command);
  assert.deepEqual(receipt, { ...flat, revision: 2, parentSpaceId: 'expo' });
  const renamed = writer.apply({
    action: 'rename-space', operation: 'rename', revision: 2, spaceId: flat.id, title: 'SDK duty',
  });
  assert.deepEqual(renamed, { ...receipt, revision: 3, title: 'SDK duty' });
  writer.close();

  const reopened = PlanningStore.open(path);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.apply(command), receipt);
  assert.throws(() => reopened.apply({ ...command, parentSpaceId: null }), /reused/);
  assert.deepEqual(reopened.view(flat.id)?.space, renamed);
  assert.deepEqual(reopened.listSpaces(), [root, renamed]);
  const detached = reopened.apply({ ...move(flat.id, null, 3), title: renamed.title });
  assert.deepEqual(detached, { ...flat, revision: 4, title: renamed.title });
  assert.deepEqual(reopened.view(flat.id)?.space, detached);
});

test('moving a branch leaves descendants, shared tasks, viewer settings and repositories intact', t => {
  const store = PlanningStore.memory();
  t.after(() => store.close());
  store.apply({ ...create('expo'), repositories: ['expo/expo'] });
  store.apply({ ...create('rn', null), repositories: ['facebook/react-native'] });
  const branch = store.apply(create('swiftpm', 'expo'));
  assert.deepEqual(branch, { id: 'swiftpm', title: 'swiftpm', revision: 1, parentSpaceId: 'expo' });
  store.apply({ ...create('build', 'swiftpm'), repositories: ['expo/expo', 'facebook/react-native'] });
  store.createAndPlace({ action: 'create', operation: 'new-task', id: 'task', kind: 'task', title: 'Build' },
    'build', 'place');
  store.apply({ action: 'add-placement', operation: 'share', spaceId: 'swiftpm', itemId: 'task', revision: 0 });
  store.apply({ action: 'update-placement', operation: 'star', spaceId: 'swiftpm', itemId: 'task',
    revision: 1, bookmarked: true, folded: false, position: null });
  const settings = store.preferences('swiftpm', 'viewer', { states: ['working'], collapsed: false, selected: 'task' });
  const original = store.view('swiftpm')!;
  const leaf = store.view('build');
  const command = move('swiftpm', 'rn');
  const preview = store.preview(() => store.apply(command));
  assert.equal(preview.result.parentSpaceId, 'rn');
  assert.deepEqual(store.view('swiftpm'), original);
  const moved = store.apply(command);
  assert.deepEqual(moved, preview.result);
  assert.deepEqual(store.view('swiftpm'), { ...original, space: moved });
  assert.deepEqual(store.preferences('swiftpm', 'viewer'), settings);
  assert.deepEqual(store.view('build'), leaf);
  assert.deepEqual(store.view('expo')?.entries, []);
  assert.deepEqual(store.view('rn')?.entries, []);
  assert.equal(store.preferences('rn', 'viewer'), null);
  store.setSpaceRemoved('expo', 1, true);
  assert.throws(() => store.setSpaceRemoved('rn', 1, true), /child|subspace/i);
});

test('unknown, malformed, self and indirect cycle targets fail atomically', t => {
  const store = PlanningStore.memory();
  t.after(() => store.close());
  for (const parent of ['unknown', 'root', '', 'not/an/id']) {
    assert.throws(() => store.apply(create('root', parent)), /parent|cycle|descendant/i);
  }
  store.apply(create('root'));
  let previous = 'root';
  for (let i = 0; i < 40; i++) {
    const next = 'child-' + i;
    store.apply(create(next, previous));
    previous = next;
  }
  const before = store.listSpaces();
  for (const parent of ['root', 'child-0', previous, 'unknown']) {
    assert.throws(() => store.apply({ ...move('root', parent), title: 'Rejected', repositories: ['a/b'] }),
      /parent|cycle|descendant/i);
  }
  assert.deepEqual(store.listSpaces(), before);
});

test('competing edits revalidate both revision and ancestry using the current tree', t => {
  const path = database(t);
  const one = PlanningStore.create(path);
  t.after(() => one.close());
  one.apply(create('a'));
  one.apply(create('b'));
  const two = PlanningStore.open(path);
  t.after(() => two.close());
  const proposal = move('b', 'a');
  two.preview(() => two.apply(proposal));
  one.apply(move('a', 'b'));
  assert.throws(() => two.apply(proposal), /parent|cycle|descendant/i);
  assert.throws(() => two.apply({ ...move('a', null), operation: 'stale' }), /stale/i);
  assert.equal(two.view('a')?.space.parentSpaceId, 'b');
  assert.equal(two.view('b')?.space.revision, 1);
});

test('remove leaves first, reject removed targets, and restore ancestors before their children', t => {
  const store = PlanningStore.memory();
  t.after(() => store.close());
  store.apply(create('root'));
  const child = store.apply(create('child', 'root'));
  store.apply(create('other'));
  assert.throws(() => store.setSpaceRemoved('root', 1, true), /child|subspace/i);
  store.setSpaceRemoved('child', 1, true);
  assert.deepEqual(store.removedSpaces(), [{ ...child, revision: 2 }]);
  assert.throws(() => store.apply(create('new', 'child')), /parent/i);
  assert.throws(() => store.apply(move('other', 'child')), /parent/i);
  store.setSpaceRemoved('root', 1, true);
  assert.throws(() => store.setSpaceRemoved('child', 2, false), /parent/i);
  assert.deepEqual(store.listSpaces().map(s => s.id), ['other']);
  store.setSpaceRemoved('root', 2, false);
  store.setSpaceRemoved('child', 2, false);
  assert.deepEqual(store.view('child')?.space, { ...child, revision: 3 });
  assert.deepEqual(store.removedSpaces(), []);
});
