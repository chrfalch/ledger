import assert from 'node:assert/strict';
import test from 'node:test';
import { ago, exactTime, notMerged } from './evidence-age.js';

test('ages use the largest sensible unit and never run backwards', () => {
  const minute = 60_000;
  for (const [age, text] of [[-5, 'just now'], [-4 * minute, 'just now'], [minute - 1, 'just now'], [minute, '1 min ago'], [6 * minute, '6 min ago'],
    [59 * minute, '59 min ago'], [60 * minute, '1 h ago'], [48 * 60 * minute - 1, '47 h ago'], [48 * 60 * minute, '2 days ago'], [72 * 60 * minute, '3 days ago']] as const)
    assert.equal(ago(1e12 - age, 1e12), text);
  assert.equal(ago(1e12 + 60 * minute, 1e12), exactTime(1e12 + 60 * minute), 'A later time is not an age');
  assert.equal(exactTime(new Date(2026, 11, 23, 21, 36, 5).getTime()), 'Wed 23 Dec 2026, 21:36:05');
  assert.equal(notMerged(1e12 - 6 * minute, 1e12), 'Not merged at last check, 6 min ago');
});
