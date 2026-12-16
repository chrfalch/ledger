import { Background, ReactFlow, useReactFlow, useViewport, type Node, type NodeProps } from '@xyflow/react';
import { useMemo, useState, type RefObject } from 'react';
import type { Layout, Placement, Position, SpaceView } from '../core/planning.js';
import { Icon } from './icons';

type Entry = SpaceView['entries'][number];
type Actions = {
  busy: boolean;
  open: (id: string) => void;
  change: (placement: Placement, changes: Partial<Layout>) => Promise<void>;
};
type CardNode = Node<Entry & Actions, 'card'>;

const width = 264;
const height = 132;
const fit = { padding: 0.2, maxZoom: 1.12 };

// Reserve room for an expanded card even when folded. Only a deliberate drag
// writes coordinates. Filling gaps here must never modify a stored layout.
function positions(entries: Entry[], compact: boolean) {
  const reserved = entries.flatMap(({ placement }) => placement.position ?? []);
  const columns = compact ? 1 : Math.min(3, Math.ceil(Math.sqrt(entries.length)));
  let slot = 0;
  return entries.map(({ placement }, index) => {
    if (placement.position) return placement.position;
    slot = Math.max(slot, index);
    while (true) {
      const x = slot % columns * (width + 40);
      const y = Math.floor(slot++ / columns) * (height + 40);
      if (!reserved.some(p => Math.abs(p.x - x) < width + 12 && Math.abs(p.y - y) < height + 12)) {
        return { x, y };
      }
    }
  });
}

function Card({ data: { item, placement, open, change, busy } }: NodeProps<CardNode>) {
  const { folded, bookmarked } = placement;
  const bookmark = bookmarked ? 'Remove bookmark' : 'Bookmark';
  return (
    <article className={`card ${item.kind} ${folded ? 'folded' : ''}`}>
      <button className="content" disabled={busy} onClick={() => open(item.id)} title={item.title}>
        <span className="kind"><Icon name={item.kind} />{!folded && item.kind}</span>
        <strong>{item.title}</strong>
        {!folded && <code>{item.id}</code>}
      </button>
      <div className="card-actions nodrag">
        <button disabled={busy} aria-label={bookmark} title={bookmark} aria-pressed={bookmarked}
          onClick={() => change(placement, { bookmarked: !bookmarked })}><Icon name="bookmark" /></button>
        <button disabled={busy} title={folded ? 'Unfold' : 'Fold'} aria-expanded={!folded}
          onClick={() => change(placement, { folded: !folded })}><Icon name={folded ? 'unfold' : 'fold'} /></button>
      </div>
    </article>
  );
}

const nodeTypes = { card: Card };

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

export function Canvas({ entries, focusId, jump, ...actions }: Actions & {
  entries: Entry[];
  focusId?: string;
  jump: RefObject<((id: string) => void) | null>;
}) {
  const [drag, setDrag] = useState<{ id: string; position: Position }>();
  const [compact] = useState(() => matchMedia('(max-width: 680px)').matches);
  const layout = useMemo(() => positions(entries, compact), [entries, compact]);
  const nodes: CardNode[] = entries.map((entry, i) => ({
    id: entry.item.id, type: 'card', data: { ...entry, ...actions },
    width, height: entry.placement.folded ? 52 : height,
    position: drag?.id === entry.item.id ? drag.position : layout[i],
    zIndex: drag?.id === entry.item.id ? 1 : 0,
  }));

  // Start at a readable scale on phones. Fit to view still shows every card.
  const nearby = nodes.filter(({ position }) =>
    Math.abs(position.x - layout[0].x) < 40 && Math.abs(position.y - layout[0].y) <= 2 * (height + 40));
  const initial = compact ? { ...fit, nodes: focusId ? [{ id: focusId }] : nearby, minZoom: 0.9 } : fit;
  return (
    <ReactFlow<CardNode> nodes={nodes} nodeTypes={nodeTypes} fitView fitViewOptions={initial}
      onInit={flow => {
        jump.current = id => {
          const node = flow.getNode(id);
          if (node) void flow.setCenter(node.position.x + width / 2, node.position.y + node.height! / 2, { zoom: 1 });
        };
      }}
      nodesDraggable={!actions.busy} nodesFocusable={false} nodesConnectable={false}
      elementsSelectable={false} deleteKeyCode={null} minZoom={0.1} maxZoom={2}
      proOptions={{ hideAttribution: true }}
      onNodeDrag={(_, { id, position }) => setDrag({ id, position })}
      onNodeDragStop={async (_, { data, position }) => {
        await actions.change(data.placement, { position });
        setDrag(undefined);
      }}>
      <Background gap={20} size={1} color="var(--dots)" />
      <Zoom />
    </ReactFlow>
  );
}
