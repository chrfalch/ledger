import {
  Background, BaseEdge, getSmoothStepPath, Handle, MarkerType, Position as Side, ReactFlow,
  useReactFlow, useViewport, type Edge, type EdgeProps, type Node, type NodeProps,
} from '@xyflow/react';
import { useMemo, useState, type RefObject } from 'react';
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

function Card({ data }: NodeProps<CardNode>) {
  const { item, placement, open, save, busy, rows = [] } = data;
  const { folded, bookmarked } = placement;
  const bookmark = bookmarked ? 'Remove bookmark' : 'Bookmark';
  return (
    <article className={`card ${item.kind} ${folded ? 'folded' : ''}`}>
      <Handle id="parent" type="target" position={Side.Top} isConnectable={false} />
      <Handle id="children" type="source" position={Side.Bottom} isConnectable={false} />
      {item.kind === 'task' && <>
        <Handle id="waits" className="port" type="target" position={Side.Left} isConnectableStart={false}
          title="Drop a prerequisite here" />
        <Handle id="prerequisite" className="port" type="source" position={Side.Right} isConnectableEnd={false}
          title="Drag to the left port of a task that waits for this one">→</Handle>
      </>}
      <button id={'card-' + item.id} className="content" disabled={busy} onClick={() => open(item.id)} title={item.title}>
        <span className="kind"><Icon name={item.kind} />{!folded && item.kind}
          {!folded && item.completed && ' · Done'}
          {rows.length > 0 && <span className="progress" title="Subtasks completed">
            {rows.filter(row => row.completed).length}/{rows.length}
          </span>}
        </span>
        <strong>{item.title}</strong>
        {!folded && <code>{item.id}</code>}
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

function DependencyEdge(props: EdgeProps<Edge<{ above: number }>>) {
  // Route backwards connections above the cards instead of through their titles.
  const [path] = getSmoothStepPath({
    ...props, offset: 14, centerY: props.sourceX >= props.targetX ? props.data?.above : undefined,
  });
  return <BaseEdge path={path} markerEnd={props.markerEnd} />;
}

const edgeTypes = { dependency: DependencyEdge };

function Zoom() {
  const { zoom } = useViewport();
  const { zoomIn, zoomOut, fitView } = useReactFlow();
  return (
    <div className="zoom" role="group" aria-label="Canvas zoom">
      <button title="Zoom out" onClick={() => zoomOut()}><Icon name="minus" /></button>
      <output>{Math.round(zoom * 100)}%</output>
      <button title="Zoom in" onClick={() => zoomIn()}><Icon name="add" /></button>
      <button title="Fit to view" onClick={() => fitView(fit)}><Icon name="fit" /></button>
    </div>
  );
}

export function Canvas({ entries, focusId, jump, setGesturing, ...actions }: Actions & {
  entries: Entry[];
  focusId?: string;
  jump: RefObject<((id: string) => void) | null>;
  setGesturing: (active: boolean) => void;
}) {
  const [drag, setDrag] = useState<{ id: string; position: Position }>();
  const [compact] = useState(() => matchMedia('(max-width: 680px)').matches);
  const cards = useMemo(() => layout(entries, compact), [entries, compact]);
  const titles = useMemo(() => new Map(entries.map(({ item }) => [item.id, item.title])), [entries]);
  const nodes: CardNode[] = cards.map(({ entry, position, height }) => ({
    id: entry.item.id, type: 'card', data: { ...entry, ...actions, titles },
    width, height,
    position: drag?.id === entry.item.id ? drag.position : position,
    zIndex: drag?.id === entry.item.id ? 1 : 0,
  }));
  const visible = new Map(nodes.map(node => [node.id, node]));
  const edges: Edge[] = [];
  for (const { id, data: { item, dependencyIds }, position } of nodes) {
    if (item.parentId) edges.push({
      id: `parent:${id}`, source: item.parentId, target: id, sourceHandle: 'children', targetHandle: 'parent',
      ariaLabel: `${titles.get(item.parentId)} is parent of ${item.title}`, type: 'smoothstep',
    });
    for (const source of dependencyIds ?? []) {
      const from = visible.get(source);
      if (!from) continue;
      edges.push({
        id: `dependency:${source}:${id}`, source, target: id, sourceHandle: 'prerequisite', targetHandle: 'waits',
        type: 'dependency', className: 'dependency', ariaLabel: `${item.title} waits for ${from.data.item.title}`,
        data: { above: Math.min(from.position.y, position.y) - 20 },
        markerEnd: { type: MarkerType.ArrowClosed, color: 'var(--dependency)', width: 16, height: 16 },
      });
    }
  }

  // Start at a readable scale on phones. Fit to view still shows every card.
  const nearby = nodes.filter(({ position }) =>
    Math.abs(position.x - cards[0].position.x) < 40 && Math.abs(position.y - cards[0].position.y) <= 340);
  const initial = compact ? { ...fit, nodes: focusId ? [{ id: focusId }] : nearby, minZoom: 0.9 } : fit;
  return (
    <ReactFlow<CardNode> nodes={nodes} edges={edges} nodeTypes={nodeTypes} fitView fitViewOptions={initial}
      onInit={flow => {
        jump.current = id => {
          const node = flow.getNode(id);
          if (node) void flow.setCenter(node.position.x + width / 2, node.position.y + node.height! / 2, { zoom: 1 });
        };
      }}
      nodesDraggable={!actions.busy} nodesFocusable={false} nodesConnectable={!actions.busy}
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
      elementsSelectable={false} deleteKeyCode={null} minZoom={0.1} maxZoom={2}
      proOptions={{ hideAttribution: true }}
      onNodeDragStart={() => setGesturing(true)}
      onNodeDrag={(_, { id, position }) => setDrag({ id, position })}
      onNodeDragStop={async (_, { data, position }) => {
        setGesturing(false);
        await actions.save([update(data.placement, { position })]);
        setDrag(undefined);
      }}>
      <Background gap={20} size={1} color="var(--dots)" />
      <Zoom />
    </ReactFlow>
  );
}
