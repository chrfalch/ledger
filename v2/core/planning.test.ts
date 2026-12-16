import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { PlanningStore } from './planning.js';

const create = { operation: 'a', id: 'one', action: 'create', kind: 'idea', title: 'Measure startup' } as const;
function file(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'v2-test-'));
  t.after(() => rmSync(dir, { recursive: true }));
  return join(dir, 'fixture.db');
}

test('lost response replays original outcome after promotion and restart', t => {
  const path = file(t);
  const first = PlanningStore.create(path);
  const idea = first.apply(create);
  const renamed = first.apply({ operation: 'b', id: 'one', action: 'rename', title: 'Measure cold start', revision: 1 });
  const task = first.apply({ operation: 'c', id: 'one', action: 'promote', revision: 2 });
  first.close();
  const store = PlanningStore.open(path);
  t.after(() => store.close());
  assert.deepEqual(store.apply(create), idea);
  assert.deepEqual(store.get('one'), { ...renamed, kind: 'task', revision: 3 });
  assert.deepEqual(store.history('one'), [idea, renamed, task]);
});

test('stale writes, malformed input and conflicting reuse leave no events', t => {
  const store = PlanningStore.memory();
  t.after(() => store.close());
  const idea = store.apply(create);
  assert.throws(() => store.apply({ ...create, title: 'Other' }), /reused/);
  assert.throws(() => store.apply({ ...create, operation: 'b' }), /exists/);
  assert.throws(() => store.apply({ ...create, title: ' ' }), /title/);
  assert.throws(() => store.apply({ operation: 'c', id: 'one', action: 'promote', revision: 2 }), /Stale/);
  assert.deepEqual(store.history('one'), [idea]);
});

test('a failed history append rolls back the item and permits retry', t => {
  const path = file(t);
  const store = PlanningStore.create(path);
  t.after(() => store.close());
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  db.exec("CREATE TRIGGER fault BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT,'fault'); END");
  assert.throws(() => store.apply(create), /fault/);
  assert.equal(store.get('one'), undefined);
  db.exec('DROP TRIGGER fault');
  assert.equal(store.apply(create).revision, 1);
});

test('refuses unrelated SQLite stores without adding tables', t => {
  const path = file(t);
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  db.exec('CREATE TABLE other(id TEXT)');
  assert.throws(() => PlanningStore.open(path), /fixture/);
  assert.deepEqual(db.prepare('SELECT name FROM sqlite_schema').all().map(row => row.name), ['other']);
});

test('creation is exclusive and empty existing databases are never initialised', t => {
  const path = file(t);
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  db.exec('BEGIN IMMEDIATE');
  assert.throws(() => PlanningStore.create(path), /EEXIST/);
  assert.throws(() => PlanningStore.open(path), /fixture/);
  db.exec('ROLLBACK');
  assert.equal(db.prepare('SELECT name FROM sqlite_schema').get(), undefined);
});

test('canonical writes ignore inherited serialisers and reject malformed Unicode', t => {
  const store = PlanningStore.memory();
  t.after(() => store.close());
  const input = Object.assign(Object.create({ toJSON: () => null }), create);
  store.apply(input);
  input.title = 'Different';
  assert.throws(() => store.apply(input), /reused/);
  assert.throws(() => store.apply({ ...create, title: '\ud800' }), /title/);
  const item = store.apply({ ...create, operation: 'b', id: 'two', title: '🧭' });
  assert.deepEqual(store.get('two'), item);
});

