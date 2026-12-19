import assert from 'node:assert/strict';
import test from 'node:test';
import { rehearse } from './outcomes.js';

test('M1 distinguishes durable refusal, contention and pre-pickup release', () => {
  assert.match(rehearse('denied'), /refusal persisted/);
  assert.match(rehearse('claimed'), /deferred/);
  assert.match(rehearse('expired'), /pin released/);
});

test('M1 counts one recording across restart and holds inconclusive pickup', () => {
  for (const probe of ['pickup', 'restart', 'lost'] as const) {
    assert.match(rehearse(probe), /one synthetic arrival/);
  }
  assert.match(rehearse('unknown'), /uncertain with pin held/);
});
