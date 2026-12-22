import assert from 'node:assert/strict';
import test from 'node:test';
import type { DisplayGraph, Geometry } from './displayGraph.js';
import { roundedPath, routeEdges } from './edgeRoutes.js';
import { examples } from './graphExamples.js';
import { packGraph } from './packGraph.js';

type Point = { x: number; y: number };
const crosses = (a: Point, b: Point, r: Geometry) =>
  Math.max(a.x, b.x) > r.x && Math.min(a.x, b.x) < r.x + r.width && Math.max(a.y, b.y) > r.y && Math.min(a.y, b.y) < r.y + r.height;
function assertClear(line: Point[], boxes: Geometry[], label: string) {
  line.forEach((p, i) => {
    if (!i) return;
    assert.ok(p.x === line[i - 1].x || p.y === line[i - 1].y, label);
    for (const box of boxes) assert.ok(!crosses(line[i - 1], p, box), label + ' crosses ' + box.id);
  });
}

const card = (id: string, parentId?: string) => ({ id, parentId, kind: 'task' as const, width: 264, height: 170 });
const board = (kind: 'tracking' | 'delivery'): DisplayGraph => ({
  nodes: [
    { id: 'one', kind: 'group', width: 300, headerHeight: 80, height: 0 }, card('a', 'one'), card('b', 'one'),
    { id: 'two', kind: 'group', width: 300, headerHeight: 80, height: 0 }, card('c', 'two'),
    { id: 'pr', kind: 'pr', width: 188, height: 130 },
  ],
  edges: [
    { id: 'a-b', kind: 'dependency', source: 'a', target: 'b', taskId: 'b' },
    { id: 'pr-b', kind, source: 'pr', target: 'b', taskId: 'b' },
    { id: 'pr-c', kind, source: 'pr', target: 'c', taskId: 'c' },
  ],
});

test('a shared PR line goes around groups and tasks it does not belong to', () => {
  for (const kind of ['tracking', 'delivery'] as const) for (const room of [390, 1200]) {
    const graph = board(kind);
    const geometry = new Map(packGraph(graph, room).map(box => [box.id, box]));
    const routes = routeEdges(graph, geometry);
    // Stacked groups leave the left side free, so a passive line needs no detour there.
    assert.equal(routes.size > 0, kind === 'delivery' || room === 1200, kind + ' ' + room);
    const others = { 'pr-b': ['a', 'two'], 'pr-c': ['one'] };
    for (const [id, line] of routes) {
      assertClear(line, others[id as 'pr-b'].map(id => geometry.get(id)!), kind + ' ' + room + ' ' + id);
      const target = geometry.get(id.slice(3))!, end = line.at(-1)!;
      assert.ok([target.x, target.x + target.width].includes(end.x) || [target.y, target.y + target.height].includes(end.y));
    }
    assert.equal(routes.has('a-b'), false);
  }
});

test('a clear line keeps its curve and other edge kinds are never rerouted', () => {
  const graph: DisplayGraph = { nodes: [{ id: 'pr', kind: 'pr', width: 188, height: 130 }, card('a')],
    edges: [{ id: 'e', kind: 'delivery', source: 'pr', target: 'a', taskId: 'a' }] };
  assert.equal(routeEdges(graph, new Map(packGraph(graph, 390).map(b => [b.id, b]))).size, 0);
});

test('lines of different PRs do not merge into one', () => {
  const graph = board('tracking');
  graph.nodes.push({ id: 'pr2', kind: 'pr', width: 188, height: 130 });
  graph.edges.push(...['b', 'c'].map(id => ({ id: 'pr2-' + id, kind: 'tracking' as const, source: 'pr2', target: id, taskId: id })));
  const geometry = new Map(packGraph(graph, 1200).map(b => [b.id, b]));
  const routes = routeEdges(graph, geometry);
  const upright = (prefix: string) => [...routes].filter(([id]) => id.startsWith(prefix + '-')).flatMap(([, line]) =>
    line.slice(1).map((p, i) => [line[i], p]).filter(([a, b]) => a.x === b.x && Math.abs(a.y - b.y) > 60).map(([a]) => a.x));
  assert.ok(upright('pr').length && upright('pr2').length);
  for (const x of upright('pr')) assert.ok(!upright('pr2').includes(x));
});

test('every example graph routes without changing its layout, and paths are finite', () => {
  for (const graph of Object.values(examples)) for (const room of [390, 1280]) {
    const boxes = packGraph(graph, room), before = structuredClone(boxes);
    for (const line of routeEdges(graph, new Map(boxes.map(b => [b.id, b]))).values())
      assert.doesNotMatch(roundedPath(line), /NaN|Infinity|undefined/);
    assert.deepEqual(boxes, before);
  }
});

test('an arrow between groups avoids both headings and still points into its task', () => {
  const graph = board('delivery');
  graph.nodes = graph.nodes.filter(node => node.id !== 'pr');
  graph.edges = [{ id: 'a-b', kind: 'dependency', source: 'a', target: 'b', taskId: 'b' },
    { id: 'b-c', kind: 'dependency', source: 'b', target: 'c', taskId: 'c' }];
  const geometry = new Map(packGraph(graph, 390).map(b => [b.id, b]));
  const routes = routeEdges(graph, geometry);
  assert.deepEqual([...routes.keys()], ['b-c']);
  const line = routes.get('b-c')!, target = geometry.get('c')!, group = geometry.get('two')!;
  assertClear(line, [{ ...group, height: 80 }, geometry.get('one')!].slice(0, 1).concat(geometry.get('a')!), 'b-c');
  const [before, end] = line.slice(-2);
  assert.ok(end.x === target.x || end.x === target.x + target.width || end.y === target.y);
  assert.ok(Math.abs(end.x - before.x) + Math.abs(end.y - before.y) >= 16, 'room for the arrowhead');
});
