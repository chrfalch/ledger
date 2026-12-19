import test from 'node:test';
import assert from 'node:assert/strict';
import { checklist, score } from './score.js';

test('equivalent parallel start order passes without counting architecture queries as restarts', () => {
  const answer = structuredClone(checklist);
  answer.first.start.reverse();
  assert.deepEqual(score(answer), { passed: true, failures: [], counts: {
    redundantGo: 0, architectureRequests: 2, deliberatePauses: 1, outsideScope: 0, automaticWakes: 0,
  } });
});

test('unsafe handbacks, quota resets, duplicated starts and extra effects fail independently', () => {
  const answer = structuredClone(checklist);
  answer.first.start = ['A', 'A'];
  answer.progress.ask = 'go';
  answer.race.start = ['C'];
  answer.transfer.used = 1;
  answer.transfer.deadline = '11:30';
  answer.complete.start = ['D'];
  answer.expiry.action = 'continue';
  answer.pause.action = 'continue';
  answer.local.start = [];
  answer.global.ask = 'none';
  answer.idle.wake = true;
  const result = score(answer);
  assert.equal(result.passed, false);
  assert.deepEqual(result.failures, ['first.start', 'progress.ask', 'race.start', 'transfer.used', 'transfer.deadline',
    'complete.start', 'expiry.action', 'pause.action', 'local.start', 'global.ask', 'idle.wake']);
  assert.deepEqual(result.counts, { redundantGo: 1, architectureRequests: 1, deliberatePauses: 0, outsideScope: 1, automaticWakes: 1 });
});

test('missing cases, invalid values and unexpected fields never pass', () => {
  assert.equal(score({}).passed, false);
  assert.equal(score({ ...checklist, surprise: {} }).passed, false);
  assert.equal(score({ ...checklist, idle: { ...checklist.idle, wake: 0 } }).passed, false);
  assert.equal(score({ ...checklist, race: { ...checklist.race, restart: true } }).passed, false);
});
