import { displayStage } from '../core/parent-progress';
import {
  Background, BaseEdge, getBezierPath, Handle, MarkerType, Position as Side, ReactFlow,
  useReactFlow, useUpdateNodeInternals, useViewport, type Edge, type EdgeProps, type Node, type NodeProps,
} from '@xyflow/react';
import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { Position, SpaceView } from '../core/planning.js';
import type { FixtureCommand } from '../server/commands.js';
import { prerequisite, promoteRow, update, uuid } from './api';
import { expandedHeight, layout, width } from './layout';
import { stageHeadings, type StageHeading } from './headings';
import { accommodate, boundary, frames } from './groups';
import { useAttention } from './attention';
import { Icon } from './icons';

type Entry = SpaceView['entries'][number];
type Actions = {
  busy: boolean;
  open: (id: string) => void;
  visit: (id: string) => void;
  editRow: (id: string, rowId?: string) => void;
  save: (commands: FixtureCommand[]) => Promise<boolean>;
};
type CardNode = Node<Entry & Actions & { titles: Map<string, string>; group?: number; heading?: StageHeading; autoFolded?: boolean; expand?: () => void; focused?: boolean }, 'card'>;

export const cardStates = ['idea', 'planned', 'working', 'review', 'blocked', 'verified'] as const;
type CardState = typeof cardStates[number];
export type StateFilter = readonly CardState[];

export function cardState(entry: Entry): CardState {
  if (entry.item.kind === 'idea') return 'idea';
  const stage = displayStage(entry);
  return stage ? stageState[stage] : 'planned';
}

const stageState: Record<NonNullable<Entry['updates']>[number]['stage'], CardState> = {
  Working: 'working',
  Review: 'review',
  Blocked: 'blocked',
  Verified: 'verified',
};

const fit = { padding: 32, maxZoom: 1.12 };
const autoFit = { padding: { x: 16, top: 38, bottom: 76 }, maxZoom: 1 };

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
            {!row.promoted && <button aria-label="Promote to child task" title="Promote to child task" disabled={busy}
              onClick={() => save([promoteRow(placement.spaceId, row)])}><Icon name="promote" /></button>}
          </div>;
        })}
      </div>
      <button disabled={busy} onClick={() => editRow(item.id)}><Icon name="add" />Add subtask</button>
    </div>
  );
}

