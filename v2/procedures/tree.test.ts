import test from 'node:test';
import assert from 'node:assert/strict';
import { PlanningStore } from '../core/planning.js';
import { bind } from './bind.js';
import { createTree, updateTree } from '../client/tree.js';
import { snapshot, instantiate } from './tree.js';

function fixture(t: import('node:test').TestContext) {
  const store = PlanningStore.memory();
  t.after(() => store.close());
  for (const id of ['home', 'other'])
    store.apply({ action: 'create-space', operation: id, spaceId: id, title: id });
  const pullRequest = 'https://github.com/sample/test/pull/12';
  createTree(store, 'home', { operation: 'source', root: {
    id: 'cleanup', title: 'Clean up', folded: true, children: [
      { id: 'measure', title: 'Measure', completed: true, requirements: ['runtime.node22'],
        description: { context: 'Check first', goal: 'Measure', acceptanceCriteria: 'Record size',
          repository: 'sample/test', branch: 'old', pullRequest, links: [pullRequest, 'https://example.com/docs'] },
        rows: [{ title: 'Check capacity', link: pullRequest, completed: true }] },
      { id: 'finish', title: 'Report', dependsOn: ['measure'], children: [{ id: 'nested', title: 'Compare' }] },
    ],
  } });
  store.apply({ action: 'set-container', id: 'cleanup', revision: 1, operation: 'container', containerOnly: true });
  return store;
}

test('folded snapshots remap internal prerequisites and instantiate independent runs with fresh state', t => {
  const store = fixture(t);
  const plan = snapshot(store, 'home', 'cleanup');
  assert.equal(plan.containerOnly, true);
  assert.deepEqual(plan.children?.[0], {
    key: 'measure', title: 'Measure', requirements: ['runtime.node22'],
    description: { context: 'Check first', goal: 'Measure', acceptanceCriteria: 'Record size',
      repository: 'sample/test', links: ['https://example.com/docs'] },
    rows: [{ title: 'Check capacity' }],
  });
  const roots = ['run1', 'run2'].map(op => store.writeBatch(() => instantiate(store, 'other', plan, op)));
  assert.notEqual(roots[0], roots[1]);
  const entries = store.planningStructure('other');
  assert.equal(entries.length, 8);
  for (const root of roots) {
    const [measure, finish] = snapshot(store, 'other', root).children!;
    assert.notEqual(measure.key, 'measure');
    assert.deepEqual(finish.dependsOn, [measure.key]);
    assert.equal(finish.children?.[0].title, 'Compare');
    assert.equal(store.get(root)?.containerOnly, true);
    assert.equal(store.get(measure.key)?.completed, false);
    assert.equal(entries.find(e => e.item.id === measure.key)?.rows?.[0].completed, false);
  }
  assert.deepEqual(snapshot(store, 'home', 'cleanup'), plan);
});

test('partial shared trees and prerequisites outside the chosen tree are rejected', t => {
  const store = fixture(t);
  assert.throws(() => snapshot(store, 'home', 'finish'), /prerequisite/);
  for (const id of ['cleanup','finish','nested']) store.apply({
    action: 'add-placement', spaceId: 'other', itemId: id, revision: 0, operation: 'share-' + id,
  });
  assert.throws(() => snapshot(store, 'other', 'cleanup'), /child outside/);
  assert.throws(() => snapshot(store, 'other', 'finish'), /prerequisite/);
});

test('unknown references never bind to a placed task and failed runs leave no cards', t => {
  const store = fixture(t);
  const before = store.planningStructure('home');
  const plan = { key: 'x', title: 'Try', dependsOn: ['measure'] };
  assert.throws(() => instantiate(store, 'home', plan, 'bad'), /prerequisite/);
  assert.throws(() => instantiate(store, 'home', { ...plan, dependsOn: ['x'] }, 'loop'));
  assert.deepEqual(store.planningStructure('home'), before);
});

test('conditional rules survive snapshot, binding and creation without copying decision state', t => {
  const store = fixture(t);
  const step = { when: 'Files on {{machine}} can be regenerated', decider: 'agent', approvalRequired: true } as const;
  const ledger = { when: 'The release exists', decider: 'ledger', signal: 'npm-published' } as const;
  const { tree } = createTree(store, 'home', { operation: 'create-steps', root: {
    title: 'Clean {{machine}}', children: [
      { title: 'Assess', step, requirements: ['runtime.node22'] },
      { title: 'Review', step: ledger },
      { title: 'Remove', step: { approvalRequired: true } },
    ],
  } });
  assert.deepEqual(tree.children[0].step, step);
  const plan = snapshot(store, 'home', tree.id);
  const bound = bind({
    id: 'workflow', version: 1, spaceId: 'home', spaceTitle: 'Home', includes: [], fields: ['machine'], plan,
  }, { machine: 'Laptop' });
  assert.equal(bound.title, 'Clean Laptop');
  assert.deepEqual(bound.children?.map(c => c.step), [step, ledger, {approvalRequired:true}]);
  const run = instantiate(store, 'other', bound, 'repeat-steps');
  const children = snapshot(store, 'other', run).children!;
  assert.deepEqual(children.map(c => c.step), [step, ledger, {approvalRequired:true}]);
  assert.ok(children.every(c => !('stepState' in c)));
  assert.throws(() => createTree(store, 'home', {operation: 'bad-step', root: {
    title: 'Bad', children: [{ title: 'Bad child', step: { ...step, decision: 'skip' } }],
  }}));
  const target = tree.children[0];
  updateTree(store, 'home', { operation: 'edit-rule', operations: [
    {action:'set-step', id:target.id, revision:target.revision, step:null},
  ]});
  assert.equal(store.get(target.id)?.step, undefined);
  assert.deepEqual(store.get(children[0].key)?.step, step);
});
