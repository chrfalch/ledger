import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isBotName, loginOf, validLogin } from './evidence.js';
import type { Observation } from './store.js';

// Who has to act on a pull request: what the review bot decided, for which
// commit, whether a review was asked for, and who wrote last.
// Only times, commits and one word from a fixed list are stored.
// @ref LLP 0014#pull-requests-from-outside
export const decisions = ['ready', 'comments', 'changes'] as const;
export type BotDecision = { value: typeof decisions[number]; at: number; head: string | null };
export type Triage = {
  decision?: BotDecision;
  // The bot wrote something that Ledger has not read yet.
  unread?: true;
  // Identifies the bot's items that `decision` was read from.
  source?: string;
  // Requests to the review bot, newest first. `trusted` when the operator or a
  // colleague listed on a space asked. `pending` while GitHub still lists one.
  asked?: { at: number; trusted: boolean }[];
  pending?: true;
  // When each of them last wrote, whether or not Ledger could read a decision.
  author?: number;
  team?: number;
  bot?: number;
  // `own` when an account that a space lists as the operator's own wrote it.
  teamReview?: { at: number; head: string; own?: true };
  committed?: number;
};
type Item = { id: string; at: number; bot?: string; state?: string; head?: string };
export type Unread = { source: string; items: Item[] };

/** GitHub logins that every space lists, in lower case. */
export type Logins = { own: ReadonlySet<string>; internal: ReadonlySet<string>; bots: ReadonlySet<string> };
export const noLogins: Logins = { own: new Set(), internal: new Set(), bots: new Set() };

/** How long a requested review may take before the request counts as lost. */
export const reviewPatience = 2 * 60 * 60_000;

const login = '__typename ... on User { login } ... on Bot { login }';
export const triageFields = `
    recent: comments(last:20) { nodes { id createdAt lastEditedAt viewerDidAuthor authorAssociation author { __typename login } } }
    asked: timelineItems(last:20,itemTypes:[REVIEW_REQUESTED_EVENT]) { nodes { ... on ReviewRequestedEvent {
      createdAt actor { login } requestedReviewer { ${login} } } } }
    reviewRequests(first:20) { nodes { requestedReviewer { ${login} } } }`;

const time = (value: unknown) => {
  const at = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isSafeInteger(at) && at >= 0 ? at : undefined;
};
const sha = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const latest = (times: (number | undefined)[]) => {
  const known = times.filter(at => at !== undefined);
  return known.length ? Math.max(...known) : undefined;
};
const nodes = (connection: any): any[] | undefined =>
  Array.isArray(connection?.nodes) ? connection.nodes.filter(Boolean) : undefined;
const team = (node: any) => ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(node?.authorAssociation);

