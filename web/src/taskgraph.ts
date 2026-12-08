import type { Edge, Node, XYPosition } from '@xyflow/react';
import type { BoardTask } from '../../tools/ledger/board.ts';
import { cardState, stateShown, type CardState, type StateFilter } from './cardstate.ts';
import { taskShown, viewTasks, type LabelFilter } from './labelfilter.ts';
import { searchMark, type SearchMark } from './search.ts';
import { columnOfStatus, type StatusFilter } from './statusfilter.ts';

export type GraphBand = 'done' | 'progress' | 'ready-for-review' | 'review' | 'ready' | 'blocked';
export type GraphEdgeKind = 'waits' | 'parent';

export type GraphTask = Pick<BoardTask, 'slug' | 'title' | 'status' | 'column' | 'parent' | 'children' | 'dependsOn' | 'labels' | 'pastLimit' | 'updated'>;

/** The board's filters; the graph shows the tasks the board would. */
export interface GraphFilters {
  status: StatusFilter;
  state?: StateFilter;
  labels: LabelFilter;
  onlyParent: string | undefined;
}

/** A task an edge names that the graph does not show as a card. */
export type Ghost = {
  slug: string;
  elsewhere: boolean; // a task of another repo
  repo: string | null; // Ledger's key of that repo, "github.com/owner/name"; null when it is this repo or not known
  band: GraphBand;
  unblocks: number;
};

/** unblocks: how many unfinished cards wait for this node, directly or through others. */
export type TaskNode<T extends GraphTask> = Node<{ task: T; band: GraphBand; unblocks: number; nest?: { children: number; collapsed: boolean } }, 'task'>;
export type GhostNode = Node<Ghost, 'ghost'>;
/** alsoParent: a child's edge to the parent it also waits for, drawn once, as the wait. */
export type GraphEdge = Edge<{ kind: GraphEdgeKind; alsoParent: boolean }>;

/** A heading row starts at `top`; the last node under it ends above `bottom`. */
export interface Heading {
  title: string;
  count: number; // the tasks under it, ghosts left out
  top: number;
  bottom: number;
}

export interface BandHeading extends Heading {
  band: GraphBand;
}

/** A dependency level's row, with how many of its cards are done and ready. */
export interface AreaHeading extends Heading {
  root: string;
  done: number;
  ready: number;
}

/** The cards with no arrow, below the levels, in a grid for each band. */
export interface UnlinkedSection extends Heading {
  groups: BandHeading[];
}

export interface TaskGraph<T extends GraphTask> {
  nodes: (TaskNode<T> | GhostNode)[];
  edges: GraphEdge[];
  bands: AreaHeading[]; // a row for each dependency level
  unlinked: UnlinkedSection | null;
  width: number; // of the widest level or group; the narrower ones are centred on it
  implied: number; // problems.implied.length
  folded: number; // done tasks left off the graph by foldDone
  problems: GraphProblems;
}

/** loops: nodes that wait on each other in a cycle, or a task on itself; implied: waits a longer chain already implies. */
export interface GraphProblems {
  loops: WaitLoop[];
  implied: ImpliedWait[];
}

/** A scroll or two-finger pan moves the graph; with Control held, or Command through `controlScrollFor`, it zooms, as a trackpad pinch does. */
// No zoom key: React Flow sees a held key only from key presses, which miss the page while it lacks keyboard focus
export const SCROLL = { panOnScroll: true, zoomActivationKeyCode: null } as const;

type ScrollFields = Pick<WheelEvent, 'deltaX' | 'deltaY' | 'deltaMode' | 'clientX' | 'clientY' | 'shiftKey' | 'altKey' | 'metaKey' | 'ctrlKey'>;

/** The same scroll with Control held in place of Command, for a scroll with only Command held; React Flow zooms on a Control scroll. */
export function controlScrollFor(scroll: ScrollFields): ScrollFields | undefined {
  if (!scroll.metaKey || scroll.ctrlKey) return undefined;
  const { deltaX, deltaY, deltaMode, clientX, clientY, shiftKey, altKey } = scroll;
  return { deltaX, deltaY, deltaMode, clientX, clientY, shiftKey, altKey, metaKey: false, ctrlKey: true };
}

export const CARD_WIDTH = 260;
/** Every task card's height, on the board and in the graph: the fullest card, a parked parent with two rows of tags, fits whole. */
export const CARD_HEIGHT = 190;
export const COMPACT_WIDTH = 260;
export const COMPACT_HEIGHT = 108;
export const GHOST_WIDTH = 200;
export const GHOST_HEIGHT = 34;
export const HEADING_HEIGHT = 44;
export const GROUP_HEADING_HEIGHT = 28;
export const BAND_PADDING = 20;
const BAND_GAP = 32;
const NODE_GAP = 32;
const GRID_GAP = 16;
const MIN_GRID_COLUMNS = 4;

const BANDS: { band: GraphBand; title: string }[] = [
  { band: 'done', title: 'Done' },
  { band: 'progress', title: 'In progress' },
  { band: 'ready-for-review', title: 'Ready for review' },
  { band: 'review', title: 'In review' },
  { band: 'ready', title: 'Ready to start' },
  { band: 'blocked', title: 'Blocked' },
];

type Waiting = Pick<BoardTask, 'slug' | 'dependsOn'>;

/** The tasks this one waits for; a task that names itself is held up by nothing. */
export const waitsFor = ({ slug, dependsOn }: Waiting) =>
  // A board file written before Ledger listed dependencies has no dependsOn.
  (dependsOn ?? []).filter((d) => d.repo !== null || d.slug !== slug);

/** The tasks of this board that wait for this one directly, by slug. */
export const unblocksOf = <T extends Waiting>({ slug }: Pick<BoardTask, 'slug'>, tasks: readonly T[]): T[] =>
  tasks.filter((t) => waitsFor(t).some((d) => d.repo === null && d.slug === slug)).sort((a, b) => a.slug.localeCompare(b.slug));

/** The slugs of the tasks this one waits for that are not done. */
export const blockedBy = (task: Waiting) =>
  waitsFor(task)
    .filter((d) => !d.done)
    .map((d) => d.slug);

/** A backlog parent counts as started once any child has left the backlog. */
export const childStarted = (task: Pick<BoardTask, 'children'>) => task.children.some((c) => c.status !== 'backlog');

// done is retired or marked done; ready for review and in review are their columns; a backlog task is in progress once a child has started, else ready when all it waits for is done, else blocked; every other status is in progress
export function bandOf(task: Waiting & Pick<BoardTask, 'column' | 'status' | 'children'>): GraphBand {
  if (task.column === 'retired' || task.status === 'done') return 'done';
  if (task.column === 'ready') return 'ready-for-review';
  if (task.column === 'review') return 'review';
  if (task.column !== 'backlog' || childStarted(task)) return 'progress';
  return blockedBy(task).length ? 'blocked' : 'ready';
}

