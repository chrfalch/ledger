import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { PlanningStore } from '../core/planning.js';
import { insights } from './insights.js';
import { repeat } from './repeat.js';
import { instantiate, snapshot } from './tree.js';
import type { Definition, Preview, Run } from './types.js';

function fixture(t: TestContext) {
  const store = PlanningStore.memory();
  t.after(() => store.close());
  const spaceId = 'local';
  store.apply({ action: 'create-space', spaceId, title: 'Local', operation: 'space' });
  const taskId = instantiate(store, spaceId, {
    key: 'main', title: 'Clean {{machine}}', children: [
      { key: 'group', title: 'Optional', step: { when: 'Enough data', decider: 'agent' },
        children: [{ key: 'child', title: 'Remove files' }] },
      { key: 'report', title: 'Report' },
    ],
  }, 'seed');
  const commit = (command: object) => {
    const { digest } = repeat(store, 'me', spaceId, command) as Preview;
    return repeat(store, 'me', spaceId, { ...command, confirm: digest });
  };
  const { definition } = commit({ action: 'save', taskId, fields: ['machine'] }) as { definition: Definition };
  const runs = ['Sensitive1','Sensitive2','Sensitive3'].map(machine =>
    (commit({ action: 'start', id: definition.id, inputs: { machine } }) as { run: Run }).run);
  const live = () => store.planningSnapshot(spaceId)!.entries;
  const group = (run: Run) => snapshot(store, spaceId, run.taskId).children![0].key;
  const skip = (run: Run) => commit({ action: 'decide', taskId: group(run), revision: 0,
    decision: 'skip', reason: 'Sensitive observation' });
  return { store, live, runs, definition, skip, group };
}

test('recurring decisions require distinct live runs of this local version and do not count descendants', t => {
  const { runs, definition, skip, group, live } = fixture(t);
  assert.deepEqual(insights(definition, runs, live()), []);
  const [first, second] = runs;
  skip(first);
  assert.deepEqual(insights(definition, [first, ...runs], live()), []);
  skip(second);
  const entries = live();
  const original = structuredClone(entries);
  const expected = [{ key: definition.plan.children![0].key, summary: 'Step skipped in 2 runs', runIds: [first.id, second.id] }];
  assert.deepEqual(insights(definition, [first, ...runs], entries), expected);
  assert.deepEqual(entries, original);
  for (const patch of [{ version: 2 }, { spaceId: 'other' }, { definitionId: 'other' }, { stage: 'Removed' }]) {
    assert.deepEqual(insights(definition, [first, { ...second, ...patch }], entries), []);
  }
  for (const id of [second.taskId, group(second)]) {
    assert.deepEqual(insights(definition, runs, entries.filter(e => e.item.id !== id)), []);
  }
  assert.deepEqual(insights({ ...definition, retired: true }, runs, entries), []);
});

test('compare bound instructions and repeated additions without surfacing run-specific content', t => {
  const { store, runs, definition, live } = fixture(t);
  for (const [index, run] of runs.entries()) {
    const parentId = run.taskId;
    const id = snapshot(store, 'local', parentId).children![1].key;
    store.apply({ action: 'rename', operation: 'rename-' + id, id, revision: store.get(id)!.revision,
      title: index < 2 ? 'Sensitive correction' : 'A different correction' });
    const rowId = 'row-' + index;
    store.apply({ action: 'create-row', parentId, rowId, title: 'Sensitive step', revision: 0, operation: rowId });
    store.promoteAndPlace({ action: 'promote-row', parentId, rowId, childId: 'extra-' + index, revision: 1,
      operation: 'promote-' + index }, 'local', 'place-' + index);
    for (let j = 0; j < 2; j++) {
      const row = 'check-' + index + '-' + j;
      store.apply({ action: 'create-row', parentId, rowId: row, title: 'Sensitive check', revision: 0, operation: row });
    }
  }
  const findings = insights(definition, runs, live());
  assert.equal(findings.length, 3);
  assert.doesNotMatch(JSON.stringify(findings), /Sensitive/);
  assert.deepEqual(findings.map(f => f.summary).sort(), [
    'Same extra checklist item added in 3 runs',
    'Same extra child step added in 3 runs',
    'Same title change in 2 runs',
  ]);
  assert.deepEqual(findings.at(-1)!.runIds, runs.slice(0, 2).map(r => r.id));
});

test('different changes on the same step are not corroboration, even if another field matches', t => {
  const { store, runs, definition, live } = fixture(t);
  for (const run of runs) {
    const id = snapshot(store, 'local', run.taskId).children![1].key;
    store.apply({
      action: 'set-description', id, revision: store.get(id)!.revision, operation: 'edit-' + id,
      description: { context: run.inputs.machine!, goal: 'Same new instruction', acceptanceCriteria: '', links: [] },
    });
  }
  assert.deepEqual(insights(definition, runs, live()), [{
    key: definition.plan.children![1].key,
    summary: 'Same change to goal in 3 runs',
    runIds: runs.map(r => r.id),
  }]);
});

test('dismissal suppresses the same run evidence until a new occurrence', t => {
  const {store, definition, runs, skip} = fixture(t);
  skip(runs[0]);
  skip(runs[1]);
  const id = definition.id;
  const call = (action:string, args = {}) => repeat(store,'me','local',{action,id,...args}) as
    {proposals:{digest:string}[]; insights:unknown[]};
  assert.equal(call('runs').insights.length,1);
  const plan = structuredClone(definition.plan);
  plan.children![0].title = 'Check first';
  const {proposals} = call('propose',{version:1,plan,rationale:'Repeated skips'});
  call('dismiss',{version:1,expected:proposals[0].digest});
  assert.deepEqual(call('runs').insights,[]);
  skip(runs[2]);
  assert.equal(call('runs').insights.length,1);
});
