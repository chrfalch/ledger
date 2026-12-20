import { Handle, MarkerType, Position, useUpdateNodeInternals, type Edge, type Node, type NodeProps } from '@xyflow/react';
import { createPortal } from 'react-dom';
import { useLayoutEffect, useState, useRef, useId } from 'react';
import { IssueReference, issueState } from './IssueReference';
import { CiStatus, Icon, PrReference } from './ChangeVisual';
import './pull-requests.css';

import { externalHeight, externalId, pullSize, type ExternalNode } from './flow';
const { width } = pullSize;

type Toggle = (id: string, x: number, y: number) => void;
type Measure = (id: string, height: number) => void;
const orderPorts = {
  up: ['source', Position.Top], children: ['source', Position.Bottom],
  left: ['source', Position.Left], prerequisite: ['source', Position.Right],
  parent: ['target', Position.Top], below: ['target', Position.Bottom],
  waits: ['target', Position.Left], right: ['target', Position.Right],
} as const;
export type PullNode = Node<{ ports?: Set<keyof typeof orderPorts>; pr: ExternalNode; measure?: Measure; handles: string[]; side: boolean }, 'pull'>;

export const reference = (node: ExternalNode) => 'npm' in node
  ? node.npm.name + '@' + node.npm.version : node.repo + '#' + node.number;

function content(pr: ExternalNode) {
  if ('npm' in pr) {
    const { name, version, status, checkedAt } = pr.npm;
    const state = {
      unknown: 'Publication unknown', missing: 'Not published', published: 'Published',
      withdrawn: 'Withdrawn', changed: 'Integrity changed', unavailable: 'Unavailable', stale: 'Stale',
    }[status];
    return {
      kind: 'npm', label: 'npm release ' + reference(pr), title: name,
      header: <div className="npm-release-header">
        <a className="npm-release-link" href={`https://www.npmjs.com/package/${name}/v/${version}`}
          target="_blank" rel="noopener noreferrer" aria-label={'Open ' + reference(pr) + ' on npm'}>
          <svg aria-hidden="true" viewBox="0 0 16 5" width="36" height="11.25" fill="currentColor">
            <path d="M0 0h4v4H3V1H2v3H0Z" />
            <path fillRule="evenodd" d="M5 0h4v4H7v1H5ZM7 1v2h1V1Z" />
            <path d="M10 0h6v4h-1V1h-1v3h-1V1h-1v3h-2Z" />
          </svg>
        </a>
        <span className="pr-state" data-release={status}>{status === 'unknown' ? 'Unknown' : state}</span>
      </div>,
      signals: <span>v{version}</span>,
      releaseStatus: state,
      date: checkedAt, fresh: status !== 'stale' && status !== 'unavailable',
    };
  }
  const issue = pr.issue;
  const status = pr.fresh ? pr : pr.lastKnown;
  const state = status?.state ?? 'unknown';
  return {
    kind: issue ? 'issue' : 'pr', label: (issue ? 'Issue ' : '') + reference(pr), title: pr.title || 'Title unavailable',
    header: issue ? <IssueReference issue={issue} compact /> : <PrReference label={'#' + pr.number} url={'https://github.com/' + pr.repo + '/pull/' + pr.number}
      openLabel="Ready for review"
      state={state === 'draft' ? 'open' : state === 'unknown' ? undefined : state} draft={state === 'draft'} />,
    signals: issue ? <><span>{issueState(issue)}</span><span>Tracking only</span></> : <>
      <CiStatus value={status?.checks} stale={!!status && !pr.fresh} />
      <span><Icon name="code-review" />Reviews · {status?.reviews ?? 'Unknown'}</span>
    </>,
    // A confirmed merge is permanent. CI and review data can still age.
    cachedMerge: !issue && !pr.fresh && state === 'merged',
    fresh: pr.fresh, date: pr.observedAt,
  };
}