/** One end of a relation: a task of this repo, or one elsewhere, in a known repo or not. */
interface Ref {
  slug: string;
  elsewhere: boolean;
  repo: string | null;
}

const ref = (slug: string, repo: string | null = null, elsewhere = repo !== null): Ref => ({ slug, elsewhere, repo: repo?.toLowerCase() ?? null });

/** Unique per repo and slug, and never a slug, so a ghost of this repo cannot clash with a card. */
const ghostId = ({ slug, elsewhere, repo }: Ref) => `ghost:${elsewhere ? (repo?.toLowerCase() ?? '?') : ''}/${slug}`;

interface Relation {
  from: Ref;
  to: Ref;
}

/** From each task this one waits for to this one; done: Ledger lists the task waited for as finished. */
const waitsOf = (task: GraphTask): (Relation & { done: boolean })[] =>
  waitsFor(task).map((d) => ({ from: ref(d.slug, d.repo), to: ref(task.slug), done: d.done }));

/** From this task's parent to it, and from it to each of its children. */
function parentLinksOf(task: GraphTask): Relation[] {
  const self = ref(task.slug);
  return [
    // A board file written before Ledger named a parent's repo has no parent.repo.
    ...(task.parent ? [{ from: ref(task.parent.slug, task.parent.repo ?? null, task.parent.elsewhere), to: self }] : []),
    ...task.children.map((c) => ({ from: self, to: ref(c.slug, c.repo) })),
  ];
}

const linkId = (source: string, target: string) => `${source}->${target}`;

const arrow = (color: string) => ({ type: 'arrowclosed' as const, color, width: 16, height: 16 });

/** met: the task waited for is done. */
function edgeOf(kind: GraphEdgeKind, source: string, target: string, { alsoParent = false, met = false } = {}): GraphEdge {
  return {
    id: `${kind}:${linkId(source, target)}`,
    source,
    target,
    data: { kind, alsoParent },
    className: `task-edge ${kind}${alsoParent ? ' also-parent' : ''}${met ? ' met' : ''}`,
    ...(kind === 'waits' && { markerEnd: arrow(met ? 'var(--edge-met)' : 'var(--edge-default)') }),
  };
}

interface Sized {
  id: string;
  width: number;
  height: number;
}

/** A node as the last layout of the same view drew it: its x, its top and bottom, the nest it sat in, and how many cards it unblocked then. */
export interface Drawn {
  x: number;
  top: number;
  bottom: number;
  parentId: string | undefined;
  unblocks: number;
}

/** Two nodes shared a row: they sat in the same nest, side by side. */
const sharedRow = (a: Drawn, b: Drawn) => a.parentId === b.parentId && a.top < b.bottom && b.top < a.bottom;

/** A node to lay out: how many cards it unblocks now and, when it was drawn before, how. */
interface Placed extends Sized {
  unblocks: number;
  last?: Drawn;
}

const gridColumns = (width: number, gap: number) => Math.max(MIN_GRID_COLUMNS, Math.floor((width + gap) / (CARD_WIDTH + gap)));

/** The members left to right in rows of `columns`, each row as tall as its tallest member. */
function grid(members: Sized[], columns: number, gap: number) {
  const position = new Map<string, XYPosition>();
  let width = 0;
  let height = 0;
  for (let i = 0; i < members.length; i += columns) {
    const row = members.slice(i, i + columns);
    const y = height && height + gap;
    let x = 0;
    for (const m of row) {
      position.set(m.id, { x, y });
      x += m.width + gap;
    }
    width = Math.max(width, x - gap);
    height = y + Math.max(...row.map((m) => m.height));
  }
  return { position, width, height };
}

/**
 * `row` in its fresh order, but with the nodes drawn before put back in the places they hold, each pair that shared
 * a row then in its old left-to-right order, so a new node, or one from another row, still goes where the fresh order
 * puts it. A node whose unblocks count rose above that of one drawn left of it is free to pass it, and does where
 * the fresh order has it first.
 */
// a refresh keeps the left-to-right order of the cards that were already drawn together in a row, except that a card whose unblocks count rose above another's may pass it
function keptOrder<N extends Pick<Placed, 'unblocks' | 'last'>>(row: readonly N[]): N[] {
  const wasDrawn = (n: N): n is N & { last: Drawn } => n.last !== undefined;
  const stays = (left: N & { last: Drawn }, right: N & { last: Drawn }) =>
    sharedRow(left.last, right.last) && left.last.x < right.last.x && !(right.last.unblocks <= left.last.unblocks && right.unblocks > left.unblocks);
  const waiting = row.filter(wasDrawn);
  return row.map((n) => {
    if (!wasDrawn(n)) return n;
    const next = waiting.findIndex((v) => !waiting.some((u) => stays(u, v)));
    return waiting.splice(next, 1)[0];
  });
}

/** Drops each arrow A->C that a longer path A->B->...->C already implies; what reaches what stays the same. */
export function transitiveReduction<E extends { source: string; target: string }>(edges: readonly E[]): E[] {
  const kept = new Set(edges);
  const reachesWithout = (skip: E) => {
    const seen = new Set<string>();
    const todo = [skip.source];
    while (todo.length) {
      const at = todo.pop()!;
      for (const e of kept) {
        if (e === skip || e.source !== at || seen.has(e.target)) continue;
        if (e.target === skip.target) return true;
        seen.add(e.target);
        todo.push(e.target);
      }
    }
    return false;
  };
  for (const e of edges) if (reachesWithout(e)) kept.delete(e);
  return edges.filter((e) => kept.has(e));
}

interface Wait {
  source: string;
  target: string;
}

const byLocale = (a: string, b: string) => a.localeCompare(b);

/** What each node waits on next, by id, so every walk over them is the same each time. */
function successors(edges: readonly Wait[]) {
  const next = new Map<string, string[]>();
  for (const { source, target } of edges) next.set(source, [...(next.get(source) ?? []), target]);
  for (const ids of next.values()) ids.sort(byLocale);
  return next;
}

/** Tarjan's strongly connected components: the groups in which every node reaches every other. */
function stronglyConnected(ids: readonly string[], next: ReadonlyMap<string, readonly string[]>) {
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const groups: string[][] = [];
  const visit = (id: string) => {
    index.set(id, index.size);
    low.set(id, index.get(id)!);
    stack.push(id);
    onStack.add(id);
    for (const n of next.get(id) ?? []) {
      if (!index.has(n)) visit(n);
      if (onStack.has(n)) low.set(id, Math.min(low.get(id)!, low.get(n)!));
    }
    if (low.get(id) !== index.get(id)) return;
    const group = stack.splice(stack.indexOf(id));
    for (const n of group) onStack.delete(n);
    groups.push(group);
  };
  for (const id of ids) if (!index.has(id)) visit(id);
  return groups;
}

