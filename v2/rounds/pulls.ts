import { checkFields, isBotName, loginOf, readCommitChecks } from '../follow/evidence.js';
import { ciSafety, type CiSafety } from './ci.js';
import { ciState } from './reasons.js';

// What a question about one pull request needs. No description, comment or diff
// is read here. The agent reads those itself and treats them as untrusted text.
export type PullFacts = {
  number: number; title: string; author: string; external: boolean | null;
  state: 'open' | 'closed' | 'merged'; draft: boolean; head: string; base: string;
  createdAt: number; at: number;
  additions: number; deletions: number; files: number;
  // Where the changes are, largest first.
  areas: string[];
  ci: string; checks: string; awaiting?: number;
  // Whether one yes to a review also covers starting CI.
  ciSafety: CiSafety;
  // Open requests for a review by one account: whom, by whom and when.
  asked: { who: string; by: string; at: number }[];
  // Accounts with a review of this very commit.
  reviewed: string[];
  // Everyone else who is already on it.
  others: string[];
};
export type OlderPulls = { numbers: number[]; next: string | null };

const person = '__typename ... on User { login } ... on Bot { login } ... on Team { name }';
const fields = `number title state isDraft headRefOid baseRefName createdAt author { __typename login } authorAssociation
  additions deletions changedFiles files(first:100) { nodes { path changeType additions deletions } }
  assignees(first:10) { nodes { login } }
  reviewRequests(first:20) { nodes { requestedReviewer { ${person} } } }
  asked: timelineItems(last:20,itemTypes:[REVIEW_REQUESTED_EVENT]) { nodes { ... on ReviewRequestedEvent {
    createdAt actor { login } requestedReviewer { ${person} } } } }
  latestReviews(first:20) { nodes { state authorAssociation author { __typename login } commit { oid } } }
  commits(last:1) { nodes { commit { oid ${checkFields} } } }`;

/** One request for up to 15 pull requests, and a page of the oldest open ones. */
export function pullsQuery(repo: string, numbers: number[], older?: { after?: string }) {
  if (numbers.length > 15 || numbers.some(n => !Number.isSafeInteger(n) || n < 1)) throw Error('Invalid pull requests');
  const [owner, name] = repo.split('/');
  return ['api', 'graphql', '--hostname', 'github.com', '-f', 'owner=' + owner, '-f', 'name=' + name,
    ...(older?.after ? ['-f', 'after=' + older.after] : []),
    '-f', `query=query LedgerRoundPulls($owner:String!,$name:String!${older?.after ? ',$after:String!' : ''}) {
      repository(owner:$owner,name:$name) { databaseId nameWithOwner
        ${numbers.map((number, i) => `pull${i}: pullRequest(number:${number}) { ${fields} }`).join('\n')}
        ${older ? `older: pullRequests(first:15, states:[OPEN], orderBy:{field:CREATED_AT,direction:ASC}${older.after ? ',after:$after' : ''}) {
          pageInfo { hasNextPage } edges { cursor node { ${fields} } } }` : ''}
      } }`];
}

const nodes = (list: any): any[] => Array.isArray(list?.nodes) ? list.nodes.filter(Boolean) : [];
const clean = (text: unknown, length: number) =>
  Array.from(String(text).replace(/[\p{C}\s]+/gu, ' ').trim()).slice(0, length).join('');

export function externalAuthor(author: any, association: unknown): boolean | null {
  if (!loginOf(author) || author.__typename !== 'User') return null;
  if (['OWNER', 'MEMBER', 'COLLABORATOR'].includes(String(association))) return false;
  return ['NONE', 'CONTRIBUTOR', 'FIRST_TIMER', 'FIRST_TIME_CONTRIBUTOR'].includes(String(association)) ? true : null;
}

export function readPull(row: any, now: number): PullFacts | undefined {
  const createdAt = Date.parse(row?.createdAt);
  const commit = nodes(row?.commits)[0]?.commit;
  if (!Number.isSafeInteger(row?.number) || !['OPEN', 'CLOSED', 'MERGED'].includes(row.state) || typeof row.isDraft !== 'boolean' ||
      !/^[a-f0-9]{40}$/.test(row.headRefOid) || !Number.isSafeInteger(createdAt) ||
      [row.additions, row.deletions, row.changedFiles].some(n => !Number.isSafeInteger(n) || n < 0)) return;
  const files = nodes(row.files).map(f => ({ path: String(f.path), change: f.changeType, lines: f.additions + f.deletions }));
  const requests = nodes(row.asked).map(r => ({ who: r.requestedReviewer?.login, by: r.actor?.login, at: Date.parse(r.createdAt) }))
    .filter(r => r.who && r.by && Number.isSafeInteger(r.at)).sort((a, b) => b.at - a.at);
  const asked = nodes(row.reviewRequests).flatMap(({ requestedReviewer: r }) => requests.find(one => one.who === r?.login) ?? []).slice(0, 5);
  const areas = new Map<string, number>();
  for (const { path, lines } of files) {
    const area = path.split('/').slice(0, -1).slice(0, 2).join('/') || path;
    areas.set(area, (areas.get(area) ?? 0) + lines);
  }
  const author = loginOf(row.author) ?? 'unknown';
  const others = [
    ...nodes(row.assignees).map(({ login }) => [login, 'is assigned']),
    ...nodes(row.reviewRequests).map(({ requestedReviewer: r }) => r?.__typename === 'User' ? [r.login, 'was asked to review'] :
      r?.__typename === 'Team' ? ['Team ' + clean(r.name, 60), 'was asked to review'] : []),
    ...nodes(row.latestReviews).filter(r => ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(r.authorAssociation))
      .map(r => [loginOf(r.author), r.state === 'APPROVED' ? 'approved' : r.state === 'CHANGES_REQUESTED' ? 'asked for changes' : 'reviewed']),
  ].filter(([login]) => login && login !== author && !isBotName(login)).map(([login, what]) => login + ' ' + what);
  // A head without its own checks has not been tested, whatever an older one says.
  const checks = commit?.oid === row.headRefOid ? readCommitChecks(commit) : { checks: 'unknown' };
  return {
    number: row.number, title: clean(row.title, 200) || 'Untitled', author, external: externalAuthor(row.author, row.authorAssociation),
    state: row.state.toLowerCase(), draft: row.isDraft, head: row.headRefOid, base: clean(row.baseRefName, 200), createdAt, at: now,
    additions: row.additions, deletions: row.deletions, files: row.changedFiles,
    areas: [...areas].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([area]) => clean(area, 120)),
    ci: ciState(checks), checks: checks.checks, ...('awaiting' in checks && checks.awaiting !== undefined && { awaiting: checks.awaiting }),
    ciSafety: ciSafety(files, row.changedFiles), asked,
    reviewed: nodes(row.latestReviews).filter(r => r.commit?.oid === row.headRefOid && !['PENDING', 'DISMISSED'].includes(r.state)).flatMap(r => loginOf(r.author) ?? []),
    others: [...new Set(others)].slice(0, 10),
  };
}