// Reviews are read in full elsewhere, so an incomplete page says nothing here.
export function readTriage(pr: any, reviews: any, { own, internal, bots }: Logins): { triage: Triage; unread?: Unread } | undefined {
  const recent = nodes(pr?.recent), asked = nodes(pr?.asked), pending = nodes(pr?.reviewRequests), written = nodes(reviews);
  if (!recent || !asked || !pending || !written || reviews.totalCount !== written.length) return;
  const name = (value: unknown) => loginOf(value)?.toLowerCase();
  const isBot = (value: unknown) => bots.has(name(value) ?? '');
  const author = name(pr.author);
  const items = [
    ...recent.map(node => ({ node, at: time(node.createdAt), edited: time(node.lastEditedAt) })),
    ...written.filter(node => node.state !== 'PENDING').map(node => ({ node, at: time(node.submittedAt), edited: undefined })),
  ];
  const by = (test: (node: any) => boolean) => items.filter(({ node }) => test(node));
  const colleagues = by(node => name(node.author) !== author && !isBot(node.author) && !isBotName(name(node.author) ?? '') &&
    (node.viewerDidAuthor === true || own.has(name(node.author) ?? '') || internal.has(name(node.author) ?? '') || team(node)));
  const review = colleagues.filter(({ node }) => sha(node.commit?.oid)).sort((a, b) => (b.at ?? 0) - (a.at ?? 0))[0];
  const requests = asked.filter(node => isBot(node.requestedReviewer)).map(node => ({
    at: time(node.createdAt), trusted: own.has(name(node.actor) ?? '') || internal.has(name(node.actor) ?? ''),
  })).filter((r): r is { at: number; trusted: boolean } => r.at !== undefined).sort((a, b) => b.at - a.at).slice(0, 5);
  const bot = by(node => isBot(node.author) && node.state !== 'DISMISSED' && typeof node.id === 'string')
    .flatMap(({ node, at, edited }): Item[] => at === undefined ? [] : [{ id: node.id, at: edited ?? at, bot: name(node.author)!,
      ...(node.state && { state: String(node.state) }), ...(sha(node.commit?.oid) && { head: node.commit.oid }) }])
    .sort((a, b) => b.at - a.at);
  const committed = time(nodes(pr.commits)?.[0]?.commit?.committedDate);
  const lastAuthor = latest(by(node => !!author && name(node.author) === author).map(item => item.at));
  const lastTeam = latest(colleagues.map(item => item.at));
  const source = createHash('sha256').update(JSON.stringify(bot.map(({ id, at, state }) => [id, at, state]))).digest('hex').slice(0, 32);
  return {
    triage: {
      ...(requests.length && { asked: requests }),
      ...(pending.some(node => isBot(node.requestedReviewer)) && { pending: true as const }),
      ...(lastAuthor !== undefined && { author: lastAuthor }), ...(lastTeam !== undefined && { team: lastTeam }),
      ...(review?.at !== undefined && { teamReview: { at: review.at, head: review.node.commit.oid, ...(own.has(name(review.node.author) ?? '') && { own: true as const }) } }),
      ...(bot.length && { bot: bot[0].at }),
      ...(committed !== undefined && { committed }),
    },
    ...(bot.length && { unread: { source, items: bot } }),
  };
}

const words: Record<string, BotDecision['value']> = {
  'ready for human review': 'ready', 'ready for human review (with comments)': 'comments', 'request changes': 'changes',
};
// The review bot starts its comment with a hidden marker and gives its decision
// on a line of its own. Two different decisions in one text prove nothing.
export function parseDecision(body: unknown): BotDecision['value'] | undefined {
  if (typeof body !== 'string' || !/^\s*<!--[^\n]{1,200}-->/.test(body)) return;
  const found = [...body.matchAll(/^\*\*Decision:\*\*[ \t]*(.+?)[ \t]*\r?$/gm)].map(match => words[match[1].toLowerCase()]);
  return found.length && found.every(value => value === found[0]) ? found[0] : undefined;
}

// The newest decision wins. A comment names no commit, so it takes the commit of
// a review that the same bot sent within ten minutes of it.
export function decide(items: Item[], bodies: ReadonlyMap<string, unknown>): BotDecision | undefined {
  for (const item of items) {
    const value = item.state === 'APPROVED' ? 'ready' : item.state === 'CHANGES_REQUESTED' ? 'changes' : parseDecision(bodies.get(item.id));
    if (!value) continue;
    const near = items.filter(other => other.head && other.bot === item.bot && Math.abs(other.at - item.at) <= 10 * 60_000)
      .sort((a, b) => Math.abs(a.at - item.at) - Math.abs(b.at - item.at))[0];
    return { value, at: item.at, head: item.head ?? near?.head ?? null };
  }
}

const perPull = 4, perRead = 24;
type Read = { old?: Triage; triage?: Triage; unread?: Unread };

