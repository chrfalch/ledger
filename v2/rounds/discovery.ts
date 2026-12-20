// A bounded, serial read of two independent GitHub connections. Only the
// observation budget may be written. No PR bodies, comments or timelines
// beyond the most recent ready-for-review timestamp are requested.
import { limitedRunner, type Budget } from '../follow/budget.js';
import { gh } from '../follow/github.js';
import { parseReference } from '../follow/reference.js';
import type { Observation } from './engine.js';

export type DiscoveryItem = Observation & { title: string };
export type Discovery = {
  repoId: string;
  prs: DiscoveryItem[];
  issues: DiscoveryItem[];
  updated?: DiscoveryItem[];
  requests: number;
  gaps: string[];
};
type Feed = 'prs' | 'issues';
type Position = { after?: string; done: boolean; oldest: number; cursors: Set<string> };
const feeds: Feed[] = ['prs', 'issues'];
const position = (): Position => ({ done: false, oldest: Infinity, cursors: new Set() });

function query(repo: string, active: Feed[], positions: Record<Feed, Position>) {
  const [owner, name] = repo.split('/');
  const args = ['api', 'graphql', '--hostname', 'github.com', '-f', 'owner=' + owner, '-f', 'name=' + name];
  const variables = ['$owner:String!', '$name:String!'];
  const connections = active.map((feed) => {
    const cursor = positions[feed].after;
    if (cursor) {
      variables.push('$' + feed + ':String!');
      args.push('-f', feed + '=' + cursor);
    }
    return `${feed}: ${feed === 'prs' ? 'pullRequests' : 'issues'}(
      first:50, states:[OPEN], orderBy:{field:UPDATED_AT,direction:DESC}
      ${cursor ? 'after:$' + feed : ''}) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number title createdAt updatedAt author { __typename login } authorAssociation
        ${
          feed === 'prs'
            ? `headRefOid isDraft
        timelineItems(last:1,itemTypes:[READY_FOR_REVIEW_EVENT]) {
          nodes { ... on ReadyForReviewEvent { createdAt } }
        }`
            : ''
        }
      }
    }`;
  });
  return [
    ...args,
    '-f',
    `query=query LedgerRound(${variables.join(',')}) {
    repository(owner:$owner,name:$name) { databaseId nameWithOwner ${connections.join('\n')} }
  }`,
  ];
}

function requireValue(condition: unknown): asserts condition {
  if (!condition) throw Error('Incomplete discovery page');
}

function timestamp(value: unknown) {
  requireValue(typeof value === 'string' && Number.isFinite(Date.parse(value)));
  return Date.parse(value);
}

function page(feed: Feed, data: any, pos: Position, since: number, until: number) {
  requireValue(
    Array.isArray(data?.nodes) && data.nodes.length <= 50 && typeof data.pageInfo?.hasNextPage === 'boolean',
  );
  const found: DiscoveryItem[] = [];
  for (const row of data.nodes) {
    const at = timestamp(row.updatedAt);
    const created = timestamp(row.createdAt);
    requireValue(created <= at && at <= pos.oldest);
    pos.oldest = at;
    if (at < since) continue;
    // A new update can move an item out of our frozen window mid-scan.
    // Refuse to claim full coverage if that could conceal an arrival.
    if (at > until) {
      requireValue(created > until);
      continue;
    }
    requireValue(
      Number.isSafeInteger(row.number) &&
        row.number > 0 &&
        typeof row.title === 'string' &&
        row.title.trim().length,
    );
    const author = row.author?.login;
    const identified = typeof author === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(author);
    const external =
      !identified || row.author.__typename !== 'User'
        ? null
        : ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(row.authorAssociation)
          ? false
          : ['NONE', 'CONTRIBUTOR', 'FIRST_TIMER', 'FIRST_TIME_CONTRIBUTOR'].includes(row.authorAssociation)
            ? true
            : null;
    const item: DiscoveryItem = {
      kind: feed === 'prs' ? 'pr' : 'issue',
      number: row.number,
      title: Array.from(row.title.replace(/[\x00-\x1f\x7f]/g, ' '))
        .slice(0, 200)
        .join(''),
      event: 'created-' + created,
      at,
      author: identified ? author : 'unknown',
      external,
      open: true,
    };
    if (feed === 'prs') {
      requireValue(
        typeof row.isDraft === 'boolean' &&
          typeof row.headRefOid === 'string' &&
          /^[a-f0-9]{40}$/.test(row.headRefOid),
      );
      item.draft = row.isDraft;
      item.head = row.headRefOid;
      if (created < since) {
        if (item.draft) continue;
        const events = row.timelineItems?.nodes;
        requireValue(Array.isArray(events) && events.length <= 1);
        const ready = events.length ? timestamp(events[0].createdAt) : undefined;
        if (ready !== undefined) requireValue(ready >= created && ready <= at);
        item.event = ready !== undefined && ready >= since ? 'ready-' + ready : 'updated-' + at;
      }
    } else if (created < since) continue;
    found.push(item);
  }
  pos.done = !data.pageInfo.hasNextPage || pos.oldest < since;
  if (!pos.done) {
    const cursor = data.pageInfo.endCursor;
    requireValue(
      data.nodes.length &&
        typeof cursor === 'string' &&
        /^[!-~]{1,512}$/.test(cursor) &&
        !pos.cursors.has(cursor),
    );
    pos.cursors.add(cursor);
    pos.after = cursor;
  }
  return found;
}

