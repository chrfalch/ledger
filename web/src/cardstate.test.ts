import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { BoardTask, TaskColumn } from '../../tools/ledger/board.ts';
import { cardState, stateCounts, stateShown, toggleState, waitState } from './cardstate.ts';

const task = (column: TaskColumn, dependsOn: BoardTask['dependsOn'] = [], status: string = column, children: BoardTask['children'] = []) => ({ slug: 'one', status, column, dependsOn, children });
const child = (status: string) => ({ slug: `kid-${status}`, status, repo: null });
const awaits = (slug: string, done = false) => ({ slug, repo: null, done });

describe('cardState', () => {
  test('a retired task is done, one in review is in review, one ready for review is ready for review, an active one is working, a parked one is parked', () => {
    assert.equal(cardState(task('retired')), 'done');
    assert.equal(cardState(task('review', [], 'active')), 'review');
    assert.equal(cardState(task('ready', [], 'active')), 'ready-for-review');
    assert.equal(cardState(task('active')), 'working');
    assert.equal(cardState(task('active', [], 'lost')), 'working');
    assert.equal(cardState(task('parked')), 'parked');
  });

  test('a backlog task is blocked while it waits for an unfinished task, else ready', () => {
    assert.equal(cardState(task('backlog')), 'ready');
    assert.equal(cardState(task('backlog', [awaits('lib', true)])), 'ready');
    assert.equal(cardState(task('backlog', [awaits('one')])), 'ready');
    assert.equal(cardState(task('backlog', [awaits('lib', true), awaits('app')])), 'blocked');
    assert.equal(cardState(task('backlog', [{ slug: 'far', repo: 'github.com/chrfalch/ledger', done: false }])), 'blocked');
  });

  test('a backlog parent is working once a child has started, as its graph band is, whatever it waits for', () => {
    assert.equal(cardState(task('backlog', [], 'backlog', [child('backlog'), child('active')])), 'working');
    assert.equal(cardState(task('backlog', [awaits('app')], 'backlog', [child('parked')])), 'working');
    assert.equal(cardState(task('backlog', [], 'backlog', [child('backlog')])), 'ready');
    assert.equal(cardState(task('backlog', [awaits('app')], 'backlog', [child('backlog')])), 'blocked');
  });

  test('only a backlog task is ever blocked', () => {
    for (const column of ['active', 'ready', 'review', 'parked', 'retired'] as const) assert.notEqual(cardState(task(column, [awaits('app')])), 'blocked', column);
  });
});

describe('stateCounts', () => {
  test('counts the tasks in each state, and done out of the total', () => {
    const tasks = [
      task('retired'),
      task('retired'),
      task('review', [], 'active'),
      task('ready', [], 'active'),
      task('ready', [], 'lost'),
      task('active'),
      task('parked'),
      task('backlog'),
      task('backlog', [awaits('app')]),
    ];
    assert.deepEqual(stateCounts(tasks), { done: 2, review: 1, 'ready-for-review': 2, working: 1, parked: 1, ready: 1, blocked: 1, total: 9 });
  });

  test('no tasks count nothing in every state', () => {
    assert.deepEqual(stateCounts([]), { done: 0, review: 0, 'ready-for-review': 0, working: 0, parked: 0, ready: 0, blocked: 0, total: 0 });
  });
});

describe('stateShown', () => {
  test('with no state ticked, shows every task', () => {
    for (const column of ['retired', 'active', 'backlog'] as const) assert.ok(stateShown(task(column), new Set()), column);
  });

  test('shows a task whose card state is ticked, and hides the rest', () => {
    const states = new Set(['ready', 'review'] as const);
    assert.ok(stateShown(task('backlog'), states));
    assert.ok(stateShown(task('review', [], 'active'), states));
    assert.ok(!stateShown(task('ready', [], 'active'), states), 'ready for review is not ready to start');
    assert.ok(!stateShown(task('backlog', [awaits('app')]), states));
    assert.ok(!stateShown(task('retired'), states));
  });
});

describe('toggleState', () => {
  test('ticks a state, and unticks it again', () => {
    const ticked = toggleState(new Set(['done']), 'ready');
    assert.deepEqual([...ticked], ['done', 'ready']);
    assert.deepEqual([...toggleState(ticked, 'done')], ['ready']);
  });
});

describe('waitState', () => {
  const board = [{ ...task('review', [], 'active'), slug: 'lib' }];

  test('a wait on a task of this board takes the state of its card', () => {
    assert.equal(waitState(awaits('lib'), board), 'review');
    assert.equal(waitState(awaits('lib', true), board), 'review');
  });

  test('a wait on a task elsewhere, or not on the board, is done when Ledger says so, else working, as its graph ghost is', () => {
    assert.equal(waitState({ slug: 'lib', repo: 'github.com/chrfalch/ledger', done: true }, board), 'done');
    assert.equal(waitState({ slug: 'lib', repo: 'github.com/chrfalch/ledger', done: false }, board), 'working');
    assert.equal(waitState(awaits('gone', true), board), 'done');
    assert.equal(waitState(awaits('gone'), board), 'working');
  });
});
