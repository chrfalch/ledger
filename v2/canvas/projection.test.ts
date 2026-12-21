import test from 'node:test';
import assert from 'node:assert/strict';
import { sourceExamples } from './graphExamples.js';
import { projectGraph } from './projection.js';

test('folding hides internal delivery steps and reconnects the exact external dependency', () => {
  const { cards, external } = structuredClone(sourceExamples.reviewTools);
  const cli = cards.find(c => c.entry.item.id === 'cli')!;
  cli.height = 52;
  const graph = projectGraph(cards, external);
  const folded = graph.nodes.find(n => n.id === 'cli')!;
  assert.equal(folded.height, 100);
  assert.match(folded.summary!, /#124 open/);
  assert.match(folded.summary!, /npm unpublished/);
  assert.equal(graph.edges.length, 1);
  assert.equal(graph.edges[0].source, 'cli');
  assert.equal(graph.edges[0].target, 'pr:3:55849');
  assert.match(graph.edges[0].label!, /0\.27\.1/);
  cli.height = 164;
  const expanded = projectGraph(cards, external);
  assert.deepEqual(expanded.edges.map(e => [e.source, e.target]), [
    ['pr:2:124', 'npm:@expo/code-review-cli@0.27.1'],
    ['npm:@expo/code-review-cli@0.27.1', 'pr:3:55849'],
  ]);
});

test('only filter-qualified descendants project through a folded frame', () => {
  const { cards, external } = structuredClone(sourceExamples.reviewTools);
  const group = cards.find(c => c.entry.item.id === 'tools')!;
  const cli = cards.find(c => c.entry.item.id === 'cli')!;
  const bump = cards.find(c => c.entry.item.id === 'bump')!;
  group.height = 52;
  delete bump.entry.item.parentId;
  bump.entry.dependencyIds = ['cli'];
  const graph = projectGraph([group, bump], external, [group.entry, cli.entry, bump.entry]);
  assert.deepEqual(graph.edges.map(e => [e.source, e.target]), [['tools', 'bump'], ['tools', 'pr:3:55849']]);
  assert.equal(graph.nodes.length, 3);
  const filtered = projectGraph([group, bump], external);
  assert.equal(filtered.nodes[0].summary, undefined);
  assert.deepEqual(filtered.edges, []);
});

test('a shared delivery uses the closest common group and preserves independent link roles', () => {
  const { cards, external } = structuredClone(sourceExamples.releaseTrain);
  const sub = cards.find(c => c.entry.item.id === 'announce')!;
  sub.entry.dependencyIds = [];
  const ship = cards.find(c => c.entry.item.id === 'ship')!;
  ship.entry.item.parentId = 'announce';
  const get = () => projectGraph(cards, external);
  const graph = get();
  const pr = 'pr:1:70';
  assert.equal(graph.nodes.find(n => n.id === pr)?.parentId, 'train');
  assert.equal(graph.edges.filter(e => e.source === pr && e.kind === 'order').length, 2);
  assert.deepEqual(graph.edges.filter(e => e.kind === 'tracking').map(e => e.target), ['notes']);
  ship.height = 52;
  assert.deepEqual(get().edges.filter(e => e.target === 'ship').map(e => e.kind), ['order']);
  delete sub.entry.item.parentId;
  assert.equal(get().nodes.find(n => n.id === pr)?.parentId, undefined);
  ship.entry.deliverySteps = [];
  assert.deepEqual(get().edges.filter(e => e.target === 'ship').map(e => e.kind), ['delivery']);
});