// Finding a cycle through every member is exponential at worst; past this many steps a group is listed in walk order instead.
const LOOP_SEARCH_LIMIT = 10_000;

/** A group's members from its smallest id along one cycle through them all, or, where there is none, in depth-first order. */
function loopThrough(group: readonly string[], next: ReadonlyMap<string, readonly string[]>): WaitLoop {
  const members = new Set(group);
  const inside = (id: string) => (next.get(id) ?? []).filter((n) => members.has(n));
  const start = [...group].sort(byLocale)[0];
  const path = [start];
  let steps = 0;
  const closes = (): boolean => {
    const at = path.at(-1)!;
    if (path.length === members.size) return inside(at).includes(start);
    if (++steps > LOOP_SEARCH_LIMIT) return false;
    for (const n of inside(at)) {
      if (path.includes(n)) continue;
      path.push(n);
      if (closes()) return true;
      path.pop();
    }
    return false;
  };
  if (closes()) return { ids: path, cycle: true };
  const order: string[] = [];
  const walk = (id: string) => {
    order.push(id);
    for (const n of inside(id)) if (!order.includes(n)) walk(n);
  };
  walk(start);
  return { ids: order, cycle: false };
}

/** Nodes that wait on each other; cycle: `ids` follow the arrows round, else no one cycle runs through them all and they are in walk order. */
export interface WaitLoop {
  ids: string[];
  cycle: boolean;
}

/**
 * Every group of nodes that wait on each other in a cycle, and each of `selfWaits`, which waits on itself; each loop
 * from its smallest id, the loops by that id.
 */
export function waitLoops(edges: readonly Wait[], selfWaits: readonly string[]): WaitLoop[] {
  const next = successors(edges);
  const ids = [...new Set(edges.flatMap((e) => [e.source, e.target]))].sort(byLocale);
  const groups = stronglyConnected(ids, next)
    .filter((group) => group.length > 1)
    .map((group) => loopThrough(group, next));
  const selves = [...new Set(selfWaits)].map((id) => ({ ids: [id], cycle: true }));
  return [...groups, ...selves].sort((a, b) => a.ids[0].localeCompare(b.ids[0]) || a.ids.length - b.ids.length);
}

/** A wait that a longer chain already implies; via: the ids between its ends on the shortest such chain. */
export interface ImpliedWait extends Wait {
  via: string[];
}

/** The ids between `wait`'s ends on the shortest other chain of `edges` from one to the other; on a tie, the one through the smaller ids. */
function shortestVia(edges: readonly Wait[], wait: Wait) {
  const next = successors(edges.filter((e) => e !== wait));
  const cameFrom = new Map([[wait.source, wait.source]]);
  const todo = [wait.source];
  for (const at of todo) {
    for (const n of next.get(at) ?? []) {
      if (cameFrom.has(n)) continue;
      cameFrom.set(n, at);
      todo.push(n);
    }
  }
  const via: string[] = [];
  for (let at = cameFrom.get(wait.target); at !== undefined && at !== wait.source; at = cameFrom.get(at)) via.unshift(at);
  return via;
}

/** Each wait `transitiveReduction` drops, in the order given, with the chain that implies it. */
export function impliedWaits(edges: readonly Wait[]): ImpliedWait[] {
  const kept = new Set(transitiveReduction(edges));
  return edges.filter((e) => !kept.has(e) && e.source !== e.target).map((e) => ({ source: e.source, target: e.target, via: shortestVia(edges, e) }));
}

/** "2 loops · 3 implied", "1 loop", "3 implied": loops first, as they are what blocks work. */
export function problemsLabel({ loops, implied }: GraphProblems) {
  return [...(loops.length ? [`${loops.length} ${loops.length === 1 ? 'loop' : 'loops'}`] : []), ...(implied.length ? [`${implied.length} implied`] : [])].join(' · ');
}

/** How many waits stand before each node: 0 for one that waits for nothing, else one more than the deepest node it waits for. */
export function dependencyLevels(ids: readonly string[], edges: readonly { source: string; target: string }[]) {
  const level = new Map(ids.map((id) => [id, 0]));
  const waitsOn = new Map(ids.map((id) => [id, [] as string[]]));
  for (const e of edges) waitsOn.get(e.target)?.push(e.source);
  const visiting = new Set<string>();
  const depth = (id: string): number => {
    if (visiting.has(id)) return 0; // a cycle: count no further round it
    visiting.add(id);
    const d = Math.max(0, ...waitsOn.get(id)!.filter((s) => level.has(s)).map((s) => depth(s) + 1));
    visiting.delete(id);
    return d;
  };
  for (const id of ids) level.set(id, depth(id));
  return level;
}

/**
 * One row per dependency level, top to bottom; inside a row the nodes are ordered by the mean position of what
 * they wait for, so arrows run as straight down as they can. A row wider than LEVEL_ROW_MAX stacks the nodes that feed the
 * same nearest waiter in one column above it, so a wrapped row's arrows run along their stack rather than across others.
 */
const LEVEL_ROW_MAX = 8;
const NEST_MAX = 30;
const CHAIN_LIMIT = 64;
const NEST_PAD = 14;
const NEST_HEAD = 58;
const NEST_ROW_GAP = 40;

/** Each shown parent with 2 to NEST_MAX shown children, and those children's slugs; a child may be a nest in turn. */
function nestsOf(shown: readonly GraphTask[]) {
  const kidsOf = new Map<string, string[]>();
  for (const t of shown) if (t.parent && !t.parent.elsewhere && t.parent.slug !== t.slug) kidsOf.set(t.parent.slug, [...(kidsOf.get(t.parent.slug) ?? []), t.slug]);
  const slugs = new Set(shown.map((t) => t.slug));
  return new Map([...kidsOf].filter(([p, kids]) => slugs.has(p) && kids.length >= 2 && kids.length <= NEST_MAX));
}

/** The chain of parents above `id`, nearest first; a parent cycle ends it. */
function chainUp(id: string, parentOf: ReadonlyMap<string, string>) {
  const chain: string[] = [];
  for (let at = parentOf.get(id); at !== undefined && at !== id && !chain.includes(at) && chain.length < CHAIN_LIMIT; at = parentOf.get(at)) chain.push(at);
  return chain;
}

/** Level rows stacked top to bottom, each centred, with no headings. */
function stackRows(rows: { position: ReadonlyMap<string, XYPosition>; width: number; height: number }[]) {
  const width = Math.max(0, ...rows.map((r) => r.width));
  const position = new Map<string, XYPosition>();
  let top = 0;
  for (const r of rows) {
    for (const [id, p] of r.position) position.set(id, { x: (width - r.width) / 2 + p.x, y: top + p.y });
    top += r.height + NEST_ROW_GAP;
  }
  return { position, width, height: Math.max(0, top - NEST_ROW_GAP) };
}

