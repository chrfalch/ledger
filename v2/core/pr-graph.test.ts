import assert from 'node:assert/strict';
import test from 'node:test';
import { projectPrNodes } from './pr-graph.js';
import { evaluateMerge, mergeFreshnessMs } from '../follow/merge.js';
import type { Followed } from '../follow/store.js';

test('aged PR status is display-only and cannot clear a merge wait', () => {
  const pr = { forge: 'github.com' as const, repoId: 'r', repo: 'org/app', number: 42 };
  const observation = { at: 10, head: 'a'.repeat(40), base: 'main', draft: false, merged: true,
    state: 'merged' as const, checks: 'SUCCESS', reviews: 'r', comments: 'c' };
  const record: Followed = { ...pr, observation, active: true, standalone: false, tasks: ['t'], gapAt: null };
  const now = 11 + mergeFreshnessMs;
  const project = (r: Followed, time = now) => projectPrNodes([{ taskId: 't', pr, kind: 'delivery',
    revision: 1, condition: 'merge', removed: false, base: 'main' }], [r], time)[0];
  assert.equal(project(record, now - 1).state, 'merged');
  const node = project(record);
  assert.equal(node.state, 'unknown');
  assert.equal(node.checks, undefined);
  assert.equal(node.lastKnown?.state, 'merged');
  assert.equal(node.lastKnown?.checks, 'SUCCESS');
  assert.equal(evaluateMerge(record, { ...pr, base: 'main' }, now).outcome, 'unknown');
  assert.equal(project({ ...record, gapAt: 20 }).lastKnown, undefined);
  assert.equal(project({ ...record, observation: { ...observation, base: undefined } }).lastKnown, undefined);
  assert.equal(project(record, 9).lastKnown, undefined);
});
