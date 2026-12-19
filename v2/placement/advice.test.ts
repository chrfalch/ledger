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

test('check all task requirements before comparing load and quota', () => {
  const required = ['repo.org.app', 'runtime.node26', 'tool.xcode'];
  const matched = { ...b, capabilities: [...b.capabilities, ...required] };
  const result = advise([a, matched], now, required);
  assert.deepEqual(result.picks, ['b']);
  assert.equal(result.rows[0].reason, 'Unverified: org/app, Node 26, Xcode');
  for (const missing of required) {
    const partial = { ...matched, capabilities: matched.capabilities.filter(c => c !== missing) };
    assert.deepEqual(advise([partial], now, required).picks, []);
  }
});
