import { Background, Controls, Handle, Position, ReactFlow, ReactFlowProvider, useReactFlow, useViewportStore, type Node, type NodeProps } from '@xyflow/react';
import { createContext, Fragment, useCallback, useContext, useEffect, useMemo, useReducer, useState, type ComponentProps } from 'react';
import type { BoardTask, TaskBoard } from '../../tools/ledger/board.ts';
import { cardState, type CardState, type StateFilter } from './cardstate.ts';
import type { LabelFilter } from './labelfilter.ts';
import type { StatusFilter } from './statusfilter.ts';
import { BoardFilterBar, repoLabel } from './taskboard.tsx';
import {
  BAND_PADDING,
  blockedBy,
  fitKey,
  fitKeyOf,
  fittedColumns,
  GROUP_HEADING_HEIGHT,
  hoverAfter,
  layoutOf,
  liveFocus,
  problemsLabel,
  SCROLL,
  controlScrollFor,
  searchFocus,
  taskGraph,
  toggleSelection,
  tracedSlug,
  withSearch,
  withSelection,
  zoomedAfter,
  type AreaHeading,
  type BandHeading,
  type Ghost,
  type GhostNode,
  type GraphBand,
  type GraphProblems,
  type Heading,
  type PreviousLayout,
  type TaskNode,
} from './taskgraph.ts';

/** A level, with its tally, or the Not linked section, with none. */
type BandNode = Node<Pick<Heading, 'title' | 'count'> & { tally: Pick<AreaHeading, 'done' | 'ready'> | null }, 'band'>;
type GroupNode = Node<Pick<BandHeading, 'band' | 'title' | 'count'>, 'groupHeading'>;
type GraphNode = TaskNode<BoardTask> | GhostNode | BandNode | GroupNode;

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

const BAND_MARK: Record<GraphBand, string> = {
  done: 'task-retired',
  progress: 'task-active',
  'ready-for-review': 'task-ready',
  review: 'task-review',
  ready: 'state-ready',
  blocked: 'band-blocked',
};

const STATE_WORD: Record<CardState, string> = {
  done: 'Done',
  review: 'In review',
  'ready-for-review': 'Ready for review',
  working: 'Working',
  parked: 'Parked',
  blocked: 'Blocked',
  ready: 'Ready',
};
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
  const prOpen = task.pr && task.pr.state !== 'MERGED' && task.pr.state !== 'CLOSED';
  const blockers = state === 'blocked' ? blockedBy(task).length : 0;
  const pill = prOpen ? `PR ${task.pr!.number}` : blockers ? `Blocked by ${blockers}` : STATE_WORD[state];
  return { state, start, shortName, progress, pill };
}

