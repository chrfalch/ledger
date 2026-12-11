import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { BoardTask, TaskColumn } from '../../tools/ledger/board.ts';
import { nextUp, type NextUpTask } from './nextup.ts';
import { taskGraph } from './taskgraph.ts';

interface Spec {
  column?: TaskColumn;
  status?: string;
  waitsFor?: string[];
  children?: BoardTask['children'];
  updated?: string;
}

function task(slug: string, { column = 'backlog', status = column, waitsFor = [], children = [], updated = '2026-11-01T10:00:00Z' }: Spec = {}) {
  return {
    slug,
    title: '',
    column,
    status,
    children,
    updated,
    dependsOn: waitsFor.map((s) => ({ slug: s, repo: null, done: false })),
    parent: null,
    pastLimit: false,
  };
}

const slugs = (tasks: readonly NextUpTask[]) => tasks.map((t) => t.slug);
const ready = (tasks: ReturnType<typeof task>[]) => nextUp(tasks).ready.map(({ task, unblocks }) => `${task.slug} ${unblocks}`);

describe('nextUp', () => {
  test('groups ready, in review, ready for review and working tasks, and leaves out parked, blocked and done ones', () => {
    const queue = nextUp([
      task('fresh'),
      task('waiting', { waitsFor: ['fresh'] }),
      task('pr', { column: 'review', status: 'active' }),
      task('opened', { column: 'ready', status: 'active' }),
      task('busy', { column: 'active' }),
      task('epic', { children: [{ slug: 'kid', status: 'active', repo: null }] }),
      task('kid', { column: 'active' }),
      task('aside', { column: 'parked' }),
      task('shipped', { column: 'retired' }),
    ]);
    assert.deepEqual(
      queue.ready.map((r) => r.task.slug),
      ['fresh'],
    );
    assert.deepEqual(slugs(queue.review), ['pr']);
    assert.deepEqual(slugs(queue.readyForReview), ['opened']);
    assert.deepEqual(slugs(queue.working), ['busy', 'epic', 'kid']);
  });

  test('a parent whose children are all done waits on the operator, as ready to close, in its own group', () => {
    const queue = nextUp([
      task('epic', { children: [{ slug: 'kid', status: 'done', repo: null }, { slug: 'old', status: 'retired', repo: null }] }),
      task('kid', { column: 'active', status: 'done' }),
    ]);
    assert.deepEqual(slugs(queue.readyToClose), ['epic']);
    assert.deepEqual([queue.ready, queue.review, queue.readyForReview, queue.working], [[], [], [], []]);
  });

  test('ready to close tasks come newest update first, then by slug', () => {
    const finished = { children: [{ slug: 'kid', status: 'done', repo: null }] };
    const queue = nextUp([
      task('b-epic', { ...finished, updated: '2026-11-20T09:00:00Z' }),
      task('a-epic', { ...finished, updated: '2026-11-20T09:00:00Z' }),
      task('new-epic', { ...finished, updated: '2026-11-29T09:00:00Z' }),
    ]);
    assert.deepEqual(slugs(queue.readyToClose), ['new-epic', 'a-epic', 'b-epic']);
  });

  test('nothing to do gives five empty groups', () => {
    const empty = { ready: [], review: [], readyForReview: [], readyToClose: [], working: [] };
    assert.deepEqual(nextUp([]), empty);
    assert.deepEqual(nextUp([task('shipped', { column: 'retired' }), task('aside', { column: 'parked' })]), empty);
  });

  test('ready tasks come by how many unfinished tasks wait for them, directly or through others, most first, then by slug', () => {
    const tasks = [
      task('zeta'),
      task('alpha'),
      task('base'),
      task('lib'),
      task('left', { waitsFor: ['base'] }),
      task('right', { waitsFor: ['base', 'lib'] }),
      task('top', { waitsFor: ['left', 'right'] }),
    ];
    assert.deepEqual(ready(tasks), ['base 3', 'lib 2', 'alpha 0', 'zeta 0']);
  });

  test('a done task waiting is not counted, nor is the count carried through it', () => {
    const tasks = [task('lib'), task('shipped', { column: 'retired', waitsFor: ['lib'] }), task('app', { waitsFor: ['shipped'] }), task('cli', { column: 'active', waitsFor: ['lib'] })];
    assert.deepEqual(ready(tasks), ['lib 1']);
  });

  test('a cycle is counted once round', () => {
    const tasks = [task('root'), task('a', { waitsFor: ['root', 'b'] }), task('b', { waitsFor: ['a'] })];
    assert.deepEqual(ready(tasks), ['root 2']);
  });

  test("a ready task's count is the graph's, when the graph shows every counted task", () => {
    const tasks = [task('base'), task('lib'), task('left', { waitsFor: ['base'] }), task('right', { waitsFor: ['base', 'lib'] }), task('top', { column: 'active', waitsFor: ['left', 'right'] })];
    const graph = taskGraph(tasks, { status: new Set(), labels: new Set(), onlyParent: undefined });
    const graphCount = (slug: string) => graph.nodes.find((n) => n.id === slug)?.data.unblocks;
    for (const { task: t, unblocks } of nextUp(tasks).ready) assert.equal(unblocks, graphCount(t.slug), t.slug);
  });

  test('in review, ready for review and working tasks come newest update first, then by slug', () => {
    const queue = nextUp([
      task('old-pr', { column: 'review', updated: '2026-11-02T09:00:00Z' }),
      task('new-pr', { column: 'review', updated: '2026-11-30T09:00:00Z' }),
      task('b-opened', { column: 'ready', updated: '2026-11-25T09:00:00Z' }),
      task('a-opened', { column: 'ready', updated: '2026-11-25T09:00:00Z' }),
      task('fresh-opened', { column: 'ready', updated: '2026-11-28T09:00:00Z' }),
      task('b-busy', { column: 'active', updated: '2026-11-20T09:00:00Z' }),
      task('a-busy', { column: 'active', updated: '2026-11-20T09:00:00Z' }),
      task('stale', { column: 'active', updated: '2026-10-01T09:00:00Z' }),
      task('hot', { column: 'active', updated: '2026-11-29T09:00:00Z' }),
    ]);
    assert.deepEqual(slugs(queue.review), ['new-pr', 'old-pr']);
    assert.deepEqual(slugs(queue.readyForReview), ['fresh-opened', 'a-opened', 'b-opened']);
    assert.deepEqual(slugs(queue.working), ['hot', 'a-busy', 'b-busy', 'stale']);
  });

  test('keeps the tasks it is given, so a row can show its PR', () => {
    const pr = { ...task('pr', { column: 'review' }), pr: { number: 11, state: 'OPEN', url: 'https://github.com/o/r/pull/11', repo: null } };
    assert.equal(nextUp([pr]).review[0], pr);
  });
});