// The host calls this inside withObserverState so previews share rate pauses,
// reservations and the rolling request and points limits with regular polling.
export async function discoverWithBudget(
  repo: string,
  since: number,
  until: number,
  budget: number,
  state: Budget,
  persist: () => void,
  run = gh,
  elapsed = () => performance.now(),
): Promise<Discovery> {
  if (
    typeof repo !== 'string' ||
    parseReference(repo + '#1').repo !== repo.toLowerCase() ||
    !Number.isSafeInteger(since) ||
    since < 0 ||
    !Number.isSafeInteger(until) ||
    until < since ||
    !Number.isSafeInteger(budget) ||
    budget < 0 ||
    budget > 30
  )
    throw Error('Invalid discovery scope or budget');
  // Leave time for the final 15-second gh timeout and CLI response.
  const deadline = elapsed() + 25_000;
  const result: Discovery = { repoId: '', prs: [], issues: [], requests: 0, gaps: [] };
  const reader = limitedRunner(state, persist, async (args) => {
    result.requests++;
    return run(args);
  });
  const positions = { prs: position(), issues: position() };
  for (;;) {
    const active = feeds.filter((f) => !positions[f].done);
    if (!active.length) break;
    const gap = (reason: string) => result.gaps.push(...active.map((f) => f + ':' + reason));
    if (result.requests >= budget) {
      gap('budget');
      break;
    }
    if (elapsed() >= deadline) {
      gap('timeout');
      break;
    }
    if (!reader.available()) {
      gap('rate-limit');
      break;
    }
    let response;
    try {
      response = JSON.parse(await reader.run(query(repo, active, positions)));
    } catch {
      gap(state.pause > Date.now() ? 'unavailable-or-rate-limit' : 'budget');
      break;
    }
    const target = response?.data?.repository;
    if (
      (response?.errors !== undefined && (!Array.isArray(response.errors) || response.errors.length)) ||
      typeof target?.nameWithOwner !== 'string' ||
      target.nameWithOwner.toLowerCase() !== repo.toLowerCase() ||
      !Number.isSafeInteger(target.databaseId) ||
      target.databaseId <= 0 ||
      (result.repoId && String(target.databaseId) !== result.repoId)
    ) {
      gap('unverified-repository-or-response');
      break;
    }
    result.repoId = String(target.databaseId);
    for (const feed of active) {
      try {
        const rows = page(feed, target[feed], positions[feed], since, until);
        for (const row of rows) {
          const old = result[feed].find((r) => r.number === row.number) ??
            (feed === 'prs' ? result.updated?.find(r => r.number === row.number) : undefined);
          if (!old) {
            if (row.event.startsWith('updated-')) (result.updated ??= []).push(row);
            else result[feed].push(row);
          }
          else requireValue(JSON.stringify(old) === JSON.stringify(row));
        }
      } catch {
        positions[feed].done = true;
        result.gaps.push(feed + ':incomplete');
      }
    }
  }
  return result;
}

// One-off caller without an observer database. Reuse the limits across calls.
const localBudget: Budget = { calls: [], pause: 0, failures: 0 };
export function discover(repo: string, since: number, until: number, budget: number, run = gh) {
  return discoverWithBudget(repo, since, until, budget, localBudget, () => {}, run);
}
