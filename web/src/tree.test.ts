import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { BoardTask, TaskColumn } from '../../tools/ledger/board.ts';
import { taskTree, type TreeEntry, type TreeTask } from './tree.ts';

interface Spec {
  column?: TaskColumn;
  updated?: string;
  parent?: string | NonNullable<BoardTask['parent']>;
  children?: BoardTask['children'];
  labels?: string[];
}

function task(slug: string, { column = 'active', updated = '2026-11-01', parent, children = [], labels }: Spec = {}): TreeTask {
  return {
    slug,
    status: column,
    column,
    updated,
    parent: typeof parent === 'string' ? { slug: parent, elsewhere: false, repo: null } : (parent ?? null),
    children,
    ...(labels && { labels }),
  };
}

const child = (slug: string, status = 'active', repo: string | null = null) => ({ slug, status, repo });

/** One line per entry, indented two spaces a level; a child with no card here shows its repo, a context row says so. */
function outline(entries: TreeEntry<TreeTask>[], depth = 0): string[] {
  return entries.flatMap((e) =>
    e.kind === 'task'
      ? [`${'  '.repeat(depth)}${e.task.slug}${e.context ? ' (context)' : ''}`, ...outline(e.children, depth + 1)]
      : [`${'  '.repeat(depth)}${e.slug} (${e.status}, in ${e.repo ?? 'this repo'})`],
  );
}

const shown = (tasks: TreeTask[], filter: TaskColumn[] = []) => outline(taskTree(tasks, { filter: new Set(filter) }));

