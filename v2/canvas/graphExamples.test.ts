import assert from 'node:assert/strict';
import test from 'node:test';
import { examples, sourceExamples } from './graphExamples.js';
import { packGraph } from './packGraph.js';
import { projectGraph } from './projection.js';

test('every synthetic example survives a JSON round trip and has complete, unambiguous endpoints', () => {
  assert.equal(Object.keys(examples).length, 10);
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
  assert.equal(edges.length, 2);
  assert.ok(edges.some(e => e.kind === 'order' && e.source === 'pr:2:124' && e.target === release));
  assert.ok(edges.some(e => e.kind === 'order' && e.source === release && e.target === 'pr:3:55849'));
  assert.equal(examples.stacked.edges.length, 1);
  assert.ok(examples.stacked.edges.some(e => e.kind === 'order' && e.source === 'pr:1:51' && e.target === 'pr:1:52'));
});

test('parallel branches converge, monitoring is passive and a shared PR has separate roles', () => {
  const after = examples.parallel.edges.filter(e => e.target === 'roundtrip').map(e => e.source);
  assert.deepEqual(after.sort(), ['reader', 'writer']);
  assert.equal(examples.onCall.edges.length, 0);
  assert.equal(examples.onCall.nodes.filter(n => n.parentId === 'triage').length, 2);
  const shared = examples.releaseTrain.edges.filter(e => e.source === 'pr:1:70');
  assert.deepEqual(shared.map(e => [e.target, e.kind]), [
    ['notes', 'tracking'], ['npm:@example/core@2.0.0', 'order'], ['npm:@example/ui@2.0.0', 'order'],
  ]);
});

test('related delivery lanes stay vertical even when tasks can start together', () => {
  const graph = examples.reviewTools;
  for (const room of [390, 1280]) {
    const geometry = new Map(packGraph(graph, room).map(g => [g.id, g]));
    for (const edge of graph.edges.filter(e => e.kind === 'order')) {
      const before = geometry.get(edge.source)!;
      const after = geometry.get(edge.target)!;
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

test('shared merge appears once in the common group and gates each release independently', () => {
  const { nodes, edges } = examples.shared;
  const pull = nodes.filter(n => n.kind === 'pr');
  assert.equal(pull.length, 1);
  assert.equal(pull[0].parentId, 'storage');
  assert.equal(pull[0].sideOf, undefined);
  assert.equal(edges.length, 2);
  for (const owner of ['core', 'ui']) {
    const id = 'npm:@acme/' + owner + '@2.0.0';
    assert.equal(nodes.find(n => n.id === id)?.parentId, owner);
    assert.ok(edges.some(e => e.kind === 'order' && e.source === pull[0].id && e.target === id));
  }
});

test('mixed prerequisites distinguish starting work from publishing it', () => {
  const { nodes, edges } = examples.mixed;
  assert.equal(nodes.length, 4);
  assert.equal(nodes.filter(n => n.sideOf === 'cli').length, 2);
  assert.equal(edges.length, 2);
  assert.ok(edges.some(e => e.kind === 'dependency' && e.source === 'format' && e.target === 'cli'));
  assert.ok(edges.some(e => e.kind === 'order' && e.source === 'pr:1:124' && e.target === 'npm:@acme/cli@0.27.1'));
});

test('compact leaves retain the same private delivery endpoints', () => {
  const { cards, external } = structuredClone(sourceExamples.reviewTools);
  for (const c of cards) if (c.entry.item.id !== 'tools') c.height = 52;
  const { nodes, edges } = projectGraph(cards, external);
  assert.ok(nodes.filter(n => n.sideOf).every(n => n.compact));
  assert.deepEqual(edges, examples.reviewTools.edges);
  assert.deepEqual(edges.map(e => [e.source, e.target]), [
    ['pr:2:124', 'npm:@expo/code-review-cli@0.27.1'],
    ['npm:@expo/code-review-cli@0.27.1', 'pr:3:55849'],
  ]);
});

test('nested adoption keeps all three deliveries centred with an exact compact target', () => {
  const graph = examples.completedTools;
  assert.deepEqual(graph.edges, examples.reviewTools.edges);
  for (const width of [390, 1280]) {
    const boxes = packGraph(graph, width);
    const centre = (id: string) => {
      const box = boxes.find(n => n.id === id)!;
      return box.x + box.width / 2;
    };
    for (const box of boxes) assert.equal(centre(box.id), centre('cli'));
    const bump = boxes.find(b => b.id === 'bump')!;
    assert.ok(bump.stacked);
    assert.ok(boxes.find(b => b.id === 'pr:3:55849')!.y >= bump.y + graph.nodes.find(n => n.id === 'bump')!.height);
  }
});
