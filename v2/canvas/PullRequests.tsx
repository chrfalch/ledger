import { Handle, MarkerType, Position, useUpdateNodeInternals, type Edge, type Node, type NodeProps } from '@xyflow/react';
import { createPortal } from 'react-dom';
import { useLayoutEffect, useState, useRef, useId } from 'react';
import type { PrNode } from '../core/pr-graph.js';
import { Icon, PrReference } from './ChangeVisual';
import './pull-requests.css';

const width = 188;
const height = 98;
const labelPitch = 34;
const labelOffset = (i: number) => labelPitch * Math.floor(i / 2);

type Relation = { id: string; label: string; explanation: string };
type Toggle = (id: string, x: number, y: number) => void;
export type PullNode = Node<{ pr: PrNode; relations: Relation[]; toggle: Toggle; selected?: string }, 'pull'>;

export function PullRequest({ id, data: { pr, relations, toggle, selected } }: NodeProps<PullNode>) {
  const update = useUpdateNodeInternals();
  const handles = relations.map(r => r.id).join('/');
  useLayoutEffect(() => update(id), [id, handles, update]);
  const label = pr.repo + '#' + pr.number;
  const card = useRef<HTMLElement>(null);
  const tipId = useId();
  const touch = useRef(false);
  const [tip, setTip] = useState<DOMRect>();
  const show = () => setTip(card.current!.getBoundingClientRect());
  useLayoutEffect(() => {
    if (!tip) return;
    const close = () => setTip(undefined);
    const outside = (e: PointerEvent) => { if (!card.current?.contains(e.target as globalThis.Node)) close(); };
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', escape);
    window.addEventListener('resize', close);
    window.addEventListener('wheel', close);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('keydown', escape);
      window.removeEventListener('resize', close);
      window.removeEventListener('wheel', close);
    };
  }, [tip]);
  const date = pr.observedAt == null ? undefined : new Date(pr.observedAt);
  const freshness = date ? (pr.fresh ? 'Checked' : 'Stale') : 'Not checked';
  const checked = date ? freshness + ' · ' + date.toLocaleString() : freshness;
  return <article ref={card} className="pull-node nodrag nopan" aria-label={label}>
    <PrReference label={'#' + pr.number} url={'https://github.com/' + pr.repo + '/pull/' + pr.number}
      state={pr.state === 'draft' ? 'open' : pr.state === 'unknown' ? undefined : pr.state} draft={pr.state === 'draft'} />
    <button type="button" className="pull-summary" aria-label={'Details for ' + label} aria-describedby={tip ? tipId : undefined}
      onPointerEnter={e => { if (e.pointerType === 'mouse') show(); }}
      onPointerLeave={e => { if (e.pointerType === 'mouse') setTip(undefined); }}
      onBlur={() => setTip(undefined)} onFocus={e => { if (e.currentTarget.matches(':focus-visible')) show(); }}
      onPointerDown={e => { touch.current = e.pointerType === 'touch'; }}
      onClick={e => { if (tip && (touch.current || !e.detail)) setTip(undefined); else show(); }}>
      <strong>{pr.title || 'Title unavailable'}</strong>
      <span className="pull-signals">
        {!pr.fresh ? freshness : <>
          <span><Icon name="checklist" />{pr.checks ? pr.checks[0] + pr.checks.slice(1).toLowerCase() : 'Unknown'}</span>
          <span><Icon name="code-review" />{pr.reviews ?? 'Unknown'}</span>
        </>}
      </span>
    </button>
    {tip && createPortal(<div role="tooltip" className="edge-tip pull-tip" id={tipId} style={{
      left: Math.max(8, Math.min(tip.left, window.innerWidth - 288)),
      ...(tip.top > window.innerHeight / 2 ? { bottom: window.innerHeight - tip.top + 8 } : { top: tip.bottom + 8 }),
    }}>
      <strong>{label}</strong>{pr.title || 'Title unavailable'}
      <small>Checks · {pr.checks ?? 'Unknown'}<br />Reviews · {pr.reviews ?? 'Unknown'}<br />{checked}</small>
    </div>, document.body)}
    {relations.map(({ id, label, explanation }, i) => <div key={id}>
      <Handle id={id} type="target" position={Position.Top} isConnectable={false}
        style={{ left: landing(i, relations.length) }} />
      <button type="button" className="pull-condition" data-tracking={label === 'Tracking'}
        style={{ left: landing(i, relations.length), bottom: `calc(100% + ${20 + labelOffset(i)}px)` }}
        aria-label={explanation} aria-pressed={selected === id} onClick={event => {
        const rect = event.currentTarget.getBoundingClientRect();
        toggle(id, rect.x + rect.width / 2, rect.y + rect.height / 2);
      }}>{label}</button>
    </div>)}
  </article>;
}

