import { Handle, Position, type Node, type NodeProps } from '@xyflow/react';
import { createPortal } from 'react-dom';
import { useLayoutEffect, useState, useRef, useId } from 'react';
import { exactTime } from '../core/evidence-age.js';
import { AgoText } from './Ago';
import { IssueReference, issueState } from './IssueReference';
import { CiStatus, Icon, PrReference } from './ChangeVisual';
import './pull-requests.css';

import type { PrNode } from '../core/pr-graph.js';
import { deliveryRole, externalId, type flowLayout, type ExternalNode } from './flow';

type Measure = (id: string, height: number) => void;
const orderPorts = {
  up: ['source', Position.Top], children: ['source', Position.Bottom],
  left: ['source', Position.Left], prerequisite: ['source', Position.Right],
  parent: ['target', Position.Top], below: ['target', Position.Bottom],
  waits: ['target', Position.Left], right: ['target', Position.Right],
} as const;
export type PullNode = Node<{ role?: ReturnType<typeof deliveryRole>; compact?: boolean; pr: ExternalNode; measure?: Measure; }, 'pull'>;

export const reference = (node: ExternalNode) => 'npm' in node
  ? node.npm.name + '@' + node.npm.version : node.repo + '#' + node.number;

export function content(pr: ExternalNode) {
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
    author: issue ? undefined : pr.author,
    signals: issue ? <span>{issueState(issue)}</span> : <>
      <CiStatus value={status?.checks} stale={!!status && !pr.fresh} />
      <ReviewStatus status={status} />
      {state === 'open' && !status?.approvals?.length && !status?.changesRequested?.length &&
        <span><Icon name="code-review" />{status?.changesRequested ? 'Waiting for review' : 'Reviews unknown'}</span>}
    </>,
    // A confirmed merge is permanent. CI and review data can still age.
    cachedMerge: !issue && !pr.fresh && state === 'merged',
    fresh: pr.fresh, date: pr.observedAt,
  };
}

// Who decided what. As on GitHub, the check is green once a team member approved
// and grey before that. A request for changes no longer matters after the end.
export function ReviewStatus({ status }: { status?: PrNode['lastKnown'] }) {
  const { approvals = [], changesRequested = [], state } = status ?? {};
  return <>
    {approvals.length > 0 && <span className="approvers" data-team={approvals.some(a => a.team) || undefined}>
      <Icon name="check" />Approved · {approvals.map(a => '@' + a.login).join(', ')}</span>}
    {changesRequested.length > 0 && (state === 'open' || state === 'draft') && <span className="approvers" data-changes>
      <Icon name="x" />Changes requested · {changesRequested.map(login => '@' + login).join(', ')}</span>}
  </>;
}

export function PullRequest({ data: { pr, role, measure, compact }, id }: NodeProps<PullNode>) {
  const { label, kind, title, header, author, signals, releaseStatus, fresh, cachedMerge, date: observedAt } = content(pr);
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
  const checked = date ? freshness + ' · ' + exactTime(+date) : freshness;
  return <article data-compact={compact || undefined} data-stale={(!fresh && !cachedMerge) || undefined} ref={card} className={`pull-node nodrag nopan ${kind}-node`} aria-label={label}>
    {header}
    {author && !compact && <span className="pull-author" aria-label={'Author ' + author}>@{author}</span>}
    {role && !role.satisfied && <span className="resource-role">{role.label}</span>}
    <button type="button" className="pull-summary" aria-label={'Details for ' + label} aria-description={role?.label} aria-describedby={tip ? tipId : undefined}
      onPointerEnter={e => { if (e.pointerType === 'mouse') show(); }}
      onPointerLeave={e => { if (e.pointerType === 'mouse') setTip(undefined); }}
      onBlur={() => setTip(undefined)} onFocus={e => { if (e.currentTarget.matches(':focus-visible')) show(); }}
      onPointerDown={e => { touch.current = e.pointerType === 'touch'; }}
      onClick={e => { if (tip && (touch.current || !e.detail)) setTip(undefined); else show(); }}>
      <strong>{compact && 'npm' in pr ? reference(pr) : title}</strong>
      {compact && kind === 'pr' && !fresh && !cachedMerge && <span>{freshness}</span>}
      {compact && 'issue' in pr && pr.issue && <span>{issueState(pr.issue)}</span>}
      {!compact && <span className="pull-signals">
        {signals}
        <span>{freshness}{date && <> · <AgoText at={+date} /></>}</span>
      </span>}
    </button>
    {tip && createPortal(<div role="tooltip" className="edge-tip pull-tip" id={tipId} style={{
      left: Math.max(8, Math.min(tip.left, window.innerWidth - 288)),
      ...(tip.top > window.innerHeight / 2 ? { bottom: window.innerHeight - tip.top + 8 } : { top: tip.bottom + 8 }),
    }}>
      <strong>{label}</strong>{kind !== 'npm' && title}
      <small className="pull-tip-signals">{author && <span>@{author}</span>}{role && <span>{role.label}</span>}{signals}{releaseStatus && <span>{releaseStatus}</span>}<span>{checked}</span></small>
    </div>, document.body)}
    {Object.entries(orderPorts).map(([port, [type, position]]) =>
      <Handle key={port} className="order-port" id={port} type={type} position={position} isConnectable={false} />)}
  </article>;
}

export function resourceNodes(prs: ExternalNode[], layout: ReturnType<typeof flowLayout>, zIndex: number, measure: Measure) {
  const nodes: PullNode[] = [];
  const display = new Map(layout.graph.nodes.map(n => [n.id, n]));
  const entries = new Map(layout.cards.map(c => [c.entry.item.id, c.entry]));
  for (const pr of prs) {
    const id = externalId(pr);
    const box = layout.geometry.get(id);
    if (!box) continue;
    const { x, y, width, height } = box;
    const { sideOf, compact } = display.get(id)!;
    const role = deliveryRole(pr, sideOf ? entries.get(sideOf) : undefined);
    nodes.push({ id, zIndex, type: 'pull', draggable: false, selectable: false,
      data: { pr, measure, role, compact }, width, height, measured: { width, height }, position: { x, y } });
  }
  return nodes;
}
