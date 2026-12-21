import { conditionalSize } from './conditionalLayout.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { Blueprint } from '../procedures/types.js';
import { workflowGraph } from './workflowLayout.js';

test('workflow definitions preserve explicit fork and join edges even on narrow screens', () => {
  const plan: Blueprint = {
    key: 'root', title: 'Review', children: [
      { key: 'done', title: 'Report', dependsOn: ['first', 'second'] },
      { key: 'first', title: 'Check', dependsOn: ['start'] },
      { key: 'second', title: 'Check', dependsOn: ['start'], step: { approvalRequired: true } },
      { key: 'start', title: 'Measure' },
    ],
  };
  const original = structuredClone(plan);
  for (const available of [320, 1200]) {
    const { graph, boxes, steps, width, height } = workflowGraph(plan, available);
    assert.deepEqual(graph.edges.map(e => [steps.get(e.source)?.key, steps.get(e.target)?.key]), [
      ['first', 'done'], ['second', 'done'], ['start', 'first'], ['start', 'second'],
    ]);
    const byKey = new Map(boxes.map(box => [steps.get(box.id)!.key, box]));
    assert.equal(byKey.get('second')!.height, conditionalSize({approvalRequired:true}).height);
    assert.equal(byKey.get('first')!.y, byKey.get('second')!.y);
    assert.ok(byKey.get('first')!.x < byKey.get('second')!.x);
    for (const { source, target } of graph.edges) {
      const from = boxes.find(b => b.id === source)!;
      assert.ok(from.y + from.height < boxes.find(b => b.id === target)!.y);
    }
    for (const box of boxes) assert.ok(box.x + box.width <= width && box.y + box.height <= height);
  }
  assert.deepEqual(plan, original);
});

test('subgroups, checklist rows and condition labels do not invent edges or live tasks', () => {
  const plan: Blueprint = {
    key: '__proto__', title: '{{machine}}', children: [
      { key: 'step-0', title: 'Optional', step: { when: 'Candidates exist', decider: 'agent' },
        children: [{ key: 'a/b?', title: 'Check', rows: [{ title: 'Keep notes' }] }] },
      { key: 'constructor', title: 'Report', dependsOn: ['a/b?'] },
    ],
  };
  const layout = workflowGraph(plan, 310);
  assert.deepEqual(workflowGraph(plan, 310), layout);
  assert.equal(layout.graph.edges.length, 1);
  assert.equal(layout.steps.size, 4);
  for (const id of layout.steps.keys()) assert.match(id, /^step-\d+$/);
  const [, frame, leaf, last] = layout.boxes;
  assert.equal(layout.graph.nodes[2].parentId, frame.id);
  assert.ok(leaf.y > frame.y + conditionalSize(plan.children![0].step!).height);
  assert.ok(leaf.y >= frame.y + layout.graph.nodes[1].headerHeight!);
  assert.ok(leaf.y + leaf.height < frame.y + frame.height);
  assert.ok(frame.y + frame.height < last.y);
  assert.ok(layout.width <= 310);
  assert.equal(layout.steps.get(leaf.id)?.rows?.length, 1);
  assert.equal(layout.steps.get(layout.boxes[0].id)?.title, '{{machine}}');
});

test('single steps have bounded geometry and invalid edges cannot alias another step', () => {
  const step = { key: 'single', title: 'x'.repeat(1000) };
  const plain = workflowGraph(step, 0);
  assert.equal(plain.width, 220);
  assert.equal(plain.graph.edges.length, 0);
  assert.ok(workflowGraph({ ...step, step: { when: 'Needed', decider: 'operator' } }).height > plain.height);
  assert.throws(() => workflowGraph({ ...step, children: [step] }), /Duplicate/);
  assert.throws(() => workflowGraph({ ...step, dependsOn: ['missing'] }), /prerequisite/);
});
