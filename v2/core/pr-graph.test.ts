import assert from 'node:assert/strict';
import test from 'node:test';
import { projectPrNodes } from './pr-graph.js';
import { evaluateMerge, mergeFreshnessMs } from '../follow/merge.js';
import type { Followed } from '../follow/store.js';

test('aged checks remain historical while the pinned merge stays satisfied', () => {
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
  const gate = evaluateMerge(record, { ...pr, base: 'main' }, now);
  assert.equal(gate.outcome, 'satisfied');
  assert.equal(gate.fresh, false);
  assert.equal(gate.checks, undefined);
  for (const r of [{...record, gapAt:20}, {...record, active:false}, {...record, repoId:'other'},
    {...record, observation:{...observation, base:'dev'}}, {...record, observation:{...observation, merged:false}},
    {...record, observation:{...observation, state:'open' as const, merged:false}}])
    assert.equal(evaluateMerge(r, { ...pr, base:'main' }, now).outcome, 'unknown');
  assert.equal(project({ ...record, gapAt: 20 }).lastKnown, undefined);
  assert.equal(project({ ...record, observation: { ...observation, base: undefined } }).lastKnown, undefined);
  assert.equal(project(record, 9).lastKnown, undefined);
});

test('failed checks stay with the results they belong to', () => {
  const pr = { forge: 'github.com' as const, repoId: 'r', repo: 'org/app', number: 42 };
  const failed = { count: 3, jobs: [{ name: 'lint', url: 'https://ci.example/1' }, { name: 'tests' }] };
  const record: Followed = { ...pr, active: true, standalone: false, tasks: ['t'], gapAt: null,
    observation: { at: 10, head: 'a'.repeat(40), base: 'main', draft: false, merged: false, state: 'open', checks: 'FAILURE', failed, reviews: 'r', comments: 'c' } };
  const project = (r: Followed, now: number) => projectPrNodes([{ taskId: 't', pr, kind: 'delivery',
    revision: 1, condition: 'merge', removed: false, base: 'main' }], [r], now)[0];
  assert.deepEqual(project(record, 11).failed, failed);
  const old = project(record, 11 + mergeFreshnessMs);
  assert.equal(old.failed, undefined);
  assert.deepEqual(old.lastKnown?.failed, failed);
  const { failed: _, ...passed } = record.observation!;
  assert.equal('failed' in project({ ...record, observation: passed }, 11), false);
});
