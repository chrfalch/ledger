import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { TaskColumn } from '../../tools/ledger/board.ts';
import { boardLabels, countedTasks, knownLabels, labelShown, labelTextColour, taskShown, toggleLabel, viewTasks } from './labelfilter.ts';

describe('labelShown', () => {
  test('an empty filter shows every task, labelled or not', () => {
    assert.equal(labelShown({ labels: ['ios'] }, new Set()), true);
    assert.equal(labelShown({}, new Set()), true);
  });

  test('a filter shows a task that carries any of its labels', () => {
    const filter = new Set(['ios', 'sdk-59']);
    assert.equal(labelShown({ labels: ['android', 'sdk-59'] }, filter), true);
    assert.equal(labelShown({ labels: ['android'] }, filter), false);
    assert.equal(labelShown({}, filter), false);
  });
});

describe('toggleLabel', () => {
  test('adds a label that is off and removes one that is on, leaving the filter as it was', () => {
    const filter = new Set(['ios']);
    assert.deepEqual([...toggleLabel(filter, 'sdk-59')], ['ios', 'sdk-59']);
    assert.deepEqual([...toggleLabel(filter, 'ios')], []);
    assert.deepEqual([...filter], ['ios']);
  });
});

describe('taskShown', () => {
  const task = { column: 'active' as const, labels: ['ios'] };

  test('with neither filter, shows every task', () => assert.equal(taskShown(task, new Set(), new Set()), true));

  test('a task must pass both the status filter and the label filter', () => {
    assert.equal(taskShown(task, new Set(['active']), new Set(['ios'])), true);
    assert.equal(taskShown(task, new Set(['parked']), new Set(['ios'])), false);
    assert.equal(taskShown(task, new Set(['active']), new Set(['android'])), false);
  });

  test('each filter alone applies on its own', () => {
    assert.equal(taskShown(task, new Set(['parked']), new Set()), false);
    assert.equal(taskShown(task, new Set(), new Set(['android'])), false);
  });
});

describe('boardLabels', () => {
  test('lists every label the tasks carry once, sorted', () => {
    assert.deepEqual(boardLabels([{ labels: ['sdk-59', 'ios'] }, {}, { labels: ['ios', 'android'] }]), ['android', 'ios', 'sdk-59']);
  });
});

describe('knownLabels', () => {
  const tasks = [{ labels: ['ios'] }, { labels: ['sdk-59'] }];

  test('drops labels no task carries', () => assert.deepEqual([...knownLabels(new Set(['ios', 'gone']), tasks)], ['ios']));

  test('gives back the filter itself when every label is known, so views that memoise on it keep it', () => {
    const filter = new Set(['sdk-59', 'ios']);
    assert.equal(knownLabels(filter, tasks), filter);
  });
});