describe('taskTree', () => {
  test('nests children under their parents, three levels deep', () => {
    const tasks = [
      task('grandchild', { parent: 'child' }),
      task('root', { children: [child('child')] }),
      task('child', { parent: 'root', children: [child('grandchild')] }),
    ];
    assert.deepEqual(shown(tasks), ['root', '  child', '    grandchild']);
  });

  test('a task whose parent is elsewhere or missing from the board is a root', () => {
    const tasks = [
      task('away', { parent: { slug: 'remote-parent', elsewhere: true, repo: 'github.com/owner/else' }, updated: '2026-11-03' }),
      task('orphan', { parent: 'gone', updated: '2026-11-02' }),
    ];
    assert.deepEqual(shown(tasks), ['away', 'orphan']);
  });

  test('a parent elsewhere is not matched to a task here with the same slug', () => {
    const tasks = [task('same'), task('kid', { parent: { slug: 'same', elsewhere: true, repo: 'github.com/owner/else' } })];
    assert.deepEqual(shown(tasks).sort(), ['kid', 'same']);
  });

  test("lists another repo's children, and children not on the board, as leaves", () => {
    const tasks = [
      task('parent', { children: [child('mine'), child('theirs', 'backlog', 'github.com/owner/other'), child('old', 'retired')] }),
      task('mine', { parent: 'parent' }),
    ];
    assert.deepEqual(shown(tasks), ['parent', '  mine', '  theirs (backlog, in github.com/owner/other)', '  old (retired, in this repo)']);
  });

  test('roots: live before retired, then the one updated last first', () => {
    const tasks = [
      task('retired-new', { column: 'retired', updated: '2026-11-20' }),
      task('live-old', { updated: '2026-11-01' }),
      task('backlog-new', { column: 'backlog', updated: '2026-11-10' }),
      task('retired-old', { column: 'retired', updated: '2026-10-01' }),
    ];
    assert.deepEqual(shown(tasks), ['backlog-new', 'live-old', 'retired-new', 'retired-old']);
  });

  test("children follow the parent's list, and any it does not list come after, updated last first", () => {
    const tasks = [
      task('parent', { children: [child('b'), child('a')] }),
      task('a', { parent: 'parent', updated: '2026-11-01' }),
      task('b', { parent: 'parent', updated: '2026-10-01' }),
      task('late-old', { parent: 'parent', updated: '2026-09-01' }),
      task('late-new', { parent: 'parent', updated: '2026-11-09' }),
    ];
    assert.deepEqual(shown(tasks), ['parent', '  b', '  a', '  late-new', '  late-old']);
  });

  describe('filtering by column', () => {
    const tasks = [
      task('done-root', { column: 'retired', updated: '2026-11-20' }),
      task('live', { children: [child('done-kid', 'retired'), child('old', 'retired'), child('theirs', 'retired', 'github.com/o/x'), child('open-kid')] }),
      task('done-kid', { column: 'retired', parent: 'live' }),
      task('open-kid', { parent: 'live' }),
      task('done-parent', { column: 'retired', children: [child('survivor'), child('far', 'parked', 'github.com/o/x')] }),
      task('survivor', { parent: 'done-parent', updated: '2026-10-01' }),
      task('idea', { column: 'backlog', updated: '2026-11-15', children: [child('idea-kid')] }),
      task('idea-kid', { column: 'parked', parent: 'idea', children: [child('deep')] }),
      task('deep', { column: 'retired', parent: 'idea-kid' }),
    ];

    test('shows every task with no filter', () => {
      assert.deepEqual(shown(tasks), [
        'idea',
        '  idea-kid',
        '    deep',
        'live',
        '  done-kid',
        '  old (retired, in this repo)',
        '  theirs (retired, in github.com/o/x)',
        '  open-kid',
        'done-root',
        'done-parent',
        '  survivor',
        '  far (parked, in github.com/o/x)',
      ]);
    });

    test('an empty filter gives the same tree as no filter', () => {
      assert.deepEqual(taskTree(tasks, { filter: new Set() }), taskTree(tasks));
    });

    test('keeps only matching tasks when no ancestor is needed', () => {
      assert.deepEqual(shown(tasks, ['backlog']), ['idea']);
    });

    test('keeps a non-matching ancestor in place, marked as context', () => {
      assert.deepEqual(shown(tasks, ['active']), ['live', '  open-kid', 'done-parent (context)', '  survivor']);
    });

    test('keeps every non-matching ancestor on the way down to a match', () => {
      assert.deepEqual(shown(tasks, ['retired']).slice(0, 3), ['idea (context)', '  idea-kid (context)', '    deep']);
    });

    test('drops a non-matching subtree with no match in it', () => {
      assert.equal(shown(tasks, ['backlog']).some((line) => line.includes('idea-kid')), false);
      assert.equal(shown(tasks, ['parked']).includes('live'), false);
    });

    test("matches a leaf with no card here by its status's column", () => {
      assert.deepEqual(shown(tasks, ['parked']), ['idea (context)', '  idea-kid', 'done-parent (context)', '  far (parked, in github.com/o/x)']);
      assert.equal(shown(tasks, ['active']).some((line) => line.includes('theirs') || line.includes('old (')), false);
    });

    test('several columns show the union of their tasks', () => {
      assert.deepEqual(shown(tasks, ['backlog', 'parked']), ['idea', '  idea-kid', 'done-parent (context)', '  far (parked, in github.com/o/x)']);
    });
  });

  describe('filtering by label', () => {
    const tasks = [
      task('epic', { children: [child('ios-kid'), child('plain-kid'), child('theirs', 'active', 'github.com/o/x')] }),
      task('ios-kid', { parent: 'epic', labels: ['ios'], updated: '2026-11-02' }),
      task('plain-kid', { parent: 'epic' }),
      task('parked-ios', { column: 'parked', labels: ['ios', 'sdk-59'], updated: '2026-10-01' }),
      task('sdk', { labels: ['sdk-59'], updated: '2026-09-01' }),
    ];
    const labelled = (labels: string[], filter: TaskColumn[] = []) => outline(taskTree(tasks, { filter: new Set(filter), labels: new Set(labels) }));

    test('an empty label filter gives the same tree as none', () => {
      assert.deepEqual(taskTree(tasks, { labels: new Set() }), taskTree(tasks));
    });

    test('keeps a parent without the label in place, as context, when a child has it', () => {
      assert.deepEqual(labelled(['ios']), ['epic (context)', '  ios-kid', 'parked-ios']);
    });

    test('shows a task that carries any ticked label', () => {
      assert.deepEqual(labelled(['ios', 'sdk-59']), ['epic (context)', '  ios-kid', 'parked-ios', 'sdk']);
    });

    test('drops a leaf with no card here, as its labels are not known', () => {
      assert.equal(labelled(['ios']).some((line) => line.includes('theirs')), false);
    });

    test('combines with the status filter: a task must pass both', () => {
      assert.deepEqual(labelled(['ios'], ['active']), ['epic (context)', '  ios-kid']);
      assert.deepEqual(labelled(['ios'], ['parked']), ['parked-ios']);
      assert.deepEqual(labelled(['sdk-59'], ['backlog']), []);
    });
  });

  test('a cycle places each task once and ends', () => {
    const tasks = [
      task('a', { parent: 'b', children: [child('b')], updated: '2026-11-02' }),
      task('b', { parent: 'a', children: [child('a')], updated: '2026-11-01' }),
      task('c', { parent: 'b', updated: '2026-10-01' }),
    ];
    assert.deepEqual(shown(tasks), ['a', '  b', '    c']);
  });

  test('a cycle under a filter places each task once and ends', () => {
    const tasks = [
      task('a', { column: 'parked', parent: 'b', children: [child('b')], updated: '2026-11-02' }),
      task('b', { parent: 'a', children: [child('a')], updated: '2026-11-01' }),
    ];
    assert.deepEqual(shown(tasks, ['active']), ['a (context)', '  b']);
    assert.deepEqual(shown(tasks, ['parked']), ['a']);
  });

  test('a task listed as a child of two parents is placed once, under its own parent', () => {
    const tasks = [
      task('p1', { children: [child('k')], updated: '2026-11-02' }),
      task('p2', { children: [child('k')], updated: '2026-11-01' }),
      task('k', { parent: 'p2' }),
    ];
    assert.deepEqual(shown(tasks), ['p1', 'p2', '  k']);
  });
});
