import assert from 'node:assert/strict';
import test from 'node:test';
import { ago, notMerged } from './evidence-age.js';

test('ages use the largest sensible unit and never run backwards', () => {
  const minute = 60_000;
  for (const [age, text] of [[-5, 'less than a minute ago'], [minute - 1, 'less than a minute ago'], [6 * minute, '6 min ago'],
    [59 * minute, '59 min ago'], [60 * minute, '1 h ago'], [47 * 60 * minute, '47 h ago'], [72 * 60 * minute, '3 days ago']] as const)
    assert.equal(ago(1e12 - age, 1e12), text);
  assert.equal(notMerged(1e12 - 6 * minute, 1e12), 'Not merged at last check, 6 min ago');
});
