import { dependencyCurve } from './dependencyCurve';
import { roundedPath, routeEdges } from './edgeRoutes';
import { cardReason } from './cardReason';
import './card-reason.css';
import { rolledUp } from './rollup';
import { deliveryNote, stateLabel } from './delivery';
import { PullRequest, resourceNodes, reference, type PullNode } from './PullRequests';
import { ChangeBadge, PullLink, useChanges } from './Changes';
import { carriers, standsFor, type StateFilter } from './filters';
import { useAgentSelection, useToggle } from './AgentSelection';
import { displayStage, usesChildProgress } from '../core/parent-progress';
import {
  Background, BaseEdge, Handle, MarkerType, Position as Side, ReactFlow,
  useReactFlow, useUpdateNodeInternals, useViewport, type Viewport, type Edge, type EdgeProps, type Node, type NodeProps,
} from '@xyflow/react';
import { useCallback, useEffect, useLayoutEffect, useMemo, memo, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { boardResources, runRows, type DisplayEntry } from './runRows';
import { RunRows } from './OwnedRuns';
import { cardStates } from '../core/preferences.js';
import { parallelActivity } from './parallel';
import type { SpaceView, WorkerActivity } from '../core/planning.js';
import type { FixtureCommand } from '../server/commands.js';
import { update, uuid } from './api';
import { expandedHeight, layout } from './layout';
import { LlpLink } from './Llp';
import { cardLlps, cardRepository, externalId, externalNodes, flowLayout, flowSummary, runLabel } from './flow';
import { installTouchNavigation } from './touch-navigation';
import { useAttention } from './attention';
import { reusing, useKept, useReused } from './reuse';
import { Icon } from './icons';

type Entry = SpaceView['entries'][number];
type Actions = {
  busy: boolean;
  open: (id: string) => void;
  visit: (id: string) => void;
  save: (commands: FixtureCommand[]) => Promise<boolean>;
};
type CardNode = Node<DisplayEntry & Actions & { toggleRuns: (id: string) => void; active?: ReadonlySet<string>; lane?: boolean; stacked?: boolean; resourceSummary?: { text: string; ids: string[] }; reason?: ReturnType<typeof cardReason>; worker?: WorkerActivity; parallel?: string; titles: Map<string, string>; group?: number; hiddenChildren?: { count: number; tooltip: string }; rollup?: string; autoFolded?: boolean; expand: (id: string) => void; focused?: boolean }, 'card'>;

export { cardStates };
type CardState = typeof cardStates[number];

export function cardState(entry: Entry): CardState {
  if (entry.item.kind === 'idea') return 'idea';
  if (entry.template) return 'template';
  const stage = displayStage(entry);
  return stage === 'Skipped' ? 'skipped' : stage ? stageState[stage] : 'planned';
}

const stageState: Record<NonNullable<Entry['updates']>[number]['stage'], CardState> = {
  Working: 'working',
  Review: 'review',
  Waiting: 'waiting',
  Blocked: 'blocked',
  Deferred: 'deferred',
  Verified: 'verified',
  Archived: 'archived',
  Abandoned: 'abandoned',
};

const autoFit = { padding: { x: 16, top: 38, bottom: 24 }, maxZoom: 1 };

function Subtasks({ rows = [], item, busy, open, visit, save, titles }: CardNode['data']) {
  return (
    <div className="subtasks">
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
                <button className="row-title" disabled={busy} onClick={() => open(item.id)}
                  title={`Open task · ${title}`}><span>{title}</span></button>
              </>}
            {link && <a href={link} target="_blank" rel="noreferrer" title={link} aria-label={`Link for ${title}`}><PullLink url={link} icon fallback={<Icon name="link" />} /></a>}
          </div>;
        })}
      </div>
    </div>
  );
}

// Every card reads the selection and the changes. Only draw the ones they are about.
function Card({ data, id, height, width }: NodeProps<CardNode>) {
  const { agentSelected, multiple } = useAgentSelection(data.item.id);
  const affected = useKept(useChanges().marked.get(data.item.id));
  return <CardBody {...{ data, id, height, width, agentSelected, multiple, affected }} />;
}