function Card({ data, id, height, width: cardWidth }: NodeProps<CardNode>) {
  const refreshHandles = useUpdateNodeInternals();
  useEffect(() => { refreshHandles(id); }, [refreshHandles, id, height, cardWidth, data.item.kind, data.group]);
  const { item, placement, open, save, busy, rows = [] } = data;
  const { bookmarked } = placement;
  const folded = !data.focused && (placement.folded || !!data.autoFolded);
  const progress = data.childrenProgress;
  const count = progress && `${progress.verified}/${progress.total} verified`;
  const latest = data.updates?.[0] ?? (progress?.inherited && {
    stage: progress.inherited, agent: 'Children', note: count,
  });
  const checklist = rows.filter(row => !row.promoted);
  const done = checklist.filter(row => row.completed).length;
  const allChecked = checklist.length > 0 && done === checklist.length;
  const needs = data.dependencyIds?.length ?? 0;
  const state = cardState(data);
  const bookmark = bookmarked ? 'Remove bookmark' : 'Bookmark';
  const foldLabel = folded ? 'Unfold' : 'Fold';
  const prereqNames = data.dependencyIds?.map(depId => data.titles.get(depId) ?? depId).join(', ');
  const summaryParts = [
    item.title,
    latest ? `${latest.stage} (${latest.agent})` : item.kind === 'idea' ? 'Idea' : 'Task',
  ];
  if (count) summaryParts.push(count);
  if (checklist.length) summaryParts.push(`${done} of ${checklist.length} subtasks checked`);
  if (needs > 0) summaryParts.push(`${needs} ${needs === 1 ? 'prerequisite' : 'prerequisites'}`);
  const cardLabel = summaryParts.join(' · ');
  const showProgress = !data.group && checklist.length > 0 && (!folded || (!latest && !progress));
  const showNeeds = needs > 0 && (!folded || (!latest && rows.length === 0));
  return (
    <article className={`card${data.group ? ' nest' : ''} state-${state} ${item.kind}${folded ? ' folded' : ''}`} data-state={state} aria-label={cardLabel}>
      {data.heading && <div className="stage-heading" role="heading" aria-level={3}
        style={{ left: data.heading.offset - 1, width: data.heading.span, '--band-height': data.heading.height + 'px', fontSize: `min(var(--stage-size, 14px), ${data.heading.clearance / 2.35}px)` } as React.CSSProperties}>
        {data.heading.label} <span>{data.heading.count}</span>
      </div>}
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
      <button id={'card-' + item.id} className="content" disabled={busy} onClick={() => open(item.id)}
        title={latest ? `${item.title}\n${latest.stage} · ${latest.agent}: ${latest.note}` : item.title}>
        {!folded && !data.group && <code>{item.id}</code>}
        <strong>{item.title}</strong>
        {!folded && item.kind === 'idea' && item.description?.context &&
          <span className="idea-note">{item.description.context}</span>}
        <span className="chips">
          {progress && <span className="chip progress child-progress" title={count}>
            {count}
          </span>}
          {showProgress && <span className={`chip progress${allChecked ? ' all-checked' : ''}`}
            title={`${done} of ${checklist.length} subtasks checked (checklist)`}>
            {done}/{checklist.length}{!folded && !latest ? ' checked' : <span className="sr-only"> subtasks checked</span>}
          </span>}
          {showNeeds && <span className="chip needs"
            title={prereqNames ? `Waits for: ${prereqNames}` : `${needs} ${needs === 1 ? 'prerequisite' : 'prerequisites'}`}>
            {!folded && !latest ? `${needs} ${needs === 1 ? 'prereq' : 'prereqs'}` :
              <><span aria-hidden="true">↳</span>{needs}<span className="sr-only"> {needs === 1 ? 'prerequisite' : 'prerequisites'}</span></>}
          </span>}
          {latest && <span className={'chip report ' + latest.stage} title={`${latest.stage} · ${latest.agent}: ${latest.note}`}>
            <span className="chip-text">{latest.stage}{!folded && !progress?.inherited && ' · ' + latest.agent}</span>
          </span>}
          {!latest && !folded && <span className="chip kind"><Icon name={item.kind} />{item.kind}</span>}
        </span>
      </button>
      {!folded && item.kind === 'task' && (!data.group || rows.length > 0) && <Subtasks {...data} />}
      <div className="card-actions nodrag">
        {data.group && !rows.length && <button title="Add subtask" aria-label="Add subtask" disabled={busy} onClick={() => data.editRow(id)}><Icon name="add" /></button>}
        <button disabled={busy} aria-label={bookmark} title={bookmark} aria-pressed={bookmarked}
          onClick={() => save([update(placement, { bookmarked: !bookmarked })])}><Icon name="bookmark" /></button>
        {!data.focused && <button disabled={busy} aria-label={foldLabel} title={foldLabel} aria-expanded={!folded}
          onClick={() => data.autoFolded ? data.expand?.() : save([update(placement, { folded: !folded })])}><Icon name={folded ? 'unfold' : 'fold'} /></button>}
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
  const dx = to.position.x + to.width! / 2 - from.position.x - from.width! / 2;
  const dy = to.position.y + to.height! / 2 - from.position.y - from.height! / 2;
  const gapY = Math.abs(dy) - (from.height! + to.height!) / 2;
  const gapX = Math.abs(dx) - (from.width! + to.width!) / 2;
  if (gapX >= 0 && (gapY < 0 || gapX > gapY + width / 2)) {
    return dx > 0 ? { sourceHandle: 'prerequisite', targetHandle: 'waits' }
      : { sourceHandle: 'left', targetHandle: 'right' };
  }
  return dy >= 0 ? { sourceHandle: 'children', targetHandle: 'parent' }
    : { sourceHandle: 'up', targetHandle: 'below' };
}

function Zoom({ onWidth, readFromTop, temporary, related, clearRelated, arrange, undo, busy, failed, refit }: {
  onWidth: (width: number) => void; related?: string; clearRelated: () => void;
  readFromTop: boolean; temporary: boolean; arrange: (zoom: number) => void; undo?: () => void; busy: boolean; failed: boolean; refit: number;
}) {
  const { zoom } = useViewport();
  const { zoomIn, zoomOut, fitView, getViewport, setViewport, getNodes, getNodesBounds } = useReactFlow();
  const controls = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const flow = controls.current?.closest<HTMLElement>('.react-flow');
    // Boost distant headings, capped at 1.6 times the card title size.
    flow?.style.setProperty('--stage-size', Math.min(24, Math.max(14, 7 / zoom)) + 'px');
  }, [zoom]);
  useEffect(() => {
    const flow = controls.current?.closest<HTMLElement>('.react-flow');
    if (!flow || related) return;
    let timer: number;
    const measure = () => {
      clearTimeout(timer);
      timer = window.setTimeout(() => {
        const available = (flow.clientWidth - 2 * autoFit.padding.x) / zoom;
        onWidth(Math.max(width, Math.floor(available / 20) * 20));
      }, 180);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(flow);
    measure();
    return () => { observer.disconnect(); clearTimeout(timer); };
  }, [zoom, related, onWidth]);
  const previous = useRef<ReturnType<typeof getViewport> | null>(null);
  useEffect(() => {
    if (related) {
      previous.current ??= getViewport();
      const frame = requestAnimationFrame(() => void fitView(autoFit));
      return () => cancelAnimationFrame(frame);
    }
    if (previous.current) {
      void setViewport(previous.current);
      previous.current = null;
    }
  }, [related, getViewport, setViewport, fitView]);
  const [fitted, setFitted] = useState(0);
  const [initialTop] = useState(readFromTop);
  useEffect(() => {
    if (!refit && !initialTop) return;
    const frame = requestAnimationFrame(() => {
      const flow = controls.current?.closest<HTMLElement>('.react-flow');
      if (!flow) return;
      const bounds = getNodesBounds(getNodes());
      const { x, top, bottom } = autoFit.padding;
      const scale = Math.min(1, (flow.clientWidth - 2 * x) / bounds.width);
      const tall = bounds.height * scale > flow.clientHeight - top - bottom;
      const fitted = tall && (initialTop || getNodes().length > 5) ? setViewport({
        x: (flow.clientWidth - bounds.width * scale) / 2 - bounds.x * scale,
        y: Math.max(top, 54 * scale) - bounds.y * scale, zoom: scale,
      }) : fitView(autoFit);
      void fitted.then(() => setFitted(refit));
    });
    return () => cancelAnimationFrame(frame);
  }, [refit, initialTop, fitView, getNodes, getNodesBounds, setViewport]);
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
      <button aria-label="Zoom out" title="Zoom out" onClick={() => zoomOut()}><Icon name="minus" /></button>
      <output>{Math.round(zoom * 100)}%</output>
      <button aria-label="Zoom in" title="Zoom in" onClick={() => zoomIn()}><Icon name="add" /></button>
      {related ? <button className="arrange" onClick={clearRelated}>Back to graph</button> :
      <button className="arrange"  disabled={busy || fitted !== refit} onClick={() => arrange(getViewport().zoom)}
        title={temporary ? 'Fit matching cards without saving positions' : 'Arrange visible cards to fit this window and save their positions'}>
        {failed ? 'Retry layout' : 'Auto layout'}
      </button>}
      {!related && undo && <button aria-label="Undo layout" title="Undo layout" disabled={busy || fitted !== refit} onClick={undo}>↶</button>}
      <button aria-label="Fit to view" title="Fit to view" onClick={() => fitView(refit ? autoFit : fit)}><Icon name="fit" /></button>
    </div>
  );
}

