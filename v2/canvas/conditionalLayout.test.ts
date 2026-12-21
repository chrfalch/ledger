import test from 'node:test';
import assert from 'node:assert/strict';
import { conditionalGraph, conditionalLayout, conditionalSize } from './conditionalLayout.js';

const ask = { when: 'Private question', decider: 'agent' } as const;
const approval = { approvalRequired: true };
const both = { ...ask, ...approval };

test('ELK JSON models only valid outcomes, with no continuation on decline', () => {
  function paths(rule: typeof ask | typeof approval) {
    const graph = conditionalGraph(rule);
    assert.ok(!JSON.stringify(graph).includes(ask.when));
    return graph.edges.map(edge => [edge.sources[0], edge.labels[0]?.text, edge.targets[0]].join(' '));
  }
  const join = ['work  join', 'skip  join'];
  const approve = ['approval Approve work', 'approval Skip skip'];
  assert.deepEqual(paths(ask), ['ask Yes work', 'ask No skip', ...join]);
  assert.deepEqual(paths(approval), [...approve, ...join]);
  assert.deepEqual(paths(both), ['ask Yes approval', 'ask No skip', ...approve, ...join]);
  assert.throws(() => conditionalGraph({}), /conditional step/);
});

test('ELK branches fit reserved space without overlap and flow down to a centered join', async () => {
  for (const rule of [ask, approval, both]) {
    const { width, height, nodes, edges } = await conditionalLayout(rule);
    assert.deepEqual({ width, height }, conditionalSize(rule));
    assert.ok(width <= 280 && height <= 460);
    const byId = new Map(nodes.map(node => [node.id, node]));
    const join = byId.get('join')!;
    assert.equal(join.y + join.height, height);
    assert.equal(join.x + join.width / 2, width / 2);
    for (const a of nodes) {
      assert.ok(a.x >= 0 && a.x + a.width <= width && a.y >= 0 && a.y + a.height <= height);
      for (const b of nodes) {
        if (a !== b) assert.ok(a.x + a.width <= b.x || b.x + b.width <= a.x ||
          a.y + a.height <= b.y || b.y + b.height <= a.y);
      }
    }
    for (const { source, target, path, label } of edges) {
      const from = byId.get(source)!;
      const to = byId.get(target)!;
      assert.ok(from.y + from.height < to.y);
      assert.match(path, /^M[0-9., ]+C[0-9., V]+$/);
      if (label) {
        const half = label.text.length * 3.5;
        assert.ok(label.x >= half && label.x + half <= width);
        assert.ok(label.y > from.y + from.height && label.y < to.y);
      }
    }
  }
});

test('geometry is shared across questions and deciders without retaining private text', async () => {
  const first = conditionalLayout(ask);
  assert.equal(first, conditionalLayout({ when: 'Different question', decider: 'operator' }));
  assert.ok(!JSON.stringify(await first).includes(ask.when));
});
