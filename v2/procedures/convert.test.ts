import test from 'node:test';
import assert from 'node:assert/strict';
import { legacyPlan } from './convert.js';
import { steps } from './steps.js';

test('SDK duty conversion preserves the exact chosen order and explicit action boundaries', () => {
  const sequence = ['triage', 'expo-bot', 'wait-review', 'review', 'check-backport'];
  const plan = legacyPlan(sequence);
  assert.equal(plan.containerOnly, true);
  assert.deepEqual(plan.children!.map(n => n.key), sequence);
  for (const [i, task] of plan.children!.entries()) {
    assert.deepEqual(task.dependsOn ?? [], sequence.slice(Math.max(0, i - 1), i));
    assert.ok(task.description?.acceptanceCriteria);
    assert.match(task.description.context, /{{repo}}.*{{pr}}.*{{head}}/);
  }
  assert.match(plan.children![1].description!.acceptanceCriteria, /separately approved/);
  assert.match(plan.children![3].description!.acceptanceCriteria, /separate decision/);
});

test('only selected legacy steps are converted and invalid plans never create tasks', () => {
  for (const [code, goal] of Object.entries(steps)) {
    const plan = legacyPlan([code]);
    assert.equal(plan.children!.length, 1);
    assert.equal(plan.children![0].description?.goal, goal);
  }
  for (const bad of [[], ['reply','reply'], ['constructor'], Object.keys(steps), ['unknown']]) {
    assert.throws(() => legacyPlan(bad), /distinct supported/);
  }
});
