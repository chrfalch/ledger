import assert from 'node:assert/strict';
import test from 'node:test';
import { PlanningStore, type SpaceView } from './planning.js';
import type { Update } from './progress.js';
import { displayStage, parentProgress, usesChildProgress } from './parent-progress.js';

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

type Entry = SpaceView['entries'][number];

function task(id: string, stage?: Update['stage'], parentId?: string): Entry {
  return {
    item: { id, title: id, kind: 'task', revision: 1, parentId },
    placement: { spaceId: 'space', itemId: id, folded: false, position: null, bookmarked: false, revision: 1 },
    updates: stage && [{ revision: 1, at: 1, stage, agent: 'Agent', note: id }],
  };
}

function release() {
  const root = task('release', 'Working');
  root.item.containerOnly = true;
  const research = task('research', 'Verified', 'release');
  const pr = task('pr', 'Waiting', 'release');
  const docs = task('docs', undefined, 'release');
  const guide = task('guide', undefined, 'release');
  const entries = [root, research, pr, docs, guide];
  root.rows = entries.slice(1).map(({ item }, position) => ({
    rowId: item.id, parentId: 'release', title: item.title, position, revision: 2,
    completed: false, promoted: true, childId: item.id, link: null,
  }));
  docs.dependencyIds = ['research', 'pr'];
  guide.dependencyIds = ['docs'];
  function project(dependencies?: Map<string, string>) {
    const reports = new Map(entries.filter(e => e.updates).map(e => [e.item.id, e.updates!]));
    parentProgress(entries, reports, new Set(entries.map(e => e.item.id)), dependencies);
    return displayStage(root);
  }
  return { root, research, pr, docs, guide, entries, project };
}

test('explicit container follows waiting paths without rewriting reports or releasing planned work', () => {
  const { root, pr, docs, guide, project } = release();
  const original = structuredClone(root);
  assert.equal(project(), 'Waiting');
  assert.equal(usesChildProgress(root), true);
  assert.deepEqual(root.childrenProgress, { total: 4, verified: 1, inherited: 'Waiting' });
  assert.deepEqual(root.updates, original.updates);
  assert.deepEqual(root.rows, original.rows);
  assert.equal(displayStage(docs), undefined);
  assert.equal(displayStage(guide), undefined);
  for (const stage of ['Blocked', 'Review', 'Working'] as const) {
    pr.updates![0].stage = stage;
    assert.equal(project(), stage);
  }
  pr.updates![0].stage = 'Verified';
  assert.equal(project(), undefined);
  docs.updates = guide.updates = task('completed', 'Verified').updates;
  assert.equal(project(), 'Verified');
  assert.deepEqual(root.updates, original.updates);
});

test('independent work and explicit decisions retain their own stage', () => {
  const { root, project } = release();
  delete root.item.containerOnly;
  assert.equal(project(), 'Working');
  assert.equal(usesChildProgress(root), false);
  root.item.containerOnly = true;
  for (const stage of ['Blocked', 'Review', 'Deferred'] as const) {
    root.updates![0].stage = stage;
    assert.equal(project(), stage);
    assert.equal(usesChildProgress(root), false);
  }
  root.item.containerOnly = false;
  delete root.updates;
  assert.equal(project(), undefined);
  assert.equal(usesChildProgress(root), false);
});

test('an actionable sibling or missing path prevents a whole-container wait', () => {
  const { root, entries, guide, project } = release();
  guide.dependencyIds = [];
  assert.equal(project(), undefined);
  assert.equal(root.childrenProgress?.incomplete, undefined);
  const edges = new Map([['guide', JSON.stringify([['docs', 1, 0], [null, 2, 1]])]]);
  assert.equal(project(edges), 'Waiting');
  edges.set('guide', JSON.stringify([['docs', 1, 0], [null, 1, 0]]));
  assert.equal(project(edges), undefined);
  assert.equal(root.childrenProgress?.incomplete, true);
  entries.pop();
  assert.equal(project(), undefined);
  assert.equal(root.childrenProgress?.incomplete, true);
  assert.equal(root.childrenProgress?.total, 4);
});

test('folded dependencies contribute to a container without exposing unplaced targets', t => {
  const store = PlanningStore.memory();
  t.after(() => store.close());
  const spaceId = 'release';
  store.apply({ action: 'create-space', spaceId, title: 'Release', operation: 'space' });
  for (const id of ['root', 'external']) {
    store.createAndPlace({ action: 'create', id, title: id, kind: 'task', operation: id }, spaceId, 'place-' + id);
  }
  for (const id of ['pr', 'docs']) {
    store.apply({ action: 'create-row', parentId: 'root', rowId: id, title: id, revision: 0, operation: 'row-' + id });
    store.promoteAndPlace({ action: 'promote-row', parentId: 'root', rowId: id, childId: id, revision: 1,
      operation: id }, spaceId, 'place-' + id);
  }
  for (const dependsOn of ['pr', 'external']) {
    store.apply({ action: 'add-dependency', taskId: 'docs', dependsOn, operation: 'edge-' + dependsOn, revision: 0 });
  }
  const report = { spaceId, agent: 'Agent', revision: 0 };
  store.report({ ...report, itemId: 'root', stage: 'Working', note: 'Coordinating' });
  store.report({ ...report, itemId: 'pr', stage: 'Waiting', note: 'Private PR detail' });
  store.report({ ...report, itemId: 'external', stage: 'Verified', note: 'Checked' });
  const root = () => store.view(spaceId)!.entries.find(entry => entry.item.id === 'root')!;
  assert.equal(displayStage(root()), 'Working');
  store.apply({ action: 'set-container', id: 'root', containerOnly: true, revision: 1, operation: 'container' });
  assert.equal(displayStage(root()), 'Waiting');
  store.apply({ action: 'update-placement', itemId: 'root', spaceId, revision: 1, operation: 'fold',
    folded: true, position: null, bookmarked: false });
  assert.equal(displayStage(root()), 'Waiting');
  assert.equal(root().updates?.[0].stage, 'Working');
  assert.ok(!JSON.stringify(store.view(spaceId)).includes('Private PR detail'));
  store.apply({ action: 'remove-placement', itemId: 'external', spaceId, revision: 1, operation: 'remove' });
  assert.equal(displayStage(root()), undefined);
  assert.equal(root().childrenProgress?.incomplete, true);
  assert.ok(!JSON.stringify(store.view(spaceId)).includes('external'));
  store.apply({ action: 'set-container', id: 'root', containerOnly: false, revision: 2, operation: 'own' });
  assert.equal(displayStage(root()), 'Working');
});
