import { deliveryNote, stateLabel } from './delivery';
import { PullRequest, pullGraph, type PullNode } from './PullRequests';
import { ChangeBadge, PullLink, useChanges } from './Changes';
import { useAgentSelection } from './AgentSelection';
import { displayStage, usesChildProgress } from '../core/parent-progress';
import {
  Background, BaseEdge, getBezierPath, Handle, MarkerType, Position as Side, ReactFlow,
  useReactFlow, useUpdateNodeInternals, useViewport, type Viewport, type Edge, type EdgeProps, type Node, type NodeProps,
} from '@xyflow/react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { cardStates, type FilterLayout } from '../core/preferences.js';
import type { Position, SpaceView } from '../core/planning.js';
import type { FixtureCommand } from '../server/commands.js';
import { promoteRow, update, uuid } from './api';
import { expandedHeight, layout, width } from './layout';
import { flowLayout, flowSummary, pullSize } from './flow';
import { stageHeadings, type StageHeading } from './headings';
import { accommodate, anchorCards, boundary, frames, type CardBox } from './groups';
import { useAttention, usePlacementMotion } from './attention';
import { Icon } from './icons';

type Entry = SpaceView['entries'][number];
type Actions = {
  busy: boolean;
  open: (id: string) => void;
  visit: (id: string) => void;
  editRow: (id: string, rowId?: string) => void;
  save: (commands: FixtureCommand[]) => Promise<boolean>;
};
type CardNode = Node<Entry & Actions & { titles: Map<string, string>; flow?: boolean; group?: number; hiddenChildren?: { count: number; tooltip: string }; heading?: StageHeading; autoFolded?: boolean; expand?: () => void; focused?: boolean }, 'card'>;

export { cardStates };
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
  Waiting: 'waiting',
  Blocked: 'blocked',
  Deferred: 'deferred',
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
            {link && <a href={link} target="_blank" rel="noreferrer" title={link} aria-label={`Link for ${title}`}><PullLink url={link} icon fallback={<Icon name="link" />} /></a>}
            {!row.promoted && <button aria-label="Promote to child task" title="Promote to child task" disabled={busy}
              onClick={() => save([promoteRow(placement.spaceId, row)])}><Icon name="promote" /></button>}
          </div>;
        })}
      </div>
      <button disabled={busy} onClick={() => editRow(item.id)}><Icon name="add" />Add subtask</button>
    </div>
  );
}