/** The members as columns, left to right, each column stacked top to bottom. */
function stacks(columns: Sized[][], gap: number) {
  const position = new Map<string, XYPosition>();
  let x = 0;
  let height = 0;
  for (const column of columns) {
    let y = 0;
    for (const m of column) {
      position.set(m.id, { x, y });
      y += m.height + STACK_GAP;
    }
    x += Math.max(...column.map((m) => m.width)) + gap;
    height = Math.max(height, y - STACK_GAP);
  }
  return { position, width: Math.max(0, x - gap), height };
}

const STACK_GAP = 10;

// with `columns`, every row is a plain grid that wraps after that many nodes, so the graph's shape can follow the pane's
function layoutLevels<M extends Placed & { card: boolean; band: GraphBand }>(members: M[], edges: GraphEdge[], columns?: number) {
  const level = dependencyLevels(
    members.map((m) => m.id),
    edges,
  );
  const rows: M[][] = [];
  for (const m of members) (rows[level.get(m.id)!] ??= []).push(m);
  const slot = new Map<string, number>();
  const placeRow = (row: M[]) => row.forEach((m, i) => slot.set(m.id, i - row.length / 2));
  const neighbours = (id: string, up: boolean) => edges.filter((e) => (up ? e.target === id : e.source === id)).map((e) => slot.get(up ? e.source : e.target)).filter((x) => x !== undefined);
  const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : undefined);
  rows.forEach((row) => row && placeRow(row));
  for (let sweep = 0; sweep < 4; sweep++) {
    const order = sweep % 2 === 0 ? rows : [...rows].reverse();
    for (const row of order) {
      if (!row) continue;
      const key = new Map(row.map((m) => [m.id, mean(neighbours(m.id, sweep % 2 === 0)) ?? slot.get(m.id)!]));
      row.sort((a, b) => key.get(a.id)! - key.get(b.id)!);
      placeRow(row);
    }
  }
  for (const [n, row] of rows.entries()) {
    if (!row) continue;
    rows[n] = keptOrder(row);
    placeRow(rows[n]);
  }
  return rows.flatMap((row, n) => {
    if (!row) return [];
    const nearestWaiter = (id: string) =>
      edges
        .filter((e) => e.source === id)
        .map((e) => e.target)
        .sort((a, b) => level.get(a)! - level.get(b)! || slot.get(a)! - slot.get(b)!)[0] ?? id;
    const groups = new Map<string, M[]>();
    for (const m of row) groups.set(nearestWaiter(m.id), [...(groups.get(nearestWaiter(m.id)) ?? []), m]);
    const laid =
      columns ? grid(row, columns, NODE_GAP)
      : row.length <= LEVEL_ROW_MAX ? grid(row, row.length, NODE_GAP)
      : stacks([...groups.values()], NODE_GAP);
    const cards = row.filter((m) => m.card);
    const heading: AreaHeading = {
      root: `level:${n}`,
      title: n === 0 ? 'Level 0 · waits for nothing' : `Level ${n} · ${n} ${n === 1 ? 'wait' : 'waits'} deep`,
      count: cards.length,
      done: cards.filter((m) => m.band === 'done').length,
      ready: cards.filter((m) => m.band === 'ready').length,
      top: 0,
      bottom: 0,
    };
    return [{ heading, ...laid }];
  });
}

/**
 * How many nodes `isCounted` accepts wait for each node over `edges`, directly or through others,
 * each once, so a cycle ends. The walk goes only through `isOpen` nodes, and a closed node has none.
 * A node never waits for itself.
 */
function waitersCounter(edges: readonly { source: string; target: string }[], isOpen: (id: string) => boolean, isCounted: (id: string) => boolean) {
  const waiters = new Map<string, string[]>();
  for (const { source, target } of edges) waiters.set(source, [...(waiters.get(source) ?? []), target]);
  return (id: string) => {
    if (!isOpen(id)) return 0;
    const seen = new Set([id]);
    const next = [id];
    let count = 0;
    while (next.length) {
      for (const waiter of waiters.get(next.pop()!) ?? []) {
        if (seen.has(waiter) || !isOpen(waiter)) continue;
        seen.add(waiter);
        next.push(waiter);
        if (isCounted(waiter)) count++;
      }
    }
    return count;
  };
}

/** How many unfinished `tasks` wait for a task of them, directly or through other unfinished ones: the graph's "unblocks N" when it shows them all. */
export function unblocksCounter(tasks: readonly (Waiting & Pick<BoardTask, 'column' | 'status' | 'children'>)[]) {
  const open = new Set(tasks.filter((t) => bandOf(t) !== 'done').map((t) => t.slug));
  const waits = tasks.flatMap((t) => waitsFor(t).flatMap((d) => (d.repo === null ? [{ source: d.slug, target: t.slug }] : [])));
  return waitersCounter(
    waits,
    (slug) => open.has(slug),
    () => true,
  );
}

const bySlug = (a: { slug: string }, b: { slug: string }) => a.slug.localeCompare(b.slug);
const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id);
const byUnblocks = (a: { unblocks: number }, b: { unblocks: number }) => b.unblocks - a.unblocks;

export interface LayoutOptions {
  foldDone?: boolean;
  collapsed?: ReadonlySet<string>;
  previous?: PreviousLayout;
  /** The most nodes on one line of a level row, at the top or inside an open nest, or of the Not linked grid; below 1 counts as 1. */
  columns?: number;
}

/**
 * The tasks the board shows, as cards in a row for each dependency level, with an edge for each task one waits for.
 * Parent links are left to `withSelection`.
 */