// Ask for the text of new bot comments only, find the decision and drop the
// text. One request covers a whole batch. Until it succeeds the last decision
// stays, marked unread, so nothing calls it current.
export async function readDecisions(run: (args: string[]) => Promise<string>, pulls: Read[]) {
  const due: { pull: Read; items: Item[] }[] = [];
  let count = 0;
  for (const pull of pulls) {
    const { old, triage, unread } = pull;
    if (!triage || !unread) continue;
    Object.assign(triage, old?.decision && { decision: old.decision }, old?.source && { source: old.source });
    if (old?.source === unread.source) continue;
    triage.unread = true;
    const items = unread.items.slice(0, perPull);
    const text = items.filter(item => !item.state || item.state === 'COMMENTED').length;
    if (count + text > perRead) continue;
    count += text;
    due.push({ pull, items });
  }
  const ids = due.flatMap(({ items }) => items.filter(item => !item.state || item.state === 'COMMENTED').map(item => item.id));
  const bodies = new Map<string, unknown>();
  if (ids.length) {
    let result;
    try {
      result = JSON.parse(await run(['api', 'graphql', '--hostname', 'github.com', '-f',
        `query=query LedgerDecision($ids:[ID!]!) { nodes(ids:$ids) { __typename
          ... on IssueComment { id body } ... on PullRequestReview { id body } } }`,
        ...ids.flatMap(id => ['-f', 'ids[]=' + id])]));
    } catch { return false; }
    // A deleted comment comes back as null with an error. It has no decision.
    if (!Array.isArray(result?.data?.nodes)) return false;
    for (const node of result.data.nodes) if (node) bodies.set(node.id, node.body);
  }
  for (const { pull: { old, triage, unread }, items } of due) {
    const found = decide(items, bodies);
    // Older than everything read just now, so nothing replaced it.
    const kept = old?.decision && old.decision.at < items.at(-1)!.at && unread!.items.length > items.length ? old.decision : undefined;
    delete triage!.unread;
    delete triage!.decision;
    Object.assign(triage!, { source: unread!.source }, (found ?? kept) && { decision: found ?? kept });
  }
  return true;
}

// Whether the bot's decision is about the commit that the PR has now. "unknown"
// must never be shown as ready.
export function coverage({ head, headSeen, triage }: Observation): 'current' | 'old' | 'unknown' | undefined {
  const decision = triage?.decision;
  if (!decision) return;
  if (decision.head) return decision.head === head ? 'current' : 'old';
  if (decision.at < Math.max(triage.committed ?? 0, headSeen?.after ?? 0)) return 'old';
  // Without a commit, a trusted request made after Ledger first saw this head
  // proves it, unless an earlier review could still have been running.
  if (headSeen && triage.asked?.some(r => r.trusted && r.at >= headSeen.at && r.at < decision.at) &&
      !triage.asked.some(r => r.at < headSeen.at && headSeen.at - r.at < reviewPatience)) return 'current';
  return 'unknown';
}

const natural = (value: unknown) => value === undefined || (Number.isSafeInteger(value) && (value as number) >= 0);
export function validTriage(value: unknown): value is Triage {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { decision, unread, source, asked, pending, author, team, bot, teamReview, committed, ...rest } = value as Triage;
  return !Object.keys(rest).length && [author, team, bot, committed].every(natural) &&
    [unread, pending].every(flag => flag === undefined || flag === true) &&
    (source === undefined || /^[a-f0-9]{32}$/.test(source)) &&
    (decision === undefined || (decisions.includes(decision?.value) && Number.isSafeInteger(decision.at) &&
      (decision.head === null || sha(decision.head)) && Object.keys(decision).length === 3)) &&
    (teamReview === undefined || (Number.isSafeInteger(teamReview?.at) && sha(teamReview.head))) &&
    (asked === undefined || (Array.isArray(asked) && asked.length <= 5 &&
      asked.every(r => Number.isSafeInteger(r?.at) && typeof r.trusted === 'boolean')));
}

// Every space can name accounts. Matching happens in memory while reading GitHub.
export function readLogins(db: DatabaseSync): Logins {
  const found = { own: new Set<string>(), internal: new Set<string>(), bots: new Set<string>() };
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE name IN ('events','removed_spaces')").all().map(row => row.name);
  if (!tables.includes('events')) return found;
  const removed = tables.includes('removed_spaces') ? 'AND e.space NOT IN (SELECT id FROM removed_spaces)' : '';
  for (const { lists } of db.prepare(`SELECT json_extract(e.result,'$.logins') AS lists FROM events e
    WHERE e.item IS NULL AND e.space IS NOT NULL ${removed} AND e.revision=
      (SELECT MAX(revision) FROM events WHERE space=e.space AND item IS NULL)`).all()) {
    const { own = [], internal = [], reviewBots = [] } = lists ? JSON.parse(String(lists)) as Record<string, string[]> : {};
    for (const [set, names] of [[found.own, own], [found.internal, internal], [found.bots, reviewBots]] as const)
      for (const value of names) if (validLogin(value)) set.add(value);
  }
  return found;
}
