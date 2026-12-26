import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { PlanningGraphError, PlanningStore } from '../core/planning.js';
import { buildMilestoneGraph, provesEditSafe, validateGraph, type GraphInput } from './index.js';

function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Model = { parents: Map<string, string | null>; deps: Map<string, { revision: number; active: boolean }> };

function graphOf({ parents, deps }: Model): GraphInput {
  return {
    tasks: [...parents].map(([id, parentId]) => ({ id, parentId })),
    dependencies: [...deps].filter(([, dep]) => dep.active).map(([key]) => {
      const [taskId, dependsOn] = key.split(' ') as [string, string];
      return { taskId, dependsOn };
    }),
  };
}

// The rejection the full check gives for this state, as the store words it.
function fullCheck(model: Model): string | undefined {
  const result = validateGraph(graphOf(model));
  if (result.ok) return undefined;
  return `Invalid planning graph. ${[...result.errors.map(e => e.message), ...result.cycles.map(c => c.summary)].join(' ')}`;
}

test('random edits get the same decision and message as the full check', () => {
  const next = random(20261225);
  const pick = <T>(list: readonly T[]) => list[Math.floor(next() * list.length)]!;
  const seen = { accepted: 0, rejected: 0, promote: 0, reparent: 0, add: 0, remove: 0, parent: 0, mixed: 0, dependency: 0 };
  let sequence = 0;
  const operation = () => `op-${++sequence}`;
  let rowCount = 0;

  for (let round = 0; round < 250; round++) {
    const store = PlanningStore.memory();
    let model: Model = { parents: new Map(), deps: new Map() };
    const roots = 2 + Math.floor(next() * 4);
    for (let i = 0; i < roots; i++) {
      store.apply({ action: 'create', operation: operation(), id: `t${i}`, kind: 'task', title: 'Task' });
      model.parents.set(`t${i}`, null);
    }
    for (let step = 0; step < 24; step++) {
      const ids = [...model.parents.keys()];
      const after: Model = { parents: new Map(model.parents), deps: new Map(model.deps) };
      const a = pick(ids), b = pick(ids), roll = next();
      let edit: () => unknown;
      let kind: 'promote' | 'reparent' | 'add' | 'remove';
      if (roll < 0.2 && ids.length < 12) {
        kind = 'promote';
        const childId = `t${ids.length}`, rowId = `row-${++rowCount}`;
        store.apply({ action: 'create-row', operation: operation(), parentId: a, rowId, revision: 0, title: 'Row' });
        after.parents.set(childId, a);
        edit = () => store.apply({ action: 'promote-row', operation: operation(), parentId: a, rowId, revision: 1, childId });
      } else if (roll < 0.45) {
        // Both are refused before the graph check runs.
        if (a === b || model.parents.get(a) === b) continue;
        kind = 'reparent';
        after.parents.set(a, b);
        const revision = store.get(a)!.revision;
        edit = () => store.apply({ action: 'reparent', operation: operation(), id: a, parentId: b, rowId: `row-${++rowCount}`, revision });
      } else {
        const key = `${a} ${b}`, dep = model.deps.get(key);
        kind = dep?.active ? 'remove' : 'add';
        after.deps.set(key, { revision: (dep?.revision ?? 0) + 1, active: !dep?.active });
        edit = () => store.apply({ action: dep?.active ? 'remove-dependency' : 'add-dependency',
          operation: operation(), taskId: a, dependsOn: b, revision: dep?.revision ?? 0 });
      }

      const expected = fullCheck(after);
      let actual: string | undefined;
      try {
        edit();
      } catch (error) {
        assert.ok(error instanceof PlanningGraphError, String(error));
        actual = error.message;
      }
      assert.equal(actual, expected, `round ${round}, step ${step}, ${kind} ${a} ${b}`);
      seen[kind]++;
      if (expected) {
        seen.rejected++;
        if (expected.includes('Parent cycle')) seen.parent++;
        if (expected.includes('Parent/dependency cycle')) seen.mixed++;
        if (expected.includes('Dependency cycle')) seen.dependency++;
      } else {
        seen.accepted++;
        model = after;
      }
    }
    store.close();
  }
  // Guard the generator: every kind of edit and of rejection must be common.
  assert.ok(seen.accepted + seen.rejected > 5000, JSON.stringify(seen));
  for (const [name, count] of Object.entries(seen)) assert.ok(count > 100, `${name}: ${JSON.stringify(seen)}`);
});

