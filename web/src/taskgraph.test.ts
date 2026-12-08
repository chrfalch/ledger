import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { BoardTask, TaskColumn } from '../../tools/ledger/board.ts';
import {
  blockedBy,
  COMPACT_HEIGHT,
  COMPACT_WIDTH,
  fitKey,
  fitKeyOf,
  fittedColumns,
  hoverAfter,
  impliedWaits,
  IN_VIEW_MARGIN,
  keptInView,
  layoutOf,
  liveFocus,
  overlayAfter,
  paneWatchAfter,
  problemsLabel,
  SCROLL,
  controlScrollFor,
  searchFocus,
  taskGraph,
  tickedFilters,
  toggleSelection,
  tracedSlug,
  transitiveReduction,
  waitLoops,
  withSearch,
  withSelection,
  zoomedAfter,
  type GraphFilters,
  type GraphOverlay,
  type GraphTask,
  type HoverEvent,
  type OverlayEvent,
  type PaneWatch,
  type TaskGraph,
  type ZoomEvent,
} from './taskgraph.ts';

interface Spec {
  title?: string;
  updated?: string;
  column?: TaskColumn;
  status?: string;
  parent?: string | NonNullable<BoardTask['parent']>;
  children?: BoardTask['children'];
  dependsOn?: (Omit<BoardTask['dependsOn'][number], 'done'> & { done?: boolean })[]; // not done unless it says so
  labels?: string[];
  pastLimit?: boolean;
}

function task(slug: string, { title = '', updated = '', column = 'active', status = column, parent, children = [], dependsOn = [], labels, pastLimit = false }: Spec = {}): GraphTask {
  return {
    slug,
    title,
    updated,
    status,
    column,
    parent: typeof parent === 'string' ? { slug: parent, elsewhere: false, repo: null } : (parent ?? null),
    children,
    dependsOn: dependsOn.map((d) => ({ done: false, ...d })),
    pastLimit,
    ...(labels && { labels }),
  };
}

const child = (slug: string, status = 'active', repo: string | null = null) => ({ slug, status, repo });
const LEDGER = 'github.com/chrfalch/ledger';

const graphOf = (tasks: GraphTask[], filters: Partial<GraphFilters> = {}) => taskGraph(tasks, { status: new Set(), labels: new Set(), onlyParent: undefined, ...filters });

const selecting = (selected: string | undefined, tasks: GraphTask[], filters: Partial<GraphFilters> = {}) => withSelection(graphOf(tasks, filters), selected);

type GraphNode = TaskGraph<GraphTask>['nodes'][number];

/** Each node's kind, slug and repo, and its band: "task one (progress)", "ghost lib in github.com/chrfalch/ledger (progress)". */
const describeNode = (n: GraphNode) =>
  n.type === 'task'
    ? `task ${n.data.task.slug} (${n.data.band})`
    : `ghost ${n.data.slug}${n.data.repo ? ` in ${n.data.repo}` : n.data.elsewhere ? ' elsewhere' : ''} (${n.data.band})`;

const nodesOf = (graph: TaskGraph<GraphTask>) => graph.nodes.map(describeNode).sort();

/** "kind: source -> target", by the slugs the nodes show. */
function edgesOf(graph: TaskGraph<GraphTask>) {
  const slug = (id: string) => {
    const n = graph.nodes.find((node) => node.id === id)!;
    return n.type === 'task' ? n.data.task.slug : `~${n.data.slug}`;
  };
  const also = (e: TaskGraph<GraphTask>['edges'][number]) => (/\balso-parent\b/.test(e.className ?? '') ? ' (also parent)' : '');
  return graph.edges.map((e) => `${e.data!.kind}: ${slug(e.source)} -> ${slug(e.target)}${also(e)}`).sort();
}

const nodeOf = (graph: TaskGraph<GraphTask>, slug: string) => graph.nodes.find((n) => n.type === 'task' && n.data.task.slug === slug)!;

const groupsOf = (graph: TaskGraph<GraphTask>) => graph.unlinked?.groups.map(({ band, title, count }) => [band, title, count]);

const levelRow = (graph: TaskGraph<GraphTask>, level: number) => graph.bands.find((b) => b.root === `level:${level}`)!;
const isInside = (n: GraphNode, { top, bottom }: { top: number; bottom: number }) => n.position.y > top && n.position.y < bottom;
const labelOf = (n: GraphNode) => (n.type === 'task' ? n.data.task.slug : `~${n.data.slug}`);

/** Each node's slug and how many unfinished tasks wait for it: "lib 2", "~far 1". */
const unblocksOf = (graph: TaskGraph<GraphTask>) => graph.nodes.map((n) => `${n.type === 'task' ? n.data.task.slug : `~${n.data.slug}`} ${n.data.unblocks}`).sort();

/** Slugs in reading order: top to bottom, then left to right. */
const readingOrder = (nodes: GraphNode[]) =>
  [...nodes].sort((a, b) => a.position.y - b.position.y || a.position.x - b.position.x).map((n) => (n.type === 'task' ? n.data.task.slug : `~${n.data.slug}`));

const awaits = (slug: string, done = false) => ({ slug, repo: null, done });

