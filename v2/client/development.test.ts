import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PlanningStore } from '../core/planning.js';
import { development, seedDevelopment } from './development.js';
import { workspace } from './workspace.js';

test('development plan replays without overwriting later edits or leaking into another space', t => {
  const store = PlanningStore.memory();
  t.after(() => store.close());
  store.apply({ action: 'create-space', operation: 'other', spaceId: 'other', title: 'Other' });
  seedDevelopment(store);
  const view = store.view(development)!;
  assert.equal(view.entries.length, 17);
  assert.deepEqual(view.entries.find(e => e.item.id === 'llp11-O1')!.dependencyIds, ['llp11-C2','llp11-R2','llp11-W1b']);
  const edit = JSON.stringify({ action: 'rename', id: 'llp11-C2', operation: 'new', revision: 1, title: 'Changed' });
  assert.throws(() => workspace(store, 'other', 'apply', edit), /placed/);
  workspace(store, development, 'apply', edit);
  assert.throws(() => workspace(store, development, 'apply', edit.replace('new','another')), /Stale/);
  const before = store.view(development);
  seedDevelopment(store);
  assert.deepEqual(store.view(development), before);
  assert.equal(store.get('llp11-C2')?.title, 'Changed');
  assert.deepEqual(store.view('other')!.entries, []);
});