function tables({ tasks, dependencies }: GraphInput) {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE items(id TEXT PRIMARY KEY, kind TEXT);
    CREATE TABLE inline_rows(id INTEGER PRIMARY KEY, parentId TEXT, childId TEXT UNIQUE);
    CREATE TABLE dependencies(taskId TEXT, dependsOn TEXT, removed INTEGER, PRIMARY KEY(taskId, dependsOn))`);
  for (const task of tasks) {
    db.prepare("INSERT INTO items VALUES (?, 'task')").run(task.id);
    if (task.parentId) db.prepare('INSERT INTO inline_rows(parentId, childId) VALUES (?,?)').run(task.parentId, task.id);
  }
  for (const edge of dependencies ?? []) db.prepare('INSERT INTO dependencies VALUES (?,?,0)').run(edge.taskId, edge.dependsOn);
  return db;
}

// Every ready and complete milestone that waits for itself, worked out without
// the code under test. Land and wrap-up only lie between those two, and which of
// them a task uses changes when it gets its first child or loses its last.
function waitingForThemselves(input: GraphInput): Set<string> {
  const targets = new Map<string, string[]>();
  for (const { from, to } of buildMilestoneGraph(input).edges) targets.set(from.id, [...targets.get(from.id) ?? [], to.id]);
  return new Set([...targets.keys()].filter(start => {
    if (!/:(ready|complete)$/.test(start)) return false;
    const queue = [...targets.get(start)!], visited = new Set(queue);
    for (const id of queue) for (const to of targets.get(id) ?? []) if (!visited.has(to)) { visited.add(to); queue.push(to); }
    return visited.has(start);
  }));
}

test('in a store that is already invalid, a proven edit adds no new cycle', () => {
  const next = random(7);
  let proven = 0, refused = 0;
  for (let round = 0; round < 3000; round++) {
    const size = 3 + Math.floor(next() * 6);
    const id = (index: number) => `t${index}`;
    // Parents point to lower numbers, so only dependencies form the old cycles.
    const tasks = Array.from({ length: size }, (_, i) => ({ id: id(i), parentId: i && next() < 0.5 ? id(Math.floor(next() * i)) : null }));
    const pairs = new Set(Array.from({ length: size }, () => `${id(Math.floor(next() * size))} ${id(Math.floor(next() * size))}`));
    const dependencies = [...pairs].map(pair => ({ taskId: pair.split(' ')[0]!, dependsOn: pair.split(' ')[1]! }));
    const before = waitingForThemselves({ tasks, dependencies });
    if (!before.size) continue;
    const a = id(Math.floor(next() * size)), b = id(Math.floor(next() * size));
    const moving = next() < 0.5;
    if (moving ? a === b : pairs.has(`${a} ${b}`)) continue;
    const after = moving
      ? { tasks: tasks.map(task => task.id === a ? { ...task, parentId: b } : task), dependencies }
      : { tasks, dependencies: [...dependencies, { taskId: a, dependsOn: b }] };
    const db = tables(after);
    const safe = provesEditSafe(db, moving ? { kind: 'moved', taskId: a, parentId: b } : { kind: 'dependency-added', taskId: a, dependsOn: b });
    db.close();
    if (safe) {
      proven++;
      assert.deepEqual([...waitingForThemselves(after)].filter(node => !before.has(node)), [], `round ${round}`);
    } else {
      refused++;
      assert.equal(validateGraph(after).ok, false);
    }
  }
  assert.ok(proven > 300 && refused > 300, JSON.stringify({ proven, refused }));
});

test('missing and non-task endpoints are not proven', () => {
  const db = tables({ tasks: [{ id: 'a' }, { id: 'b' }] });
  db.exec("INSERT INTO items VALUES ('idea', 'idea')");
  for (const other of ['missing', 'idea', 'a']) {
    assert.equal(provesEditSafe(db, { kind: 'dependency-added', taskId: 'a', dependsOn: other }), false);
    assert.equal(provesEditSafe(db, { kind: 'new-child', taskId: 'a', parentId: other }), false);
    assert.equal(provesEditSafe(db, { kind: 'moved', taskId: 'a', parentId: other }), false);
  }
  assert.equal(provesEditSafe(db, { kind: 'dependency-added', taskId: 'a', dependsOn: 'b' }), true);
  db.close();
});

function shared(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'graph-edit-'));
  const file = join(dir, 'planning.sqlite');
  const store = PlanningStore.create(file);
  // Another connection, like a second program or a direct database edit.
  const other = new DatabaseSync(file);
  t.after(() => { other.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  let n = 0;
  const operation = () => `op-${++n}`;
  for (const id of ['a', 'b', 'c', 'd', 'e', 'f']) store.apply({ action: 'create', operation: operation(), id, kind: 'task', title: id });
  const link = (taskId: string, dependsOn: string) =>
    store.apply({ action: 'add-dependency', operation: operation(), taskId, dependsOn, revision: 0 });
  const unlink = (taskId: string, dependsOn: string) =>
    store.apply({ action: 'remove-dependency', operation: operation(), taskId, dependsOn, revision: 1 });
  return { store, other, link, unlink, operation };
}

test('any graph edit is refused until the whole graph is valid, as before', t => {
  const { other, link, unlink } = shared(t);
  link('e', 'f');
  other.exec("INSERT INTO dependencies VALUES ('a','b',1,0), ('b','a',1,0)");
  // The edit itself is harmless, but another connection broke the graph.
  for (let i = 0; i < 2; i++) assert.throws(() => link('c', 'd'), (error: Error) => error instanceof PlanningGraphError && /a:ready/.test(error.message));
  assert.throws(() => unlink('e', 'f'), PlanningGraphError);
  unlink('a', 'b');
  link('c', 'd');
  assert.throws(() => link('d', 'c'), PlanningGraphError);
});

test('a check that passed inside a rolled back write is forgotten', t => {
  const { store, other, link, unlink } = shared(t);
  other.exec("INSERT INTO dependencies VALUES ('a','b',1,0), ('b','a',1,0)");
  // The first command repairs the graph and passes. The second one undoes it all.
  assert.throws(() => store.writeBatch(() => {
    unlink('a', 'b');
    throw Error('Undo');
  }), /Undo/);
  assert.throws(() => link('c', 'd'), PlanningGraphError);
});

test('two writers on one file and rollbacks get the same decision and message as the full check', t => {
  const { store, other, operation } = shared(t);
  const next = random(42);
  const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
  const read = (): Model => ({
    parents: new Map(ids.map(id => [id, null])),
    deps: new Map(other.prepare('SELECT * FROM dependencies').all().map(row => [`${row.taskId} ${row.dependsOn}`, { revision: Number(row.revision), active: !row.removed }])),
  });
  const seen = { accepted: 0, refused: 0, foreign: 0, batch: 0, preview: 0, brokenBefore: 0 };
  for (let step = 0; step < 1500; step++) {
    const model = read(), broken = !!fullCheck(model), roll = next();
    let a = ids[Math.floor(next() * 6)]!, b = ids[Math.floor(next() * 6)]!;
    // Repair a broken graph often, so that both states are common.
    const active = [...model.deps].filter(([, dep]) => dep.active).map(([key]) => key);
    if (broken && next() < 0.7) [a, b] = active[Math.floor(next() * active.length)]!.split(' ') as [string, string];
    const dep = model.deps.get(`${a} ${b}`);
    const flip = { action: dep?.active ? 'remove-dependency' as const : 'add-dependency' as const, taskId: a, dependsOn: b, revision: dep?.revision ?? 0 };
    if (roll < 0.15) {
      // No check at all: this can break the graph or repair it.
      other.prepare('INSERT INTO dependencies VALUES (?,?,?,?) ON CONFLICT DO UPDATE SET revision=excluded.revision, removed=excluded.removed')
        .run(a, b, flip.revision + 1, Number(!!dep?.active));
      seen.foreign++;
      continue;
    }
    if (broken) seen.brokenBefore++;
    const after: Model = { parents: model.parents, deps: new Map(model.deps) };
    after.deps.set(`${a} ${b}`, { revision: flip.revision + 1, active: !dep?.active });
    const expected = fullCheck(after);
    let actual: string | undefined;
    try {
      if (roll < 0.4) {
        seen.batch++;
        store.writeBatch(() => { store.apply({ ...flip, operation: operation() }); throw Error('Undo'); });
      } else if (roll < 0.5) {
        seen.preview++;
        store.preview(() => store.apply({ ...flip, operation: operation() }));
      } else store.apply({ ...flip, operation: operation() });
    } catch (error) { actual = (error as Error).message; }
    if (roll < 0.5) {
      assert.equal(actual, expected ?? (roll < 0.4 ? 'Undo' : undefined), `step ${step}`);
      assert.deepEqual(read(), model);
      continue;
    }
    assert.equal(actual, expected, `step ${step}`);
    seen[expected ? 'refused' : 'accepted']++;
  }
  for (const [name, count] of Object.entries(seen)) assert.ok(count > 100, `${name}: ${JSON.stringify(seen)}`);
});

test('an idea that becomes a task makes the graph unknown again', t => {
  const { store, other, link, unlink, operation } = shared(t);
  for (const id of ['x', 'y']) store.apply({ action: 'create', operation: operation(), id, kind: 'idea', title: id });
  // Reciprocal rows between two ideas. The graph has only tasks, so it is valid.
  other.exec(`INSERT INTO inline_rows (id, parentId, position, revision, title, link, completed, childId)
    VALUES ('rx', 'x', 1, 1, 'y', NULL, 0, 'y'), ('ry', 'y', 1, 1, 'x', NULL, 0, 'x')`);
  assert.deepEqual(other.prepare('PRAGMA foreign_key_check').all(), []);
  link('a', 'b');
  for (const id of ['x', 'y']) store.apply({ action: 'promote', operation: operation(), id, revision: store.get(id)!.revision });
  // Now x and y are each other's parent, as the full check sees.
  assert.throws(() => link('c', 'd'), (error: Error) => error instanceof PlanningGraphError && /x/.test(error.message));
  assert.throws(() => unlink('a', 'b'), PlanningGraphError);
});
