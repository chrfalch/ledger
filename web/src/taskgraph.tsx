import { Background, BaseEdge, Controls, getBezierPath, Handle, Position, ReactFlow, ReactFlowProvider, useOptionsStore, useReactFlow, useViewportStore, type Edge, type EdgeProps, type Node, type NodeProps } from '@xyflow/react';
import { createContext, Fragment, useCallback, useContext, useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from 'react';
import type { BoardTask, TaskBoard } from '../../tools/ledger/board.ts';
import { cardState, type StateFilter } from './cardstate.ts';
import type { LabelFilter } from './labelfilter.ts';
import { isCompact, type Layout } from './layout.tsx';
import type { StatusFilter } from './statusfilter.ts';
import { filterControls, repoLabel, StatePill, StateSummary, WaitTag } from './taskboard.tsx';
import {
  BAND_PADDING,
  fitKey,
  fitKeyOf,
  fittedWidthBound,
  GROUP_HEADING_HEIGHT,
  hoverAfter,
  layoutAfter,
  keptInView,
  layoutGraph,
  layoutOf,
  overlayAfter,
  paneWatchAfter,
  problemsLabel,
  relayoutKey,
  SCROLL,
  controlScrollFor,
  searchFocus,
  taskGraph,
  tickedFilters,
  toggleSelection,
  tracedSlug,
  withSearch,
  edgeTip,
  withSelection,
  type AreaHeading,
  type BandHeading,
  type Ghost,
  type GhostNode,
  type GraphEdge,
  type GraphOverlay,
  type GraphProblems,
  type Heading,
  type LaidOutGraph,
  type OverlayEvent,
  type PaneWatch,
  type TaskGraph,
  type TaskNode,
} from './taskgraph.ts';

/** A level, with its tally, or the Not linked section, with none. */
type BandNode = Node<Pick<Heading, 'title' | 'count'> & { tally: Pick<AreaHeading, 'done' | 'ready'> | null }, 'band'>;
type GroupNode = Node<Pick<BandHeading, 'band' | 'title' | 'count'>, 'groupHeading'>;
type GraphNode = TaskNode<BoardTask> | GhostNode | BandNode | GroupNode;
type ModelNode = TaskGraph<BoardTask>['nodes'][number];

interface CardActions {
  board: TaskBoard;
  selected: string | undefined;
  onSelect: (slug: string | undefined) => void;
  onToggleNest: (slug: string) => void;
}

/** An open parent: its header, with its children drawn inside it by React Flow. */
function NestBox({ task, board, selected, onSelect, onToggleNest, children }: { task: BoardTask; children: number } & Pick<CardActions, 'board' | 'selected' | 'onSelect' | 'onToggleNest'>) {
  const facts = cardFacts(task, board);
  return (
    <div className={`graph-nest area-state-${facts.state}`} aria-selected={task.slug === selected}>
      <div className="nest-head">
        <button type="button" className="nest-toggle" aria-expanded="true" title="Collapse into one card" onClick={() => onToggleNest(task.slug)}>
          ▾
        </button>
        <button type="button" className="nest-name" title={`${task.slug}\n${task.title}`} onClick={() => onSelect(toggleSelection(selected, task.slug))}>
          <code className="medium-name">{facts.shortName}</code>
          <span className="nest-title">{task.title}</span>
        </button>
        <CardFooter task={task} {...facts} />
      </div>
      <span className="nest-count muted">{children} inside</span>
    </div>
  );
}

const CardActionsContext = createContext<CardActions | null>(null);

const SHARED_START_MIN = 5;

// A native listener, not onWheelCapture: React's wheel listeners are passive and cannot cancel the scroll
function zoomOnCommandScroll(flow: HTMLDivElement | null) {
  if (!flow) return;
  const onWheel = (event: WheelEvent) => {
    const control = controlScrollFor(event);
    if (!control || !event.target) return;
    event.preventDefault();
    event.stopPropagation();
    event.target.dispatchEvent(new WheelEvent('wheel', { ...control, bubbles: true, cancelable: true }));
  };
  flow.addEventListener('wheel', onWheel, { capture: true, passive: false });
  return () => flow.removeEventListener('wheel', onWheel, { capture: true });
}

const sharedStarts = new WeakMap<TaskBoard, Set<string>>();
/** Name starts, such as "spm", that at least SHARED_START_MIN tasks of the board share. */
function sharedStartsOf(board: TaskBoard) {
  let starts = sharedStarts.get(board);
  if (!starts) {
    const counts = new Map<string, number>();
    for (const { slug } of board.tasks) if (slug.includes('-')) counts.set(slug.split('-')[0], (counts.get(slug.split('-')[0]) ?? 0) + 1);
    starts = new Set([...counts].filter(([, n]) => n >= SHARED_START_MIN).map(([start]) => start));
    sharedStarts.set(board, starts);
  }
  return starts;
}

function cardFacts(task: BoardTask, board: TaskBoard) {
  const state = cardState(task);
  const start = task.slug.split('-')[0];
  const shortName = sharedStartsOf(board).has(start) && task.slug.length > start.length + 1 ? task.slug.slice(start.length + 1) : task.slug;
  const finished = task.children.filter((c) => c.status === 'done' || c.status === 'retired').length;
  const progress = task.children.length ? `${finished}/${task.children.length} done` : task.step ? `step ${task.step.number}` : null;
  const openPr = task.pr && task.pr.state !== 'MERGED' && task.pr.state !== 'CLOSED' ? task.pr.number : null;
  return { state, start, shortName, progress, openPr };
}

function CardFooter({ task, state, start, shortName, progress, openPr }: ReturnType<typeof cardFacts> & { task: BoardTask }) {
  return (
    <span className="medium-head">
      {shortName !== task.slug && <span className="medium-start">{start}</span>}
      {progress && <span className="medium-chip">{progress}</span>}
      {openPr !== null && <span className="medium-chip">PR {openPr}</span>}
      {task.questionOpen && (
        <span className="medium-chip question-chip" title="A question waits for an answer; the task panel links its thread">
          question
        </span>
      )}
      <WaitTag waiting={task.waiting} className="medium-chip" />
      <StatePill task={task} state={state} />
    </span>
  );
}

function MediumCard({ task, board, selected, onSelect }: { task: BoardTask; board: TaskBoard; selected: string | undefined; onSelect: (slug: string | undefined) => void }) {
  const facts = cardFacts(task, board);
  const { state, shortName } = facts;
  return (
    <button type="button" className={`graph-medium area-state-${state}`} aria-pressed={task.slug === selected} title={`${task.slug}\n${task.title}`} onClick={() => onSelect(toggleSelection(selected, task.slug))}>
      <code className="medium-name">{shortName}</code>
      <span className="medium-title">{task.title}</span>
      <CardFooter task={task} {...facts} />
    </button>
  );
}

function TaskCardNode({ data: { task, nest } }: NodeProps<TaskNode<BoardTask>>) {
  const { board, selected, onSelect, onToggleNest } = useContext(CardActionsContext)!;
  return (
    <>
      <Handle type="target" position={Position.Top} isConnectable={false} />
      {nest && !nest.collapsed ? (
        <NestBox task={task} board={board} selected={selected} onSelect={onSelect} onToggleNest={onToggleNest} children={nest.children} />
      ) : (
        <MediumCard task={task} board={board} selected={selected} onSelect={onSelect} />
      )}
      {nest?.collapsed && (
        <button type="button" className="nest-open" aria-expanded="false" title="Show its children inside it" onClick={() => onToggleNest(task.slug)}>
          ▸ {nest.children} inside
        </button>
      )}
      <Handle type="source" position={Position.Bottom} isConnectable={false} />
    </>
  );
}

const ghostWhere = ({ elsewhere, repo }: Pick<Ghost, 'elsewhere' | 'repo'>) => (repo ? repoLabel(repo) : elsewhere ? 'another repo' : undefined);

function GhostCardNode({ data: { slug, elsewhere, repo, band } }: NodeProps<GhostNode>) {
  const where = ghostWhere({ elsewhere, repo });
  return (
    <div className={`graph-ghost area-state-${band}`} title={`${slug}${where ? ` in ${where}` : ''}: not shown on this graph`}>
      <Handle type="target" position={Position.Top} isConnectable={false} />
      <code>{slug}</code>
      {where && <span className="muted">{where}</span>}
      <Handle type="source" position={Position.Bottom} isConnectable={false} />
    </div>
  );
}

function BandHeadingNode({ data: { title, count, tally } }: NodeProps<BandNode>) {
  return (
    <div className={tally ? 'graph-band graph-area' : 'graph-band graph-unlinked'}>
      <h2 title={tally ? title : undefined}>
        <span className="graph-band-title">{title}</span> <span className="muted">{tally ? `${tally.done} of ${count} done · ${tally.ready} ready` : count}</span>
      </h2>
    </div>
  );
}

function GroupHeadingNode({ data: { band, title, count } }: NodeProps<GroupNode>) {
  return (
    <h3 className="graph-group">
      <span className={`column-mark state-${band}`} aria-hidden="true" />
      {title} <span className="muted">{count}</span>
    </h3>
  );
}

const HANDLE_SIZE = 8;

// every node carries its size and handles, so React Flow never has to measure them again
/**
 * Each hover hands React Flow new node objects, and it drops the measured size and handles of a node that does not carry them.
 * Its edges then wait for a fresh measurement, which Safari can skip under quick hovering, and the lines vanish for good.
 * The handles sit where React Flow's own top and bottom handles do.
 */
function sizedWithHandles(width: number, height: number): Pick<Node, 'measured' | 'handles'> {
  const x = width / 2 - HANDLE_SIZE / 2;
  return {
    measured: { width, height },
    handles: [
      { type: 'target', position: Position.Top, x, y: -HANDLE_SIZE / 2, width: HANDLE_SIZE, height: HANDLE_SIZE },
      { type: 'source', position: Position.Bottom, x, y: height - HANDLE_SIZE / 2, width: HANDLE_SIZE, height: HANDLE_SIZE },
    ],
  };
}

const nodeTypes = { task: TaskCardNode, ghost: GhostCardNode, band: BandHeadingNode, groupHeading: GroupHeadingNode };

type TipEdge = Edge<NonNullable<GraphEdge['data']> & { tip: string }, 'tip'>;

// React Flow's own curve, with an SVG title so a hover says what the line means
function TipEdgeView({ sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition, markerEnd, style, interactionWidth, data }: EdgeProps<TipEdge>) {
  const [path] = getBezierPath({ sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition });
  return (
    <>
      <title>{data?.tip}</title>
      <BaseEdge path={path} markerEnd={markerEnd} style={style} interactionWidth={interactionWidth} />
    </>
  );
}

const edgeTypes = { tip: TipEdgeView };


const FIT = { padding: 0.08, maxZoom: 1 };

/** Fits the graph when `fitOn` changes; a live update keeps the viewer's pan and zoom. */
function FitWhenLaidOut({ fitOn, onFit }: { fitOn: string; onFit: () => void }) {
  const { fitView } = useReactFlow();
  useEffect(() => {
    // React Flow holds the fit until its nodes are initialised.
    void fitView(FIT);
    onFit();
  }, [fitOn, fitView, onFit]);
  return null;
}

/**
 * The detail panel opens over where the compact graph's pane was, often on the card just tapped; that card glides back into view.
 * Only the panel opening moves it: a window that changes size leaves the view where the viewer put it.
 */
function KeepSelectedInView({ selected, panelOpen, onMove }: { selected: string | undefined; panelOpen: boolean; onMove: () => void }) {
  const { getNode, getNodesBounds, getViewport, setViewport } = useReactFlow();
  const width = useViewportStore((s) => s.width);
  const height = useViewportStore((s) => s.height);
  const flow = useOptionsStore((s) => s.domNode);
  const watch = useRef<PaneWatch>({ pane: { width, height }, panelOpen });
  useEffect(() => {
    let { watch: now, openedOver } = paneWatchAfter(watch.current, { width, height }, panelOpen);
    // React Flow reports the pane's new size only after this effect, and reports nothing if the panel opened without resizing it.
    // The pane itself already has its size, so a second look at once settles the opening: it cannot wait for some later resize.
    if (now.openedOver && flow) ({ watch: now, openedOver } = paneWatchAfter(now, { width: flow.offsetWidth, height: flow.offsetHeight }, panelOpen));
    watch.current = now;
    if (!openedOver || !selected || !getNode(selected)) return;
    const view = getViewport();
    const kept = keptInView(view, openedOver, now.pane, getNodesBounds([selected]));
    if (kept === view) return;
    void setViewport(kept, { duration: matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 200 });
    onMove();
  }, [width, height, flow, panelOpen, selected, getNode, getNodesBounds, getViewport, setViewport, onMove]);
  return null;
}

/** Hands the flow pane's width over its height to `onRelayout`; busy while the last press is still being laid out. */
function RelayoutButton({ busy, onRelayout }: { busy: boolean; onRelayout: (aspect: number) => void }) {
  const width = useViewportStore((s) => s.width);
  const height = useViewportStore((s) => s.height);
  return (
    <button className="status-chip" disabled={busy || !width || !height} aria-busy={busy} title="Lay the graph out again to fit the window" onClick={() => onRelayout(width / height)}>
      Re-layout
    </button>
  );
}

const overlayId = (overlay: GraphOverlay) => `graph-${overlay}`;
const toggleOf = (overlay: GraphOverlay) => `[aria-controls="${overlayId(overlay)}"]`;
// A toggle closes its own overlay, and opens the other one in its place.
const OVERLAY_OR_TOGGLE = `.graph-overlay, ${toggleOf('filters')}, ${toggleOf('problems')}`;

interface OverlaySectionProps {
  overlay: GraphOverlay;
  label: string;
  /** Over the compact graph, dropped from its toolbar, where a press on its button moves the focus into it. */
  over: boolean;
  children: ReactNode;
}

function OverlaySection({ overlay, label, over, children }: OverlaySectionProps) {
  return (
    <section id={overlayId(overlay)} className={over ? `graph-overlay graph-${overlay}` : `graph-${overlay}`} aria-label={label} {...(over && { tabIndex: -1 })}>
      {children}
    </section>
  );
}

/**
 * The press on an overlay's button. Only that press moves the focus into an overlay over the compact graph, so Tab goes on into it:
 * one that a narrower window drops there leaves the focus where the viewer is typing.
 */
function useOverlayToggle(open: GraphOverlay | undefined, over: boolean, dispatch: (event: OverlayEvent) => void) {
  const pressed = useRef(false);
  // No dependency list: the commit after a press takes the flag, whatever that press changed.
  useEffect(() => {
    if (pressed.current && open && over) document.getElementById(overlayId(open))?.focus({ preventScroll: true });
    pressed.current = false;
  });
  return (overlay: GraphOverlay) => {
    pressed.current = true;
    dispatch({ type: 'toggle', overlay });
  };
}

const isTextField = (target: EventTarget | null) =>
  target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || (target instanceof HTMLElement && target.isContentEditable);

/**
 * Escape closes the open overlay. Over the compact graph, so does a click or the focus anywhere but in it and on the two toggles:
 * the search box and the toolbar's other buttons close it as the graph does.
 */
function useOverlayDismiss(open: GraphOverlay | undefined, over: boolean, dismiss: () => void) {
  useEffect(() => {
    if (!open) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || isTextField(event.target)) return;
      // The overlay goes from under the focus, which would drop to the page.
      if (document.getElementById(overlayId(open))?.contains(document.activeElement)) document.querySelector<HTMLElement>(toggleOf(open))?.focus();
      dismiss();
    };
    const closeFromOutside = (event: Event) => {
      if (!(event.target instanceof Element && event.target.closest(OVERLAY_OR_TOGGLE))) dismiss();
    };
    // A disabled button swallows its click and takes no focus, so its press closes the overlay. Any other press waits for its click:
    // closing sooner would take the scrim from under a finger, and a touch screen may then send the click on to the graph.
    const closeFromDisabled = (event: Event) => {
      if (event.target instanceof Element && event.target.closest(':disabled')) closeFromOutside(event);
    };
    // On window, so it runs after the listeners on document and inside React, and leaves an Escape they took alone.
    window.addEventListener('keydown', closeOnEscape);
    if (over) {
      // Captured, so each reads its target before a handler can take that out of the page.
      document.addEventListener('click', closeFromOutside, true);
      document.addEventListener('pointerdown', closeFromDisabled, true);
      document.addEventListener('focusin', closeFromOutside);
    }
    return () => {
      window.removeEventListener('keydown', closeOnEscape);
      document.removeEventListener('click', closeFromOutside, true);
      document.removeEventListener('pointerdown', closeFromDisabled, true);
      document.removeEventListener('focusin', closeFromOutside);
    };
  }, [open, over, dismiss]);
}

function FilterIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M2 4h12M4.5 8h7M7 12h2" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
    </svg>
  );
}

function FiltersButton({ ticked, open, onToggle }: { ticked: number; open: boolean; onToggle: () => void }) {
  return (
    <button
      className="status-chip"
      aria-expanded={open}
      aria-controls={overlayId('filters')}
      aria-label={ticked ? `Filters, ${ticked} on` : undefined}
      title="Show only some states, columns or labels"
      onClick={onToggle}
    >
      <FilterIcon />
      Filters
      {ticked > 0 && <span className="filters-count">{ticked}</span>}
    </button>
  );
}

const problemCount = ({ loops, implied }: GraphProblems) => loops.length + implied.length;

// the toolbar counts the waits' problems, red while any wait loops, and opens their list
function ProblemsChip({ problems, open, onToggle }: { problems: GraphProblems; open: boolean; onToggle: () => void }) {
  if (problemCount(problems) === 0) return null;
  return (
    <button
      className={`status-chip problems-chip${problems.loops.length ? ' has-loop' : ''}`}
      aria-expanded={open}
      aria-controls={overlayId('problems')}
      title="Tasks that wait on each other in a loop, and waits a longer chain already implies"
      onClick={onToggle}
    >
      {problemsLabel(problems)}
    </button>
  );
}

