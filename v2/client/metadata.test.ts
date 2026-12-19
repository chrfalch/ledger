import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PlanningStore } from '../core/planning.js';
import { inspectTree, updateTree } from './tree.js';

test('GitHub task fields survive tree creation, replay, inspection and replacement', t => {
  const store = PlanningStore.memory();
  t.after(() => store.close());
  store.apply({ action: 'create-space', operation: 'space', spaceId: 's', title: 'Space', repositories: ['org/repo'] });
  const notes = { context: '', goal: '', acceptanceCriteria: '', links: [] };
  const description = { ...notes, repository: 'org/repo', branch: 'feature/login', pullRequest: 'https://github.com/org/repo/pull/3' };
  const create = { operation: 'create', operations: [{ action: 'create-and-place', id: 'task', title: 'Task', description }] };
  updateTree(store, 's', create);
  updateTree(store, 's', create);
  const tree = inspectTree(store, 's', 'task');
  assert.deepEqual(tree.space.repositories, ['org/repo']);
  assert.deepEqual(tree.root?.description, description);
  const edit = (patch: object) => updateTree(store, 's', { operation: 'edit', operations: [
    { action: 'set-description', id: 'task', revision: 1, description: { ...notes, ...patch } },
  ] });
  for (const [field, value] of Object.entries({
    repository: '../repo', branch: 'bad..ref', pullRequest: 'https://example.com/org/repo/pull/3', goal: null,
  })) {
    assert.throws(() => edit({ [field]: value }), new RegExp('operations\\[0\\].*description\\.' + field));
  }
  assert.throws(() => edit({ pullRequest: 'org/repo#3' }), /description.pullRequest/);
  assert.deepEqual(store.get('task')?.description, description);
  edit({ branch: 'main' });
  assert.deepEqual(store.get('task')?.description, { ...notes, branch: 'main' });
});
