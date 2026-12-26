import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { PlanningGraphError, PlanningStore } from './planning.js';

const planned = { stage: 'Planned', automatic: false, eligible: false, needsLocalWork: false, reasons: [] };
// LLP 0023: every entry says whether it is startable and gets Start.
const idle = { startable: false, getsStart: false };
const open = { startable: true, getsStart: true, unmetPrerequisites: 0 };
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
  assert.deepEqual(store.view(spaceId), { space, entries: [{ item, placement: layout, completion: planned, ...open }] });
  assert.deepEqual(store.view(backlog.id), { space: backlog, entries: [{ item, placement: otherLayout, completion: planned, ...open }] });
  assert.deepEqual(store.history(itemId), [idea, task, item]);
  assert.deepEqual(store.apply(createSpace), originalSpace);
  assert.deepEqual(store.apply(add), placed);
  assert.deepEqual(store.apply({ ...update, position: { y: 42.25, x: -12.5 } }), layout);
  assert.deepEqual(store.view(spaceId), { space, entries: [{ item, placement: layout, completion: planned, ...open }] });
  const reset = store.apply({
    ...update, operation: 'reset-layout', revision: layout.revision, position: null, folded: false, bookmarked: false,
  });
  assert.deepEqual(reset, { ...placed, revision: 3 });
  assert.deepEqual(store.view(spaceId), { space, entries: [{ item, placement: reset, completion: planned, ...open }] });
  assert.deepEqual(store.view(backlog.id), { space: backlog, entries: [{ item, placement: otherLayout, completion: planned, ...open }] });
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
  assert.deepEqual(store.view(space.id), { space, entries: [{ item, placement: layout, ...idle }] });
  db.exec('DROP TRIGGER fault');
  const removed = store.apply(remove);
  assert.deepEqual(removed, { spaceId: space.id, itemId: item.id, revision: 3, removed: true });
  store.close();

  const reopened = PlanningStore.open(path);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.get(item.id), item);
  assert.deepEqual(reopened.view(space.id), { space, entries: [] });
  assert.deepEqual(reopened.view(other.id), { space: other, entries: [{ item, placement: otherPlacement, ...idle }] });
  assert.deepEqual(reopened.getPlacement(space.id, item.id), removed);
  assert.throws(() => reopened.apply({ ...add, operation: 'stale-add' }), /Stale/);
  const readded = reopened.apply({ ...add, operation: 'readd', revision: removed.revision });
  assert.deepEqual(readded, { ...otherPlacement, spaceId: space.id, revision: 4 });
  assert.throws(() => reopened.apply({ ...edit, operation: 'stale-edit', revision: layout.revision }), /Stale/);
  assert.deepEqual(reopened.apply(remove), removed);
  assert.deepEqual(reopened.view(space.id), { space, entries: [{ item, placement: readded, ...idle }] });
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

