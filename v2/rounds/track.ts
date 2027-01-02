import type { DatabaseSync } from 'node:sqlite';
import { asksOperator, displayStage } from '../core/parent-progress.js';
import type { PlanningStore, SpaceView } from '../core/planning.js';
import { prLinkKey } from '../core/pr-requirements.js';
import type { Update } from '../core/progress.js';
import { issueLinkKey, issueLinks, issueLinkTimes } from '../follow/issues.js';
import type { FollowStore, Observation } from '../follow/store.js';
import type { Sources } from '../server/changes.js';
import { github } from '../server/github.js';
import { access } from '../server/pr-inbox.js';
import { stableScope } from './journal.js';
import { digest } from './preview.js';

type Entry = SpaceView['entries'][number];
export type Scope = { operator: string; space: string; repo: string; repoId: string };
export type Subject = { kind: 'pr' | 'issue'; number: number };
export type Link = Subject & { taskId: string };

const ended = ['Verified', 'Archived', 'Abandoned'];
const placed = (store: PlanningStore, space: string, id: string) => {
  const placement = store.getPlacement(space, id);
  return !!placement && !('removed' in placement);
};
export const subjectUrl = (repo: string, { kind, number }: Subject) =>
  `https://github.com/${repo}/${kind === 'pr' ? 'pull' : 'issues'}/${number}`;

/** One tracking task for each subject, whichever round finds it first. */
export const trackingId = ({ operator, space, repoId }: Scope, { kind, number }: Subject) =>
  'round-' + digest([stableScope(operator, space, repoId), kind, number]).slice(0, 32);

// A folded card for each month keeps new arrivals together and off the board.
function group(store: PlanningStore, scope: Scope, now: number) {
  const month = new Date(now).toISOString().slice(0, 7);
  for (let n = 0; ; n++) {
    const id = 'arrivals-' + digest([stableScope(scope.operator, scope.space, scope.repoId), month, n]).slice(0, 32);
    if (!store.get(id)) {
      const title = 'On-call · ' + scope.repo.split('/')[1] + ' · ' +
        new Date(now).toLocaleString('en', { month: 'long', year: 'numeric', timeZone: 'UTC' });
      store.createAndPlace({ action: 'create', operation: 'create-' + id, id, kind: 'task', title,
        description: { context: 'Pull requests and issues found by on-call rounds. Ledger adds them and finishes them when they close on GitHub.',
          goal: '', acceptanceCriteria: '', repository: scope.repo, links: [] } }, scope.space, 'place-' + id);
      store.apply({ action: 'set-container', operation: 'contain-' + id, id, revision: 1, containerOnly: true });
      store.apply({ action: 'update-placement', operation: 'fold-' + id, spaceId: scope.space, itemId: id, revision: 1,
        position: null, folded: true, bookmarked: false });
      return id;
    }
    if (placed(store, scope.space, id)) return id;
  }
}

// Caller holds the planning transaction. The task of a subject keeps its ID, so
// a retry finds it. A card that the operator removed is not made again.
export function track(store: PlanningStore, scope: Scope, items: (Subject & { title: string })[], now: number): Link[] {
  let parentId: string | undefined;
  return items.flatMap(item => {
    const id = trackingId(scope, item), url = subjectUrl(scope.repo, item);
    if (store.get(id)) return [];
    parentId ??= group(store, scope, now);
    store.apply({ action: 'create-row', operation: 'row-' + id, parentId, rowId: 'row-' + id, revision: 0, title: `#${item.number} ${item.title}`, link: url });
    store.promoteAndPlace({ action: 'promote-row', operation: 'create-' + id, parentId, rowId: 'row-' + id, revision: 1, childId: id },
      scope.space, 'place-' + id);
    store.apply({ action: 'set-description', operation: 'describe-' + id, id, revision: 1,
      description: { context: '', goal: '', acceptanceCriteria: '', repository: scope.repo, links: [url] } });
    return [{ kind: item.kind, number: item.number, taskId: id }];
  });
}

// Ask for each tracking link again until the observer has looked the subject up.
// The operation is fixed per task, so repeating it is safe. Returns what is left.
export function link(sources: Sources, scope: Scope, pending: Link[]): Link[] {
  const actor = 'round-' + digest(JSON.stringify([scope.operator, scope.space, scope.repo])).slice(0, 32);
  return pending.filter(({ kind, number, taskId }) => {
    if (!placed(sources.store, scope.space, taskId)) return false;
    try {
      const receipt = github(sources, scope.space, actor, {
        action: kind === 'pr' ? 'link-pr' : 'link-issue', taskId, revision: 0, operation: 'follow-' + taskId,
        ref: subjectUrl(scope.repo, { kind, number }), ...(kind === 'pr' && { kind: 'tracking' }),
      }) as { status: string };
      return receipt.status !== 'linked';
    } catch { return true; }
  });
}

// A bot can land a pull request without a GitHub merge.
const pullState = (o?: Observation | null) => o?.landed ? 'merged' : o?.state;
// Cards that a round made. Before Ledger recorded which reports this rule
// wrote, it only ended these, with this note.
const fromRound = (task: string) => task.startsWith('round-');
const endedWith = /^The (pull request|issue) was (merged|closed)\.$/;

/**
 * Finish every card whose tracked pull requests and issues have all ended, and
 * put it back when one reopens. Returns how many cards changed.
 * @ref LLP 0021#merged-and-closed
 */
