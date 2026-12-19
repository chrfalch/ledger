import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rank, type Job } from './rank.js';

function job(operation: string, terms: Partial<Job> = {}): Job {
  return { operation, priority: 0, deadline: 100, dependsOn: [], ...terms };
}

test('ranking preserves registration ties, dependencies and overdue jobs without changing the queue', () => {
  const jobs = Object.freeze([
    job('z'),
    job('a', { priority: 5, priorityUntil: 10 }),
    job('b', { priority: 2, dependsOn: ['z'], deadline: 1 }),
    job('c', { priority: -1 }),
  ]);
  const original = structuredClone(jobs);
  assert.deepEqual(rank(jobs, 9).map(j => j.operation), ['a', 'b', 'z', 'c']);
  assert.deepEqual(rank(jobs, 10).map(j => j.operation), ['b', 'z', 'a', 'c']);
  assert.deepEqual(jobs, original);
});

test('validates the entire dependency graph including disconnected cycles', () => {
  const a = job('a', { dependsOn: ['b'] });
  assert.deepEqual(rank([a, job('b')], 0), [a, job('b')]);
  assert.throws(() => rank([a, a], 0), /Duplicate/);
  assert.throws(() => rank([a], 0), /Unknown/);
  assert.throws(() => rank([job('x'), a, job('b', { dependsOn: ['a'] })], 0), /cycle/);
  assert.throws(() => rank([job('b', { dependsOn: ['b'] })], 0), /cycle/);
});

test('rejects blank operations and invalid integer terms', () => {
  assert.throws(() => rank([job(' ')], 0), /operation/);
  assert.throws(() => rank([], NaN), /time/);
  for (const terms of [{ priority: 1.5 }, { priorityUntil: Infinity }, { deadline: Number.MAX_SAFE_INTEGER + 1 }]) {
    assert.throws(() => rank([job('a', terms)], 0), /terms/);
  }
});