const CardBody = memo(function CardBody({ data, id, height, width: cardWidth, agentSelected, multiple, affected }:
  Pick<NodeProps<CardNode>, 'data' | 'id' | 'height' | 'width'> & { agentSelected: boolean; multiple: boolean; affected?: string[] }) {
  const toggle = useToggle();
  const refreshHandles = useUpdateNodeInternals();
  useEffect(() => { refreshHandles(id); }, [refreshHandles, id, height, cardWidth, data.item.kind, data.group]);
  const { item, placement, open, save, busy, rows = [] } = data;
  const { bookmarked } = placement;
  const folded = !data.focused && (placement.folded || !!data.autoFolded);
  const references = folded ? undefined : cardLlps(data);
  const repository = !data.group && cardRepository(data);
  const summary = !folded && !data.group && flowSummary(data);
  const run = runLabel(data);
  const reason = data.template ? undefined : data.stepState && data.stepState.status !== 'ready'
    ? {text:data.stepState.reason,short:data.stepState.reason, delivery:undefined}
    : data.reason;
  const progress = data.childrenProgress;
  // A visible child carries the badge. The parent only counts it.
  const rollup = data.group && (!data.stepState || data.stepState.status === 'ready') && !reason?.delivery ? data.rollup : undefined;
  const stage = data.template ? undefined : displayStage(data);
  // The activity line already separates active runs, working and waiting children.
  const suffix = stage === 'Waiting' || stage === 'Working' ? undefined : rollup;
  const templates = progress?.templates && progress.templates + (progress.templates === 1 ? ' template' : ' templates');
  const count = progress && (data.template
    ? progress.total + (progress.total === 1 ? ' step' : ' steps')
    : templates && !progress.total ? templates
    : progress.skipped
    ? `${progress.verified} verified · ${progress.skipped} skipped · ${progress.total} total${templates ? ' · ' + templates : ''}`
    : data.group
    ? `${progress.verified} of ${progress.total} verified${suffix ? ' · ' + suffix : ''}${templates ? ' · ' + templates : ''}`
    : `${progress.verified}/${progress.total} verified${templates ? ' · ' + templates : ''}`);
  const label = data.stepState?.status === 'pending' ? 'Decision pending' :
    data.stepState?.status === 'ready' && !stage ? 'Step ready' : stateLabel(data);
  const report = data.updates?.[0];
  const derived = usesChildProgress(data) || stage !== report?.stage || label !== stage;
  const latest = data.stepState?.status === 'ready' && !stage
    ? { stage:'Planned', agent:'Workflow', note:data.stepState.reason }
    : stage && (derived
    ? { stage, agent: usesChildProgress(data) ? 'Children' : data.completion ? 'Requirements' : 'PR',
        note: data.completion?.reasons.join(' · ') || deliveryNote(data) || count || 'All requirements met' }
    : report);
  const checklist = rows.filter(row => !row.promoted);
  const done = checklist.filter(row => row.completed).length;
  const allChecked = checklist.length > 0 && done === checklist.length;
  const needs = data.dependencyIds?.length ?? 0;
  const state = cardState(data);
  const bookmark = bookmarked ? 'Remove bookmark' : 'Bookmark';
  const steps = data.template === 'root' && progress?.total;
  const foldLabel = steps ? (folded ? 'Show' : 'Hide') + ' the ' + count!.replace('step', 'template step')
    : folded ? 'Unfold' : 'Fold';
  const prereqNames = data.dependencyIds?.map(depId => data.titles.get(depId) ?? depId).join(', ');
  const templateName = data.template && stateLabel(data);
  const summaryParts = [
    item.title,
    latest ? `${label} (${latest.agent})` : item.kind === 'idea' ? 'Idea' : templateName ?? 'Task',
  ];
  if (run) summaryParts.push(run);
  if (repository) summaryParts.push(repository);
  if (reason) summaryParts.push(reason.text);
  if (count) summaryParts.push(count);
  if (data.hiddenChildren) summaryParts.push(data.hiddenChildren.tooltip);
  if (checklist.length) summaryParts.push(`${done} of ${checklist.length} subtasks checked`);
  if (needs > 0) summaryParts.push(`${needs} ${needs === 1 ? 'prerequisite' : 'prerequisites'}`);
  if (agentSelected) summaryParts.push('Selected for agent');
  const { runs } = data;
  // A run has no card, so its owner always carries its updates.
  const own = new Set([item.id, ...runs ? [...runs.current, ...runs.older].flatMap(run => run.tasks) : []]);
  const updated = folded ? affected ?? [] : affected?.filter(task => own.has(task)) ?? [];
  const changed = updated.length;
  if (changed) summaryParts.push(changed === 1 ? '1 changed task' : changed + ' changed tasks');
  const worker = data.worker;
  const actor = worker && [worker.model ?? report?.agent ?? 'Worker', worker.machine].filter(Boolean).join(' · ');
  if (actor) summaryParts.push(actor);
  if (data.parallel) summaryParts.push(data.parallel);
  if (data.resourceSummary) summaryParts.push(data.resourceSummary.text);
  const review = data.reviewSubject;
  if (review) summaryParts.push('Review of head ' + review.head.slice(0, 8) + (review.superseded ? ' · Superseded' : ''));
  if (runs) {
    summaryParts.push(runs.current.length + runs.older.length === 1 ? '1 run' : runs.current.length + runs.older.length + ' runs');
    if (runs.current.some(run => run.needs)) summaryParts.push('A run needs you');
  }
  const cardLabel = summaryParts.join(' · ');
  const showProgress = !data.group && checklist.length > 0 && (!folded || (!latest && !progress));
  const showNeeds = needs > 0 && (!folded || (!latest && rows.length === 0));
  return (
    <article data-flow data-stacked={data.stacked} data-lane={data.lane || undefined} data-running={worker ? true : undefined} data-agent-selected={agentSelected || undefined} className={`card${data.group ? ' nest' : ''} state-${state} ${item.kind}${folded ? ' folded' : ''}`} data-state={state} aria-label={cardLabel}>
      {!!changed && <ChangeBadge space={placement.spaceId} tasks={updated}
        titles={data.titles} />}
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
        onClick={event => (multiple || event.shiftKey) && item.kind === 'task' ? toggle(item.id) : open(item.id)}
        title={latest ? `${item.title}\n${label} · ${latest.agent}: ${latest.note}` : item.title}>
        <strong>{data.repeatableId && !data.template && <span title="Repeatable task" aria-label="Repeatable task">↻ </span>}{item.title}</strong>
        {run && <span className="card-repository card-run" title={runLabel(data, true)}>
          <Icon name="workflow" /><span>{run}</span>
        </span>}
        {repository && <span className="card-repository" title={repository}>
          <Icon name="repository" /><span>{repository}</span>
        </span>}
        {actor && <span className="worker-label" title={actor + ' · Worker activity within two minutes'}>{actor}</span>}
        {summary ? <span className="flow-summary" title={summary}>
          {reason && <span className="card-reason" title={reason.text}>{reason.short}</span>}
          {summary !== reason?.text && <>{reason && <br />}{summary}</>}
        </span> : reason && !data.group && <span className="card-reason" title={reason.text}>{reason.short}</span>}
        {!folded && item.kind === 'idea' && item.description?.context &&
          <span className="idea-note">{item.description.context}</span>}
        <span className="chips">
          {latest && !rollup && <span className={'chip report ' + latest.stage} title={`${label} · ${latest.agent}: ${latest.note}`}>
            <span className="chip-text">{label}{!folded && !derived && !actor && ' · ' + latest.agent}</span>
          </span>}
          {templateName && <span className="chip kind" title={data.template === 'root'
            ? 'Saved as a workflow. Each run is listed on this card. Nothing here is waiting to be done.'
            : 'Copied into each run of this workflow. Nothing here is waiting to be done.'}>
            <Icon name="workflow" />{templateName}</span>}
          {!latest && !folded && !templateName && <span className="chip kind"><Icon name={item.kind} />{item.kind}</span>}
          {data.group && reason && !rollup && <span className="card-reason" title={reason.text}>{reason.short}</span>}
          {progress && <span className="progress child-progress" title={count}>
            {count}
          </span>}
          {review && <span className="review-head" title={'Reviewed head ' + review.head}>
            {review.superseded && 'Superseded · '}<code>{review.head.slice(0, 8)}</code>
          </span>}
          {!!data.hiddenChildren && <span className="hidden-count" title={data.hiddenChildren.tooltip}>
            {data.hiddenChildren.count} hidden
          </span>}
          {showProgress && <span className={`progress${allChecked ? ' all-checked' : ''}`}
            title={`${done} of ${checklist.length} subtasks checked (checklist)`}>
            {done}/{checklist.length}{!folded && !latest ? ' checked' : <span className="sr-only"> subtasks checked</span>}
          </span>}
          {showNeeds && <span className="needs"
            title={prereqNames ? `Waits for: ${prereqNames}` : `${needs} ${needs === 1 ? 'prerequisite' : 'prerequisites'}`}>
            {!folded && !latest ? `${needs} ${needs === 1 ? 'prereq' : 'prereqs'}` :
              <><span aria-hidden="true">↳</span>{needs}<span className="sr-only"> {needs === 1 ? 'prerequisite' : 'prerequisites'}</span></>}
          </span>}
        </span>
        {data.group && data.parallel && <span className="parallel-summary"
          title="Direct children · Active runs have reported within two minutes. Working is a task status.">{data.parallel}</span>}
      </button>
      {!!references?.length && <div className="card-llps nodrag">
        {references.slice(0, 2).map(ref => <LlpLink key={ref.url} reference={ref} compact />)}
        {references.length > 2 && <button type="button" disabled={busy} onClick={() => open(item.id)}
          aria-label="Show all LLP references in task details">+{references.length - 2}</button>}
      </div>}
      {runs && <RunRows runs={runs} disabled={busy} open={open} toggle={() => data.toggleRuns(item.id)} board active={data.active} />}
      {!folded && item.kind === 'task' && rows.length > 0 && <Subtasks {...data} />}
      {data.resourceSummary && <span className="resource-summary" data-folded-ids={JSON.stringify(data.resourceSummary.ids)} title={data.resourceSummary.text}>{data.resourceSummary.text}</span>}
      <div className="card-actions nodrag">
        <button disabled={busy} aria-label={bookmark} title={bookmark} aria-pressed={bookmarked}
          onClick={() => save([update(placement, { bookmarked: !bookmarked })])}><Icon name="bookmark" /></button>
        {!data.focused && <button disabled={busy} aria-label={foldLabel} title={foldLabel} aria-expanded={!folded}
          onClick={() => data.autoFolded ? data.expand(item.id) : save([update(placement, { folded: !folded })])}><Icon name={folded ? 'unfold' : 'fold'} /></button>}
      </div>
    </article>
  );
}, reusing ? undefined : () => false);