describe('taskGraph', () => {
  describe('bands', () => {
    test('a retired or done task is done, a backlog task is ready or blocked by what it waits for, and every other task is in progress', () => {
      const graph = graphOf([
        task('retired', { column: 'retired' }),
        task('done', { status: 'done' }),
        task('active'),
        task('parked', { column: 'parked' }),
        task('lost', { status: 'lost' }),
        task('waiting', { status: 'waiting' }),
        task('free', { column: 'backlog' }),
        task('cleared', { column: 'backlog', dependsOn: [awaits('retired', true), { slug: 'far', repo: LEDGER, done: true }] }),
        task('stuck', { column: 'backlog', dependsOn: [awaits('retired', true), awaits('active')] }),
        task('unknown', { column: 'backlog', dependsOn: [{ slug: 'nowhere', repo: LEDGER, done: false }] }),
        task('selfish', { column: 'backlog', dependsOn: [awaits('selfish')] }),
        task('selfish-stuck', { column: 'backlog', dependsOn: [awaits('selfish-stuck'), awaits('active')] }),
      ]);
      assert.deepEqual(nodesOf(graph).filter((n) => n.startsWith('task')), [
        'task active (progress)',
        'task cleared (ready)',
        'task done (done)',
        'task free (ready)',
        'task lost (progress)',
        'task parked (progress)',
        'task retired (done)',
        'task selfish (ready)',
        'task selfish-stuck (blocked)',
        'task stuck (blocked)',
        'task unknown (blocked)',
        'task waiting (progress)',
      ]);
    });

    test('a blocked task names what it waits for that is not done, itself left out', () => {
      const stuck = task('stuck', {
        column: 'backlog',
        dependsOn: [awaits('stuck'), awaits('open'), awaits('shipped', true), { slug: 'far', repo: LEDGER }, { slug: 'stuck', repo: LEDGER }],
      });
      assert.deepEqual(blockedBy(stuck), ['open', 'far', 'stuck']);
    });

    test('a backlog parent with a child that is not in the backlog is in progress, whatever it waits for', () => {
      const graph = graphOf([
        task('started', { column: 'backlog', children: [child('kid', 'backlog'), child('far', 'active', LEDGER)], dependsOn: [awaits('open')] }),
        task('finished-kid', { column: 'backlog', children: [child('old', 'retired')] }),
        task('unstarted', { column: 'backlog', children: [child('kid', 'backlog')] }),
        task('unstarted-blocked', { column: 'backlog', children: [child('kid', 'backlog')], dependsOn: [awaits('open')] }),
        task('open'),
      ]);
      assert.deepEqual(nodesOf(graph), [
        'task finished-kid (progress)',
        'task open (progress)',
        'task started (progress)',
        'task unstarted (ready)',
        'task unstarted-blocked (blocked)',
      ]);
    });

    test('a task ready for review and one in review each have their own band', () => {
      assert.deepEqual(nodesOf(graphOf([task('opened', { column: 'ready' }), task('reviewing', { column: 'review' })])), [
        'task opened (ready-for-review)',
        'task reviewing (review)',
      ]);
    });

    test('a board with nothing to show has no band and no Not linked section', () => {
      const graph = graphOf([]);
      assert.deepEqual([graph.nodes, graph.edges, graph.bands, graph.unlinked], [[], [], [], null]);
    });
  });

  describe('not linked', () => {
    test('groups the bands in the order Done, In progress, Ready for review, In review, Ready to start', () => {
      const graph = graphOf([
        task('free', { column: 'backlog' }),
        task('reviewing', { column: 'review' }),
        task('opened', { column: 'ready' }),
        task('busy'),
        task('shipped', { column: 'retired' }),
      ]);
      assert.deepEqual(groupsOf(graph), [
        ['done', 'Done', 1],
        ['progress', 'In progress', 1],
        ['ready-for-review', 'Ready for review', 1],
        ['review', 'In review', 1],
        ['ready', 'Ready to start', 1],
      ]);
    });

    const tasks = [
      task('lib'),
      task('app', { column: 'backlog', dependsOn: [awaits('lib')] }),
      task('zeta', { column: 'retired' }),
      task('alpha', { status: 'done' }),
      task('mid', { column: 'parked' }),
      task('free', { column: 'backlog' }),
      task('selfish', { column: 'backlog', dependsOn: [awaits('selfish')] }),
      task('remote', { dependsOn: [{ slug: 'far', repo: LEDGER }] }),
    ];

    test('a card with no drawn arrow goes to a Not linked section below the levels, split by band, each part counted', () => {
      const graph = graphOf(tasks);
      assert.deepEqual(
        graph.bands.map(({ title, count }) => [title, count]),
        [
          ['Level 0 · waits for nothing', 1],
          ['Level 1 · 1 wait deep', 2],
        ],
      );
      assert.deepEqual([graph.unlinked?.title, graph.unlinked?.count], ['Not linked', 5]);
      assert.deepEqual(groupsOf(graph), [
        ['done', 'Done', 2],
        ['progress', 'In progress', 1],
        ['ready', 'Ready to start', 2],
      ]);
      const unlinked = graph.unlinked!;
      assert.ok(graph.bands.at(-1)!.bottom < unlinked.top, 'below the last level');
      for (const [upper, lower] of unlinked.groups.slice(1).map((g, i) => [unlinked.groups[i], g])) assert.ok(upper.bottom < lower.top, `${upper.band} above ${lower.band}`);
      assert.ok(unlinked.groups.every((g) => g.top > unlinked.top && g.bottom < unlinked.bottom), 'groups inside the section');
      for (const slug of ['zeta', 'alpha', 'mid', 'free', 'selfish']) {
        const n = nodeOf(graph, slug);
        assert.ok(isInside(n, unlinked.groups.find((g) => g.band === n.data.band)!), slug);
      }
    });

    test('a card whose only arrow runs to a ghost is linked', () => {
      const graph = graphOf(tasks);
      assert.ok(isInside(nodeOf(graph, 'remote'), levelRow(graph, 1)));
      assert.equal(graph.unlinked?.groups.find((g) => g.band === 'progress')?.count, 1);
    });

    test('cards with no arrow wrap into rows of the grid, below the levels', () => {
      const done = Array.from({ length: 12 }, (_, i) => task(`done-${String(i).padStart(2, '0')}`, { column: 'retired' }));
      const graph = graphOf([...done, task('a'), task('b', { dependsOn: [awaits('a')] })]);
      const rows = new Set(done.map((d) => nodeOf(graph, d.slug).position.y));
      assert.ok(rows.size >= 3, `${rows.size} rows`);
      assert.ok([...rows].every((y) => y > graph.bands.at(-1)!.bottom), 'below the last level');
    });

    test('leave out an empty group, and the whole section when every card is linked', () => {
      assert.deepEqual(groupsOf(graphOf([task('a'), task('b', { dependsOn: [awaits('a')] }), task('old', { column: 'retired' })])), [['done', 'Done', 1]]);
      assert.equal(graphOf([task('a'), task('b', { dependsOn: [awaits('a')] })]).unlinked, null);
    });

    test('a group is a grid in slug order, wrapped into rows', () => {
      const slugs = Array.from({ length: 12 }, (_, i) => `done-${String(i).padStart(2, '0')}`);
      const graph = graphOf([...slugs].reverse().map((slug) => task(slug, { column: 'retired' })));
      assert.deepEqual(readingOrder(graph.nodes), slugs);
      assert.ok(new Set(graph.nodes.map((n) => n.position.y)).size >= 3);
    });
  });

  describe('unblocks', () => {
    test('counts the tasks that wait for a task directly', () => {
      const graph = graphOf([task('lib'), task('app', { dependsOn: [awaits('lib')] }), task('cli', { dependsOn: [awaits('lib')] })]);
      assert.deepEqual(unblocksOf(graph), ['app 0', 'cli 0', 'lib 2']);
    });

    test('counts the tasks that wait for it through others, each once', () => {
      const graph = graphOf([
        task('base'),
        task('left', { dependsOn: [awaits('base')] }),
        task('right', { dependsOn: [awaits('base')] }),
        task('top', { dependsOn: [awaits('left'), awaits('right')] }),
      ]);
      assert.deepEqual(unblocksOf(graph), ['base 3', 'left 1', 'right 1', 'top 0']);
    });

    test('a cycle is counted once round, and a task never unblocks itself', () => {
      const graph = graphOf([task('a', { dependsOn: [awaits('b')] }), task('b', { dependsOn: [awaits('a')] }), task('c', { dependsOn: [awaits('b')] })]);
      assert.deepEqual(unblocksOf(graph), ['a 2', 'b 2', 'c 0']);
    });

    test('a done task unblocks nothing, and the count stops at it rather than passing through', () => {
      const graph = graphOf([
        task('lib'),
        task('shipped', { column: 'retired', dependsOn: [awaits('lib')] }),
        task('app', { dependsOn: [awaits('shipped', true), { slug: 'far', repo: LEDGER, done: true }] }),
        task('cli', { dependsOn: [awaits('lib')] }),
      ]);
      assert.deepEqual(unblocksOf(graph), ['app 0', 'cli 0', 'lib 1', 'shipped 0', '~far 0']);
    });

    test('a ghost has its count too, and a hidden task waiting is not counted', () => {
      const graph = graphOf(
        [
          task('lib', { column: 'backlog', dependsOn: [{ slug: 'far', repo: LEDGER }] }),
          task('hidden', { dependsOn: [awaits('lib')] }),
          task('app', { column: 'backlog', dependsOn: [awaits('lib')] }),
        ],
        { status: new Set(['backlog']) },
      );
      assert.deepEqual(unblocksOf(graph), ['app 0', 'lib 1', '~far 2', '~hidden 0']);
    });

    test('inside a band, a rank lists the task that unblocks more first', () => {
      const graph = graphOf([
        task('a-few'),
        task('many'),
        task('one', { dependsOn: [awaits('a-few')] }),
        ...['x', 'y', 'z'].map((slug) => task(slug, { dependsOn: [awaits('many')] })),
      ]);
      assert.ok(nodeOf(graph, 'many').position.x < nodeOf(graph, 'a-few').position.x);
    });
  });

  describe('edges', () => {
    test('a waits edge runs from the awaited task to the waiting one, with an arrow', () => {
      const graph = graphOf([task('waiter', { dependsOn: [{ slug: 'awaited', repo: null }] }), task('awaited')]);
      assert.deepEqual(edgesOf(graph), ['waits: awaited -> waiter']);
      const [edge] = graph.edges;
      assert.equal(edge.source, nodeOf(graph, 'awaited').id);
      assert.equal(edge.target, nodeOf(graph, 'waiter').id);
      assert.ok(edge.markerEnd, 'an arrow at the waiting task');
      assert.match(edge.className ?? '', /\bwaits\b/);
    });

    test('with no card selected, a parent and its child have no edge', () => {
      const tasks = [task('parent', { children: [child('kid')] }), task('kid', { parent: 'parent' })];
      assert.deepEqual(edgesOf(graphOf(tasks)), []);
      assert.deepEqual(edgesOf(selecting(undefined, tasks)), []);
    });

    test('a selected card has a parent edge from parent to child, dashed and with no arrow', () => {
      const graph = selecting('kid', [task('parent', { children: [child('kid')] }), task('kid', { parent: 'parent' })]);
      assert.deepEqual(edgesOf(graph), ['parent: parent -> kid']);
      const [edge] = graph.edges;
      assert.equal(edge.markerEnd, undefined);
      assert.match(edge.className ?? '', /\bparent\b/);
    });

    test('a selected child has one edge to its parent and none to its siblings; a selected parent has one to each child', () => {
      const tasks = [
        task('parent', { children: [child('kid'), child('sibling')], parent: 'grandparent' }),
        task('grandparent', { children: [child('parent')] }),
        task('kid', { parent: 'parent' }),
        task('sibling', { parent: 'parent' }),
      ];
      const collapsed = (selected: string) => withSelection(taskGraph(tasks, { status: new Set(), labels: new Set(), onlyParent: undefined }, { collapsed: new Set(['parent']) }), selected);
      assert.deepEqual(edgesOf(collapsed('parent')), ['parent: grandparent -> parent']);
      assert.deepEqual(edgesOf(selecting('kid', [tasks[0], task('kid', { parent: 'parent' })])), ['parent: parent -> kid']);
    });

    test('a child drawn inside its open parent nest has no parent edge; the nest already shows it', () => {
      const tasks = [
        task('parent', { children: [child('kid'), child('sibling')], parent: 'grandparent' }),
        task('grandparent', { children: [child('parent')] }),
        task('kid', { parent: 'parent' }),
        task('sibling', { parent: 'parent' }),
      ];
      assert.deepEqual(edgesOf(selecting('kid', tasks)), []);
      assert.deepEqual(edgesOf(selecting('parent', tasks)), ['parent: grandparent -> parent']);
    });

    test('a selected card has no parent edge to a relative the filters hide, to one past the limit, or to one in another repo', () => {
      const tasks = [
        task('parent', { children: [child('kid'), child('hidden-kid'), child('old', 'retired'), child('far', 'active', LEDGER)], labels: ['mine'] }),
        task('kid', { parent: 'parent', labels: ['mine'] }),
        task('hidden-kid', { parent: 'parent', labels: ['other'] }),
        task('old', { column: 'retired', parent: 'parent', pastLimit: true, labels: ['mine'] }),
        task('orphan', { parent: { slug: 'umbrella', elsewhere: true, repo: LEDGER }, labels: ['mine'] }),
      ];
      const filters = { labels: new Set(['mine']) };
      assert.deepEqual(edgesOf(selecting('parent', tasks, filters)), ['parent: parent -> kid']);
      assert.deepEqual(edgesOf(selecting('hidden-kid', tasks, filters)), []);
      assert.deepEqual(edgesOf(selecting('orphan', tasks, filters)), []);
      assert.ok(selecting('parent', tasks, filters).nodes.every((n) => n.type === 'task'));
    });

    test('a parent named by its child and listing that child is one edge; two tasks awaiting one ghost share it', () => {
      const lib = { slug: 'lib', repo: LEDGER };
      const graph = selecting('kid', [
        task('parent', { children: [child('kid')] }),
        task('kid', { parent: 'parent', dependsOn: [lib, lib] }),
        task('other', { dependsOn: [lib] }),
      ]);
      assert.deepEqual(edgesOf(graph), ['parent: parent -> kid', 'waits: ~lib -> kid', 'waits: ~lib -> other']);
      assert.equal(graph.nodes.filter((n) => n.type === 'ghost').length, 1);
      assert.equal(new Set(graph.edges.map((e) => e.id)).size, graph.edges.length);
    });

    test('a parent link named by one side only is drawn as well', () => {
      assert.deepEqual(edgesOf(selecting('kid', [task('parent', { children: [child('kid')] }), task('kid')])), ['parent: parent -> kid']);
      assert.deepEqual(edgesOf(selecting('parent', [task('parent'), task('kid', { parent: 'parent' })])), ['parent: parent -> kid']);
    });

    test('a board file written before tasks named what they wait for still draws', () => {
      const { dependsOn: _, ...older } = task('kid', { parent: 'parent' });
      const graph = selecting('kid', [older as GraphTask, task('parent', { children: [child('kid')] })]);
      assert.deepEqual(edgesOf(graph), ['parent: parent -> kid']);
    });

    test('a cycle keeps both its edges', () => {
      const graph = graphOf([task('a', { dependsOn: [{ slug: 'b', repo: null }] }), task('b', { dependsOn: [{ slug: 'a', repo: null }] })]);
      assert.deepEqual(edgesOf(graph), ['waits: a -> b', 'waits: b -> a']);
    });

    test('a task that waits for itself gets no edge', () => {
      const graph = graphOf([task('a', { dependsOn: [{ slug: 'a', repo: null }] })]);
      assert.deepEqual([nodesOf(graph), edgesOf(graph)], [['task a (progress)'], []]);
    });

    test('a child that waits for its own parent gets one solid edge with an arrow, marked as also the parent, whichever card is selected', () => {
      const tasks = [task('parent', { children: [child('kid')] }), task('kid', { parent: 'parent', dependsOn: [{ slug: 'parent', repo: null }] })];
      for (const selected of [undefined, 'parent', 'kid']) {
        const graph = selecting(selected, tasks);
        assert.deepEqual(edgesOf(graph), ['waits: parent -> kid (also parent)'], `selected: ${selected}`);
        assert.ok(graph.edges[0].markerEnd);
      }
    });

    test('a parent that waits for its child keeps both edges when one is selected, as they run opposite ways', () => {
      const tasks = [task('parent', { children: [child('kid')], dependsOn: [{ slug: 'kid', repo: null }] }), task('kid', { parent: 'parent' })];
      assert.deepEqual(edgesOf(graphOf(tasks)), ['waits: kid -> parent']);
      assert.deepEqual(edgesOf(selecting('kid', tasks)), ['parent: parent -> kid', 'waits: kid -> parent']);
    });

    test('slugs named like object properties are laid out as any other', () => {
      const graph = graphOf([task('constructor', { dependsOn: [{ slug: 'toString', repo: null }] }), task('toString')]);
      assert.deepEqual(edgesOf(graph), ['waits: toString -> constructor']);
      assert.ok(nodeOf(graph, 'toString').position.y < nodeOf(graph, 'constructor').position.y);
    });
  });

  describe('ghosts', () => {
    test("another repo's dependency becomes a ghost in the in-progress band, apart from a same-named task here", () => {
      const graph = graphOf([task('one', { dependsOn: [{ slug: 'two', repo: LEDGER }, { slug: 'two', repo: null }] }), task('two')]);
      assert.deepEqual(nodesOf(graph), ['ghost two in github.com/chrfalch/ledger (progress)', 'task one (progress)', 'task two (progress)']);
      assert.deepEqual(edgesOf(graph), ['waits: two -> one', 'waits: ~two -> one']);
    });

    test('a parent or child the filters hide is no ghost, selected or not', () => {
      const tasks = [
        task('live-parent', { children: [child('kid')], labels: ['other'] }),
        task('old-parent', { column: 'retired', children: [child('kid')] }),
        task('kid', { parent: 'live-parent', children: [child('hidden-kid')], labels: ['mine'] }),
        task('hidden-kid', { parent: 'kid', labels: ['other'] }),
      ];
      for (const selected of [undefined, 'kid']) {
        const graph = selecting(selected, tasks, { labels: new Set(['mine']) });
        assert.deepEqual([nodesOf(graph), edgesOf(graph)], [['task kid (progress)'], []], `selected: ${selected}`);
      }
    });

    test('a parent or child in another repo is no ghost, selected or not', () => {
      const tasks = [
        task('kid', { parent: { slug: 'umbrella', elsewhere: true, repo: LEDGER } }),
        task('parent', { children: [child('far', 'retired', LEDGER), child('near', 'backlog', LEDGER)] }),
      ];
      for (const selected of [undefined, 'kid', 'parent']) {
        const graph = selecting(selected, tasks);
        assert.deepEqual([nodesOf(graph), edgesOf(graph)], [['task kid (progress)', 'task parent (progress)'], []], `selected: ${selected}`);
      }
    });

    test('a dependency the board does not have is a done ghost when it is done, and in progress when it is not', () => {
      const graph = graphOf([
        task('one', {
          dependsOn: [
            { slug: 'shipped', repo: LEDGER, done: true },
            { slug: 'open', repo: LEDGER, done: false },
            { slug: 'long-gone', repo: null, done: true },
          ],
        }),
      ]);
      assert.deepEqual(nodesOf(graph), [
        'ghost long-gone (done)',
        'ghost open in github.com/chrfalch/ledger (progress)',
        'ghost shipped in github.com/chrfalch/ledger (done)',
        'task one (progress)',
      ]);
    });

    test("an unfinished dependency in another repo that a task lists as a child takes the child's band", () => {
      const graph = graphOf([
        task('kid', { dependsOn: [{ slug: 'far', repo: LEDGER }, { slug: 'near', repo: LEDGER }] }),
        task('parent', { column: 'backlog', children: [child('far', 'retired', LEDGER), child('near', 'backlog', LEDGER)] }),
      ]);
      assert.deepEqual(nodesOf(graph), ['ghost far in github.com/chrfalch/ledger (done)', 'ghost near in github.com/chrfalch/ledger (ready)', 'task kid (progress)', 'task parent (progress)']);
    });

    test('a child that waits for its parent in another repo shares one ghost with it, whatever the case of the repo key', () => {
      const graph = graphOf([task('kid', { parent: { slug: 'release', elsewhere: true, repo: LEDGER }, dependsOn: [{ slug: 'release', repo: 'github.com/Chrfalch/Ledger' }] })]);
      assert.equal(graph.nodes.filter((n) => n.type === 'ghost').length, 1);
      assert.deepEqual(edgesOf(graph), ['waits: ~release -> kid (also parent)']);
    });

    test('two dependencies of the same name in different repos are two ghosts', () => {
      const graph = graphOf([
        task('one', { dependsOn: [{ slug: 'release', repo: LEDGER }] }),
        task('two', { dependsOn: [{ slug: 'release', repo: 'github.com/expo/expo' }] }),
      ]);
      assert.deepEqual(nodesOf(graph).filter((n) => n.startsWith('ghost')), ['ghost release in github.com/chrfalch/ledger (progress)', 'ghost release in github.com/expo/expo (progress)']);
    });

    test('a dependency on a task of this repo the board does not have is a ghost in the in-progress band', () => {
      const graph = graphOf([task('one', { dependsOn: [{ slug: 'long-gone', repo: null }] })]);
      assert.deepEqual(nodesOf(graph), ['ghost long-gone (progress)', 'task one (progress)']);
    });

    test('a hidden task waiting on a shown one is a ghost too; an edge between two hidden tasks is left out', () => {
      const graph = graphOf(
        [
          task('shown', { column: 'backlog' }),
          task('hidden', { dependsOn: [{ slug: 'shown', repo: null }] }),
          task('hidden-too', { dependsOn: [{ slug: 'hidden', repo: null }] }),
        ],
        { status: new Set(['backlog']) },
      );
      assert.deepEqual(nodesOf(graph), ['ghost hidden (progress)', 'task shown (ready)']);
      assert.deepEqual(edgesOf(graph), ['waits: shown -> ~hidden']);
    });

    test('ghost ids are unique per repo and slug, and never a task slug', () => {
      const graph = graphOf([
        task('one', { dependsOn: [{ slug: 'x', repo: LEDGER }, { slug: 'x', repo: 'github.com/chrfalch/vllp' }, { slug: 'x', repo: null }] }),
      ]);
      const ids = graph.nodes.map((n) => n.id);
      assert.equal(new Set(ids).size, 4);
      assert.ok(graph.nodes.filter((n) => n.type === 'ghost').every((n) => n.id !== 'x' && n.id !== 'one'));
    });
  });

  describe('filters', () => {
    const tasks = [
      task('parent', { children: [child('kid'), child('old', 'retired')], labels: ['ios'] }),
      task('kid', { parent: 'parent', labels: ['android'] }),
      task('old', { column: 'retired', parent: 'parent', pastLimit: true }),
      task('later', { column: 'backlog', labels: ['ios'] }),
      task('alone', { column: 'retired' }),
    ];
    const shownTasks = (graph: TaskGraph<GraphTask>) =>
      graph.nodes
        .filter((n) => n.type === 'task')
        .map((n) => n.data.task.slug)
        .sort();

    test('with none, show every task but the retired children past the limit', () => {
      assert.deepEqual(shownTasks(graphOf(tasks)), ['alone', 'kid', 'later', 'parent']);
    });

    test('the status filter shows the ticked columns', () => {
      assert.deepEqual(shownTasks(graphOf(tasks, { status: new Set(['backlog', 'retired']) })), ['alone', 'later']);
    });

    test('the label filter shows tasks with a ticked label', () => {
      assert.deepEqual(shownTasks(graphOf(tasks, { labels: new Set(['ios']) })), ['later', 'parent']);
    });

    test('the state filter shows tasks in a ticked card state, and a task must pass the status and label filters too', () => {
      assert.deepEqual(shownTasks(graphOf(tasks, { state: new Set(['ready', 'done']) })), ['alone', 'later']);
      assert.deepEqual(shownTasks(graphOf(tasks, { state: new Set(['working']), labels: new Set(['ios']) })), ['parent']);
      assert.deepEqual(shownTasks(graphOf(tasks, { state: new Set(['working', 'ready']), status: new Set(['backlog']) })), ['later']);
      assert.deepEqual(shownTasks(graphOf(tasks, { state: new Set(['done']), labels: new Set(['ios']) })), []);
    });

    test('only-parent shows the parent and every child, those past the limit too', () => {
      assert.deepEqual(shownTasks(graphOf(tasks, { onlyParent: 'parent' })), ['kid', 'old', 'parent']);
    });
  });

  describe('focus', () => {
    const MARKS = ['focused', 'upstream', 'downstream', 'related', 'faded'];
    const marksOf = (className: string | undefined) => (className ?? '').split(' ').filter((c) => MARKS.includes(c));
    const label = (graph: TaskGraph<GraphTask>, id: string) => {
      const n = graph.nodes.find((node) => node.id === id)!;
      return n.type === 'task' ? n.data.task.slug : `~${n.data.slug}`;
    };
    /** Each node and edge with its mark: "upstream: ~lib", "downstream: waits lead -> follower". */
    const focusOf = (graph: TaskGraph<GraphTask>) => [
      ...graph.nodes.map((n) => `${marksOf(n.className).join(' ')}: ${label(graph, n.id)}`),
      ...graph.edges.map((e) => `${marksOf(e.className).join(' ')}: ${e.data!.kind} ${label(graph, e.source)} -> ${label(graph, e.target)}`),
    ];
    const tasks = [
      task('lead', { children: [child('kid')], dependsOn: [{ slug: 'lib', repo: LEDGER }] }),
      task('kid', { parent: 'lead', dependsOn: [{ slug: 'third', repo: null }] }),
      task('follower', { dependsOn: [{ slug: 'lead', repo: null }] }),
      task('other', { dependsOn: [{ slug: 'third', repo: null }] }),
      task('third'),
      task('stranger', { column: 'backlog' }),
    ];

    test('a selected card is focused, what it waits for is upstream, what waits for it is downstream, its parent lines are focused and the relatives they reach related; the rest fades', () => {
      assert.deepEqual(focusOf(selecting('lead', tasks)).sort(), [
        'downstream: follower',
        'downstream: waits lead -> follower',
        'faded: other',
        'faded: stranger',
        'faded: third',
        'faded: waits third -> kid',
        'faded: waits third -> other',
        'focused: lead',
        'focused: parent lead -> kid',
        'related: kid',
        'upstream: waits ~lib -> lead',
        'upstream: ~lib',
      ]);
    });

    test('a selected child keeps its parent line focused, and its parent related when it is on neither chain', () => {
      assert.deepEqual(focusOf(selecting('kid', tasks)).sort(), [
        'faded: follower',
        'faded: other',
        'faded: stranger',
        'faded: waits lead -> follower',
        'faded: waits third -> other',
        'faded: waits ~lib -> lead',
        'faded: ~lib',
        'focused: kid',
        'focused: parent lead -> kid',
        'related: lead',
        'upstream: third',
        'upstream: waits third -> kid',
      ]);
    });

    test('the chains run as far as the waits go, through done tasks, and leave out what only shares a task with them', () => {
      const chain = [
        task('base', { column: 'retired' }),
        task('lib', { dependsOn: [awaits('base', true)] }),
        task('mid', { dependsOn: [awaits('lib')] }),
        task('app', { dependsOn: [awaits('mid')] }),
        task('ship', { dependsOn: [awaits('app')] }),
        task('side', { dependsOn: [awaits('base', true)] }),
        task('feeder'),
        task('also', { dependsOn: [awaits('feeder'), awaits('app')] }),
      ];
      assert.deepEqual(focusOf(selecting('mid', chain)).sort(), [
        'downstream: also',
        'downstream: app',
        'downstream: ship',
        'downstream: waits app -> also',
        'downstream: waits app -> ship',
        'downstream: waits mid -> app',
        'faded: feeder',
        'faded: side',
        'faded: waits base -> side',
        'faded: waits feeder -> also',
        'focused: mid',
        'upstream: base',
        'upstream: lib',
        'upstream: waits base -> lib',
        'upstream: waits lib -> mid',
      ]);
    });

    test('a cycle ends, and a task both upstream and downstream of the selected card, with the edges between, is upstream', { timeout: 2000 }, () => {
      const cycle = [
        task('a', { dependsOn: [awaits('b'), awaits('d')] }),
        task('b', { dependsOn: [awaits('a')] }),
        task('c', { dependsOn: [awaits('a')] }),
        task('d'),
      ];
      assert.deepEqual(focusOf(selecting('a', cycle)).sort(), [
        'downstream: c',
        'downstream: waits a -> c',
        'focused: a',
        'upstream: b',
        'upstream: d',
        'upstream: waits a -> b',
        'upstream: waits b -> a',
        'upstream: waits d -> a',
      ]);
    });

    test('the chain edges are drawn last, over the faded ones; an upstream arrow is blue, a downstream one pink and a faded one pale grey', () => {
      const graph = selecting('lead', tasks);
      assert.deepEqual(
        graph.edges.map((e) => !marksOf(e.className).includes('faded')),
        [false, false, true, true, true],
      );
      const arrows = graph.edges.flatMap((e) => (typeof e.markerEnd === 'object' ? [`${label(graph, e.source)} -> ${label(graph, e.target)}: ${e.markerEnd.color}`] : []));
      assert.deepEqual(arrows.sort(), [
        'lead -> follower: var(--pink)',
        'third -> kid: var(--edge-faded)',
        'third -> other: var(--edge-faded)',
        '~lib -> lead: var(--blue)',
      ]);
    });

    test('a relative on a chain keeps its chain mark', () => {
      const family = [task('parent', { children: [child('kid')] }), task('kid', { parent: 'parent', dependsOn: [awaits('parent')] }), task('sibling', { parent: 'parent', dependsOn: [awaits('kid')] })];
      assert.deepEqual(
        focusOf(selecting('parent', family)).filter((m) => !m.includes('->')).sort(),
        ['downstream: kid', 'downstream: sibling', 'focused: parent'],
      );
    });

    test('a selected card with no edge is the only node not faded', () => {
      assert.deepEqual(
        focusOf(selecting('stranger', tasks)).filter((m) => !m.startsWith('faded')),
        ['focused: stranger'],
      );
    });

    test('with nothing, a ghost or an unknown slug selected, nothing is marked and the graph is as it was', () => {
      const graph = graphOf(tasks);
      const ghost = graph.nodes.find((n) => n.type === 'ghost')!.id;
      for (const selected of [undefined, ghost, 'nowhere']) {
        const shown = withSelection(graph, selected);
        assert.deepEqual(shown, graph, `selected: ${selected}`);
        assert.deepEqual([...shown.nodes, ...shown.edges].flatMap((x) => marksOf(x.className)), [], `selected: ${selected}`);
      }
    });

    test('selecting a card keeps every position, node id and the fit key', () => {
      const graph = graphOf(tasks);
      const layout = (g: TaskGraph<GraphTask>) => [g.nodes.map((n) => [n.id, n.position]), g.bands, g.unlinked, fitKey(g)];
      for (const selected of ['lead', 'kid', 'stranger']) assert.deepEqual(layout(withSelection(graph, selected)), layout(graph), `selected: ${selected}`);
    });
  });

  describe('layout', () => {
    test('inside a band, the awaited task sits above the task that waits for it', () => {
      const graph = graphOf([task('waiter', { dependsOn: [{ slug: 'awaited', repo: null }] }), task('awaited')]);
      assert.ok(nodeOf(graph, 'awaited').position.y < nodeOf(graph, 'waiter').position.y);
    });

    test('every node sits below its heading and inside its level row or grid group', () => {
      const graph = graphOf([
        task('b1', { column: 'backlog', dependsOn: [awaits('a1')] }),
        task('a1'),
        task('d1', { column: 'retired', parent: 'a1' }),
        task('c1', { dependsOn: [{ slug: 'far', repo: LEDGER }] }),
      ]);
      const level: Record<string, number> = { a1: 0, '~far': 0, b1: 1, c1: 1 };
      for (const n of graph.nodes) {
        const heading = labelOf(n) in level ? levelRow(graph, level[labelOf(n)]) : graph.unlinked!.groups.find((g) => g.band === n.data.band)!;
        assert.ok(isInside(n, heading), describeNode(n));
      }
    });

    test('folding done tasks drops a level left empty, and with no arrow there is no level', () => {
      const chain = [task('d', { column: 'retired' }), task('a', { dependsOn: [awaits('d', true)] }), task('b', { dependsOn: [awaits('a')] }), task('loose', { column: 'backlog' })];
      const filters = { status: new Set<never>(), labels: new Set<string>(), onlyParent: undefined };
      const roots = (graph: TaskGraph<GraphTask>) => graph.bands.map((b) => b.root);
      assert.deepEqual(roots(taskGraph(chain, filters)), ['level:0', 'level:1', 'level:2']);
      assert.deepEqual(roots(taskGraph(chain, filters, { foldDone: true })), ['level:0', 'level:1']);
      assert.deepEqual(graphOf([task('x'), task('y', { column: 'backlog' })]).bands, []);
    });

    test('an edge between levels keeps each card in its own row', () => {
      const graph = graphOf([
        task('a'),
        task('b', { dependsOn: [awaits('a')] }),
        task('c', { dependsOn: [awaits('b'), awaits('x')] }),
        task('x'),
        task('y', { dependsOn: [awaits('x')] }),
      ]);
      const level: Record<string, number> = { a: 0, x: 0, b: 1, y: 1, c: 2 };
      for (const [slug, n] of Object.entries(level)) assert.ok(isInside(nodeOf(graph, slug), levelRow(graph, n)), slug);
      for (const n of [0, 1]) {
        const ys = Object.entries(level).flatMap(([slug, l]) => (l === n ? [nodeOf(graph, slug).position.y] : []));
        assert.equal(new Set(ys).size, 1, `level ${n} is one line`);
      }
      for (const [upper, lower] of graph.bands.slice(1).map((b, i) => [graph.bands[i], b])) assert.ok(upper.bottom < lower.top, `${upper.title} above ${lower.title}`);
    });

    test('every card has the one fixed size of a level card, so nothing waits to be measured', () => {
      const cards = graphOf([task('waiter', { dependsOn: [awaits('awaited')] }), task('awaited'), task('loose', { column: 'backlog' })]).nodes.filter((n) => n.type === 'task');
      assert.equal(cards.length, 3);
      for (const n of cards) {
        assert.deepEqual([n.width, n.height], [COMPACT_WIDTH, COMPACT_HEIGHT], n.id);
        assert.equal(n.measured, undefined, n.id);
      }
    });

    test('selecting or tracing a card moves no card, so the layout and the fit key are the same whichever card is selected', () => {
      const tasks = [
        task('parent', { column: 'backlog', children: [child('kid', 'backlog'), child('other', 'backlog'), child('hidden', 'backlog', null), child('far', 'backlog', LEDGER)] }),
        task('kid', { column: 'backlog', parent: 'parent', dependsOn: [awaits('other')] }),
        task('other', { column: 'backlog', parent: 'parent' }),
        task('loose'),
        task('d', { column: 'retired', children: [child('loose')] }),
      ];
      const layout = (graph: TaskGraph<GraphTask>) => [graph.nodes.map((n) => [n.id, n.position, n.parentId, n.width, n.height]), graph.bands, graph.unlinked, graph.width, fitKey(graph)];
      const unselected = graphOf(tasks);
      assert.ok(unselected.nodes.some((n) => n.parentId === 'parent'), 'the parent is a box');
      for (const selected of [undefined, 'parent', 'kid', 'other', 'loose', 'd', 'hidden', 'nowhere']) assert.deepEqual(layout(selecting(selected, tasks)), layout(unselected), `selected: ${selected}`);
    });

    test('the fit key changes with the cards shown but not with their state', () => {
      const before = graphOf([task('a'), task('b', { column: 'backlog' })]);
      const after = graphOf([task('a', { column: 'backlog' }), task('b')]);
      assert.notEqual(fitKey(before), '');
      assert.equal(fitKey(after), fitKey(before));
      const more = graphOf([task('a'), task('b'), task('c')]);
      assert.notEqual(fitKey(more), fitKey(before));
    });

    test('the same tasks in any order give the same graph', () => {
      const tasks = [
        task('b', { dependsOn: [{ slug: 'a', repo: null }, { slug: 'z', repo: LEDGER }] }),
        task('a', { children: [child('c'), child('far', 'active', LEDGER)] }),
        task('c', { parent: 'a', column: 'backlog' }),
        task('d', { column: 'retired' }),
      ];
      assert.deepEqual(graphOf([...tasks].reverse()), graphOf(tasks));
    });
  });
});

