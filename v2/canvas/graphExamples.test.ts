import assert from 'node:assert/strict';
import test from 'node:test';
import { examples, sourceExamples } from './graphExamples.js';
import { packGraph } from './packGraph.js';
import { deliveryPresentation } from './flow.js';
import { projectGraph } from './projection.js';

test('every synthetic example survives a JSON round trip and has complete, unambiguous endpoints', () => {
  assert.equal(Object.keys(examples).length, 7);
  for (const [key, graph] of Object.entries(examples)) {
    const { cards, external } = JSON.parse(JSON.stringify(sourceExamples[key]));
    assert.deepEqual(projectGraph(cards, external), graph);
    const ids = new Set(graph.nodes.map(n => n.id));
    assert.equal(ids.size, graph.nodes.length);
    assert.equal(new Set(graph.edges.map(e => e.id)).size, graph.edges.length);
    for (const node of graph.nodes) {
      if (node.parentId) assert.ok(ids.has(node.parentId));
      assert.ok(node.width > 0 && node.height > 0);
    }
    for (const { source, target, taskId } of graph.edges) {
      assert.ok(ids.has(source) && ids.has(target) && ids.has(taskId));
    }
  }
  assert.equal(examples.large.nodes.length, 200);
  assert.equal(examples.large.nodes.filter(n => n.kind === 'group').length, 11);
});

test('inline work affects size without creating task nodes', () => {
  const { cards, external } = structuredClone(sourceExamples.fix);
  cards[0].entry.rows = [];
  const plain = projectGraph(cards, external);
  assert.equal(examples.fix.nodes.length, 2);
  assert.ok(plain.nodes[0].height < examples.fix.nodes[0].height);
  assert.deepEqual(plain.edges, examples.fix.edges);
});

test('Review Tools orders deliveries without delaying preparation of the bump', () => {
  const { edges } = examples.reviewTools;
  const release = 'npm:@expo/code-review-cli@0.27.1';
  assert.equal(edges.length, 4);
  assert.ok(edges.some(e => e.kind === 'delivery' && e.source === 'cli' && e.target === release));
  assert.ok(edges.some(e => e.kind === 'delivery' && e.source === 'bump' && e.target === 'pr:3:55849'));
  assert.ok(edges.some(e => e.kind === 'order' && e.source === 'pr:3:55849' && e.target === release));
  assert.ok(edges.some(e => e.kind === 'order' && e.source === release && e.target === 'pr:2:124'));
  assert.equal(examples.stacked.edges.length, 2);
  assert.ok(examples.stacked.edges.some(e => e.kind === 'order' && e.source === 'pr:1:52' && e.target === 'pr:1:51'));
});

test('parallel branches converge, monitoring is passive and a shared PR has separate roles', () => {
  const after = examples.parallel.edges.filter(e => e.target === 'roundtrip').map(e => e.source);
  assert.deepEqual(after.sort(), ['reader', 'writer']);
  assert.deepEqual(examples.onCall.edges.map(e => e.kind), ['tracking', 'tracking']);
  const shared = examples.releaseTrain.edges.filter(e => e.target === 'pr:1:70');
  assert.deepEqual(shared.map(e => [e.source, e.kind]), [
    ['notes', 'tracking'], ['npm:@example/core@2.0.0', 'order'], ['npm:@example/ui@2.0.0', 'order'],
  ]);
});

test('related delivery lanes stay vertical even when tasks can start together', () => {
  const graph = examples.reviewTools;
  for (const room of [390, 1280]) {
    const geometry = new Map(packGraph(graph, room).map(g => [g.id, g]));
    for (const edge of graph.edges.filter(e => e.kind === 'order')) {
      const before = geometry.get(edge.target)!;
      const after = geometry.get(edge.source)!;
      assert.equal(after.x, before.x);
      assert.ok(after.y > before.y + before.height);
    }
  }
  assert.ok(!graph.edges.some(e => e.kind === 'dependency'));
  const stack = structuredClone(examples.stacked);
  stack.nodes.reverse();
  const positions = new Map(packGraph(stack, 1280).map(g => [g.id, g.y]));
  assert.ok(positions.get('pr:1:51')! < positions.get('pr:1:52')!);
});

test('compact presentation preserves shared and cross-task delivery chains and folded cards', () => {
  for (const key of ['reviewTools', 'releaseTrain']) {
    const { cards, external } = sourceExamples[key];
    assert.deepEqual(deliveryPresentation(cards, external, true).external, external);
  }
  const { cards, external } = structuredClone(sourceExamples.fix);
  assert.deepEqual(deliveryPresentation(cards, external, true).inline.get('fix'), external);
  assert.deepEqual(deliveryPresentation(cards, external, false).external, external);
  cards[0].height = 52;
  assert.deepEqual(deliveryPresentation(cards, external, true).external, external);
});