function CardFooter({ task, start, shortName, progress, pill }: ReturnType<typeof cardFacts> & { task: BoardTask }) {
  return (
    <span className="medium-head">
      {shortName !== task.slug && <span className="medium-start">{start}</span>}
      {progress && <span className="medium-chip">{progress}</span>}
      <span className="medium-pill">{pill}</span>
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
    <div className={`graph-ghost area-${BAND_MARK[band]}`} title={`${slug}${where ? ` in ${where}` : ''}: not shown on this graph`}>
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
      <span className={`column-mark ${BAND_MARK[band]}`} aria-hidden="true" />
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

function ZoomToActiveButton({ ids, zoomed, onClick }: { ids: readonly string[]; zoomed: boolean; onClick: () => void }) {
  const { fitView } = useReactFlow();
  return (
    <button
      className="status-chip"
      aria-pressed={zoomed}
      disabled={ids.length === 0}
      title={
        !ids.length ? 'No task is in progress, ready for review, in review or ready to start'
        : zoomed ? 'Show the whole graph again'
        : 'Zoom to the tasks in progress, ready for review, in review or ready to start, and what they wait for or unblock'
      }
      onClick={() => {
        void fitView(zoomed ? FIT : { ...FIT, nodes: ids.map((id) => ({ id })) });
        onClick();
      }}
    >
      Zoom to active
    </button>
  );
}

/** Hands the flow pane's width over its height to `onRelayout`. */
function RelayoutButton({ onRelayout }: { onRelayout: (aspect: number) => void }) {
  const width = useViewportStore((s) => s.width);
  const height = useViewportStore((s) => s.height);
  return (
    <button className="status-chip" disabled={!width || !height} title="Lay the graph out again to fit the window" onClick={() => onRelayout(width / height)}>
      Re-layout
    </button>
  );
}

// Enter in the search fits the view to what it finds, as Zoom to active does
/** The board's filter bar, inside the flow, so Enter in its search box can fit the view to the `found` nodes. */
function GraphFilterBar({ found, onFit, ...props }: ComponentProps<typeof BoardFilterBar> & { found: readonly string[]; onFit: () => void }) {
  const { fitView } = useReactFlow();
  const fitFound = () => {
    if (!found.length) return;
    void fitView({ ...FIT, nodes: found.map((id) => ({ id })) });
    onFit();
  };
  return <BoardFilterBar {...props} onSearchSubmit={fitFound} />;
}

const problemCount = ({ loops, implied }: GraphProblems) => loops.length + implied.length;

// the toolbar counts the waits' problems, red while any wait loops, and opens their list
function ProblemsChip({ problems, open, onToggle }: { problems: GraphProblems; open: boolean; onToggle: () => void }) {
  if (problemCount(problems) === 0) return null;
  return (
    <button
      className={`status-chip problems-chip${problems.loops.length ? ' has-loop' : ''}`}
      aria-expanded={open}
      aria-controls="graph-problems"
      title="Tasks that wait on each other in a loop, and waits a longer chain already implies"
      onClick={onToggle}
    >
      {problemsLabel(problems)}
    </button>
  );
}

/** A card's name selects it; a ghost's shows its slug and, muted, its repo. */
function NodeName({ id, node, onSelect }: { id: string; node: TaskNode<BoardTask> | GhostNode | undefined; onSelect: (slug: string) => void }) {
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

const isTextField = (target: EventTarget | null) =>
  target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || (target instanceof HTMLElement && target.isContentEditable);

function ProblemsPanel({ problems: { loops, implied }, nodes, onSelect, onClose }: { problems: GraphProblems; nodes: readonly (TaskNode<BoardTask> | GhostNode)[]; onSelect: (slug: string) => void; onClose: () => void }) {
  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented && !isTextField(event.target)) onClose();
    };
    // On window, so it runs after the listeners on document and inside React, and leaves an Escape they took alone.
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [onClose]);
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
    <section id="graph-problems" className="graph-problems" aria-label="Problems with the waits">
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
    </section>
  );
}

