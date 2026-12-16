import assert from 'node:assert/strict';
import test from 'node:test';
import { advise } from './advice.js';

const now = 100000;
const a = { id: 'a', lastSeen: now, capabilities: ['codex.quota'], runningTasks: 0, subscriptionRemaining: 20 };
const b = { ...a, id: 'b', runningTasks: 1, subscriptionRemaining: 90 };

test('prefer lower load, then quota, and show equal choices independent of input order', () => {
  assert.deepEqual(advise([b, a], now).picks, ['a']);
  assert.deepEqual(advise([a, { ...b, runningTasks: 0 }], now).picks, ['b']);
  assert.deepEqual(advise([{ ...a, id: 'b' }, a], now).picks, ['a', 'b']);
});

test('missing evidence, empty quota and stale or future sightings cannot win', () => {
  for (const patch of [{ runningTasks: null }, { subscriptionRemaining: null }, { subscriptionRemaining: 0 },
    { capabilities: ['neon.completed.24h'] }, { lastSeen: now - 60001 }, { lastSeen: now + 1001 }]) {
    const excluded = { ...a, ...patch };
    assert.deepEqual(advise([excluded, b], now).picks, ['b']);
    assert.deepEqual(advise([excluded], now).picks, []);
    assert.ok(advise([excluded], now).rows[0].reason);
  }
  assert.deepEqual(advise([], now).picks, []);
  assert.deepEqual(advise([a], now + 60000).picks, ['a']);
});
