import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { childColumn, columnOfStatus, COLUMNS, columnShown, isColumn, toggleColumn } from './statusfilter.ts';

describe('COLUMNS', () => {
  test('reads left to right as a task moves, with Ready for review, then In review, after Active', () => {
    assert.deepEqual(COLUMNS, ['backlog', 'active', 'ready', 'review', 'parked', 'retired']);
    assert.equal(isColumn('ready'), true);
    assert.equal(isColumn('review'), true);
  });
});

describe('columnShown', () => {
  test('an empty filter shows every column', () => {
    for (const column of ['backlog', 'active', 'parked', 'retired'] as const) assert.equal(columnShown(column, new Set()), true);
  });

  test('a filter shows only its columns', () => {
    const filter = new Set(['backlog', 'parked'] as const);
    assert.equal(columnShown('backlog', filter), true);
    assert.equal(columnShown('parked', filter), true);
    assert.equal(columnShown('active', filter), false);
    assert.equal(columnShown('retired', filter), false);
  });
});

describe('toggleColumn', () => {
  test('adds a column that is off and removes one that is on, leaving the filter as it was', () => {
    const filter = new Set(['active'] as const);
    assert.deepEqual([...toggleColumn(filter, 'parked')], ['active', 'parked']);
    assert.deepEqual([...toggleColumn(filter, 'active')], []);
    assert.deepEqual([...filter], ['active']);
  });
});

describe('columnOfStatus', () => {
  test('files a task marked done in Done, as the board does, and a lost or waiting one in Active', () => {
    assert.equal(columnOfStatus('done'), 'retired');
    assert.equal(columnOfStatus('retired'), 'retired');
    assert.equal(columnOfStatus('lost'), 'active');
    assert.equal(columnOfStatus('waiting'), 'active');
  });
});

describe('childColumn', () => {
  const board = [
    { slug: 'kid', column: 'review' as const },
    { slug: 'sibling', column: 'ready' as const },
  ];

  test('a child of this repo takes its own column from the board, so Ready for review and In review show', () => {
    assert.equal(childColumn({ slug: 'kid', status: 'active', repo: null }, board), 'review');
    assert.equal(childColumn({ slug: 'sibling', status: 'active', repo: null }, board), 'ready');
  });

  test('a child of another repo, or one not on the board, falls back to its status', () => {
    assert.equal(childColumn({ slug: 'kid', status: 'active', repo: 'elsewhere' }, board), 'active');
    assert.equal(childColumn({ slug: 'gone', status: 'parked', repo: null }, board), 'parked');
  });

  test('a child marked done is in Done, on the board or not, so that a progress bar does not count it as active', () => {
    assert.equal(childColumn({ slug: 'gone', status: 'done', repo: null }, board), 'retired');
    assert.equal(childColumn({ slug: 'far', status: 'done', repo: 'elsewhere' }, board), 'retired');
  });
});