interface Props {
  board: TaskBoard;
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
export function TaskGraphView({ board, selected, onSelect, onlyParent, onOnlyParent, filter, onFilter, stateFilter, onStateFilter, labelFilter, onLabelFilter, query, onQuery }: Props) {
  const [showDone, setShowDone] = useState(false);
  const [problemsOpen, setProblemsOpen] = useState(false);
  const closeProblems = useCallback(() => setProblemsOpen(false), []);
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
  // Re-layout's row width holds until the filters change; a resize alone lays nothing out again
  const [fitted, setFitted] = useState<{ fitOn: string; columns: number }>();
  const [relayouts, setRelayouts] = useState(0);
  // dropped, not just ignored, so going back to the earlier filters does not bring the old width back
  if (fitted && fitted.fitOn !== fitOn) setFitted(undefined);
  const columns = fitted?.fitOn === fitOn ? fitted.columns : undefined;
  const relayout = (aspect: number) => {
    setFitted({ fitOn, columns: fittedColumns(board.tasks, filters, options, aspect) });
    setRelayouts((n) => n + 1);
  };
  const layOut = (previous?: PreviousLayout) => taskGraph(board.tasks, filters, { ...options, previous, columns });
  // a refresh lays the graph out from where its cards were, and they glide there; a new filter or row width starts afresh
  const [laid, setLaid] = useState(() => ({ board, fitOn, collapsedNests, columns, relayouts, graph: layOut(), glide: false }));
  let current = laid;
  if (laid.board !== board || laid.fitOn !== fitOn || laid.collapsedNests !== collapsedNests || laid.columns !== columns || laid.relayouts !== relayouts) {
    const sameView = laid.fitOn === fitOn && laid.columns === columns && laid.relayouts === relayouts;
    current = { board, fitOn, collapsedNests, columns, relayouts, graph: layOut(sameView ? layoutOf(laid.graph) : undefined), glide: sameView && laid.board !== board };
    setLaid(current);
  }
  const { graph, glide } = current;
  // With nothing left to list the chip is gone, so the panel could neither be closed nor stay shut when problems return.
  if (problemsOpen && problemCount(graph.problems) === 0) setProblemsOpen(false);
  const live = useMemo(() => liveFocus(graph), [graph]);
  const shownKey = fitKey(graph);
  const [hover, dispatchHover] = useReducer(hoverAfter, undefined);
  const [zoomed, dispatchZoom] = useReducer(zoomedAfter, false);
  useEffect(() => dispatchHover({ type: 'shown', shownKey }), [shownKey]);
  useEffect(() => dispatchZoom({ type: 'active', ids: live }), [live]);
  const viewMoved = useCallback((type: 'fit' | 'move') => {
    dispatchHover({ type: 'move' });
    dispatchZoom({ type });
  }, []);
  const onFit = useCallback(() => viewMoved('fit'), [viewMoved]);
  const traced = tracedSlug(selected, hover, shownKey);
  const focused = useMemo(() => withSelection(graph, traced), [graph, traced]);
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

  return (
    <ReactFlowProvider>
      <div className="board task-graph">
        <GraphFilterBar
          board={board}
          onlyParent={onlyParent}
          onOnlyParent={onOnlyParent}
          filter={filter}
          onFilter={onFilter}
          stateFilter={stateFilter}
          onStateFilter={onStateFilter}
          labelFilter={labelFilter}
          onLabelFilter={onLabelFilter}
          query={query}
          onQuery={onQuery}
          found={found}
          onFit={onFit}
        >
          <ZoomToActiveButton
            ids={live}
            zoomed={zoomed}
            onClick={() => {
              dispatchHover({ type: 'move' });
              dispatchZoom({ type: 'click', ids: live });
            }}
          />
          {graph.nodes.length > 0 && <RelayoutButton onRelayout={relayout} />}
          {(graph.folded > 0 || showDone) && (
            <button className="status-chip" aria-pressed={showDone} onClick={() => setShowDone(!showDone)}>
              {showDone ? 'Fold done tasks' : `${graph.folded} done folded · show`}
            </button>
          )}
          <ProblemsChip problems={graph.problems} open={problemsOpen} onToggle={() => setProblemsOpen(!problemsOpen)} />
        </GraphFilterBar>
        {problemsOpen && <ProblemsPanel problems={graph.problems} nodes={graph.nodes} onSelect={onSelect} onClose={closeProblems} />}
        <div className={glide ? 'task-graph-flow gliding' : 'task-graph-flow'} ref={zoomOnCommandScroll}>
          {graph.nodes.length === 0 ? (
            <p className="muted small board-empty">{board.tasks.length ? 'No task matches the chosen filters.' : 'This repo has no Ledger tasks yet.'}</p>
          ) : (
            <CardActionsContext value={{ board, selected, onSelect, onToggleNest }}>
              <ReactFlow<GraphNode>
                nodes={nodes}
                edges={focused.edges}
                nodeTypes={nodeTypes}
                onPaneClick={() => onSelect(undefined)}
                onNodeMouseEnter={(_, node) => node.type === 'task' && dispatchHover({ type: 'enter', slug: node.id, shownKey })}
                onNodeMouseLeave={() => dispatchHover({ type: 'leave' })}
                onPaneMouseLeave={() => dispatchHover({ type: 'paneLeave' })}
                onMoveStart={() => viewMoved('move')}
                nodesDraggable={false}
                nodesConnectable={false}
                nodesFocusable={false}
                edgesFocusable={false}
                elementsSelectable={false}
                minZoom={0.1}
                {...SCROLL}
                proOptions={{ hideAttribution: true }}
              >
                <FitWhenLaidOut fitOn={`${fitOn} ${relayouts}`} onFit={onFit} />
                <Background gap={20} size={1} />
                {/* These buttons move the view without a user event, so React Flow sends them no onMoveStart. */}
                <Controls showInteractive={false} onFitView={onFit} onZoomIn={onFit} onZoomOut={onFit} />
              </ReactFlow>
            </CardActionsContext>
          )}
        </div>
      </div>
    </ReactFlowProvider>
  );
}
