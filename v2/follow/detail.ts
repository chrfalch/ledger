import type { PrLink } from '../core/pr-requirements.js';
import { evaluateDelivery } from '../core/pr-delivery.js';
import { createHash } from 'node:crypto';
import type { SQLOutputValue } from 'node:sqlite';
import type { Failed, Feedback } from './evidence.js';
import { parseReference } from './reference.js';
import type { Followed, Observation } from './store.js';
import type { Notice } from './work.js';

export type PullReference = { label: string; state?: Observation['state']; draft?: boolean };
export type Detail = PullReference & {
  quiet?: boolean; issue?: boolean; deliveryReason?: string; text: string; url?: string; kind?: Notice['kind'] | 'blocked' | 'decision' | 'observe' | 'gap' | 'reconnect';
  observedAt?: number; answered?: boolean; handled?: boolean; head?: string; checks?: string;
  changes?: string[]; reviewStates?: string[]; failed?: Failed; feedback?: Feedback[];
};
export type EventRef = { source: 'pr' | 'work'; cursor: number };
export type Projected = EventRef & { digest: string; detail: Detail };

function fingerprint(...fields: unknown[]) {
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

export function workDetail(n: Record<string, SQLOutputValue>): Projected {
  const kind = n.kind as Notice['kind'];
  return { source: 'work', cursor: Number(n.cursor), digest: fingerprint(n.id, n.space, kind, n.message),
    detail: { kind, label: kind, text: String(n.message), ...(kind === 'question' && { answered: !n.unanswered }) } };
}

export function pullReference(r: Followed): PullReference {
  const o = r.gapAt === null && r.observation;
  return { label: r.repo + '#' + r.number,
    ...(o && { state: o.state, ...(o.draft !== undefined && { draft: o.draft }) }) };
}

// Expose only display metadata. A review outcome belongs to its review, never the PR as a whole.
export function pullDetail(n: Record<string, SQLOutputValue>, links: PrLink[] = []): Projected {
  if (n.kind === 'issue') {
    const r = JSON.parse(String(n.body));
    const label = r.repo + '#' + r.number;
    const ref = parseReference(label);
    const url = 'https://github.com/' + ref.repo + '/issues/' + ref.number;
    const gap = r.gapAt != null;
    const changed = (r.changes as string[]).filter(field => !['closed', 'reason', 'reconnect'].includes(field));
    const kind = gap ? 'gap' : r.changes.includes('reconnect') ? 'reconnect' : 'observe';
    const text = gap ? 'Observation gap' : [kind === 'reconnect' && 'Reconnected',
      r.state, r.reason?.replaceAll('_', ' '), ...changed].filter(Boolean).join(' · ');
    return { source: 'pr', cursor: Number(n.cursor), digest: fingerprint(n.kind, n.body),
      detail: { issue: true, label, url, text, kind,
        observedAt: r.gapAt ?? r.at, changes: r.changes } };
  }
  const r: Followed = JSON.parse(String(n.body));
  const kind = n.kind as 'observe' | 'reconnect' | 'gap';
  const label = r.repo + '#' + r.number;
  const o = r.observation;
  const change = kind === 'gap' ? 'Observation gap' : kind === 'reconnect' ? 'Reconnected' :
    r.reopened ? 'Reopened' : r.changes?.length ? 'Changed ' + r.changes.join(', ') : 'Following';
  const reasons = links.filter(l => l.kind === 'delivery' && !l.removed &&
    l.pr.repoId === r.repoId && l.pr.number === r.number && Number(n.cursor) > (l.afterCursor ?? 0))
    .map(l => l.condition + ' · ' + evaluateDelivery(l, r, r.gapAt ?? o?.at ?? 0).reason);
  const deliveryReason = [...new Set(reasons)].join(' · ');
  const authors = [...new Set(r.feedback?.map(f => (f.author ?? 'unknown author') + (f.bot ? ' (bot)' : '')))].join(', ');
  const text = [deliveryReason, change + (authors && ' by ' + authors), o?.state, o?.head.slice(0,8), o && 'Checks ' + o.checks].filter(Boolean).join(' · ');
  const reviewStates = !r.changes && kind !== 'gap' ? o?.reviewStates : r.changedReviews;
  return { source: 'pr', cursor: Number(n.cursor), digest: fingerprint(kind, n.body),
    detail: { label, kind, text, ...(deliveryReason && { deliveryReason }), url: parseReference(label).url,
      ...((r.gapAt ?? o?.at) !== undefined && { observedAt: r.gapAt ?? o?.at }),
      ...(o && { state: o.state, head: o.head.slice(0,8), checks: o.checks,
        ...(o.draft !== undefined && { draft: o.draft }) }),
      ...(r.changes && { changes: r.changes }), ...(reviewStates && { reviewStates }),
      ...(o?.failed && { failed: o.failed }), ...(r.feedback && { feedback: r.feedback }) } };
}
