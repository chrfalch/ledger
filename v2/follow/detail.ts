import { createHash } from 'node:crypto';
import type { SQLOutputValue } from 'node:sqlite';
import { parseReference } from './reference.js';
import type { Followed, Observation } from './store.js';
import type { Notice } from './work.js';

export type PullReference = { label: string; state?: Observation['state']; draft?: boolean };
export type Detail = PullReference & {
  text: string; url?: string; kind?: Notice['kind'] | 'observe' | 'gap' | 'reconnect';
  observedAt?: number; answered?: boolean; handled?: boolean; head?: string; checks?: string;
  changes?: string[]; reviewStates?: string[];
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
export function pullDetail(n: Record<string, SQLOutputValue>): Projected {
  const r: Followed = JSON.parse(String(n.body));
  const kind = n.kind as 'observe' | 'reconnect' | 'gap';
  const label = r.repo + '#' + r.number;
  const o = r.observation;
  const change = kind === 'gap' ? 'Observation gap' : kind === 'reconnect' ? 'Reconnected' :
    r.changes?.length ? 'Changed ' + r.changes.join(', ') : 'Following';
  const text = [change, o?.state, o?.head.slice(0,8), o && 'Checks ' + o.checks].filter(Boolean).join(' · ');
  const reviewStates = !r.changes && kind !== 'gap' ? o?.reviewStates : r.changedReviews;
  return { source: 'pr', cursor: Number(n.cursor), digest: fingerprint(kind, n.body),
    detail: { label, kind, text, url: parseReference(label).url,
      ...((r.gapAt ?? o?.at) !== undefined && { observedAt: r.gapAt ?? o?.at }),
      ...(o && { state: o.state, head: o.head.slice(0,8), checks: o.checks,
        ...(o.draft !== undefined && { draft: o.draft }) }),
      ...(r.changes && { changes: r.changes }), ...(reviewStates && { reviewStates }) } };
}
