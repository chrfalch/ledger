import { requirements } from '../core/requirements.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { advise, whoCanRun } from './advice.js';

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

test('active Xcode versions compare numerically and unknowns cannot satisfy a version', () => {
  function matches(required: string, ...caps: string[]) {
    const host = { ...a, capabilities: [...a.capabilities, ...caps] };
    return advise([host], now, requirements([required])).picks.length === 1;
  }
  const minimum = 'tool.xcode>=27.3';
  const exact = 'tool.xcode=27.3';
  for (const label of ['tool.xcode.27.3', 'tool.xcode.27.3.0']) {
    assert.ok(matches(exact, label));
    assert.ok(matches(minimum, label));
  }
  for (const label of ['tool.xcode.27.3.1', 'tool.xcode.27.10', 'tool.xcode.28']) {
    assert.ok(matches(minimum, label));
    assert.ok(!matches(exact, label));
  }
  for (const label of ['tool.xcode', 'tool.xcode.27.2.9', 'tool.xcode.27.3beta', 'tool.xcode.26.10']) {
    assert.ok(!matches(minimum, label));
    assert.ok(!matches(exact, label));
  }
  assert.ok(!matches(minimum, 'tool.xcode.27.3', 'tool.xcode.27.2'));
  assert.ok(matches('tool.xcode', 'tool.xcode.27.3'));
  for (const bad of ['>=', '>=27.03', '>27.3', '>=27.3.1.1', '=0', '27.3', '=27.3 beta'])
    assert.throws(() => requirements(['tool.xcode' + bad]), /Invalid task requirement/);
  assert.throws(() => requirements(['tool.xcode', minimum]), /Duplicate/);
});

test('who can run a task is only said for a fresh report', () => {
  const node = ['runtime.node26', 'tool.xcode.27.4'];
  const needs = ['runtime.node26', 'tool.xcode>=27.3'];
  const old = now - 61_000;
  const say = (...machines: typeof a[]) => whoCanRun(machines, now, needs);
  assert.match(say(), /does not know which ones/);
  assert.equal(say(a, { ...b, capabilities: node }), 'b can run it.');
  assert.equal(say({ ...b, capabilities: node }, { ...a, capabilities: node }), 'a and b can run it.');
  assert.equal(say(a, { ...b, capabilities: node, lastSeen: old }), 'No machine that reported just now has all of this. b could when it last reported.');
  assert.equal(say({ ...a, capabilities: node, lastSeen: old }, { ...b, capabilities: node, lastSeen: now + 5000 }),
    'No machine has reported lately, so Ledger does not know who can run it now. a and b could when they last reported.');
});
