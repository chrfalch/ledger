import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PlanningStore } from '../core/planning.js';
import { workspace } from './workspace.js';
import { updateTree } from './tree.js';

const deletion = { action: 'delete-row', parentId: 'p', rowId: 'r', revision: 1 } as const;
function setup(store: PlanningStore) {
  for (const spaceId of ['s', 'other'])
    store.apply({ action: 'create-space', spaceId, title: spaceId, operation: spaceId });
  store.createAndPlace({ action: 'create', kind: 'task', id: 'p', operation: 'create', title: 'Parent' }, 's', 'place');
  store.apply({ action: 'add-placement', itemId: 'p', revision: 0, operation: 'share', spaceId: 'other' });
  for (const rowId of ['r', 'keep'])
    store.apply({ action: 'create-row', parentId: 'p', operation: rowId, rowId, revision: 0, title: rowId });
}

test('delete-row retires only a matching inline row, preserving its event and ID across restart', t => {
  const dir = mkdtempSync(join(tmpdir(), 'delete-row-'));
  const file = join(dir, 'db');
  let store = PlanningStore.create(file);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  setup(store);
  const apply = (patch = {}) => workspace(store, 's', 'apply', JSON.stringify({ operation: 'remove', ...deletion, ...patch }));
  const initial = store.view('s');
  assert.throws(() => apply({ revision: 2 }), /Stale/);
  assert.throws(() => apply({ completed: true }), /Unexpected field/);
  assert.throws(() => apply({ parentId: 'other' }), /placed/);
  const preview = store.preview(() => apply()).result;
  assert.deepEqual(store.view('s'), initial);
  assert.deepEqual(apply(), preview);
  store.close();
  store = PlanningStore.open(file);
  assert.deepEqual(apply(), preview);
  assert.throws(() => apply({ rowId: 'keep' }), /Operation reused/);
  assert.throws(() => apply({ operation: 'again' }), /Unknown row/);
  assert.throws(() => store.apply({ ...deletion, operation: 'promote', action: 'promote-row', childId: 'child' }), /Unknown row/);
  assert.throws(() => store.apply({ ...deletion, operation: 'reuse', action: 'create-row', revision: 0, title: 'New' }), /Stale/);
  for (const space of ['s', 'other']) {
    assert.deepEqual(store.view(space)!.entries[0].rows?.map(r => r.rowId), ['keep']);
    const events = store.activity(space)!.entries.filter(e => 'rowId' in e && e.rowId === 'r');
    assert.deepEqual(events.map(e => [e.action, e.revision]), [['delete-row', 2], ['create-row', 1]]);
  }
});

test('tree edits and deletion replay together, with rollback and promoted row protection', t => {
  const store = PlanningStore.memory();
  t.after(() => store.close());
  setup(store);
  store.promoteAndPlace({ ...deletion, rowId: 'keep', operation: 'promote', action: 'promote-row', childId: 'c' }, 's', 'child');
  const before = store.view('s');
  for (const action of ['edit-row', 'delete-row']) {
    const step = { ...deletion, action, rowId: 'keep', revision: 2, ...(action === 'edit-row' && { completed: true }) };
    const refusal = new RegExp(action + ': rowId is promoted to a child task');
    assert.throws(() => updateTree(store, 's', { operation: 'bad', operations: [deletion, step] }), refusal);
    assert.throws(() => workspace(store, 's', 'apply', JSON.stringify({ ...step, operation: 'bad' })), refusal);
    assert.deepEqual(store.view('s'), before);
  }
  const run = () => updateTree(store, 's', { operation: 'pair', operations: [
    { ...deletion, action: 'edit-row', completed: true }, { ...deletion, revision: 2 },
  ] });
  const preview = store.preview(run).result;
  assert.deepEqual(store.view('s'), before);
  assert.deepEqual(run(), preview);
  assert.deepEqual(run(), preview);
  assert.equal(store.get('c')?.parentId, 'p');
  assert.equal(store.activity('s')!.entries.filter(e => e.action === 'delete-row').length, 1);
});
