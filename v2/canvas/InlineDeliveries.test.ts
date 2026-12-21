import assert from 'node:assert/strict';
import test from 'node:test';
import { inlineHeight, inlineRows } from './InlineDeliveriesModel.js';
import type { ExternalNode } from './flowContent.js';

const taskId = 'cli';
const pr = {
  repo: 'example/cli', repoId: '1', number: 124, state: 'merged', fresh: true,
  links: [{ taskId, condition: 'merge' }],
} satisfies ExternalNode;
const npm = {
  npm: { name: '@example/cli', version: '1.0.0', status: 'missing', checkedAt: null },
  links: [{ taskId, condition: 'publication' }],
} satisfies ExternalNode;

test('inline order and hints use the explicit owner and gate without mutating the input', () => {
  const nodes = [npm, pr];
  assert.equal(inlineRows(nodes)[0].detail, 'Requires publication');
  const rows = inlineRows(nodes, [{
    source: { type: 'npm', taskId, name: npm.npm.name, version: npm.npm.version },
    prerequisites: [{ type: 'pr', taskId, repoId: pr.repoId, number: pr.number }],
    revision: 1, state: 'ready', reasons: [], nextAction: 'Publish',
  }]);
  assert.deepEqual(rows.map(row => row.detail), ['Requires merge', 'Requires publication · after #124']);
  assert.equal(rows.reduce((sum, row) => sum + row.height, 0), inlineHeight(nodes));
  assert.equal(nodes[0], npm);
});

test('shared evidence remains external and tracking is distinct from a requirement', () => {
  const shared = { ...pr, links: [...pr.links, { taskId: 'other', condition: null }] };
  assert.equal(inlineHeight([shared]), 0);
  assert.deepEqual(inlineRows([shared]), []);
  assert.equal(inlineRows([{ ...pr, links: [{ taskId, condition: null }] }])[0].detail, 'Tracking only');
});
