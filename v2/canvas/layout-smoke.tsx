import assert from 'node:assert/strict';
import type { CardBox } from './groups';
import { layout } from './layout';

function box(id: string, parentId?: string, dependencyIds?: string[]): CardBox {
  return { entry: { item: { id, parentId, title: id, kind: 'task', revision: 1 }, dependencyIds,
    placement: { itemId: id, spaceId: 'test', folded: false, bookmarked: false, position: null, revision: 1 } },
    height: 164, position: { x: 0, y: 0 } };
}
const folded = box('parent').entry;
folded.placement.folded = true;
const child = box('child', 'parent').entry;
assert.deepEqual(layout([child, folded]).map(c => c.entry.item.id), ['parent']);

import { flowLayout, pullSize } from './flow';

const named = box('named');
named.entry.item.description = { repository: 'org/repo', goal: '', context: '', acceptanceCriteria: '', links: [] };
const cardHeight = (card: CardBox) => flowLayout([card], [], 536).cards[0].height;
assert.equal(cardHeight(named), cardHeight(box('other')) + 22);
named.height = 52;
assert.equal(cardHeight(named), 76 + 22); // Compact tasks keep the repository.

// A terminal spike follows its prerequisite. A shared PR must not become a child of one tree.
const spike = box('spike', 'siri', ['research']);
spike.height = 52;
const siri = [box('siri'), box('research', 'siri'), spike, box('first', 'siri', ['research']),
  box('second', 'siri', ['first']), box('docs', 'siri', ['second']), box('outside', undefined, ['docs'])];
const beforeFlow = structuredClone(siri);
const pull = { repo: 'expo/expo', repoId: 'expo', number: 42, state: 'draft' as const, fresh: true };
for (const budget of [536, 1200]) {
  const graph = flowLayout(siri, [
    { ...pull, links: [{ taskId: 'first', condition: 'merge' }] },
    { ...pull, number: 43, links: ['second','outside'].map(taskId => ({ taskId, condition: null })) },
  ], budget);
  const [root, research, branch, first, second, docs, outside] = graph.cards;
  assert.ok(branch.position.y > research.position.y);
  assert.ok(research.position.y < first.position.y && first.position.y < second.position.y && second.position.y < docs.position.y);
  assert.ok(outside.position.y > root.position.y + root.height);
  const inline = graph.geometry.get('pr:expo:42')!;
  assert.ok(inline.x > first.position.x && inline.x + pullSize.width < graph.boxes.get('siri')!.width);
  assert.ok(inline.y + pullSize.height < second.position.y);
  assert.equal(graph.graph.nodes.find(n => n.id === 'pr:expo:43')?.parentId, undefined);
}
assert.deepEqual(siri, beforeFlow);
// Prerequisites determine reading order across states and viewport widths.
const parallel = [box('start'), box('a', undefined, ['start']), box('b', undefined, ['start']),
  box('join', undefined, ['a','b'])];
parallel[3].entry.updates = [{ stage: 'Verified', agent: 'test', at: 0, revision: 1, note: 'ok' }];
for (const budget of [360, 900, 1400]) {
  const [start, left, right, join] = flowLayout(parallel, [], budget).cards;
  assert.equal(left.position.y, right.position.y);
  assert.ok(start.position.y < left.position.y);
  assert.ok(left.position.y < join.position.y);
}