describe('live work', () => {
  const tasks = [
    task('shipped', { column: 'retired' }),
    task('building', { children: [child('finished-kid', 'retired')], dependsOn: [awaits('shipped', true), { slug: 'lib', repo: LEDGER }] }),
    task('finished-kid', { column: 'retired', parent: 'building' }),
    task('reviewing', { column: 'review' }),
    task('opened', { column: 'ready' }),
    task('starter', { column: 'backlog' }),
    task('stuck', { column: 'backlog', dependsOn: [awaits('building')] }),
    task('far', { column: 'backlog', dependsOn: [awaits('stuck'), { slug: 'remote', repo: LEDGER }] }),
    task('old', { column: 'retired', dependsOn: [{ slug: 'tool', repo: LEDGER, done: true }] }),
  ];

  describe('liveFocus', () => {
    test('is each card in progress, ready for review, in review or ready, and each card or ghost one wait away from one, either way', () => {
      assert.deepEqual(liveFocus(graphOf(tasks)).sort(), ['building', `ghost:${LEDGER}/lib`, 'opened', 'reviewing', 'shipped', 'starter', 'stuck']);
    });

    test('follows waits only, not the parent lines a selection draws', () => {
      assert.deepEqual(liveFocus(selecting('building', tasks)).sort(), liveFocus(graphOf(tasks)).sort());
    });

    test('is empty when nothing is in progress, ready for review, in review or ready', () => {
      assert.deepEqual(liveFocus(graphOf(tasks.filter((t) => ['shipped', 'finished-kid', 'far', 'old'].includes(t.slug)))), []);
      assert.deepEqual(liveFocus(graphOf([])), []);
    });

    test('leaves out a parked card, which is in the progress band but not being worked on', () => {
      assert.deepEqual(liveFocus(graphOf([task('resting', { column: 'parked' })])), []);
    });
  });

  describe('met waits', () => {
    const isMet = (e: TaskGraph<GraphTask>['edges'][number]) => /\bmet\b/.test(e.className ?? '');
    const metOf = (graph: TaskGraph<GraphTask>) => edgesOf({ ...graph, edges: graph.edges.filter(isMet) });

    test('a wait on a done card or a done ghost is met, and still a wait with a green arrow', () => {
      const graph = graphOf(tasks);
      assert.deepEqual(metOf(graph), ['waits: shipped -> building', 'waits: ~tool -> old']);
      for (const edge of graph.edges.filter(isMet)) {
        assert.match(edge.className ?? '', /\bwaits\b/);
        assert.deepEqual(typeof edge.markerEnd === 'object' && edge.markerEnd.color, 'var(--edge-met)');
      }
    });

    test('a wait on a done task the filters hide is met through its ghost', () => {
      assert.deepEqual(metOf(graphOf(tasks, { status: new Set(['active', 'backlog']) })), ['waits: ~shipped -> building']);
    });

    test('a met wait off the selected chains still fades', () => {
      const old = selecting('stuck', tasks).edges.find((e) => e.target === 'old')!;
      assert.ok(isMet(old));
      assert.match(old.className ?? '', /\bfaded\b/);
    });
  });
});

