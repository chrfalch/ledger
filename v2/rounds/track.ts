import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { PlanningStore } from '../core/planning.js';
import { issueLinks } from '../follow/issues.js';
import type { FollowStore } from '../follow/store.js';
import type { Sources } from '../server/changes.js';
import { github } from '../server/github.js';
import { access } from '../server/pr-inbox.js';
import { stableScope } from './journal.js';
import { digest } from './preview.js';

export type Scope = { operator: string; space: string; repo: string; repoId: string };
export type Subject = { kind: 'pr' | 'issue'; number: number };
export type Link = Subject & { taskId: string };

const ended = ['Verified', 'Archived', 'Abandoned'];
export const placed = (store: PlanningStore, space: string, id: string) => {
  const placement = store.getPlacement(space, id);
  return !!placement && !('removed' in placement);
};
export const subjectUrl = (repo: string, { kind, number }: Subject) =>
  `https://github.com/${repo}/${kind === 'pr' ? 'pull' : 'issues'}/${number}`;

const describe = (repo: string, subject: Subject) =>
  ({ context: '', goal: '', acceptanceCriteria: '', repository: repo, links: [subjectUrl(repo, subject)] });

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
    store.apply({ action: 'set-description', operation: 'describe-' + id, id, revision: 1, description: describe(scope.repo, item) });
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

// How `finish` worded the end of a card before it recorded its reports.
const wording = /^The (pull request|issue) was (merged|closed)\.$/;

/** The cards that rounds made here. `own`: `finish` wrote the last report. */
export function roundCards(store: PlanningStore, { operator, space, repoId }: Scope) {
  const log = store.roundLog(), written = log.reports(space);
  const made = log.made(stableScope(operator, space, repoId)).filter(c => placed(store, space, c.taskId));
  const reports = new Map(store.latestReports(space, made.map(c => c.taskId)).map(r => [r.task, r.report]));
  return made.map(card => {
    const last = reports.get(card.taskId), revision = written.get(card.taskId);
    return { ...card, last, own: !!last && (revision === undefined
      ? last.agent === 'Ledger' && ended.includes(last.stage) && wording.test(last.note) : last.revision === revision) };
  });
}

// A card that a round made ends with its subject, and an unfinished review of
// it stops. Returns how many cards and reviews changed.
// @ref LLP 0021#merged-and-closed
export function finish({ store, inboxFile }: Sources, scope: Scope): number {
  const { operator, space, repoId } = scope;
  const cards = roundCards(store, scope);
  const reviews = store.runIndex().openReviews(operator, space, repoId);
  const requirements = store.readPrRequirements(space), pulls = requirements.links.filter(l => !l.removed);
  const seen = access(inboxFile, false, (inbox: FollowStore, db: DatabaseSync) => ({
    issues: issueLinks(db).filter(l => !l.removed),
    // After a failed read the state is unknown, as it is for an issue.
    // A bot can land a pull request without a GitHub merge.
    pulls: new Map([...cards, ...reviews].map(({ number }) => {
      const { observation: o, gapAt } = inbox.get({ repoId, number }) ?? {};
      return [number, o && gapAt === null ? { state: o.landed ? 'merged' : o.state, at: o.at } : undefined];
    })),
  }));
  if (!seen) return 0;
  let changed = 0;
  const report = ({ taskId, last }: typeof cards[number], stage: 'Verified' | 'Waiting' | 'Abandoned', note: string) => {
    store.roundLog().reported(space, taskId, store.report({ spaceId: space, itemId: taskId, revision: last?.revision ?? 0, agent: 'Ledger', stage, note }));
    changed++;
  };
  const over = cards.flatMap(card => {
    const { kind, number, taskId, last, own } = card;
    const prs = pulls.filter(l => l.taskId === taskId), issues = seen.issues.filter(l => l.taskId === taskId);
    const issue = issues.find(l => l.repoId === repoId && l.number === number);
    const now = kind === 'issue' ? issue && { state: issue.state, at: issue.observedAt! }
      : prs.some(l => l.kind === 'tracking' && l.pr.repoId === repoId && l.pr.number === number) ? seen.pulls.get(number) : undefined;
    const what = kind === 'pr' ? 'pull request' : 'issue', done = !!last && ended.includes(last.stage);
    if (now?.state === 'open' && done && own && now.at > last.at) report(card, 'Waiting', `The ${what} was reopened.`);
    // A pull request can land after it closed.
    const unfinished = !done || (last.stage === 'Abandoned' && now?.state === 'merged');
    const untouched = unfinished && (!last || own) && prs.length + issues.length === 1;
    return untouched && (now?.state === 'merged' || now?.state === 'closed') ? [{ card, what, state: now.state }] : [];
  });
  const entries = new Map((over.length ? store.workflowEntries(space, over.map(o => o.card.taskId)) : []).map(e => [e.item.id, e]));
  for (const { card, what, state } of over) {
    const { item, rows, dependencyIds, missingDependency, npmLinks } = entries.get(card.taskId)!;
    // Anything that someone added or changed can be work that is left. A repository
    // can be renamed, so compare with the name that the card was made with.
    if (rows?.length || dependencyIds?.length || missingDependency || npmLinks?.length || item.step || item.containerOnly !== undefined || item.requirements?.length ||
      !isDeepStrictEqual(item.description, describe(item.description?.repository ?? scope.repo, card)) || requirements.handoffs.some(h => h.taskId === item.id && !h.localWorkComplete)) continue;
    report(card, state === 'closed' && card.kind === 'pr' ? 'Abandoned' : 'Verified', `The ${what} was ${state}.`);
  }
  for (const { taskId, number } of reviews) {
    const state = seen.pulls.get(number)?.state;
    if (!state || state === 'open') continue;
    endReview(store, space, taskId, `The pull request was ${state}.`);
    changed++;
  }
  return changed;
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