/** A card's name selects it; a ghost's shows its slug and, muted, its repo. */
function NodeName({ id, node, onSelect }: { id: string; node: ModelNode | undefined; onSelect: (slug: string) => void }) {
  if (node?.type === 'task')
    return (
      <button type="button" className="link" onClick={() => onSelect(id)}>
        {id}
      </button>
    );
  if (node?.type !== 'ghost') return <code>{id}</code>;
  const where = ghostWhere(node.data);
  return (
    <span>
      <code>{node.data.slug}</code>
      {where && <span className="muted"> {where}</span>}
    </span>
  );
}

function ProblemsPanel({ problems: { loops, implied }, nodes, onSelect, over }: { problems: GraphProblems; nodes: readonly ModelNode[]; onSelect: (slug: string) => void; over: boolean }) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const names = (ids: readonly string[], before: (i: number) => string) =>
    ids.map((id, i) => (
      <Fragment key={i}>
        {i > 0 && before(i)}
        <NodeName id={id} node={byId.get(id)} onSelect={onSelect} />
      </Fragment>
    ));
  const chain = (ids: readonly string[]) => names(ids, () => ' → ');
  const list = (ids: readonly string[]) => names(ids, (i) => (i === ids.length - 1 ? ' and ' : ', '));
  return (
    <OverlaySection overlay="problems" label="Problems with the waits" over={over}>
      {loops.length > 0 && (
        <>
          <h3>Waiting loops</h3>
          <ul>
            {loops.map(({ ids, cycle }) => (
              <li key={ids.join(' ')}>{cycle ? chain([...ids, ids[0]]) : <>{list(ids)} wait on each other</>}</li>
            ))}
          </ul>
        </>
      )}
      {implied.length > 0 && (
        <>
          <h3>Waits a longer chain already implies</h3>
          <ul>
            {implied.map(({ source, target, via }) => (
              <li key={`${source} ${target}`}>
                {chain([source, target])}, via {chain(via)}
              </li>
            ))}
          </ul>
        </>
      )}
    </OverlaySection>
  );
}