export function taskGraph<T extends GraphTask>(tasks: readonly T[], { status, state = new Set(), labels, onlyParent }: GraphFilters, { foldDone = false, collapsed = new Set<string>(), previous, columns: asked }: LayoutOptions = {}): TaskGraph<T> {
  const perLine = asked === undefined ? undefined : Math.max(1, Math.floor(asked));
  const sorted = [...tasks].sort(bySlug);
  const onBoard = new Map(sorted.map((t) => [t.slug, t]));
  const filtered = viewTasks(sorted, 'board', onlyParent).filter((t) => taskShown(t, status, labels) && stateShown(t, state));
  const unfolded = foldDone ? filtered.filter((t) => bandOf(t) !== 'done') : filtered;
  const nests = nestsOf(unfolded);
  // A collapsed nest stands in for its children: their waits are drawn to and from it.
  const nestParent = new Map([...nests].flatMap(([p, kids]) => kids.map((k) => [k, p] as const)));
  const hiddenInto = new Map(
    unfolded.flatMap((t) => {
      const outermost = chainUp(t.slug, nestParent).findLast((p) => collapsed.has(p));
      return outermost ? [[t.slug, outermost] as const] : [];
    }),
  );
  const shown = unfolded.filter((t) => !hiddenInto.has(t.slug));
  const isDoneRef = (r: Ref, done: boolean) => done || (!r.elsewhere && onBoard.has(r.slug) && bandOf(onBoard.get(r.slug)!) === 'done');
  const shownSlugs = new Set(shown.map((t) => t.slug));
  const isShown = (r: Ref) => !r.elsewhere && (shownSlugs.has(r.slug) || hiddenInto.has(r.slug));
  const idOf = (r: Ref) => (isShown(r) ? (hiddenInto.get(r.slug) ?? r.slug) : ghostId(r));

  const childBands = new Map(
    sorted.flatMap((t) => t.children.map((c) => [ghostId(ref(c.slug, c.repo)), bandOf({ slug: c.slug, column: columnOfStatus(c.status), status: c.status, children: [], dependsOn: [] })])),
  );
  // a task a wait names but the graph does not show is a ghost, so filtering hides a card, never a wait; Ledger tells whether it is done, and a child's status where it has not finished
  const ghostOf = (r: Ref, done: boolean): Omit<Ghost, 'unblocks'> => {
    const task = r.elsewhere ? undefined : onBoard.get(r.slug);
    return { ...r, band: task ? bandOf(task) : done ? 'done' : (childBands.get(ghostId(r)) ?? 'progress') };
  };

  const ghosts = new Map<string, Omit<Ghost, 'unblocks'>>();
  const addGhost = (r: Ref, done: boolean) => {
    if (!isShown(r) && !ghosts.has(ghostId(r))) ghosts.set(ghostId(r), ghostOf(r, done));
  };
  const waits = new Map<string, { source: string; target: string }>();
  // A collapsed nest stands in for its children only in the drawing; problems are found between the tasks themselves.
  const ownIdOf = (r: Ref) => (isShown(r) ? r.slug : ghostId(r));
  const ownWaits = new Map<string, Wait>();
  for (const { from, to, done } of sorted.flatMap(waitsOf)) {
    // A folded done task holds nothing up, so its waits go with it.
    if (foldDone && (isDoneRef(from, done) || isDoneRef(to, false))) continue;
    if (!isShown(from) && !isShown(to)) continue;
    ownWaits.set(linkId(ownIdOf(from), ownIdOf(to)), { source: ownIdOf(from), target: ownIdOf(to) });
    const [source, target] = [idOf(from), idOf(to)];
    if (source === target) continue;
    addGhost(from, done);
    addGhost(to, false);
    waits.set(linkId(source, target), { source, target });
  }
  const bandOfNode = new Map<string, GraphBand>([...shown.map((t) => [t.slug, bandOf(t)] as const), ...[...ghosts].map(([id, g]) => [id, g.band] as const)]);
  const parentLinks = new Set(sorted.flatMap(parentLinksOf).map(({ from, to }) => linkId(idOf(from), idOf(to))));
  // a wait on a done card or ghost is met, and drawn in the done green
  const everyWait = [...waits]
    .map(([id, { source, target }]) => edgeOf('waits', source, target, { alsoParent: parentLinks.has(id), met: bandOfNode.get(source) === 'done' }))
    .sort(byId);
  const sortedEdges = transitiveReduction(everyWait);
  // a loop of waits, a task waiting on itself among them, and a wait a longer chain implies are problems the toolbar lists
  const selfWaits = unfolded.filter(({ slug, dependsOn }) => (dependsOn ?? []).some((d) => d.repo === null && d.slug === slug)).map((t) => t.slug);
  const problemWaits = [...ownWaits].sort(([a], [b]) => a.localeCompare(b)).map(([, wait]) => wait);
  const problems = { loops: waitLoops(problemWaits, selfWaits), implied: impliedWaits(problemWaits) };

  // an unfinished node unblocks each unfinished card that waits for it, directly or through other unfinished nodes; a done one holds nothing up
  const countWaiters = waitersCounter(
    sortedEdges,
    (id) => bandOfNode.get(id) !== 'done',
    (id) => shownSlugs.has(id),
  );
  const unblocks = new Map([...bandOfNode.keys()].map((id) => [id, countWaiters(id)]));
  const members = [
    ...shown.map((task) => ({ id: task.slug, slug: task.slug, card: true, width: COMPACT_WIDTH, height: COMPACT_HEIGHT })),
    ...[...ghosts].map(([id, ghost]) => ({ id, slug: ghost.slug, card: false, width: GHOST_WIDTH, height: GHOST_HEIGHT })),
  ]
    .map((m) => ({ ...m, band: bandOfNode.get(m.id)!, unblocks: unblocks.get(m.id)!, last: previous?.get(m.id) }))
    .sort((a, b) => byUnblocks(a, b) || bySlug(a, b) || byId(a, b));

  // an open nest is laid out as one node the size of its children's own level layout, and their waits count as its waits
  const open = new Map([...nests].filter(([p]) => !collapsed.has(p) && !hiddenInto.has(p)));
  const childOf = new Map([...open].flatMap(([p, kids]) => kids.map((k) => [k, p] as const)));
  /** `id` as `scope` sees it: itself, or the ancestor directly inside `scope` (null: the top); undefined when it is outside `scope`. */
  const seenFrom = (id: string, scope: string | null) => {
    const path = [id, ...chainUp(id, childOf)];
    const i = scope === null ? path.length - 1 : path.indexOf(scope) - 1;
    return i >= 0 ? path[i] : undefined;
  };
  const edgesIn = (scope: string | null) => [
    ...new Map(
      sortedEdges.flatMap((e) => {
        const [source, target] = [seenFrom(e.source, scope), seenFrom(e.target, scope)];
        return source !== undefined && target !== undefined && source !== target ? [[linkId(source, target), { ...e, source, target }] as const] : [];
      }),
    ).values(),
  ];
  const memberById = new Map(members.map((m) => [m.id, m]));
  const boxSize = new Map<string, { width: number; height: number }>();
  const sized = <M extends Sized>(m: M): M => ({ ...m, ...boxSize.get(m.id) });
  const inner = new Map<string, ReturnType<typeof stackRows>>();
  const depth = (id: string) => chainUp(id, childOf).length;
  for (const [p, kids] of [...open].sort(([a], [b]) => depth(b) - depth(a))) {
    const laid = stackRows(layoutLevels(kids.map((k) => sized(memberById.get(k)!)), edgesIn(p), perLine));
    inner.set(p, laid);
    boxSize.set(p, { width: Math.max(COMPACT_WIDTH, laid.width) + 2 * NEST_PAD, height: NEST_HEAD + laid.height + NEST_PAD });
  }
  const layoutMembers = members.filter((m) => !childOf.has(m.id)).map(sized);
  const layoutEdges = edgesIn(null);
  const layoutLinked = new Set(layoutEdges.flatMap((e) => [e.source, e.target]));
  // a wait that enters or leaves an open nest is drawn to the edge of the outermost nest it crosses; the wait to the child stays, hidden, so tracing still follows it
  const drawnAt = (e: GraphEdge) => {
    const above = new Set(chainUp(e.target, childOf));
    const scope = chainUp(e.source, childOf).find((p) => above.has(p)) ?? null;
    return [seenFrom(e.source, scope)!, seenFrom(e.target, scope)!] as const;
  };
  const toBox = new Map<string, GraphEdge>();
  const hidden = new Set<string>();
  for (const e of sortedEdges) {
    const [source, target] = drawnAt(e);
    if ((source === e.source && target === e.target) || source === target) continue;
    hidden.add(e.id);
    const id = `waits:${linkId(source, target)}`;
    if (!toBox.has(id)) toBox.set(id, { ...e, id, source, target });
  }
  const drawnEdges = [
    ...sortedEdges.map((e) => (hidden.has(e.id) ? { ...e, hidden: true } : e)),
    ...[...toBox.values()].filter((e) => !sortedEdges.some((d) => d.id === e.id)),
  ].sort(byId);
  const laidOut = layoutLevels(
    layoutMembers.filter((m) => layoutLinked.has(m.id)),
    layoutEdges,
    perLine,
  ).filter((b) => b.position.size > 0);

  // a card with no arrow tells nothing about order, so it waits in a compact grid below the levels, split by band
  const unlinkedCards = layoutMembers.filter((m) => !layoutLinked.has(m.id));
  const columns = perLine ?? gridColumns(Math.max(0, ...laidOut.map((b) => b.width)), GRID_GAP);
  const groups = BANDS.map(({ band, title }) => {
    const inGroup = unlinkedCards.filter((m) => m.band === band);
    return { band, title, count: inGroup.length, ...grid(inGroup, columns, GRID_GAP) };
  }).filter((g) => g.count > 0);

  const width = Math.max(0, ...laidOut.map((b) => b.width), ...groups.map((g) => g.width));
  const position = new Map<string, XYPosition>();
  const place = (laid: { position: ReadonlyMap<string, XYPosition>; width: number }, top: number) => {
    const left = (width - laid.width) / 2;
    for (const [id, p] of laid.position) position.set(id, { x: left + p.x, y: top + p.y });
  };
  const bands: TaskGraph<T>['bands'] = [];
  let top = 0;
  for (const { heading, ...laid } of laidOut) {
    place(laid, top + HEADING_HEIGHT);
    const bottom = top + HEADING_HEIGHT + laid.height + BAND_PADDING;
    bands.push({ ...heading, top, bottom });
    top = bottom + BAND_GAP;
  }

  let unlinked: UnlinkedSection | null = null;
  if (groups.length) {
    const headings: BandHeading[] = [];
    let groupTop = top + HEADING_HEIGHT;
    for (const g of groups) {
      place(g, groupTop + GROUP_HEADING_HEIGHT);
      const bottom = groupTop + GROUP_HEADING_HEIGHT + g.height;
      headings.push({ band: g.band, title: g.title, count: g.count, top: groupTop, bottom });
      groupTop = bottom + GRID_GAP;
    }
    unlinked = { title: 'Not linked', count: unlinkedCards.length, top, bottom: headings.at(-1)!.bottom + BAND_PADDING, groups: headings };
  }

  const taskNodes = shown.map((task): TaskNode<T> => {
    const parentId = childOf.get(task.slug);
    const nest = nests.get(task.slug);
    const box = inner.get(task.slug);
    const at = parentId ? inner.get(parentId)!.position.get(task.slug)! : position.get(task.slug)!;
    return {
      id: task.slug,
      type: 'task',
      position: parentId ? { x: at.x + NEST_PAD + (boxSize.get(parentId)!.width - 2 * NEST_PAD - inner.get(parentId)!.width) / 2, y: at.y + NEST_HEAD } : at,
      ...(parentId && { parentId }),
      data: { task, band: bandOfNode.get(task.slug)!, unblocks: unblocks.get(task.slug)!, ...(nest && { nest: { children: nest.length, collapsed: !box } }) },
      width: box ? boxSize.get(task.slug)!.width : COMPACT_WIDTH,
      height: box ? boxSize.get(task.slug)!.height : COMPACT_HEIGHT,
    };
  });
  const ghostNodes = [...ghosts].map(
    ([id, ghost]): GhostNode => ({ id, type: 'ghost', position: position.get(id)!, data: { ...ghost, unblocks: unblocks.get(id)! }, width: GHOST_WIDTH, height: GHOST_HEIGHT }),
  );
  const bandRank = (n: { data: { band: GraphBand } }) => BANDS.findIndex((b) => b.band === n.data.band);
  // React Flow needs a parent node before its children.
  const nodes = [...taskNodes, ...ghostNodes].sort((a, b) => depth(a.id) - depth(b.id) || bandRank(a) - bandRank(b) || a.id.localeCompare(b.id));
  return { nodes, edges: drawnEdges, bands, unlinked, width, implied: problems.implied.length, folded: filtered.length - shown.length, problems };
}

