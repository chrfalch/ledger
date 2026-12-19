import assert from 'node:assert/strict';
import { layered } from './layered';
import { stages } from './groups';

const looseCards = stages.map((id, band) => ({ id, band, height: 164 }));
assert.equal((await layered(looseCards, 1200, 800)).size, stages.length);

// A long chain should use both dimensions and keep adjacent links short.
const chain = Array.from({ length: 12 }, (_, i) => ({
  id: String(i), parent: i ? String(i - 1) : undefined, height: 250, band: 0,
}));
for (const [w, h, columns, rows] of [[1400, 680, 4, 3], [360, 800, 1, 12]]) {
  const points = await layered(chain, w, h);
  const ordered = chain.map(v => points.get(v.id)!);
  assert.equal(new Set(ordered.map(p => p.x)).size, columns);
  assert.equal(new Set(ordered.map(p => p.y)).size, rows);
  assert.equal(new Set(ordered.map(p => [p.x, p.y].join())).size, chain.length);
  for (const [i, point] of ordered.entries()) {
    if (i) assert.equal(Math.abs(point.x - ordered[i - 1].x) + Math.abs(point.y - ordered[i - 1].y), 320);
  }
}

import { arrangeTree } from './layered';
import { boundary, frames, stage, type CardBox } from './groups';

function box(id: string, parentId?: string, dependencyIds?: string[]): CardBox {
  return { entry: { item: { id, parentId, title: id, kind: 'task', revision: 1 }, dependencyIds,
    placement: { itemId: id, spaceId: 'test', folded: false, bookmarked: false, position: null, revision: 1 } },
    height: 164, position: { x: 0, y: 0 } };
}
const tree = [box('root'), box('parent','root'), box('a','parent'), box('b','parent',['a']),
  box('other','root'), box('outside', undefined, ['b']), box('verified'), box('working'), box('planned')];
tree[6].entry.updates = [{ stage: 'Verified', agent: 'test', at: 0, revision: 1, note: 'ok' }];
tree[7].entry.updates = [{ stage: 'Working', agent: 'test', at: 0, revision: 1, note: 'ok' }];
assert.equal(stage(tree[8].entry), 3);
for (const [w,h] of [[1400,700],[360,700]]) {
  const positions = await arrangeTree(tree, w, h);
  const { boxes, owner } = frames(tree.map(c => ({ ...c, position: positions.get(c.entry.item.id)! })));
  assert.equal(boxes.size, 2);
  assert.deepEqual(boundary('a', 'b', owner), ['a','b']);
  assert.deepEqual(boundary('b','outside',owner), ['root','outside']);
  assert.deepEqual(boundary('b','other',owner), ['parent','other']);
  assert.ok(positions.get('verified')!.y < positions.get('working')!.y);
  assert.ok(positions.get('working')!.y < positions.get('planned')!.y);
}

// Explicit prerequisites set the reading order even across task states.
const flow = [box('start'), box('left', undefined, ['start']), box('right', undefined, ['start']),
  box('finish', undefined, ['left', 'right'])];
flow[3].entry.updates = [{ stage: 'Verified', agent: 'test', at: 0, revision: 1, note: 'ok' }];
for (const w of [360, 1400]) {
  const points = await arrangeTree(flow, w, 700);
  for (const branch of ['left', 'right']) {
    assert.ok(points.get('start')!.y < points.get(branch)!.y);
    assert.ok(points.get(branch)!.y < points.get('finish')!.y);
  }
  if (w === 1400) assert.equal(points.get('left')!.y, points.get('right')!.y);
}

import { stageHeadings } from './headings';

tree[7].entry.dependencyIds = ['verified'];
tree[0].entry.dependencyIds = ['working'];
for (const [w, h] of [[1400, 700], [360, 700]]) {
  const positions = await arrangeTree(tree, w, h);
  const placed = tree.map(c => ({ ...c, position: positions.get(c.entry.item.id)! }));
  const { boxes, owner } = frames(placed);
  assert.equal(boxes.size, 2);
  const labels = () => [...stageHeadings(placed, boxes, owner).values()].map(h => h.label + ' · ' + h.count);
  assert.deepEqual(labels(), ['Verified · 1', 'Working · 1', 'Planned · 3']);
  assert.ok(placed[7].position.y + placed[7].height + 32 <= placed[0].position.y);
  const headings = [...stageHeadings(placed, boxes, owner).values()];
  assert.ok(headings.every(h => h.clearance >= 160 && h.span >= 264));
  // A manual move into another band must suppress both misleading labels.
  placed[7].position.y = placed[6].position.y;
  assert.deepEqual(labels(), ['Planned · 3']);
}

import { accommodate } from './groups';
const added = [box('p'), box('old','p'), box('new','p'), box('neighbor')];
added[1].position = { x: 20, y: 80 };
added[3].position = { x: 320, y: 0 };
const repaired = accommodate(added, false);
assert.equal(frames(repaired).boxes.get('p')?.count, 2);
assert.deepEqual(repaired[3].position, added[3].position);
assert.equal(added[2].entry.placement.position, null);
assert.ok(repaired[0].position.y > repaired[3].height);

for (const nested of [false, true]) {
  const cards = Array.from({ length: 13 }, (_, i) => box('wide' + i, nested ? 'frame' : undefined));
  const points = await arrangeTree(nested ? [box('frame'), ...cards] : cards, 3400, 600);
  const rows = new Map<number, number>();
  for (const { entry } of cards) {
    const { y } = points.get(entry.item.id)!;
    rows.set(y, (rows.get(y) ?? 0) + 1);
  }
  assert.equal(Math.max(...rows.values()), 10);
  assert.equal(rows.size, 2);
}

for (const [zoom, columns] of [[2, 2], [1, 4], [.5, 8]]) {
  const cards = Array.from({ length: 16 }, (_, i) => box('zoom' + i));
  const points = await arrangeTree(cards, 1280 / zoom, 600);
  const placed = cards.map(c => ({ ...c, position: points.get(c.entry.item.id)! }));
  const band = stageHeadings(placed, new Map(), new Map()).values().next().value!;
  assert.equal(band.span, columns * 320 - 56);
  assert.equal(band.height, Math.max(...placed.map(c => c.position.y + c.height)));
}

import { anchorCards } from './groups';
const pinned = [box('a'), { ...box('b'), position: { x: 320, y: 0 } }];
const afterAdd = anchorCards(pinned, [box('new'), box('a'), box('b')]);
assert.deepEqual(afterAdd.map(c => c.position), [{ x: 0, y: 204 }, ...pinned.map(c => c.position)]);
assert.deepEqual(anchorCards(afterAdd, [box('b')])[0].position, pinned[1].position);
const shifted = box('b');
shifted.entry.placement.position = { x: 900, y: 440 };
assert.deepEqual(anchorCards(pinned, [shifted])[0].position, shifted.entry.placement.position);
assert.deepEqual(anchorCards(pinned, [shifted], true)[0].position, pinned[1].position);