function Card({ positionAbsoluteX, data, id, height, width: cardWidth }: NodeProps<CardNode>) {
  const refreshHandles = useUpdateNodeInternals();
  useEffect(() => { refreshHandles(id); }, [refreshHandles, id, height, cardWidth, data.item.kind, data.group]);
  const { item, placement, open, save, busy, rows = [] } = data;
  const { bookmarked } = placement;
  const folded = !data.focused && (placement.folded || !!data.autoFolded);
  const summary = data.flow && !folded && !data.group && flowSummary(data);
  const progress = data.childrenProgress;
  const count = progress && (data.flow && data.group
    ? `${progress.verified} of ${progress.total} verified`
    : `${progress.verified}/${progress.total} verified`);
  const stage = displayStage(data);
  const label = stateLabel(data);
  const report = data.updates?.[0];
  const derived = usesChildProgress(data) || stage !== report?.stage || label !== stage;
  const latest = stage && (derived
    ? { stage, agent: usesChildProgress(data) ? 'Children' : 'PR', note: deliveryNote(data) || count }
    : report);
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
    latest ? `${label} (${latest.agent})` : item.kind === 'idea' ? 'Idea' : 'Task',
  ];
  if (count) summaryParts.push(count);
  if (data.hiddenChildren) summaryParts.push(data.hiddenChildren.tooltip);
  if (checklist.length) summaryParts.push(`${done} of ${checklist.length} subtasks checked`);
  if (needs > 0) summaryParts.push(`${needs} ${needs === 1 ? 'prerequisite' : 'prerequisites'}`);
  const { agentSelected, toggle, multiple } = useAgentSelection(item.id);
  if (agentSelected) summaryParts.push('Selected for agent');
  const affected = useChanges().marked.get(item.id);
  const changed = folded ? affected?.length : Number(affected?.includes(item.id) ?? false);
  if (changed) summaryParts.push(changed === 1 ? '1 changed task' : changed + ' changed tasks');
  const cardLabel = summaryParts.join(' · ');
  const showProgress = !data.group && checklist.length > 0 && (!folded || (!latest && !progress));
  const showNeeds = needs > 0 && (!folded || (!latest && rows.length === 0));
  return (
    <article data-flow={data.flow || undefined} data-agent-selected={agentSelected || undefined} className={`card${data.group ? ' nest' : ''} state-${state} ${item.kind}${folded ? ' folded' : ''}`} data-state={state} aria-label={cardLabel}>
      {!!changed && <ChangeBadge space={placement.spaceId} tasks={folded ? affected! : [item.id]}
        titles={data.titles} />}
      {data.heading && <div className="stage-heading" role="heading" aria-level={3}
        style={{ left: data.heading.offset - 1, width: data.heading.span, '--band-height': data.heading.height + 'px', '--band-x': positionAbsoluteX + data.heading.offset - 1 + 'px', fontSize: `min(var(--stage-size, 14px), ${data.heading.clearance / 2.35}px)` } as React.CSSProperties}>
        {data.heading.label}
      </div>}
      <Handle id="up" type="source" position={Side.Top} isConnectable={false} />
      <Handle id="below" type="target" position={Side.Bottom} isConnectable={false} />
      <Handle id="left" type="source" position={Side.Left} isConnectable={false} />
      <Handle id="right" type="target" position={Side.Right} isConnectable={false} />
      <Handle id="parent" type="target" position={Side.Top} isConnectable={false} />
      <Handle id="children" type="source" position={Side.Bottom} isConnectable={false} />
      <Handle id="waits" type="target" position={Side.Left} isConnectable={false} />
      <Handle id="prerequisite" type="source" position={Side.Right} isConnectable={false} />
      <button id={'card-' + item.id} className="content" disabled={busy}
        aria-description={item.kind === 'task' ? 'Shift-click to toggle agent selection' : undefined}
        onClick={event => (multiple || event.shiftKey) && item.kind === 'task' ? toggle() : open(item.id)}
        title={latest ? `${item.title}\n${label} · ${latest.agent}: ${latest.note}` : item.title}>
        {!folded && !data.group && !data.flow && <code>{item.id}</code>}
        {data.flow && state === 'verified' && <svg className="flow-done" aria-hidden="true" viewBox="0 0 40 40">
          <circle cx="20" cy="20" r="20" fill="var(--green)" />
          <path d="M10 20l7 7 13-15" fill="none" stroke="var(--on-area)" strokeWidth="5"
            strokeLinecap="round" strokeLinejoin="round" />
        </svg>}
        <strong>{item.title}</strong>
        {summary && <span className="flow-summary" title={summary}>{summary}</span>}
        {!folded && item.kind === 'idea' && item.description?.context &&
          <span className="idea-note">{item.description.context}</span>}
        <span className="chips">
          {progress && <span className="chip progress child-progress" title={count}>
            {count}
          </span>}
          {!!data.hiddenChildren && <span className="chip hidden-count" title={data.hiddenChildren.tooltip}>
            {data.hiddenChildren.count} hidden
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
          {latest && <span className={'chip report ' + latest.stage} title={`${label} · ${latest.agent}: ${latest.note}`}>
            <span className="chip-text">{label}{!folded && !derived && ' · ' + latest.agent}</span>
          </span>}
          {!latest && !folded && <span className="chip kind"><Icon name={item.kind} />{item.kind}</span>}
        </span>
      </button>
      {!folded && item.kind === 'task' && ((!data.group && !data.flow) || rows.length > 0) && <Subtasks {...data} />}
      <div className="card-actions nodrag">
        {(data.group || (data.flow && !folded && item.kind === 'task')) && !rows.length && <button title="Add subtask" aria-label="Add subtask" disabled={busy} onClick={() => data.editRow(id)}><Icon name="add" /></button>}
        <button disabled={busy} aria-label={bookmark} title={bookmark} aria-pressed={bookmarked}
          onClick={() => save([update(placement, { bookmarked: !bookmarked })])}><Icon name="bookmark" /></button>
        {!data.focused && <button disabled={busy} aria-label={foldLabel} title={foldLabel} aria-expanded={!folded}
          onClick={() => data.autoFolded ? data.expand?.() : save([update(placement, { folded: !folded })])}><Icon name={folded ? 'unfold' : 'fold'} /></button>}
      </div>
    </article>
  );
}