describe('search', () => {
  const tasks = [
    task('login-flow', { title: 'Sign in with passkeys', labels: ['ios'], dependsOn: [{ slug: 'auth-lib', repo: LEDGER }, awaits('hidden-needle')] }),
    task('settings', { title: 'Settings screen', dependsOn: [awaits('login-flow')] }),
    task('hidden-needle', { column: 'parked', title: 'Passkey storage' }),
    task('lonely', { column: 'backlog' }),
  ];
  const shown = (filters: Partial<GraphFilters> = {}) => graphOf(tasks, { status: new Set(['active', 'backlog']), ...filters });
  const SEARCH_MARKS = ['found', 'dimmed'];
  /** Each node's search mark, then its other marks: "found: login-flow", "dimmed faded: ~auth-lib". */
  const searchOf = (graph: TaskGraph<GraphTask>) =>
    graph.nodes
      .map((n) => {
        const classes = (n.className ?? '').split(' ').filter(Boolean);
        const marks = [...classes.filter((c) => SEARCH_MARKS.includes(c)), ...classes.filter((c) => !SEARCH_MARKS.includes(c))];
        return `${marks.join(' ')}: ${n.type === 'task' ? n.data.task.slug : `~${n.data.slug}`}`;
      })
      .sort();

  test('marks each card the query finds, by slug, title, label or branch, and dims the rest', () => {
    assert.deepEqual(searchOf(withSearch(shown(), 'passkeys')), ['dimmed: lonely', 'dimmed: settings', 'dimmed: ~auth-lib', 'dimmed: ~hidden-needle', 'found: login-flow']);
    assert.deepEqual(searchOf(withSearch(shown(), 'IOS sign')), ['dimmed: lonely', 'dimmed: settings', 'dimmed: ~auth-lib', 'dimmed: ~hidden-needle', 'found: login-flow']);
    const topic = { ...task('topic'), branch: 'feature/needle' };
    assert.deepEqual(searchOf(withSearch(graphOf([topic, task('plain')]), 'needle')), ['dimmed: plain', 'found: topic']);
  });

  test('matches a ghost on its slug alone, though its hidden task has a title', () => {
    assert.deepEqual(searchOf(withSearch(shown(), 'auth needle')), ['dimmed: login-flow', 'dimmed: lonely', 'dimmed: settings', 'dimmed: ~auth-lib', 'dimmed: ~hidden-needle']);
    assert.deepEqual(searchOf(withSearch(shown(), 'NEEDLE')), ['dimmed: login-flow', 'dimmed: lonely', 'dimmed: settings', 'dimmed: ~auth-lib', 'found: ~hidden-needle']);
    assert.deepEqual(searchOf(withSearch(shown(), 'storage')).filter((n) => n.endsWith('~hidden-needle')), ['dimmed: ~hidden-needle']);
  });

  test('marks nothing while the query is empty or blank', () => {
    for (const query of ['', '  ']) assert.deepEqual(withSearch(shown(), query), shown(), JSON.stringify(query));
  });

  test('stacks with the marks of a selection', () => {
    assert.deepEqual(searchOf(withSearch(withSelection(shown(), 'settings'), 'in')), [
      'dimmed faded: lonely',
      'dimmed upstream: ~auth-lib',
      'dimmed upstream: ~hidden-needle',
      'found focused: settings',
      'found upstream: login-flow',
    ]);
  });

  test('leaves the edges, the bands and the positions as they were', () => {
    const graph = shown();
    const searched = withSearch(graph, 'settings');
    assert.deepEqual(searched.edges, graph.edges);
    assert.deepEqual(searched.bands, graph.bands);
    assert.deepEqual(searched.unlinked, graph.unlinked);
    assert.deepEqual(
      searched.nodes.map((n) => [n.id, n.position]),
      graph.nodes.map((n) => [n.id, n.position]),
    );
  });

  describe('searchFocus', () => {
    test('is the ids of the cards and ghosts the query finds', () => {
      assert.deepEqual(searchFocus(shown(), 'login needle').sort(), []);
      assert.deepEqual(searchFocus(shown(), 'needle').sort(), ['ghost:/hidden-needle']);
      assert.deepEqual(searchFocus(shown(), 'in').sort(), ['login-flow', 'settings']);
    });

    test('is empty when nothing is found, or nothing is searched', () => {
      for (const query of ['nothing-here', '', ' ']) assert.deepEqual(searchFocus(shown(), query), [], JSON.stringify(query));
    });
  });
});

