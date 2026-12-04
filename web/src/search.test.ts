import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { searchCount, searchMark, searchMatch } from './search.ts';

const task = { slug: 'task-search', title: 'Find a task on the Board', labels: ['sdk-59', 'iOS'], branch: 'feature/quick-find' };

describe('searchMatch', () => {
  test('finds a word in the slug, the title, a label or the branch', () => {
    for (const query of ['search', 'board', 'sdk', 'quick-find']) assert.equal(searchMatch(task, query), true, query);
  });

  test('ignores case in the query and in the task', () => {
    for (const query of ['TASK-SEARCH', 'find A', 'ios', 'Feature/']) assert.equal(searchMatch(task, query), true, query);
  });

  test('needs every word, each in any field', () => {
    assert.equal(searchMatch(task, 'ios quick board'), true);
    assert.equal(searchMatch(task, 'ios android'), false);
  });

  test('splits on any run of whitespace', () => assert.equal(searchMatch(task, '  ios \t\n quick  '), true));

  test('does not join two fields into one word', () => assert.equal(searchMatch(task, 'searchfind'), false));

  test('misses a word no field holds', () => assert.equal(searchMatch(task, 'android'), false));

  test('an empty or blank query matches everything', () => {
    for (const query of ['', '   ', '\t']) assert.equal(searchMatch(task, query), true, JSON.stringify(query));
  });

  test('a task with only a slug, no title, labels or branch, is searched on its slug', () => {
    assert.equal(searchMatch({ slug: 'lonely' }, 'lone'), true);
    assert.equal(searchMatch({ slug: 'lonely', title: '', branch: null }, 'board'), false);
  });
});

describe('searchMark', () => {
  test('marks a task the query finds as found, and any other as dimmed', () => {
    assert.equal(searchMark(task, 'board'), 'found');
    assert.equal(searchMark(task, 'android'), 'dimmed');
  });

  test('marks nothing while the query is empty or blank', () => {
    for (const query of ['', '  ']) assert.equal(searchMark(task, query), undefined, JSON.stringify(query));
  });
});

describe('searchCount', () => {
  const shown = [task, { slug: 'graph-health', title: 'Problems chip' }, { slug: 'steady-layout', branch: 'feature/quick-layout' }];

  test('counts the shown tasks the search finds, out of all shown', () => {
    assert.deepEqual(searchCount(shown, 'quick'), { found: 2, total: 3 });
    assert.deepEqual(searchCount(shown, 'nothing-like-this'), { found: 0, total: 3 });
  });

  test('finds every shown task while the query is blank', () => {
    assert.deepEqual(searchCount(shown, ' '), { found: 3, total: 3 });
  });
});
