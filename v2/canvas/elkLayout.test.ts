import test from 'node:test';
import assert from 'node:assert/strict';
import { elkLayout } from './elkLayout.js';
import type { DisplayGraph } from './displayGraph.js';

test('ELK preserves nested header space, absolute coordinates and delivery order', async () => {
  const graph: DisplayGraph = {
    nodes: [
      { id: 'root', kind: 'group', width: 370, height: 90, headerHeight: 90 },
      { id: 'sub', kind: 'group', parentId: 'root', width: 620, height: 80, headerHeight: 80 },
      { id: 'fix', kind: 'task', parentId: 'sub', width: 260, height: 144 },
      { id: 'bump', kind: 'task', parentId: 'root', width: 260, height: 144 },
      { id: 'merge', kind: 'pr', parentId: 'sub', width: 188, height: 130 },
      { id: 'publish', kind: 'npm', width: 188, height: 90 },
    ],
    edges: [
      { id: 'a', kind: 'dependency', source: 'fix', target: 'bump', taskId: 'bump' },
      { id: 'b', kind: 'delivery', source: 'fix', target: 'publish', taskId: 'fix' },
      { id: 'c', kind: 'order', source: 'publish', target: 'merge', taskId: 'fix' },
    ],
  };
  const before = structuredClone(graph);
  const boxes = await elkLayout(graph, 390);
  assert.deepEqual(graph, before);
  assert.deepEqual(await elkLayout(graph, 390), boxes);
  assert.deepEqual(boxes.map(b => b.id), graph.nodes.map(n => n.id));
  const [outer, sub, fix, bump, merge, publish] = boxes;
  assert.ok(outer.width >= 370);
  assert.ok(sub.width >= 620);
  assert.ok(sub.y >= outer.y + 90);
  assert.ok(fix.y >= sub.y + 80 && fix.x >= sub.x);
  assert.ok(fix.x + fix.width <= sub.x + sub.width);
  assert.ok(fix.y + fix.height <= bump.y);
  assert.ok(merge.y + merge.height <= publish.y);
});

test('ELK handles an empty projection', async () => {
  assert.deepEqual(await elkLayout({ nodes: [], edges: [] }, 1280), []);
});
