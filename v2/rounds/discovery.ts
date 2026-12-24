// A bounded, serial read of two independent GitHub connections. Only the
// observation budget may be written. No PR bodies, comments or timelines
// beyond a bounded tail of ready-for-review timestamps are requested.
import { isDeepStrictEqual } from 'node:util';
import { limitedRunner, type Budget } from '../follow/budget.js';
import { gh } from '../follow/github.js';
import { parseReference } from '../follow/reference.js';
import type { Observation } from './engine.js';
import { externalAuthor, pullsQuery, readPull, type OlderPulls, type PullFacts } from './pulls.js';

export type DiscoveryItem = Observation & { title: string; fetchedAt?: number; arrivalAt?: number };
export type Discovery = {
  repoId: string;
  prs: DiscoveryItem[];
  issues: DiscoveryItem[];
  updated?: DiscoveryItem[];
  scan?: Scan;
  pulls?: PullFacts[];
  older?: OlderPulls;
  requests: number;
  gaps: string[];
};
type Feed = 'prs' | 'issues';
type Position = {
  after?: string;
  oldest: number;
  phase: 'scan' | 'overlap' | 'done';
  cursors: string[];
  restarted: boolean;
};
export type Scan = {
  repo: string;
  repoId: string;
  since: number;
  until: number;
  positions: Record<Feed, Position>;
  rows: DiscoveryItem[];
  gaps: string[];
  stopped: boolean;
};
export type ReadOptions = { scan?: Scan; pulls?: { numbers: number[]; older?: { after?: string; skip: (pull: PullFacts) => boolean; count: number } } };
const feeds: Feed[] = ['prs', 'issues'];
const position = (restarted = false): Position => ({
  oldest: Number.MAX_SAFE_INTEGER,
  phase: 'scan',
  cursors: [],
  restarted,
});

function fields(feed: Feed) {
  const base = 'number title createdAt updatedAt author { __typename login } authorAssociation';
  if (feed === 'issues') return base;
  const pr = base + ' headRefOid isDraft';
  return (
    pr +
    `
    timelineItems(last:5,itemTypes:[READY_FOR_REVIEW_EVENT]) {
      pageInfo { hasPreviousPage }
      nodes { ... on ReadyForReviewEvent { createdAt } }
    }`
  );
}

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
      nodes { ${fields(feed)} }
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

function page(
  feed: Feed,
  data: any,
  pos: Position,
  since: number,
  until: number,
  fetchedAt: number,
) {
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
    if (created > until) continue;
    requireValue(
      Number.isSafeInteger(row.number) &&
        row.number > 0 &&
        typeof row.title === 'string' &&
        row.title.trim().length,
    );
    const author = row.author?.login;
    const identified = typeof author === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(author);
    const external = identified ? externalAuthor(row.author, row.authorAssociation) : null;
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
      arrivalAt: created,
      fetchedAt,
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
        const events = row.timelineItems?.nodes;
        requireValue(Array.isArray(events) && events.length <= 5);
        let ready: number | undefined;
        let previous = created;
        for (const event of events) {
          const time = timestamp(event.createdAt);
          requireValue(time >= previous && time <= at);
          previous = time;
          if (time >= since && time <= until) ready = time;
        }
        // A second ready transition after the cutoff can obscure a valid
        // earlier one. If even the oldest event is too new, report a gap.
        if (row.timelineItems.pageInfo?.hasPreviousPage)
          requireValue(events.length && timestamp(events[0].createdAt) <= until);
        if (ready !== undefined) {
          item.event = 'ready-' + ready;
          item.arrivalAt = ready;
        } else {
          item.event = 'updated-' + at;
          delete item.arrivalAt;
        }
      }
    } else if (created < since) continue;
    found.push(item);
  }
  const floor = pos.phase === 'overlap' ? Math.floor(until / 1000) * 1000 : since;
  if (!data.pageInfo.hasNextPage || pos.oldest < floor) pos.phase = 'done';
  else {
    const cursor = data.pageInfo.endCursor;
    requireValue(
      data.nodes.length &&
        typeof cursor === 'string' &&
        /^[!-~]{1,512}$/.test(cursor) &&
        !pos.cursors.includes(cursor),
    );
    pos.cursors.push(cursor);
    pos.after = cursor;
  }
  return found;
}