const nodeTypes = { card: Card, pull: PullRequest };

function Curve({ data, sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition, markerEnd, interactionWidth }: EdgeProps) {
  if (typeof data?.route === 'string') return <BaseEdge path={data.route} markerEnd={markerEnd} interactionWidth={interactionWidth} />;
  // A passive link can span several ranks. Take it round the left edge
  // so it cannot intercept a required arrow at the same centre port.
  if (!markerEnd && sourcePosition === Side.Left && targetPosition === Side.Left) {
    const x = Math.min(sourceX, targetX) - 22;
    const r = Math.min(18, Math.abs(targetY - sourceY) / 3) * Math.sign(targetY - sourceY);
    const path = `M${sourceX},${sourceY} Q${x},${sourceY} ${x},${sourceY+r} V${targetY-r} Q${x},${targetY} ${targetX},${targetY}`;
    return <BaseEdge path={path} interactionWidth={interactionWidth} />;
  }
  const path = dependencyCurve(
    { sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition }, data?.joinY, !!markerEnd,
  );
  return <BaseEdge path={path} markerEnd={markerEnd} interactionWidth={interactionWidth} />;
}

const edgeTypes = { pull: Curve, dependency: Curve };

// Use the facing sides for neighbours. Prefer vertical links between dependency ranks.
function anchors(from: CardNode | PullNode, to: CardNode | PullNode): { sourceHandle: 'prerequisite'|'left'|'up'|'children'; targetHandle: 'waits'|'right'|'parent'|'below' } {
  const dx = to.position.x + to.width! / 2 - from.position.x - from.width! / 2;
  const dy = to.position.y + to.height! / 2 - from.position.y - from.height! / 2;
  const gapY = Math.abs(dy) - (from.height! + to.height!) / 2;
  const gapX = Math.abs(dx) - (from.width! + to.width!) / 2;
  if (gapX >= 0 && gapY < 0) {
    return dx > 0 ? { sourceHandle: 'prerequisite', targetHandle: 'waits' }
      : { sourceHandle: 'left', targetHandle: 'right' };
  }
  return dy >= 0 ? { sourceHandle: 'children', targetHandle: 'parent' }
    : { sourceHandle: 'up', targetHandle: 'below' };
}