describe('toggleSelection', () => {
  test('a tap on the selected card clears the selection', () => {
    assert.equal(toggleSelection('a', 'a'), undefined);
  });

  test('a tap on another card selects it', () => {
    assert.equal(toggleSelection('a', 'b'), 'b');
    assert.equal(toggleSelection(undefined, 'b'), 'b');
  });
});

describe('hover', () => {
  const K = 'a b';
  const hovering = (...events: HoverEvent[]) => events.reduce(hoverAfter, hoverAfter(undefined, { type: 'enter', slug: 'a', shownKey: K }));

  test('traces the card the pointer rests on, while the same cards are shown', () => {
    assert.equal(tracedSlug(undefined, hovering(), K), 'a');
  });

  test('a selected card wins over the hovered one', () => {
    assert.equal(tracedSlug('b', hovering(), K), 'b');
  });

  test('leaving the card, leaving the pane, or any move or fit drops the hover', () => {
    for (const type of ['leave', 'paneLeave', 'move'] as const) assert.equal(hovering({ type }), undefined, type);
  });

  test('a change of the cards shown drops the hover, so it is gone when the same cards come back', () => {
    const hover = hovering({ type: 'shown', shownKey: 'a' }, { type: 'shown', shownKey: K });
    assert.equal(hover, undefined);
    assert.equal(tracedSlug(undefined, hover, K), undefined);
  });

  test('the same cards shown again keep the hover', () => {
    assert.equal(tracedSlug(undefined, hovering({ type: 'shown', shownKey: K }), K), 'a');
  });

  test('does not trace under another set of cards before the change is seen', () => {
    assert.equal(tracedSlug(undefined, hovering(), 'a'), undefined);
  });
});