// One request for the facts of named pull requests, and for the next few of the
// oldest open ones. `next` is where the following round goes on. Null starts over.
async function readPulls(repo: string, { numbers, older }: NonNullable<ReadOptions['pulls']>,
  reader: ReturnType<typeof limitedRunner>, result: Discovery, clock: () => number): Promise<Discovery> {
  const now = clock();
  let target;
  try {
    target = JSON.parse(await reader.run(pullsQuery(repo, numbers, older)))?.data?.repository;
    requireValue(target?.nameWithOwner?.toLowerCase() === repo && Number.isSafeInteger(target.databaseId));
  } catch {
    return { ...result, gaps: ['pulls'] };
  }
  const pulls = numbers.flatMap((number, i) => {
    const pull = readPull(target['pull' + i], now);
    return pull?.number === number ? [pull] : [];
  });
  if (pulls.length < numbers.length) result.gaps.push('pulls');
  const page: OlderPulls = { numbers: [], next: null };
  if (older && Array.isArray(target.older?.edges)) {
    for (const { cursor, node } of target.older.edges) {
      if (page.numbers.length === older.count) break;
      if (typeof cursor === 'string' && /^[!-~]{1,512}$/.test(cursor)) page.next = cursor;
      const pull = readPull(node, now);
      if (!pull || pull.draft || pull.external !== true || older.skip(pull)) continue;
      page.numbers.push(pull.number);
      pulls.push(pull);
    }
    const last = target.older.edges.at(-1)?.cursor;
    if (page.next === last && !target.older.pageInfo?.hasNextPage) page.next = null;
  }
  return { ...result, repoId: String(target.databaseId), pulls, ...(older && { older: page }) };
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
  options?: ReadOptions,
  clock = Date.now,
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
  if (options?.pulls) return readPulls(repo, options.pulls, reader, result, clock);
  const prior = options?.scan;
  if (prior)
    requireValue(!prior.stopped && prior.repo === repo && prior.since === since && prior.until === until);
  const positions = prior ? structuredClone(prior.positions) : { prs: position(), issues: position() };
  const items = new Map(prior?.rows.map((item) => [item.kind + ':' + item.number, item]));
  result.repoId = prior?.repoId ?? '';
  let stopped = false;
  // A malformed page requires explicit continuation. Restart each affected
  // feed at most once, preserving independently verified rows and cursors.
  function fail(feed: Feed) {
    if (positions[feed].restarted) stopped = true;
    positions[feed] = position(true);
    result.gaps.push(feed + (stopped ? ':fresh-scan-required' : ':incomplete'));
  }
  for (;;) {
    const active = feeds.filter((f) => positions[f].phase !== 'done');
    if (!active.length) break;
    const gap = (reason: string) => result.gaps.push(...active.map((f) => f + ':' + reason));
    if (result.requests >= Math.min(6, budget)) {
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
    const fetchedAt = clock();
    try {
      response = JSON.parse(
        await reader.run(query(repo, active, positions)),
      );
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
      for (const f of active) fail(f);
      break;
    }
    result.repoId = String(target.databaseId);
    for (const feed of active) {
      const pos = positions[feed];
      const overlap = pos.phase === 'overlap';
      try {
        const rows = page(feed, target[feed], pos, since, until, fetchedAt);
        for (const row of rows) {
          const key = row.kind + ':' + row.number;
          const old = items.get(key);
          if (old) {
            requireValue(row.at >= old.at);
            if (row.at === old.at) requireValue(isDeepStrictEqual({ ...old, fetchedAt }, row));
            // Creation is immutable and an already observed ready event
            // cannot disappear from the window without a coverage gap.
            if (old.event.startsWith('created-') || row.event.startsWith('created-'))
              requireValue(old.event === row.event);
            if (old.event.startsWith('ready-'))
              requireValue(row.event.startsWith('ready-') && row.arrivalAt! >= old.arrivalAt!);
          }
          if (row.event.startsWith('updated-') && row.at > until) {
            // Defer ordinary activity and never reuse an earlier PR head.
            items.delete(key);
            continue;
          }
          items.set(key, row);
        }
        // Pagination can move an arrival above a saved cursor. Reread all
        // updates down through the frozen second, even across requests.
        if (options && pos.phase === 'done' && pos.after && !overlap)
          positions[feed] = { ...position(pos.restarted), phase: 'overlap' };
      } catch {
        fail(feed);
      }
    }
    if (result.gaps.length) break;
  }
  for (const item of items.values()) {
    if (item.event.startsWith('updated-')) (result.updated ??= []).push(item);
    else result[item.kind === 'pr' ? 'prs' : 'issues'].push(item);
  }
  if (options && result.gaps.length)
    result.scan = {
      repo,
      since,
      until,
      repoId: result.repoId,
      positions,
      rows: [...items.values()],
      stopped,
      gaps: result.gaps,
    };
  return result;
}

// One-off caller without an observer database. Reuse the limits across calls.
const localBudget: Budget = { calls: [], pause: 0, failures: 0 };
export function discover(repo: string, since: number, until: number, budget: number, run = gh) {
  return discoverWithBudget(repo, since, until, budget, localBudget, () => {}, run);
}
