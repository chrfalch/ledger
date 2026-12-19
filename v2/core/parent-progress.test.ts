import assert from 'node:assert/strict';
import test from 'node:test';
import { PlanningStore } from './planning.js';
import { displayStage } from './parent-progress.js';

test('nested progress follows folded children without exposing reports or changing the parent', t => {
  const store = PlanningStore.memory();
  t.after(() => store.close());
  const spaceId = 'space';
  store.apply({ action: 'create-space', spaceId, title: 'Test', operation: 'space' });
  store.createAndPlace({ action: 'create', id: 'root', title: 'Root', kind: 'task', operation: 'root' }, spaceId, 'place');
  for (const [parentId, childId] of [['root', 'middle'], ['middle', 'leaf']]) {
    store.apply({ action: 'create-row', parentId, rowId: childId, title: childId, revision: 0, operation: 'row-' + childId });
    store.promoteAndPlace({ action: 'promote-row', parentId, rowId: childId, childId, revision: 1,
      operation: childId }, spaceId, 'place-' + childId);
  }
  const view = () => store.view(spaceId)!.entries;
  const root = () => view().find(e => e.item.id === 'root')!;
  const report = { itemId: 'leaf', spaceId, agent: 'Worker', note: 'Private detail' };
  store.apply({ action: 'update-placement', itemId: 'root', spaceId, revision: 1, operation: 'fold',
    folded: true, position: null, bookmarked: false });
  assert.equal(displayStage(root()), undefined);
  store.report({ ...report, revision: 0, stage: 'Verified' });
  assert.equal(displayStage(root()), 'Verified');
  assert.ok(view().every(e => !e.updates));
  assert.ok(!JSON.stringify(view()).includes(report.note));
  store.report({ ...report, revision: 1, stage: 'Blocked' });
  assert.equal(displayStage(root()), 'Blocked');
  store.report({ ...report, revision: 2, stage: 'Deferred' });
  assert.equal(displayStage(root()), 'Deferred');
  assert.equal(root().childrenProgress?.verified, 0);
  store.report({ ...report, revision: 3, stage: 'Waiting' });
  assert.equal(displayStage(root()), 'Waiting');
  store.report({ ...report, revision: 4, stage: 'Verified' });
  store.apply({ action: 'create-row', parentId: 'root', rowId: 'own', title: 'Parent work', revision: 0, operation: 'own' });
  assert.equal(root().childrenProgress?.verified, 1);
  assert.equal(displayStage(root()), undefined);
  store.apply({ action: 'remove-placement', spaceId, itemId: 'middle', revision: 1, operation: 'remove' });
  assert.equal(root().childrenProgress?.verified, 0);
  assert.equal(root().childrenProgress?.total, 1);
});
