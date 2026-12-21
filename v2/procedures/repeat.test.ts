import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { PlanningStore } from '../core/planning.js';
import { instantiate, snapshot } from './tree.js';
import { repeat, markRepeatable } from './repeat.js';
import type { Change, RepeatRequest, Preview, Definition, Run, Catalog } from './types.js';

function fixture(t: TestContext) {
  const store = PlanningStore.memory();
  t.after(() => store.close());
  for (const spaceId of ['home', 'child', 'other'])
    store.apply({
      action: 'create-space',
      spaceId,
      title: spaceId,
      operation: spaceId,
      ...(spaceId === 'child' && { parentSpaceId: 'home' }),
    });
  const taskId = instantiate(
    store,
    'home',
    { key: 'a', title: 'Clean {{machine}}', children: [{ key: 'b', title: 'Measure' }] },
    'seed',
  );
  const call = (r: RepeatRequest, space = 'home', operator = 'me') => repeat(store, '', operator, space, r);
  const preview = (r: Change, space = 'home') => call(r, space) as Preview;
  const confirm = (r: Change, space = 'home', digest = preview(r, space).digest) =>
    call({ ...r, confirm: digest }, space) as { definition: Definition; run: Run };
  const save: Change = { action: 'save', taskId, fields: ['machine'] };
  const id = confirm(save).definition.id;
  const start: Change = { action: 'start', id, inputs: { machine: 'Laptop' } };
  const rename = (id: string, title: string) =>
    store.apply({ action: 'rename', id, title, operation: 'rename-' + id, revision: store.get(id)!.revision });
  return { store, call, preview, confirm, save, id, start, rename, taskId };
}

test('a confirmed start can be retried, a new preview creates independent fresh work', (t) => {
  const { store, preview, confirm, start, id, call } = fixture(t);
  const { digest } = preview(start);
  assert.equal(store.planningStructure('home').length, 2);
  for (const inputs of [{}, { machine: '../bad' }, { machine: 'Laptop', branch: 'main' }])
    assert.throws(() => preview({ action: 'start', id, inputs }), /input/);
  const first = confirm(start, 'home', digest).run;
  assert.deepEqual(confirm(start, 'home', digest).run, first);
  assert.throws(() => confirm({ ...start, inputs: { machine: 'Other' } } as Change, 'home', digest), /changed/);
  assert.notEqual(confirm(start).run.taskId, first.taskId);
  assert.equal(store.planningStructure('home').length, 6);
  confirm({ action: 'retire', id });
  assert.throws(() => preview(start), /Unknown/);
  const history = call({ action: 'runs', id }) as { runs: Run[]; versions: Definition[] };
  assert.equal(history.runs.length, 2);
  assert.equal(history.versions.length, 2);
});

test('run edits preserve inputs and original source, reject stale updates and bound text', (t) => {
  const { store, confirm, preview, start, id, rename, taskId } = fixture(t);
  const run = confirm(start).run;
  const other = confirm(start).run;
  const change: Change = { action: 'save', id, taskId: run.taskId };
  const p = preview(change);
  rename(snapshot(store, 'home', run.taskId).children![0].key, 'Measure disk');
  assert.throws(() => confirm(change, 'home', p.digest), /changed/);
  const d = confirm(change).definition;
  assert.equal(d.sourceId, taskId);
  assert.equal(d.plan.title, 'Clean {{machine}}');
  assert.equal(d.plan.children![0].title, 'Measure disk');
  assert.ok(!JSON.stringify(d).includes('Laptop'));
  assert.throws(() => preview({ ...change, taskId: other.taskId }), /current version/);
  const fresh = confirm(start).run;
  rename(fresh.taskId, 'Clean Laptop again');
  assert.throws(() => preview({ ...change, taskId: fresh.taskId }), /run-specific/);
  const view = store.planningSnapshot('home')!;
  markRepeatable(store, 'me', view);
  assert.deepEqual(
    view.entries.filter((e) => e.repeatableId).map((e) => e.item.id),
    [taskId],
  );
});

test('discovery follows ancestry and operator, local history survives moving away', (t) => {
  const { store, call, id, confirm, start } = fixture(t);
  for (const [space, operator] of [
    ['child', 'someone'],
    ['other', 'me'],
  ])
    assert.equal((call({ action: 'catalog' }, space, operator) as Catalog).items.length, 0);
  assert.throws(() => confirm({ action: 'retire', id }, 'child'), /Copy/);
  const copy = confirm({ action: 'copy', id }, 'child').definition;
  const run = confirm(start, 'child').run;
  store.apply({
    action: 'rename-space',
    spaceId: 'child',
    title: 'child',
    operation: 'move',
    revision: 1,
    parentSpaceId: null,
  });
  assert.deepEqual(
    (call({ action: 'catalog' }, 'child') as Catalog).items.map((d) => d.id),
    [copy.id],
  );
  assert.deepEqual(call({ action: 'runs', id }, 'child'), { runs: [{ ...run, stage: 'Planned' }], versions: [] });
  assert.throws(() => call({ action: 'runs', id }, 'other'), /Unknown/);
});

test('composition pins child versions and rejects cycles', (t) => {
  const { store, id, confirm, preview, taskId, rename } = fixture(t);
  const parent = instantiate(store, 'home', { key: 'p', title: 'Maintenance' }, 'parent');
  const d = confirm({ action: 'save', taskId: parent, includes: [id] }).definition;
  assert.throws(() => preview({ action: 'save', id, taskId, includes: [d.id] }), /cycle/);
  rename(taskId, 'New title');
  confirm({ action: 'save', id, taskId });
  const p = preview({ action: 'start', id: d.id, inputs: { machine: 'Mini' } });
  assert.equal(p.definition.plan.children![0].title, 'Clean Mini');
  assert.equal(p.definition.includes[0].version, 1);
});
