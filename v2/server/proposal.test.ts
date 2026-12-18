import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PlanningStore } from '../core/planning.js';
import type { Proposal } from '../core/proposal.js';
import { applyFixtureCommand } from './commands.js';

function fixture(kind: Proposal['kind']) {
  const store = PlanningStore.memory();
  store.apply({ action: 'create-space', operation: 'space', spaceId: 's', title: 'Space' });
  store.createAndPlace({ action: 'create', operation: 'task', id: 't', kind: 'task', title: 'Initial' }, 's', 'place');
  const canvas = store.canvases.sync('a'.repeat(32), 's');
  store.canvases.sync('a'.repeat(32), 's', { revision: 0, itemIds: ['t'] });
  const p: Proposal = { action: 'apply-proposal', kind, operation: crypto.randomUUID(), taskId: 't',
    canvasNumber: canvas.number, canvasIdentity: canvas.identity,
    spaceId: 's', selectionRevision: 1, placementRevision: 1, itemRevision: 1, spaceRevision: 1,
    title: 'Updated', expiresAt: Date.now() + 900000 };
  return { store, p, apply: (patch: Partial<Proposal> = {}) => applyFixtureCommand(store, { ...p, ...patch }) };
}
for (const kind of ['child', 'row', 'rename'] as const) test('atomic replay of ' + kind, t => {
  const { store, p, apply } = fixture(kind);
  t.after(() => store.close());
  assert.deepEqual(apply(), { operation: p.operation });
  assert.deepEqual(apply(), { operation: p.operation });
  assert.throws(() => apply({ title: 'Changed' }), /Operation reused/);
  assert.throws(() => apply({ kind: kind === 'child' ? 'row' : 'child' }), /Operation reused/);
  assert.equal(store.get('t')?.title, kind === 'rename' ? 'Updated' : 'Initial');
  assert.equal(store.view('s')?.entries.length, kind === 'child' ? 2 : 1);
  assert.equal(store.get('child-' + p.operation)?.parentId, kind === 'child' ? 't' : undefined);
  if (kind === 'row') assert.equal(store.view('s')?.entries[0].rows?.length, 1);
});

test('invalid, expired, stale and deselected proposals have no effect', t => {
  const { store, apply } = fixture('child');
  t.after(() => store.close());
  const original = store.view('s');
  for (const patch of [{ expiresAt: Date.now() }, { title: 'bad\u202e' }, { title: 'a\nb' },
    { title: 'x'.repeat(241) }, { taskId: 'x' }, { spaceRevision: 2 }, { placementRevision: 2 },
    { canvasIdentity: '00000000-0000-4000-8000-000000000000' }, { itemRevision: 2 }, { selectionRevision: 2 }, { extra: 'ignored' }]) assert.throws(() => apply(patch));
  store.canvases.sync('a'.repeat(32), 's', { revision: 1, itemIds: [] });
  assert.throws(() => apply(), /Stale/);
  store.canvases.sync('a'.repeat(32), 's', { revision: 2, itemIds: ['t'] });
  assert.throws(() => apply(), /Stale/);
  assert.deepEqual(store.view('s'), original);
});

test('a failed promotion leaves no checklist row or receipt', t => {
  const { store, p, apply } = fixture('child');
  t.after(() => store.close());
  store.apply({ action: 'create', operation: 'collision', id: 'child-' + p.operation, kind: 'task', title: 'Conflict' });
  const original = store.view('s');
  assert.throws(() => apply());
  assert.deepEqual(store.view('s'), original);
  apply({ kind: 'row' });
});