export function Canvas({ cue, related, clearRelated, board, entries, filter, focusId, jump, setGesturing, ...actions }: Actions & {
  related?: string; clearRelated: () => void;
  board: RefObject<HTMLDivElement | null>;
  cue?: string | null;
  entries: Entry[];
  filter: StateFilter;
  focusId?: string;
  jump: RefObject<((id: string) => void) | null>;
  setGesturing: (active: boolean) => void;
}) {
  const [hover, setHover] = useState<{ id: string; x: number; y: number }>();
  const [drag, setDrag] = useState<{ id: string; position: Position }>();
  const [compact] = useState(() => matchMedia('(max-width: 680px)').matches);
  const alignPreview = useRef<(points: Map<string, Position>) => void>(() => {});
  const focusCard = useRef<((id: string, reduced: boolean) => void) | null>(null);
  useAttention(entries, cue, board, focusCard);
  // Only fold verified leaves present on entry. Keep saved placements intact.
  const [initiallyFolded, setInitiallyFolded] = useState(() => new Set(entries
    .filter(e => cardState(e) === 'verified' && !e.placement.folded && !e.rows?.some(r => r.childId))
    .map(e => e.item.id)));
  const autoFold = (e: Entry) => initiallyFolded.has(e.item.id) && cardState(e) === 'verified'
    && !e.placement.folded && !e.rows?.some(r => r.childId);
  const allCards = useMemo(() => accommodate(layout(entries, compact).map(c =>
    autoFold(c.entry) ? { ...c, height: 52 } : c), compact), [entries, compact, initiallyFolded]);
  const active = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const [worldWidth, setWorldWidth] = useState(0);
  const [responsive, setResponsive] = useState(false);
  const [refit, setRefit] = useState(0);
  type Arrangement = Extract<FixtureCommand, { action: 'arrange' }>;
  const [undo, setUndo] = useState<Arrangement>();
  const spaceId = entries[0].placement.spaceId;
  const canUndo = undo && undo.moves.every(m => entries.some(e =>
    e.item.id === m.itemId && e.placement.revision === m.revision));
  async function arrange(zoom: number) {
    const element = board.current?.querySelector<HTMLElement>('.react-flow');
    if (!element || pending || actions.busy) return;
    setPending(true);
    setFailed(false);
    setGesturing(true);
    try {
      const { x, top, bottom } = autoFit.padding;
      const { arrangeTree } = await import('./layered');
      const available = Math.max(width, (element.clientWidth - 2 * x) / zoom);
      setWorldWidth(available);
      const positions = await arrangeTree(cards, available, Math.max(1, element.clientHeight - top - bottom));
      if (!active.current || !board.current?.contains(element)) return;
      const moves: Arrangement['moves'] = [];
      const previous: Arrangement['moves'] = [];
      for (const { entry: { placement: p } } of cards) {
        const position = positions.get(p.itemId);
        if (!position) throw Error('Incomplete layout');
        if (p.position?.x === position.x && p.position.y === position.y) continue;
        const common = { itemId: p.itemId, folded: p.folded, bookmarked: p.bookmarked };
        moves.push({ ...common, revision: p.revision, position });
        previous.push({ ...common, revision: p.revision + 1, position: p.position });
      }
      if (moves.length) {
        const saved = await actions.save([{ action: 'arrange', operation: uuid(), spaceId, moves }]);
        if (!saved) return;
        setUndo({ action: 'arrange', operation: uuid(), spaceId, moves: previous });
      }
      setResponsive(true);
      setRefit(n => n + 1);
    } catch {
      setFailed(true);
    } finally {
      setPending(false);
      setGesturing(false);
    }
  }
  const titles = useMemo(() => new Map(entries.map(({ item }) => [item.id, item.title])), [entries]);
  const filtered = filter.length !== cardStates.length;
  const focus = related ? entries.find(e => e.item.id === related) : undefined;
  // Filter after resolving folds. A matching child can stand alone without its parent.
  const subset = useMemo(() => filtered && !focus
    ? allCards.filter(({ entry }) => filter.includes(cardState(entry))) : allCards,
    [allCards, filter, filtered, focus]);
  const [retry, setRetry] = useState(0);
  const [preview, setPreview] = useState<{ key: string; points?: Map<string, Position> }>();
  // Ignore polling updates that do not affect geometry, preserving manual zoom and pan.
  const key = (filtered || responsive) && !focus && subset.length ? JSON.stringify([retry, filter, subset.map(({ entry: e, height }) =>
    [e.item.id, e.item.parentId, e.dependencyIds, cardState(e), height, e.rows?.map(r => r.childId)])]) : '';
  useEffect(() => {
    if (!key || !board.current) {
      setPreview(undefined);
      return;
    }
    const { clientWidth, clientHeight } = board.current;
    const { x, top, bottom } = autoFit.padding;
    let cancelled = false;
    void import('./layered').then(({ arrangeTree }) =>
      arrangeTree(subset, worldWidth || Math.max(1, clientWidth - 2 * x), Math.max(1, clientHeight - top - bottom))
    ).then(points => {
      if (cancelled) return;
      if (preview?.key === key && preview.points && !drag) alignPreview.current(points);
      setPreview({ key, points });
    }).catch(() => {
      if (!cancelled) setPreview({ key });
    });
    return () => { cancelled = true; };
  }, [key, board, worldWidth]);
  const points = preview?.key === key ? preview.points : undefined;
  const cards = useMemo(() => points ? subset.map(c => ({
    ...c, position: points.get(c.entry.item.id) ?? c.position,
  })) : subset, [subset, points]);
  const { boxes, owner } = useMemo(() => frames(cards), [cards]);
  const matches = useMemo(() => {
    if (!focus) return cards;
    // Temporarily expand direct relatives, including children of a folded card.
    // Keep real placements for edits such as bookmarking while focused.
    const included = new Set([focus.item.parentId, ...focus.dependencyIds ?? []]);
    const neighbors = entries.filter(e => e !== focus && filter.includes(cardState(e)) &&
      (included.has(e.item.id) || e.item.parentId === related || e.dependencyIds?.includes(focus.item.id)));
    const cols = compact ? 1 : Math.min(5, Math.ceil(Math.sqrt(neighbors.length + 1)));
    return [focus, ...neighbors].map((entry, i) => ({
      entry, height: expandedHeight(entry),
      position: { x: i % cols * 320, y: Math.floor(i / cols) * 350 },
    }));
  }, [cards, entries, filter, focus, related, compact]);
  const headings = focus ? new Map<string, StageHeading>() : stageHeadings(cards, boxes, owner);
  function shifted(id: string, position: Position, move = drag) {
    if (!move) return position;
    while (id !== move.id && owner.has(id)) id = owner.get(id)!;
    if (id !== move.id) return position;
    const origin = cards.find(c => c.entry.item.id === id)?.position;
    return origin ? { x: position.x + move.position.x - origin.x, y: position.y + move.position.y - origin.y } : position;
  }
  const nodes: CardNode[] = matches.map(({ entry, position, height }) => {
    const id = entry.item.id;
    const frame = focus ? undefined : boxes.get(id);
    const size = { width: frame?.width ?? width, height: frame?.height ?? height };
    let depth = 0;
    for (let at = id; owner.has(at); at = owner.get(at)!) depth++;
    return {
      id, className: id === related ? 'focus-root' : undefined, type: 'card', data: { ...entry, ...actions, titles, focused: !!focus, group: frame?.count,
        autoFolded: autoFold(entry), expand: () => setInitiallyFolded(ids => {
          const next = new Set(ids);
          next.delete(id);
          return next;
        }),
        rows: frame ? frame.rows : entry.rows, heading: headings.get(id) },
      ...size, measured: size, position: shifted(id, position), dragging: drag?.id === id,
      zIndex: depth + (drag?.id === id && !frame ? 100 : 0),
    };
  });
  const visible = new Map(nodes.map(node => [node.id, node]));
  const edges: Edge[] = [];
  for (const to of nodes) {
    const { id, data: { item, dependencyIds } } = to;
    const parent = item.parentId && visible.get(item.parentId);
    if (parent && (focus || !owner.has(id))) edges.push({
      id: `parent:${id}`, source: parent.id, target: id, ...anchors(parent, to),
      ariaLabel: `${parent.data.item.title} is parent of ${item.title}`, type: 'parent',
    });
    for (const source of dependencyIds ?? []) {
      const from = visible.get(source);
      if (!from) continue;
      const [a,b] = focus ? [source,id] : boundary(source, id, owner);
      const start = visible.get(a) ?? from;
      const end = visible.get(b) ?? to;
      edges.push({
        id: `dependency:${source}:${id}`, source: start.id, target: end.id, data: { task: id }, ...anchors(start, end),
        type: 'dependency', className: 'dependency', ariaLabel: `${item.title} waits for ${from.data.item.title}`,
        markerEnd: { type: MarkerType.ArrowClosed, color: 'var(--dependency)', width: 16, height: 16 },
      });
    }
  }


  if (!nodes.length) return <div className="empty" role="status">
    {filter.length ? 'No visible cards match the selected states.' : 'No states selected.'} Clear the filter to see all cards.
  </div>;

  const hovered = hover && edges.find(edge => edge.id === hover.id);
  // Start at a readable scale on phones. Fit to view still shows every card.
  const nearby = nodes.filter(({ position }) =>
    Math.abs(position.x - cards[0].position.x) < 40 && Math.abs(position.y - cards[0].position.y) <= 340);
  const widthFirst = nodes.length > 5 && (!compact || filtered);
  const initial = compact && !filtered ? { ...fit, nodes: focusId ? [{ id: focusId }] : nearby, minZoom: 0.9 } : filtered ? autoFit : fit;
  return (
    <ReactFlow<CardNode> key={filtered && points ? key : filter.join(',')} nodes={nodes} edges={edges} nodeTypes={nodeTypes} fitView={!widthFirst} fitViewOptions={initial}
      onInit={flow => {
        alignPreview.current = points => {
          const current = flow.getNodes();
          const viewport = flow.getViewport();
          const top = -viewport.y / viewport.zoom;
          const changed = current.some(n => points.get(n.id)?.x !== n.position.x);
          if (!changed) return;
          // Keep the first row in view when rows above it wrap differently.
          const anchor = current.filter(n => !owner.has(n.id) && points.has(n.id))
            .sort((a, b) => Math.abs(a.position.y - top) - Math.abs(b.position.y - top))[0];
          const delta = anchor ? anchor.position.y - points.get(anchor.id)!.y : 0;
          void flow.setViewport({ ...viewport, x: autoFit.padding.x,
            y: Math.min(Math.max(autoFit.padding.top, 54 * viewport.zoom), viewport.y + delta * viewport.zoom) });
        };
        focusCard.current = (id, reduced) => {
          void flow.fitView({ ...autoFit, nodes: [{ id }], duration: reduced ? 0 : 350 });
        };
        jump.current = id => {
          const node = flow.getNode(id);
          if (node) void flow.setCenter(node.position.x + node.width! / 2, node.position.y + node.height! / 2, { zoom: 1 });
        };
      }}
      snapToGrid snapGrid={[20, 20]}
      nodesDraggable={!focus && !filtered && !pending && !actions.busy} nodesFocusable={false} nodesConnectable={!focus && !actions.busy}
      edgeTypes={edgeTypes} connectOnClick={false}
      onMoveStart={() => { setHover(undefined); setGesturing(true); }} onMoveEnd={() => setGesturing(false)}
      onConnectStart={() => setGesturing(true)} onConnectEnd={() => setGesturing(false)}
      connectionLineStyle={{ stroke: 'var(--dependency)', strokeWidth: 2, strokeDasharray: '6 4' }}
      isValidConnection={({ source, target, sourceHandle, targetHandle }) =>
        !actions.busy && sourceHandle === 'prerequisite' && targetHandle === 'waits' &&
        source !== target && !visible.get(target)?.data.dependencyIds?.includes(source)}
      onConnect={({ source, target }) => {
        const task = visible.get(target)?.data;
        if (task && !actions.busy) void actions.save([prerequisite('add-dependency', task, source)]);
      }}
      onEdgeMouseEnter={(event, edge) => {
        if (!event.buttons) setHover({ id: edge.id, x: event.clientX, y: event.clientY });
      }}
      onEdgeMouseLeave={() => setHover(undefined)}
      onEdgeClick={(_, edge) => {
        setHover(undefined);
        if (edge.type === 'dependency' && !actions.busy) actions.open(String(edge.data?.task ?? edge.target));
      }}
      elementsSelectable={false} deleteKeyCode={null} minZoom={0.01} maxZoom={2}
      proOptions={{ hideAttribution: true }}
      onNodeDragStart={() => setGesturing(true)}
      onNodeDrag={(_, { id, position }) => setDrag({ id, position })}
      onNodeDragStop={async (_, { data, position }) => {
        setGesturing(false);
        const id = data.item.id;
        // A dragged child of a transient frame needs the other positions
        // committed too, otherwise the next projection would undo its move.
        const parent = owner.get(id);
        const anchor = parent && cards.some(c => owner.get(c.entry.item.id) === parent &&
          !c.entry.placement.position);
        if (responsive || boxes.has(id) || anchor) {
          const moves = cards.flatMap(c => {
            const point = shifted(c.entry.item.id, c.position, { id, position });
            if (!responsive && point === c.position && !(anchor &&
              (c.entry.item.id === parent || owner.get(c.entry.item.id) === parent))) return [];
            const { itemId, revision, folded, bookmarked } = c.entry.placement;
            return [{ itemId, revision, folded, bookmarked, position: point }];
          });
          if (await actions.save([{ action: 'arrange', operation: uuid(), spaceId, moves }])) setResponsive(false);
        } else await actions.save([update(data.placement, { position })]);
        setDrag(undefined);
      }}>
      {hover && hovered && (
        <div role="tooltip" className="edge-tip" style={{
          left: `clamp(8px, ${hover.x - 140}px, 100vw - 288px)`,
          ...(hover.y < window.innerHeight / 2
            ? { top: hover.y + 14 } : { bottom: window.innerHeight - hover.y + 14 }),
        }}>
          <strong>{hovered.type === 'dependency' ? 'Prerequisite' : 'Parent and child'}</strong>
          {hovered.ariaLabel}
          {hovered.type === 'dependency' && <small>Click to open the waiting task</small>}
        </div>
      )}
      <Background gap={20} size={1} color="var(--dots)" />
      <Zoom onWidth={setWorldWidth} readFromTop={widthFirst} related={focus?.item.id} clearRelated={clearRelated} arrange={filtered ? () => setRetry(n => n + 1) : arrange}
        refit={filtered ? 0 : refit} busy={!!key && preview?.key !== key || pending || actions.busy}
        failed={filtered ? preview?.key === key && !points : failed} temporary={filtered}
        undo={!filtered && canUndo && undo ? async () => {
          if (!await actions.save([undo])) return;
          setResponsive(false);
          setUndo(undefined);
          setRefit(n => n + 1);
        } : undefined} />
    </ReactFlow>
  );
}
