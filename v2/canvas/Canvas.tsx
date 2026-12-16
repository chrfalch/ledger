import {
  Background, BaseEdge, getBezierPath, Handle, MarkerType, Position as Side, ReactFlow,
  useReactFlow, useUpdateNodeInternals, useViewport, type Edge, type EdgeProps, type Node, type NodeProps,
} from '@xyflow/react';
import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { Position, SpaceView } from '../core/planning.js';
import type { FixtureCommand } from '../server/commands.js';
import { prerequisite, promoteRow, update, uuid } from './api';
import { layout, width } from './layout';
import { Icon } from './icons';

type Entry = SpaceView['entries'][number];
type Actions = {
  busy: boolean;
  open: (id: string) => void;
  visit: (id: string) => void;
  editRow: (id: string, rowId?: string) => void;
  save: (commands: FixtureCommand[]) => Promise<void>;
};
type CardNode = Node<Entry & Actions & { titles: Map<string, string> }, 'card'>;

const fit = { padding: 32, maxZoom: 1.12 };
const autoFit = { padding: { x: 16, top: 16, bottom: 76 }, maxZoom: 1 };

function Subtasks({ rows = [], placement, item, busy, editRow, visit, save, titles }: CardNode['data']) {
  return (
    <div className="subtasks nodrag nopan">
      <div className="rows nowheel">
        {rows.map(row => {
          const { rowId, parentId, link, completed, revision, childId } = row;
          const title = childId ? titles.get(childId) ?? row.title : row.title;
          return <div className="row" key={rowId}>
            {row.promoted ?
              <button className="row-title" disabled={busy || !childId} onClick={() => childId && visit(childId)}
                title={childId ? `Open child · ${title}` : 'Child outside this space'}>
                <Icon name="branch" /><span>{title}</span>{!childId && <small>Outside space</small>}
              </button> : <>
                <input type="checkbox" checked={completed} disabled={busy} aria-label={title}
                  onChange={() => save([{ action: 'edit-row', operation: uuid(), parentId, rowId, revision, completed: !completed }])} />
                <button className="row-title" disabled={busy} onClick={() => editRow(item.id, rowId)}
                  title={`Edit subtask · ${title}`}><span>{title}</span></button>
              </>}
            {link && <a href={link} target="_blank" rel="noreferrer" title={link} aria-label={`Link for ${title}`}><Icon name="link" /></a>}
            {!row.promoted && <button title="Promote to child task" disabled={busy}
              onClick={() => save([promoteRow(placement.spaceId, row)])}><Icon name="promote" /></button>}
          </div>;
        })}
      </div>
      <button disabled={busy} onClick={() => editRow(item.id)}><Icon name="add" />Add subtask</button>
    </div>
  );
}

