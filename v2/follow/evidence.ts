import { reviewStates, type ReviewState } from './store.js';

// What an agent needs to answer "is CI green, and who said something new?"
// without a GitHub call. Names, logins and links only. Never bodies or excerpts.
export type Failed = { count: number; jobs: { name: string; url?: string }[] };
export type Feedback = {
  kind: 'comment' | 'review' | 'inline'; at: number; author: string | null; bot: boolean;
  own?: true; state?: ReviewState; url?: string;
};
export type FeedbackRead = { comments?: Feedback[]; reviews?: Feedback[] };
export const evidenceLimit = 10;

// Null when the account was deleted or its name is not one GitHub gives out.
export function loginOf(author: unknown): string | null {
  const login = (author as { login?: unknown } | null | undefined)?.login;
  return validLogin(login) ? login : null;
}
export const validLogin = (login: unknown): login is string =>
  typeof login === 'string' && /^[\w-]{1,64}(\[bot\])?$/.test(login);
export const authorFields = 'author { __typename login } viewerDidAuthor url';
export const reviewerFields = authorFields + ' submittedAt authorAssociation';
export const checkFields = `statusCheckRollup { state contexts(first:100) {
  checkRunCountsByState { state count } statusContextCountsByState { state count }
  nodes { __typename ... on CheckRun { name conclusion detailsUrl } ... on StatusContext { context state targetUrl } }
} } checkSuites(first:100) { totalCount nodes { conclusion workflowRun { databaseId } } }`;

const failing = ['FAILURE', 'TIMED_OUT', 'STARTUP_FAILURE', 'ACTION_REQUIRED', 'ERROR'];
const waiting = ['IN_PROGRESS', 'QUEUED', 'PENDING', 'WAITING', 'EXPECTED'];
const settled = ['SUCCESS', 'NEUTRAL', 'SKIPPED'];

function link(value: unknown) {
  return typeof value === 'string' && value.length <= 500 && /^https:\/\/[!-~]+$/.test(value) ? { url: value } : {};
}
function label(value: unknown) {
  return typeof value === 'string' ? value.replace(/[\p{C}\s]+/gu, ' ').trim().slice(0, 120) || 'Unnamed job' : 'Unnamed job';
}

// GitHub reports a cancelled job as a failed rollup. Relabel it only when the
// counts are complete and nothing failed. Required checks still treat it as failed.
export function readChecks(rollup: unknown): { checks: string; failed?: Failed; passed?: number } {
  const { state, contexts } = rollup as { state: string; contexts?: Record<string, unknown> | null };
  const counts = [contexts?.checkRunCountsByState, contexts?.statusContextCountsByState];
  if (!counts.some(Array.isArray)) return { checks: state };
  let passed = 0, failed = 0, pending = 0, cancelled = 0, unknown = false;
  for (const entry of counts.flatMap(list => Array.isArray(list) ? list : [])) {
    const count = entry?.count;
    if (!Number.isSafeInteger(count) || count < 0) return { checks: state };
    if (!count) continue;
    if (entry.state === 'SUCCESS') passed += count;
    else if (failing.includes(entry.state)) failed += count;
    else if (waiting.includes(entry.state)) pending += count;
    else if (entry.state === 'CANCELLED') cancelled += count;
    else if (!settled.includes(entry.state)) unknown = true;
  }
  // Only a complete count says how many passed. Skipped and neutral jobs did not.
  const known = counts.every(Array.isArray) && validCount(passed) && { passed };
  if (failed && state !== 'SUCCESS') {
    const nodes = Array.isArray(contexts?.nodes) ? contexts.nodes : [];
    const jobs = nodes.filter(node => failing.includes(node?.conclusion ?? node?.state)).slice(0, evidenceLimit)
      .map(node => ({ name: label(node.name ?? node.context), ...link(node.detailsUrl ?? node.targetUrl) }));
    return { checks: state, failed: { count: failed, jobs }, ...known };
  }
  if (['FAILURE', 'ERROR'].includes(state) && cancelled && !unknown)
    return { checks: pending ? 'PENDING' : 'CANCELLED', ...known };
  return { checks: state, ...known };
}

// A workflow run that waits for a maintainer's approval has no jobs yet, so the
// rollup leaves it out and can look green. Those checks have not run.
export function readCommitChecks(commit: { statusCheckRollup?: unknown; checkSuites?: any }):
  ReturnType<typeof readChecks> & { awaiting?: number } {
  const read = commit.statusCheckRollup ? readChecks(commit.statusCheckRollup) : { checks: 'unknown' };
  const suites = commit.checkSuites;
  if (!Array.isArray(suites?.nodes)) return read;
  const awaiting = suites.nodes.filter((suite: any) => suite?.conclusion === 'ACTION_REQUIRED' && suite.workflowRun).length;
  // An incomplete list proves that some wait, never that none do.
  if (!awaiting) return { ...read, ...(suites.totalCount === suites.nodes.length && { awaiting }) };
  return { ...read, ...(['SUCCESS', 'unknown', 'EXPECTED'].includes(read.checks) && { checks: 'ACTION_REQUIRED' }), awaiting };
}

