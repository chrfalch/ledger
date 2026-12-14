import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import ELK, { type ElkNode } from 'elkjs/lib/elk.bundled.js';
import type { BoardTask, TaskColumn } from '../../tools/ledger/board.ts';
import { CARD_STATES, cardState } from './cardstate.ts';
import {
  BAND_PADDING,
  blockedBy,
  COMPACT_HEIGHT,
  dependencyLevels,
  COMPACT_WIDTH,
  fitKey,
  fitKeyOf,
  fittedWidthBound,
  hoverAfter,
  impliedWaits,
  IN_VIEW_MARGIN,
  keptInView,
  layoutAfter,
  layoutGraph,
  layoutOf,
  overlayAfter,
  paneWatchAfter,
  problemsLabel,
  relayoutKey,
  SCROLL,
  controlScrollFor,
  searchFocus,
  shapeKey,
  taskGraph,
  tickedFilters,
  toggleSelection,
  tracedSlug,
  transitiveReduction,
  waitLoops,
  withSearch,
  edgeTip,
  withSelection,
  type Drawn,
  type GraphFilters,
  type GraphLayoutOptions,
  type GraphOverlay,
  type GraphTask,
  type HoverEvent,
  type LaidOutGraph,
  type OverlayEvent,
  type PaneWatch,
  type TaskGraph,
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

const laidOutOf = (tasks: GraphTask[], filters: Partial<GraphFilters> = {}, options?: GraphLayoutOptions) => layoutGraph(graphOf(tasks, filters), options);

const selecting = (selected: string | undefined, tasks: GraphTask[], filters: Partial<GraphFilters> = {}) => withSelection(graphOf(tasks, filters), selected);

type GraphNode = TaskGraph<GraphTask>['nodes'][number];
type LaidOut = LaidOutGraph<GraphTask>;
type LaidNode = LaidOut['nodes'][number];

/** Each node's kind, slug and repo, and its band: "task one (working)", "ghost lib in github.com/chrfalch/ledger (working)". */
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

const nodeOf = <N extends GraphNode>(graph: { nodes: N[] }, slug: string) => graph.nodes.find((n) => n.type === 'task' && n.data.task.slug === slug)!;

const groupsOf = (graph: LaidOut) => graph.unlinked?.groups.map(({ band, title, count }) => [band, title, count]);

const levelRow = (graph: LaidOut, level: number) => graph.bands.find((b) => b.root === `level:${level}`)!;
const isInside = (n: LaidNode, { top, bottom }: { top: number; bottom: number }) => n.position.y > top && n.position.y < bottom;
const labelOf = (n: GraphNode) => (n.type === 'task' ? n.data.task.slug : `~${n.data.slug}`);

/** Each node's slug and how many unfinished tasks wait for it: "lib 2", "~far 1". */
const unblocksOf = (graph: TaskGraph<GraphTask>) => graph.nodes.map((n) => `${n.type === 'task' ? n.data.task.slug : `~${n.data.slug}`} ${n.data.unblocks}`).sort();

/** Slugs in reading order: top to bottom, then left to right. */
const readingOrder = (nodes: LaidNode[]) =>
  [...nodes].sort((a, b) => a.position.y - b.position.y || a.position.x - b.position.x).map((n) => (n.type === 'task' ? n.data.task.slug : `~${n.data.slug}`));

const awaits = (slug: string, done = false) => ({ slug, repo: null, done });

/** Where every ELK the layout makes finds `layout`, so a test can watch or replace it with `t.mock.method`. */
const elkPrototype: InstanceType<typeof ELK> = Object.getPrototypeOf(new ELK());

describe('taskGraph', () => {
  describe('bands', () => {
    test('a retired or done task is done, a backlog task is ready or blocked by what it waits for, a parked one is parked, and every other task is working', () => {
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
        'task active (working)',
        'task cleared (ready)',
        'task done (done)',
        'task free (ready)',
        'task lost (working)',
        'task parked (parked)',
        'task retired (done)',
        'task selfish (ready)',
        'task selfish-stuck (blocked)',
        'task stuck (blocked)',
        'task unknown (blocked)',
        'task waiting (working)',
      ]);
    });

    test('a blocked task names what it waits for that is not done, itself left out', () => {
      const stuck = task('stuck', {
        column: 'backlog',
        dependsOn: [awaits('stuck'), awaits('open'), awaits('shipped', true), { slug: 'far', repo: LEDGER }, { slug: 'stuck', repo: LEDGER }],
      });
      assert.deepEqual(blockedBy(stuck), ['open', 'far', 'stuck']);
    });

    test('a backlog parent takes its band from its children: ready to close when all are finished, working while one moves, parked when the rest are parked', () => {
      const graph = graphOf([
        task('started', { column: 'backlog', children: [child('kid', 'backlog'), child('far', 'active', LEDGER)], dependsOn: [awaits('open')] }),
        task('finished-kid', { column: 'backlog', children: [child('old', 'retired'), child('done-kid', 'done')], dependsOn: [awaits('open')] }),
        task('set-aside', { column: 'backlog', children: [child('old', 'retired'), child('aside', 'parked')] }),
        task('half-done', { column: 'backlog', children: [child('old', 'retired'), child('kid', 'backlog')] }),
        task('unstarted', { column: 'backlog', children: [child('kid', 'backlog')] }),
        task('unstarted-blocked', { column: 'backlog', children: [child('kid', 'backlog')], dependsOn: [awaits('open')] }),
        task('open'),
      ]);
      assert.deepEqual(nodesOf(graph), [
        'task finished-kid (ready-to-close)',
        'task half-done (ready)',
        'task open (working)',
        'task set-aside (parked)',
        'task started (working)',
        'task unstarted (ready)',
        'task unstarted-blocked (blocked)',
      ]);
    });

    test('a task marked done is in the done band and has the done card state, whatever its column', () => {
      const tasks = [task('merged', { status: 'done' }), task('pr-open', { column: 'ready', status: 'done' }), task('reviewed', { column: 'review', status: 'done' })];
      assert.deepEqual(nodesOf(graphOf(tasks)), ['task merged (done)', 'task pr-open (done)', 'task reviewed (done)']);
      for (const t of tasks) assert.equal(cardState(t), 'done', t.slug);
    });

    test("every card's band is its card state, and the bands are the card states", () => {
      const tasks = [
        task('retired', { column: 'retired' }),
        task('marked-done', { status: 'done' }),
        task('reviewing', { column: 'review' }),
        task('opened', { column: 'ready' }),
        task('closing', { column: 'backlog', children: [child('gone', 'retired')] }),
        task('busy'),
        task('moving', { column: 'backlog', children: [child('kid', 'active')] }),
        task('aside', { column: 'parked' }),
        task('aside-parent', { column: 'backlog', children: [child('stopped', 'parked')] }),
        task('free', { column: 'backlog' }),
        task('stuck', { column: 'backlog', dependsOn: [awaits('busy')] }),
      ];
      const nodes = graphOf(tasks).nodes.filter((n) => n.type === 'task');
      for (const n of nodes) assert.equal(n.data.band, cardState(n.data.task), n.id);
      assert.deepEqual(new Set(nodes.map((n) => n.data.band)), new Set(CARD_STATES));
    });

    test('a task ready for review and one in review each have their own band', () => {
      assert.deepEqual(nodesOf(graphOf([task('opened', { column: 'ready' }), task('reviewing', { column: 'review' })])), [
        'task opened (ready-for-review)',
        'task reviewing (review)',
      ]);
    });

    test('a board with nothing to show has no band and no Not linked section', async () => {
      const graph = await laidOutOf([]);
      assert.deepEqual([graph.nodes, graph.edges, graph.bands, graph.unlinked], [[], [], [], null]);
    });
  });

  describe('not linked', () => {
    test('groups the bands in the order Done, Working, Ready for review, Ready to close, In review, Ready to start, Parked', async () => {
      const graph = await laidOutOf([
        task('aside', { column: 'parked' }),
        task('free', { column: 'backlog' }),
        task('reviewing', { column: 'review' }),
        task('closing', { column: 'backlog', children: [child('gone', 'retired')] }),
        task('opened', { column: 'ready' }),
        task('busy'),
        task('shipped', { column: 'retired' }),
      ]);
      assert.deepEqual(groupsOf(graph), [
        ['done', 'Done', 1],
        ['working', 'Working', 1],
        ['ready-for-review', 'Ready for review', 1],
        ['ready-to-close', 'Ready to close', 1],
        ['review', 'In review', 1],
        ['ready', 'Ready to start', 1],
        ['parked', 'Parked', 1],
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

    test('a card with no drawn arrow goes to a Not linked section below the levels, split by band, each part counted', async () => {
      const graph = await laidOutOf(tasks);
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
        ['ready', 'Ready to start', 2],
        ['parked', 'Parked', 1],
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

    test('a card whose only arrow runs to a ghost is linked', async () => {
      const graph = await laidOutOf(tasks);
      assert.ok(isInside(nodeOf(graph, 'remote'), levelRow(graph, 1)));
      assert.equal(graph.unlinked?.groups.find((g) => g.band === 'working'), undefined);
    });

    test('cards with no arrow wrap into rows of the grid, below the levels', async () => {
      const done = Array.from({ length: 12 }, (_, i) => task(`done-${String(i).padStart(2, '0')}`, { column: 'retired' }));
      const graph = await laidOutOf([...done, task('a'), task('b', { dependsOn: [awaits('a')] })]);
      const rows = new Set(done.map((d) => nodeOf(graph, d.slug).position.y));
      assert.ok(rows.size >= 3, `${rows.size} rows`);
      assert.ok([...rows].every((y) => y > graph.bands.at(-1)!.bottom), 'below the last level');
    });

    test('leave out an empty group, and the whole section when every card is linked', async () => {
      assert.deepEqual(groupsOf(await laidOutOf([task('a'), task('b', { dependsOn: [awaits('a')] }), task('old', { column: 'retired' })])), [['done', 'Done', 1]]);
      assert.equal((await laidOutOf([task('a'), task('b', { dependsOn: [awaits('a')] })])).unlinked, null);
    });

    test('a group is a grid in slug order, wrapped into rows', async () => {
      const slugs = Array.from({ length: 12 }, (_, i) => `done-${String(i).padStart(2, '0')}`);
      const graph = await laidOutOf([...slugs].reverse().map((slug) => task(slug, { column: 'retired' })));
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

    test('inside a band, a rank lists the task that unblocks more first', async () => {
      const graph = await laidOutOf([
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

    test('with no card selected, a parent and its child still have a parent edge, added after the layout', () => {
      const tasks = [task('parent', { children: [child('kid')] }), task('kid', { parent: 'parent' })];
      assert.deepEqual(edgesOf(graphOf(tasks)), []);
      assert.deepEqual(edgesOf(selecting(undefined, tasks)), ['parent: parent -> kid']);
    });

    test('a selected card has a parent edge from parent to child, dashed and with no arrow', () => {
      const graph = selecting('kid', [task('parent', { children: [child('kid')] }), task('kid', { parent: 'parent' })]);
      assert.deepEqual(edgesOf(graph), ['parent: parent -> kid']);
      const [edge] = graph.edges;
      assert.equal(edge.markerEnd, undefined);
      assert.match(edge.className ?? '', /\bparent\b/);
    });

    test('each parent link between two cards is one edge, whichever card is selected', () => {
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
      assert.deepEqual(edgesOf(selecting('kid', tasks)), ['parent: grandparent -> parent']);
      assert.deepEqual(edgesOf(selecting('parent', tasks)), ['parent: grandparent -> parent']);
    });

    test('no parent edge goes to a relative the filters hide, to one past the limit, or to one in another repo', () => {
      const tasks = [
        task('parent', { children: [child('kid'), child('hidden-kid'), child('old', 'retired'), child('far', 'active', LEDGER)], labels: ['mine'] }),
        task('kid', { parent: 'parent', labels: ['mine'] }),
        task('hidden-kid', { parent: 'parent', labels: ['other'] }),
        task('old', { column: 'retired', parent: 'parent', pastLimit: true, labels: ['mine'] }),
        task('orphan', { parent: { slug: 'umbrella', elsewhere: true, repo: LEDGER }, labels: ['mine'] }),
      ];
      const filters = { labels: new Set(['mine']) };
      assert.deepEqual(edgesOf(selecting('parent', tasks, filters)), ['parent: parent -> kid']);
      assert.deepEqual(edgesOf(selecting('hidden-kid', tasks, filters)), ['parent: parent -> kid']);
      assert.deepEqual(edgesOf(selecting('orphan', tasks, filters)), ['parent: parent -> kid']);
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
      assert.deepEqual([nodesOf(graph), edgesOf(graph)], [['task a (working)'], []]);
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

    test('slugs named like object properties are laid out as any other', async () => {
      const graph = await laidOutOf([task('constructor', { dependsOn: [{ slug: 'toString', repo: null }] }), task('toString')]);
      assert.deepEqual(edgesOf(graph), ['waits: toString -> constructor']);
      assert.ok(nodeOf(graph, 'toString').position.y < nodeOf(graph, 'constructor').position.y);
    });
  });

  describe('edge tips', () => {
    const tipsOf = (graph: TaskGraph<GraphTask>) => {
      const name = (id: string) => {
        const n = graph.nodes.find((node) => node.id === id)!;
        return n.type === 'task' ? n.data.task.slug : n.data.slug;
      };
      return graph.edges.map((e) => edgeTip(e, name)).sort();
    };

    test('a parent line says which task is the parent and that it is not a wait', () => {
      assert.deepEqual(tipsOf(selecting(undefined, [task('parent', { children: [child('kid')] }), task('kid', { parent: 'parent' })])), [
        'Dashed line: parent is the parent task of kid. It is not a wait.',
      ]);
    });

    test('an open wait says who waits for whom, and a met wait that the task waited for is done', () => {
      const tasks = [task('lib'), task('app', { dependsOn: [{ slug: 'lib', repo: null }] }), task('old', { column: 'retired' }), task('new', { dependsOn: [{ slug: 'old', repo: null }] })];
      assert.deepEqual(tipsOf(selecting(undefined, tasks)), ['app waits for lib: it can start once lib is done.', 'new waited for old, which is done.']);
    });

    test('a wait on the parent says it is also the parent, and a wait on a ghost names the ghost', () => {
      const tasks = [task('parent', { children: [child('kid')] }), task('kid', { parent: 'parent', dependsOn: [{ slug: 'parent', repo: null }, { slug: 'lib', repo: LEDGER }] })];
      assert.deepEqual(tipsOf(selecting(undefined, tasks)), [
        'kid waits for lib: it can start once lib is done.',
        'kid waits for parent: it can start once parent is done. parent is also the parent task of kid.',
      ]);
    });
  });

  describe('ghosts', () => {
    test("another repo's dependency becomes a ghost in the working band, apart from a same-named task here", () => {
      const graph = graphOf([task('one', { dependsOn: [{ slug: 'two', repo: LEDGER }, { slug: 'two', repo: null }] }), task('two')]);
      assert.deepEqual(nodesOf(graph), ['ghost two in github.com/chrfalch/ledger (working)', 'task one (working)', 'task two (working)']);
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
        assert.deepEqual([nodesOf(graph), edgesOf(graph)], [['task kid (working)'], []], `selected: ${selected}`);
      }
    });

    test('a parent or child in another repo is no ghost, selected or not', () => {
      const tasks = [
        task('kid', { parent: { slug: 'umbrella', elsewhere: true, repo: LEDGER } }),
        task('parent', { children: [child('far', 'retired', LEDGER), child('near', 'backlog', LEDGER)] }),
      ];
      for (const selected of [undefined, 'kid', 'parent']) {
        const graph = selecting(selected, tasks);
        assert.deepEqual([nodesOf(graph), edgesOf(graph)], [['task kid (working)', 'task parent (working)'], []], `selected: ${selected}`);
      }
    });

    test('a dependency the board does not have is a done ghost when it is done, and working when it is not', () => {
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
        'ghost open in github.com/chrfalch/ledger (working)',
        'ghost shipped in github.com/chrfalch/ledger (done)',
        'task one (working)',
      ]);
    });

    test("an unfinished dependency in another repo that a task lists as a child takes the child's band", () => {
      const graph = graphOf([
        task('kid', { dependsOn: [{ slug: 'far', repo: LEDGER }, { slug: 'near', repo: LEDGER }] }),
        task('parent', { column: 'backlog', children: [child('far', 'retired', LEDGER), child('near', 'backlog', LEDGER)] }),
      ]);
      assert.deepEqual(nodesOf(graph), ['ghost far in github.com/chrfalch/ledger (done)', 'ghost near in github.com/chrfalch/ledger (ready)', 'task kid (working)', 'task parent (ready)']);
    });

    test("a ghost child marked done or parked takes the band of that status", () => {
      const graph = graphOf([
        task('kid', { dependsOn: [{ slug: 'merged', repo: LEDGER }, { slug: 'aside', repo: LEDGER }] }),
        task('parent', { column: 'backlog', children: [child('merged', 'done', LEDGER), child('aside', 'parked', LEDGER)] }),
      ]);
      assert.deepEqual(nodesOf(graph), ['ghost aside in github.com/chrfalch/ledger (parked)', 'ghost merged in github.com/chrfalch/ledger (done)', 'task kid (working)', 'task parent (parked)']);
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
      assert.deepEqual(nodesOf(graph).filter((n) => n.startsWith('ghost')), ['ghost release in github.com/chrfalch/ledger (working)', 'ghost release in github.com/expo/expo (working)']);
    });

    test('a dependency on a task of this repo the board does not have is a ghost in the working band', () => {
      const graph = graphOf([task('one', { dependsOn: [{ slug: 'long-gone', repo: null }] })]);
      assert.deepEqual(nodesOf(graph), ['ghost long-gone (working)', 'task one (working)']);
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
      assert.deepEqual(nodesOf(graph), ['ghost hidden (working)', 'task shown (ready)']);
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

    test('only-parent draws a child that is itself a parent as an open nest with its children', () => {
      const nested = [
        task('top', { children: [child('mid'), child('side')] }),
        task('mid', { parent: 'top', children: [child('leaf'), child('leaf2')] }),
        task('side', { parent: 'top' }),
        task('leaf', { parent: 'mid' }),
        task('leaf2', { parent: 'mid' }),
      ];
      const graph = graphOf(nested, { onlyParent: 'top' });
      assert.deepEqual(shownTasks(graph), ['leaf', 'leaf2', 'mid', 'side', 'top']);
      const mid = graph.nodes.find((n) => n.type === 'task' && n.data.task.slug === 'mid');
      assert.deepEqual(mid?.type === 'task' && mid.data.nest, { children: 2, collapsed: false });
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

    test("a parent line that does not touch the selected card fades, and makes neither of its cards related", () => {
      const more = [...tasks, task('mum', { children: [child('son')] }), task('son', { parent: 'mum' })];
      const focus = focusOf(selecting('lead', more));
      for (const line of ['faded: parent mum -> son', 'faded: mum', 'faded: son', 'focused: parent lead -> kid']) assert.ok(focus.includes(line), line);
    });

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

    test('with nothing, a ghost or an unknown slug selected, nothing is marked and the graph only gains its parent lines', () => {
      const graph = graphOf(tasks);
      const ghost = graph.nodes.find((n) => n.type === 'ghost')!.id;
      for (const selected of [undefined, ghost, 'nowhere']) {
        const shown = withSelection(graph, selected);
        assert.deepEqual({ ...shown, edges: shown.edges.filter((e) => e.data?.kind !== 'parent') }, graph, `selected: ${selected}`);
        assert.deepEqual(shown.edges.filter((e) => e.data?.kind === 'parent').map((e) => e.id), ['parent:lead->kid'], `selected: ${selected}`);
        assert.deepEqual([...shown.nodes, ...shown.edges].flatMap((x) => marksOf(x.className)), [], `selected: ${selected}`);
      }
    });

    test('selecting a card keeps every position, node id and the fit key', async () => {
      const graph = await laidOutOf(tasks);
      const layout = (g: LaidOut) => [g.nodes.map((n) => [n.id, n.position]), g.bands, g.unlinked, fitKey(g)];
      for (const selected of ['lead', 'kid', 'stranger']) assert.deepEqual(layout(withSelection(graph, selected)), layout(graph), `selected: ${selected}`);
    });
  });

  describe('layout', () => {
    test('inside a band, the awaited task sits above the task that waits for it', async () => {
      const graph = await laidOutOf([task('waiter', { dependsOn: [{ slug: 'awaited', repo: null }] }), task('awaited')]);
      assert.ok(nodeOf(graph, 'awaited').position.y < nodeOf(graph, 'waiter').position.y);
    });

    test('every node sits below its heading and inside its level row or grid group', async () => {
      const graph = await laidOutOf([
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

    test('folding done tasks drops a level left empty, and with no arrow there is no level', async () => {
      const chain = [task('d', { column: 'retired' }), task('a', { dependsOn: [awaits('d', true)] }), task('b', { dependsOn: [awaits('a')] }), task('loose', { column: 'backlog' })];
      const filters = { status: new Set<never>(), labels: new Set<string>(), onlyParent: undefined };
      const roots = (graph: LaidOut) => graph.bands.map((b) => b.root);
      assert.deepEqual(roots(await layoutGraph(taskGraph(chain, filters))), ['level:0', 'level:1', 'level:2']);
      assert.deepEqual(roots(await layoutGraph(taskGraph(chain, filters, { foldDone: true }))), ['level:0', 'level:1']);
      assert.deepEqual((await laidOutOf([task('x'), task('y', { column: 'backlog' })])).bands, []);
    });

    test('an edge between levels keeps each card in its own row', async () => {
      const graph = await laidOutOf([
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

    test('selecting or tracing a card moves no card, so the layout and the fit key are the same whichever card is selected', async () => {
      const tasks = [
        task('parent', { column: 'backlog', children: [child('kid', 'backlog'), child('other', 'backlog'), child('hidden', 'backlog', null), child('far', 'backlog', LEDGER)] }),
        task('kid', { column: 'backlog', parent: 'parent', dependsOn: [awaits('other')] }),
        task('other', { column: 'backlog', parent: 'parent' }),
        task('loose'),
        task('d', { column: 'retired', children: [child('loose')] }),
      ];
      const layout = (graph: LaidOut) => [graph.nodes.map((n) => [n.id, n.position, n.parentId, n.width, n.height]), graph.bands, graph.unlinked, graph.width, fitKey(graph)];
      const unselected = await laidOutOf(tasks);
      assert.ok(unselected.nodes.some((n) => n.parentId === 'parent'), 'the parent is a box');
      for (const selected of [undefined, 'parent', 'kid', 'other', 'loose', 'd', 'hidden', 'nowhere']) assert.deepEqual(layout(withSelection(unselected, selected)), layout(unselected), `selected: ${selected}`);
    });

    test('the fit key changes with the cards shown but not with their state', () => {
      const before = graphOf([task('a'), task('b', { column: 'backlog' })]);
      const after = graphOf([task('a', { column: 'backlog' }), task('b')]);
      assert.notEqual(fitKey(before), '');
      assert.equal(fitKey(after), fitKey(before));
      const more = graphOf([task('a'), task('b'), task('c')]);
      assert.notEqual(fitKey(more), fitKey(before));
    });

    test('the same tasks in any order give the same graph, and the same drawing', async () => {
      const tasks = [
        task('b', { dependsOn: [{ slug: 'a', repo: null }, { slug: 'z', repo: LEDGER }] }),
        task('a', { children: [child('c'), child('far', 'active', LEDGER)] }),
        task('c', { parent: 'a', column: 'backlog' }),
        task('d', { column: 'retired' }),
      ];
      assert.deepEqual(graphOf([...tasks].reverse()), graphOf(tasks));
      assert.deepEqual(await laidOutOf([...tasks].reverse()), await laidOutOf(tasks));
    });
  });
});

describe('layoutGraph', () => {
  // shaped like a real board: one parent of 22 children in five levels, where b1 and b2 each feed tasks two levels down
  const waitsOn: Record<string, string[]> = {
    b1: ['a1'],
    b2: ['a1'],
    b3: ['a2'],
    b4: ['a3'],
    c1: ['b3'],
    c2: ['b4'],
    ...Object.fromEntries(['d1', 'd2', 'd3', 'd4', 'd5', 'd6'].map((d) => [d, ['b1', 'c1']])),
    ...Object.fromEntries(['d7', 'd8', 'd9', 'd10', 'd11'].map((d) => [d, ['b2', 'c2']])),
    e1: ['d1'],
    e2: ['d7'],
  };
  const kids = ['a1', 'a2', 'a3', 'b1', 'b2', 'b3', 'b4', 'c1', 'c2', 'd1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7', 'd8', 'd9', 'd10', 'd11', 'e1', 'e2'];
  const done = new Set(['a1', 'a2', 'b3']);
  const kid = (slug: string) => task(slug, { parent: 'improvements', ...(done.has(slug) ? { status: 'done' } : { column: 'backlog' }), dependsOn: (waitsOn[slug] ?? []).map((s) => awaits(s, done.has(s))) });
  const board = [
    task('plan', { column: 'retired' }),
    task('improvements', { children: kids.map((k) => child(k, done.has(k) ? 'done' : 'backlog')), dependsOn: [awaits('plan', true)] }),
    ...kids.map(kid),
    task('release', { column: 'backlog', dependsOn: [awaits('e1'), awaits('e2')] }),
    task('launch', { column: 'backlog', dependsOn: [awaits('release')] }),
    task('misc', { column: 'backlog' }),
  ];

  interface Box {
    left: number;
    top: number;
    right: number;
    bottom: number;
  }

  /** A node's box in the flow's coordinates, through each parent it sits in. */
  function boxOf(graph: LaidOut, id: string): Box {
    const byId = new Map(graph.nodes.map((n) => [n.id, n]));
    const n = byId.get(id)!;
    let [left, top] = [n.position.x, n.position.y];
    for (let p = n.parentId; p !== undefined; p = byId.get(p)!.parentId) [left, top] = [left + byId.get(p)!.position.x, top + byId.get(p)!.position.y];
    return { left, top, right: left + n.width!, bottom: top + n.height! };
  }

  const ancestorsOf = (graph: LaidOut, id: string) => {
    const chain: string[] = [];
    for (let p = graph.nodes.find((n) => n.id === id)!.parentId; p !== undefined; p = graph.nodes.find((n) => n.id === p)!.parentId) chain.push(p);
    return chain;
  };

  const drawnEdges = (graph: LaidOut) => graph.edges.filter((e) => !e.hidden);
  const routeOf = (e: LaidOut['edges'][number]) => e.data!.points!;

  /** The siblings under each parent, in rows by their top, each row left to right, the Not linked grid left out: "improvements: a3 a1 a2". */
  function rowsOf(graph: LaidOut) {
    const rows = new Map<string, LaidNode[]>();
    const linked = new Set(drawnEdges(graph).flatMap((e) => [e.source, e.target]));
    for (const n of graph.nodes.filter((n) => n.parentId !== undefined || linked.has(n.id))) {
      const key = `${n.parentId ?? 'top'} ${n.position.y}`;
      rows.set(key, [...(rows.get(key) ?? []), n]);
    }
    return [...rows].map(([key, row]) => `${key.split(' ')[0]}: ${row.sort((a, b) => a.position.x - b.position.x).map((n) => n.id).join(' ')}`);
  }

  test('every drawn arrow points down: its target card starts below where its source ends', async () => {
    const graph = await laidOutOf(board);
    assert.ok(drawnEdges(graph).length > 20, `${drawnEdges(graph).length} arrows`);
    for (const e of drawnEdges(graph)) assert.ok(boxOf(graph, e.target).top > boxOf(graph, e.source).bottom, e.id);
  });

  test('a drawn arrow keeps React Flow default curve, from the bottom centre of its source to the top centre of its target', async () => {
    const graph = await laidOutOf(board);
    for (const e of drawnEdges(graph)) assert.equal(e.type, undefined, e.id);
  });

  test('each drawn arrow is routed from the bottom of its source to the top of its target', async () => {
    const graph = await laidOutOf(board);
    for (const e of drawnEdges(graph)) {
      const [start, end] = [routeOf(e)[0], routeOf(e).at(-1)!];
      const [source, target] = [boxOf(graph, e.source), boxOf(graph, e.target)];
      assert.ok(start.y === source.bottom && start.x >= source.left && start.x <= source.right, `${e.id} starts on its source`);
      assert.ok(end.y === target.top && end.x >= target.left && end.x <= target.right, `${e.id} ends on its target`);
    }
  });

  test('no arrow runs through a card other than its own ends and the nests they sit in', async () => {
    const graph = await laidOutOf(board);
    const crosses = ({ x: x1, y: y1 }: { x: number; y: number }, { x: x2, y: y2 }: { x: number; y: number }, b: Box) => {
      assert.ok(x1 === x2 || y1 === y2, 'each piece of an arrow runs straight across or down');
      const [left, right, top, bottom] = [Math.min(x1, x2), Math.max(x1, x2), Math.min(y1, y2), Math.max(y1, y2)];
      return left < b.right && right > b.left && top < b.bottom && bottom > b.top;
    };
    for (const e of drawnEdges(graph)) {
      const allowed = new Set([e.source, e.target, ...ancestorsOf(graph, e.source), ...ancestorsOf(graph, e.target)]);
      const route = routeOf(e);
      for (const n of graph.nodes.filter((n) => !allowed.has(n.id))) {
        for (let i = 1; i < route.length; i++) assert.ok(!crosses(route[i - 1], route[i], boxOf(graph, n.id)), `${e.id} runs through ${n.id}`);
      }
    }
  });

  test('the arrows into one card each end at their own point', async () => {
    const graph = await laidOutOf(board);
    const ends = new Map<string, string[]>();
    for (const e of drawnEdges(graph)) ends.set(e.target, [...(ends.get(e.target) ?? []), JSON.stringify(routeOf(e).at(-1))]);
    const many = [...ends].filter(([, points]) => points.length >= 2);
    assert.ok(many.length >= 11, `${many.length} cards with two arrows in`);
    for (const [id, points] of many) assert.equal(new Set(points).size, points.length, id);
  });

  test('each child sits wholly inside its open parent', async () => {
    const graph = await laidOutOf(board);
    const children = graph.nodes.filter((n) => n.parentId === 'improvements');
    assert.equal(children.length, 22);
    const parent = boxOf(graph, 'improvements');
    for (const n of children) {
      const box = boxOf(graph, n.id);
      assert.ok(box.left >= parent.left && box.right <= parent.right && box.top >= parent.top && box.bottom <= parent.bottom, n.id);
    }
  });

  test('a hidden wait into a nest has no route; the arrow to the nest has one', async () => {
    const graph = await laidOutOf(board);
    const hidden = graph.edges.filter((e) => e.hidden);
    assert.deepEqual(hidden.map((e) => `${e.source}->${e.target}`).sort(), ['e1->release', 'e2->release']);
    for (const e of hidden) assert.equal(e.data?.points, undefined, e.id);
    assert.ok(routeOf(graph.edges.find((e) => e.source === 'improvements' && e.target === 'release')!).length >= 2);
  });

  test('with a width bound, no row at any level of nesting holds more cards than the bound, and the cards of a level row share one line', async () => {
    const unbounded = await laidOutOf(board);
    const graph = await laidOutOf(board, {}, { widthBound: 2 });
    for (const row of rowsOf(graph)) assert.ok(row.split(' ').length - 1 <= 2, row);
    for (const band of graph.bands) {
      const inBand = graph.nodes.filter((n) => n.parentId === undefined && isInside(n, band));
      assert.ok(inBand.length >= 1 && inBand.length <= 2, `${band.title}: ${inBand.length}`);
      assert.equal(new Set(inBand.map((n) => n.position.y)).size, 1, `${band.title} is one line`);
    }
    const nestRows = (g: LaidOut) => new Set(g.nodes.filter((n) => n.parentId === 'improvements').map((n) => n.position.y)).size;
    assert.equal(nestRows(unbounded), 5);
    assert.ok(nestRows(graph) > nestRows(unbounded), `${nestRows(graph)} rows in the nest`);
    for (const e of drawnEdges(graph)) assert.ok(boxOf(graph, e.target).top > boxOf(graph, e.source).bottom, e.id);
  });

  test('with a width bound, the Not linked grid has that many columns', async () => {
    const loose = Array.from({ length: 7 }, (_, i) => task(`u${i}`));
    const graph = await laidOutOf([...loose, task('a'), task('b', { dependsOn: [awaits('a')] })], {}, { widthBound: 3 });
    const perLine = new Map<number, number>();
    for (const t of loose) perLine.set(nodeOf(graph, t.slug).position.y, (perLine.get(nodeOf(graph, t.slug).position.y) ?? 0) + 1);
    assert.deepEqual([...perLine.values()], [3, 3, 1]);
  });

  test('laid out again with the previous drawing, a row whose cards did not change keeps their left-to-right order', async () => {
    const before = await laidOutOf(board);
    const grown = [...board.map((t) => (t.slug === 'improvements' ? { ...t, children: [...t.children, child('d12', 'backlog')] } : t)), task('d12', { parent: 'improvements', column: 'backlog', dependsOn: [awaits('b2'), awaits('c2')] })];
    const after = await layoutGraph(graphOf(grown), { previous: layoutOf(before) });
    const kept = rowsOf(before).filter((row) => {
      const members = new Set(row.split(' ').slice(1));
      return rowsOf(after).some((other) => other.split(' ').length === members.size + 1 && other.split(' ').slice(1).every((id) => members.has(id)));
    });
    assert.ok(kept.length >= 6, `${kept.length} rows kept their cards`);
    for (const row of kept) assert.ok(rowsOf(after).includes(row), row);
  });

  test('laid out again with the previous drawing, the rows follow its order rather than a fresh one', async () => {
    const before = await laidOutOf(board);
    const mirrored = new Map(
      [...layoutOf(before)].map(([id, drawn]) => {
        const n = before.nodes.find((m) => m.id === id)!;
        const across = n.parentId === undefined ? before.width : before.nodes.find((m) => m.id === n.parentId)!.width!;
        return [id, { ...drawn, x: across - drawn.x - n.width! }];
      }),
    );
    const after = await layoutGraph(graphOf(board), { previous: mirrored });
    const reversed = (row: string) => {
      const [scope, ...ids] = row.split(' ');
      return [scope, ...ids.reverse()].join(' ');
    };
    const multi = rowsOf(before).filter((row) => row.split(' ').length > 2);
    assert.ok(multi.length >= 4, `${multi.length} rows of two or more`);
    for (const row of multi) assert.ok(rowsOf(after).includes(reversed(row)), reversed(row));
  });

  test('a level split into rows by the width bound keeps its heading on the first row; each further row is continued, counted on its own', async () => {
    const waiters = ['w1', 'w2', 'w3', 'w4', 'w5'].map((slug) => task(slug, slug === 'w2' ? { status: 'done', dependsOn: [awaits('a', true)] } : { column: 'backlog', dependsOn: [awaits('a', true)] }));
    const graph = await laidOutOf([task('a', { column: 'retired' }), ...waiters], {}, { widthBound: 2 });
    assert.deepEqual(
      graph.bands.map(({ title, count, done, ready }) => [title, count, done, ready]),
      [
        ['Level 0 · waits for nothing', 1, 1, 0],
        ['Level 1 · 1 wait deep', 2, 1, 1],
        ['Level 1 · continued', 2, 0, 2],
        ['Level 1 · continued', 1, 0, 1],
      ],
    );
  });

  test('a loop of waits still lays out, every card placed', async () => {
    const graph = await laidOutOf([task('a', { dependsOn: [awaits('b')] }), task('b', { dependsOn: [awaits('a')] }), task('c', { dependsOn: [awaits('a')] })]);
    assert.deepEqual(graph.nodes.map((n) => n.id).sort(), ['a', 'b', 'c']);
    for (const n of graph.nodes) assert.ok(Number.isFinite(n.position.x) && Number.isFinite(n.position.y), n.id);
  });

  test('a row with a card in a loop is headed as in a loop, so no row whose card has an arrow in says it waits for nothing', async () => {
    const graph = await laidOutOf([task('a', { dependsOn: [awaits('b')] }), task('b', { dependsOn: [awaits('a')] }), task('c', { dependsOn: [awaits('b')] })]);
    assert.deepEqual(
      graph.bands.map((b) => b.title),
      ['Level 0 · in a loop', 'Level 1 · in a loop', 'Level 2 · 2 waits deep'],
    );
    const arrowIn = new Set(drawnEdges(graph).map((e) => e.target));
    const rowsWithArrowIn = graph.bands.filter((band) => graph.nodes.some((n) => arrowIn.has(n.id) && isInside(n, band)));
    assert.equal(rowsWithArrowIn.length, 3);
    for (const band of rowsWithArrowIn) assert.ok(!band.title.endsWith('waits for nothing'), band.title);
  });

  /** Each top row's heading, with its cards by slug. */
  const headed = (graph: LaidOut) =>
    graph.bands.map((band) => [
      band.title,
      graph.nodes
        .filter((n) => n.parentId === undefined && isInside(n, band))
        .map((n) => n.id)
        .sort()
        .join(' '),
    ]);

  test('a level split into rows is headed as in a loop only on the rows that hold a card in a loop', async () => {
    // a, b and c each feed one card, and x and y wait for each other; x and y unblock one card each, as a, b and c do
    const graph = await laidOutOf(
      [
        ...['a', 'b', 'c'].map((slug) => task(slug)),
        ...[['d', 'a'], ['e', 'b'], ['f', 'c'], ['x', 'y'], ['y', 'x']].map(([slug, on]) => task(slug, { dependsOn: [awaits(on)] })),
      ],
      {},
      { widthBound: 3 },
    );
    assert.deepEqual(headed(graph), [
      ['Level 0 · waits for nothing', 'a b c'],
      ['Level 0 · in a loop', 'x'],
      ['Level 1 · in a loop', 'd e y'],
      ['Level 1 · 1 wait deep', 'f'],
    ]);
  });

  test('a card that waits on itself is headed as in a loop, not as waiting for nothing', async () => {
    const graph = await laidOutOf([task('a', { dependsOn: [awaits('a')] }), task('b', { dependsOn: [awaits('a')] })]);
    assert.deepEqual(headed(graph), [
      ['Level 0 · in a loop', 'a'],
      ['Level 1 · 1 wait deep', 'b'],
    ]);
  });

  test('a nest 65 deep still lays out, every card placed and every arrow routed', async () => {
    // each parent holds the next and a card of its own; w waits for the innermost card
    const parents = Array.from({ length: 65 }, (_, i) => `p${String(i).padStart(2, '0')}`);
    const graph = await laidOutOf([
      ...parents.flatMap((slug, i) => [task(slug, { parent: parents[i - 1], children: [child(parents[i + 1] ?? 'leaf'), child(`s${i}`)] }), task(`s${i}`, { parent: slug })]),
      task('leaf', { parent: parents.at(-1) }),
      task('w', { dependsOn: [awaits('leaf')] }),
    ]);
    assert.equal(graph.nodes.length, 132);
    for (const n of graph.nodes) assert.ok(Number.isFinite(n.position.x) && Number.isFinite(n.position.y), n.id);
    assert.ok(drawnEdges(graph).length > 0, 'the wait for the innermost card is drawn');
    for (const e of drawnEdges(graph)) assert.ok(routeOf(e)?.length >= 2, `${e.id} is routed`);
  });

  test('two tasks that are each other’s parent still lay out, every card placed', async () => {
    const graph = await laidOutOf([
      task('a', { parent: 'b', children: [child('b'), child('x')] }),
      task('b', { parent: 'a', children: [child('a'), child('y')] }),
      task('x', { parent: 'a' }),
      task('y', { parent: 'b' }),
    ]);
    assert.deepEqual(graph.nodes.map((n) => n.id).sort(), ['a', 'b', 'x', 'y']);
    for (const n of graph.nodes) assert.ok(Number.isFinite(n.position.x) && Number.isFinite(n.position.y), n.id);
  });

  test('the arrows out of one card each start at their own point', async () => {
    const graph = await laidOutOf(board);
    const starts = new Map<string, string[]>();
    for (const e of drawnEdges(graph)) starts.set(e.source, [...(starts.get(e.source) ?? []), JSON.stringify(routeOf(e)[0])]);
    const many = [...starts].filter(([, points]) => points.length >= 2);
    assert.ok(many.length >= 4, `${many.length} cards with two arrows out`);
    for (const [id, points] of many) assert.equal(new Set(points).size, points.length, id);
  });

  const middle = (graph: LaidOut, id: string) => (boxOf(graph, id).left + boxOf(graph, id).right) / 2;

  test('a card in a chain sits straight under the card it waits for', async () => {
    const graph = await laidOutOf([task('a'), task('b', { dependsOn: [awaits('a')] }), task('c', { dependsOn: [awaits('b')] })]);
    assert.deepEqual(['a', 'b', 'c'].map((id) => middle(graph, id)), Array(3).fill(middle(graph, 'a')));
  });

  test('a card that three wait for sits centred over them, and a card that waits for three sits centred under them', async () => {
    const spread = (graph: LaidOut, ids: string[]) => (Math.min(...ids.map((id) => middle(graph, id))) + Math.max(...ids.map((id) => middle(graph, id)))) / 2;
    const fanOut = await laidOutOf([task('root'), ...['w1', 'w2', 'w3'].map((slug) => task(slug, { dependsOn: [awaits('root')] }))]);
    assert.equal(middle(fanOut, 'root'), spread(fanOut, ['w1', 'w2', 'w3']));
    const fanIn = await laidOutOf([...['a1', 'a2', 'a3'].map((slug) => task(slug)), task('sink', { dependsOn: [awaits('a1'), awaits('a2'), awaits('a3')] })]);
    assert.equal(middle(fanIn, 'sink'), spread(fanIn, ['a1', 'a2', 'a3']));
  });

  test('inside a row, the cards that unblock more come first, then by slug', async () => {
    const waiters = (root: string, count: number) => Array.from({ length: count }, (_, i) => task(`${root}-w${i}`, { dependsOn: [awaits(root)] }));
    const graph = await laidOutOf([...['d', 'c', 'b', 'a'].map((slug) => task(slug)), ...waiters('a', 1), ...waiters('b', 3), ...waiters('c', 2), ...waiters('d', 2)]);
    assert.deepEqual(readingOrder(graph.nodes.filter((n) => n.id.length === 1)), ['b', 'c', 'd', 'a']);
  });

  test('a width bound below one is a bound of one', async () => {
    const tasks = [task('root'), ...Array.from({ length: 3 }, (_, i) => task(`w${i}`, { dependsOn: [awaits('root')] })), task('u1'), task('u2')];
    const one = await laidOutOf(tasks, {}, { widthBound: 1 });
    assert.deepEqual(await laidOutOf(tasks, {}, { widthBound: 0 }), one);
    assert.deepEqual(await laidOutOf(tasks, {}, { widthBound: 0.5 }), one);
  });

  describe('nests in a nest', () => {
    const siblings = ['a', 'b', 'c', 'd'];
    const nestOfNests = [
      task('top', { children: siblings.map((s) => child(s)) }),
      ...siblings.flatMap((s) => [task(s, { parent: 'top', children: [child(`${s}1`), child(`${s}2`)] }), task(`${s}1`, { parent: s }), task(`${s}2`, { parent: s })]),
    ];
    const lines = (graph: LaidOut, ids: string[]) => {
      const perY = new Map<number, number>();
      for (const id of ids) perY.set(boxOf(graph, id).top, (perY.get(boxOf(graph, id).top) ?? 0) + 1);
      return [...perY].sort(([a], [b]) => a - b).map(([, n]) => n);
    };

    test('sibling nests share one line with no bound, and lines of at most the bound with one', async () => {
      assert.deepEqual(lines(await laidOutOf(nestOfNests), siblings), [4]);
      assert.deepEqual(lines(await laidOutOf(nestOfNests, {}, { widthBound: 2 }), siblings), [2, 2]);
    });

    test('each sits wholly inside the nest around it', async () => {
      const graph = await laidOutOf(nestOfNests, {}, { widthBound: 2 });
      for (const n of graph.nodes.filter((n) => n.parentId !== undefined)) {
        const [box, around] = [boxOf(graph, n.id), boxOf(graph, n.parentId!)];
        assert.ok(box.left >= around.left && box.right <= around.right && box.top >= around.top && box.bottom <= around.bottom, n.id);
      }
    });
  });

  describe('a wait between an open parent and a task inside it', () => {
    // p holds c1 and c2, and c1 holds g1 and g2: c2 and g1 wait for p, and p waits for g2
    const nested = [
      task('p', { children: [child('c1'), child('c2')], dependsOn: [awaits('g2')] }),
      task('c1', { parent: 'p', children: [child('g1'), child('g2')] }),
      task('c2', { parent: 'p', dependsOn: [awaits('p')] }),
      task('g1', { parent: 'c1', dependsOn: [awaits('p')] }),
      task('g2', { parent: 'c1' }),
    ];
    const contains = (outer: Box, { x, y }: { x: number; y: number }) => x >= outer.left && x <= outer.right && y >= outer.top && y <= outer.bottom;

    test('is drawn inside the parent, to the outermost nest it crosses, and the wait itself stays, hidden', async () => {
      const graph = await laidOutOf(nested);
      assert.deepEqual(drawnEdges(graph).map((e) => e.id).sort(), ['waits:c1->p', 'waits:p->c1', 'waits:p->c2']);
      assert.deepEqual(graph.edges.filter((e) => e.hidden).map((e) => e.id).sort(), ['waits:g2->p', 'waits:p->g1']);
    });

    test('is routed, from the edge of the parent into the task, or from the task out to it', async () => {
      const graph = await laidOutOf(nested);
      for (const e of drawnEdges(graph)) {
        const route = routeOf(e);
        assert.ok(route?.length >= 2, `${e.id} is routed`);
        for (const point of route) assert.ok(contains(boxOf(graph, 'p'), point), `${e.id} stays inside p`);
        const inner = e.source === 'p' ? e.target : e.source;
        const end = e.source === 'p' ? route.at(-1)! : route[0];
        assert.equal(end.y, e.source === 'p' ? boxOf(graph, inner).top : boxOf(graph, inner).bottom, `${e.id} meets ${inner}`);
      }
    });

    test('ends on the parent’s bottom edge an arrowhead’s width from where the parent’s own arrows leave it', async () => {
      const ARROWHEAD = 16;
      const inside = ['a', 'b', 'c'];
      const nest = [task('p', { children: inside.map((s) => child(s)), dependsOn: inside.map((s) => awaits(s)) }), ...inside.map((s) => task(s, { parent: 'p' }))];
      const waitingForP = (...slugs: string[]) => slugs.map((slug) => task(slug, { dependsOn: [awaits('p')] }));
      for (const tasks of [
        [...nest, ...waitingForP('w')],
        [...nest, ...waitingForP('w1', 'w2')],
      ]) {
        const graph = await laidOutOf(tasks);
        const intoParent = drawnEdges(graph).filter((e) => e.target === 'p');
        const outOfParent = drawnEdges(graph).filter((e) => e.source === 'p');
        assert.equal(intoParent.length, 3);
        for (const e of intoParent) assert.equal(routeOf(e).at(-1)!.y, boxOf(graph, 'p').bottom, `${e.id} ends on the bottom edge`);
        const xs = [...intoParent.map((e) => routeOf(e).at(-1)!.x), ...outOfParent.map((e) => routeOf(e)[0].x)].sort((a, b) => a - b);
        for (let i = 1; i < xs.length; i++) assert.ok(xs[i] - xs[i - 1] >= ARROWHEAD, `ends at ${xs.join(', ')}`);
      }
    });

    test('keeps every arrow end on the parent on its edge and an arrowhead’s width from the next, however many arrows meet it', async () => {
      const ARROWHEAD = 16;
      const parentOf = (inside: string[], waitsFor = inside) => [
        task('p', { children: inside.map((s) => child(s)), dependsOn: waitsFor.map((s) => awaits(s)) }),
        ...inside.map((s) => task(s, { parent: 'p' })),
      ];
      const many = (prefix: string, count: number, spec: Spec = {}) => Array.from({ length: count }, (_, i) => task(`${prefix}${String(i).padStart(2, '0')}`, spec));
      const above = many('u', 30);
      const cases: [string, GraphTask[], number?][] = [
        ['p waits for both its children and 24 wait for p, bound 1', [...parentOf(['a', 'b']), ...many('w', 24, { dependsOn: [awaits('p')] })], 1],
        ['p waits for its three children and 17 wait for p', [...parentOf(['a', 'b', 'c']), ...many('w', 17, { dependsOn: [awaits('p')] })]],
        ['p waits for its three children and 17 wait for p, bound 1', [...parentOf(['a', 'b', 'c']), ...many('w', 17, { dependsOn: [awaits('p')] })], 1],
        ['p waits for its three children and 30 wait for p, bound 1', [...parentOf(['a', 'b', 'c']), ...many('w', 30, { dependsOn: [awaits('p')] })], 1],
        ['p waits for 30 cards above it, bound 1', [...parentOf(['a', 'b'], above.map((t) => t.slug)), ...above], 1],
      ];
      for (const [name, tasks, widthBound] of cases) {
        const graph = await laidOutOf(tasks, {}, { widthBound });
        const p = boxOf(graph, 'p');
        const inside = (id: string) => ancestorsOf(graph, id).includes('p');
        const drawn = drawnEdges(graph);
        const edges = {
          bottom: [...drawn.filter((e) => e.target === 'p' && inside(e.source)).map((e) => routeOf(e).at(-1)!), ...drawn.filter((e) => e.source === 'p' && !inside(e.target)).map((e) => routeOf(e)[0])],
          top: drawn.filter((e) => e.target === 'p' && !inside(e.source)).map((e) => routeOf(e).at(-1)!),
        };
        assert.equal(edges.bottom.length + edges.top.length, drawn.filter((e) => e.source === 'p' || e.target === 'p').length, `${name}: every arrow at p`);
        assert.ok(edges.bottom.length + edges.top.length >= 20, `${name}: ${edges.bottom.length + edges.top.length} ends`);
        for (const edge of ['bottom', 'top'] as const) {
          for (const { x, y } of edges[edge]) assert.ok(y === p[edge] && x >= p.left && x <= p.right, `${name}: ${x}, ${y} is off the ${edge} edge`);
          const xs = edges[edge].map(({ x }) => x).sort((a, b) => a - b);
          for (let i = 1; i < xs.length; i++) assert.ok(xs[i] - xs[i - 1] >= ARROWHEAD, `${name}: ${edge} ends at ${xs[i - 1]} and ${xs[i]}`);
        }
      }
    });

    test('keeps the parent among the cards with no arrow when nothing outside it waits on it', async () => {
      const graph = await laidOutOf(nested.map((t) => (t.slug === 'p' ? { ...t, dependsOn: [] } : t)));
      assert.ok(graph.unlinked?.groups.some((g) => isInside(nodeOf(graph, 'p'), g)), 'p is in the Not linked grid');
      for (const e of drawnEdges(graph)) assert.ok(routeOf(e)?.length >= 2, `${e.id} is routed`);
    });
  });

  describe('laid out again', () => {
    const waiting = (slug: string, ...on: string[]) => task(slug, { column: 'backlog', dependsOn: on.map((s) => awaits(s)) });
    const leftToRight = (graph: LaidOut, ...slugs: string[]) => {
      const [first, ...rest] = slugs.map((slug) => nodeOf(graph, slug).position);
      assert.ok(
        rest.every((p) => p.y === first.y),
        `${slugs.join(', ')} share a row`,
      );
      return [...slugs].sort((a, b) => nodeOf(graph, a).position.x - nodeOf(graph, b).position.x);
    };

    test('a refresh with nothing changed moves nothing', async () => {
      for (const widthBound of [undefined, 2]) {
        const fresh = await laidOutOf(board, {}, { widthBound });
        assert.deepEqual(await laidOutOf(board, {}, { widthBound, previous: layoutOf(fresh) }), fresh, `bound ${widthBound}`);
      }
    });

    test('a card that changes row is placed afresh among its new rowmates, which keep their order', async () => {
      // m drops a row when it starts to wait for n; its old place, far right over its own waiters, says nothing about its new row
      const start = [waiting('n'), waiting('k', 'n'), waiting('p'), ...['c1', 'c2', 'c3', 'c4'].map((c) => waiting(c, 'p')), waiting('m'), ...['x1', 'x2', 'x3'].map((x) => waiting(x, 'm'))];
      const changed = start.map((t) => (t.slug === 'm' ? waiting('m', 'n') : t));
      const first = await laidOutOf(start);
      const rowmates = leftToRight(first, 'k', 'c1', 'c2', 'c3', 'c4');
      const refreshed = leftToRight(await laidOutOf(changed, {}, { previous: layoutOf(first) }), 'k', 'c1', 'c2', 'c3', 'c4', 'm');
      assert.deepEqual(
        refreshed.filter((slug) => slug !== 'm'),
        rowmates,
      );
      assert.deepEqual(refreshed, leftToRight(await laidOutOf(changed, {}, { previous: new Map([...layoutOf(first)].filter(([id]) => id !== 'm')) }), 'k', 'c1', 'c2', 'c3', 'c4', 'm'));
    });

    test('a card that leaves the Not linked grid for a row is placed afresh, as its place in the grid says nothing of the row', async () => {
      // zm is the fourth card of the grid, so its place there is right of y0's
      const loose = ['u1', 'u2', 'u3'].map((slug) => waiting(slug));
      const start = [waiting('a'), waiting('b'), waiting('x0', 'a'), waiting('y0', 'b'), ...loose, waiting('zm')];
      const changed = start.map((t) => (t.slug === 'zm' ? waiting('zm', 'a') : t));
      const first = await laidOutOf(start);
      const refreshed = await laidOutOf(changed, {}, { previous: layoutOf(first) });
      const unplaced = await laidOutOf(changed, {}, { previous: new Map([...layoutOf(first)].filter(([id]) => id !== 'zm')) });
      assert.deepEqual(leftToRight(refreshed, 'x0', 'y0', 'zm'), leftToRight(unplaced, 'x0', 'y0', 'zm'));
    });

    test('after a refresh that added waits, the next refresh with nothing changed moves nothing', async () => {
      // d -> a -> f and h -> c -> e, where d and h are not on the board, and b waits for nothing; then e waits for d too, and f for b
      const start = [waiting('a', 'd'), waiting('f', 'a'), waiting('c', 'h'), waiting('e', 'c'), waiting('b')];
      const changed = [waiting('a', 'd'), waiting('f', 'a', 'b'), waiting('c', 'h'), waiting('e', 'c', 'd'), waiting('b')];
      const refreshed = await laidOutOf(changed, {}, { previous: layoutOf(await laidOutOf(start)) });
      assert.deepEqual(await laidOutOf(changed, {}, { previous: layoutOf(refreshed) }), refreshed);
    });

    /** `laid` with the nodes of each row, in each drawing, moved `by` places along, those past the end coming round to the start. */
    function rotated(laid: ElkNode, by: number): ElkNode {
      const children = (laid.children ?? []).map((c) => rotated(c, by));
      const rows = new Map<number, ElkNode[]>();
      for (const c of children) rows.set(c.y ?? 0, [...(rows.get(c.y ?? 0) ?? []), c]);
      for (const row of rows.values()) {
        const xs = row.map((c) => c.x ?? 0).sort((a, b) => a - b);
        row.sort((a, b) => (a.x ?? 0) - (b.x ?? 0)).forEach((c, i) => (c.x = xs[(i + by) % xs.length]));
      }
      return { ...laid, children };
    }

    test('a refresh with nothing changed keeps the last drawing whole, even when ELK lays the same input out another way each time', async (t) => {
      const layout = elkPrototype.layout;
      let calls = 0;
      t.mock.method(elkPrototype, 'layout', async function (this: typeof elkPrototype, graph: ElkNode) {
        return rotated(await layout.call(this, graph), ++calls);
      });
      const refresh = (tasks: GraphTask[], drawn: LaidOut) => laidOutOf(tasks, {}, { previous: layoutOf(drawn), placement: drawn.placement });
      const start = [waiting('root'), ...['w0', 'w1', 'w2', 'w3', 'w4'].map((slug) => waiting(slug, 'root'))];
      const fresh = await laidOutOf(start);
      assert.notDeepEqual(await laidOutOf(start), fresh, 'the stand-in lays the same board out another way');
      assert.deepEqual(await refresh(start, fresh), fresh);
      const changed = [...start, waiting('w5', 'root')];
      const refreshed = await refresh(changed, fresh);
      assert.deepEqual(await refresh(changed, refreshed), refreshed, 'after a refresh that changed something');
    });

    test('a refresh with nothing changed keeps the last drawing without calling ELK, even when ELK sets a card a hair below its rowmates', async (t) => {
      const layout = elkPrototype.layout;
      const nudging = t.mock.method(elkPrototype, 'layout', async function (this: typeof elkPrototype, graph: ElkNode) {
        const laid = await layout.call(this, graph);
        const children = laid.children ?? [];
        const top = Math.min(...children.map((c) => c.y ?? 0));
        const [leftmost] = children.filter((c) => (c.y ?? 0) === top).sort((a, b) => (a.x ?? 0) - (b.x ?? 0));
        return { ...laid, children: children.map((c) => (c === leftmost ? { ...c, y: top + Number.EPSILON } : c)) };
      });
      const refresh = async (tasks: GraphTask[], drawn: LaidOut) => {
        const calls = nudging.mock.callCount();
        const again = await laidOutOf(tasks, {}, { previous: layoutOf(drawn), placement: drawn.placement });
        return { again, calls: nudging.mock.callCount() - calls };
      };
      const start = [waiting('a'), waiting('b'), waiting('w', 'a', 'b')];
      const fresh = await laidOutOf(start);
      const unchanged = await refresh(start, fresh);
      assert.equal(unchanged.calls, 0, 'ELK calls');
      assert.deepEqual(unchanged.again, fresh);
      const changed = [...start, waiting('v', 'a')];
      const { again: refreshed } = await refresh(changed, fresh);
      const after = await refresh(changed, refreshed);
      assert.equal(after.calls, 0, 'ELK calls after a refresh that changed something');
      assert.deepEqual(after.again, refreshed);
    });

    test('a refresh keeps the order of a row, though a nest named "undefined" drew a row of its own at the same height', async () => {
      const kids = ['k1', 'k2', 'k3'].map((slug) => task(slug, { column: 'backlog', parent: 'undefined' }));
      const tasks = [waiting('a'), waiting('c', 'a'), waiting('d', 'a'), task('undefined', { column: 'backlog', children: kids.map((k) => child(k.slug, 'backlog')) }), ...kids];
      // d was drawn left of c, though a fresh layout puts c first
      const previous = new Map<string, Drawn>([
        ['a', { x: 146, y: 44, parentId: undefined }],
        ['d', { x: 0, y: 300, parentId: undefined }],
        ['c', { x: 292, y: 300, parentId: undefined }],
        ...kids.map((k, i): [string, Drawn] => [k.slug, { x: 14 + 292 * i, y: 300, parentId: 'undefined' }]),
      ]);
      assert.deepEqual(leftToRight(await laidOutOf(tasks), 'c', 'd'), ['c', 'd'], 'a fresh layout');
      assert.deepEqual(leftToRight(await laidOutOf(tasks, {}, { previous }), 'c', 'd'), ['d', 'c']);
    });
  });

  describe('fittedWidthBound', () => {
    const shape = ({ width, bands, unlinked }: LaidOut) => (width + 2 * BAND_PADDING) / (unlinked?.bottom ?? bands.at(-1)!.bottom);

    test('a tall pane gets a narrower bound than a wide one', async () => {
      const graph = graphOf(board);
      const [tall, wide] = [await fittedWidthBound(graph, 0.6), await fittedWidthBound(graph, 2)];
      assert.ok(tall < wide, `tall ${tall}, wide ${wide}`);
    });

    test('a graph with no cards gets a bound of one', async () => {
      assert.equal(await fittedWidthBound(graphOf([]), 2), 1);
    });

    test('picks the bound whose drawing is nearest the shape of the pane, for a tall pane and a wide one', async () => {
      const graph = graphOf([task('root'), ...Array.from({ length: 10 }, (_, i) => task(`w${i}`, { dependsOn: [awaits('root')] })), ...Array.from({ length: 12 }, (_, i) => task(`u${i}`))]);
      const shapes = await Promise.all(Array.from({ length: 14 }, async (_, i) => shape(await layoutGraph(graph, { widthBound: i + 1 }))));
      for (const aspect of [0.6, 2]) {
        const misses = shapes.map((s) => Math.abs(Math.log(s) - Math.log(aspect)));
        assert.equal(await fittedWidthBound(graph, aspect), misses.indexOf(Math.min(...misses)) + 1, `aspect ${aspect}`);
      }
    });

    test('a graph that is one open nest fits a tall pane with a nest taller than wide, and narrower than with no bound', async () => {
      const kids = Array.from({ length: 12 }, (_, i) => task(`k${i}`, { parent: 'p' }));
      const graph = graphOf([task('p', { children: kids.map((k) => child(k.slug)) }), ...kids]);
      const box = async (widthBound?: number) => {
        const { width, height } = nodeOf(await layoutGraph(graph, { widthBound }), 'p');
        return { width: width!, height: height! };
      };
      const fitted = await box(await fittedWidthBound(graph, 600 / 1200));
      assert.ok(fitted.height > fitted.width, `${fitted.width} by ${fitted.height}`);
      assert.ok(fitted.width < (await box()).width);
    });

    test('judges each bound by the drawing layoutGraph settles on, not by its first ELK pass', async () => {
      // on this board the first pass of bound 3 comes nearest a pane twice as tall as wide, but bound 2 settles nearer
      const graph = graphOf(randomBoard(5));
      const misses = await Promise.all(Array.from({ length: graph.nodes.length }, async (_, i) => Math.abs(Math.log(shape(await layoutGraph(graph, { widthBound: i + 1 }))) - Math.log(0.5))));
      assert.equal(await fittedWidthBound(graph, 0.5), misses.indexOf(Math.min(...misses)) + 1);
    });
  });
});

/** A seeded random number generator, mulberry32, so a board that fails can be built again from its seed. */
function seeded(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A board of 6 to `most` tasks with random parents, waits, a ghost now and then, and columns; waits may loop. */
function randomBoard(seed: number, most = 15): GraphTask[] {
  const random = seeded(seed);
  const pick = <X>(xs: readonly X[]) => xs[Math.floor(random() * xs.length)];
  const slugs = Array.from({ length: 6 + Math.floor(random() * (most - 5)) }, (_, i) => `t${String(i).padStart(2, '0')}`);
  const parentOf = new Map(slugs.flatMap((slug, i) => (i > 0 && random() < 0.45 ? [[slug, pick(slugs.slice(0, i))] as const] : [])));
  return slugs.map((slug) =>
    task(slug, {
      column: pick(['active', 'backlog', 'backlog', 'review', 'retired'] as const),
      parent: parentOf.get(slug),
      children: slugs.filter((s) => parentOf.get(s) === slug).map((s) => child(s)),
      dependsOn: [...slugs.filter((other) => other !== slug && random() < 0.12).map((other) => awaits(other)), ...(random() < 0.1 ? [{ slug: 'far', repo: LEDGER }] : [])],
    }),
  );
}

describe('layoutGraph on random boards', () => {
  const boards = Array.from({ length: 30 }, (_, i) => ({ seed: i + 1, tasks: randomBoard(i + 1) }));

  test('the boards hold open nests, nests inside nests, and waits drawn to the edge of a nest', () => {
    const graphs = boards.map(({ tasks }) => graphOf(tasks));
    const parents = (g: TaskGraph<GraphTask>) => new Map(g.nodes.map((n) => [n.id, n.parentId]));
    assert.ok(graphs.filter((g) => g.nodes.some((n) => n.parentId !== undefined)).length >= 15, 'open nests');
    assert.ok(graphs.filter((g) => g.nodes.some((n) => n.parentId !== undefined && parents(g).get(n.parentId) !== undefined)).length >= 3, 'nests in nests');
    assert.ok(graphs.filter((g) => g.edges.some((e) => e.hidden)).length >= 10, 'waits into nests');
  });

  test('a refresh with nothing changed moves nothing', async () => {
    for (const { seed, tasks } of boards) {
      for (const widthBound of [undefined, 2]) {
        const fresh = await laidOutOf(tasks, {}, { widthBound });
        assert.deepEqual(await laidOutOf(tasks, {}, { widthBound, previous: layoutOf(fresh) }), fresh, `seed ${seed}, bound ${widthBound}`);
      }
    }
  });

  test('after a refresh that changed something, the next refresh with nothing changed moves nothing', async () => {
    for (const { seed, tasks } of boards) {
      const before = await laidOutOf(tasks.slice(0, -1));
      const refreshed = await laidOutOf(tasks, {}, { previous: layoutOf(before) });
      assert.deepEqual(await laidOutOf(tasks, {}, { previous: layoutOf(refreshed) }), refreshed, `seed ${seed}`);
    }
  });

  test('after a refresh that dropped a task’s waits or added one, the next refresh with nothing changed moves nothing', async () => {
    for (let seed = 1; seed <= 40; seed++) {
      const tasks = randomBoard(seed, 30);
      const random = seeded(seed * 7);
      const pick = () => tasks[Math.floor(random() * tasks.length)].slug;
      const [dropper, waiter] = [pick(), pick()];
      const on = tasks.find((t) => t.slug > waiter)?.slug ?? tasks[0].slug;
      const changes = {
        dropped: tasks.map((t) => (t.slug === dropper ? { ...t, dependsOn: [] } : t)),
        added: tasks.map((t) => (t.slug === waiter ? { ...t, dependsOn: [...t.dependsOn, awaits(on)] } : t)),
      };
      for (const [change, changed] of Object.entries(changes)) {
        for (const widthBound of [undefined, 3]) {
          const refreshed = await laidOutOf(changed, {}, { widthBound, previous: layoutOf(await laidOutOf(tasks, {}, { widthBound })) });
          assert.deepEqual(await laidOutOf(changed, {}, { widthBound, previous: layoutOf(refreshed) }), refreshed, `seed ${seed}, ${change}, bound ${widthBound}`);
        }
      }
    }
  });

  test('every drawn arrow is routed by the layout', async () => {
    let drawn = 0;
    for (const { seed, tasks } of boards) {
      for (const widthBound of [undefined, 2]) {
        const graph = await laidOutOf(tasks, {}, { widthBound });
        for (const e of graph.edges.filter((e) => !e.hidden)) {
          drawn++;
          assert.ok((e.data?.points?.length ?? 0) >= 2, `seed ${seed}, bound ${widthBound}: ${e.id}`);
        }
      }
    }
    assert.ok(drawn > 0, 'the boards draw arrows');
  });
});

describe('dependencyLevels', () => {
  test('a node is one level below the deepest node it waits for', () => {
    const levels = dependencyLevels(['a', 'b', 'c', 'd'], [
      { source: 'a', target: 'b' },
      { source: 'b', target: 'c' },
      { source: 'a', target: 'c' },
    ]);
    assert.deepEqual([...levels], [['a', 0], ['b', 1], ['c', 2], ['d', 0]]);
  });

  test('the levels of a loop are the same whatever order the nodes come in', () => {
    const edges = [
      { source: 'a', target: 'b' },
      { source: 'b', target: 'a' },
      { source: 'b', target: 'c' },
    ];
    const sorted = (ids: string[]) => [...dependencyLevels(ids, edges)].sort(([a], [b]) => a.localeCompare(b));
    assert.deepEqual(sorted(['c', 'b', 'a']), sorted(['a', 'b', 'c']));
  });

  test('a dense graph, where each node waits for every node before it, takes no time', () => {
    const ids = Array.from({ length: 24 }, (_, i) => `n${i}`);
    const edges = ids.flatMap((target, i) => ids.slice(0, i).map((source) => ({ source, target })));
    const started = performance.now();
    const levels = dependencyLevels(ids, edges);
    assert.ok(performance.now() - started < 200, `${Math.round(performance.now() - started)} ms`);
    assert.deepEqual(
      ids.map((id) => levels.get(id)),
      ids.map((_, i) => i),
    );
  });
});

describe('layoutAfter', () => {
  const none = { drawing: undefined, failed: false };

  test('a layout that lands is drawn, and clears an earlier failure', () => {
    assert.deepEqual(layoutAfter(none, { type: 'laid', drawing: 'first' }), { drawing: 'first', failed: false });
    assert.deepEqual(layoutAfter({ drawing: undefined, failed: true }, { type: 'laid', drawing: 'first' }), { drawing: 'first', failed: false });
  });

  test('a layout that fails keeps the last drawing up, and is no failure to show', () => {
    assert.deepEqual(layoutAfter({ drawing: 'first', failed: false }, { type: 'failed' }), { drawing: 'first', failed: false });
  });

  test('a layout that fails with nothing drawn yet is a failure to show', () => {
    assert.deepEqual(layoutAfter<string>(none, { type: 'failed' }), { drawing: undefined, failed: true });
  });

  test('a graph with nothing to lay out takes the last drawing down, so a layout that fails after it is a failure to show', () => {
    const emptied = layoutAfter({ drawing: 'first', failed: false }, { type: 'empty' });
    assert.deepEqual(emptied, none);
    assert.deepEqual(layoutAfter(emptied, { type: 'failed' }), { drawing: undefined, failed: true });
  });

  test('a graph with nothing to lay out clears an earlier failure', () => {
    assert.deepEqual(layoutAfter<string>({ drawing: undefined, failed: true }, { type: 'empty' }), none);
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

  test('leaves the edges, the bands and the positions as they were', async () => {
    const graph = await layoutGraph(shown());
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

describe('shapeKey', () => {
  const tasks = [task('p', { children: [child('a'), child('b')] }), task('a', { parent: 'p' }), task('b', { parent: 'p' }), task('c', { dependsOn: [awaits('a')] }), task('d')];
  const keyOf = (board: GraphTask[], collapsed = new Set<string>()) => shapeKey(taskGraph(board, { status: new Set(), labels: new Set(), onlyParent: undefined }, { collapsed }));

  test('stays when a refresh changes only what the cards say and which column they are in, or a wait the drawing already shows', () => {
    assert.equal(keyOf(tasks.map((t) => ({ ...t, title: 'renamed', updated: '2026-12-08', column: 'review' as const, status: 'review' }))), keyOf(tasks));
    assert.equal(keyOf(tasks.map((t) => (t.slug === 'c' ? { ...t, dependsOn: [awaits('b')] } : t))), keyOf(tasks), 'c waits for another card inside p: still the one arrow from p');
  });

  test('changes with the cards shown, the nest each sits in, and the arrows drawn', () => {
    const changes: [string, GraphTask[], Set<string>?][] = [
      ['a card more', [...tasks, task('e')]],
      ['a closed nest', tasks, new Set(['p'])],
      ['a card out of its nest', tasks.map((t) => (t.slug === 'b' ? { ...t, parent: null } : t))],
      ['another arrow', tasks.map((t) => (t.slug === 'd' ? { ...t, dependsOn: [awaits('c')] } : t))],
    ];
    for (const [change, board, collapsed] of changes) assert.notEqual(keyOf(board, collapsed), keyOf(tasks), change);
  });
});

describe('relayoutKey', () => {
  const keyOf = (tasks: GraphTask[], filters: Partial<GraphFilters> = {}) =>
    relayoutKey(graphOf(tasks, filters), fitKeyOf({ status: new Set(), labels: new Set(), onlyParent: undefined, ...filters }, false));

  test('changes with the filters, even where they show the same cards', () => {
    const backlog = [task('a', { column: 'backlog' }), task('b', { column: 'backlog', dependsOn: [awaits('a')] }), task('u', { column: 'backlog' })];
    const onlyBacklog = { status: new Set<TaskColumn>(['backlog']) };
    assert.equal(shapeKey(graphOf(backlog, onlyBacklog)), shapeKey(graphOf(backlog)), 'the same cards, nests and arrows');
    assert.notEqual(keyOf(backlog, onlyBacklog), keyOf(backlog));
  });

  test('changes when cards with no arrow move to columns that split them into other groups of the Not linked grid', () => {
    const loose = ['u0', 'u1', 'u2', 'u3', 'u4', 'u5'].map((slug) => task(slug, { column: 'backlog' }));
    const columns: TaskColumn[] = ['backlog', 'active', 'review', 'ready', 'backlog', 'active'];
    assert.notEqual(keyOf(loose.map((t, i) => ({ ...t, column: columns[i], status: columns[i] }))), keyOf(loose));
  });

  test('changes when a task finishes with done tasks shown, as what it unblocks drops and reorders the cards of a fresh layout', async () => {
    const active = [task('a'), task('b'), task('c', { dependsOn: [awaits('b')] }), task('d'), task('e', { dependsOn: [awaits('a'), awaits('b')] })];
    const finished = active.map((t) => (t.slug === 'b' ? { ...t, status: 'done' } : t));
    const [before, after] = [graphOf(active), graphOf(finished)];
    const doneShown = fitKeyOf({ status: new Set(), labels: new Set(), onlyParent: undefined }, true);
    assert.equal(shapeKey(after), shapeKey(before), 'the same cards, nests, arrows and Not linked groups');
    assert.notEqual(await fittedWidthBound(after, 0.75), await fittedWidthBound(before, 0.75), 'the bound found');
    assert.notEqual(relayoutKey(after, doneShown), relayoutKey(before, doneShown));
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
