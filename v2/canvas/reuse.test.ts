import assert from 'node:assert/strict';
import test from 'node:test';
import { reuse, same } from './reuse.js';

const card = (id: string, title = id, open = noop) => ({ id, position: { x: 0, y: 0 },
  data: { title, rows: [{ rowId: 'r', completed: false }], titles: new Map([['a', 'A']]), active: new Set(['w']), open } });
function noop() {}

test('equal data is the same, any difference is not', () => {
  assert.ok(same(card('a'), card('a')));
  assert.ok(!same(card('a'), card('a', 'New title')));
  assert.ok(!same(card('a'), card('a', 'a', () => {})), 'Never keep an old callback');
  assert.ok(!same({ a: undefined }, { b: undefined }));
  assert.ok(!same({ a: 1 }, { a: 1, b: undefined }));
  assert.ok(!same([], {}));
  assert.ok(!same(null, {}));
  assert.ok(!same([1, 2], [2, 1]));
  assert.ok(!same(new Map([['a', 1]]), new Map([['a', 2]])));
  assert.ok(!same(new Set(['a']), new Set(['b'])));
});

test('only a changed card gets a new object', () => {
  const old = [card('a'), card('b'), card('c')];
  const next = reuse(old, [card('a'), card('b', 'New title'), card('c')]);
  assert.equal(next[0], old[0]);
  assert.equal(next[1].data.title, 'New title');
  assert.equal(next[2], old[2]);
  assert.equal(reuse(old, [card('a'), card('b'), card('c')]), old, 'Nothing changed, so the list is the same too');
});

test('a moved, added or removed card gives a new list in the new order', () => {
  const old = [card('a'), card('b')];
  assert.deepEqual(reuse(old, [card('b'), card('a')]).map(c => c.id), ['b', 'a']);
  assert.deepEqual(reuse(old, [card('a')]), [old[0]]);
  assert.deepEqual(reuse(old, [card('a'), card('b'), card('c')]).map(c => c.id), ['a', 'b', 'c']);
  assert.notEqual(reuse(old, [{ ...card('a'), position: { x: 0, y: 9 } }, card('b')])[0], old[0]);
});

test('the switch gives every new object back', () => {
  const old = [card('a')], next = [card('a')];
  assert.equal(reuse(old, next, false), next);
});