/** The box the view fits: the level rows and the Not linked section, with the padding of their headings. */
const drawnShape = ({ width, bands, unlinked }: TaskGraph<GraphTask>) => (width + 2 * BAND_PADDING) / (unlinked?.bottom ?? bands.at(-1)!.bottom);

/** The `columns` for `taskGraph` that makes the graph's width over its height nearest `aspect`, the narrower on a tie; 1 for an empty graph. */
export function fittedColumns(tasks: readonly GraphTask[], filters: GraphFilters, options: Omit<LayoutOptions, 'columns'>, aspect: number): number {
  // with no limit on the width, each row at every scope lies on one line, so a line's members are a row's members
  const { nodes } = taskGraph(tasks, filters, { ...options, columns: Infinity });
  if (!nodes.length) return 1;
  const perLine = new Map<string, number>();
  for (const { parentId, position } of nodes) {
    const line = `${parentId ?? ''} ${position.y}`;
    perLine.set(line, (perLine.get(line) ?? 0) + 1);
  }
  const longestRow = Math.max(...perLine.values());
  let best = 1;
  let bestMiss = Infinity;
  for (let columns = 1; columns <= longestRow; columns++) {
    const miss = Math.abs(Math.log(drawnShape(taskGraph(tasks, filters, { ...options, columns }))) - Math.log(aspect));
    if (miss < bestMiss) [best, bestMiss] = [columns, miss];
  }
  return best;
}

// a second tap on the selected card clears the selection
export function toggleSelection(selected: string | undefined, slug: string): string | undefined {
  return slug === selected ? undefined : slug;
}

