import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { BoardTask } from '../../tools/ledger/board.ts';
import { unblocksOf, waitsFor } from './taskgraph.ts';

const LEDGER = 'github.com/chrfalch/ledger';
const on = (slug: string, repo: string | null = null, done = false) => ({ slug, repo, done });
const task = (slug: string, dependsOn: BoardTask['dependsOn'] = []) => ({ slug, dependsOn });
const slugs = (tasks: { slug: string }[]) => tasks.map((t) => t.slug);

describe('waitsFor', () => {
  test('lists what a task waits for directly, in Ledger order, leaving out a wait on itself', () => {
    const app = task('app', [on('lib', null, true), on('app'), on('far', LEDGER), on('app', LEDGER), on('core')]);
    assert.deepEqual(waitsFor(app), [on('lib', null, true), on('far', LEDGER), on('app', LEDGER), on('core')]);
  });

  test('a task that names nothing waits for nothing', () => {
    assert.deepEqual(waitsFor(task('app')), []);
  });
});

describe('unblocksOf', () => {
  const lib = task('lib', [on('lib')]);
  const tasks = [lib, task('zed', [on('lib')]), task('app', [on('core'), on('lib', null, true)]), task('far', [on('lib', LEDGER)]), task('top', [on('app')])];

  test('lists the tasks of this board that wait for this one directly, by slug, itself left out', () => {
    assert.deepEqual(slugs(unblocksOf(lib, tasks)), ['app', 'zed']);
  });

  test('a wait on a task of another repo with the same slug does not count', () => {
    assert.deepEqual(slugs(unblocksOf(task('far'), tasks)), []);
  });

  test('counts only direct waits, not those through another task', () => {
    assert.deepEqual(slugs(unblocksOf(task('core'), tasks)), ['app']);
    assert.deepEqual(slugs(unblocksOf(task('top'), tasks)), []);
  });
});
