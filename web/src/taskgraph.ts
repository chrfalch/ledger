import type { Edge, Node, XYPosition } from '@xyflow/react';
import ELK, { type ElkNode, type ElkPort } from 'elkjs/lib/elk.bundled.js';
import type { BoardTask } from '../../tools/ledger/board.ts';
import { stateShown, type StateFilter } from './cardstate.ts';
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
export type GraphNode<T extends GraphTask> = TaskNode<T> | GhostNode;
/** A node before `layoutGraph` places it; an open nest has no size until then either. */
type Unplaced<N> = N extends unknown ? Omit<N, 'position'> : never;
/** alsoParent: a child's edge to the parent it also waits for, drawn once, as the wait; points: its route, once laid out. */
export type GraphEdge = Edge<{ kind: GraphEdgeKind; alsoParent: boolean; points?: XYPosition[] }>;

/** The React Flow edge type that draws a wait along the route `layoutGraph` found for it. */
export const ROUTED_EDGE = 'routed';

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

/** What the graph shows, before `layoutGraph` places it. */
export interface TaskGraph<T extends GraphTask, N = Unplaced<GraphNode<T>>> {
  nodes: N[];
  edges: GraphEdge[];
  implied: number; // problems.implied.length
  folded: number; // done tasks left off the graph by foldDone
  problems: GraphProblems;
}