/**
 * The graph with a dashed edge from the selected card's parent and to each of its children, where
 * that relative is a card too, and with what the selected card waits for and what waits for it marked by `focusOn`.
 * The nodes stay where they are, so a click never moves a card.
 */
// parent links are drawn only for the selected card; drawn for every card, most of them cross bands and hide the waits
export function withSelection<T extends GraphTask>(graph: TaskGraph<T>, selected: string | undefined): TaskGraph<T> {
  const cards = new Map(graph.nodes.flatMap((n) => (n.type === 'task' ? [[n.id, n.data.task] as const] : [])));
  if (selected === undefined || !cards.has(selected)) return graph;
  const isCard = (r: Ref) => !r.elsewhere && cards.has(r.slug);
  // a child drawn inside its parent's open nest needs no line: the box shows the link, and a line per child crosses every card in it
  const drawn = new Set([...graph.edges.map((e) => linkId(e.source, e.target)), ...graph.nodes.flatMap((n) => (n.parentId ? [linkId(n.parentId, n.id)] : []))]);
  const added = new Map<string, GraphEdge>();
  for (const { from, to } of [...cards.values()].flatMap(parentLinksOf)) {
    const id = linkId(from.slug, to.slug);
    if (from.slug === to.slug || !isCard(from) || !isCard(to) || (from.slug !== selected && to.slug !== selected) || drawn.has(id)) continue;
    added.set(id, edgeOf('parent', from.slug, to.slug));
  }
  return focusOn({ ...graph, edges: [...graph.edges, ...added.values()].sort(byId) }, selected);
}

type FocusMark = 'focused' | 'upstream' | 'downstream' | 'related' | 'faded';

const marked = <E extends { className?: string }>(element: E, mark: FocusMark | SearchMark): E => ({ ...element, className: element.className ? `${element.className} ${mark}` : mark });

const CHAIN_ARROW: Partial<Record<FocusMark, string>> = { upstream: 'var(--blue)', downstream: 'var(--pink)', faded: 'var(--edge-faded)' };

/** Every node `links` leads to from `start`, directly or through others, each once, so a cycle ends; `start` only when a cycle leads back to it. */
function reachable(start: string, links: readonly (readonly [string, string])[]) {
  const next = new Map<string, string[]>();
  for (const [from, to] of links) next.set(from, [...(next.get(from) ?? []), to]);
  const seen = new Set<string>();
  const todo = [start];
  while (todo.length) {
    for (const id of next.get(todo.pop()!) ?? []) {
      if (seen.has(id)) continue;
      seen.add(id);
      todo.push(id);
    }
  }
  return seen;
}

/**
 * Marks, as class names, `selected` and its parent lines focused, every node it waits for and the waits
 * leading to it upstream, every node that waits for it and the waits leading there downstream, a parent
 * or child on neither chain related, and the rest faded. A node or wait on both chains, which only a
 * cycle makes, is upstream.
 */
// a selected card brings out what it waits for in blue and what waits for it in pink, as far as the waits go
function focusOn<T extends GraphTask>(graph: TaskGraph<T>, selected: string): TaskGraph<T> {
  const waits = graph.edges.filter((e) => e.data?.kind === 'waits');
  const upstream = reachable(selected, waits.map((e) => [e.target, e.source]));
  const downstream = reachable(selected, waits.map((e) => [e.source, e.target]));
  const relatives = new Set(graph.edges.filter((e) => e.data?.kind === 'parent').flatMap((e) => [e.source, e.target]));
  const nodeMark = (id: string): FocusMark =>
    id === selected ? 'focused' : upstream.has(id) ? 'upstream' : downstream.has(id) ? 'downstream' : relatives.has(id) ? 'related' : 'faded';
  const edgeMark = (e: GraphEdge): FocusMark => {
    if (e.data?.kind === 'parent') return 'focused';
    if (e.target === selected || upstream.has(e.target)) return 'upstream';
    return e.source === selected || downstream.has(e.source) ? 'downstream' : 'faded';
  };
  const edges = graph.edges.map((e) => ({ e, mark: edgeMark(e) }));
  const drawn = ({ e, mark }: (typeof edges)[number]) => {
    const color = CHAIN_ARROW[mark];
    return { ...marked(e, mark), ...(e.markerEnd && color && { markerEnd: arrow(color) }) };
  };
  return {
    ...graph,
    nodes: graph.nodes.map((n) => marked(n, nodeMark(n.id))),
    // React Flow draws edges in order, so the chain goes last to lie over the faded ones.
    edges: [...edges.filter((x) => x.mark === 'faded'), ...edges.filter((x) => x.mark !== 'faded')].map(drawn),
  };
}

const LIVE_STATES: ReadonlySet<CardState> = new Set(['working', 'ready-for-review', 'review', 'ready']);

/** The ids of the cards being worked on, ready for review, in review or ready to start, and of each card or ghost one wait away from them. */
// Zoom to active fits the view to the cards being worked on, ready for review, in review or ready (not parked), and to what they wait for or unblock directly
export function liveFocus<T extends GraphTask>({ nodes, edges }: Pick<TaskGraph<T>, 'nodes' | 'edges'>): string[] {
  const live = new Set(nodes.flatMap((n) => (n.type === 'task' && LIVE_STATES.has(cardState(n.data.task)) ? [n.id] : [])));
  const linked = edges.filter((e) => e.data?.kind === 'waits' && (live.has(e.source) || live.has(e.target))).flatMap((e) => [e.source, e.target]);
  const focus = new Set([...live, ...linked]);
  return nodes.flatMap((n) => (focus.has(n.id) ? [n.id] : []));
}

/** The card the pointer rests on, and the `fitKey` of the cards shown when it came to rest there. */
export interface Hover {
  slug: string;
  shownKey: string;
}

/** The pointer entering or leaving a card or the pane, the view moving or fitting, or the cards shown changing to `shownKey`. */
export type HoverEvent = { type: 'enter'; slug: string; shownKey: string } | { type: 'leave' | 'paneLeave' | 'move' } | { type: 'shown'; shownKey: string };

// a hover trace lasts only while the pointer rests on a card; leaving the pane, any move or fit, and a change of the cards shown drop it
// A mouse-leave can be lost, on touch, under a resting pointer while the view moves, or when the card unmounts, so a hover must not outlive any of these.
export function hoverAfter(hover: Hover | undefined, event: HoverEvent): Hover | undefined {
  switch (event.type) {
    case 'enter':
      return { slug: event.slug, shownKey: event.shownKey };
    case 'shown':
      return hover?.shownKey === event.shownKey ? hover : undefined;
    default:
      return undefined;
  }
}