export function PullRequest({ id, data: { pr, handles, side, measure, ports } }: NodeProps<PullNode>) {
  const update = useUpdateNodeInternals();
  const layout = [...handles, ...ports ?? []].join('/');
  useLayoutEffect(() => update(id), [id, layout, side, update]);
  const { label, kind, title, header, signals, releaseStatus, fresh, cachedMerge, date: observedAt } = content(pr);
  const card = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const el = card.current;
    if (!el || !measure) return;
    // Use unscaled CSS pixels so zooming never changes the graph layout.
    const resize = () => { if (el.offsetHeight) measure(id, el.offsetHeight); };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(el);
    return () => observer.disconnect();
  }, [id, measure]);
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
  const date = observedAt == null ? undefined : new Date(observedAt);
  const freshness = date ? (fresh ? 'Checked' : cachedMerge || kind === 'npm' ? 'Last check' : 'Stale') : 'Not checked';
  const checked = date ? freshness + ' · ' + date.toLocaleString() : freshness;
  return <article data-stale={(!fresh && !cachedMerge) || undefined} ref={card} className={`pull-node nodrag nopan ${kind}-node`} aria-label={label}>
    {header}
    <button type="button" className="pull-summary" aria-label={'Details for ' + label} aria-describedby={tip ? tipId : undefined}
      onPointerEnter={e => { if (e.pointerType === 'mouse') show(); }}
      onPointerLeave={e => { if (e.pointerType === 'mouse') setTip(undefined); }}
      onBlur={() => setTip(undefined)} onFocus={e => { if (e.currentTarget.matches(':focus-visible')) show(); }}
      onPointerDown={e => { touch.current = e.pointerType === 'touch'; }}
      onClick={e => { if (tip && (touch.current || !e.detail)) setTip(undefined); else show(); }}>
      <strong>{title}</strong>
      <span className="pull-signals">
        {signals}
        <span>{date ? freshness + ' · ' + date.toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' }) : freshness}</span>
      </span>
    </button>
    {tip && createPortal(<div role="tooltip" className="edge-tip pull-tip" id={tipId} style={{
      left: Math.max(8, Math.min(tip.left, window.innerWidth - 288)),
      ...(tip.top > window.innerHeight / 2 ? { bottom: window.innerHeight - tip.top + 8 } : { top: tip.bottom + 8 }),
    }}>
      <strong>{label}</strong>{kind !== 'npm' && title}
      <small className="pull-tip-signals">{signals}{releaseStatus && <span>{releaseStatus}</span>}<span>{checked}</span></small>
    </div>, document.body)}
    {ports && [...ports].map(port => {
      const [type, position] = orderPorts[port];
      return <Handle key={port} className="order-port" id={port} type={type} position={position} isConnectable={false} />;
    })}
    {handles.map((handle, i) => <Handle key={handle} id={handle} type="target" position={side ? Position.Left : Position.Top}
      isConnectable={false} style={{ [side ? 'top' : 'left']: (i + 1) * 100 / (handles.length + 1) + '%' }} />)}
  </article>;
}

// A derived band fits inside the existing task width. Only actual task cards
// participate in saved layouts, frame counts, dragging and agent selection.
export function pullGraph(prs: ExternalNode[], tasks: Node[], titles: Map<string, string>, toggle: Toggle, selected?: string, inline?: Map<string, { x: number; y: number }>, measure?: Measure) {
  const nodes: PullNode[] = [];
  const edges: Edge[] = [];
  if (!tasks.length || !prs.length) return { nodes, edges };
  const visible = new Map(tasks.map(node => [node.id, node]));
  // Keep lines behind the PR cards even when their tasks are nested.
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
  }).filter(p => p.links.length).sort((a, b) => a.x - b.x || (
    'npm' in a.pr || 'npm' in b.pr ? externalId(a.pr).localeCompare(externalId(b.pr))
      : a.pr.repoId.localeCompare(b.pr.repoId) || a.pr.number - b.pr.number));
  for (const { pr, links, x } of sorted) {
    const pullId = externalId(pr);
    const point = inline?.get(pullId);
    const side = !!point;
    const handles = links.map(({ taskId, condition }) => {
      const title = titles.get(taskId)!;
      const id = pullId + ':' + taskId;
      const ref = reference(pr);
      const explanation = condition === 'publication' ? title + ' requires publication of ' + ref
        : condition ? title + ' requires ' + condition + ' on ' + ref : title + ' tracks ' + ref + ' without a requirement';
      edges.push({ id, source: taskId, target: pullId, sourceHandle: side ? 'prerequisite' : 'children', targetHandle: id,
        focusable: true, ariaRole: 'button',
        domAttributes: { 'aria-pressed': selected === id, onKeyDown: event => {
          if (event.key !== 'Enter' && event.key !== ' ') return;
          event.preventDefault();
          const rect = event.currentTarget.getBoundingClientRect();
          toggle(id, rect.x + rect.width / 2, rect.y + rect.height / 2);
        } },
        type: 'pull', className: condition ? 'dependency' : 'tracking', ariaLabel: explanation,
        zIndex: visible.get(taskId)!.zIndex, markerEnd: condition ? { type: MarkerType.ArrowClosed,
          color: 'var(--dependency)', markerUnits: 'userSpaceOnUse', width: 28, height: 28 } : undefined });
      return id;
    });
    const col = next.reduce((best, y, i) => y < next[best] || (y === next[best] &&
      Math.abs(left + i * (width + 36) - x) < Math.abs(left + best * (width + 36) - x)) ? i : best, 0);
    const size = { width, height: externalHeight(pr) };
    nodes.push({ id: pullId, zIndex, type: 'pull', draggable: false, selectable: false, data: { pr, handles, side, measure: 'npm' in pr ? measure : undefined },
      ...size, measured: size, position: point ?? { x: left + col * (width + 36), y: next[col] } });
    if (!side) next[col] += size.height + 44;
  }
  return { nodes, edges };
}
