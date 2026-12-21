import assert from 'node:assert/strict';
import test from 'node:test';
import { graphQuality } from './graph-quality.js';
import type { SpaceEntry } from './tree.js';
import { sourceExamples } from '../canvas/graphExamples.js';

function task(id: string, deps: string[] = [], parentId?: string, repository?: string): SpaceEntry {
  return {
    item: { id, title: id, parentId, kind: 'task', revision: 1,
      description: { repository, context: '', goal: '', acceptanceCriteria: '', links: [] } },
    placement: { itemId: id, spaceId: 's', folded: false, bookmarked: false, position: null, revision: 1 },
    dependencyIds: deps,
  };
}
const clean = { findings: [], truncated: false };

test('canonical plans including parallel joins and shared delivery gates are quiet', () => {
  for (const [name, example] of Object.entries(sourceExamples)) {
    assert.deepEqual(graphQuality([], example.cards.map(c => c.entry)), clean, name);
  }
});

test('a new indirect path can make a pre-existing edge redundant', () => {
  const prior = [task('a'), task('b'), task('c',['b']), task('d',['a','c'])];
  const changed = prior.map(t => t.item.id === 'b' ? task('b',['a']) : t);
  const { findings } = graphQuality(prior, changed);
  assert.deepEqual(findings.map(f => [f.code, f.taskId, f.relatedId]), [['redundant-dependency','d','a']]);
  assert.deepEqual(graphQuality(changed, [...changed, task('extra')]), clean);
  assert.deepEqual(graphQuality(changed, prior), clean);
  assert.deepEqual(graphQuality([], changed.slice(1)), clean);
});

test('warn only about newly nested work and possible extra gates', () => {
  const parent = task('fix', [], undefined, 'example/CLI');
  const child = task('bump', [], 'fix', 'example/mobile');
  const gate = task('gate', [], 'bump');
  gate.item.title = 'Wait for expo-bot review';
  const plan = [parent, child, gate];
  const { findings } = graphQuality([], plan);
  assert.deepEqual(findings.map(f => [f.code, f.taskId, f.relatedId]), [
    ['cross-repository-nesting','bump','fix'], ['possible-extra-gate','gate','bump'],
  ]);
  assert.deepEqual(graphQuality(plan, [...plan].reverse()), clean);
  gate.item.title = 'Verify rendering on phone';
  parent.item.containerOnly = true;
  assert.deepEqual(graphQuality([], plan), clean);
  parent.item.containerOnly = false;
  child.item.description!.repository = 'Example/cli';
  assert.deepEqual(graphQuality([], plan), clean);
});

test('a verification task used as a prerequisite is advisory and does not echo its title', () => {
  const check = task('check');
  check.item.title = 'Verify private package was published';
  const result = graphQuality([check], [check, task('finish', ['check'])]);
  assert.equal(result.findings[0].code, 'possible-extra-gate');
  assert.doesNotMatch(JSON.stringify(result), /private package/);
  assert.deepEqual(graphQuality([], [check]), clean);
});

test('cap findings deterministically regardless of space order', () => {
  const entries = [task('base'), task('next', ['base']),
    ...Array.from({ length: 30 }, (_, i) => task('task-' + i, ['base','next']))];
  const result = graphQuality([], entries);
  assert.equal(result.truncated, true);
  assert.equal(result.findings.length, 20);
  assert.deepEqual(graphQuality([], entries.reverse()), result);
});
