import type { DatabaseSync } from 'node:sqlite';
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

// A subject that ended on GitHub needs nothing more here. Its own tracking task
// is done, and an unfinished review of it stops. Tasks that someone else made
// keep their state. Returns how many tasks and reviews changed.
// @ref LLP 0021#merged-and-closed
export function finish({ store, inboxFile }: Sources, { operator, space, repoId }: Scope): number {
  const links = store.readPrRequirements(space).links.filter(l => !l.removed && l.kind === 'tracking' && l.pr.repoId === repoId);
  const reviews = store.runIndex().openReviews(operator, space, repoId);
  const states = access(inboxFile, false, (inbox: FollowStore, db: DatabaseSync) => ({
    pulls: new Map([...new Set([...links.map(l => l.pr.number), ...reviews.map(r => r.number)])].map(number => {
      const { state, at } = inbox.get({ repoId, number })?.observation ?? {};
      return [number, { state, at }];
    })),
    issues: issueLinks(db).filter(l => !l.removed && l.repoId === repoId),
  }));
  if (!states) return 0;
  let changed = 0;
  const report = (itemId: string, stage: 'Verified' | 'Waiting' | 'Abandoned', note: string) => {
    const last = store.latestReports(space, [itemId])[0]?.report;
    store.report({ spaceId: space, itemId, revision: last?.revision ?? 0, agent: 'Ledger', stage, note });
  };
  const subjects = [
    ...links.map(l => ({ task: l.taskId, what: 'pull request', ...states.pulls.get(l.pr.number)! })),
    ...states.issues.map(l => ({ task: l.taskId, what: 'issue', state: l.state, at: l.observedAt })),
  ].filter(({ task, state }) => task.startsWith('round-') && state && state !== 'unknown' && placed(store, space, task));
  const reports = new Map(store.latestReports(space, subjects.map(s => s.task)).map(r => [r.task, r.report]));
  for (const { task, what, state, at } of subjects) {
    const last = reports.get(task), done = !!last && ended.includes(last.stage);
    if (state !== 'open' && !done) report(task, 'Verified', `The ${what} was ${state}.`);
    else if (state === 'open' && done && last.agent === 'Ledger' && at! > last.at) report(task, 'Waiting', `The ${what} was reopened.`);
    else continue;
    changed++;
  }
  for (const { taskId, number } of reviews) {
    const state = states.pulls.get(number)?.state;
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