interface Props {
  board: TaskBoard;
  layout: Layout;
  /** Whether the detail panel shows its details, beside or under the graph. */
  panelOpen: boolean;
  selected: string | undefined;
  onSelect: (slug: string | undefined) => void;
  onlyParent: string | undefined;
  onOnlyParent: (slug: string | undefined) => void;
  filter: StatusFilter;
  onFilter: (filter: StatusFilter) => void;
  stateFilter: StateFilter;
  onStateFilter: (filter: StateFilter) => void;
  labelFilter: LabelFilter;
  onLabelFilter: (filter: LabelFilter) => void;
  query: string;
  onQuery: (query: string) => void;
}

// the board's tasks as cards in a row for each dependency level, with what each waits for, the cards with no arrow in a grid below, and the selected card's parent and children
export function TaskGraphView(props: Props) {
  return (
    <ReactFlowProvider>
      <GraphView {...props} />
    </ReactFlowProvider>
  );
}

interface Laid {
  view: string;
  board: TaskBoard;
  graph: LaidOutGraph<BoardTask>;
  glide: boolean;
}

const NOTHING_LAID: Omit<LaidOutGraph<BoardTask>, 'placement'> = { nodes: [], edges: [], bands: [], unlinked: null, width: 0, implied: 0, folded: 0, problems: { loops: [], implied: [] } };

