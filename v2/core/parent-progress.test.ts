import assert from 'node:assert/strict';
import test from 'node:test';
import { PlanningStore, type SpaceView } from './planning.js';
import type { Update } from './progress.js';
import { displayStage, parentProgress, readyForVerification, usesChildProgress } from './parent-progress.js';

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
  for (const stage of ['Blocked', 'Review', 'Deferred', 'Archived', 'Abandoned'] as const) {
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

type Requirement = NonNullable<Entry['delivery']>['requirements'][number];
function delivery(...outcomes: Requirement['outcome'][]): NonNullable<Entry['delivery']> {
  return { localWorkComplete: true, requirements: outcomes.map((outcome, i) => ({
    repo: 'example/project', repoId: '1', number: i + 1, condition: 'merge', outcome, reason: outcome,
  })) };
}

test('handoff requires all live conditions and never fabricates a report or verification', () => {
  const item = task('feature', 'Working');
  const original = structuredClone(item.updates);
  for (const outcome of ['waiting', 'unknown', 'satisfied'] as const) {
    item.delivery = delivery('satisfied', outcome);
    item.delivery.localWorkComplete = false;
    assert.equal(displayStage(item), 'Working');
    assert.equal(readyForVerification(item), false);
    item.delivery.localWorkComplete = true;
    assert.equal(displayStage(item), 'Waiting');
    assert.equal(readyForVerification(item), outcome === 'satisfied');
  }
  item.delivery = delivery('satisfied', 'unknown');
  assert.equal(readyForVerification(item), false);
  item.delivery = delivery();
  assert.equal(displayStage(item), 'Working');
  assert.equal(readyForVerification(item), false);
  assert.deepEqual(item.updates, original);
  delete item.updates;
  item.delivery = delivery('waiting');
  assert.equal(displayStage(item), 'Waiting');
  item.delivery.localWorkComplete = false;
  assert.equal(displayStage(item), undefined);
});

test('a closed merge blocks until reopen, without overriding explicit decisions', () => {
  const item = task('task', 'Working');
  item.delivery = delivery('blocked', 'unknown');
  item.delivery.localWorkComplete = false;
  assert.equal(displayStage(item), 'Blocked');
  item.delivery = delivery('waiting');
  assert.equal(displayStage(item), 'Waiting');
  item.delivery.localWorkComplete = false;
  assert.equal(displayStage(item), 'Working');
  for (const stage of ['Blocked', 'Review', 'Deferred', 'Verified', 'Archived', 'Abandoned'] as const) {
    item.updates![0].stage = stage;
    for (const outcome of ['blocked', 'satisfied', 'waiting'] as const) {
      item.delivery = delivery(outcome);
      assert.equal(displayStage(item), stage);
      assert.equal(readyForVerification(item), false);
    }
  }
});

test('dependent planned work propagates an external wait without releasing the next task', () => {
  const { root, pr, docs, guide, project } = release();
  pr.updates![0].stage = 'Working';
  pr.delivery = delivery('waiting');
  assert.equal(project(), 'Waiting');
  pr.delivery = delivery('blocked');
  assert.equal(project(), 'Blocked');
  pr.delivery = delivery('satisfied');
  assert.equal(project(), 'Waiting');
  assert.equal(readyForVerification(root), true);
  assert.equal(root.childrenProgress?.verified, 1);
  assert.equal(displayStage(docs), undefined);
  assert.equal(readyForVerification(guide), false);
  guide.dependencyIds = [];
  assert.equal(project(), undefined);
  assert.equal(readyForVerification(root), false);
  assert.equal(readyForVerification(pr), true);
  assert.equal(pr.updates![0].stage, 'Working');
});

test('a parent delivery remains a separate gate even when every child is verified', () => {
  const { root, pr, docs, guide, project } = release();
  docs.updates = guide.updates = task('completed', 'Verified').updates;
  root.delivery = delivery('satisfied');
  assert.equal(project(), 'Waiting');
  assert.equal(readyForVerification(root), false);
  pr.updates![0].stage = 'Verified';
  for (const mode of [true, undefined] as const) {
    if (mode === undefined) {
      delete root.item.containerOnly;
      delete root.updates;
    }
    for (const outcome of ['waiting', 'unknown', 'blocked', 'satisfied'] as const) {
      root.delivery = delivery(outcome);
      assert.equal(project(), outcome === 'blocked' ? 'Blocked' : 'Waiting');
      assert.equal(root.childrenProgress?.total, 4);
      assert.equal(root.childrenProgress?.verified, 4);
      assert.equal(readyForVerification(root), outcome === 'satisfied');
    }
  }
  delete root.delivery;
  assert.equal(project(), 'Verified');
  assert.equal(readyForVerification(root), false);
});

test('folded child evidence updates a container without revealing reports, titles or links', t => {
  const store = PlanningStore.memory();
  t.after(() => store.close());
  const spaceId = 's';
  store.apply({ action: 'create-space', operation: 's', spaceId, title: 'Demo' });
  store.createAndPlace({ action: 'create', operation: 'p', id: 'p', title: 'Parent', kind: 'task' }, spaceId, 'place-p');
  store.apply({ action: 'create-row', operation: 'r', rowId: 'r', parentId: 'p', revision: 0, title: 'Child' });
  store.promoteAndPlace({ action: 'promote-row', operation: 'c', parentId: 'p', rowId: 'r', childId: 'c', revision: 1 },
    spaceId, 'place-c');
  store.report({ spaceId, itemId: 'c', revision: 0, stage: 'Working', agent: 'Test', note: 'Private report' });
  store.apply({ action: 'update-placement', operation: 'fold', spaceId, itemId: 'p', revision: 1, folded: true,
    bookmarked: false, position: null });
  const pr = { repoId: 'example', number: 123, repo: 'hidden/repo', forge: 'github.com' } as const;
  const scope = { spaceId, taskId: 'c', revision: 0 };
  store.applyPrRequirement({ ...scope, operation: 'link', action: 'link-pr', kind: 'delivery', pr, base: 'main' });
  function project(state: 'open' | 'closed' | 'merged', gapAt: number | null = null) {
    const view = store.canvasSnapshot(spaceId, () => [{ ...pr, standalone: true, active: true, tasks: [], gapAt,
      observation: { at: Date.now(), state, merged: state === 'merged', draft: false, base: 'main', title: 'Private title',
        checks: 'SUCCESS', comments: 'none', reviews: 'none', head: 'a'.repeat(40) } }])!;
    assert.doesNotMatch(JSON.stringify(view), /Private|hidden\/repo/);
    return view.entries.find(e => e.item.id === 'p')!;
  }
  assert.equal(displayStage(project('open')), 'Working');
  store.applyPrRequirement({ ...scope, operation: 'handoff', action: 'set-pr-handoff', localWorkComplete: true });
  assert.equal(displayStage(project('closed')), 'Blocked');
  assert.equal(displayStage(project('open')), 'Waiting');
  assert.equal(displayStage(project('merged')), 'Verified');
  assert.equal(readyForVerification(project('merged', Date.now())), false);
  assert.equal(displayStage(store.view(spaceId)!.entries.find(e => e.item.id === 'p')!), 'Waiting');
});

test('a folded task keeps its own state without a delivery, and nothing else', t => {
  const store = PlanningStore.memory();
  t.after(() => store.close());
  const spaceId = 's';
  store.apply({ action: 'create-space', operation: 's', spaceId, title: 'Demo' });
  store.createAndPlace({ action: 'create', operation: 'p', id: 'p', title: 'Parent', kind: 'task' }, spaceId, 'place-p');
  const stages = { working: 'Working', blocked: 'Blocked', verified: 'Verified', deferred: 'Deferred', abandoned: 'Abandoned', idle: undefined } as const;
  for (const [id, stage] of Object.entries(stages)) {
    store.apply({ action: 'create-row', operation: 'r-' + id, rowId: id, parentId: 'p', revision: 0, title: id });
    store.promoteAndPlace({ action: 'promote-row', operation: 'c-' + id, parentId: 'p', rowId: id, childId: id, revision: 1 }, spaceId, 'place-' + id);
    if (stage) store.report({ spaceId, itemId: id, revision: 0, stage, agent: 'Test', note: 'Private report' });
  }
  store.apply({ action: 'update-placement', operation: 'fold', spaceId, itemId: 'p', revision: 1, folded: true, bookmarked: false, position: null });
  const view = store.canvasSnapshot(spaceId, () => [])!;
  const found = store.searchSnapshot(() => []).find(({ space }) => space.id === spaceId)!;
  for (const [id, stage] of Object.entries(stages)) {
    const entry = view.entries.find(e => e.item.id === id)!;
    assert.equal(displayStage(entry), stage, id);
    // Search opens the same task, so both have to say the same.
    assert.equal(displayStage(entry), displayStage(found.entries.find(e => e.item.id === id)!), id);
    assert.deepEqual(entry.foldedState, { stage: stage ?? 'Planned' });
    assert.equal(entry.completion, undefined);
    assert.equal(entry.updates, undefined);
  }
  assert.doesNotMatch(JSON.stringify(view), /Private/);
  assert.equal(view.entries.find(e => e.item.id === 'p')!.foldedState, undefined);
});

test('historical children cannot verify a container or its prerequisites', () => {
  const {root, research, pr, docs, guide, project} = release();
  pr.updates![0].stage = 'Verified';
  docs.updates = structuredClone(pr.updates);
  guide.updates = structuredClone(pr.updates);
  assert.equal(project(), 'Verified');
  for (const stage of ['Archived','Abandoned'] as const) {
    research.updates![0].stage = stage;
    assert.equal(project(), undefined);
    assert.equal(root.childrenProgress?.verified, 3);
    assert.equal(root.childrenProgress?.total, 4);
  }
});

test('pending and declined run steps gate progress, skips satisfy dependencies without verification', () => {
  const { root, pr, docs, guide, entries } = release();
  const reports = new Map(entries.filter(e => e.updates).map(e => [e.item.id, e.updates!]));
  const context = {reports: new Map(), proofs: new Map(), protectedTask: () => false};
  const project = (visible = entries) =>
    parentProgress(entries, reports, new Set(visible.map(e => e.item.id)), new Map(), context);
  docs.rows = [{rowId:'check', position:0, title:'Write', completed:true, revision:1, promoted:false,
    parentId:docs.item.id, link:null}];
  guide.stepState = {status:'skipped',reason:'No changes',revision:1};
  for (const status of ['pending','waiting'] as const) {
    pr.stepState = {status, reason:'Not approved', revision:1};
    project();
    assert.equal(displayStage(pr),'Waiting');
    assert.deepEqual(pr.completion?.reasons,['Not approved']);
    assert.ok(docs.completion?.reasons.includes('1 unmet prerequisite'));
    assert.equal(displayStage(guide),'Waiting');
    assert.equal(root.childrenProgress?.verified,1);
    assert.equal(root.completion?.eligible,false);
  }
  pr.stepState = {status:'skipped', reason:'No PR needed', revision:2};
  project();
  assert.equal(displayStage(pr),'Skipped');
  assert.equal(pr.completion?.eligible,false);
  assert.equal(displayStage(docs),'Verified');
  assert.equal(displayStage(guide),'Skipped');
  assert.equal(displayStage(root),'Verified');
  assert.deepEqual(root.childrenProgress,{verified:2, skipped:2, total:4, inherited:'Verified'});
  project([root]);
  assert.equal(root.completion?.eligible,true);
  assert.equal(root.childrenProgress?.skipped,2);
  assert.equal(pr.updates?.[0].stage,'Waiting');
});

test('set-step is revisioned source metadata, reversible and never a live run decision', t => {
  const store = PlanningStore.memory();
  t.after(() => store.close());
  store.apply({ action:'create-space', spaceId:'s', title:'Test', operation:'s' });
  store.createAndPlace({ action:'create', id:'source', title:'Source', kind:'task', operation:'new' },'s','place');
  const step = { when:'Unused simulators exist', decider:'agent' as const, approvalRequired:true };
  const command = { action:'set-step' as const, id:'source', operation:'step', revision:1, step };
  assert.equal(store.apply(command).revision,2);
  assert.deepEqual(store.apply(command).step,step);
  assert.throws(()=>store.apply({...command,operation:'stale'}),/Stale/);
  store.apply({action:'rename',id:'source',operation:'rename',title:'Delete unused simulators',revision:2});
  assert.deepEqual(store.planningStructure('s')[0].item.step,step);
  assert.equal(store.view('s')!.entries[0].stepState, undefined);
  store.apply({...command,revision:3,step:null,operation:'clear'});
  assert.equal(store.get('source')?.step,undefined);
  assert.equal(store.planningStructure('s')[0].item.step,undefined);
});
