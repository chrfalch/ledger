import { Handle, MarkerType, Position, useUpdateNodeInternals, type Edge, type Node, type NodeProps } from '@xyflow/react';
import { useLayoutEffect } from 'react';
import type { PrNode } from '../core/pr-graph.js';
import { PrReference } from './ChangeVisual';
import { width } from './layout';
import './pull-requests.css';

type Relation = { id: string; title: string; label: string; explanation: string };
type Toggle = (id: string, x: number, y: number) => void;
export type PullNode = Node<{ pr: PrNode; relations: Relation[]; toggle: Toggle; selected?: string }, 'pull'>;

export function PullRequest({ id, data: { pr, relations, toggle, selected } }: NodeProps<PullNode>) {
  const update = useUpdateNodeInternals();
  const handles = relations.map(r => r.id).join('/');
  useLayoutEffect(() => update(id), [id, handles, update]);
  const label = pr.repo + '#' + pr.number;
  const date = pr.observedAt == null ? undefined : new Date(pr.observedAt);
  return <article className="pull-node nodrag nopan" aria-label={label}>
    <PrReference label={label} url={'https://github.com/' + pr.repo + '/pull/' + pr.number}
      state={pr.state === 'draft' ? 'open' : pr.state === 'unknown' ? undefined : pr.state} draft={pr.state === 'draft'} />
    <strong title={pr.title}>{pr.title || 'Title unavailable'}</strong>
    <span>Checks · {pr.checks ?? 'Unknown'}</span>
    <span>Reviews · {pr.reviews ?? 'Unknown'}</span>
    <span title={date?.toLocaleString()}>{date ? (pr.fresh ? 'Checked' : 'Stale') + ' · ' + date.toLocaleString() : 'Not checked'}</span>
    {relations.map(({ id, title, label, explanation }, i) => <div key={id}>
      <Handle id={id} type="source" position={Position.Top} isConnectable={false}
        style={{ left: (i + 1) * 100 / (relations.length + 1) + '%' }} />
      <button type="button" aria-label={explanation} aria-pressed={selected === id} onClick={event => {
        const rect = event.currentTarget.getBoundingClientRect();
        toggle(id, rect.x + rect.width / 2, rect.y + rect.height / 2);
      }}><b>{label}</b><span>→ {title}</span></button>
    </div>)}
  </article>;
}

// A derived band fits inside the existing task width. Only actual task cards
// participate in saved layouts, frame counts, dragging and agent selection.
export function pullGraph(prs: PrNode[], tasks: Node[], titles: Map<string, string>, toggle: Toggle, selected?: string) {
  const nodes: PullNode[] = [];
  const edges: Edge[] = [];
  if (!tasks.length || !prs.length) return { nodes, edges };
  const visible = new Map(tasks.map(node => [node.id, node]));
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
    const source = 'pr:' + pr.repoId + ':' + pr.number;
    const relations = links.map(({ taskId, condition }) => {
      const title = titles.get(taskId)!;
      const id = source + ':' + taskId;
      const ref = pr.repo + '#' + pr.number;
      const explanation = condition ? title + ' requires ' + condition + ' on ' + ref : title + ' tracks ' + ref + ' without a requirement';
      edges.push({ id, source, target: taskId, sourceHandle: id, targetHandle: 'below',
        type: 'pull', className: condition ? 'dependency' : 'tracking', ariaLabel: explanation,
        zIndex: visible.get(taskId)!.zIndex, markerEnd: { type: MarkerType.ArrowClosed,
          color: condition ? 'var(--dependency)' : 'var(--accent)', width: 16, height: 16 } });
      return { id, title, label: condition ?? 'Tracking', explanation };
    });
    const col = next.reduce((best, y, i) => y < next[best] || (y === next[best] &&
      Math.abs(left + i * (width + 36) - x) < Math.abs(left + best * (width + 36) - x)) ? i : best, 0);
    const size = { width, height: 146 + relations.length * 40 };
    nodes.push({ id: source, type: 'pull', draggable: false, selectable: false, data: { pr, relations, toggle, selected },
      ...size, measured: size, position: { x: left + col * (width + 36), y: next[col] } });
    next[col] += size.height + 44;
  }
  return { nodes, edges };
}