test('spaces reopen with independent layouts and current shared items', t => {
  const path = file(t);
  const spaceId = 'canvas';
  const itemId = create.id;
  const createSpace = { operation: 'canvas', action: 'create-space', spaceId, title: 'Canvas' } as const;
  const add = { operation: 'place', action: 'add-placement', spaceId, itemId, revision: 0 } as const;
  const first = PlanningStore.create(path);
  assert.equal(first.view(spaceId), undefined);
  const originalSpace = first.apply(createSpace);
  assert.deepEqual(first.view(spaceId), { space: originalSpace, entries: [] });
  const backlog = first.apply({ ...createSpace, operation: 'backlog', spaceId: 'backlog', title: 'Backlog' });
  const idea = first.apply(create);
  const placed = first.apply(add);
  assert.deepEqual(placed, { spaceId, itemId, revision: 1, position: null, folded: false, bookmarked: false });
  first.apply({ ...add, operation: 'place-backlog', spaceId: backlog.id });
  const update = {
    operation: 'layout', action: 'update-placement', spaceId, itemId, revision: placed.revision,
    position: { x: -12.5, y: 42.25 }, folded: true, bookmarked: true,
  } as const;
  const layout = first.apply(update);
  const otherLayout = first.apply({
    ...update, operation: 'backlog-layout', spaceId: backlog.id,
    position: { x: 80, y: 10 }, folded: false, bookmarked: false,
  });
  const task = first.apply({ operation: 'promote', id: itemId, action: 'promote', revision: idea.revision });
  const item = first.apply({ operation: 'rename', id: itemId, action: 'rename', title: 'Measure cold startup', revision: task.revision });
  const space = first.apply({
    operation: 'rename-space', spaceId, action: 'rename-space', title: 'Startup work', revision: originalSpace.revision,
  });
  first.close();

  const store = PlanningStore.open(path);
  t.after(() => store.close());
  assert.deepEqual(store.listSpaces(), [backlog, space]);
  assert.deepEqual(store.view(spaceId), { space, entries: [{ item, placement: layout }] });
  assert.deepEqual(store.view(backlog.id), { space: backlog, entries: [{ item, placement: otherLayout }] });
  assert.deepEqual(store.history(itemId), [idea, task, item]);
  assert.deepEqual(store.apply(createSpace), originalSpace);
  assert.deepEqual(store.apply(add), placed);
  assert.deepEqual(store.apply({ ...update, position: { y: 42.25, x: -12.5 } }), layout);
  assert.deepEqual(store.view(spaceId), { space, entries: [{ item, placement: layout }] });
  const reset = store.apply({
    ...update, operation: 'reset-layout', revision: layout.revision, position: null, folded: false, bookmarked: false,
  });
  assert.deepEqual(reset, { ...placed, revision: 3 });
  assert.deepEqual(store.view(spaceId), { space, entries: [{ item, placement: reset }] });
  assert.deepEqual(store.view(backlog.id), { space: backlog, entries: [{ item, placement: otherLayout }] });
});

test('stale and reused operations cannot change a placement or a space', t => {
  const path = file(t);
  const first = PlanningStore.create(path);
  t.after(() => first.close());
  const other = PlanningStore.open(path);
  t.after(() => other.close());
  const spaceId = 'canvas';
  const itemId = create.id;
  const add = { operation: 'place', action: 'add-placement', spaceId, itemId, revision: 0 } as const;
  assert.throws(() => first.apply(add), /Unknown space/);
  first.apply({ operation: 'canvas', action: 'create-space', spaceId, title: 'Canvas' });
  assert.throws(() => first.apply(add), /Unknown item/);
  first.apply(create);
  assert.throws(() => first.apply({ ...add, operation: create.operation }), /reused/);
  assert.equal(first.apply(add).revision, 1);
  assert.throws(() => first.apply({ ...add, operation: 'duplicate', revision: 1 }), /exists/);

  const layout = {
    operation: 'layout', action: 'update-placement', spaceId, itemId, revision: 1,
    position: { x: 5, y: 10 }, folded: true, bookmarked: true,
  } as const;
  assert.throws(() => first.apply({ ...layout, position: { x: Infinity, y: 0 } }), /position/);
  assert.throws(() => first.apply({ ...layout, bookmarked: 1 as unknown as boolean }), /layout flags/);
  const placed = other.apply(layout);
  assert.throws(() => first.apply({ ...layout, bookmarked: false }), /reused/);
  assert.throws(() => first.apply({ ...layout, operation: 'stale-layout' }), /Stale/);
  assert.deepEqual(first.getPlacement(spaceId, itemId), placed);

  const rename = { operation: 'rename-space', action: 'rename-space', spaceId, revision: 1, title: 'New title' } as const;
  const space = other.apply(rename);
  assert.throws(() => first.apply({ ...rename, operation: 'stale-space' }), /Stale/);
  assert.deepEqual(first.listSpaces(), [space]);
});

