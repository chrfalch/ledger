import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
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

test('an old cycle elsewhere blocks only edits that would join a cycle', t => {
  const dir = mkdtempSync(join(tmpdir(), 'graph-edit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'planning.sqlite');
  const store = PlanningStore.create(file);
  t.after(() => store.close());
  let n = 0;
  const operation = () => `op-${++n}`;
  for (const id of ['a', 'b', 'c', 'd', 'e', 'f']) store.apply({ action: 'create', operation: operation(), id, kind: 'task', title: id });
  const db = new DatabaseSync(file);
  db.exec("INSERT INTO dependencies VALUES ('a','b',1,0), ('b','a',1,0), ('c','d',1,0), ('d','c',1,0)");
  db.close();
  const link = (taskId: string, dependsOn: string) =>
    store.apply({ action: 'add-dependency', operation: operation(), taskId, dependsOn, revision: 0 });

  link('e', 'f');
  // A rejection still lists every problem in the store, the old ones too.
  assert.throws(() => link('f', 'e'), (error: Error) => error instanceof PlanningGraphError &&
    /a:ready.*c:ready.*e:ready/.test(error.message));
  // Two separate cycles can be repaired one edge at a time.
  store.apply({ action: 'remove-dependency', operation: operation(), taskId: 'a', dependsOn: 'b', revision: 1 });
  store.apply({ action: 'remove-dependency', operation: operation(), taskId: 'c', dependsOn: 'd', revision: 1 });
});