/**
 * The graph as ELK last laid it out. The last layout stays up until the next one lands, so no card is drawn before it
 * has a place. A refresh in the same view lays the graph out from where its cards were, and they glide there; a new
 * view, of other filters, another width bound or a Re-layout, starts afresh.
 */
function useLaidOut(model: TaskGraph<BoardTask>, board: TaskBoard, view: string, widthBound: number | undefined) {
  const [state, dispatch] = useReducer(layoutAfter<Laid>, { drawing: undefined, failed: false });
  const last = useRef<Laid>(undefined);
  useEffect(() => {
    if (!model.nodes.length) {
      last.current = undefined;
      dispatch({ type: 'empty' });
      return;
    }
    let wanted = true;
    const before = last.current?.view === view ? last.current : undefined;
    layoutGraph(model, { previous: before && layoutOf(before.graph), placement: before?.graph.placement, widthBound }).then(
      (graph) => {
        if (!wanted) return;
        last.current = { view, board, graph, glide: before !== undefined && before.board !== board };
        dispatch({ type: 'laid', drawing: last.current });
      },
      (error: unknown) => {
        if (!wanted) return;
        console.error('Could not lay out the graph.', error);
        dispatch({ type: 'failed' });
      },
    );
    return () => {
      wanted = false;
    };
  }, [model, board, view, widthBound]);
  return state;
}