function Card({ data, id, height }: NodeProps<CardNode>) {
  const refreshHandles = useUpdateNodeInternals();
  useEffect(() => { refreshHandles(id); }, [refreshHandles, id, height, data.item.kind]);
  const { item, placement, open, save, busy, rows = [] } = data;
  const { folded, bookmarked } = placement;
  const done = rows.filter(row => row.completed).length;
  const needs = data.dependencyIds?.length ?? 0;
  const state = item.kind === 'idea' ? 'idea' : done && done === rows.length
    ? 'complete' : done ? 'partial' : 'planned';
  const bookmark = bookmarked ? 'Remove bookmark' : 'Bookmark';
  return (
    <article className={`card ${state} ${item.kind} ${folded ? 'folded' : ''}`}>
      <Handle id="up" type="source" position={Side.Top} isConnectable={false} />
      <Handle id="below" type="target" position={Side.Bottom} isConnectable={false} />
      <Handle id="left" type="source" position={Side.Left} isConnectable={false} />
      <Handle id="right" type="target" position={Side.Right} isConnectable={false} />
      <Handle id="parent" type="target" position={Side.Top} isConnectable={false} />
      <Handle id="children" type="source" position={Side.Bottom} isConnectable={false} />
      {item.kind === 'task' && <>
        <Handle id="waits" className="port" type="target" position={Side.Left} isConnectableStart={false}
          title="Drop a prerequisite here" />
        <Handle id="prerequisite" className="port" type="source" position={Side.Right} isConnectableEnd={false}
          title="Drag to the left port of a task that waits for this one">→</Handle>
      </>}
      <button id={'card-' + item.id} className="content" disabled={busy} onClick={() => open(item.id)} title={item.title}>
        {!folded && <code>{item.id}</code>}
        <strong>{item.title}</strong>
        <span className="chips">
          {rows.length > 0 && <span className="chip progress" title="Subtasks completed">{done}/{rows.length} checked</span>}
          {!folded && needs > 0 && <span className="chip needs"
            title={data.dependencyIds!.map(id => data.titles.get(id)).join(', ')}>
            {needs} prereq{needs === 1 ? '' : 's'}
          </span>}
          {!folded && <span className="chip kind"><Icon name={item.kind} />{item.kind}</span>}
        </span>
      </button>
      {!folded && item.kind === 'task' && <Subtasks {...data} />}
      <div className="card-actions nodrag">
        <button disabled={busy} aria-label={bookmark} title={bookmark} aria-pressed={bookmarked}
          onClick={() => save([update(placement, { bookmarked: !bookmarked })])}><Icon name="bookmark" /></button>
        <button disabled={busy} title={folded ? 'Unfold' : 'Fold'} aria-expanded={!folded}
          onClick={() => save([update(placement, { folded: !folded })])}><Icon name={folded ? 'unfold' : 'fold'} /></button>
      </div>
    </article>
  );
}

const nodeTypes = { card: Card };

function Curve({ sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition, markerEnd, interactionWidth }: EdgeProps) {
  const [path] = getBezierPath({ sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition });
  return <BaseEdge path={path} markerEnd={markerEnd} interactionWidth={interactionWidth} />;
}

const edgeTypes = { dependency: Curve, parent: Curve };

// Use the facing sides for neighbours. Prefer vertical links across ELK layers.
function anchors(from: CardNode, to: CardNode) {
  const dx = to.position.x - from.position.x;
  const dy = to.position.y - from.position.y;
  const gapY = dy >= 0 ? dy - from.height! : -dy - to.height!;
  if (Math.abs(dx) >= width && (gapY < 0 || Math.abs(dx) - width > gapY + width / 2)) {
    return dx > 0 ? { sourceHandle: 'prerequisite', targetHandle: 'waits' }
      : { sourceHandle: 'left', targetHandle: 'right' };
  }
  return dy >= 0 ? { sourceHandle: 'children', targetHandle: 'parent' }
    : { sourceHandle: 'up', targetHandle: 'below' };
}