function Camera({ dockedTask, recordCamera, restored, readFromTop, related, clearRelated, hidden, shown, setGesturing }: {
  dockedTask?: string; related?: string; clearRelated: () => void; setGesturing: (active: boolean) => void;
  recordCamera: (camera: Viewport) => void; restored: boolean; readFromTop: boolean; hidden: boolean; shown: string;
}) {
  const { x, y, zoom } = useViewport();
  const report = useRef(recordCamera);
  useEffect(() => { report.current = recordCamera; });
  useLayoutEffect(() => {
    const timer = window.setTimeout(() => report.current({ x, y, zoom }), 100);
    return () => clearTimeout(timer);
  }, [x, y, zoom, related]);
  const { fitView, getViewport, setViewport, getNodes, getNodesBounds } = useReactFlow();
  const controls = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const surface = controls.current?.closest<HTMLElement>('.react-flow');
    if (surface) return installTouchNavigation(surface, getViewport, setViewport, setGesturing);
  }, [getViewport, setViewport, setGesturing, related]);
  // Older filtered views saved a camera without its temporary layout. Check
  // on entry and after another filter, never while the user pans or the live board changes.
  const checkCamera = useRef(restored);
  const checked = useRef(shown);
  useEffect(() => {
    if (checked.current !== shown) checkCamera.current = true;
    checked.current = shown;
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
  }, [hidden, shown, getNodes, getViewport, setViewport]);
  const previous = useRef<ReturnType<typeof getViewport> | null>(null);
  // Undo only our own reveal pan. Keep any subsequent manual navigation.
  const reveal = useRef<{ before: Viewport; after: Viewport } | null>(null);
  function beforeReveal(view: Viewport) {
    const after = reveal.current?.after;
    return after && after.x === view.x && after.y === view.y && after.zoom === view.zoom
      ? reveal.current!.before : view;
  }
  const initialRelated = useRef(restored ? related : undefined);
  useEffect(() => {
    if (related) {
      if (initialRelated.current === related) return;
      previous.current ??= beforeReveal(getViewport());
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
    if (!initialTop || hidden) return;
    const frame = requestAnimationFrame(() => {
      const flow = controls.current?.closest<HTMLElement>('.react-flow');
      if (!flow) return;
      const bounds = getNodesBounds(getNodes());
      const { x, top, bottom } = autoFit.padding;
      const scale = Math.min(1, (flow.clientWidth - 2 * x) / bounds.width);
      const tall = bounds.height * scale > flow.clientHeight - top - bottom;
      const fitted = tall ? setViewport({
        x: (flow.clientWidth - bounds.width * scale) / 2 - bounds.x * scale,
        y: Math.max(top, 54 * scale) - bounds.y * scale, zoom: scale,
      }) : fitView(autoFit);
      void fitted.then(() => { report.current(getViewport()); });
    });
    return () => cancelAnimationFrame(frame);
  }, [hidden, initialTop, fitView, getNodes, getNodesBounds, setViewport]);
  // Reveal just the covered part of a card. Preserve zoom and let the user
  // pan away freely after opening details.
  useEffect(() => {
    if (!dockedTask) {
      if (reveal.current) {
        const view = getViewport();
        const original = beforeReveal(view);
        reveal.current = null;
        if (!related && original !== view) void setViewport(original);
      }
      return;
    }
    if (hidden) return;
    const frame = requestAnimationFrame(() => {
      const flow = controls.current?.closest<HTMLElement>('.react-flow');
      const card = document.getElementById('card-' + dockedTask);
      if (!flow || !card) return;
      const bounds = flow.getBoundingClientRect();
      const rect = card.getBoundingClientRect();
      const shift = (start: number, end: number, size: number) =>
        start < 16 || end - start > size - 32 ? 16 - start : Math.min(0, size - 16 - end);
      const dx = shift(rect.left - bounds.left, rect.right - bounds.left, bounds.width);
      const dy = shift(rect.top - bounds.top, rect.bottom - bounds.top, bounds.height);
      if (dx || dy) {
        const view = getViewport();
        const after = { ...view, x: view.x + dx, y: view.y + dy };
        reveal.current = { before: beforeReveal(view), after };
        void setViewport(after);
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [dockedTask, hidden, related, getViewport, setViewport]);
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
  return <div ref={controls} hidden={!related} className={related ? 'return-to-graph' : undefined}>
    {related && <button onClick={clearRelated}>Back to graph</button>}
  </div>;
}

export function Canvas({ dockedTask, workers, prNodes, issueNodes, camera, recordCamera, cue, related, clearRelated, board, entries: saved, filter, needsMe, needed, jump, setGesturing, busy, ...actions }: Actions & {
  dockedTask?: string; related?: string; clearRelated: () => void;
  board: RefObject<HTMLDivElement | null>;
  camera?: Viewport; recordCamera: (camera: Viewport) => void;
  cue?: string | null;
  entries: Entry[];
  workers?: WorkerActivity[];
  prNodes?: SpaceView['prNodes'];
  issueNodes?: SpaceView['issueNodes'];
  filter: StateFilter;
  /** Show only what needs the operator, whatever its state. */
  needsMe: boolean;
  /** Tasks that need the operator, as in the inbox. Absent until that is known. */
  needed?: string[];
  jump: RefObject<((id: string) => void) | null>;
  setGesturing: (active: boolean) => void;
}) {
  // Cards keep these, so a new callback from the page does not draw every card again.
  const latest = useRef(actions);
  latest.current = actions;
  const [callbacks] = useState(() => ({
    open: (id: string) => latest.current.open(id),
    visit: (id: string) => latest.current.visit(id),
    save: (commands: FixtureCommand[]) => latest.current.save(commands),
    expand: (id: string) => setInitiallyFolded(ids => {
      const next = new Set(ids);
      next.delete(id);
      return next;
    }),
    toggleRuns: (id: string) => setOpenRuns(ids => {
      const next = new Set(ids);
      if (!next.delete(id)) next.add(id);
      return next;
    }),
  }));
  const [selectedEdge, setSelectedEdge] = useState<{ id: string; x: number; y: number }>();
  const [hoverEdge, setHoverEdge] = useState<typeof selectedEdge>();
  const toggleEdge = useCallback((id: string, x: number, y: number) => {
    setHoverEdge(undefined);
    setSelectedEdge(current => current?.id === id ? undefined : { id, x, y });
  }, []);
  const edgeKey = useCallback((event: KeyboardEvent<Element>) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    const rect = event.currentTarget.getBoundingClientRect();
    toggleEdge(event.currentTarget.getAttribute('data-id')!, rect.x + rect.width / 2, rect.y + rect.height / 2);
  }, [toggleEdge]);
  useEffect(() => {
    if (!selectedEdge && !hoverEdge) return;
    const dismiss = (event: PointerEvent) => {
      if (!(event.target instanceof Element && event.target.closest('.react-flow__edge'))) setSelectedEdge(undefined);
    };
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') { setSelectedEdge(undefined); setHoverEdge(undefined); }
    };
    document.addEventListener('pointerdown', dismiss, true);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', dismiss, true);
      document.removeEventListener('keydown', escape);
    };
  }, [selectedEdge, hoverEdge]);
  const [openRuns, setOpenRuns] = useState<ReadonlySet<string>>(() => new Set());
  const { entries, all, places } = useMemo(() => runRows(saved, { open: openRuns, keep: related }), [saved, openRuns, related]);
  const placeOf = useRef(places);
  useLayoutEffect(() => { placeOf.current = places; }, [places]);
  const frames = useMemo(() => new Set(entries.flatMap(e => e.item.parentId ?? [])), [entries]);
  const focusCard = useRef<((id: string, reduced: boolean) => void) | null>(null);
  useAttention(all, cue, board, focusCard);
  // Only fold verified leaves present on entry. Keep saved placements intact.
  const [initiallyFolded, setInitiallyFolded] = useState(() => new Set(entries
    .filter(e => cardState(e) === 'verified' && !e.placement.folded && !frames.has(e.item.id) && !e.rows?.some(r => r.childId))
    .map(e => e.item.id)));
  const autoFold = (e: Entry) => initiallyFolded.has(e.item.id) && cardState(e) === 'verified'
    && !e.placement.folded && !frames.has(e.item.id) && !e.rows?.some(r => r.childId);
  // The server sorts by ID. Append arrivals within a rank so an unrelated
  // new ID cannot push existing cards sideways during a live refresh.
  const previousOrder = useRef(new Map<string, number>());
  const allCards = useMemo(() => {
    const order = previousOrder.current;
    return layout(entries).map(c => autoFold(c.entry) ? { ...c, height: 52 } : c)
      .sort((a, b) => (order.get(a.entry.item.id) ?? order.size) - (order.get(b.entry.item.id) ?? order.size));
  }, [entries, frames, initiallyFolded]);
  useLayoutEffect(() => {
    previousOrder.current = new Map(allCards.map((c, index) => [c.entry.item.id, index]));
  }, [allCards]);
  const byId = useMemo(() => new Map(all.map(e => [e.item.id, e])), [all]);
  const titles = useMemo(() => new Map(saved.map(({ item }) => [item.id, item.title])), [saved]);
  const filtered = needsMe || filter.length !== cardStates.length;
  const focus = related ? entries.find(e => e.item.id === related) : undefined;
  const { marked } = useChanges();
  const waiting = useMemo(() => needsMe ? carriers(needed ?? [], saved) : undefined, [needsMe, needed, saved]);
  // A folded card carries its descendants’ badges. Expanded parents should
  // not bypass the state filter merely because a child has an update.
  const passesState = useMemo(() => (entry: DisplayEntry) => {
    // A filter must never hide a run that waits for the operator.
    if (!waiting && (filter.includes(cardState(entry)) || entry.runs?.current.some(run => run.needs))) return true;
    return standsFor(entry.item.id, (waiting ?? marked).get(entry.item.id), places, !focus && entry.placement.folded);
  }, [filter, waiting, marked, focus, places]);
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
  const subset = useMemo(() => {
    if (focus) {
      // Include direct relatives even when a saved fold hides them.
      const onBoard = (id: string) => places.get(id)?.owner ?? id;
      const included = new Set([focus.item.parentId, ...(focus.dependencyIds ?? []).map(onBoard)]);
      // A run listed elsewhere can wait for this task.
      for (const e of all) if (places.has(e.item.id) && e.dependencyIds?.includes(focus.item.id)) included.add(onBoard(e.item.id));
      return entries.filter(e => e === focus || (!hidden.excluded.has(e.item.id) &&
        (included.has(e.item.id) || e.item.parentId === related || e.dependencyIds?.includes(focus.item.id))))
        .map(e => hidden.parents.get(e.item.id)?.entry ?? e)
        .map(entry => ({ entry, height: expandedHeight(entry), position: { x: 0, y: 0 } }));
    }
    if (!filtered) return allCards;
    return allCards.filter(c => !hidden.excluded.has(c.entry.item.id)).map(card => {
      const parent = hidden.parents.get(card.entry.item.id);
      return parent ? { ...card, entry: parent.entry, height: expandedHeight(parent.entry) } : card;
    });
  }, [allCards, hidden, filtered, focus, entries, all, places, related]);
  // Pick a lane budget on entry. Panning, zooming and opening a sheet
  // must never change the dependency ranks or wrap the active graph.
  const [flowWidth] = useState(() => Math.max(536, Math.min(1200, board.current?.clientWidth || window.innerWidth)));
  const [resourceHeights, setResourceHeights] = useState(() => new Map<string, number>());
  const measureResource = useCallback((id: string, height: number) => {
    setResourceHeights(prev => prev.get(id) === height ? prev : new Map(prev).set(id, height));
  }, []);
  const resources = useMemo(() => boardResources(externalNodes(prNodes, issueNodes, all), places).map(node =>
    ({ ...node, measuredHeight: resourceHeights.get(externalId(node)) })
  ), [prNodes, issueNodes, all, places, resourceHeights]);
  const vertical = useMemo(() => {
    const listed = all.filter(e => places.has(e.item.id));
    return flowLayout(subset, resources, flowWidth, [
      ...focus ? subset.map(card => card.entry) : entries.filter(e => !hidden.excluded.has(e.item.id)), ...listed], places);
  }, [subset, resources, flowWidth, focus, entries, all, places, hidden]);
  const { cards, boxes, owner } = vertical;
  // Most changes leave every box in place. Finding the ways around them again is slow.
  const plan = useKept(useMemo(() => ({ graph: vertical.graph, geometry: vertical.geometry }), [vertical]));
  const routes = useMemo(() => routeEdges(plan.graph, plan.geometry), [plan]);
  const [tick, setTick] = useState(0);
  const { active, summaries } = useMemo(() => parallelActivity(saved, workers), [saved, workers, tick]);
  useEffect(() => {
    if (!active.size) return;
    // Expire stale highlights even while polling is paused or disconnected.
    const until = Math.min(...Array.from(active.values(), w => w.until));
    const timer = window.setTimeout(() => setTick(n => n + 1), Math.max(0, until - Date.now()));
    return () => clearTimeout(timer);
  }, [active]);
  const depths = new Map<string, number>();
  const shown = new Set(cards.map(card => card.entry.item.id));
  const nodes = useReused(cards.map<CardNode>(({ entry, position, height }) => {
    const id = entry.item.id;
    const frame = boxes.get(id);
    const size = { width: vertical.geometry.get(id)!.width, height };
    let depth = 0;
    for (let at = id; owner.has(at); at = owner.get(at)!) depth++;
    depths.set(id, depth);
    const rows = frame ? frame.rows : entry.rows;
    // Only the names this card shows, so a new title elsewhere leaves it alone.
    const named = [...rows?.map(row => row.childId) ?? [], ...entry.dependencyIds ?? [], ...marked.get(id) ?? []];
    return {
      id, className: id === related ? 'focus-root' : undefined, type: 'card', data: { ...entry, ...callbacks, busy, titles: !reusing ? titles : new Map(named.flatMap(task => task && titles.has(task) ? [[task, titles.get(task)!]] : [])), lane: vertical.lanes.has(id), stacked: vertical.geometry.get(id)?.stacked, resourceSummary: vertical.summaries.get(id), reason: cardReason(entry, byId), worker: active.get(id), parallel: summaries.get(id), focused: !!focus, group: frame?.count, hiddenChildren: hidden.parents.get(id)?.badge,
        rollup: frame ? rolledUp(entry, byId, shown) : undefined,
        autoFolded: autoFold(entry),
        active: entry.runs && new Set(active.keys()),
        rows },
      ...size, measured: size, position, zIndex: depth,
    };
  }));
  const resourceZ = Math.max(0, ...depths.values()) + 2;
  const pulls = useReused(resourceNodes(resources, vertical, resourceZ, measureResource));
  const boxed = useMemo(() => [...nodes, ...pulls], [nodes, pulls]);
  const visible = new Map(boxed.map(n => [n.id, n]));
  const name = (node: CardNode | PullNode) => node.type === 'pull' ? reference(node.data.pr) : node.data.item.title;
  const joinY = new Map<string, number>();
  for (const { kind, source, target } of vertical.graph.edges) {
    if (kind !== 'dependency') continue;
    const box = vertical.geometry.get(source)!;
    joinY.set(target, Math.max(joinY.get(target) ?? 0, box.y + box.height));
  }
  const tip = selectedEdge ?? hoverEdge;
  const tipped = !!tip && vertical.graph.edges.some(edge => edge.id === tip.id);
  const edges = useReused(vertical.graph.edges.map<Edge>(({ id, kind, source, target: gate, boundaryId, taskId, label }) => {
    const target = boundaryId ?? gate;
    const from = visible.get(source)!;
    const to = visible.get(target)!;
    const shared = kind === 'delivery' || kind === 'tracking';
    const condition = from.type === 'pull' && from.data.pr.links.find(l => l.taskId === taskId)?.condition;
    const title = titles.get(taskId) ?? name(to);
    const explanation = kind === 'tracking' ? title + ' tracks ' + name(from) + ' without a requirement'
      : kind === 'delivery' ? title + (condition === 'publication' ? ' requires publication of ' : ' requires ' + condition + ' on ') + name(from)
      : name(visible.get(gate)!) + ' waits for ' + name(from);
    const ports = anchors(from, to);
    if (kind === 'tracking' && (to.position.y - from.position.y - from.height! > 64 || ports.sourceHandle === 'up')) {
      ports.sourceHandle = 'left';
      ports.targetHandle = 'waits';
    }
    const route = routes.get(id);
    return {
      id, source, target, ...ports, data: { task: taskId, route: route && roundedPath(route), joinY: kind === 'dependency' ? joinY.get(target) : undefined },
      zIndex: kind === 'dependency' ? Math.max(depths.get(source) ?? 0, depths.get(target) ?? 0) : resourceZ - 1,
      type: shared ? 'pull' : 'dependency',
      className: (kind === 'tracking' ? 'tracking' : kind === 'order' ? 'flow-line delivery-order-edge' : 'flow-line')
        + (!tipped ? '' : id === tip.id ? ' edge-pinned' : ' edge-muted'),
      ariaLabel: label ?? explanation,
      markerEnd: kind === 'tracking' ? undefined :
        { type: MarkerType.ArrowClosed, color: 'var(--flow-line)', width: 16, height: 16 },
      focusable: true, ariaRole: 'button', domAttributes: { 'aria-pressed': selectedEdge?.id === id,
        'data-from': source, 'data-to': target,
        onKeyDown: edgeKey },
    };
  }));
  const activeEdge = tip && edges.find(edge => edge.id === tip.id);
  useEffect(() => {
    if (tip && !activeEdge) { setSelectedEdge(undefined); setHoverEdge(undefined); }
  }, [tip, activeEdge?.id]);
  return (
    <ReactFlow<CardNode | PullNode> nodes={boxed} edges={edges} nodeTypes={nodeTypes} defaultViewport={camera} fitView={!camera && !!focus} fitViewOptions={autoFit}
      onInit={flow => {
        focusCard.current = (id, reduced) => {
          void flow.fitView({ ...autoFit, nodes: [{ id }], duration: reduced ? 0 : 350 });
        };
        jump.current = id => {
          const node = flow.getNode(id) ?? flow.getNode(placeOf.current.get(id)?.owner ?? '');
          if (node) void flow.setCenter(node.position.x + node.width! / 2, node.position.y + node.height! / 2, { zoom: 1 });
        };
      }}
      panOnDrag zoomOnPinch zoomOnDoubleClick={false} nodesDraggable={false} nodesFocusable={false} nodesConnectable={false}
      edgeTypes={edgeTypes}
      onMoveStart={() => { setHoverEdge(undefined); setSelectedEdge(undefined); setGesturing(true); }} onMoveEnd={() => setGesturing(false)}
      onEdgeMouseEnter={(event, edge) => {
        setHoverEdge({ id: edge.id, x: event.clientX, y: event.clientY });
      }}
      onEdgeMouseLeave={() => setHoverEdge(undefined)}
      onEdgeClick={(event, edge) => {
        const { clientX: x, clientY: y } = event;
        toggleEdge(edge.id, x, y);
      }}
      elementsSelectable={false} selectionKeyCode={null} deleteKeyCode={null} minZoom={0.01} maxZoom={2}
      proOptions={{ hideAttribution: true }}
      >
      {tip && activeEdge && (
        <div role="tooltip" className="edge-tip" style={{
          left: `clamp(8px, ${tip.x - 140}px, 100vw - 288px)`,
          ...(tip.y < window.innerHeight / 2
            ? { top: tip.y + 14 } : { bottom: window.innerHeight - tip.y + 14 }),
        }}>
          <strong>{activeEdge.source.startsWith('npm:') ? 'npm release' : activeEdge.source.startsWith('issue:') ? 'Issue' : activeEdge.type === 'pull' ? 'Pull request' : 'Prerequisite'}</strong>
          {activeEdge.ariaLabel}
        </div>
      )}
      <Background gap={20} size={1} color="var(--dots)" />
      {!nodes.length && <div className="empty filter-empty" role="status">
        {needsMe ? needed ? 'Nothing in this space needs you.' : 'Checking what needs you…' :
          (filter.length ? 'No visible cards match the selected states.' : 'No states selected.') + ' Select all states to see all cards.'}
      </div>}
      <Camera dockedTask={dockedTask && (places.get(dockedTask)?.root ?? dockedTask)} recordCamera={recordCamera} restored={!!camera} readFromTop={!camera && !focus}
        setGesturing={setGesturing} related={focus?.item.id} clearRelated={clearRelated} hidden={!nodes.length} shown={needsMe ? 'needs-me' : filter.join()} />
    </ReactFlow>
  );
}
