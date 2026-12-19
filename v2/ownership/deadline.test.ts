import assert from 'node:assert/strict';
import test from 'node:test';
import { extendDeadline, requireTime, startDeadline } from './deadline.js';

test('the UTC time box includes its start and excludes the exact deadline', () => {
  const box = startDeadline('100', '200');
  requireTime(box, 100);
  requireTime(box, 199);
  assert.throws(() => requireTime(box, 99), /clock/);
  assert.throws(() => requireTime(box, 200), /expired/);
  assert.throws(() => requireTime(box, 201), /expired/);
  for (const now of [NaN, Infinity, 150.1, Number.MAX_SAFE_INTEGER + 1, -0, '150' as never])
    assert.throws(() => requireTime(box, now), /clock/);
});

test('extension preserves the first execution time and cannot reuse approval or mutate history', () => {
  const first = startDeadline('0', '1');
  const second = extendDeadline(first, '2', 'approval-1');
  const third = extendDeadline(second, '3', 'approval-2');
  assert.equal(third.firstExecutionAt, 0);
  requireTime(third, 2);
  assert.throws(() => requireTime(second, 2), /expired/);
  assert.throws(() => extendDeadline(third, '4', 'approval-1'), /Duplicate/);
  for (const value of ['2', '3']) assert.throws(() => extendDeadline(third, value, 'next'), /increase/);
  for (const ref of ['', 'a b', 'x'.repeat(129), null as never])
    assert.throws(() => extendDeadline(first, '2', ref), /reference/);
  third.extensions[0].reference = 'changed';
  assert.deepEqual(second.extensions, [{ reference: 'approval-1', deadline: 2 }]);
  assert.deepEqual(first.extensions, []);
});

test('only canonical nonnegative safe integer timestamps are accepted', () => {
  const box = startDeadline('0', '1');
  for (const raw of ['', ' 2', '2\n', '02', '-0', '-1', '+2', '2.0', '2e3', '0x20', '9007199254740992', 2 as never]) {
    assert.throws(() => startDeadline(raw, '10000'));
    assert.throws(() => startDeadline('0', raw));
    assert.throws(() => extendDeadline(box, raw, 'next'));
  }
  assert.throws(() => startDeadline('1', '1'));
  assert.throws(() => startDeadline('2', '1'));
  requireTime(startDeadline('0', String(Number.MAX_SAFE_INTEGER)), Number.MAX_SAFE_INTEGER - 1);
});

test('malformed persisted histories cannot be resumed or extended', () => {
  const box = extendDeadline(extendDeadline(startDeadline('0', '10'), '20', 'a'), '30', 'b');
  for (const invalid of [
    { ...box, deadline: 40 },
    { ...box, firstExecutionAt: 25 },
    { ...box, extensions: [box.extensions[1], box.extensions[0]] },
    { ...box, extensions: [{ reference: 'b', deadline: 20 }, box.extensions[1]] },
    { ...box, extensions: null as never },
  ]) {
    assert.throws(() => requireTime(invalid, 26));
    assert.throws(() => extendDeadline(invalid, '50', 'c'));
  }
});