describe('Zoom to active', () => {
  const ids = ['a', 'b'];
  const after = (...events: ZoomEvent[]) => events.reduce(zoomedAfter, false);

  test('a click presses it, and a second click releases it', () => {
    assert.equal(after({ type: 'click', ids }), true);
    assert.equal(after({ type: 'click', ids }, { type: 'click', ids }), false);
  });

  test('any other fit, or a move by hand, releases it', () => {
    for (const type of ['fit', 'move'] as const) assert.equal(after({ type: 'click', ids }, { type }), false, type);
  });

  test('stays pressed while some task is active', () => {
    assert.equal(after({ type: 'click', ids }, { type: 'active', ids: ['c'] }), true);
  });

  test('is released when no task is active, and a click then does not press it', () => {
    assert.equal(after({ type: 'click', ids }, { type: 'active', ids: [] }), false);
    assert.equal(after({ type: 'click', ids: [] }), false);
  });

  test('a released button stays released when tasks become active', () => {
    assert.equal(after({ type: 'active', ids }), false);
  });
});

describe('Overlays of the graph', () => {
  const after = (...events: OverlayEvent[]) => events.reduce<GraphOverlay | undefined>(overlayAfter, undefined);
  const toggle = (overlay: GraphOverlay): OverlayEvent => ({ type: 'toggle', overlay });
  const compactWithProblems: OverlayEvent = { type: 'shown', compact: true, problems: 2 };

  test('a press on its button opens an overlay, and a second press closes it', () => {
    for (const overlay of ['filters', 'problems'] as const) {
      assert.equal(after(toggle(overlay)), overlay);
      assert.equal(after(toggle(overlay), toggle(overlay)), undefined);
    }
  });

  test('one is open at a time: opening the other closes the first', () => {
    assert.equal(after(toggle('filters'), toggle('problems')), 'problems');
    assert.equal(after(toggle('problems'), toggle('filters')), 'filters');
  });

  test('a dismiss closes the open one, and leaves none open as it is', () => {
    for (const overlay of ['filters', 'problems'] as const) assert.equal(after(toggle(overlay), { type: 'dismiss' }), undefined, overlay);
    assert.equal(after({ type: 'dismiss' }), undefined);
  });

  test('stays open while the view can still show it', () => {
    assert.equal(after(toggle('filters'), compactWithProblems), 'filters');
    assert.equal(after(toggle('problems'), compactWithProblems), 'problems');
    assert.equal(after(compactWithProblems), undefined);
  });

  test('the filter drawer closes when the layout turns wide, where the filters sit in a row', () => {
    assert.equal(after(toggle('filters'), { type: 'shown', compact: false, problems: 2 }), undefined);
  });

  test('the problems list stays open in the wide layout', () => {
    assert.equal(after(toggle('problems'), { type: 'shown', compact: false, problems: 2 }), 'problems');
  });

  test('the problems list closes with the last problem, and stays shut when problems return', () => {
    const none: OverlayEvent = { type: 'shown', compact: true, problems: 0 };
    assert.equal(after(toggle('problems'), none), undefined);
    assert.equal(after(toggle('problems'), none, compactWithProblems), undefined);
  });

  test('the filter drawer stays open when the last problem goes', () => {
    assert.equal(after(toggle('filters'), { type: 'shown', compact: true, problems: 0 }), 'filters');
  });
});

describe('keptInView', () => {
  const tall = { width: 700, height: 840 };
  const short = { width: 700, height: 460 };
  const still = { x: 0, y: 0, zoom: 1 };
  const card = (y: number, height = 108) => ({ x: 100, y, width: 260, height });

  test('a card the smaller pane would hide moves up until it is whole, with a margin under it', () => {
    assert.deepEqual(keptInView(still, tall, short, card(600)), { x: 0, y: 460 - IN_VIEW_MARGIN - 708, zoom: 1 });
  });

  test('a card the smaller pane would cut off moves up too', () => {
    assert.deepEqual(keptInView(still, tall, short, card(400)), { x: 0, y: 460 - IN_VIEW_MARGIN - 508, zoom: 1 });
  });

  test('a card still whole in the smaller pane stays: the same viewport comes back', () => {
    assert.equal(keptInView(still, tall, short, card(100)), still);
  });

  test('a whole card stays however near the edge it ends: the margin is only for a card that has to move', () => {
    assert.equal(keptInView(still, tall, short, card(345)), still, '7 px above the edge');
    assert.equal(keptInView(still, tall, short, card(352)), still, 'on the edge');
    assert.equal(keptInView(still, { width: 800, height: 280 }, { width: 490, height: 280 }, { x: 225, y: 100, width: 260, height: 108 }), still, '5 px from the side edge');
  });

  test('a card cut by one pixel moves until it has the whole margin', () => {
    assert.deepEqual(keptInView(still, tall, short, card(353)), { x: 0, y: 460 - IN_VIEW_MARGIN - 461, zoom: 1 });
  });

  test('reads the card through the pan and the zoom, and never zooms', () => {
    // drawn from 1400 * 0.5 - 200 = 500 down to 554
    assert.deepEqual(keptInView({ x: -50, y: -200, zoom: 0.5 }, tall, short, card(1400)), { x: -50, y: -200 + (460 - IN_VIEW_MARGIN - 554), zoom: 0.5 });
  });

  test('a card that was out of view stays out of view', () => {
    assert.equal(keptInView(still, tall, short, card(900)), still);
    assert.equal(keptInView(still, tall, short, card(-200)), still);
    assert.equal(keptInView(still, tall, short, { ...card(600), x: 900 }), still, 'off to the side');
  });

  test('a pane that grew, or kept its size, moves nothing', () => {
    assert.equal(keptInView(still, short, tall, card(600)), still);
    assert.equal(keptInView(still, short, short, card(400)), still);
  });

  test('a card taller than the pane moves up only until its top reaches the margin', () => {
    assert.deepEqual(keptInView(still, tall, short, card(300, 600)), { x: 0, y: IN_VIEW_MARGIN - 300, zoom: 1 });
  });

  test('a card whose top is already cut off does not move', () => {
    assert.equal(keptInView(still, tall, short, card(-50, 700)), still);
  });

  test('a pane that shrank sideways moves the card left', () => {
    const wide = { width: 800, height: 280 };
    const narrow = { width: 490, height: 280 };
    assert.deepEqual(keptInView(still, wide, narrow, { x: 500, y: 100, width: 260, height: 108 }), { x: 490 - IN_VIEW_MARGIN - 760, y: 0, zoom: 1 });
  });
});

describe('paneWatchAfter', () => {
  const tall = { width: 700, height: 840 };
  const short = { width: 700, height: 460 };
  const shorter = { width: 700, height: 300 };
  type Look = [pane: PaneWatch['pane'], panelOpen: boolean];

  /** What each later look at the pane hands over, from a watch that starts at the first one. */
  const handedOver = ([pane, panelOpen]: Look, ...later: Look[]) => {
    let watch: PaneWatch = { pane, panelOpen };
    return later.map((look) => {
      const next = paneWatchAfter(watch, ...look);
      watch = next.watch;
      return next.openedOver;
    });
  };

  test('the panel opens, the pane takes its new size, and the size from before comes out', () => {
    assert.deepEqual(handedOver([tall, false], [tall, true], [short, true]), [undefined, tall]);
  });

  test('it comes out once: a later resize under the open panel gives nothing', () => {
    assert.deepEqual(handedOver([tall, false], [tall, true], [short, true], [shorter, true]), [undefined, tall, undefined]);
  });

  test('a resize with no opening before it gives nothing, with the panel shut or open', () => {
    assert.deepEqual(handedOver([tall, false], [short, false], [tall, false]), [undefined, undefined]);
    assert.deepEqual(handedOver([tall, true], [short, true], [tall, true]), [undefined, undefined]);
  });

  test('an opening waits one look for the resize: after a look with none, a later resize, as of the window, gives nothing', () => {
    assert.deepEqual(handedOver([tall, false], [tall, true], [tall, true], [short, true]), [undefined, undefined, undefined]);
  });

  test('a panel shut again before the pane changed size is forgotten', () => {
    assert.deepEqual(handedOver([tall, false], [tall, true], [tall, false], [short, false]), [undefined, undefined, undefined]);
  });

  test('the panel closing gives nothing, though the pane changes size', () => {
    assert.deepEqual(handedOver([short, true], [short, false], [tall, false]), [undefined, undefined]);
  });

  test('a pane that changes size in the same look as the panel opens counts from its size before', () => {
    assert.deepEqual(handedOver([tall, false], [short, true]), [tall]);
  });

  test('each opening counts afresh', () => {
    assert.deepEqual(handedOver([tall, false], [tall, true], [short, true], [short, false], [tall, false], [tall, true], [shorter, true]), [undefined, tall, undefined, undefined, undefined, tall]);
  });
});

