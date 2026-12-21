import assert from 'node:assert/strict';
import test from 'node:test';
import type { DisplayGraph, Geometry } from './displayGraph.js';
import { examples } from './graphExamples.js';
import { packGraph } from './packGraph.js';

const center = (box: Geometry) => box.x + box.width / 2;

test('forward ranks, headers and contained deliveries survive both widths', () => {
  for (const room of [390, 1280]) {
    for (const [key, graph] of Object.entries(examples)) {
      const snapshot = structuredClone(graph);
      const layout = packGraph(graph, room);
      assert.deepEqual(graph, snapshot);
      assert.deepEqual(packGraph(graph, room), layout);
      const boxes = new Map(layout.map(b => [b.id, b]));
      assert.equal(layout.length, graph.nodes.length);
      for (const { id, parentId } of graph.nodes) {
        const box = boxes.get(id)!;
        if (!parentId) continue;
        const frame = boxes.get(parentId)!;
        const header = graph.nodes.find(n => n.id === parentId)!.headerHeight ?? 0;
        assert.ok(box.x >= frame.x && box.x + box.width <= frame.x + frame.width, key + ' ' + id);
        assert.ok(box.y >= frame.y + header && box.y + box.height <= frame.y + frame.height, key + ' ' + id);
      }
      for (const { source, target, kind } of graph.edges) {
        if (kind === 'tracking') continue;
        const from = boxes.get(source)!;
        assert.ok(from.y + from.height + 24 <= boxes.get(target)!.y, key + ' ' + source + ' to ' + target);
      }
    }
  }
});

test('a shared merge is centred above its parallel publication ports', () => {
  const graph = examples.shared;
  const layout = packGraph(graph, 390);
  const [merge, a, b] = graph.nodes.filter(n => n.kind === 'pr' || n.kind === 'npm')
    .map(n => layout.find(box => box.id === n.id)!).sort((x, y) => x.y - y.y);
  assert.equal(a.y, b.y);
  const core = layout.find(box => box.id === 'core')!;
  assert.equal(center(a), center(core));
  assert.ok(core.stacked);
  assert.ok(a.y >= core.y + graph.nodes.find(n => n.id === 'core')!.height);
  assert.equal(center(b), center(layout.find(box => box.id === 'ui')!));
  assert.equal(center(merge), (center(a) + center(b)) / 2);
});

test('a group with its own releases reserves room beside its children', () => {
  const graph: DisplayGraph = {
    nodes: [
      { id: 'group', kind: 'group', width: 360, headerHeight: 120, height: 94 },
      { id: 'child', kind: 'task', parentId: 'group', width: 264, height: 110 },
      { id: 'release', kind: 'npm', parentId: 'group', sideOf: 'group', width: 188, height: 90 },
      { id: 'merge', kind: 'pr', parentId: 'group', sideOf: 'group', width: 188, height: 130 },
    ],
    edges: [{ kind: 'order', source: 'merge', target: 'release', taskId: 'group', id: 'step' }],
  };
  const boxes = new Map(packGraph(graph, 390).map(b => [b.id, b]));
  const child = boxes.get('child')!, merge = boxes.get('merge')!, release = boxes.get('release')!;
  assert.ok(merge.x > child.x + child.width);
  assert.ok(merge.y > 120 && release.y > merge.y + merge.height);
  assert.ok(release.y + release.height < boxes.get('group')!.height);
});

test('a parent release that gates a child delivery sits above the child', () => {
  const graph: DisplayGraph = {
    nodes: [
      { id: 'fix', kind: 'group', width: 360, headerHeight: 110, height: 94 },
      { id: 'bump', kind: 'task', parentId: 'fix', width: 264, height: 110 },
      { id: 'merge', kind: 'pr', parentId: 'fix', sideOf: 'fix', width: 188, height: 130 },
      { id: 'release', kind: 'npm', parentId: 'fix', sideOf: 'fix', width: 188, height: 90 },
      { id: 'draft', kind: 'pr', parentId: 'bump', sideOf: 'bump', width: 188, height: 130 },
    ],
    edges: [
      { kind: 'order', source: 'merge', target: 'release', taskId: 'fix', id: 'publish' },
      { kind: 'order', source: 'release', target: 'draft', taskId: 'bump', id: 'adopt' },
    ],
  };
  const boxes = new Map(packGraph(graph, 1280).map(b => [b.id, b]));
  const release = boxes.get('release')!;
  assert.ok(release.y > boxes.get('merge')!.y + boxes.get('merge')!.height);
  assert.ok(release.y + release.height < boxes.get('bump')!.y);
  assert.equal(center(release), center(boxes.get('draft')!));
  assert.equal(center(release), center(boxes.get('merge')!));
});

test('wrapped independent cards leave the next dependency arrow exposed', () => {
  const layout = packGraph({
    nodes: ['start', 'one', 'two', 'three', 'end'].map(id => ({ id, kind: 'task', width: 264, height: 100 })),
    edges: [{ id: 'step', source: 'start', target: 'end', kind: 'dependency', taskId: 'end' }],
  }, 580);
  const start = layout.find(box => box.id === 'start')!;
  const end = layout.find(box => box.id === 'end')!;
  assert.ok(start.y < end.y);
  assert.ok(layout.every(box => box.id === 'end' || box.y <= start.y));
});