/** Inside the flow's provider, so its search box and its buttons can move the view. */
function GraphView({ board, layout, panelOpen, selected, onSelect, onlyParent, onOnlyParent, filter, onFilter, stateFilter, onStateFilter, labelFilter, onLabelFilter, query, onQuery }: Props) {
  const compact = isCompact(layout);
  const { fitView } = useReactFlow();
  const [showDone, setShowDone] = useState(false);
  const [overlay, dispatchOverlay] = useReducer(overlayAfter, undefined);
  const dismissOverlay = useCallback(() => dispatchOverlay({ type: 'dismiss' }), []);
  useOverlayDismiss(overlay, compact, dismissOverlay);
  const toggleOverlay = useOverlayToggle(overlay, compact, dispatchOverlay);
  const [collapsedNests, setCollapsedNests] = useState<ReadonlySet<string>>(new Set());
  const onToggleNest = (slug: string) =>
    setCollapsedNests((now) => {
      const next = new Set(now);
      if (!next.delete(slug)) next.add(slug);
      return next;
    });
  const filters = { status: filter, state: stateFilter, labels: labelFilter, onlyParent };
  const options = { foldDone: !showDone, collapsed: collapsedNests };
  const fitOn = fitKeyOf(filters, showDone);
  // Re-layout's width bound holds until the filters change; a resize alone lays nothing out again
  const [fitted, setFitted] = useState<{ fitOn: string; widthBound: number }>();
  const [relayouts, setRelayouts] = useState(0);
  // dropped, not just ignored, so going back to the earlier filters does not bring the old bound back
  if (fitted && fitted.fitOn !== fitOn) setFitted(undefined);
  const widthBound = fitted?.fitOn === fitOn ? fitted.widthBound : undefined;
  // fitOn holds every filter and whether done tasks show, so these keys cover all the graph is made from
  const model = useMemo(() => taskGraph(board.tasks, filters, options), [board, fitOn, collapsedNests]);
  const relayoutOn = useMemo(() => relayoutKey(model, fitOn), [model, fitOn]);
  const shownRelayoutOn = useRef(relayoutOn);
  useEffect(() => {
    shownRelayoutOn.current = relayoutOn;
  }, [relayoutOn]);
  const [fitting, setFitting] = useState(false);
  const relayout = (aspect: number) => {
    if (fitting) return;
    setFitting(true);
    const searched = relayoutOn;
    void fittedWidthBound(model, aspect)
      .then(
        (widthBound) => {
          // other filters, or other cards, nests, arrows, Not linked groups or order of the cards while it searched: the
          // bound would fit a graph no longer shown; a refresh that changes only what cards say, and not their order, keeps
          // it, so a busy board does not drop every result
          if (shownRelayoutOn.current !== searched) return;
          setFitted({ fitOn, widthBound });
          setRelayouts((n) => n + 1);
        },
        (error: unknown) => console.error('Could not fit the graph to the window.', error),
      )
      .finally(() => setFitting(false));
  };
  const { drawing: laid, failed: layoutFailed } = useLaidOut(model, board, `${fitOn} ${widthBound} ${relayouts}`, widthBound);
  const graph = laid?.graph ?? NOTHING_LAID;
  const shown = { type: 'shown', compact, problems: problemCount(model.problems) } as const;
  if (overlayAfter(overlay, shown) !== overlay) dispatchOverlay(shown);
  const shownKey = fitKey(graph);
  const [hover, dispatchHover] = useReducer(hoverAfter, undefined);
  useEffect(() => dispatchHover({ type: 'shown', shownKey }), [shownKey]);
  const viewMoved = useCallback(() => dispatchHover({ type: 'move' }), []);
  const traced = tracedSlug(selected, hover, shownKey);
  const focused = useMemo(() => withSelection(graph, traced), [graph, traced]);
  const edges = useMemo((): TipEdge[] => {
    const names = new Map(focused.nodes.map((n) => [n.id, n.type === 'task' ? n.data.task.slug : n.data.slug]));
    const name = (id: string) => names.get(id) ?? id;
    return focused.edges.map((e) => ({ ...e, type: 'tip', data: { kind: 'waits', alsoParent: false, ...e.data, tip: edgeTip(e, name) } }));
  }, [focused]);
  const searched = useMemo(() => withSearch(focused, query), [focused, query]);
  const found = useMemo(() => searchFocus(graph, query), [graph, query]);
  const nodes = useMemo((): GraphNode[] => {
    const box = (id: string, { title, count, top, bottom }: Heading, tally: BandNode['data']['tally'] = null): BandNode => ({
      id,
      type: 'band',
      position: { x: -BAND_PADDING, y: top },
      data: { title, count, tally },
      width: graph.width + 2 * BAND_PADDING,
      height: bottom - top,
      measured: { width: graph.width + 2 * BAND_PADDING, height: bottom - top },
      zIndex: -1,
    });
    const { unlinked } = graph;
    return [
      ...graph.bands.map((b) => box(`area:${b.root}`, b, { done: b.done, ready: b.ready })),
      ...(unlinked
        ? [
            box('band:unlinked', unlinked),
            ...unlinked.groups.map(({ band, title, count, top }): GroupNode => ({
              id: `group:${band}`,
              type: 'groupHeading',
              position: { x: -BAND_PADDING, y: top },
              data: { band, title, count },
              width: graph.width + 2 * BAND_PADDING,
              height: GROUP_HEADING_HEIGHT,
              measured: { width: graph.width + 2 * BAND_PADDING, height: GROUP_HEADING_HEIGHT },
              zIndex: -1,
            })),
          ]
        : []),
      // React Flow leaves pointer events off a node that can be neither selected nor dragged; a card still takes its clicks.
      ...searched.nodes.map((n) => ({ ...n, ...sizedWithHandles(n.width!, n.height!), style: { pointerEvents: 'all' as const } })),
    ];
  }, [graph, searched]);

  const fitFound = () => {
    if (!found.length) return;
    void fitView({ ...FIT, nodes: found.map((id) => ({ id })) });
    viewMoved();
  };
  const filterProps = { board, onlyParent, onOnlyParent, filter, onFilter, stateFilter, onStateFilter, labelFilter, onLabelFilter, query, onQuery, onSearchSubmit: fitFound };
  const controls = filterControls(filterProps);
  const viewButtons = (
    <>
      {model.nodes.length > 0 && <RelayoutButton busy={fitting} onRelayout={relayout} />}
      {(model.folded > 0 || showDone) && (
        <button className="status-chip" aria-pressed={showDone} onClick={() => setShowDone(!showDone)}>
          {showDone ? 'Fold done tasks' : `${model.folded} done folded · show`}
        </button>
      )}
    </>
  );
  const problemsChip = <ProblemsChip problems={model.problems} open={overlay === 'problems'} onToggle={() => toggleOverlay('problems')} />;
  const problemsPanel = overlay === 'problems' && <ProblemsPanel problems={model.problems} nodes={model.nodes} onSelect={onSelect} over={compact} />;

  return (
    <div className={compact ? 'board task-graph compact' : 'board task-graph'}>
      {/* The search box keeps its place among the children in every layout, so a window that changes size keeps its focus and caret. */}
      <div className={compact ? 'graph-toolbar' : 'board-filter'}>
        {!compact && (
          <StateSummary>
            {controls.progress}
            {controls.states}
          </StateSummary>
        )}
        {controls.search}
        {compact ? (
          <>
            <FiltersButton ticked={tickedFilters(filters)} open={overlay === 'filters'} onToggle={() => toggleOverlay('filters')} />
            {/* A phone's toolbar has no room for it, so its drawer shows it. */}
            {layout !== 'sheet' && controls.progress}
            {problemsChip}
            {controls.onlyParent}
            {viewButtons}
          </>
        ) : (
          <>
            {controls.columns}
            {controls.labels}
            {controls.onlyParent}
            {viewButtons}
            {problemsChip}
          </>
        )}
      </div>
      {!compact && problemsPanel}
      {/* The flow keeps its place in the tree in every layout, so a turn of the screen keeps the viewer's pan and zoom. */}
      <div className="graph-stage">
        {compact && overlay && (
          <>
            {/* Takes the click that closes the overlay, so the graph under it does not. */}
            <div className="graph-scrim" />
            {overlay === 'filters' ? (
              <OverlaySection overlay="filters" label="Filters" over>
                <StateSummary>
                  {layout === 'sheet' && controls.progress}
                  {controls.states}
                </StateSummary>
                {controls.columns}
                {controls.labels}
              </OverlaySection>
            ) : (
              problemsPanel
            )}
          </>
        )}
        <div className={laid?.glide ? 'task-graph-flow gliding' : 'task-graph-flow'} ref={zoomOnCommandScroll}>
          {model.nodes.length === 0 ? (
            <p className="muted small board-empty">{board.tasks.length ? 'No task matches the chosen filters.' : 'This repo has no Ledger tasks yet.'}</p>
          ) : layoutFailed ? (
            <p className="muted small board-empty">Could not lay out the graph.</p>
          ) : (
            laid && (
              <CardActionsContext value={{ board, selected, onSelect, onToggleNest }}>
                <ReactFlow<GraphNode>
                  nodes={nodes}
                  edges={edges}
                  nodeTypes={nodeTypes}
                  edgeTypes={edgeTypes}
                  onPaneClick={() => onSelect(undefined)}
                  onNodeMouseEnter={(_, node) => node.type === 'task' && dispatchHover({ type: 'enter', slug: node.id, shownKey })}
                  onNodeMouseLeave={() => dispatchHover({ type: 'leave' })}
                  onPaneMouseLeave={() => dispatchHover({ type: 'paneLeave' })}
                  onMoveStart={viewMoved}
                  nodesDraggable={false}
                  nodesConnectable={false}
                  nodesFocusable={false}
                  edgesFocusable={false}
                  elementsSelectable={false}
                  minZoom={0.1}
                  {...SCROLL}
                  proOptions={{ hideAttribution: true }}
                >
                  <FitWhenLaidOut fitOn={laid.view} onFit={viewMoved} />
                  {compact && <KeepSelectedInView selected={selected} panelOpen={panelOpen} onMove={viewMoved} />}
                  <Background gap={20} size={1} />
                  {/* These buttons move the view without a user event, so React Flow sends them no onMoveStart. */}
                  <Controls showInteractive={false} onFitView={viewMoved} onZoomIn={viewMoved} onZoomOut={viewMoved} />
                </ReactFlow>
              </CardActionsContext>
            )
          )}
        </div>
      </div>
    </div>
  );
}
