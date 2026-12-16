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