/** The card whose chains are traced: the selected one, else the hovered one while the cards it was hovered among are still shown. */
// hovering a card traces its chains as selecting it would, until a card is selected; it never touches the address
export const tracedSlug = (selected: string | undefined, hover: Hover | undefined, shownKey: string) => selected ?? (hover?.shownKey === shownKey ? hover.slug : undefined);

/** A click on Zoom to active or a change of the active `ids`, or any other fit, or a move by hand. */
export type ZoomEvent = { type: 'click' | 'active'; ids: readonly string[] } | { type: 'fit' | 'move' };

/** Whether Zoom to active is pressed: a click presses it while any card is active, and releases it when pressed. */
// Zoom to active is a toggle; any other fit or move, or no active card, releases it
export function zoomedAfter(zoomed: boolean, event: ZoomEvent): boolean {
  switch (event.type) {
    case 'click':
      return !zoomed && event.ids.length > 0;
    case 'active':
      return zoomed && event.ids.length > 0;
    default:
      return false;
  }
}

/** What can lie open over or above the graph: the filter drawer of the compact layouts, or the list of the waits' problems. */
export type GraphOverlay = 'filters' | 'problems';

/** A press on an overlay's button; Escape or a click outside the open one; or what the view can show now. */
export type OverlayEvent = { type: 'toggle'; overlay: GraphOverlay } | { type: 'dismiss' } | { type: 'shown'; compact: boolean; problems: number };

/** The overlay that is open: one at a time, so opening one closes the other. */
export function overlayAfter(open: GraphOverlay | undefined, event: OverlayEvent): GraphOverlay | undefined {
  switch (event.type) {
    case 'toggle':
      return open === event.overlay ? undefined : event.overlay;
    case 'dismiss':
      return undefined;
    case 'shown': {
      // An overlay whose button is gone could not be closed, and would open by itself when the button came back.
      const buttonGone = open === 'filters' ? !event.compact : event.problems === 0;
      return buttonGone ? undefined : open;
    }
  }
}

/** The space `keptInView` leaves between a card it moves and the edge of the pane. */
export const IN_VIEW_MARGIN = 16;

type Size = { width: number; height: number };

/**
 * How far a card drawn from `near` to `far` moves along an axis that shrank to `size`: nowhere while it is still whole,
 * else back until it is whole with the margin, but never its near edge out.
 */
const shiftIntoView = (near: number, far: number, size: number) => (far <= size ? 0 : Math.min(0, Math.max(size - IN_VIEW_MARGIN - far, IN_VIEW_MARGIN - near)));

/**
 * The viewport that keeps a card in view when the pane shrinks, as it does when the detail panel opens beside or under the graph.
 * The card, in flow coordinates, stays while the smaller pane still shows it whole; one it cuts moves no further than it takes
 * and never zooms; one that was out of view stays there. The same viewport comes back when nothing moves.
 */
export function keptInView<V extends { x: number; y: number; zoom: number }>(view: V, before: Size, after: Size, card: Size & { x: number; y: number }): V {
  const left = card.x * view.zoom + view.x;
  const top = card.y * view.zoom + view.y;
  const right = left + card.width * view.zoom;
  const bottom = top + card.height * view.zoom;
  if (left >= before.width || right <= 0 || top >= before.height || bottom <= 0) return view;
  const dx = after.width < before.width ? shiftIntoView(left, right, after.width) : 0;
  const dy = after.height < before.height ? shiftIntoView(top, bottom, after.height) : 0;
  return dx || dy ? { ...view, x: view.x + dx, y: view.y + dy } : view;
}

/** The last look at the flow's pane: its size, whether the detail panel was open and, for the one look after the panel opened, the size it opened over. */
export interface PaneWatch {
  pane: Size;
  panelOpen: boolean;
  openedOver?: Size;
}

/**
 * The watch after another look. The panel opens in one look and the pane takes its new size in that look or the next;
 * then `openedOver` comes out, once: the pane's size from before, for `keptInView`.
 * An opening waits no longer than that one look, so a panel that opened without resizing the pane does not pass a later resize, as of the window, off as its own.
 */
export function paneWatchAfter(watch: PaneWatch, pane: Size, panelOpen: boolean): { watch: PaneWatch; openedOver?: Size } {
  const justOpened = panelOpen && !watch.panelOpen;
  const openedOver = justOpened ? watch.pane : panelOpen ? watch.openedOver : undefined;
  const resized = pane.width !== watch.pane.width || pane.height !== watch.pane.height;
  if (openedOver && resized) return { watch: { pane, panelOpen }, openedOver };
  return { watch: { pane, panelOpen, openedOver: justOpened ? openedOver : undefined } };
}

/** How many column, state and label chips are ticked. "Only <slug> and its children" has its own chip, so it is left out. */
export const tickedFilters = ({ status, state, labels }: GraphFilters) => status.size + (state?.size ?? 0) + labels.size;

/** The ids of the nodes shown, in any order. */
export const fitKey = ({ nodes }: { nodes: readonly { id: string }[] }) => nodes.map((n) => n.id).sort().join(' ');

// the view fits again when a filter or the done fold changes; a refresh of the data or a search never fits it
/** Changes exactly when the view should fit the graph again. */
export const fitKeyOf = ({ status, state = new Set(), labels, onlyParent }: GraphFilters, showDone: boolean) =>
  JSON.stringify([[...status].sort(), [...state].sort(), [...labels].sort(), onlyParent ?? null, showDone]);

/** Each node of a graph as drawn, by id; given back to `taskGraph` on a refresh of the same view, it keeps the nodes in their order. */
export type PreviousLayout = ReadonlyMap<string, Drawn>;

export const layoutOf = <T extends GraphTask>({ nodes }: Pick<TaskGraph<T>, 'nodes'>): PreviousLayout =>
  new Map(nodes.map((n) => [n.id, { x: n.position.x, top: n.position.y, bottom: n.position.y + (n.height ?? 0), parentId: n.parentId, unblocks: n.data.unblocks }]));

const searchableOf = <T extends GraphTask>(node: TaskGraph<T>['nodes'][number]) => (node.type === 'task' ? node.data.task : { slug: node.data.slug });

// a search rings each card it finds and each ghost whose slug it finds, and dims the other cards and ghosts, over any selection's marks; it moves and hides nothing
export function withSearch<T extends GraphTask>(graph: TaskGraph<T>, query: string): TaskGraph<T> {
  const nodes = graph.nodes.map((n) => {
    const mark = searchMark(searchableOf(n), query);
    return mark ? marked(n, mark) : n;
  });
  return { ...graph, nodes };
}

/** The ids of the cards and ghosts the search finds; none while the query is blank. */
export const searchFocus = <T extends GraphTask>({ nodes }: Pick<TaskGraph<T>, 'nodes'>, query: string): string[] =>
  nodes.flatMap((n) => (searchMark(searchableOf(n), query) === 'found' ? [n.id] : []));