// Some bots, such as expo-bot, are ordinary user accounts. Recognise those by name.
export const isBotName = (login: string) => /(^|[-_])bot$|\[bot\]$/i.test(login);
export function readFeedback(kind: Feedback['kind'], nodes: unknown[], isOwn: (node: unknown) => boolean): Feedback[] {
  return (nodes as { updatedAt?: unknown; state?: unknown; url?: unknown; author?: { __typename?: unknown; login?: unknown } | null }[])
    .flatMap(node => {
      const at = Date.parse(String(node.updatedAt));
      if (!Number.isSafeInteger(at) || at < 0 || (kind === 'review' && node.state === 'PENDING')) return [];
      const author = loginOf(node.author);
      return [{ kind, at, author, bot: node.author?.__typename === 'Bot' || isBotName(author ?? ''),
        ...(isOwn(node) && { own: true as const }),
        ...(kind === 'review' && { state: node.state as ReviewState }), ...link(node.url) }];
    });
}

// Each reviewer's latest decision on the PR, newest first. Comments do not
// withdraw one, a dismissal does. Bots can ask for changes but not approve.
// `team` is what GitHub reports. It can miss private members, so the lists on
// spaces add to it.
export type Approval = { login: string; team: boolean };
export type Decisions = { approvals: Approval[]; changesRequested: string[] };
export function readDecisions(nodes: unknown[]): Decisions {
  const last = new Map<string, Approval & { at: number; state: unknown; bot: boolean }>();
  for (const node of nodes as { submittedAt?: unknown; authorAssociation?: unknown }[]) {
    const [review] = readFeedback('review', [{ ...node, updatedAt: node.submittedAt }], () => false);
    if (!review?.author || review.state === 'COMMENTED') continue;
    const { author: login, at, state, bot } = review;
    if ((last.get(login)?.at ?? -1) > at) continue;
    last.set(login, { login, at, state, bot, team: ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(String(node.authorAssociation)) });
  }
  const decided = [...last.values()].sort((a, b) => b.at - a.at);
  return {
    approvals: decided.filter(item => item.state === 'APPROVED' && !item.bot).slice(0, evidenceLimit)
      .map(({ login, team }) => ({ login, team })),
    changesRequested: decided.filter(item => item.state === 'CHANGES_REQUESTED').slice(0, evidenceLimit).map(item => item.login),
  };
}
export function validLogins(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= evidenceLimit && value.every(validLogin);
}
export function validApprovals(value: unknown): value is Approval[] {
  return Array.isArray(value) && value.length <= evidenceLimit &&
    value.every(item => validLogin(item?.login) && typeof item.team === 'boolean');
}

export function latestFeedback(items: Feedback[], limit = evidenceLimit) {
  return [...items].sort((a, b) => b.at - a.at).slice(0, limit);
}

// Items that appeared or changed since the previous read of the same list. An
// older item that moves into the window after a deletion is not new.
export function newFeedback(old: FeedbackRead | undefined, next: FeedbackRead | undefined, since: number): Feedback[] {
  const identity = (item: Feedback) => JSON.stringify([item.kind, item.url, item.at, item.author, item.state]);
  return latestFeedback((['comments', 'reviews'] as const).flatMap(list => {
    const before = old?.[list];
    const seen = new Set(before?.map(identity));
    const from = before ? Math.max(-1, ...before.map(item => item.at)) : Math.floor(since / 1000) * 1000;
    return (next?.[list] ?? []).filter(item => item.at >= from && !seen.has(identity(item)));
  }));
}

const natural = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;
export const validCount = (value: unknown): value is number => natural(value);
const validLink = (url: unknown) => url === undefined || 'url' in link(url);
export function validFailed(value: unknown): value is Failed {
  const { count, jobs } = (value ?? {}) as Failed;
  return natural(count) && count > 0 && Array.isArray(jobs) && jobs.length <= evidenceLimit &&
    jobs.every(job => typeof job?.name === 'string' && !!job.name && job.name.length <= 120 && validLink(job.url));
}
export function validFeedback(value: unknown): value is FeedbackRead {
  return !!value && typeof value === 'object' && Object.entries(value).every(([list, items]) =>
    ['comments', 'reviews'].includes(list) && (items === undefined || (Array.isArray(items) && items.length <= evidenceLimit &&
      items.every((item: Feedback) => ['comment', 'review', 'inline'].includes(item?.kind) && natural(item.at) &&
        typeof item.bot === 'boolean' && (item.author === null || typeof item.author === 'string') &&
        (item.state === undefined || reviewStates.includes(item.state)) && validLink(item.url)))));
}

// Some repositories import a PR elsewhere, close it and label it Merged. This
// is a hint for a person. It never proves a merge.
export const labelFields = 'labels(first:20) { nodes { name } }';
export function labelledMerged(pr: { state?: unknown; labels?: { nodes?: unknown } | null }) {
  const nodes = pr.labels?.nodes;
  return pr.state === 'CLOSED' && Array.isArray(nodes) && nodes.some(n => n?.name === 'Merged');
}