describe('tickedFilters', () => {
  const none: GraphFilters = { status: new Set(), state: new Set(), labels: new Set(), onlyParent: undefined };

  test('is zero with no chip ticked', () => {
    assert.equal(tickedFilters(none), 0);
    assert.equal(tickedFilters({ status: new Set(), labels: new Set(), onlyParent: undefined }), 0);
  });

  test('counts each ticked column, state and label', () => {
    assert.equal(tickedFilters({ ...none, status: new Set(['active', 'review']) }), 2);
    assert.equal(tickedFilters({ ...none, state: new Set(['ready']) }), 1);
    assert.equal(tickedFilters({ status: new Set(['active']), state: new Set(['ready', 'blocked']), labels: new Set(['ios', 'sync']), onlyParent: undefined }), 5);
  });

  test('leaves out "Only <slug> and its children", which has its own chip', () => {
    assert.equal(tickedFilters({ ...none, onlyParent: 'lead' }), 0);
  });
});

const waits = (...pairs: string[]) =>
  pairs.map((pair) => {
    const [source, target] = pair.split('->');
    return { source, target };
  });

const cycle = (...ids: string[]) => ({ ids, cycle: true });

describe('waitLoops', () => {
  test('two tasks that wait on each other are one loop', () => {
    assert.deepEqual(waitLoops(waits('b->a', 'a->b'), []), [cycle('a', 'b')]);
  });

  test('a loop of three follows the arrows, starting at its smallest id', () => {
    assert.deepEqual(waitLoops(waits('b->c', 'c->a', 'a->b'), []), [cycle('a', 'b', 'c')]);
    assert.deepEqual(waitLoops(waits('a->c', 'c->b', 'b->a'), []), [cycle('a', 'c', 'b')]);
  });

  test('a task that waits on itself is a loop of one', () => {
    assert.deepEqual(waitLoops([], ['x']), [cycle('x')]);
  });

  test('separate loops are each reported once, sorted by their first id', () => {
    assert.deepEqual(waitLoops(waits('e->d', 'd->e', 'b->a', 'a->b', 'b->c', 'c->f'), ['f']), [cycle('a', 'b'), cycle('d', 'e'), cycle('f')]);
  });

  test('waits with no cycle make no loop', () => {
    assert.deepEqual(waitLoops(waits('a->b', 'b->c', 'a->c'), []), []);
  });

  test('a loop through a ghost names the ghost by its id', () => {
    const far = `ghost:${LEDGER}/far`;
    assert.deepEqual(waitLoops([{ source: 'zed', target: far }, { source: far, target: 'zed' }], []), [cycle(far, 'zed')]);
  });

  test('a group that one cycle runs through is listed along that cycle, not in walk order', () => {
    assert.deepEqual(waitLoops(waits('a->b', 'b->a', 'a->c', 'c->b'), []), [cycle('a', 'c', 'b')]);
  });

  test('a group that no single cycle runs through is marked as no cycle and listed in the order a depth-first walk from its smallest id meets it', () => {
    assert.deepEqual(waitLoops(waits('a->b', 'b->a', 'a->c', 'c->a'), []), [{ ids: ['a', 'b', 'c'], cycle: false }]);
  });
});

describe('impliedWaits', () => {
  test('a wait a chain of two already implies names the task between', () => {
    assert.deepEqual(impliedWaits(waits('a->b', 'b->c', 'a->c')), [{ source: 'a', target: 'c', via: ['b'] }]);
  });

  test('never names a task waiting on itself, which is a loop, not an implied wait', () => {
    assert.deepEqual(impliedWaits(waits('a->a', 'b->a', 'a->b')), []);
  });

  test('names the shortest chain that implies it, the smaller id on a tie', () => {
    assert.deepEqual(impliedWaits(waits('a->b', 'b->c', 'c->d', 'a->f', 'f->d', 'a->e', 'e->d', 'a->d')), [{ source: 'a', target: 'd', via: ['e'] }]);
  });

  test('no wait is implied when none is redundant', () => {
    assert.deepEqual(impliedWaits(waits('a->b', 'b->a', 'b->c')), []);
  });

  test('drops the same waits transitiveReduction does, each with a real chain of waits', () => {
    const edges = waits('a->b', 'b->c', 'a->c', 'c->a', 'c->d', 'a->d', 'b->d', 'd->e', 'b->e', 'x->y', 'y->z', 'x->z');
    const key = ({ source, target }: { source: string; target: string }) => `${source}->${target}`;
    const kept = new Set(transitiveReduction(edges).map(key));
    const implied = impliedWaits(edges);
    assert.deepEqual(
      implied.map(key),
      edges.map(key).filter((k) => !kept.has(k)),
    );
    const all = new Set(edges.map(key));
    for (const { source, target, via } of implied) {
      assert.ok(via.length > 0, `${source}->${target}`);
      const chain = [source, ...via, target];
      for (let i = 1; i < chain.length; i++) assert.ok(all.has(`${chain[i - 1]}->${chain[i]}`), chain.join('->'));
    }
  });
});

describe('taskGraph problems', () => {
  const tasks = [
    task('a', { column: 'backlog', dependsOn: [awaits('b')] }),
    task('b', { column: 'backlog', dependsOn: [awaits('a')] }),
    task('c', { column: 'backlog', dependsOn: [awaits('c')] }),
    task('p'),
    task('q', { column: 'backlog', dependsOn: [awaits('p')] }),
    task('r', { column: 'backlog', dependsOn: [awaits('q'), awaits('p')] }),
  ];
  const filters = { status: new Set<never>(), labels: new Set<string>(), onlyParent: undefined };

  test('lists the waiting loops, a task waiting on itself among them, and each implied wait', () => {
    const graph = taskGraph(tasks, filters);
    assert.deepEqual(graph.problems, { loops: [cycle('a', 'b'), cycle('c')], implied: [{ source: 'p', target: 'r', via: ['q'] }] });
    assert.equal(graph.implied, graph.problems.implied.length);
  });

  test('a task that waits on itself and sits in a loop is listed as loops only, never as an implied wait', () => {
    const graph = taskGraph([task('a', { column: 'backlog', dependsOn: [awaits('a'), awaits('b')] }), task('b', { column: 'backlog', dependsOn: [awaits('a')] })], filters);
    assert.deepEqual(graph.problems, { loops: [cycle('a'), cycle('a', 'b')], implied: [] });
  });

  test('a loop through a task the filters hide names its ghost; a hidden task waiting on itself is left out', () => {
    const graph = graphOf(
      [
        task('a', { labels: ['mine'], dependsOn: [awaits('b')] }),
        task('b', { dependsOn: [awaits('a')] }),
        task('c', { dependsOn: [awaits('c')] }),
      ],
      { labels: new Set(['mine']) },
    );
    assert.deepEqual(graph.problems.loops, [cycle('a', 'ghost:/b')]);
  });

  test('the chip leads with loops, then counts implied waits', () => {
    const implied = (n: number) => Array.from({ length: n }, () => ({ source: 'a', target: 'c', via: ['b'] }));
    assert.equal(problemsLabel({ loops: [], implied: implied(3) }), '3 implied');
    assert.equal(problemsLabel({ loops: [cycle('a', 'b')], implied: implied(3) }), '1 loop · 3 implied');
    assert.equal(problemsLabel({ loops: [cycle('a', 'b'), cycle('c')], implied: [] }), '2 loops');
  });

  const collapsedLevel = (tasks: GraphTask[]) => taskGraph(tasks, filters, { collapsed: new Set(['p']) });

  test('a collapsed nest standing in for its children makes no loop that the tasks themselves do not', () => {
    const graph = collapsedLevel([
      task('p'),
      task('c1', { parent: 'p', column: 'backlog', dependsOn: [awaits('x')] }),
      task('c2', { parent: 'p' }),
      task('x', { column: 'backlog', dependsOn: [awaits('p')] }),
    ]);
    assert.deepEqual(graph.problems.loops, []);
  });

  test('a loop wholly inside a collapsed nest is still listed, by its tasks', () => {
    const graph = collapsedLevel([task('p'), task('c1', { parent: 'p', column: 'backlog', dependsOn: [awaits('c2')] }), task('c2', { parent: 'p', column: 'backlog', dependsOn: [awaits('c1')] })]);
    assert.deepEqual(graph.problems.loops, [cycle('c1', 'c2')]);
  });
});

describe('fitKeyOf', () => {
  const none: GraphFilters = { status: new Set(), state: new Set(), labels: new Set(), onlyParent: undefined };
  const keyOf = (filters: Partial<GraphFilters> = {}, showDone = false) => fitKeyOf({ ...none, ...filters }, showDone);

  test('changes with each filter', () => {
    const changes: Partial<GraphFilters>[] = [{ status: new Set(['active']) }, { state: new Set(['ready']) }, { labels: new Set(['ios']) }, { onlyParent: 'lead' }];
    for (const change of changes) assert.notEqual(keyOf(change), keyOf(), Object.keys(change)[0]);
  });

  test('changes when done tasks are folded or shown', () => {
    assert.notEqual(keyOf({}, true), keyOf({}, false));
  });

  test('reads a filter by what it holds, not by its order or which set holds it', () => {
    assert.equal(keyOf({ labels: new Set(['b', 'a']), status: new Set(['review', 'ready', 'active']) }), keyOf({ labels: new Set(['a', 'b']), status: new Set(['active', 'ready', 'review']) }));
  });
});