export interface LaidOutGraph<T extends GraphTask> extends TaskGraph<T, GraphNode<T>> {
  bands: AreaHeading[]; // a heading for each row of the top level
  unlinked: UnlinkedSection | null;
  width: number; // of the levels or the widest group; the narrower one is centred on it
  placement: KeptPlacement; // for `layoutGraph` to keep on a refresh of the same view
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

const waitsOnItself = ({ slug, dependsOn }: Waiting) => (dependsOn ?? []).some((d) => d.repo === null && d.slug === slug);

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

/** A node as the last layout of the same view drew it: where, in the nest it sat in. */
export interface Drawn extends XYPosition {
  parentId: string | undefined;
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

/**
 * How many waits stand before each node: 0 for one that waits for nothing, else one more than the deepest node it waits for.
 * A loop has no deepest node, so a wait that a depth-first walk, in id order, finds leading back into its own path counts
 * the other way round; no wait then joins two nodes of one level, and the levels do not hang on the order of `ids`.
 */
export function dependencyLevels(ids: readonly string[], edges: readonly Wait[]) {
  const given = new Set(ids);
  const next = successors(edges.filter((e) => given.has(e.source) && given.has(e.target) && e.source !== e.target));
  const deeperThan = new Map(ids.map((id) => [id, [] as string[]]));
  const seen = new Set<string>();
  const path = new Set<string>();
  const walk = (id: string) => {
    seen.add(id);
    path.add(id);
    for (const n of next.get(id) ?? []) {
      if (path.has(n)) deeperThan.get(id)!.push(n);
      else {
        deeperThan.get(n)!.push(id);
        if (!seen.has(n)) walk(n);
      }
    }
    path.delete(id);
  };
  for (const id of [...ids].sort(byLocale)) if (!seen.has(id)) walk(id);
  const depth = new Map<string, number>();
  const depthOf = (id: string): number => {
    if (!depth.has(id)) depth.set(id, Math.max(0, ...deeperThan.get(id)!.map((n) => depthOf(n) + 1)));
    return depth.get(id)!;
  };
  return new Map(ids.map((id) => [id, depthOf(id)]));
}

const NEST_MAX = 30;
const NEST_PAD = 14;
const NEST_HEAD = 58;
const NEST_ROW_GAP = 40;

/**
 * Each shown parent with 2 to NEST_MAX shown children, and those children's slugs; a child may be a nest in turn.
 * A parent link that would close a loop of parents, taken in the order of `shown`, is left out, so every nest has an outermost one.
 */
function nestsOf(shown: readonly GraphTask[]) {
  const slugs = new Set(shown.map((t) => t.slug));
  const parentOf = new Map<string, string>();
  const reaches = (from: string, to: string) => {
    for (let at: string | undefined = from; at !== undefined; at = parentOf.get(at)) if (at === to) return true;
    return false;
  };
  const kidsOf = new Map<string, string[]>();
  for (const t of shown) {
    const parent = t.parent && !t.parent.elsewhere ? t.parent.slug : undefined;
    if (parent === undefined || !slugs.has(parent) || reaches(parent, t.slug)) continue;
    parentOf.set(t.slug, parent);
    kidsOf.set(parent, [...(kidsOf.get(parent) ?? []), t.slug]);
  }
  return new Map([...kidsOf].filter(([, kids]) => kids.length >= 2 && kids.length <= NEST_MAX));
}

/**
 * The chain of parents above `id`, nearest first; a parent cycle ends it. It is never cut short: the last parent of a cut
 * chain sits in a nest yet would be taken for a top node, and ELK rejects a wait drawn to a node outside the drawing it lays out.
 */
function chainUp(id: string, parentOf: ReadonlyMap<string, string>) {
  const chain = new Set<string>();
  for (let at = parentOf.get(id); at !== undefined && at !== id && !chain.has(at); at = parentOf.get(at)) chain.add(at);
  return [...chain];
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
}

/**
 * The tasks the board shows, as cards with an edge for each task one waits for, each open parent a nest of its
 * children; `layoutGraph` places them. Parent links are left to `withSelection`.
 */
export function taskGraph<T extends GraphTask>(tasks: readonly T[], { status, state = new Set(), labels, onlyParent }: GraphFilters, { foldDone = false, collapsed = new Set<string>() }: LayoutOptions = {}): TaskGraph<T> {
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
  const selfWaits = unfolded.filter(waitsOnItself).map((t) => t.slug);
  const problemWaits = [...ownWaits].sort(([a], [b]) => a.localeCompare(b)).map(([, wait]) => wait);
  const problems = { loops: waitLoops(problemWaits, selfWaits), implied: impliedWaits(problemWaits) };

  // an unfinished node unblocks each unfinished card that waits for it, directly or through other unfinished nodes; a done one holds nothing up
  const countWaiters = waitersCounter(
    sortedEdges,
    (id) => bandOfNode.get(id) !== 'done',
    (id) => shownSlugs.has(id),
  );
  const unblocks = new Map([...bandOfNode.keys()].map((id) => [id, countWaiters(id)]));
  const open = new Map([...nests].filter(([p]) => !collapsed.has(p) && !hiddenInto.has(p)));
  const childOf = new Map([...open].flatMap(([p, kids]) => kids.map((k) => [k, p] as const)));
  const holders = (id: string) => [id, ...chainUp(id, childOf)];
  /** `id` as `scope` sees it: itself when it is `scope`, else the node directly inside `scope` (null: the top) that holds it. */
  const seenFrom = (id: string, scope: string | null) => {
    const path = holders(id);
    return id === scope ? id : path[(scope === null ? path.length : path.indexOf(scope)) - 1];
  };
  // a wait that enters or leaves an open nest is drawn, inside the innermost nest that holds both its ends, to the edge of the outermost nest it crosses;
  // the wait itself stays, hidden, so tracing still follows it
  const drawnAt = (e: GraphEdge) => {
    const scope = holders(e.source).find((h) => holders(e.target).includes(h)) ?? null;
    return [seenFrom(e.source, scope), seenFrom(e.target, scope)] as const;
  };
  const toBox = new Map<string, GraphEdge>();
  const hidden = new Set<string>();
  for (const e of sortedEdges) {
    const [source, target] = drawnAt(e);
    if (source === e.source && target === e.target) continue;
    hidden.add(e.id);
    const id = `waits:${linkId(source, target)}`;
    if (!toBox.has(id)) toBox.set(id, { ...e, id, source, target });
  }
  const drawnEdges = [
    ...sortedEdges.map((e) => (hidden.has(e.id) ? { ...e, hidden: true } : e)),
    ...[...toBox.values()].filter((e) => !sortedEdges.some((d) => d.id === e.id)),
  ].sort(byId);

  const taskNodes = shown.map((task): Unplaced<TaskNode<T>> => {
    const parentId = childOf.get(task.slug);
    const nest = nests.get(task.slug);
    const isOpen = open.has(task.slug);
    return {
      id: task.slug,
      type: 'task',
      ...(parentId && { parentId }),
      data: { task, band: bandOfNode.get(task.slug)!, unblocks: unblocks.get(task.slug)!, ...(nest && { nest: { children: nest.length, collapsed: !isOpen } }) },
      ...(!isOpen && { width: COMPACT_WIDTH, height: COMPACT_HEIGHT }),
    };
  });
  const ghostNodes = [...ghosts].map(([id, ghost]): Unplaced<GhostNode> => ({ id, type: 'ghost', data: { ...ghost, unblocks: unblocks.get(id)! }, width: GHOST_WIDTH, height: GHOST_HEIGHT }));
  const depth = new Map([...taskNodes, ...ghostNodes].map((n) => [n.id, chainUp(n.id, childOf).length]));
  const bandRank = (n: { data: { band: GraphBand } }) => BANDS.findIndex((b) => b.band === n.data.band);
  // React Flow needs a parent node before its children.
  const nodes = [...taskNodes, ...ghostNodes].sort((a, b) => depth.get(a.id)! - depth.get(b.id)! || bandRank(a) - bandRank(b) || a.id.localeCompare(b.id));
  return { nodes, edges: drawnEdges, implied: problems.implied.length, folded: filtered.length - shown.length, problems };
}

const elk = new ELK();

/** The id of the drawing of the levels, which is never a node's, as no slug holds a colon. */
const LEVELS = 'graph:levels';

const PORT_GAP = 16;

// Each card takes its arrows at ports of their own, in a cluster at the middle of its top and bottom, in the order ELK finds
const CARD_OPTIONS = { 'elk.portConstraints': 'FIXED_SIDE', 'elk.portAlignment.default': 'CENTER', 'elk.alignment': 'TOP' };

/**
 * How the nodes of the top level, or of a nest, are laid out. The rows are given as partitions, as `rowsOf` finds them.
 * Semi-interactive crossing minimisation keeps the order of the nodes that carry a position, their place in the last
 * drawing's order, and lets the rest go where they cross least; the order they are given in breaks ties.
 */
const ROWS_OPTIONS = {
  'elk.algorithm': 'layered',
  'elk.direction': 'DOWN',
  'elk.edgeRouting': 'ORTHOGONAL',
  'elk.partitioning.activate': 'true',
  'elk.layered.crossingMinimization.semiInteractive': 'true',
  'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES',
  // ELK lays out unconnected parts apart and stacks them, which would split a row
  'elk.separateConnectedComponents': 'false',
  'elk.layered.nodePlacement.bk.fixedAlignment': 'BALANCED',
  'elk.spacing.nodeNode': String(NODE_GAP),
  'elk.spacing.portPort': String(PORT_GAP),
};

// Every drawn wait joins two nodes of the same nest, or a nest and a node directly inside it, as a wait across a nest's border is drawn to the border, so each nest is laid out on its own, inside out.
const TOP_OPTIONS = {
  ...ROWS_OPTIONS,
  'elk.hierarchyHandling': 'SEPARATE_CHILDREN',
  'elk.json.edgeCoords': 'ROOT',
  'elk.padding': '[top=0,left=0,bottom=0,right=0]',
  'elk.layered.spacing.nodeNodeBetweenLayers': String(HEADING_HEIGHT + BAND_PADDING + BAND_GAP),
};

const NEST_OPTIONS = {
  ...ROWS_OPTIONS,
  'elk.padding': `[top=${NEST_HEAD},left=${NEST_PAD},bottom=${NEST_PAD},right=${NEST_PAD}]`,
  'elk.layered.spacing.nodeNodeBetweenLayers': String(NEST_ROW_GAP),
  'elk.nodeSize.constraints': 'MINIMUM_SIZE',
  'elk.contentAlignment': 'H_CENTER',
};

type UnplacedNode = TaskGraph<GraphTask>['nodes'][number];

/**
 * What `layoutGraph` works out before ELK, the same for every width bound: the waits it draws, each with the open nest it
 * is laid out in (undefined: the top); the dependency level of each node ELK places; the top's nodes in a loop, of drawn
 * waits or of a task waiting on itself; and the top's nodes with no arrow, in the order of the Not linked grid.
 */
interface LayoutPlan<N extends UnplacedNode> {
  drawn: GraphEdge[];
  scopeOf: ReadonlyMap<string, string | undefined>;
  level: ReadonlyMap<string, number>;
  inLoop: ReadonlySet<string>;
  loose: N[];
}

function planOf<N extends UnplacedNode>(nodes: readonly N[], edges: readonly GraphEdge[]): LayoutPlan<N> {
  const drawn = edges.filter((e) => !e.hidden);
  const parentOf = new Map(nodes.flatMap((n) => (n.parentId === undefined ? [] : [[n.id, n.parentId] as const])));
  const holders = (id: string) => [id, ...chainUp(id, parentOf)];
  // an open parent holds itself, so its wait to or from a node inside it is laid out inside it
  const scopeOf = new Map(drawn.map((e) => [e.id, holders(e.source).find((h) => holders(e.target).includes(h))]));
  const inScope = (scope: string | undefined) => drawn.filter((e) => scopeOf.get(e.id) === scope);
  const linked = new Set(inScope(undefined).flatMap((e) => [e.source, e.target]));
  const placed = nodes.filter((n) => n.parentId !== undefined || linked.has(n.id));
  const level = new Map<string, number>();
  for (const scope of new Set(placed.map((n) => n.parentId))) {
    const members = placed.filter((m) => m.parentId === scope).map((m) => m.id);
    for (const [id, n] of dependencyLevels(members, inScope(scope))) level.set(id, n);
  }
  const loops = stronglyConnected([...linked], successors(inScope(undefined))).filter((group) => group.length > 1);
  const selfWaiting = nodes.filter((n: UnplacedNode) => linked.has(n.id) && n.type === 'task' && waitsOnItself(n.data.task)).map((n) => n.id);
  // a card with no arrow tells nothing about order, so it waits in a compact grid below the levels, split by band
  const loose = layoutOrder(nodes.filter((n) => n.parentId === undefined && !linked.has(n.id)), undefined);
  return { drawn, scopeOf, level, inLoop: new Set([...loops.flat(), ...selfWaiting]), loose };
}

/**
 * Each node's row: its dependency level's, split into rows of at most `bound` in the order given; and each row's level.
 * A split level's rows are still rows of a layering, as no wait joins two nodes of one level.
 */
// ELK's own bounded layering, Coffman-Graham, fills its rows from the bottom up, so a task that waits for nothing sinks
// away from what it feeds and a row no longer is one level; MIN_WIDTH's bound is a factor of the mean node width, not a count.
function rowsOf(ids: readonly string[], level: ReadonlyMap<string, number>, bound: number) {
  const byLevel: string[][] = [];
  for (const id of ids) (byLevel[level.get(id)!] ??= []).push(id);
  const row = new Map<string, number>();
  const levelOfRow: number[] = [];
  byLevel.forEach((members, n) => {
    const first = levelOfRow.length;
    members.forEach((id, i) => row.set(id, first + Math.floor(i / bound)));
    levelOfRow.push(...Array<number>(Math.floor((members.length - 1) / bound) + 1).fill(n));
  });
  return { row, levelOfRow };
}

// A card in a loop waits on itself, through the others or directly, so neither "waits for nothing" nor a count of waits is true of its row.
const levelTitle = (n: number, inLoop: boolean) =>
  inLoop ? `Level ${n} · in a loop` : n === 0 ? 'Level 0 · waits for nothing' : `Level ${n} · ${n} ${n === 1 ? 'wait' : 'waits'} deep`;

const slugOf = (n: UnplacedNode) => (n.type === 'task' ? n.data.task.slug : n.data.slug);

/** Where `previous` drew the node, when it drew it in the same nest. */
function drawnBefore({ id, parentId }: UnplacedNode, previous: PreviousLayout | undefined) {
  const was = previous?.get(id);
  return was?.parentId === parentId ? was : undefined;
}

/** The order ELK is given the nodes in: as `previous` drew them, top to bottom and left to right, then the rest, those that unblock more first. */
function layoutOrder<N extends UnplacedNode>(nodes: readonly N[], previous: PreviousLayout | undefined) {
  const fresh = [...nodes].sort((a, b) => byUnblocks(a.data, b.data) || slugOf(a).localeCompare(slugOf(b)) || byId(a, b));
  const before = fresh.flatMap((n) => {
    const was = drawnBefore(n, previous);
    return was ? [{ n, was }] : [];
  });
  return [...before.sort((a, b) => a.was.y - b.was.y || a.was.x - b.was.x).map(({ n }) => n), ...fresh.filter((n) => !drawnBefore(n, previous))];
}

/** The key `counts` holds most of, the lowest on a tie. */
function mostCommon(counts: ReadonlyMap<number, number>) {
  return [...counts].reduce((best, next) => (next[1] > best[1] || (next[1] === best[1] && next[0] < best[0]) ? next : best))[0];
}

/**
 * `previous` less the nodes that changed row. Each row it drew goes on as the dependency level most of its nodes are at
 * now, the lower on a tie; a node now at another level is placed afresh, as its old place says nothing of its new row.
 */
function settled(nodes: readonly UnplacedNode[], level: ReadonlyMap<string, number>, previous: PreviousLayout): PreviousLayout {
  const rowOf = new Map<string, string>();
  const levelsOfRow = new Map<string, Map<number, number>>();
  for (const n of nodes) {
    const was = drawnBefore(n, previous);
    const at = level.get(n.id);
    if (!was || at === undefined) continue;
    const row = JSON.stringify([n.parentId ?? null, was.y]);
    rowOf.set(n.id, row);
    const counts = levelsOfRow.get(row) ?? new Map<number, number>();
    levelsOfRow.set(row, counts.set(at, (counts.get(at) ?? 0) + 1));
  }
  const levelOfRow = new Map([...levelsOfRow].map(([row, counts]) => [row, mostCommon(counts)]));
  return new Map([...previous].filter(([id]) => !rowOf.has(id) || levelOfRow.get(rowOf.get(id)!) === level.get(id)));
}

type Box = Required<Pick<ElkNode, 'x' | 'y' | 'width' | 'height'>>;
type Route = { points: XYPosition[]; origin: string };

function listIn<K, V>(lists: Map<K, V[]>, key: K) {
  const list = lists.get(key) ?? [];
  lists.set(key, list);
  return list;
}

/** Where ELK put each node in its drawing, the levels' or a Not linked nest's, and each route; each node's row, and the level of each top row. */
interface Placement {
  placed: Map<string, Box>;
  routes: Map<string, Route>;
  rowOf: Map<string, number>;
  topRows: number[];
  width: number; // of the levels
}

/**
 * A placement and `key`: the `ElkInput.key` of a fresh layout of its graph at its bound, which holds the rows the bound
 * splits the levels into, the order of their cards, the nests, the arrows and the sizes, and no position.
 */
interface KeptPlacement extends Placement {
  key: string;
}

/** What ELK is given: the levels' drawing, when there are any, and one for each open nest of the Not linked grid; each node's row, and the level of each top row. */
interface ElkInput {
  levels: ElkNode | undefined;
  looseNests: ElkNode[];
  rowOf: Map<string, number>;
  topRows: number[];
  key: string; // the drawings as JSON, so two inputs compare whole
}

/**
 * ELK's input from `hints`. A hinted node's position is its place among the nodes of its nest, or of the top, in the order
 * `hints` draw them, and the nodes come in that order, the hinted ones first: the input hangs on that order and on which
 * nodes are hinted, not on where they were drawn.
 */
function elkInput<N extends UnplacedNode>(nodes: readonly N[], plan: LayoutPlan<N>, bound: number, hints: PreviousLayout | undefined): ElkInput {
  const membersOf = new Map<string | undefined, N[]>();
  const placeOf = new Map<string, number>();
  for (const n of layoutOrder(nodes, hints)) {
    if (n.parentId === undefined && !plan.level.has(n.id)) continue;
    const members = listIn(membersOf, n.parentId);
    if (drawnBefore(n, hints)) placeOf.set(n.id, members.length);
    members.push(n);
  }
  const edgesIn = new Map<string | undefined, GraphEdge[]>();
  for (const e of plan.drawn) listIn(edgesIn, plan.scopeOf.get(e.id)).push(e);
  // An open parent's wait to or from a node inside it runs from a point of no size in a row above the others, or to one in a
  // row below them: ELK fails on a port of the parent wired to a node inside it whose row is not the first or the last.
  const anchorOf = (e: GraphEdge) => `anchor:${e.id}`;
  const endOf = (e: GraphEdge, id: string) => (id === plan.scopeOf.get(e.id) ? anchorOf(e) : id);
  const ports = new Map<string, ElkPort[]>();
  for (const e of plan.drawn) {
    listIn(ports, endOf(e, e.source)).push({ id: `${e.id}>`, layoutOptions: { 'elk.port.side': 'SOUTH' } });
    listIn(ports, endOf(e, e.target)).push({ id: `${e.id}<`, layoutOptions: { 'elk.port.side': 'NORTH' } });
  }
  const rowOf = new Map<string, number>();
  const elkNodeOf = (n: N): ElkNode => {
    const members = membersOf.get(n.id) ?? [];
    const row = rowOf.get(n.id);
    const place = placeOf.get(n.id);
    return {
      id: n.id,
      ports: ports.get(n.id) ?? [],
      layoutOptions: {
        ...CARD_OPTIONS,
        ...(members.length && { ...NEST_OPTIONS, 'elk.nodeSize.minimum': `(${nestWidth(n.id, plan)}, 0)` }),
        ...(row !== undefined && { 'elk.partitioning.partition': String(row) }),
        ...(place !== undefined && { 'elk.position': `(${place},0)` }),
      },
      ...(members.length ? scope(n.id, members).elk : { width: n.width, height: n.height }),
    };
  };
  const scope = (owner: string | undefined, members: N[]) => {
    const edges = edgesIn.get(owner) ?? [];
    const { row, levelOfRow } = rowsOf(members.map((m) => m.id), plan.level, bound);
    for (const [id, r] of row) rowOf.set(id, r);
    const anchors = edges.filter((e) => e.source === owner || e.target === owner).map(
      (e): ElkNode => ({
        id: anchorOf(e),
        width: 0,
        height: 0,
        ports: ports.get(anchorOf(e)) ?? [],
        layoutOptions: { ...CARD_OPTIONS, 'elk.partitioning.partition': String(e.source === owner ? -1 : levelOfRow.length) },
      }),
    );
    return { levelOfRow, elk: { children: [...members.map(elkNodeOf), ...anchors], edges: edges.map((e) => ({ id: e.id, sources: [`${e.id}>`], targets: [`${e.id}<`] })) } };
  };

  const top = scope(undefined, membersOf.get(undefined) ?? []);
  const levels = top.elk.children.length ? { id: LEVELS, layoutOptions: TOP_OPTIONS, ...top.elk } : undefined;
  const looseNests = plan.loose
    .filter((n) => membersOf.has(n.id))
    .map((n) => {
      const nest = elkNodeOf(n);
      return { ...nest, layoutOptions: { ...nest.layoutOptions, 'elk.json.edgeCoords': 'ROOT' } };
    });
  return { levels, looseNests, rowOf, topRows: top.levelOfRow, key: JSON.stringify([levels, looseNests]) };
}

/**
 * An open nest's least width: a card's, or room for an arrow end every PORT_GAP along its top and its bottom edge, as ELK
 * squeezes together ports that do not fit. A wait into the parent from inside counts twice on the bottom edge, as the end
 * `endOnParents` gives it keeps others PORT_GAP away on both sides. While ELK packs the parent's own ports PORT_GAP apart,
 * as CARD_OPTIONS asks, that leaves each such end a free spot; where ELK spreads them wider there may be none, and
 * `freeSpot` falls back.
 */
function nestWidth(id: string, plan: LayoutPlan<UnplacedNode>) {
  let [top, bottom] = [0, 0];
  for (const e of plan.drawn) {
    const fromInside = plan.scopeOf.get(e.id) === id;
    if (e.source === id && !fromInside) bottom += 1;
    if (e.target === id && fromInside) bottom += 2;
    if (e.target === id && !fromInside) top += 1;
  }
  return Math.max(COMPACT_WIDTH, (Math.max(top, bottom) + 1) * PORT_GAP) + 2 * NEST_PAD;
}

/**
 * The point from `left` to `right` nearest `x` that is at least PORT_GAP from each of `taken`. Where there is none, the
 * nearer of the points PORT_GAP past the outermost of `taken`: off the span, but on no other end.
 */
function freeSpot(x: number, taken: readonly number[], left: number, right: number) {
  const marks = [-Infinity, ...taken, Infinity].sort((a, b) => a - b);
  let best: number | undefined;
  for (let i = 1; i < marks.length; i++) {
    const [from, to] = [Math.max(left, marks[i - 1] + PORT_GAP), Math.min(right, marks[i] - PORT_GAP)];
    const at = Math.min(Math.max(x, from), to);
    if (from <= to && (best === undefined || Math.abs(at - x) < Math.abs(best - x))) best = at;
  }
  if (best !== undefined) return best;
  const [first, last] = [Math.min(...taken) - PORT_GAP, Math.max(...taken) + PORT_GAP];
  return x - first <= last - x ? first : last;
}

/**
 * Takes each wait into an open parent from inside it on from its point at the foot of the nest to the parent's bottom edge,
 * at the free spot nearest that point: at least PORT_GAP from where the parent's own arrows leave the edge and from the
 * other such waits, so no two arrows meet.
 */
function endOnParents(plan: LayoutPlan<UnplacedNode>, size: ReadonlyMap<string, Box>, corner: ReadonlyMap<string, XYPosition>, routes: Map<string, Route>) {
  const intoParent = plan.drawn.filter((e) => e.target === plan.scopeOf.get(e.id) && routes.has(e.id));
  const parents = new Set(intoParent.map((e) => e.target));
  const taken = new Map<string, number[]>();
  for (const e of plan.drawn) if (parents.has(e.source) && e.source !== plan.scopeOf.get(e.id) && routes.has(e.id)) listIn(taken, e.source).push(routes.get(e.id)!.points[0].x);
  for (const e of intoParent) {
    const { points } = routes.get(e.id)!;
    const end = points.at(-1)!;
    const left = corner.get(e.target)!.x + NEST_PAD;
    const x = freeSpot(end.x, listIn(taken, e.target), left, left + size.get(e.target)!.width - 2 * NEST_PAD);
    listIn(taken, e.target).push(x);
    points.push(...(x === end.x ? [] : [{ x, y: end.y }]), { x, y: end.y + NEST_PAD });
  }
}

async function laidOut(input: ElkInput, plan: LayoutPlan<UnplacedNode>): Promise<Placement> {
  const [laid, ...laidNests] = await Promise.all<ElkNode>([input.levels ? elk.layout(input.levels) : { id: LEVELS, width: 0 }, ...input.looseNests.map((nest) => elk.layout(nest))]);
  const placed = new Map<string, Box>();
  const corner = new Map<string, XYPosition>();
  const routes = new Map<string, Route>();
  const read = ({ children = [], edges = [] }: ElkNode, origin: string, at: XYPosition) => {
    for (const { id, x = 0, y = 0, width = 0, height = 0, ...rest } of children) {
      placed.set(id, { x, y, width, height });
      corner.set(id, { x: at.x + x, y: at.y + y });
      read({ id, ...rest }, origin, corner.get(id)!);
    }
    for (const { id, sections = [] } of edges) {
      for (const { startPoint, bendPoints = [], endPoint } of sections) routes.set(id, { points: [startPoint, ...bendPoints, endPoint], origin });
    }
  };
  read(laid, LEVELS, { x: 0, y: 0 });
  for (const { id, width = 0, height = 0, ...rest } of laidNests) {
    placed.set(id, { x: 0, y: 0, width, height });
    corner.set(id, { x: 0, y: 0 });
    read({ id, ...rest }, id, { x: 0, y: 0 });
  }
  endOnParents(plan, placed, corner, routes);
  return { placed, routes, rowOf: input.rowOf, topRows: input.topRows, width: laid.width ?? 0 };
}

/** Where ELK put each node it places, in the nest it sits in: what a refresh reads back, but for the shift `arranged` gives the top's nodes. */
const drawnOf = (nodes: readonly UnplacedNode[], plan: LayoutPlan<UnplacedNode>, { placed }: Placement): PreviousLayout =>
  new Map(
    nodes.flatMap((n) => {
      const box = placed.get(n.id);
      return box && plan.level.has(n.id) ? [[n.id, { x: box.x, y: box.y, parentId: n.parentId }] as const] : [];
    }),
  );

// The second pass starts from a drawing that holds every node and asks ELK to keep its order; when ELK does, and draws
// each row at one height, the search ends there. The cap ends one that does not.
const MAX_PASSES = 4;

/**
 * ELK's placement from `input`, laid out again from its own drawing until that drawing, read back as a refresh reads it,
 * gives ELK the input it came from, or MAX_PASSES times. Once the search ends that way, a refresh given only the drawing
 * gives ELK the input of the last pass again.
 */
async function steadyPlacement<N extends UnplacedNode>(nodes: readonly N[], plan: LayoutPlan<N>, bound: number, input: ElkInput): Promise<Placement> {
  for (let pass = 1; ; pass++) {
    const placed = await laidOut(input, plan);
    const again = elkInput(nodes, plan, bound, settled(nodes, plan.level, drawnOf(nodes, plan, placed)));
    if (again.key === input.key || pass === MAX_PASSES) return placed;
    input = again;
  }
}

/** The placement with the Not linked grid in `columns`, by default as many as fit under the levels, a heading over each top row, and every route in the flow's coordinates. */
function arranged<T extends GraphTask>(
  graph: TaskGraph<T>,
  plan: LayoutPlan<TaskGraph<T>['nodes'][number]>,
  { placed, routes, rowOf, topRows, width: levelsWidth }: Placement,
  columns = gridColumns(levelsWidth, GRID_GAP),
): Omit<LaidOutGraph<T>, 'placement'> {
  const levels = graph.nodes.filter((n) => n.parentId === undefined && plan.level.has(n.id));
  const groups = BANDS.map(({ band, title }) => {
    const inGroup = plan.loose.filter((n) => n.data.band === band).map(({ id, width = 0, height = 0 }) => ({ id, width, height, ...placed.get(id) }));
    return { band, title, count: inGroup.length, ...grid(inGroup, columns, GRID_GAP) };
  }).filter((g) => g.count > 0);

  const width = Math.max(levelsWidth, ...groups.map((g) => g.width));
  const shift = { x: (width - levelsWidth) / 2, y: HEADING_HEIGHT };
  const position = new Map(levels.map((n) => [n.id, { x: placed.get(n.id)!.x + shift.x, y: placed.get(n.id)!.y + shift.y }]));
  const rows = topRows.map((level, r) => {
    const inRow = levels.filter((n) => rowOf.get(n.id) === r);
    return { level, inRow, title: levelTitle(level, inRow.some((n) => plan.inLoop.has(n.id))) };
  });
  const bands = rows.map(({ level, inRow, title }, r): AreaHeading => {
    const cards = inRow.filter((n) => n.type === 'task');
    const part = r - topRows.indexOf(level);
    return {
      root: part ? `level:${level}.${part}` : `level:${level}`,
      title: part && title === rows[r - 1].title ? `Level ${level} · continued` : title,
      count: cards.length,
      done: cards.filter((n) => n.data.band === 'done').length,
      ready: cards.filter((n) => n.data.band === 'ready').length,
      top: Math.min(...inRow.map((n) => position.get(n.id)!.y)) - HEADING_HEIGHT,
      bottom: Math.max(...inRow.map((n) => position.get(n.id)!.y + placed.get(n.id)!.height)) + BAND_PADDING,
    };
  });

  let unlinked: UnlinkedSection | null = null;
  if (groups.length) {
    const sectionTop = bands.length ? bands.at(-1)!.bottom + BAND_GAP : 0;
    const headings: BandHeading[] = [];
    let groupTop = sectionTop + HEADING_HEIGHT;
    for (const g of groups) {
      for (const [id, p] of g.position) position.set(id, { x: (width - g.width) / 2 + p.x, y: groupTop + GROUP_HEADING_HEIGHT + p.y });
      const bottom = groupTop + GROUP_HEADING_HEIGHT + g.height;
      headings.push({ band: g.band, title: g.title, count: g.count, top: groupTop, bottom });
      groupTop = bottom + GRID_GAP;
    }
    unlinked = { title: 'Not linked', count: plan.loose.length, top: sectionTop, bottom: headings.at(-1)!.bottom + BAND_PADDING, groups: headings };
  }

  const nodes = graph.nodes.map((n): GraphNode<T> => {
    const box = placed.get(n.id);
    return { ...n, position: position.get(n.id) ?? { x: box!.x, y: box!.y }, ...(box && { width: box.width, height: box.height }) };
  });
  const edges = graph.edges.map((e): GraphEdge => {
    const route = routes.get(e.id);
    if (!route) return e;
    const at = route.origin === LEVELS ? shift : position.get(route.origin)!;
    return { ...e, type: ROUTED_EDGE, data: { ...e.data!, points: route.points.map(({ x, y }) => ({ x: x + at.x, y: y + at.y })) } };
  });
  return { ...graph, nodes, edges, bands, unlinked, width };
}

export interface GraphLayoutOptions {
  /** The last drawing of the same view, whose rows keep their left-to-right order. */
  previous?: PreviousLayout;
  /**
   * That drawing's `placement`, kept as it is, without running ELK, when a fresh layout of the graph at this bound would
   * give ELK the input its `key` holds; so a refresh with nothing changed moves nothing, whatever ELK would do.
   */
  placement?: KeptPlacement;
  /** The most nodes in one row, at the top or inside a nest, and the Not linked grid's columns; below 1 counts as 1. */
  widthBound?: number;
}

/**
 * The graph placed by ELK's layered layout: a row for each dependency level, at the top and inside each open nest, with
 * every drawn wait routed between the rows from a port of its own; a heading over each row of the top level; and the
 * cards with no arrow in the Not linked grid below.
 */
export async function layoutGraph<T extends GraphTask>(graph: TaskGraph<T>, { previous, placement, widthBound }: GraphLayoutOptions = {}): Promise<LaidOutGraph<T>> {
  const bound = widthBound === undefined ? Infinity : Math.max(1, Math.floor(widthBound));
  const plan = planOf(graph.nodes, graph.edges);
  const fresh = elkInput(graph.nodes, plan, bound, undefined);
  const laid =
    placement?.key === fresh.key
      ? placement
      : { ...(await steadyPlacement(graph.nodes, plan, bound, previous ? elkInput(graph.nodes, plan, bound, settled(graph.nodes, plan.level, previous)) : fresh)), key: fresh.key };
  return { ...arranged(graph, plan, laid, widthBound === undefined ? undefined : bound), placement: laid };
}

/** What the page draws: the last layout that landed, if any; failed: none is up, and the last one tried was rejected. */
export interface LayoutState<G> {
  drawing: G | undefined;
  failed: boolean;
}

/** A layout that landed or was rejected, or a graph with nothing to lay out. */
export type LayoutEvent<G> = { type: 'laid'; drawing: G } | { type: 'failed' } | { type: 'empty' };

// a layout ELK rejects leaves the last drawing up; with none, the page says it could not lay the graph out;
// a graph with nothing to lay out leaves no drawing to keep up, so a failure after it is shown
export function layoutAfter<G>(state: LayoutState<G>, event: LayoutEvent<G>): LayoutState<G> {
  switch (event.type) {
    case 'laid':
      return { drawing: event.drawing, failed: false };
    case 'empty':
      return { drawing: undefined, failed: false };
    case 'failed':
      return { drawing: state.drawing, failed: state.drawing === undefined };
  }
}

/** The box the view fits: the level rows and the Not linked section, with the padding of their headings. */
const drawnShape = ({ width, bands, unlinked }: Pick<LaidOutGraph<GraphTask>, 'width' | 'bands' | 'unlinked'>) => (width + 2 * BAND_PADDING) / (unlinked?.bottom ?? bands.at(-1)!.bottom);

/** The `widthBound` for `layoutGraph` that makes the graph's width over its height nearest `aspect`, the narrower on a tie; 1 for an empty graph. */
export async function fittedWidthBound(graph: TaskGraph<GraphTask>, aspect: number): Promise<number> {
  if (!graph.nodes.length) return 1;
  const plan = planOf(graph.nodes, graph.edges);
  const perLevel = new Map<string, number>();
  for (const { id, parentId } of graph.nodes) {
    if (!plan.level.has(id)) continue;
    const key = JSON.stringify([parentId ?? null, plan.level.get(id)]);
    perLevel.set(key, (perLevel.get(key) ?? 0) + 1);
  }
  const widestLevel = Math.max(1, ...perLevel.values());
  // a bound past the widest level splits no row, so ELK would place every node the same; it only widens the Not linked grid
  const widest = Math.max(widestLevel, ...BANDS.map(({ band }) => plan.loose.filter((n) => n.data.band === band).length));
  let best = { bound: 1, miss: Infinity };
  let placed: Placement | undefined;
  for (let bound = 1; bound <= widest; bound++) {
    if (bound <= widestLevel || !placed) placed = await steadyPlacement(graph.nodes, plan, bound, elkInput(graph.nodes, plan, bound, undefined));
    const miss = Math.abs(Math.log(drawnShape(arranged(graph, plan, placed, bound))) - Math.log(aspect));
    if (miss < best.miss) best = { bound, miss };
  }
  return best.bound;
}

const towards = (from: XYPosition, to: XYPosition, by: number) => {
  const length = Math.hypot(to.x - from.x, to.y - from.y);
  return length ? { x: from.x + ((to.x - from.x) * by) / length, y: from.y + ((to.y - from.y) * by) / length } : from;
};

/** An SVG path along `points`, each corner a soft cubic curve of at most `radius`, and less where a leg is too short for it. */
export function roundedPath(points: readonly XYPosition[], radius = 16) {
  const corners = points.slice(1, -1).map((at, i) => {
    const [before, after] = [points[i], points[i + 2]];
    const r = Math.min(radius, Math.hypot(at.x - before.x, at.y - before.y) / 2, Math.hypot(after.x - at.x, after.y - at.y) / 2);
    const [enter, leave] = [towards(at, before, r), towards(at, after, r)];
    const [inner, outer] = [towards(enter, at, r / 2), towards(leave, at, r / 2)];
    return `L ${enter.x} ${enter.y} C ${inner.x} ${inner.y} ${outer.x} ${outer.y} ${leave.x} ${leave.y}`;
  });
  const [first, last] = [points[0], points.at(-1)!];
  return [`M ${first.x} ${first.y}`, ...corners, `L ${last.x} ${last.y}`].join(' ');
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
export function withSelection<G extends TaskGraph<GraphTask, UnplacedNode>>(graph: G, selected: string | undefined): G {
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
function focusOn<G extends TaskGraph<GraphTask, UnplacedNode>>(graph: G, selected: string): G {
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

/**
 * The nodes shown, the nest each sits in, the arrows drawn, and the cards of each group of the Not linked grid: what the
 * rows and the grid are made of. What a card says, and which band a row's card or a group is, are left out.
 */
export function shapeKey({ nodes, edges }: Pick<TaskGraph<GraphTask>, 'nodes' | 'edges'>) {
  const { loose } = planOf(nodes, edges);
  const groups = BANDS.map(({ band }) => loose.filter((n) => n.data.band === band).map((n) => n.id)).filter((ids) => ids.length);
  return JSON.stringify([nodes.map((n) => [n.id, n.parentId ?? null]).sort(), edges.flatMap((e) => (e.hidden ? [] : [e.id])).sort(), groups]);
}

/**
 * What a Re-layout's width bound is found for: the view, as `fitKeyOf` gives it, the shape of its graph, and the order a
 * fresh layout gives ELK the cards in, which is all it reads of their unblock counts. A bound found under one key may not
 * fit a graph under another.
 */
export const relayoutKey = (graph: Pick<TaskGraph<GraphTask>, 'nodes' | 'edges'>, fitOn: string) =>
  JSON.stringify([fitOn, shapeKey(graph), layoutOrder(graph.nodes, undefined).map((n) => n.id)]);

// the view fits again when a filter or the done fold changes; a refresh of the data or a search never fits it
/** Changes exactly when the view should fit the graph again. */
export const fitKeyOf = ({ status, state = new Set(), labels, onlyParent }: GraphFilters, showDone: boolean) =>
  JSON.stringify([[...status].sort(), [...state].sort(), [...labels].sort(), onlyParent ?? null, showDone]);

/** Each node of a graph as drawn, by id; given back to `layoutGraph` on a refresh of the same view, it keeps the rows in their order. */
export type PreviousLayout = ReadonlyMap<string, Drawn>;

/** The drawing's nodes as `PreviousLayout`, less the cards of the Not linked grid: a place there says nothing of where a card goes in a row. */
export const layoutOf = <T extends GraphTask>({ nodes, unlinked }: Pick<LaidOutGraph<T>, 'nodes' | 'unlinked'>): PreviousLayout =>
  new Map(nodes.flatMap((n) => (n.parentId === undefined && unlinked && n.position.y >= unlinked.top ? [] : [[n.id, { x: n.position.x, y: n.position.y, parentId: n.parentId }] as const])));

const searchableOf = (node: UnplacedNode) => (node.type === 'task' ? node.data.task : { slug: node.data.slug });

// a search rings each card it finds and each ghost whose slug it finds, and dims the other cards and ghosts, over any selection's marks; it moves and hides nothing
export function withSearch<G extends TaskGraph<GraphTask, UnplacedNode>>(graph: G, query: string): G {
  const nodes = graph.nodes.map((n) => {
    const mark = searchMark(searchableOf(n), query);
    return mark ? marked(n, mark) : n;
  });
  return { ...graph, nodes };
}

/** The ids of the cards and ghosts the search finds; none while the query is blank. */
export const searchFocus = ({ nodes }: Pick<TaskGraph<GraphTask>, 'nodes'>, query: string): string[] =>
  nodes.flatMap((n) => (searchMark(searchableOf(n), query) === 'found' ? [n.id] : []));