test('a task with a long history finds its last step, container and requirements without reading all of it', t => {
  const path = file(t);
  const store = PlanningStore.create(path);
  t.after(() => store.close());
  store.apply({ action: 'create', operation: 'new', id: 'long', kind: 'task', title: 'Long' });
  const step = { when: 'the build is red', decider: 'agent' } as const;
  store.apply({ action: 'set-step', operation: 'step', id: 'long', revision: 1, step });
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  // An older store has no index until its first edit. Reading or opening it adds none.
  const indexed = () => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='item_event_action'").get();
  assert.ok(indexed());
  db.exec('DROP INDEX item_event_action');
  for (const open of [PlanningStore.openReadOnly, PlanningStore.open]) {
    const old = open(path);
    assert.deepEqual(old.get('long')?.step, step);
    old.close();
  }
  assert.throws(() => store.apply({ action: 'rename', operation: 'late', id: 'long', revision: 1, title: 'Late' }), /Stale/);
  store.preview(() => store.apply({ action: 'rename', operation: 'try', id: 'long', revision: 2, title: 'Try' }));
  assert.ok(!indexed());
  for (let revision = 2; revision < 60; revision++)
    store.apply({ action: 'rename', operation: 'typing-' + revision, id: 'long', revision, title: 'Long ' + revision });
  assert.ok(indexed());
  assert.deepEqual(store.get('long'), { id: 'long', kind: 'task', title: 'Long 59', revision: 60, step });
  // The program must ask in the words of the index, or SQLite reads every event again.
  const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT result FROM events e WHERE e.item=? AND e.space IS NULL AND e.rowId IS NULL
    AND e.dependsOn IS NULL AND json_extract(e.request, '$.action')='set-step' ORDER BY e.revision DESC LIMIT 1`).get('long');
  assert.match(String(plan?.detail), /item_event_action \(item=\? AND <expr>=\?\)/);
});

const addRow = {
  action: 'create-row', operation: 'add-first', parentId: 'one', rowId: 'row-z',
  title: 'Add coverage', revision: 0, link: 'https://example.org/coverage',
} as const;
const editRow = {
  action: 'edit-row', operation: 'complete-first', parentId: addRow.parentId, rowId: addRow.rowId,
  revision: 1, title: 'Add startup coverage', completed: true,
} as const;
const promoteRow = {
  action: 'promote-row', operation: 'promote-first', parentId: addRow.parentId, rowId: addRow.rowId,
  revision: 2, childId: 'coverage-child',
} as const;

test('inline rows keep insertion order, check revisions, and replay across connections', t => {
  const path = file(t);
  const store = PlanningStore.create(path);
  t.after(() => store.close());
  const other = PlanningStore.open(path);
  t.after(() => other.close());
  assert.throws(() => store.apply(addRow), /parent task/);
  store.apply(create);
  assert.throws(() => store.apply(addRow), /parent task/);
  const task = store.apply({ operation: 'task', id: create.id, action: 'promote', revision: 1 });
  const space = store.apply({ operation: 'canvas', action: 'create-space', spaceId: 'canvas', title: 'Canvas' });
  const placement = store.apply({
    operation: 'place', action: 'add-placement', spaceId: space.id, itemId: task.id, revision: 0,
  });
  assert.throws(() => store.apply({ ...addRow, revision: 1 }), /Stale/);
  assert.throws(() => store.apply({ ...addRow, link: 'javascript:alert(1)' }), /Invalid link/);
  const first = store.apply(addRow);
  assert.deepEqual(first, {
    parentId: task.id, rowId: addRow.rowId, title: addRow.title, link: addRow.link,
    position: 1, revision: 1, completed: false, promoted: false,
  });
  const second = other.apply({
    ...addRow, operation: 'add-second', rowId: 'row-a', title: 'Write notes', link: null, completed: true,
  });
  assert.equal(second.position, 2);
  assert.equal(second.completed, true);
  assert.equal(second.link, null);
  assert.throws(() => store.apply({ ...addRow, operation: 'duplicate' }), /Stale/);
  assert.throws(() => store.apply({ ...addRow, operation: 'duplicate', revision: 1 }), /already exists/);
  const edited = other.apply(editRow);
  assert.deepEqual(edited, { ...first, revision: 2, title: editRow.title, completed: true });
  assert.throws(() => store.apply({ ...editRow, operation: 'stale', completed: false }), /Stale/);
  assert.throws(() => store.apply({ ...editRow, title: 'Different' }), /reused/);
  assert.deepEqual(store.apply({ ...addRow, completed: false }), first);
  assert.deepEqual(store.apply(editRow), edited);
  assert.deepEqual(store.view(space.id), { space, entries: [{ item: task, placement, completion: { ...planned, stage: 'Verified', eligible: true }, rows: [edited, second], ...idle, unmetPrerequisites: 0 }] });
  assert.deepEqual(store.history(task.id).map(item => item.revision), [1, 2]);
});

test('promotion carries progress into a new task and persists the original row and replay', t => {
  const path = file(t);
  const store = PlanningStore.create(path);
  store.apply({ ...create, kind: 'task' });
  store.apply({ operation: 'canvas', action: 'create-space', spaceId: 'canvas', title: 'Canvas' });
  store.apply({ operation: 'place-parent', action: 'add-placement', spaceId: 'canvas', itemId: create.id, revision: 0 });
  store.apply(addRow);
  const edited = store.apply(editRow);
  assert.throws(() => store.apply({ ...promoteRow, childId: create.id }), /already exists/);
  assert.throws(() => store.apply({ ...promoteRow, revision: 1 }), /Stale/);
  const promotion = store.apply(promoteRow);
  assert.deepEqual(promotion, {
    row: { ...edited, revision: 3, promoted: true, childId: promoteRow.childId },
    child: {
      id: promoteRow.childId, kind: 'task', title: edited.title, revision: 1,
      parentId: create.id, sourceRowId: edited.rowId, link: edited.link, completed: true,
    },
  });
  const renamed = store.apply({
    operation: 'rename-child', action: 'rename', id: promotion.child.id, title: 'Expand coverage', revision: 1,
  });
  store.apply({
    operation: 'place-child', action: 'add-placement', spaceId: 'canvas', itemId: renamed.id, revision: 0,
  });
  store.close();

  const reopened = PlanningStore.open(path);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.get(promotion.child.id), { ...promotion.child, title: 'Expand coverage', revision: 2 });
  assert.deepEqual(reopened.history(promotion.child.id), [promotion.child, renamed]);
  assert.deepEqual(reopened.view('canvas')?.entries.find(entry => entry.item.id === create.id)?.rows, [promotion.row]);
  assert.deepEqual(reopened.apply(promoteRow), promotion);
  assert.throws(() => reopened.apply({ ...promoteRow, childId: 'different' }), /reused/);
  assert.throws(() => reopened.apply({ ...promoteRow, operation: 'again', childId: 'different' }), /Stale/);
  assert.throws(() => reopened.apply({ ...promoteRow, operation: 'again', childId: 'different', revision: 3 }), /promoted/);
  assert.throws(() => reopened.apply({ ...editRow, operation: 'edit-promoted', revision: 3, completed: false }), /promoted/);
  assert.equal(reopened.get('different'), undefined);
});

test('promotion rolls back child and row together if the journal append fails', t => {
  const path = file(t);
  const store = PlanningStore.create(path);
  t.after(() => store.close());
  store.apply({ ...create, kind: 'task' });
  store.apply(addRow);
  store.apply(editRow);
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  db.exec("CREATE TRIGGER fault BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT,'fault'); END");
  assert.throws(() => store.apply(promoteRow), /fault/);
  assert.equal(store.get(promoteRow.childId), undefined);
  assert.deepEqual(store.history(promoteRow.childId), []);
  db.exec('DROP TRIGGER fault');
  const promotion = store.apply(promoteRow);
  assert.equal(promotion.row.revision, 3);
  assert.equal(promotion.child.completed, true);
});

test('space views only expose connections between active placements', t => {
  const store = PlanningStore.memory();
  t.after(() => store.close());
  const parent = store.apply({ ...create, kind: 'task' });
  const place = (spaceId: string, itemId: string) => store.apply({
    operation: `place-${spaceId}-${itemId}`, action: 'add-placement', spaceId, itemId, revision: 0,
  });
  for (const spaceId of ['both', 'parent-only', 'child-only']) {
    store.apply({ operation: spaceId, action: 'create-space', spaceId, title: spaceId });
  }
  place('both', parent.id);
  place('parent-only', parent.id);
  store.apply(addRow);
  store.apply(editRow);
  const { row, child } = store.apply(promoteRow);
  assert.equal(store.getPlacement('both', child.id), undefined);
  const childPlacement = place('both', child.id);
  place('child-only', child.id);
  const entries = (spaceId: string) => store.view(spaceId)?.entries ?? [];
  assert.deepEqual(entries('both').find(entry => entry.item.id === parent.id)?.rows, [row]);
  assert.deepEqual(entries('both').find(entry => entry.item.id === child.id)?.item, child);
  assert.equal(entries('parent-only').length, 1);
  const { childId, ...source } = row;
  assert.deepEqual(entries('parent-only')[0].rows, [source]);
  assert.ok(!JSON.stringify(entries('parent-only')).includes(childId!));
  assert.equal(entries('child-only').length, 1);
  assert.deepEqual(entries('child-only')[0].item, {
    id: child.id, title: child.title, kind: child.kind, revision: child.revision, link: child.link, completed: true,
  });
  store.apply({
    operation: 'remove-child', action: 'remove-placement', spaceId: 'both', itemId: child.id,
    revision: childPlacement.revision,
  });
  assert.deepEqual(entries('both')[0].rows, [source]);
  assert.deepEqual(store.get(child.id), child);
});

test('the row schema guard leaves placement-era fixtures untouched', t => {
  const path = file(t);
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  db.exec(`
    PRAGMA application_id = 0x4c563250;
    PRAGMA user_version = 2;
    CREATE TABLE items (id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, revision INTEGER NOT NULL) STRICT;
    INSERT INTO items VALUES ('one', 'task', 'Measure startup', 1);
  `);
  assert.throws(() => PlanningStore.open(path), /fixture/);
  assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 2);
  assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name='inline_rows'").get(), undefined);
  assert.equal(db.prepare('SELECT title FROM items WHERE id=?').get('one')?.title, 'Measure startup');
});

const addDependency = {
  operation: 'add-edge', action: 'add-dependency', taskId: 'consumer', dependsOn: 'target', revision: 0,
} as const;
const removeDependency = { ...addDependency, operation: 'remove-edge', action: 'remove-dependency', revision: 1 } as const;

function task(store: PlanningStore, id: string) {
  return store.apply({ operation: `task-${id}`, action: 'create', id, kind: 'task', title: 'Shared title' });
}

test('dependency revisions and original operation results survive removal, re-add and reopen', t => {
  const path = file(t);
  const store = PlanningStore.create(path);
  const consumer = task(store, addDependency.taskId);
  const target = task(store, addDependency.dependsOn);
  const other = PlanningStore.open(path);
  const added = other.apply(addDependency);
  assert.deepEqual(added, { taskId: consumer.id, dependsOn: target.id, revision: 1 });
  assert.throws(() => store.apply({ ...addDependency, operation: 'stale-add' }), /Stale revision/);
  assert.throws(() => store.apply({ ...addDependency, operation: 'duplicate', revision: 1 }), /already exists/);
  assert.throws(() => store.apply({ ...addDependency, dependsOn: 'other' }), /reused/);
  const removed = store.apply(removeDependency);
  assert.deepEqual(removed, { ...added, revision: 2, removed: true });
  assert.throws(() => other.apply({ ...removeDependency, operation: 'stale-remove' }), /Stale revision/);
  other.close();
  store.close();

  const reopened = PlanningStore.open(path);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.getDependency(consumer.id, target.id), removed);
  assert.throws(() => reopened.apply({ ...addDependency, operation: 'stale-readd' }), /Stale revision/);
  const readded = reopened.apply({ ...addDependency, operation: 'readd', revision: removed.revision });
  assert.deepEqual(readded, { ...added, revision: 3 });
  assert.throws(() => reopened.apply({ ...removeDependency, operation: 'stale-after-readd' }), /Stale revision/);
  assert.deepEqual(reopened.apply(addDependency), added);
  assert.deepEqual(reopened.apply(removeDependency), removed);
  assert.deepEqual(reopened.getDependency(consumer.id, target.id), readded);
  const renamed = reopened.apply({ operation: 'rename-consumer', action: 'rename', id: consumer.id, title: 'Renamed', revision: 1 });
  assert.deepEqual(reopened.history(consumer.id), [consumer, renamed]);
  assert.deepEqual(reopened.history(target.id), [target]);
});

test('dependency writes roll back when their event append fails and can be retried', t => {
  const path = file(t);
  const store = PlanningStore.create(path);
  t.after(() => store.close());
  const { taskId, dependsOn } = addDependency;
  task(store, taskId);
  task(store, dependsOn);
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  const fault = "CREATE TRIGGER fault BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT,'fault'); END";
  db.exec(fault);
  assert.throws(() => store.apply(addDependency), /fault/);
  assert.equal(store.getDependency(taskId, dependsOn), undefined);
  db.exec('DROP TRIGGER fault');
  const added = store.apply(addDependency);
  db.exec(fault);
  assert.throws(() => store.apply(removeDependency), /fault/);
  assert.deepEqual(store.getDependency(taskId, dependsOn), added);
  db.exec('DROP TRIGGER fault');
  assert.equal(store.apply(removeDependency).removed, true);
});

test('dependencies require task IDs and reject self-dependencies', t => {
  const store = PlanningStore.memory();
  t.after(() => store.close());
  const consumer = task(store, addDependency.taskId);
  const idea = store.apply(create);
  assert.throws(() => store.apply({ ...addDependency, taskId: idea.id }), /consumer task "one"/);
  assert.throws(() => store.apply({ ...addDependency, dependsOn: idea.id }), /target task "one"/);
  assert.throws(() => store.apply(addDependency), /target task "target"/);
  assert.throws(() => store.apply({ ...addDependency, dependsOn: consumer.title }), /Invalid ID/);
  assert.throws(() => store.apply({ ...addDependency, dependsOn: consumer.id }), /Dependency cycle: consumer:ready -> consumer:ready/);
  assert.equal(store.getDependency(consumer.id, consumer.id), undefined);
});

test('space views show only active dependency targets also placed in the same space', t => {
  const store = PlanningStore.memory();
  t.after(() => store.close());
  const consumer = task(store, addDependency.taskId);
  const target = task(store, addDependency.dependsOn);
  const alpha = task(store, 'alpha');
  for (const spaceId of ['both', 'consumer-only', 'target-only']) {
    store.apply({ operation: spaceId, action: 'create-space', spaceId, title: spaceId });
  }
  const place = (spaceId: string, itemId: string) => store.apply({
    operation: `place-${spaceId}-${itemId}`, action: 'add-placement', spaceId, itemId, revision: 0,
  });
  place('both', consumer.id);
  place('consumer-only', consumer.id);
  place('target-only', target.id);
  const added = store.apply(addDependency);
  const entry = (spaceId: string, id: string) => store.view(spaceId)?.entries.find(entry => entry.item.id === id);
  assert.equal(entry('both', consumer.id)?.dependencyIds, undefined);
  const placement = place('both', target.id);
  place('both', alpha.id);
  store.apply({ ...addDependency, operation: 'add-alpha', dependsOn: alpha.id });
  assert.deepEqual(entry('both', consumer.id)?.dependencyIds, [alpha.id, target.id]);
  assert.deepEqual(entry('both', consumer.id)?.dependencyRevisions, { alpha: 1, target: 1 });
  assert.equal(entry('consumer-only', consumer.id)?.dependencyRevisions, undefined);
  assert.equal(entry('consumer-only', consumer.id)?.dependencyIds, undefined);
  assert.equal(entry('target-only', target.id)?.dependencyIds, undefined);
  store.apply({
    operation: 'hide-target', action: 'remove-placement', spaceId: 'both', itemId: target.id, revision: placement.revision,
  });
  assert.deepEqual(entry('both', consumer.id)?.dependencyIds, [alpha.id]);
  assert.deepEqual(entry('both', consumer.id)?.dependencyRevisions, { alpha: 1 });
  assert.deepEqual(store.getDependency(consumer.id, target.id), added);
  store.apply({ operation: 'show-target', action: 'add-placement', spaceId: 'both', itemId: target.id, revision: 2 });
  store.apply(removeDependency);
  assert.deepEqual(entry('both', consumer.id)?.dependencyIds, [alpha.id]);
  assert.deepEqual(entry('both', consumer.id)?.dependencyRevisions, { alpha: 1, target: 2 });
  assert.equal(entry('consumer-only', consumer.id)?.dependencyRevisions, undefined);
  assert.deepEqual(entry('both', consumer.id)?.item, consumer);
});

test('cycle validation uses promoted parent links across spaces and rolls back rejected edges', t => {
  const store = PlanningStore.memory();
  t.after(() => store.close());
  const parent = task(store, addRow.parentId);
  const external = task(store, 'external');
  store.apply(addRow);
  store.apply(editRow);
  const { child } = store.apply(promoteRow);
  for (const spaceId of ['parent-space', 'external-space']) {
    store.apply({ operation: spaceId, action: 'create-space', spaceId, title: spaceId });
  }
  for (const [spaceId, itemId] of [['parent-space', parent.id], ['parent-space', child.id], ['external-space', external.id]]) {
    store.apply({ operation: `place-${itemId}`, action: 'add-placement', spaceId, itemId, revision: 0 });
  }
  const externalWait = store.apply({ ...addDependency, taskId: external.id, dependsOn: child.id });
  const parentWait = { ...addDependency, operation: 'parent-wait', taskId: parent.id, dependsOn: external.id };
  assert.throws(() => store.apply(parentWait), {
    message: /Parent\/dependency cycle: .*coverage-child:ready -> one:ready \[parent-readiness: .*one:ready -> external:complete/,
  });
  assert.equal(store.getDependency(parent.id, external.id), undefined);
  assert.deepEqual(store.getDependency(external.id, child.id), externalWait);
  assert.deepEqual(store.history(child.id), [child]);
  const removed = store.apply({ ...removeDependency, taskId: external.id, dependsOn: child.id });
  assert.equal(store.apply(parentWait).revision, 1);
  assert.throws(() => store.apply({
    ...addDependency, operation: 'readd-external-wait', taskId: external.id, dependsOn: child.id, revision: removed.revision,
  }), /Parent\/dependency cycle/);
  assert.deepEqual(store.getDependency(external.id, child.id), removed);
});

test('the dependency schema guard leaves row-era fixtures untouched', t => {
  const path = file(t);
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  db.exec(`
    PRAGMA application_id = 0x4c563250;
    PRAGMA user_version = 3;
    CREATE TABLE inline_rows (id TEXT PRIMARY KEY, title TEXT NOT NULL) STRICT;
    INSERT INTO inline_rows VALUES ('row-z', 'Add coverage');
  `);
  assert.throws(() => PlanningStore.open(path), /fixture/);
  assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 3);
  assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name='dependencies'").get(), undefined);
  assert.equal(db.prepare('SELECT title FROM inline_rows WHERE id=?').get('row-z')?.title, 'Add coverage');
});

function activitySpace(store: PlanningStore, spaceId: string, ...items: string[]) {
  store.apply({ action: 'create-space', operation: spaceId, spaceId, title: spaceId });
  for (const itemId of items) {
    store.apply({ action: 'add-placement', operation: `place-${spaceId}-${itemId}`, spaceId, itemId, revision: 0 });
  }
}

test('activity projects each committed planning action once in recorded order after retries and reopen', t => {
  const path = file(t);
  const store = PlanningStore.create(path);
  const child = promoteRow.childId;
  const add = { ...addDependency, dependsOn: child };
  const remove = { ...removeDependency, dependsOn: child };
  store.apply(create);
  store.apply({ action: 'rename', operation: 'rename', id: 'one', revision: 1, title: 'Startup' });
  store.apply({ action: 'promote', operation: 'promote', id: 'one', revision: 2 });
  store.apply(addRow);
  store.apply(editRow);
  store.apply(promoteRow);
  store.apply({ action: 'rename', operation: 'rename-child', id: child, revision: 1, title: 'Coverage' });
  task(store, 'consumer');
  store.apply(add);
  store.apply(remove);
  activitySpace(store, 'all', 'one', child, 'consumer');
  store.apply({ action: 'rename-space', operation: 'rename-space', spaceId: 'all', revision: 1, title: 'All' });
  store.close();

  const reopened = PlanningStore.open(path);
  t.after(() => reopened.close());
  for (const command of [create, addRow, editRow, promoteRow, add, remove]) reopened.apply(command);
  assert.throws(() => reopened.apply({ ...add, operation: 'stale' }), /Stale/);
  // A read must work while another connection holds the writer reservation.
  const writer = new DatabaseSync(path);
  t.after(() => writer.close());
  writer.exec('BEGIN IMMEDIATE');
  const itemId = 'one';
  const rowId = addRow.rowId;
  assert.deepEqual(reopened.activity('all'), { entries: [
    { sequence: 10, action: 'remove-dependency', itemId: 'consumer', revision: 2, dependsOn: child },
    { sequence: 9, action: 'add-dependency', itemId: 'consumer', revision: 1, dependsOn: child },
    { sequence: 8, action: 'create', itemId: 'consumer', revision: 1, kind: 'task', title: 'Shared title' },
    { sequence: 7, action: 'rename', itemId: child, revision: 2, kind: 'task', title: 'Coverage' },
    { sequence: 6, action: 'promote-row', itemId, revision: 3, rowId, childId: child },
    { sequence: 5, action: 'edit-row', itemId, revision: 2, rowId, title: editRow.title, completed: true },
    { sequence: 4, action: 'create-row', itemId, revision: 1, rowId, title: addRow.title, completed: false },
    { sequence: 3, action: 'promote', itemId, revision: 3, kind: 'task', title: 'Startup' },
    { sequence: 2, action: 'rename', itemId, revision: 2, kind: 'idea', title: 'Startup' },
    { sequence: 1, action: 'create', itemId, revision: 1, kind: 'idea', title: create.title },
  ] });
});

test('activity pages skip unrelated events and stay stable when newer events arrive', t => {
  const path = file(t);
  const store = PlanningStore.create(path);
  t.after(() => store.close());
  assert.equal(store.activity('missing'), undefined);
  activitySpace(store, 'empty');
  assert.deepEqual(store.activity('empty'), { entries: [] });
  store.apply(create);
  activitySpace(store, 'ideas', 'one');
  const rename = (revision: number) => ({
    action: 'rename', operation: `rename-${revision}`, id: 'one', title: `Idea ${revision}`, revision,
  } as const);
  for (const revision of [1, 2, 3]) {
    store.apply(rename(revision));
    task(store, `unplaced-${revision}`);
  }
  const original = store.activity('ideas')!.entries;
  assert.deepEqual(original.map(e => e.revision), [4, 3, 2, 1]);
  const first = store.activity('ideas', { limit: 2 })!;
  assert.deepEqual(first, { entries: original.slice(0, 2), nextBefore: original[1].sequence });

  const writer = PlanningStore.open(path);
  t.after(() => writer.close());
  writer.apply(rename(4));
  assert.equal(store.activity('ideas', { limit: 1 })!.entries[0].revision, 5);
  const query = { before: first.nextBefore, limit: 2 };
  const last = store.activity('ideas', query);
  assert.deepEqual(last, { entries: original.slice(2) });
  assert.deepEqual(store.activity('ideas', query), last);
  assert.deepEqual(store.activity('ideas', { before: original.at(-1)!.sequence }), { entries: [] });
  for (const invalid of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => store.activity('ideas', { limit: invalid }), /limit/);
    assert.throws(() => store.activity('ideas', { before: invalid }), /cursor/);
  }
  assert.throws(() => store.activity('ideas', { limit: 101 }), /limit/);
});

test('activity hides cross-space and removed endpoints including promotion origins and inherited fields', t => {
  const store = PlanningStore.memory();
  t.after(() => store.close());
  store.apply({ ...create, kind: 'task' });
  store.apply(addRow);
  store.apply(editRow);
  activitySpace(store, 'child-only');
  store.promoteAndPlace(promoteRow, 'child-only', 'private-placement');
  store.promoteAndPlace(promoteRow, 'child-only', 'private-placement');
  const child = promoteRow.childId;
  store.apply({ action: 'rename', operation: 'rename-child', id: child, revision: 1, title: 'Visible' });
  task(store, 'consumer');
  store.apply({ ...addDependency, dependsOn: child });
  store.apply({ ...removeDependency, dependsOn: child });
  activitySpace(store, 'parents', 'one', 'consumer');
  activitySpace(store, 'both', 'one', 'consumer', child);

  assert.deepEqual(store.activity('child-only', { limit: 1 }), { entries: [
    { sequence: 7, action: 'rename', itemId: child, revision: 2, title: 'Visible', kind: 'task' },
  ] });
  const parents = store.activity('parents')!;
  assert.deepEqual(parents.entries.map(e => e.action), ['create', 'edit-row', 'create-row', 'create']);
  assert.doesNotMatch(JSON.stringify(parents), /coverage-child|https:|link|Visible/);
  const both = store.activity('both')!;
  assert.equal(both.entries.length, 8);
  const tree = store.activity('both', { limit: 1 }, 'one')!;
  assert.equal(tree.entries[0].itemId, child);
  const rest = store.activity('both', { before: tree.nextBefore }, 'one')!;
  assert.deepEqual(rest.entries.map(e => e.action), ['promote-row', 'edit-row', 'create-row', 'create']);
  assert.equal(store.activity('child-only', {}, 'one'), undefined);
  assert.deepEqual(both.entries.filter(e => e.action === 'promote-row'), [
    { sequence: 5, action: 'promote-row', itemId: 'one', rowId: addRow.rowId, childId: child, revision: 3 },
  ]);
  store.apply({ action: 'remove-placement', operation: 'hide', spaceId: 'both', itemId: child, revision: 1 });
  assert.deepEqual(store.activity('both'), parents);
  assert.deepEqual(store.activity('both', { before: both.entries[0].sequence }), parents);
  store.apply({ action: 'add-placement', operation: 'restore', spaceId: 'both', itemId: child, revision: 2 });
  assert.deepEqual(store.activity('both'), both);
});

test('activity rechecks nested folds per page and keeps the folded card visible', t => {
  const store = PlanningStore.memory();
  t.after(() => store.close());
  store.apply({ ...create, kind: 'task' });
  store.apply(addRow);
  store.apply(editRow);
  store.apply(promoteRow);
  const parentId = promoteRow.childId;
  store.apply({ ...addRow, operation: 'nested', parentId, rowId: 'nested', title: 'Hidden' });
  store.apply({ ...promoteRow, operation: 'nested-child', parentId, rowId: 'nested', childId: 'leaf', revision: 1 });
  task(store, 'consumer');
  store.apply({ ...addDependency, dependsOn: 'leaf' });
  store.apply({ action: 'rename', operation: 'rename', id: 'one', title: 'Root', revision: 1 });
  activitySpace(store, 'tree', 'one', parentId, 'leaf', 'consumer');
  const expanded = store.activity('tree')!;
  const first = store.activity('tree', { limit: 1 })!;
  const layout = {
    action: 'update-placement', operation: 'fold', spaceId: 'tree', itemId: 'one', revision: 1,
    folded: true, bookmarked: false, position: null,
  } as const;
  store.apply(layout);
  const folded = store.activity('tree')!;
  assert.equal(store.activity('tree', {}, 'leaf'), undefined);
  assert.deepEqual(store.activity('tree', {}, 'one')!.entries.map(e => e.sequence), [9, 3, 2, 1]);
  assert.deepEqual(folded.entries.map(e => e.sequence), [9, 7, 3, 2, 1]);
  assert.deepEqual(store.activity('tree', { before: first.nextBefore, limit: 4 }), { entries: folded.entries.slice(1) });
  store.apply({ ...layout, operation: 'unfold', revision: 2, folded: false });
  assert.deepEqual(store.activity('tree'), expanded);
});

test('createAndPlace commits ideas and tasks atomically and rolls back failed placement writes', t => {
  const path = file(t);
  const store = PlanningStore.create(path);
  t.after(() => store.close());
  const canvas = store.apply({ action: 'create-space', operation: 'space-canvas', spaceId: 'canvas', title: 'Canvas' });
  const createIdea = { action: 'create', operation: 'create-idea', id: 'idea-1', kind: 'idea', title: 'Draft idea' } as const;
  const createTask = { action: 'create', operation: 'create-task', id: 'task-1', kind: 'task', title: 'Ship task' } as const;

  assert.throws(() => store.createAndPlace(
    { action: 'rename', operation: 'bad', id: 'idea-1', revision: 1, title: 'No' } as unknown as typeof createIdea,
    'canvas', 'place-bad',
  ), /Expected creation/);
  assert.throws(() => store.createAndPlace(
    { ...createIdea, extra: true } as unknown as typeof createIdea, 'canvas', 'place-bad',
  ), /Unexpected field/);
  assert.throws(() => store.createAndPlace(createIdea, 'bad space', 'place-bad'), /Invalid ID/);
  assert.throws(() => store.createAndPlace(createIdea, 'canvas', ''), /Invalid ID/);

  // Unknown space, reused placement operation, and colliding operation IDs must roll back the item.
  assert.throws(() => store.createAndPlace(createIdea, 'missing', 'place-idea'), /Unknown space/);
  assert.throws(() => store.createAndPlace(createIdea, 'canvas', 'space-canvas'), /reused/);
  assert.throws(() => store.createAndPlace(createIdea, 'canvas', createIdea.operation), /reused/);
  assert.equal(store.get(createIdea.id), undefined);
  assert.deepEqual(store.history(createIdea.id), []);
  assert.equal(store.getPlacement('missing', createIdea.id), undefined);
  assert.equal(store.getPlacement('canvas', createIdea.id), undefined);
  assert.deepEqual(store.view('canvas'), { space: canvas, entries: [] });

  // A SQLite fault on the second (placement) event rolls back item, placement, and creation event.
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  db.exec("CREATE TRIGGER fault BEFORE INSERT ON events WHEN NEW.space IS NOT NULL BEGIN SELECT RAISE(ABORT,'fault'); END");
  assert.throws(() => store.createAndPlace(createIdea, 'canvas', 'place-idea'), /fault/);
  assert.throws(() => store.createAndPlace(createTask, 'canvas', 'place-task'), /fault/);
  assert.equal(store.get(createIdea.id), undefined);
  assert.equal(store.get(createTask.id), undefined);
  assert.deepEqual(store.history(createIdea.id), []);
  assert.deepEqual(store.history(createTask.id), []);
  assert.equal(store.getPlacement('canvas', createIdea.id), undefined);
  assert.equal(store.getPlacement('canvas', createTask.id), undefined);
  assert.deepEqual(store.view('canvas'), { space: canvas, entries: [] });
  db.exec('DROP TRIGGER fault');

  // After clearing the fault, the same operation IDs commit both idea and task cleanly.
  const idea = store.createAndPlace(createIdea, 'canvas', 'place-idea');
  const createdTask = store.createAndPlace(createTask, 'canvas', 'place-task');
  assert.deepEqual(idea, { id: 'idea-1', kind: 'idea', title: 'Draft idea', revision: 1 });
  assert.deepEqual(createdTask, { id: 'task-1', kind: 'task', title: 'Ship task', revision: 1 });
  const ideaPlacement = { spaceId: 'canvas', itemId: idea.id, revision: 1, position: null, folded: false, bookmarked: false };
  const taskPlacement = { spaceId: 'canvas', itemId: createdTask.id, revision: 1, position: null, folded: false, bookmarked: false };
  assert.deepEqual(store.getPlacement('canvas', idea.id), ideaPlacement);
  assert.deepEqual(store.getPlacement('canvas', createdTask.id), taskPlacement);
  assert.deepEqual(store.view('canvas'), {
    space: canvas,
    entries: [{ item: idea, placement: ideaPlacement, ...idle }, { item: createdTask, placement: taskPlacement, completion: planned, ...open }],
  });
  assert.deepEqual(store.history(idea.id), [idea]);
  assert.deepEqual(store.history(createdTask.id), [createdTask]);
});

test('createAndPlace binds destination and operation IDs and keeps standalone receipts separate', t => {
  const store = PlanningStore.memory();
  t.after(() => store.close());
  store.apply({ action: 'create-space', operation: 'space-canvas', spaceId: 'canvas', title: 'Canvas' });
  store.apply({ action: 'create-space', operation: 'space-other', spaceId: 'other', title: 'Other' });
  const createIdea = { action: 'create', operation: 'create-idea', id: 'idea-1', kind: 'idea', title: 'Draft idea' } as const;
  const idea = store.createAndPlace(createIdea, 'canvas', 'place-idea');
  const promoted = store.apply({ action: 'promote', operation: 'promote-idea', id: idea.id, revision: 1 });
  const moved = store.apply({
    action: 'update-placement', operation: 'move-idea', spaceId: 'canvas', itemId: idea.id, revision: 1,
    position: { x: 40, y: 90 }, folded: true, bookmarked: true,
  });

  // Exact replay returns the original revision-1 item and preserves later item and placement edits.
  assert.deepEqual(store.createAndPlace(createIdea, 'canvas', 'place-idea'), idea);
  assert.deepEqual(store.get(idea.id), promoted);
  assert.deepEqual(store.getPlacement('canvas', idea.id), moved);

  // Changed destination, placement operation, creation operation, or payload must be rejected.
  assert.throws(() => store.createAndPlace(createIdea, 'other', 'place-idea'), /reused/);
  assert.throws(() => store.createAndPlace(createIdea, 'canvas', 'other-place'), /reused/);
  assert.throws(() => store.createAndPlace({ ...createIdea, operation: 'other-create' }, 'canvas', 'place-idea'), /exists/);
  assert.throws(() => store.createAndPlace({ ...createIdea, operation: 'other-create', id: 'idea-2' }, 'canvas', 'place-idea'), /reused/);
  assert.throws(() => store.createAndPlace({ ...createIdea, title: 'Changed' }, 'canvas', 'place-idea'), /reused/);
  assert.throws(() => store.createAndPlace({ ...createIdea, kind: 'task' }, 'canvas', 'place-idea'), /reused/);
  assert.equal(store.get('idea-2'), undefined);
  assert.equal(store.getPlacement('other', idea.id), undefined);

  // Paired receipts conflict with standalone apply on either operation ID.
  assert.throws(() => store.apply(createIdea), /reused/);
  assert.throws(() => store.apply({
    action: 'add-placement', operation: 'place-idea', spaceId: 'canvas', itemId: idea.id, revision: 0,
  }), /reused/);

  // Standalone create and add-placement keep their own replay semantics and conflict with createAndPlace.
  const standalone = { action: 'create', operation: 'standalone-task', id: 'task-standalone', kind: 'task', title: 'Solo' } as const;
  const solo = store.apply(standalone);
  assert.deepEqual(store.apply(standalone), solo);
  assert.throws(() => store.createAndPlace(standalone, 'canvas', 'place-solo'), /reused/);
  assert.throws(() => store.createAndPlace({ ...standalone, operation: 'fresh-solo' }, 'canvas', 'place-solo'), /exists/);
  assert.equal(store.getPlacement('canvas', solo.id), undefined);
  const placeSolo = {
    action: 'add-placement', operation: 'place-solo', spaceId: 'canvas', itemId: solo.id, revision: 0,
  } as const;
  const soloPlacement = store.apply(placeSolo);
  assert.throws(() => store.createAndPlace(standalone, 'canvas', 'place-solo'), /reused/);
  assert.deepEqual(store.apply(standalone), solo);
  assert.deepEqual(store.apply(placeSolo), soloPlacement);
});

test('createAndPlace replay does not resurrect removed placements and preserves activity across reopen', t => {
  const path = file(t);
  const store = PlanningStore.create(path);
  store.apply({ action: 'create-space', operation: 'space-canvas', spaceId: 'canvas', title: 'Canvas' });
  store.apply({ action: 'create-space', operation: 'space-other', spaceId: 'other', title: 'Other' });
  const createIdea = { action: 'create', operation: 'op-idea', id: 'idea-1', kind: 'idea', title: 'Capture thought' } as const;
  const createTask = { action: 'create', operation: 'op-task', id: 'task-1', kind: 'task', title: 'Build feature' } as const;
  const createRemoved = { action: 'create', operation: 'op-removed', id: 'task-removed', kind: 'task', title: 'Temporary' } as const;

  assert.throws(() => store.createAndPlace(createIdea, 'missing', 'place-idea'), /Unknown space/);
  const idea = store.createAndPlace(createIdea, 'canvas', 'place-idea');
  const createdTask = store.createAndPlace(createTask, 'canvas', 'place-task');
  const toRemove = store.createAndPlace(createRemoved, 'canvas', 'place-removed');
  store.apply({ action: 'rename', operation: 'rename-idea', id: idea.id, revision: 1, title: 'Refined thought' });
  const removed = store.apply({
    action: 'remove-placement', operation: 'remove-task', spaceId: 'canvas', itemId: toRemove.id, revision: 1,
  });
  store.close();

  const reopened = PlanningStore.open(path);
  t.after(() => reopened.close());

  // Replaying after reopen returns original items without resurrecting the removed placement.
  assert.deepEqual(reopened.createAndPlace(createIdea, 'canvas', 'place-idea'), idea);
  assert.deepEqual(reopened.createAndPlace(createTask, 'canvas', 'place-task'), createdTask);
  assert.deepEqual(reopened.createAndPlace(createRemoved, 'canvas', 'place-removed'), toRemove);
  assert.deepEqual(reopened.getPlacement('canvas', toRemove.id), removed);
  assert.deepEqual(reopened.view('canvas')!.entries.map(e => e.item.id), [idea.id, createdTask.id]);
  assert.throws(() => reopened.createAndPlace(createRemoved, 'other', 'place-removed'), /reused/);
  assert.throws(() => reopened.createAndPlace(createRemoved, 'canvas', 'retry-place'), /reused/);
  assert.throws(() => reopened.createAndPlace({ ...createRemoved, operation: 'retry-create' }, 'canvas', 'place-removed'), /exists/);
  assert.deepEqual(reopened.getPlacement('canvas', toRemove.id), removed);

  // Activity shows each paired create once for visible items, excludes placements/removed items, and pages cleanly.
  const expected = [
    { sequence: 9, action: 'rename', itemId: idea.id, revision: 2, kind: 'idea', title: 'Refined thought' },
    { sequence: 5, action: 'create', itemId: createdTask.id, revision: 1, kind: 'task', title: 'Build feature' },
    { sequence: 3, action: 'create', itemId: idea.id, revision: 1, kind: 'idea', title: 'Capture thought' },
  ];
  const activity = reopened.activity('canvas');
  assert.deepEqual(activity, { entries: expected });
  assert.doesNotMatch(JSON.stringify(activity), /paired|place-idea|place-task|task-removed/);
  const firstPage = reopened.activity('canvas', { limit: 2 })!;
  assert.deepEqual(firstPage, { entries: expected.slice(0, 2), nextBefore: expected[1].sequence });
  assert.deepEqual(reopened.activity('canvas', { limit: 2, before: firstPage.nextBefore }), { entries: expected.slice(2) });

  // Explicit re-add restores placement at the next revision and brings its create event back into activity.
  const readded = reopened.apply({
    action: 'add-placement', operation: 'readd-removed', spaceId: 'canvas', itemId: toRemove.id, revision: removed.revision,
  });
  assert.equal(readded.revision, 3);
  assert.deepEqual(reopened.activity('canvas'), { entries: [
    expected[0],
    { sequence: 7, action: 'create', itemId: toRemove.id, revision: 1, kind: 'task', title: 'Temporary' },
    expected[1],
    expected[2],
  ] });
  reopened.apply({ action: 'add-placement', operation: 'share-task', spaceId: 'other', itemId: createdTask.id, revision: 0 });
  assert.deepEqual(reopened.activity('other'), { entries: [expected[1]] });
});

test('arrange commits all placements together and binds retries to the complete drawing', t => {
  const store = PlanningStore.memory();
  t.after(() => store.close());
  store.apply({ action: 'create-space', operation: 'space', spaceId: 's', title: 'Space' });
  const moves = ['x', 'y'].map((id, x) => {
    store.createAndPlace({ ...create, id, operation: id }, 's', 'place-' + id);
    return { itemId: id, revision: 1, bookmarked: false, folded: false, position: { x, y: 2 } };
  });
  assert.throws(() => store.arrange('draw', 's', [moves[0], { ...moves[1], revision: 2 }]), /Stale/);
  assert.equal(store.getPlacement('s', 'x')?.revision, 1);
  const saved = store.arrange('draw', 's', moves);
  assert.deepEqual(store.arrange('draw', 's', moves), saved);
  assert.throws(() => store.arrange('draw', 's', moves.slice(0, 1)), /reused/);
});

test('requirements follow a shared task across spaces, edits, replay and restart', t => {
  const path = file(t);
  const store = PlanningStore.create(path);
  store.apply(create);
  const update = { action: 'set-requirements', operation: 'requirements', id: 'one', revision: 1,
    requirements: ['tool.xcode', 'repo.org.app'] } as const;
  const command = { ...update, requirements: [...update.requirements] };
  assert.throws(() => store.apply(command), /Expected a task/);
  store.apply({ action: 'promote', id: 'one', revision: 1, operation: 'promote' });
  for (const spaceId of ['a1', 'b1']) {
    store.apply({ action: 'create-space', operation: spaceId, spaceId, title: spaceId });
    store.apply({ action: 'add-placement', operation: spaceId + 'add', spaceId, itemId: 'one', revision: 0 });
  }
  const save = { ...command, revision: 2 };
  for (const invalid of [['runtime.node22', 'runtime.node26'], ['repo.foo.bar', 'repo.other.bar'], ['tool.shell'], ['../secret']]) {
    assert.throws(() => store.apply({ ...save, requirements: invalid }), /requirement/);
  }
  const result = store.apply(save);
  assert.throws(() => store.apply({ ...save, operation: 'stale' }), /Stale/);
  assert.throws(() => store.apply({ ...save, requirements: [] }), /reused/);
  store.apply({ action: 'rename', id: 'one', revision: 3, title: 'New name', operation: 'rename' });
  store.close();
  const reopened = PlanningStore.open(path);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.apply(save), result);
  for (const space of ['a1', 'b1']) {
    assert.deepEqual(reopened.view(space)!.entries[0].item.requirements, ['repo.org.app', 'tool.xcode']);
    assert.equal(reopened.activity(space)!.entries.filter(e => e.action === 'set-requirements').length, 1);
  }
  reopened.apply({ ...save, operation: 'clear', revision: 4, requirements: [] });
  assert.deepEqual(reopened.get('one')!.requirements, []);
});

test('local progress survives restart, scoped to one space without changing plans', t => {
  const path = file(t);
  const first = PlanningStore.create(path);
  for (const spaceId of ['lab', 'other']) {
    first.apply({ action: 'create-space', operation: spaceId, spaceId, title: spaceId });
  }
  const item = first.createAndPlace({ ...create, kind: 'task' }, 'lab', 'put');
  first.apply({ action: 'add-placement', spaceId: 'other', itemId: item.id, revision: 0,
    operation: 'share' });
  const report = { itemId: item.id, spaceId: 'lab', revision: 0, stage: 'Working', agent: 'A', note: 'First' } as const;
  assert.equal(first.report(report), 1);
  assert.equal(first.report(report), 1);
  assert.throws(() => first.report({ ...report, note: 'Changed' }), /Stale/);
  assert.throws(() => first.report({ ...report, note: ' ' }), /note must be one nonblank line of at most 240 characters/);
  assert.throws(() => first.report({ ...report, spaceId: 'elsewhere' }), /placed/);
  for (let revision = 1; revision <= 6; revision++) first.report({ ...report, revision });
  first.close();
  const store = PlanningStore.open(path);
  t.after(() => store.close());
  assert.deepEqual(store.view('lab')!.entries[0].updates!.map(u => u.revision), [7, 6, 5, 4, 3]);
  assert.equal(store.view('other')!.entries[0].updates, undefined);
  assert.deepEqual(store.history(item.id), [item]);
});

test('view keeps space metadata in one snapshot across a concurrent WAL commit', t => {
  const path = file(t);
  const reader = PlanningStore.create(path);
  t.after(() => reader.close());
  const db = new DatabaseSync(path);
  assert.equal(db.prepare('PRAGMA journal_mode').get()?.journal_mode, 'wal');
  db.close();
  const writer = PlanningStore.open(path);
  t.after(() => writer.close());
  writer.apply({ action: 'create-space', operation: 'root', spaceId: 'root', title: 'Parent' });
  const before = writer.apply({ action: 'create-space', operation: 'start', spaceId: 's',
    title: 'Initial', repositories: ['org/first'] });
  const prepare = DatabaseSync.prototype.prepare;
  let committed = false;
  t.mock.method(DatabaseSync.prototype, 'prepare', function (this: DatabaseSync, sql: string) {
    if (!committed && sql.includes('SELECT result FROM events WHERE space=? AND item IS NULL')) {
      committed = true;
      writer.apply({ action: 'rename-space', operation: 'change', spaceId: 's', revision: 1,
        title: 'Changed', parentSpaceId: 'root', repositories: ['org/second'] });
    }
    return prepare.call(this, sql);
  });
  assert.deepEqual(reader.view('s')?.space, before);
  assert.ok(committed);
  assert.deepEqual(reader.view('s')?.space, { id: 's', revision: 2, title: 'Changed', parentSpaceId: 'root', repositories: ['org/second'] });
});

test('fixture snapshots refuse writes on a read connection and roll back failed edits', t => {
  const path = file(t);
  assert.throws(() => PlanningStore.withSnapshot(path, false, () => {}));
  PlanningStore.create(path).close();
  const insert = "INSERT INTO items VALUES ('test','task','Example',1)";
  assert.throws(() => PlanningStore.withSnapshot(path, false, db => db.exec(insert)), /readonly/);
  assert.throws(() => PlanningStore.withSnapshot(path, true, db => {
    db.exec(insert);
    throw Error('abort');
  }), /abort/);
  assert.equal(PlanningStore.withSnapshot(path, false, db => db.prepare('SELECT id FROM items').get()), undefined);
});

test('reparent moves top-level and promoted tasks while preserving metadata, history, shared placements and detaching old rows', t => {
  const path = file(t);
  const store = PlanningStore.create(path);
  store.apply({ action: 'create-space', operation: 'sp-rel', spaceId: 'release', title: 'Release' });
  store.apply({ action: 'create-space', operation: 'sp-can', spaceId: 'canvas', title: 'Canvas' });

  const desc = { context: 'ctx', goal: 'goal', acceptanceCriteria: 'ac', links: ['https://example.org/spec'] };
  store.createAndPlace({ action: 'create', operation: 'c-old', id: 'old-parent', kind: 'task', title: 'Old parent' }, 'release', 'p-old');
  store.createAndPlace({ action: 'create', operation: 'c-new', id: 'new-parent', kind: 'task', title: 'New parent' }, 'release', 'p-new');
  store.createAndPlace({ action: 'create', operation: 'c-idea', id: 'idea-1', kind: 'idea', title: 'Idea' }, 'release', 'p-idea');
  store.createAndPlace({ action: 'create', operation: 'c-top', id: 'shared-task', kind: 'task', title: 'Shared task', description: desc }, 'release', 'p-top-rel');
  const canvasPlacement = store.apply({ action: 'add-placement', operation: 'p-top-can', spaceId: 'canvas', itemId: 'shared-task', revision: 0 });
  const canvasLayout = store.apply({
    action: 'update-placement', operation: 'l-top-can', spaceId: 'canvas', itemId: 'shared-task',
    revision: canvasPlacement.revision, position: { x: 120, y: 240 }, folded: true, bookmarked: true,
  });
  store.apply({ action: 'set-requirements', operation: 'req-top', id: 'shared-task', revision: 1, requirements: ['runtime.node22'] });
  store.report({ spaceId: 'release', itemId: 'shared-task', revision: 0, agent: 'Agent', stage: 'Working', note: 'In progress' });
  store.apply({ action: 'create-row', operation: 'r-sub', parentId: 'shared-task', rowId: 'sub-row', revision: 0, title: 'Subtask' });
  store.createAndPlace({ action: 'create', operation: 'c-dep', id: 'prereq', kind: 'task', title: 'Prereq' }, 'release', 'p-dep');
  store.apply({ action: 'add-dependency', operation: 'd-1', taskId: 'shared-task', dependsOn: 'prereq', revision: 0 });

  // Promoted child under old-parent with link and completed flag.
  store.apply({
    action: 'create-row', operation: 'r-orig', parentId: 'old-parent', rowId: 'orig-row', revision: 0,
    title: 'Child', link: 'https://example.org/pr/1', completed: true,
  });
  store.promoteAndPlace({
    action: 'promote-row', operation: 'pr-orig', parentId: 'old-parent', rowId: 'orig-row', revision: 1, childId: 'child-1',
  }, 'release', 'p-child');

  // Guard checks and invalid inputs.
  assert.throws(() => store.apply({ action: 'reparent', operation: 'bad-rev', id: 'shared-task', revision: 1, parentId: 'new-parent', rowId: 'nr-bad' }), /Stale revision/);
  assert.throws(() => store.apply({ action: 'reparent', operation: 'bad-prev', id: 'shared-task', revision: 2, parentId: 'new-parent', parentRevision: 9, rowId: 'nr-bad' }), /Stale revision/);
  assert.throws(() => store.apply({ action: 'reparent', operation: 'bad-idea', id: 'idea-1', revision: 1, parentId: 'new-parent', rowId: 'nr-bad' }), /Expected a task/);
  assert.throws(() => store.apply({ action: 'reparent', operation: 'bad-parent', id: 'shared-task', revision: 2, parentId: 'idea-1', rowId: 'nr-bad' }), /Expected a parent task/);
  assert.throws(() => store.apply({ action: 'reparent', operation: 'bad-same', id: 'child-1', revision: 1, parentId: 'old-parent', rowId: 'nr-bad' }), /already has this parent/);
  assert.throws(() => store.apply({ action: 'reparent', operation: 'bad-row', id: 'shared-task', revision: 2, parentId: 'new-parent', rowId: 'orig-row' }), /Row already exists/);

  // Move top-level shared task under new-parent (placed only in release).
  const moveTop = {
    action: 'reparent', operation: 'mv-top', id: 'shared-task', revision: 2,
    parentId: 'new-parent', parentRevision: 1, rowId: 'row-shared',
  } as const;
  const movedTop = store.apply(moveTop);
  assert.equal(movedTop.id, 'shared-task');
  assert.equal(movedTop.revision, 3);
  assert.equal(movedTop.parentId, 'new-parent');
  assert.equal(movedTop.sourceRowId, 'row-shared');
  assert.deepEqual(movedTop.description, desc);
  assert.deepEqual(movedTop.requirements, ['runtime.node22']);

  // Move promoted child from old-parent to new-parent.
  const movedChild = store.apply({
    action: 'reparent', operation: 'mv-child', id: 'child-1', revision: 1, parentId: 'new-parent', rowId: 'row-child',
  });
  assert.equal(movedChild.parentId, 'new-parent');
  assert.equal(movedChild.sourceRowId, 'row-child');
  assert.equal(movedChild.link, 'https://example.org/pr/1');
  assert.equal(movedChild.completed, true);

  // Detached row cannot be edited, promoted, or reused.
  assert.throws(() => store.apply({ action: 'edit-row', operation: 'e-det', parentId: 'old-parent', rowId: 'orig-row', revision: 2, title: 'Nope' }), /Unknown row/);
  assert.throws(() => store.apply({ action: 'promote-row', operation: 'p-det', parentId: 'old-parent', rowId: 'orig-row', revision: 2, childId: 'x' }), /Unknown row/);
  assert.throws(() => store.apply({ action: 'create-row', operation: 'c-det', parentId: 'old-parent', rowId: 'orig-row', revision: 0, title: 'Nope' }), /Stale revision|Row already exists/);

  // Rename parent later, then verify exact replay still returns the original receipt.
  store.apply({ action: 'rename', operation: 'rn-new', id: 'new-parent', revision: 1, title: 'Renamed parent' });
  store.close();

  const reopened = PlanningStore.open(path);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.apply(moveTop), movedTop);
  assert.throws(() => reopened.apply({ ...moveTop, rowId: 'different-row' }), /Operation reused/);

  // Release view reflects updated tree, preserved metadata, and removed old row.
  const release = reopened.view('release')!;
  const relShared = release.entries.find(e => e.item.id === 'shared-task')!;
  assert.equal(relShared.item.parentId, 'new-parent');
  assert.deepEqual(relShared.item.description, desc);
  assert.deepEqual(relShared.item.requirements, ['runtime.node22']);
  assert.deepEqual(relShared.dependencyIds, ['prereq']);
  assert.equal(relShared.updates?.[0]?.stage, 'Working');
  assert.deepEqual(relShared.rows?.map(r => r.rowId), ['sub-row']);

  const relOld = release.entries.find(e => e.item.id === 'old-parent')!;
  assert.equal(relOld.rows, undefined);
  assert.equal(relOld.childrenProgress, undefined);

  const relNew = release.entries.find(e => e.item.id === 'new-parent')!;
  assert.deepEqual(relNew.rows?.map(r => r.childId), ['shared-task', 'child-1']);

  // Folding old-parent no longer hides child-1.
  reopened.apply({
    action: 'update-placement', operation: 'fold-old', spaceId: 'release', itemId: 'old-parent',
    revision: relOld.placement.revision, position: null, folded: true, bookmarked: false,
  });
  const releaseActivity = reopened.activity('release')!.entries;
  assert.ok(releaseActivity.some(e => e.action === 'reparent' && e.itemId === 'child-1' && e.parentId === 'new-parent'));
  assert.ok(releaseActivity.some(e => e.action === 'reparent' && e.itemId === 'shared-task' && e.parentId === 'new-parent'));

  // Canvas view keeps shared-task placement untouched and does not leak new-parent.
  const canvas = reopened.view('canvas')!;
  assert.deepEqual(canvas.entries.map(e => e.item.id), ['shared-task']);
  assert.deepEqual(canvas.entries[0].placement, canvasLayout);
  assert.equal(canvas.entries[0].item.parentId, undefined);
  assert.equal(canvas.entries[0].item.sourceRowId, undefined);
  assert.doesNotMatch(JSON.stringify(reopened.activity('canvas')), /new-parent|reparent/);

  // History of promoted child retains original creation event after reparenting.
  const childHistory = reopened.history('child-1');
  assert.deepEqual(childHistory.map(h => h.revision), [1, 2]);
  assert.equal(childHistory[0].parentId, 'old-parent');
  assert.equal(childHistory[1].parentId, 'new-parent');
});

test('reparent rejects self, ancestor and dependency cycles and rolls back on event insert failure', t => {
  const path = file(t);
  const store = PlanningStore.create(path);
  t.after(() => store.close());
  store.apply({ action: 'create', operation: 'c-a', id: 'a', kind: 'task', title: 'A' });
  store.apply({ action: 'create-row', operation: 'r-b', parentId: 'a', rowId: 'rb', revision: 0, title: 'B' });
  store.apply({ action: 'promote-row', operation: 'p-b', parentId: 'a', rowId: 'rb', revision: 1, childId: 'b' });
  store.apply({ action: 'create-row', operation: 'r-c', parentId: 'b', rowId: 'rc', revision: 0, title: 'C' });
  store.apply({ action: 'promote-row', operation: 'p-c', parentId: 'b', rowId: 'rc', revision: 1, childId: 'c' });
  store.apply({ action: 'create', operation: 'c-d', id: 'd', kind: 'task', title: 'D' });
  store.apply({ action: 'add-dependency', operation: 'd-ac', taskId: 'd', dependsOn: 'a', revision: 0 });

  assert.throws(
    () => store.apply({ action: 'reparent', operation: 'self', id: 'a', revision: 1, parentId: 'a', rowId: 'rs' }),
    PlanningGraphError,
  );
  assert.throws(
    () => store.apply({ action: 'reparent', operation: 'anc', id: 'a', revision: 1, parentId: 'c', rowId: 'ra' }),
    PlanningGraphError,
  );
  assert.throws(
    () => store.apply({ action: 'reparent', operation: 'dep-cyc', id: 'a', revision: 1, parentId: 'd', rowId: 'rd' }),
    PlanningGraphError,
  );
  assert.equal(store.get('a')?.revision, 1);
  assert.equal(store.get('a')?.parentId, undefined);
  assert.equal(store.get('b')?.parentId, 'a');

  // Event append failure rolls back inline_rows, detached_rows and revision.
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  db.exec("CREATE TRIGGER fail_reparent BEFORE INSERT ON events WHEN json_extract(NEW.request, '$.action')='reparent' BEGIN SELECT RAISE(ABORT,'boom'); END");
  assert.throws(
    () => store.apply({ action: 'reparent', operation: 'mv-c', id: 'c', revision: 1, parentId: 'a', rowId: 'rc2' }),
    /boom/,
  );
  assert.equal(store.get('c')?.revision, 1);
  assert.equal(store.get('c')?.parentId, 'b');
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='detached_rows'").get(), undefined);
  db.exec('DROP TRIGGER fail_reparent');

  const ok = store.apply({ action: 'reparent', operation: 'mv-c', id: 'c', revision: 1, parentId: 'a', rowId: 'rc2' });
  assert.equal(ok.parentId, 'a');
  assert.equal(ok.revision, 2);
});

test('agent selection is durable, revision guarded and cleared on placement removal', t => {
  const path = file(t);
  const first = PlanningStore.create(path);
  for (const spaceId of ['alpha', 'beta']) {
    first.apply({ action: 'create-space', operation: spaceId, spaceId, title: spaceId });
  }
  first.createAndPlace({ ...create, kind: 'task' }, 'alpha', 'place');
  assert.equal(first.agentSelection('unknown'), undefined);
  assert.deepEqual(first.agentSelection('alpha'), { revision: 0, itemId: null });
  const select = { revision: 0, itemId: 'one' };
  assert.throws(() => first.agentSelection('beta', select), /placed/);
  assert.deepEqual(first.agentSelection('alpha', select), { revision: 1, itemId: 'one' });
  first.close();
  const store = PlanningStore.open(path);
  t.after(() => store.close());
  assert.deepEqual(store.agentSelection('alpha'), { revision: 1, itemId: 'one' });
  assert.throws(() => store.agentSelection('alpha', select), /Stale revision/);
  assert.deepEqual(store.agentSelection('beta'), { revision: 0, itemId: null });
  const placement = { spaceId: 'alpha', itemId: 'one' };
  store.apply({ ...placement, action: 'remove-placement', operation: 'remove', revision: 1 });
  assert.throws(() => store.agentSelection('alpha', { ...select, revision: 2 }), /placed/);
  store.apply({ ...placement, action: 'add-placement', operation: 'again', revision: 2 });
  assert.deepEqual(store.agentSelection('alpha'), { revision: 2, itemId: null });
});

test('ordered selections upgrade singleton stores, guard legacy writers and prune removed members', t => {
  const path = file(t);
  const first = PlanningStore.create(path);
  for (const spaceId of ['alpha', 'beta']) first.apply({ action: 'create-space', operation: spaceId, spaceId, title: spaceId });
  for (const id of ['a', 'b', 'c', 'idea']) first.createAndPlace({
    action: 'create', operation: 'create-' + id, id, kind: id === 'idea' ? 'idea' : 'task', title: id,
  }, 'alpha', 'place-' + id);
  first.agentSelection('alpha', { revision: 0, itemId: 'a' });
  first.close();
  const writer = PlanningStore.open(path);
  t.after(() => writer.close());
  const old = new DatabaseSync(path);
  t.after(() => old.close());
  assert.equal(old.prepare("SELECT 1 FROM sqlite_schema WHERE name='agentSelectionMembers'").get(), undefined);
  assert.deepEqual(writer.agentSelections('alpha'), { revision: 1, itemIds: ['a'] });
  assert.equal(writer.agentSelections('unknown'), undefined);
  assert.throws(() => writer.agentSelections('beta', { revision: 0, itemIds: ['a'] }), /placed/);
  const selection = { revision: 2, itemIds: ['c', 'a', 'b'] };
  assert.deepEqual(writer.agentSelections('alpha', { ...selection, revision: 1 }), selection);
  const reader = PlanningStore.openReadOnly(path);
  t.after(() => reader.close());
  assert.deepEqual(reader.agentSelections('alpha'), selection);
  assert.deepEqual(reader.agentSelection('alpha'), { revision: 2, itemId: null });
  for (const revision of [1, 2]) assert.throws(() => writer.agentSelection('alpha', { revision, itemId: null }), /Stale/);
  assert.throws(() => old.exec("INSERT INTO agentSelections VALUES ('alpha',3,NULL) ON CONFLICT(spaceId) DO UPDATE SET itemId=NULL"), /multi-selection/);
  assert.throws(() => writer.agentSelections('alpha', { revision: 1, itemIds: [] }), /Stale/);
  for (const itemIds of [['a', 'a'], ['a', 'idea'], ['unknown'], Array(51).fill('a')]) {
    assert.throws(() => writer.agentSelections('alpha', { revision: 2, itemIds }));
  }
  assert.deepEqual(reader.agentSelections('alpha'), selection);
  for (const itemId of ['a', 'c']) {
    writer.apply({ action: 'remove-placement', operation: 'remove-' + itemId, spaceId: 'alpha', itemId, revision: 1 });
    writer.apply({ action: 'add-placement', operation: 'again-' + itemId, spaceId: 'alpha', itemId, revision: 2 });
    assert.deepEqual(reader.agentSelections('alpha'), itemId === 'a'
      ? { revision: 3, itemIds: ['c','b'] } : { revision: 4, itemIds: ['b'] });
  }
  assert.deepEqual(reader.agentSelection('alpha'), { revision: 4, itemId: 'b' });
  writer.agentSelections('alpha', { revision: 4, itemIds: ['a','b'] });
  writer.agentSelections('alpha', { revision: 5, itemIds: [] });
  assert.deepEqual(reader.agentSelections('alpha'), { revision: 6, itemIds: [] });
  assert.deepEqual(reader.agentSelections('beta'), { revision: 0, itemIds: [] });
});