const nodeTypes = { card: Card, pull: PullRequest };

function Curve({ sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition, markerEnd, interactionWidth }: EdgeProps) {
  const [path] = getBezierPath({ sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition });
  return <BaseEdge path={path} markerEnd={markerEnd} interactionWidth={interactionWidth} />;
}

const edgeTypes = { pull: Curve, dependency: Curve, parent: Curve };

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

// Give the busy indicator a paint before a cached layout module starts work.
async function loadLayout() {
  const [layout] = await Promise.all([
    import('./layered'),
    new Promise<void>(resolve => requestAnimationFrame(() => setTimeout(resolve, 0))),
  ]);
  return layout;
}

function Zoom({ flow, toggleFlow, recordCamera, restored, readFromTop, temporary, related, clearRelated, arrange, disabled, arranging, failed, refit, hidden }: {
  flow: boolean; toggleFlow: () => void;
  related?: string; clearRelated: () => void;
  recordCamera: (camera: Viewport) => void; restored: boolean; readFromTop: boolean; temporary: boolean; arrange: (zoom: number) => void; disabled: boolean; arranging: boolean; failed: boolean; refit: number; hidden?: boolean;
}) {
  const { x, y, zoom } = useViewport();
  const [fitted, setFitted] = useState(0);
  const working = arranging || fitted !== refit;
  const report = useRef(recordCamera);
  useEffect(() => { report.current = recordCamera; });
  useLayoutEffect(() => {
    // Never pair a newly arranged layout with the pre-fit camera.
    if (refit !== fitted) return;
    const timer = window.setTimeout(() => report.current({ x, y, zoom }), 100);
    return () => clearTimeout(timer);
  }, [x, y, zoom, related, refit, fitted]);
  const { zoomIn, zoomOut, fitView, getViewport, setViewport, getNodes, getNodesBounds } = useReactFlow();
  const controls = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const flow = controls.current?.closest<HTMLElement>('.react-flow');
    // Boost distant headings, capped at 1.6 times the card title size.
    if (!flow) return;
    flow.toggleAttribute('data-overview', zoom <= 0.45);
    flow.style.setProperty('--stage-size', Math.min(24, Math.max(14, 7 / zoom)) + 'px');
    const measure = () => {
      flow.style.setProperty('--stage-view-left', (16 - x) / zoom + 'px');
      flow.style.setProperty('--stage-view-right', (flow.clientWidth - 16 - x) / zoom + 'px');
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(flow);
    return () => observer.disconnect();
  }, [x, zoom]);
  // Older filtered views saved a camera without its temporary layout. Check
  // once on entry, never while the user pans or the live board changes.
  const checkCamera = useRef(restored);
  useEffect(() => {
    if (!checkCamera.current || hidden) return;
    const frame = requestAnimationFrame(() => {
      const flow = controls.current?.closest<HTMLElement>('.react-flow');
      const nodes = getNodes();
      if (!flow || !nodes.length) return;
      checkCamera.current = false;
      const { x, y, zoom } = getViewport();
      if (nodes.some(node => {
        const left = node.position.x * zoom + x;
        const top = node.position.y * zoom + y;
        return left < flow.clientWidth && top < flow.clientHeight
          && left + node.width! * zoom > 0 && top + node.height! * zoom > 0;
      })) return;
      const first = nodes.reduce((a, b) => a.position.y < b.position.y ||
        (a.position.y === b.position.y && a.position.x < b.position.x) ? a : b);
      void setViewport({ zoom, x: autoFit.padding.x - first.position.x * zoom,
        y: Math.max(autoFit.padding.top, 54 * zoom) - first.position.y * zoom });
    });
    return () => cancelAnimationFrame(frame);
  }, [hidden, getNodes, getViewport, setViewport]);
  const previous = useRef<ReturnType<typeof getViewport> | null>(null);
  const initialRelated = useRef(restored ? related : undefined);
  useEffect(() => {
    if (related) {
      if (initialRelated.current === related) return;
      previous.current ??= getViewport();
      const frame = requestAnimationFrame(() => void fitView(autoFit));
      return () => cancelAnimationFrame(frame);
    }
    initialRelated.current = undefined;
    if (previous.current) {
      void setViewport(previous.current);
      previous.current = null;
    }
  }, [related, getViewport, setViewport, fitView]);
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
      void fitted.then(() => { report.current(getViewport()); setFitted(refit); });
    });
    return () => cancelAnimationFrame(frame);
  }, [refit, initialTop, fitView, getNodes, getNodesBounds, setViewport]);
  useEffect(() => {
    const flow = controls.current?.closest<HTMLElement>('.react-flow');
    if (!flow) return;
    const pan = (event: WheelEvent) => {
      // React Flow handles Ctrl/Command-wheel zoom at the pointer.
      if ((event.ctrlKey || event.metaKey) && event.deltaY) return;
      const rows = event.target instanceof Element ? event.target.closest('.nowheel') : null;
      if (rows && rows.scrollHeight > rows.clientHeight && Math.abs(event.deltaY) > Math.abs(event.deltaX)) return;
      const unit = (size: number) => event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? size : 1;
      event.preventDefault();
      event.stopPropagation();
      const viewport = getViewport();
      void setViewport({
        x: viewport.x - event.deltaX * unit(flow.clientWidth),
        y: viewport.y - event.deltaY * unit(flow.clientHeight),
        zoom: viewport.zoom,
      });
    };
    flow.addEventListener('wheel', pan, { passive: false, capture: true });
    return () => flow.removeEventListener('wheel', pan, true);
  }, [getViewport, setViewport]);
  return (
    <div ref={controls} className="zoom" role="group" aria-label="Canvas zoom" hidden={hidden}>
      <button aria-label="Zoom out" title="Zoom out" onClick={() => zoomOut()}><Icon name="minus" /></button>
      <output>{Math.round(zoom * 100)}%</output>
      <button aria-label="Zoom in" title="Zoom in" onClick={() => zoomIn()}><Icon name="add" /></button>
      {!related && <button className="arrange flow-toggle" aria-pressed={flow} disabled={disabled || working}
        title={flow ? 'Return to saved board' : 'Read dependencies from top to bottom without moving saved cards'}
        onClick={() => { report.current(getViewport()); toggleFlow(); }}>{flow ? 'Back to board' : 'Flow'}</button>}
      {related ? <button className="arrange" onClick={clearRelated}>Back to graph</button> : !flow &&
      <button className="arrange" aria-busy={working} disabled={disabled || working} onClick={() => arrange(getViewport().zoom)}
        title={temporary ? 'Arrange matching cards for this view only' : 'Arrange visible cards to fit this window and save their positions'}>
        {working && <span className="layout-spinner" aria-hidden="true" />}
        <span aria-live="polite">{working ? 'Arranging…' : failed ? 'Retry layout' : 'Auto layout'}</span>
      </button>}
      <button aria-label="Fit to view" title="Fit to view" onClick={() => fitView(refit ? autoFit : fit)}><Icon name="fit" /></button>
    </div>
  );
}