describe('viewTasks', () => {
  const task = (slug: string, { parent, pastLimit = false, labels }: { parent?: string; pastLimit?: boolean; labels?: string[] } = {}) => ({
    slug,
    parent: parent ? { slug: parent, elsewhere: false, repo: null } : null,
    pastLimit,
    ...(labels && { labels }),
  });
  const tasks = [task('epic', { labels: ['ios'] }), task('kid', { parent: 'epic' }), task('old-kid', { parent: 'epic', pastLimit: true, labels: ['old'] }), task('other')];
  const slugs = (shown: { slug: string }[]) => shown.map((t) => t.slug);

  test('the board leaves out retired children past the limit', () => {
    assert.deepEqual(slugs(viewTasks(tasks, 'board', undefined)), ['epic', 'kid', 'other']);
  });

  test('"Only <slug> and its children" shows the parent and every child, those past the limit too', () => {
    assert.deepEqual(slugs(viewTasks(tasks, 'board', 'epic')), ['epic', 'kid', 'old-kid']);
  });

  test('"Only <slug> and its children" also shows the children of a child that is a parent, at any depth', () => {
    const nested = [...tasks, task('grandkid', { parent: 'kid' }), task('old-great', { parent: 'grandkid', pastLimit: true }), task('stranger', { parent: 'other' })];
    assert.deepEqual(slugs(viewTasks(nested, 'board', 'epic')), ['epic', 'kid', 'old-kid', 'grandkid', 'old-great']);
  });

  test('"Only <slug> and its children" leaves out a task whose parent of the same slug is in another repo', () => {
    const away = { ...task('visitor'), parent: { slug: 'kid', elsewhere: true, repo: 'github.com/acme/api' } };
    assert.deepEqual(slugs(viewTasks([...tasks, away], 'board', 'epic')), ['epic', 'kid', 'old-kid']);
  });

  test('"Only <slug> and its children" ends on a parent loop', () => {
    const loop = [task('a', { parent: 'b' }), task('b', { parent: 'a' }), task('c', { parent: 'b' })];
    assert.deepEqual(slugs(viewTasks(loop, 'board', 'a')), ['a', 'b', 'c']);
  });

  test('the tree shows every task, whatever the parent focus', () => {
    assert.deepEqual(slugs(viewTasks(tasks, 'tree', 'epic')), ['epic', 'kid', 'old-kid', 'other']);
  });

  test('a label only a hidden task carries is neither offered nor kept on the board', () => {
    assert.deepEqual(boardLabels(viewTasks(tasks, 'board', undefined)), ['ios']);
    assert.deepEqual([...knownLabels(new Set(['old', 'ios']), viewTasks(tasks, 'board', undefined))], ['ios']);
    assert.deepEqual([...knownLabels(new Set(['old']), viewTasks(tasks, 'board', 'epic'))], ['old']);
  });
});

describe('countedTasks', () => {
  const task = (slug: string, column: TaskColumn, { parent, pastLimit = false, labels }: { parent?: string; pastLimit?: boolean; labels?: string[] } = {}) => ({
    slug,
    column,
    parent: parent ? { slug: parent, elsewhere: false, repo: null } : null,
    pastLimit,
    ...(labels && { labels }),
  });
  const tasks = [
    task('epic', 'active', { labels: ['ios'] }),
    task('kid', 'backlog', { parent: 'epic', labels: ['ios'] }),
    task('old-kid', 'retired', { parent: 'epic', pastLimit: true, labels: ['ios'] }),
    task('web', 'review', { labels: ['web'] }),
    task('site', 'ready', { labels: ['web'] }),
    task('plain', 'parked'),
  ];
  const slugs = (shown: { slug: string }[]) => shown.map((t) => t.slug);

  test('counts every column the board can show, whatever columns are ticked', () => {
    assert.deepEqual(slugs(countedTasks(tasks, undefined, new Set())), ['epic', 'kid', 'web', 'site', 'plain']);
  });

  test('counts only the tasks with a ticked label', () => {
    assert.deepEqual(slugs(countedTasks(tasks, undefined, new Set(['ios']))), ['epic', 'kid']);
  });

  test('"Only <slug> and its children" counts the parent and every child, those past the limit too', () => {
    assert.deepEqual(slugs(countedTasks(tasks, 'epic', new Set())), ['epic', 'kid', 'old-kid']);
    assert.deepEqual(slugs(countedTasks(tasks, 'epic', new Set(['web']))), []);
  });
});

describe('labelTextColour', () => {
  test('black on a light colour, white on a dark one', () => {
    assert.equal(labelTextColour('#ffffff'), '#000000');
    assert.equal(labelTextColour('#fef3c7'), '#000000');
    assert.equal(labelTextColour('#000000'), '#ffffff');
    assert.equal(labelTextColour('#1d4ed8'), '#ffffff');
  });

  test('picks the text with the higher contrast, by relative luminance', () => {
    // #4a90d9 has luminance 0.26: 6.3:1 against black, 3.3:1 against white.
    assert.equal(labelTextColour('#4a90d9'), '#000000');
    assert.equal(labelTextColour('#00ff00'), '#000000');
    assert.equal(labelTextColour('#ff0000'), '#000000');
    assert.equal(labelTextColour('#0000ff'), '#ffffff');
  });

  test('reads upper-case hex', () => assert.equal(labelTextColour('#1D4ED8'), '#ffffff'));
});