function landing(i: number, count: number) {
  if (count === 1) return '50%';
  // Stagger additional pairs so shared PRs keep distinct arrowheads.
  const rows = Math.ceil(count / 2);
  const spread = Math.min(10, 24 / Math.max(1, rows - 1));
  const offset = (Math.floor(i / 2) - (rows - 1) / 2) * spread;
  return `calc(${i % 2 ? 75 : 25}% + ${offset}px)`;
}

// A derived band fits inside the existing task width. Only actual task cards
// participate in saved layouts, frame counts, dragging and agent selection.
export function pullGraph(prs: PrNode[], tasks: Node[], titles: Map<string, string>, toggle: Toggle, selected?: string) {
  const nodes: PullNode[] = [];
  const edges: Edge[] = [];
  if (!tasks.length || !prs.length) return { nodes, edges };
  const visible = new Map(tasks.map(node => [node.id, node]));
  // The condition chips sit over the edges, including nested tasks' hit areas.
  const zIndex = Math.max(...tasks.map(n => n.zIndex ?? 0)) + 1;
  const left = Math.min(...tasks.map(n => n.position.x));
  const right = Math.max(...tasks.map(n => n.position.x + n.width!));
  const columns = Math.min(prs.length, Math.max(1, Math.floor((right - left + 36) / (width + 36))));
  const bottom = Math.max(...tasks.map(n => n.position.y + n.height!)) + 88;
  const next = Array<number>(columns).fill(bottom);
  const sorted = prs.map(pr => {
    const links = pr.links.filter(link => visible.has(link.taskId));
    const x = links.reduce((sum, link) => sum + visible.get(link.taskId)!.position.x, 0) / Math.max(1, links.length);
    return { pr, links, x };
  }).filter(p => p.links.length).sort((a, b) => a.x - b.x || a.pr.repoId.localeCompare(b.pr.repoId) || a.pr.number - b.pr.number);
  for (const { pr, links, x } of sorted) {
    const pullId = 'pr:' + pr.repoId + ':' + pr.number;
    const relations = links.map(({ taskId, condition }) => {
      const title = titles.get(taskId)!;
      const id = pullId + ':' + taskId;
      const ref = pr.repo + '#' + pr.number;
      const explanation = condition ? title + ' requires ' + condition + ' on ' + ref : title + ' tracks ' + ref + ' without a requirement';
      edges.push({ id, source: taskId, target: pullId, sourceHandle: 'children', targetHandle: id,
        data: { stem: 52 + labelOffset(links.length - 1) },
        type: 'pull', className: condition ? 'dependency' : 'tracking', ariaLabel: explanation,
        zIndex: visible.get(taskId)!.zIndex, markerEnd: condition ? { type: MarkerType.ArrowClosed,
          color: 'var(--dependency)', width: 16, height: 16 } : undefined });
      return { id, label: condition ?? 'Tracking', explanation };
    });
    const col = next.reduce((best, y, i) => y < next[best] || (y === next[best] &&
      Math.abs(left + i * (width + 36) - x) < Math.abs(left + best * (width + 36) - x)) ? i : best, 0);
    const size = { width, height };
    next[col] += labelOffset(links.length - 1);
    nodes.push({ id: pullId, zIndex, type: 'pull', draggable: false, selectable: false, data: { pr, relations, toggle, selected },
      ...size, measured: size, position: { x: left + col * (width + 36), y: next[col] } });
    next[col] += size.height + 72;
  }
  return { nodes, edges };
}
