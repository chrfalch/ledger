import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { evaluateDelivery } from '../core/pr-delivery.js';
import type { PrCondition, PrLink } from '../core/pr-requirements.js';
import type { PlanningStore } from '../core/planning.js';
import { readJournal } from './journal.js';
import type { Followed } from './store.js';

// The one change that each delivery condition waits for.
const expected: Record<PrCondition, string> = { merge: 'state', checks: 'checks', review: 'reviews', approval: 'reviews' };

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

    if (!link.condition || changes[0] !== expected[link.condition]) return false;
    // Required checks can pass while other checks fail.
    if (link.condition === 'checks' && !/^(success|passed)$/i.test(observation.checks)) return false;
    // A submitted review can satisfy the gate while requesting changes.
    if ((link.condition === 'review' || link.condition === 'approval') && (!changedReviews?.length ||
        !changedReviews.every(state => state === 'APPROVED') ||
        observation.reviewEvidence?.decision !== 'APPROVED')) return false;
    return evaluateDelivery(link, record, observation.at).outcome === 'satisfied';
  });
}

type Row = Record<string, SQLOutputValue>;
// One rule for every reader of the journal: expected deliveries, the operator's
// own activity, check reruns without a new result, and events that a report, an
// observed end or a round decision already covers. All of it is derived, so
// later events stay unread and a corrected report brings its events back.
export function quietEvents(db: DatabaseSync, store: PlanningStore, links: PrLink[], journal = readJournal(db)): (n: Row) => boolean {
  const byPull = new Map<string, PrLink[]>();
  for (const link of links) {
    const key = link.pr.repoId + '#' + link.pr.number;
    byPull.set(key, [...(byPull.get(key) ?? []), link]);
  }
  const read = db.prepare('SELECT body FROM github_changes WHERE cursor=?');
  type Decision = { space: string; last: number };
  let handled: { reports: Map<string, number>; ended: Map<string, number>; decisions: Map<string, Decision[]> } | undefined;
  // Each decision covers the rows up to the last one it could have seen.
  function decided() {
    const { reports, ended, decisions } = store.handled();
    const found = new Map<string, Decision[]>();
    for (const d of decisions) {
      const key = d.repoId + '#' + d.number;
      // Without an observation of the decided head, the order is unknown.
      const last = journal.subject('observe', key)?.entries.filter(e => e.head === d.head && e.at <= d.at).at(-1);
      if (last) found.set(key, [...(found.get(key) ?? []), { space: d.space, last: last.cursor }]);
    }
    return { reports, ended, decisions: found };
  }
  return n => {
    const event = journal.facts.get(Number(n.cursor));
    if (!event) throw Error('Unknown journal row');
    const { cursor, subject } = event;
    if (event.own || event.rerun) return true;
    // Only an expected change needs the whole row. The caller may not have read it.
    const own = event.change && byPull.get(subject.pull)?.filter(link => link.taskId === n.task && link.condition && expected[link.condition] === event.change);
    if (own && own.length && quietDelivery(n.body === undefined ? { ...n, ...read.get(cursor) } : n, own)) return true;
    handled ??= decided();
    const task = String(n.task);
    if (event.at <= (handled.reports.get(task) ?? -1)) return true;
    // Ledger ended the card with this, and nobody has seen the rest.
    if (event.only && event.at <= (handled.ended.get(task) ?? -1)) return true;
    // The merge or close itself is still news.
    if (subject.ended > cursor) return true;
    if (n.kind === 'issue') return false;
    return !!handled.decisions.get(subject.pull)?.some(d => {
      if (cursor > d.last) return false;
      const placement = store.getPlacement(d.space, task);
      return !!placement && !('removed' in placement);
    });
  };
}
