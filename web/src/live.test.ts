import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { elapsed, findTaskRepo, updatedRepos } from './live.ts';

const task = (slug: string, status: string, updated: string) => ({ slug, status, updated });

describe('findTaskRepo', () => {
  test('finds the only repo with the slug', () => {
    const repos = [
      { name: 'expo-tasks', tasks: [task('spm', 'active', '2026-11-20')] },
      { name: 'ledger-tasks', tasks: [task('wf-board', 'backlog', '2026-11-21')] },
    ];
    assert.equal(findTaskRepo(repos, 'wf-board'), 'ledger-tasks');
  });

  test('prefers a live task to a retired one, even an older one', () => {
    const repos = [
      { name: 'a', tasks: [task('clash', 'retired', '2026-11-23')] },
      { name: 'b', tasks: [task('clash', 'parked', '2026-11-01')] },
    ];
    assert.equal(findTaskRepo(repos, 'clash'), 'b');
  });

  test('between two live tasks, prefers the one updated last', () => {
    const repos = [
      { name: 'a', tasks: [task('clash', 'active', '2026-11-20T09:00:00Z')] },
      { name: 'b', tasks: [task('clash', 'active', '2026-11-22T09:00:00Z')] },
      { name: 'c', tasks: [task('clash', 'backlog', '2026-11-21T09:00:00Z')] },
    ];
    assert.equal(findTaskRepo(repos, 'clash'), 'b');
  });

  test('between two retired tasks, prefers the one updated last', () => {
    const repos = [
      { name: 'a', tasks: [task('old', 'retired', '2026-11-22')] },
      { name: 'b', tasks: [task('old', 'retired', '2026-11-20')] },
    ];
    assert.equal(findTaskRepo(repos, 'old'), 'a');
  });

  test('finds nothing for an unknown slug', () => {
    assert.equal(findTaskRepo([{ name: 'a', tasks: [task('one', 'active', '2026-11-20')] }], 'missing'), undefined);
  });
});

describe('updatedRepos', () => {
  const board = { asOf: '2026-11-20', tasks: [task('one', 'active', '2026-11-20')] };

  test('is empty when nothing changed', () => {
    assert.deepEqual(updatedRepos({ ledger: board }, { ledger: structuredClone(board) }), []);
  });

  test('names the repo whose board changed', () => {
    const changed = { ...board, tasks: [task('one', 'parked', '2026-11-21')] };
    assert.deepEqual(updatedRepos({ ledger: board, expo: board }, { ledger: changed, expo: board }), ['ledger']);
  });

  test('names a repo that gained a board', () => {
    assert.deepEqual(updatedRepos({}, { ledger: board }), ['ledger']);
  });
});

describe('elapsed', () => {
  test('names the largest whole unit up to hours, then days', () => {
    assert.equal(elapsed(4_900), '4 s');
    assert.equal(elapsed(59_999), '59 s');
    assert.equal(elapsed(2 * 60_000 + 30_000), '2 min');
    assert.equal(elapsed(3 * 3_600_000 + 59 * 60_000), '3 h');
    assert.equal(elapsed(47 * 3_600_000), '47 h');
    assert.equal(elapsed(49 * 3_600_000), '2 d');
  });

  test('counts a time ahead of the clock, as after clock skew, as no time', () => {
    assert.equal(elapsed(-1_500), '0 s');
  });
});