export function finish({ store, inboxFile }: Sources, space: string): number {
  if (!store.listSpaces().find(s => s.id === space)?.repositories?.length) return 0;
  const { links: all, handoffs } = store.readPrRequirements(space);
  const links = all.filter(l => !l.removed && l.kind === 'tracking');
  const { byRule, manual, linked } = store.githubEvidence(space);
  const cards = access(inboxFile, false, (inbox: FollowStore, db: DatabaseSync) => {
    const issues = issueLinks(db).filter(l => !l.removed && placed(store, space, l.taskId));
    const issueTimes = issueLinkTimes(db);
    const tasks = [...new Set([...links, ...issues].map(l => l.taskId))];
    const reports = new Map(store.latestReports(space, tasks).map(r => [r.task, r.report]));
    return tasks.map(task => ({ task, last: reports.get(task), subjects: [
      ...links.filter(l => l.taskId === task).map(({ pr }) => {
        const { observation, openAt } = inbox.get(pr) ?? {};
        return { what: 'pull request', state: pullState(observation), at: observation?.at, openAt, linkedAt: linked.get(prLinkKey(task, pr)) };
      }),
      ...issues.filter(l => l.taskId === task).map(l =>
        ({ what: 'issue', state: l.state, at: l.observedAt, openAt: l.openAt, linkedAt: issueTimes.get(issueLinkKey(l)) })),
    ] }));
  }) ?? [];

  const report = (itemId: string, last: Update | undefined, stage: 'Verified' | 'Waiting' | 'Abandoned', note: string) =>
    store.reportFromGithub({ spaceId: space, itemId, revision: last?.revision ?? 0, agent: 'Ledger', stage, note });
  const done = (last?: Update) => !!last && ended.includes(last.stage);
  let changed = 0;
  for (const { task, last, subjects } of cards) {
    if (!last || !done(last)) continue;
    if (byRule.get(task) !== last.revision && !(fromRound(task) && endedWith.test(last.note))) continue;
    const open = subjects.find(s => s.state === 'open' && s.at! > last.at);
    if (!open || store.reportsGuarded(task)) continue;
    report(task, last, 'Waiting', `The ${open.what} was reopened.`);
    changed++;
  }
  // GitHub's own end time is not known here. A report or a link from after the
  // last read that showed a subject open can be about what is left to do.
  const nothingSince = ({ task, subjects }: typeof cards[number]) => {
    const seen = subjects.filter(s => s.openAt && (fromRound(task) || s.openAt > (s.linkedAt ?? 0))).map(s => s.openAt!);
    return Math.max(0, ...seen) > (manual.get(task) ?? (fromRound(task) ? -1 : 0));
  };
  const local = new Set(handoffs.filter(h => !h.localWorkComplete).map(h => h.taskId));
  const ready = cards.filter(card => !done(card.last) && !local.has(card.task) &&
    card.subjects.every(({ state }) => state === 'merged' || state === 'closed') && nothingSince(card) &&
    !(asksOperator(card.last) && card.last!.operatorDone === undefined) && !store.reportsGuarded(card.task));
  if (!ready.length) return changed;
  const entries = new Map(store.workflowEntries(space, ready.map(c => c.task)).map(e => [e.item.id, e]));
  for (const { task, last, subjects } of ready) {
    if (workLeft(entries.get(task)!, entries)) continue;
    const best = subjects.find(s => s.state === 'merged') ?? subjects.find(s => s.what === 'issue') ?? subjects[0];
    report(task, last, best.what === 'pull request' && best.state === 'closed' ? 'Abandoned' : 'Verified', `The ${best.what} was ${best.state}.`);
    changed++;
  }
  return changed;
}

// Cards with a delivery requirement finish by LLP 0017, which also knows
// whether their local work was handed over.
function workLeft({ item, rows, delivery, npmLinks }: Entry, entries: Map<string, Entry>) {
  const finished = (child?: Entry) => !!child && [...ended, 'Skipped'].includes(displayStage(child) ?? '');
  return !!(item.containerOnly || item.step || delivery?.requirements.length || npmLinks?.some(l => l.kind === 'delivery') ||
    rows?.some(row => row.promoted ? !finished(entries.get(row.childId ?? '')) : !row.completed));
}

/** An unfinished review of a pull request that ended stops. Returns how many did. */
export function endReviews({ store, inboxFile }: Sources, { operator, space, repoId }: Scope): number {
  const reviews = store.runIndex().openReviews(operator, space, repoId);
  const over = access(inboxFile, false, (inbox: FollowStore) => reviews.flatMap(({ taskId, number }) => {
    const state = pullState(inbox.get({ repoId, number })?.observation);
    return state && state !== 'open' ? [{ taskId, state }] : [];
  })) ?? [];
  for (const { taskId, state } of over) endReview(store, space, taskId, `The pull request was ${state}.`);
  return over.length;
}

// A step cannot be skipped while an earlier one is abandoned, so every
// unfinished step is reported, not only the root.
export function endReview(store: PlanningStore, space: string, root: string, note: string) {
  const entries = new Map(store.workflowEntries(space, [root]).map(e => [e.item.id, e]));
  const tree = new Set([root]);
  for (const id of tree) for (const row of entries.get(id)?.rows ?? []) if (row.childId) tree.add(row.childId);
  for (const id of [...tree].reverse()) {
    const entry = entries.get(id), last = entry?.updates?.[0];
    if (!entry || entry.stepState?.status === 'skipped' || ended.includes(last?.stage ?? '')) continue;
    store.report({ spaceId: space, itemId: id, revision: last?.revision ?? 0, agent: 'Ledger', stage: 'Abandoned', note });
  }
}