test('removal is atomic, retains the item and keeps revisions across re-adds', t => {
  const path = file(t);
  const store = PlanningStore.create(path);
  const item = store.apply(create);
  const space = store.apply({ operation: 'canvas', action: 'create-space', spaceId: 'canvas', title: 'Canvas' });
  const other = store.apply({ operation: 'other', action: 'create-space', spaceId: 'other', title: 'Other' });
  const add = { operation: 'place', action: 'add-placement', spaceId: space.id, itemId: item.id, revision: 0 } as const;
  store.apply(add);
  const otherPlacement = store.apply({ ...add, operation: 'place-other', spaceId: other.id });
  const edit = {
    operation: 'layout', action: 'update-placement', spaceId: space.id, itemId: item.id, revision: 1,
    position: { x: 5, y: 10 }, folded: true, bookmarked: true,
  } as const;
  const layout = store.apply(edit);
  const remove = {
    operation: 'remove', action: 'remove-placement', spaceId: space.id, itemId: item.id, revision: layout.revision,
  } as const;
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  db.exec("CREATE TRIGGER fault BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT,'fault'); END");
  assert.throws(() => store.apply(remove), /fault/);
  assert.deepEqual(store.view(space.id), { space, entries: [{ item, placement: layout }] });
  db.exec('DROP TRIGGER fault');
  const removed = store.apply(remove);
  assert.deepEqual(removed, { spaceId: space.id, itemId: item.id, revision: 3, removed: true });
  store.close();

  const reopened = PlanningStore.open(path);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.get(item.id), item);
  assert.deepEqual(reopened.view(space.id), { space, entries: [] });
  assert.deepEqual(reopened.view(other.id), { space: other, entries: [{ item, placement: otherPlacement }] });
  assert.deepEqual(reopened.getPlacement(space.id, item.id), removed);
  assert.throws(() => reopened.apply({ ...add, operation: 'stale-add' }), /Stale/);
  const readded = reopened.apply({ ...add, operation: 'readd', revision: removed.revision });
  assert.deepEqual(readded, { ...otherPlacement, spaceId: space.id, revision: 4 });
  assert.throws(() => reopened.apply({ ...edit, operation: 'stale-edit', revision: layout.revision }), /Stale/);
  assert.deepEqual(reopened.apply(remove), removed);
  assert.deepEqual(reopened.view(space.id), { space, entries: [{ item, placement: readded }] });
});

test('refuses existing schema 1 planning fixtures without upgrading them', t => {
  const path = file(t);
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  db.exec(`
    PRAGMA application_id = 0x4c563250;
    PRAGMA user_version = 1;
    CREATE TABLE items (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, revision INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE events (
      sequence INTEGER PRIMARY KEY, operation TEXT UNIQUE NOT NULL,
      item TEXT NOT NULL REFERENCES items(id), revision INTEGER NOT NULL,
      request TEXT NOT NULL, result TEXT NOT NULL, UNIQUE(item, revision)
    ) STRICT;
    INSERT INTO items VALUES ('one', 'idea', 'Measure startup', 1);
  `);
  assert.throws(() => PlanningStore.open(path), /fixture/);
  assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 1);
  assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all().map(row => row.name),
    ['events', 'items']);
  assert.equal(db.prepare('SELECT title FROM items WHERE id=?').get('one')?.title, 'Measure startup');
});