function useAnchors(cards: CardBox[], key: string, preview = false) {
  const last = useRef<{ key: string; cards: CardBox[] } | undefined>(undefined);
  const result = useMemo(() => key && last.current?.key === key
    ? anchorCards(last.current.cards, cards, preview) : cards, [cards, key, preview]);
  useLayoutEffect(() => { last.current = { key, cards: result }; }, [key, result]);
  return result;
}

export function Canvas({ flow, toggleFlow, prNodes, camera, recordCamera, filterLayout, recordLayout, cue, related, clearRelated, board, entries, filter, focusId, jump, setGesturing, ...actions }: Actions & {
  flow: boolean; toggleFlow: () => void;
  related?: string; clearRelated: () => void;
  board: RefObject<HTMLDivElement | null>;
  filterLayout?: FilterLayout; recordLayout: (points: FilterLayout) => void;
  camera?: Viewport; recordCamera: (camera: Viewport) => void;
  cue?: string | null;
  entries: Entry[];
  prNodes?: SpaceView['prNodes'];
  filter: StateFilter;
  focusId?: string;
  jump: RefObject<((id: string) => void) | null>;
  setGesturing: (active: boolean) => void;
}) {
  const [selectedEdge, setSelectedEdge] = useState<{ id: string; x: number; y: number }>();
  const [hoverEdge, setHoverEdge] = useState<typeof selectedEdge>();
  function toggleEdge(id: string, x: number, y: number) {
    setHoverEdge(undefined);
    setSelectedEdge(current => current?.id === id ? undefined : { id, x, y });
  }
  useEffect(() => {
    if (!selectedEdge && !hoverEdge) return;
    const dismiss = (event: PointerEvent) => {
      if (!(event.target instanceof Element && event.target.closest('.react-flow__edge'))) setSelectedEdge(undefined);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { setSelectedEdge(undefined); setHoverEdge(undefined); }
    };
    document.addEventListener('pointerdown', dismiss, true);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', dismiss, true);
      document.removeEventListener('keydown', escape);
    };
  }, [selectedEdge, hoverEdge]);
  const [drag, setDrag] = useState<{ id: string; position: Position }>();
  const [compact] = useState(() => matchMedia('(max-width: 680px)').matches);
  const focusCard = useRef<((id: string, reduced: boolean) => void) | null>(null);
  useAttention(entries, cue, board, focusCard);
  // Only fold verified leaves present on entry. Keep saved placements intact.
  const [initiallyFolded, setInitiallyFolded] = useState(() => new Set(entries
    .filter(e => cardState(e) === 'verified' && !e.placement.folded && !e.rows?.some(r => r.childId))
    .map(e => e.item.id)));
  const autoFold = (e: Entry) => initiallyFolded.has(e.item.id) && cardState(e) === 'verified'
    && !e.placement.folded && !e.rows?.some(r => r.childId);
  const allCards = useAnchors(useMemo(() => accommodate(layout(entries, compact).map(c =>
    autoFold(c.entry) ? { ...c, height: 52 } : c), compact), [entries, compact, initiallyFolded]), 'board');
  const active = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const [refit, setRefit] = useState(0);
  const localMove = useRef(false);
  type Arrangement = Extract<FixtureCommand, { action: 'arrange' }>;
  const spaceId = entries[0].placement.spaceId;
  async function arrange(zoom: number) {
    const element = board.current?.querySelector<HTMLElement>('.react-flow');
    if (!element || pending || actions.busy) return;
    setPending(true);
    setFailed(false);
    setGesturing(true);
    try {
      const { x, top, bottom } = autoFit.padding;
      const { arrangeTree } = await loadLayout();
      const available = Math.max(width, (element.clientWidth - 2 * x) / zoom);
      const positions = await arrangeTree(cards, available, Math.max(1, element.clientHeight - top - bottom));
      if (!active.current || !board.current?.contains(element)) return;
      const moves: Arrangement['moves'] = [];
      for (const { entry: { placement: p } } of cards) {
        const position = positions.get(p.itemId);
        if (!position) throw Error('Incomplete layout');
        if (p.position?.x === position.x && p.position.y === position.y) continue;
        const common = { itemId: p.itemId, folded: p.folded, bookmarked: p.bookmarked };
        moves.push({ ...common, revision: p.revision, position });
      }
      if (moves.length) {
        localMove.current = true;
        const saved = await actions.save([{ action: 'arrange', operation: uuid(), spaceId, moves }]);
        if (!saved) { localMove.current = false; return; }
      }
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
  const { marked } = useChanges();
  // A folded card carries its descendants’ badges. Expanded parents should
  // not bypass the state filter merely because a child has an update.
  const passesState = useMemo(() => (entry: Entry) => {
    if (filter.includes(cardState(entry))) return true;
    const affected = marked.get(entry.item.id);
    return !!affected && (affected.includes(entry.item.id) || (!focus && entry.placement.folded));
  }, [filter, marked, focus]);
  // Project rows before sizing frames so excluded children don't return as
  // text links or reserve header space. Preserve checklist and out-of-space rows.
  const hidden = useMemo(() => {
    const excluded = new Map<string, CardState>();
    if (filtered) for (const entry of entries) {
      if (entry !== focus && !passesState(entry)) excluded.set(entry.item.id, cardState(entry));
    }
    const parents = new Map<string, { entry: Entry; badge: { count: number; tooltip: string } }>();
    if (excluded.size) for (const entry of entries) {
      if (!entry.rows?.length || (entry.placement.folded && !focus)) continue;
      const counts = new Map<CardState, number>();
      const rows = entry.rows.filter(row => {
        const state = row.childId && excluded.get(row.childId);
        if (!state) return true;
        counts.set(state, (counts.get(state) ?? 0) + 1);
        return false;
      });
      if (!counts.size) continue;
      const count = entry.rows.length - rows.length;
      const breakdown = cardStates.filter(state => counts.has(state))
        .map(state => counts.get(state) + ' ' + state[0].toUpperCase() + state.slice(1));
      const tooltip = 'Hidden by the state filter · ' + breakdown.join(' · ');
      parents.set(entry.item.id, { entry: { ...entry, rows }, badge: { count, tooltip } });
    }
    return { excluded, parents };
  }, [entries, filtered, focus, passesState]);
  const subset = useMemo(() => filtered && !focus
    ? allCards.filter(c => !hidden.excluded.has(c.entry.item.id)).map(card => {
      const parent = hidden.parents.get(card.entry.item.id);
      return parent ? { ...card, entry: parent.entry, height: expandedHeight(parent.entry) } : card;
    }) : allCards, [allCards, hidden, filtered, focus]);
  const savedPoints = useMemo(() => filterLayout && new Map(filterLayout.map(([id, x, y]) => [id, { x, y }])), [filterLayout]);
  const filterKey = filter.join(',');
  const [previewRequest, setPreviewRequest] = useState<{ id: number; filterKey: string; worldWidth: number }>();
  const [preview, setPreview] = useState<{ key: string; points?: Map<string, Position> }>();
  // Only repack filtered cards on an explicit Auto layout, never on a filter change or poll.
  const activeRequest = filtered && !focus && subset.length && previewRequest?.filterKey === filterKey ? previewRequest : undefined;
  const key = activeRequest ? JSON.stringify([activeRequest.id, filter]) : '';
  useEffect(() => {
    if (!key || !activeRequest || !board.current) {
      if (previewRequest && previewRequest.filterKey !== filterKey) setPreviewRequest(undefined);
      setPreview(undefined);
      return;
    }
    const { clientHeight } = board.current;
    const { top, bottom } = autoFit.padding;
    let cancelled = false;
    void loadLayout().then(({ arrangeTree }) =>
      arrangeTree(subset, activeRequest.worldWidth, Math.max(1, clientHeight - top - bottom))
    ).then(points => {
      if (cancelled) return;
      recordLayout(Array.from(points, ([id, p]) => [id, p.x, p.y]));
      setPreview({ key, points });
      setRefit(n => n + 1);
    }).catch(() => {
      if (!cancelled) setPreview({ key });
    });
    return () => { cancelled = true; };
  }, [key, activeRequest, board, filterKey]);
  const points = preview?.key === key ? preview.points : filtered && !focus ? savedPoints : undefined;
  const projected = useMemo(() => points ? subset.map(c => ({
    ...c, position: points.get(c.entry.item.id) ?? c.position,
  })) : subset, [subset, points]);
  const anchored = useAnchors(projected, points ? key || 'restored' : '', true);
  const boardCards = points ? anchored : projected;
  // Pick a lane budget on entry. Panning, zooming and opening a sheet
  // must never change the dependency ranks or wrap the active graph.
  const [flowWidth] = useState(() => Math.max(536, Math.min(1200, board.current?.clientWidth || window.innerWidth)));
  const vertical = useMemo(() => flow && !focus ? flowLayout(subset, prNodes ?? [], flowWidth) : undefined,
    [flow, focus, subset, prNodes, flowWidth]);
  const cards = vertical?.cards ?? boardCards;
  const { boxes, owner } = useMemo(() => vertical ?? frames(cards), [cards, vertical]);
  const neighborsView = useMemo(() => {
    if (!focus) return cards;
    // Temporarily expand direct relatives, including children of a folded card.
    // Keep real placements for edits such as bookmarking while focused.
    const included = new Set([focus.item.parentId, ...focus.dependencyIds ?? []]);
    const neighbors = entries.filter(e => e !== focus && !hidden.excluded.has(e.item.id) &&
      (included.has(e.item.id) || e.item.parentId === related || e.dependencyIds?.includes(focus.item.id)));
    const cols = compact ? 1 : Math.min(5, Math.ceil(Math.sqrt(neighbors.length + 1)));
    return [focus, ...neighbors].map(e => hidden.parents.get(e.item.id)?.entry ?? e).map((entry, i) => ({
      entry, height: expandedHeight(entry),
      position: { x: i % cols * 320, y: Math.floor(i / cols) * 350 },
    }));
  }, [cards, entries, hidden, focus, related, compact]);
  const relatedCards = useAnchors(neighborsView, focus?.item.id ?? '', true);
  const matches = focus ? relatedCards : cards;
  usePlacementMotion(entries, board, localMove, flow || !!drag || filtered || !!focus || actions.busy);
  const headings = focus || flow ? new Map<string, StageHeading>() : stageHeadings(cards, boxes, owner);
  function shifted(id: string, position: Position, move = drag) {
    if (!move) return position;
    while (id !== move.id && owner.has(id)) id = owner.get(id)!;
    if (id !== move.id) return position;
    const origin = cards.find(c => c.entry.item.id === id)?.position;
    return origin ? { x: position.x + move.position.x - origin.x, y: position.y + move.position.y - origin.y } : position;
  }
  const depths = new Map<string, number>();
  const nodes: CardNode[] = matches.map(({ entry, position, height }) => {
    const id = entry.item.id;
    const frame = focus ? undefined : boxes.get(id);
    const size = { width: frame?.width ?? (vertical?.narrow.has(id) ? pullSize.width : width), height: frame?.height ?? height };
    let depth = 0;
    for (let at = id; owner.has(at); at = owner.get(at)!) depth++;
    depths.set(id, depth);
    return {
      id, className: id === related ? 'focus-root' : undefined, type: 'card', data: { ...entry, ...actions, titles, flow: !!vertical, focused: !!focus, group: frame?.count, hiddenChildren: hidden.parents.get(id)?.badge,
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
  // Parent frames are regular nodes, so lift edges to their endpoints' frame depth to paint above enclosing frames and below sibling cards.
  const edgeZ = (a: string, b: string) => focus ? 0 : Math.max(depths.get(a) ?? 0, depths.get(b) ?? 0);
  const edges: Edge[] = [];
  for (const to of nodes) {
    const { id, data: { item, dependencyIds } } = to;
    const parent = item.parentId && visible.get(item.parentId);
    if (parent && (focus || owner.get(id) !== parent.id)) edges.push({
      id: `parent:${id}`, source: parent.id, target: id,
      ...anchors(parent, to), zIndex: edgeZ(parent.id, id),
      ariaLabel: `${parent.data.item.title} is parent of ${item.title}`, type: 'parent',
    });
    for (const source of dependencyIds ?? []) {
      const from = visible.get(source);
      if (!from) continue;
      const [a,b] = focus ? [source,id] : boundary(source, id, owner);
      const prerequisite = visible.get(a) ?? from;
      const dependent = visible.get(b) ?? to;
      const [start, end] = vertical ? [prerequisite, dependent] : [dependent, prerequisite];
      edges.push({
        id: `dependency:${source}:${id}`, source: start.id, target: end.id, data: { task: id }, ...anchors(start, end), zIndex: edgeZ(start.id, end.id),
        type: 'dependency', className: vertical ? 'flow-line' : 'dependency', ariaLabel: `${item.title} waits for ${from.data.item.title}`,
        markerEnd: { type: MarkerType.ArrowClosed, color: vertical ? 'var(--flow-line)' : 'var(--dependency)', width: 16, height: 16 },
      });
    }
  }


  const pulls = pullGraph(prNodes ?? [], nodes, titles, toggleEdge, selectedEdge?.id, vertical?.pulls);
  edges.push(...pulls.edges);
  const tip = selectedEdge ?? hoverEdge;
  const activeEdge = tip && edges.find(edge => edge.id === tip.id);
  useEffect(() => {
    if (tip && !activeEdge) { setSelectedEdge(undefined); setHoverEdge(undefined); }
  }, [tip, activeEdge?.id]);
  if (activeEdge) {
    for (const edge of edges) {
      edge.className = [edge.className, edge === activeEdge ? 'edge-pinned' : 'edge-muted'].filter(Boolean).join(' ');
    }
  }
  // Start at a readable scale on phones. Fit to view still shows every card.
  const nearby = cards.length ? nodes.filter(({ position }) =>
    Math.abs(position.x - cards[0].position.x) < 40 && Math.abs(position.y - cards[0].position.y) <= 340) : [];
  const widthFirst = !!vertical || (nodes.length > 5 && (!compact || filtered));
  const initial = compact && !filtered ? { ...fit, nodes: focusId ? [{ id: focusId }] : nearby, minZoom: 0.9 } : filtered ? autoFit : fit;
  return (
    <ReactFlow<CardNode | PullNode> nodes={[...nodes, ...pulls.nodes]} edges={edges} nodeTypes={nodeTypes} defaultViewport={camera} fitView={!camera && !widthFirst} fitViewOptions={initial}
      onInit={flow => {
        focusCard.current = (id, reduced) => {
          void flow.fitView({ ...autoFit, nodes: [{ id }], duration: reduced ? 0 : 350 });
        };
        jump.current = id => {
          const node = flow.getNode(id);
          if (node) void flow.setCenter(node.position.x + node.width! / 2, node.position.y + node.height! / 2, { zoom: 1 });
        };
      }}
      snapToGrid snapGrid={[20, 20]}
      nodesDraggable={!flow && !focus && !filtered && !pending && !actions.busy} nodesFocusable={false} nodesConnectable={false}
      edgeTypes={edgeTypes}
      onMoveStart={() => { setHoverEdge(undefined); setSelectedEdge(undefined); setGesturing(true); }} onMoveEnd={(_, viewport) => { setGesturing(false); recordCamera(viewport); }}
      onEdgeMouseEnter={(event, edge) => {
        if (edge.type === 'pull' || vertical) setHoverEdge({ id: edge.id, x: event.clientX, y: event.clientY });
      }}
      onEdgeMouseLeave={() => setHoverEdge(undefined)}
      onEdgeClick={(event, edge) => {
        const { clientX: x, clientY: y } = event;
        toggleEdge(edge.id, x, y);
      }}
      elementsSelectable={false} selectionKeyCode={null} deleteKeyCode={null} minZoom={0.01} maxZoom={2}
      proOptions={{ hideAttribution: true }}
      onNodeDragStart={() => setGesturing(true)}
      onNodeDrag={(_, { id, position }) => setDrag({ id, position })}
      onNodeDragStop={async (_, { data, position }) => {
        setGesturing(false);
        if (!('item' in data)) return;
        const id = data.item.id;
        // A dragged child of a transient frame needs the other positions
        // committed too, otherwise the next projection would undo its move.
        const parent = owner.get(id);
        const anchor = parent && cards.some(c => owner.get(c.entry.item.id) === parent &&
          !c.entry.placement.position);
        localMove.current = true;
        let saved = false;
        if (boxes.has(id) || anchor) {
          const moves = cards.flatMap(c => {
            const point = shifted(c.entry.item.id, c.position, { id, position });
            if (point === c.position && !(anchor &&
              (c.entry.item.id === parent || owner.get(c.entry.item.id) === parent))) return [];
            const { itemId, revision, folded, bookmarked } = c.entry.placement;
            return [{ itemId, revision, folded, bookmarked, position: point }];
          });
          saved = await actions.save([{ action: 'arrange', operation: uuid(), spaceId, moves }]);
        } else saved = await actions.save([update(data.placement, { position })]);
        if (!saved) localMove.current = false;
        setDrag(undefined);
      }}>
      {tip && activeEdge && (
        <div role="tooltip" className="edge-tip" style={{
          left: `clamp(8px, ${tip.x - 140}px, 100vw - 288px)`,
          ...(tip.y < window.innerHeight / 2
            ? { top: tip.y + 14 } : { bottom: window.innerHeight - tip.y + 14 }),
        }}>
          <strong>{activeEdge.type === 'pull' ? 'Pull request' : activeEdge.type === 'dependency' ? 'Prerequisite' : 'Parent and child'}</strong>
          {activeEdge.ariaLabel}
        </div>
      )}
      <Background gap={20} size={1} color="var(--dots)" />
      {!nodes.length && <div className="empty filter-empty" role="status">
        {filter.length ? 'No visible cards match the selected states.' : 'No states selected.'} Clear the filter to see all cards.
      </div>}
      <Zoom flow={flow} toggleFlow={toggleFlow} recordCamera={recordCamera} restored={!!camera} readFromTop={!camera && widthFirst} related={focus?.item.id} clearRelated={clearRelated} arrange={filtered ? zoom => {
        const available = Math.max(width, ((board.current?.clientWidth ?? width) - 2 * autoFit.padding.x) / zoom);
        setPreviewRequest(current => ({ id: (current?.id ?? 0) + 1, filterKey, worldWidth: available }));
      } : arrange}
        refit={refit} disabled={actions.busy} arranging={pending || (!!key && preview?.key !== key)}
        failed={filtered ? preview?.key === key && !points : failed} temporary={filtered} hidden={!nodes.length} />
    </ReactFlow>
  );
}