function Zoom({ auto, toggle, failed, drawing }: { drawing?: Map<string, Position>; auto: boolean; toggle: () => void; failed: boolean }) {
  const { zoom } = useViewport();
  const { zoomIn, zoomOut, fitView, getViewport, setViewport } = useReactFlow();
  const controls = useRef<HTMLDivElement>(null);
  // Refit only on new ELK geometry or a change to the actual canvas area.
  // Polling and user pan/zoom leave the viewport alone.
  useEffect(() => {
    if (!drawing) return;
    const frame = requestAnimationFrame(() => { void fitView(autoFit); });
    return () => cancelAnimationFrame(frame);
  }, [drawing, fitView]);
  useEffect(() => {
    const flow = controls.current?.closest<HTMLElement>('.react-flow');
    if (!flow) return;
    const pan = (event: WheelEvent) => {
      if (event.ctrlKey || event.metaKey) return;
      if (Math.abs(event.deltaX) <= Math.abs(event.deltaY)) return;
      const distance = event.deltaX;
      const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? flow.clientWidth : 1;
      event.preventDefault();
      event.stopPropagation();
      const viewport = getViewport();
      void setViewport({ ...viewport, x: viewport.x - distance * scale });
    };
    flow.addEventListener('wheel', pan, { passive: false, capture: true });
    return () => flow.removeEventListener('wheel', pan, true);
  }, [getViewport, setViewport]);
  return (
    <div ref={controls} className="zoom" role="group" aria-label="Canvas zoom">
      <button title="Zoom out" onClick={() => zoomOut()}><Icon name="minus" /></button>
      <output>{Math.round(zoom * 100)}%</output>
      <button title="Zoom in" onClick={() => zoomIn()}><Icon name="add" /></button>
      <button className="arrange" aria-pressed={auto} onClick={toggle}
        title={auto ? 'Return to saved positions to drag cards' : 'Arrange by prerequisites and parent links'}>
        {auto ? 'Manual layout' : failed ? 'Retry layout' : 'Auto layout'}
      </button>
      <button title="Fit to view" onClick={() => fitView(auto ? autoFit : fit)}><Icon name="fit" /></button>
    </div>
  );
}

