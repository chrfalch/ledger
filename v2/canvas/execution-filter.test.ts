import assert from 'node:assert/strict';
import test from 'node:test';
import { filterExecution } from './execution-filter.js';

const events = Object.freeze(
  ['worker', 'parent', 'other', 'operator', 'worker', 'ledger'].map(
    (source, id) => Object.freeze({ source, id }),
  ),
);

test('all includes unknown sources in original order', () => {
  const result = filterExecution(events, 'all');
  assert.equal(result.length, events.length);
  events.forEach((event, i) => assert.equal(result[i], event));
});

test('known sources preserve order and object identity', () => {
  const expected = { parent: [1], worker: [0, 4], operator: [3], ledger: [5] };
  for (const [source, ids] of Object.entries(expected)) {
    const result = filterExecution(events, source);
    assert.deepEqual(result.map(event => event.id), ids);
    ids.forEach((id, i) => assert.equal(result[i], events[id]));
  }
});

test('unknown selections are empty even when an event matches', () => {
  for (const source of ['other', 'Worker', 'worker ', '', 'ALL']) {
    assert.deepEqual(filterExecution(events, source), []);
  }
});
