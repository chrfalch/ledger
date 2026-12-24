import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { evaluateDelivery } from '../core/pr-delivery.js';
import type { PrLink } from '../core/pr-requirements.js';
import type { PlanningStore } from '../core/planning.js';
import type { Failed } from './evidence.js';
import type { Followed } from './store.js';

// The same observation may be expected by one task and news to another.
// Evaluate the journal entry at observation time so rereading it later cannot
// resurrect a badge when the freshness window expires. Never write a receipt.
export function quietDelivery(n: Record<string, SQLOutputValue>, links: PrLink[]): boolean {
  if (n.kind !== 'observe' || !links.length) return false;
  const record: Followed = JSON.parse(String(n.body));
  const { observation, changes, changedReviews } = record;
  if (!observation || record.reopened || changes?.length !== 1) return false;

  return links.some(link => {
    if (link.taskId !== n.task || link.removed || link.kind !== 'delivery' ||
        link.pr.repoId !== record.repoId || link.pr.number !== record.number ||
        !(Number(n.cursor) > (link.afterCursor ?? 0))) return false;

    switch (link.condition) {
      case 'merge':
        if (changes[0] !== 'state') return false;
        break;
      case 'checks':
        // Required checks can pass while other checks fail.
        if (changes[0] !== 'checks' || !/^(success|passed)$/i.test(observation.checks)) return false;
        break;
      case 'review':
      case 'approval':
        // A submitted review can satisfy the gate while requesting changes.
        if (changes[0] !== 'reviews' || !changedReviews?.length ||
            !changedReviews.every(state => state === 'APPROVED') ||
            observation.reviewEvidence?.decision !== 'APPROVED') return false;
        break;
      default:
        return false;
    }
    return evaluateDelivery(link, record, observation.at).outcome === 'satisfied';
  });
}

type Row = Record<string, SQLOutputValue>;
type Entry = { cursor: number; at: number; head?: string; ended: boolean; rerun: boolean };

type Checks = { checks: string; failed?: Failed; required?: string[] };
const running = (c: Checks) => ['PENDING', 'EXPECTED'].includes(c.checks);
const settled = (c: Checks) => ['SUCCESS', 'FAILURE', 'ERROR', 'CANCELLED', 'ACTION_REQUIRED'].includes(c.checks);

// Undefined unless every failing job is named. At most ten names are stored.
function failedJobs({ failed }: Checks) {
  if (!failed || failed.count !== failed.jobs.length || failed.jobs.some(job => job.name === 'Unnamed job')) return;
  return failed.jobs.map(job => job.name).sort();
}

// Whether a check result adds nothing to the last settled one at the same head.
function repeats(next: Checks, last?: Checks) {
  const sameRequired = JSON.stringify(next.required) === JSON.stringify(last?.required);
  const jobs = failedJobs(next);
  const before = last && failedJobs(last);
  if (running(next)) {
    // Required checks can fail or all pass while other checks still run.
    const gate = next.required;
    if (gate && (gate.includes('failed') || gate.every(r => r === 'passed')) && !sameRequired) return false;
    return !next.failed || (!!jobs && !!before && jobs.every(name => before.includes(name)));
  }
  if (!last || !settled(next) || next.checks !== last.checks || !sameRequired) return false;
  return !['FAILURE', 'ERROR'].includes(next.checks) || (!!jobs && JSON.stringify(jobs) === JSON.stringify(before));
}

const subject = (kind: unknown, record: { repoId: string; number: number }) =>
  (kind === 'issue' ? 'issue:' : 'pr:') + record.repoId + '#' + record.number;

// One rule for every reader of the journal: expected deliveries, the operator's
// own activity, check reruns without a new result, and events that a report, an
// observed end or a round decision already covers. All of it is derived, so
// later events stay unread and a corrected report brings its events back.
export function quietEvents(db: DatabaseSync, store: PlanningStore, links: PrLink[]): (n: Row) => boolean {
  let history: Map<string, Entry[]> | undefined;
  let handled: ReturnType<PlanningStore['handled']> | undefined;
  function read() {
    const all = new Map<string, Entry[]>();
    // The last settled checks at the current head of each PR, in journal order.
    const results = new Map<string, { head: string; last?: Checks }>();
    for (const row of db.prepare(`SELECT cursor,kind,body FROM github_changes
      WHERE kind IN ('observe','gap','reconnect','issue') ORDER BY cursor`).iterate()) {
      const r = JSON.parse(String(row.body));
      const state = r.observation?.state ?? r.state;
      const key = subject(row.kind, r);
      const entries = all.get(key) ?? [];
      let rerun = false;
      const o = r.observation;
      // A gap repeats the observation before it, so it settles nothing.
      if (o && (row.kind === 'observe' || row.kind === 'reconnect')) {
        const result = { checks: o.checks, failed: o.failed, required: o.checksEvidence?.required };
        const known = results.get(key);
        const last = known?.head === o.head ? known?.last : undefined;
        const repeated = repeats(result, last);
        rerun = repeated && row.kind === 'observe' && !r.reopened && r.changes?.length === 1 && r.changes[0] === 'checks';
        // News during a run, or an unknown result, ends the comparison.
        results.set(key, { head: o.head, last: settled(result) ? result : repeated ? last : undefined });
      }
      entries.push({
        rerun,
        cursor: Number(row.cursor),
        at: Number(r.gapAt ?? r.observation?.at ?? r.at),
        head: r.observation?.head,
        ended: (state === 'merged' || state === 'closed') &&
          !!r.changes?.includes(row.kind === 'issue' ? 'closed' : 'state'),
      });
      all.set(key, entries);
    }
    return all;
  }
  return n => {
    if (quietDelivery(n, links)) return true;
    const record = JSON.parse(String(n.body));
    if (record.own === true) return true;
    history ??= read();
    handled ??= store.handled();
    const cursor = Number(n.cursor);
    const task = String(n.task);
    const entries = history.get(subject(n.kind, record)) ?? [];
    const event = entries.find(e => e.cursor === cursor);
    if (!event) return false;
    if (event.rerun) return true;
    if (event.at <= (handled.reports.get(task) ?? -1)) return true;
    // The merge or close itself is still news.
    if (entries.some(e => e.ended && e.cursor > cursor)) return true;
    if (n.kind === 'issue') return false;
    return handled.decisions.some(d => {
      if (d.repoId !== record.repoId || d.number !== record.number) return false;
      // Without an observation of the decided head, the order is unknown.
      const last = entries.filter(e => e.head === d.head && e.at <= d.at).at(-1);
      if (!last || cursor > last.cursor) return false;
      const placement = store.getPlacement(d.space, task);
      return !!placement && !('removed' in placement);
    });
  };
}