export function Canvas({ board, entries, focusId, jump, setGesturing, ...actions }: Actions & {
  board: RefObject<HTMLDivElement | null>;
  entries: Entry[];
  focusId?: string;
  jump: RefObject<((id: string) => void) | null>;
  setGesturing: (active: boolean) => void;
}) {
  const [drag, setDrag] = useState<{ id: string; position: Position }>();
  const [compact] = useState(() => matchMedia('(max-width: 680px)').matches);
  const cards = useMemo(() => layout(entries, compact), [entries, compact]);
  const preference = 'ledger.canvas.layered.' + entries[0].placement.spaceId;
  const [auto, setAuto] = useState(() => {
    try { return localStorage.getItem(preference) === 'true'; } catch { return false; }
  });
  const [failed, setFailed] = useState(false);
  function toggle() {
    setFailed(false);
    setAuto(!auto);
    try { localStorage.setItem(preference, String(!auto)); } catch { /* Session only. */ }
  }
  const [drawing, setDrawing] = useState<Awaited<ReturnType<typeof import('./layered').layered>>>();
  const [area, setArea] = useState<{ w: number; h: number }>();
  useEffect(() => {
    if (!auto || !board.current) return;
    const observer = new ResizeObserver(([{ contentRect }]) => {
      const { x, top, bottom } = autoFit.padding;
      const w = Math.max(1, contentRect.width - 2 * x);
      const h = Math.max(1, contentRect.height - top - bottom);
      setArea(old => old?.w === w && old.h === h ? old : { w, h });
    });
    observer.observe(board.current);
    return () => observer.disconnect();
  }, [auto, board]);
  const geometry = auto ? JSON.stringify(cards.map(({ entry: { item, dependencyIds }, height }) =>
    ({ id: item.id, height, parent: item.parentId, dependencies: dependencyIds }))) : '';
  useEffect(() => {
    if (!geometry) { setDrawing(undefined); return; }
    if (!area) return;
    let cancelled = false;
    void import('./layered').then(({ layered }) => layered(JSON.parse(geometry), area.w / area.h)).then(result => {
      if (!cancelled) setDrawing(result);
    }).catch(() => {
      if (!cancelled) { setAuto(false); setFailed(true); }
    });
    return () => { cancelled = true; };
  }, [geometry, area]);
  const arranged = auto ? drawing : undefined;
  const titles = useMemo(() => new Map(entries.map(({ item }) => [item.id, item.title])), [entries]);
  const nodes: CardNode[] = cards.map(({ entry, position, height }) => ({
    id: entry.item.id, type: 'card', data: { ...entry, ...actions, titles },
    // Controlled nodes need measured dimensions to retain their handle bounds
    // when a drag replaces the node objects on each pointer move.
    width, height, measured: { width, height },
    position: drag?.id === entry.item.id ? drag.position : arranged?.get(entry.item.id) ?? position,
    dragging: drag?.id === entry.item.id,
    zIndex: drag?.id === entry.item.id ? 1 : 0,
  }));
  const visible = new Map(nodes.map(node => [node.id, node]));
  const edges: Edge[] = [];
  for (const to of nodes) {
    const { id, data: { item, dependencyIds } } = to;
    if (item.parentId) edges.push({
      id: `parent:${id}`, source: item.parentId, target: id, ...anchors(visible.get(item.parentId)!, to),
      ariaLabel: `${titles.get(item.parentId)} is parent of ${item.title}`, type: 'parent',
    });
    for (const source of dependencyIds ?? []) {
      const from = visible.get(source);
      if (!from) continue;
      edges.push({
        id: `dependency:${source}:${id}`, source, target: id, ...anchors(from, to),
        type: 'dependency', className: 'dependency', ariaLabel: `${item.title} waits for ${from.data.item.title}`,
        markerEnd: { type: MarkerType.ArrowClosed, color: 'var(--dependency)', width: 16, height: 16 },
      });
    }
  }

  if (auto && !drawing) return <div className="empty" role="status">Arranging tasks…</div>;
  // Start at a readable scale on phones. Fit to view still shows every card.
  const nearby = nodes.filter(({ position }) =>
    Math.abs(position.x - cards[0].position.x) < 40 && Math.abs(position.y - cards[0].position.y) <= 340);
  const initial = auto ? autoFit : compact ? { ...fit, nodes: focusId ? [{ id: focusId }] : nearby, minZoom: 0.9 } : fit;
  return (
    <ReactFlow<CardNode> key={auto ? 'auto' : 'manual'} nodes={nodes} edges={edges} nodeTypes={nodeTypes} fitView fitViewOptions={initial}
      onInit={flow => {
        jump.current = id => {
          const node = flow.getNode(id);
          if (node) void flow.setCenter(node.position.x + width / 2, node.position.y + node.height! / 2, { zoom: 1 });
        };
      }}
      nodesDraggable={!auto && !actions.busy} nodesFocusable={false} nodesConnectable={!actions.busy}
      edgeTypes={edgeTypes} connectOnClick={false}
      onMoveStart={() => setGesturing(true)} onMoveEnd={() => setGesturing(false)}
      onConnectStart={() => setGesturing(true)} onConnectEnd={() => setGesturing(false)}
      connectionLineStyle={{ stroke: 'var(--dependency)', strokeWidth: 2, strokeDasharray: '6 4' }}
      isValidConnection={({ source, target, sourceHandle, targetHandle }) =>
        !actions.busy && sourceHandle === 'prerequisite' && targetHandle === 'waits' &&
        source !== target && !visible.get(target)?.data.dependencyIds?.includes(source)}
      onConnect={({ source, target }) => {
        const task = visible.get(target)?.data;
        if (task && !actions.busy) void actions.save([prerequisite('add-dependency', task, source)]);
      }}
      onEdgeClick={(_, edge) => {
        if (edge.type === 'dependency' && !actions.busy) actions.open(edge.target);
      }}
      elementsSelectable={false} deleteKeyCode={null} minZoom={auto ? 0.01 : 0.1} maxZoom={2}
      proOptions={{ hideAttribution: true }}
      onNodeDragStart={() => setGesturing(true)}
      onNodeDrag={(_, { id, position }) => setDrag({ id, position })}
      onNodeDragStop={async (_, { data, position }) => {
        setGesturing(false);
        await actions.save([update(data.placement, { position })]);
        setDrag(undefined);
      }}>
      <Background gap={20} size={1} color="var(--dots)" />
      <Zoom drawing={arranged} auto={auto} toggle={toggle} failed={failed} />
    </ReactFlow>
  );
}