describe('taskGraph with the previous layout', () => {
  const none: GraphFilters = { status: new Set(), labels: new Set(), onlyParent: undefined };
  const waiting = (slug: string, ...on: string[]) => task(slug, { dependsOn: on.map((s) => awaits(s)) });
  const laidOut = (tasks: GraphTask[], previous?: TaskGraph<GraphTask>) => taskGraph(tasks, none, previous && { previous: layoutOf(previous) });
  const leftToRight = (graph: TaskGraph<GraphTask>, ...slugs: string[]) => {
    const [first, ...rest] = slugs.map((slug) => nodeOf(graph, slug).position);
    assert.ok(
      rest.every((p) => p.y === first.y),
      `${slugs.join(', ')} share a row`,
    );
    return [...slugs].sort((a, b) => nodeOf(graph, a).position.x - nodeOf(graph, b).position.x).join(' ');
  };

  test('a refresh keeps the left-to-right order of cards in a row whose unblocks order holds', () => {
    const start = [waiting('a'), waiting('b'), waiting('c'), waiting('d', 'a', 'b'), waiting('e', 'a', 'c')];
    const first = laidOut(start);
    assert.equal(leftToRight(first, 'a', 'b', 'c'), 'b a c');
    const changed = [...start, waiting('z', 'a')];
    assert.equal(leftToRight(laidOut(changed), 'a', 'b', 'c'), 'a b c', 'laid out afresh, the row is reordered');
    assert.equal(leftToRight(laidOut(changed, first), 'a', 'b', 'c'), 'b a c');
  });

  test("a card whose unblocks count rises above another's moves ahead of it on a refresh", () => {
    const start = [waiting('a'), waiting('b'), waiting('c', 'a'), waiting('d', 'b')];
    const first = laidOut(start);
    assert.equal(leftToRight(first, 'a', 'b'), 'a b');
    const refreshed = laidOut([...start, waiting('e', 'b'), waiting('f', 'b')], first);
    assert.equal(leftToRight(refreshed, 'a', 'b'), 'b a');
  });

  // m, drawn in the top row, starts waiting on n and drops a row: its old x says nothing about its new row.
  const dropping = [waiting('n'), waiting('p'), waiting('c1', 'p'), waiting('c2', 'p'), waiting('k', 'n'), waiting('m'), waiting('x1', 'm'), waiting('x2', 'm'), waiting('x3', 'm')];
  const rowOf = (graph: TaskGraph<GraphTask>, slug: string) => nodeOf(graph, slug).position.y;

  test('a card that changes row on a refresh takes the fresh order among its new rowmates, which keep theirs', () => {
    const start = [...dropping, waiting('c3', 'p'), waiting('c4', 'p')];
    const first = laidOut(start);
    assert.notEqual(rowOf(first, 'm'), rowOf(first, 'c1'));
    assert.equal(leftToRight(first, 'c1', 'c2', 'c3', 'c4', 'k'), 'c1 c2 c3 c4 k');
    const changed = start.map((t) => (t.slug === 'm' ? waiting('m', 'n') : t));
    assert.equal(leftToRight(laidOut(changed), 'c1', 'c2', 'c3', 'c4', 'k', 'm'), 'k c1 m c2 c3 c4');
    assert.equal(leftToRight(laidOut(changed, first), 'c1', 'c2', 'c3', 'c4', 'k', 'm'), 'c1 m c2 c3 c4 k');
  });

  const board = [
    waiting('a'),
    waiting('b'),
    waiting('c', 'a', 'b'),
    waiting('d', 'a'),
    task('lead', { column: 'backlog', children: [child('k1', 'backlog'), child('k2', 'backlog')] }),
    task('k1', { column: 'backlog', parent: 'lead', dependsOn: [awaits('a'), { slug: 'lib', repo: LEDGER }] }),
    task('k2', { column: 'backlog', parent: 'lead', dependsOn: [awaits('k1')] }),
    task('old', { column: 'retired' }),
    waiting('e', 'old'),
    task('loose', { column: 'backlog' }),
  ];

  test('no previous layout, or an empty one, gives the graph laid out without it', () => {
    const fresh = taskGraph(board, none);
    assert.deepEqual(taskGraph(board, none, { previous: undefined }), fresh);
    assert.deepEqual(taskGraph(board, none, { previous: new Map() }), fresh);
  });

  test('a refresh with nothing changed moves nothing', () => {
    const fresh = laidOut(board);
    assert.deepEqual(laidOut(board, fresh), fresh);
  });
});

describe('taskGraph with a row width', () => {
  const none: GraphFilters = { status: new Set(), labels: new Set(), onlyParent: undefined };
  const waiters = Array.from({ length: 10 }, (_, i) => task(`w${i}`, { dependsOn: [awaits('root')] }));
  // the sink waits for every waiter, so without a width they stack in one column above it
  const levelOne = [task('root'), ...waiters, task('sink', { dependsOn: waiters.map((w) => awaits(w.slug)) })];
  const unlinked = (count: number) => Array.from({ length: count }, (_, i) => task(`u${i}`));
  /** How many of `slugs` sit on each line, top to bottom. */
  const lines = (graph: TaskGraph<GraphTask>, slugs: string[]) => {
    const perY = new Map<number, number>();
    for (const slug of slugs) perY.set(nodeOf(graph, slug).position.y, (perY.get(nodeOf(graph, slug).position.y) ?? 0) + 1);
    return [...perY].sort(([a], [b]) => a - b).map(([, n]) => n);
  };
  const slugs = (tasks: GraphTask[]) => tasks.map((t) => t.slug);

  test('a level row longer than the width wraps into lines of at most that many cards', () => {
    assert.deepEqual(lines(taskGraph(levelOne, none, { columns: 3 }), slugs(waiters)), [3, 3, 3, 1]);
  });

  test('a wrapped level row keeps the left-to-right order it has on one line', () => {
    const order = (columns: number) => readingOrder(taskGraph(levelOne, none, { columns }).nodes.filter((n) => n.id.startsWith('w')));
    assert.deepEqual(order(3), order(12));
  });

  test('a level row no longer than the width is one line, even past eight cards', () => {
    assert.deepEqual(lines(taskGraph(levelOne, none, { columns: 12 }), slugs(waiters)), [10]);
  });

  test('the Not linked grid has exactly as many columns as the width, below the usual minimum', () => {
    const graph = taskGraph(unlinked(5), none, { columns: 2 });
    assert.deepEqual(lines(graph, slugs(unlinked(5))), [2, 2, 1]);
  });

  test('a width below one is a width of one', () => {
    assert.deepEqual(lines(taskGraph(unlinked(3), none, { columns: 0 }), slugs(unlinked(3))), [1, 1, 1]);
  });

  const kids = Array.from({ length: 12 }, (_, i) => task(`k${i}`, { parent: 'p' }));
  const oneNest = [task('p', { children: kids.map((k) => child(k.slug)) }), ...kids];
  const siblings = ['a', 'b', 'c', 'd'];
  const nestOfNests = [
    task('top', { children: siblings.map((s) => child(s)) }),
    ...siblings.flatMap((s) => [task(s, { parent: 'top', children: [child(`${s}1`), child(`${s}2`)] }), task(`${s}1`, { parent: s }), task(`${s}2`, { parent: s })]),
  ];

  test('the children of an open nest wrap into lines of at most the width', () => {
    assert.deepEqual(lines(taskGraph(oneNest, none, { columns: 3 }), slugs(kids)), [3, 3, 3, 3]);
  });

  test('sibling nests inside a nest wrap into lines of at most the width', () => {
    assert.deepEqual(lines(taskGraph(nestOfNests, none, { columns: 2 }), siblings), [2, 2]);
  });

  test('with no width, a nest keeps its own layout', () => {
    assert.deepEqual(lines(taskGraph(oneNest, none), slugs(kids)), [12]);
    assert.deepEqual(lines(taskGraph(nestOfNests, none), siblings), [4]);
  });
});

describe('fittedColumns', () => {
  const none: GraphFilters = { status: new Set(), labels: new Set(), onlyParent: undefined };
  const tasks = [task('root'), ...Array.from({ length: 10 }, (_, i) => task(`w${i}`, { dependsOn: [awaits('root')] })), ...Array.from({ length: 12 }, (_, i) => task(`u${i}`))];

  test('a wide pane gets a wider row than a tall one', () => {
    assert.ok(fittedColumns(tasks, none, {}, 4) > fittedColumns(tasks, none, {}, 0.25));
  });

  const kids = Array.from({ length: 12 }, (_, i) => task(`k${i}`, { parent: 'p' }));
  const oneNest = [task('p', { children: kids.map((k) => child(k.slug)) }), ...kids];

  test('a graph that is one open nest fits a tall pane with a nest narrower than its own layout', () => {
    const box = (columns?: number) => {
      const { width, height } = nodeOf(taskGraph(oneNest, none, { columns }), 'p');
      return { width: width!, height: height! };
    };
    const fitted = box(fittedColumns(oneNest, none, {}, 600 / 1200));
    assert.ok(fitted.height > fitted.width);
    assert.ok(fitted.width < box().width);
  });

  test('a graph that is one open nest gets a wider row in a wide pane than in a tall one', () => {
    assert.ok(fittedColumns(oneNest, none, {}, 4) > fittedColumns(oneNest, none, {}, 600 / 1200));
  });

  test('a graph with no cards gets a width of one', () => {
    assert.equal(fittedColumns([], none, {}, 2), 1);
  });
});

// These check the React Flow settings: no test here runs in a browser to scroll for real
describe('Scroll settings of the graph', () => {
  test('React Flow pans on scroll', () => {
    assert.equal(SCROLL.panOnScroll, true);
  });

  test('React Flow watches no zoom key: a held key reaches it only while the page has keyboard focus', () => {
    assert.equal(SCROLL.zoomActivationKeyCode, null);
  });

  test('A scroll with Command held becomes the same scroll with Control held, which React Flow zooms', () => {
    const scroll = { deltaX: 3, deltaY: -40, deltaMode: 0, clientX: 120, clientY: 80, shiftKey: true, altKey: false };
    assert.deepEqual(controlScrollFor({ ...scroll, metaKey: true, ctrlKey: false }), { ...scroll, metaKey: false, ctrlKey: true });
  });

  test('A scroll without Command, or with Control already held, stays as it is', () => {
    const scroll = { deltaX: 0, deltaY: 40, deltaMode: 0, clientX: 0, clientY: 0, shiftKey: false, altKey: false };
    assert.equal(controlScrollFor({ ...scroll, metaKey: false, ctrlKey: false }), undefined);
    assert.equal(controlScrollFor({ ...scroll, metaKey: false, ctrlKey: true }), undefined);
    assert.equal(controlScrollFor({ ...scroll, metaKey: true, ctrlKey: true }), undefined);
  });
});
