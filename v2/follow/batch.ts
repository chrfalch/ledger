import { createHash } from 'node:crypto';
import { authorFields, checkFields, labelFields, labelledMerged, loginOf, readCommitChecks, readDecisions, reviewerFields, type Approval, type Failed, type FeedbackRead } from './evidence.js';
import { commentSummary, gh, reviewSummary } from './github.js';
import { parseReference } from './reference.js';
import { parseReviewEvidence, reviewFields, type ReviewEvidence } from './review-gate.js';
import type { Ref, Observation } from './store.js';
import { noLogins, readTriage, triageFields, type Logins, type Triage, type Unread } from './triage.js';

// A change detector, never a replacement for required-check evidence.
export type Hint = {
  at: number;
  head: string;
  state: Observation['state'];
  draft: boolean;
  base: string;
  merged: boolean;
  landed?: true;
  title: string;
  author: string | null;
  approvals?: Approval[];
  changesRequested?: string[];
  checks: string;
  failed?: Failed;
  passed?: number;
  awaiting?: number;
  triage?: Triage;
  unread?: Unread;
  comments?: string;
  updatedAt: string;
  fingerprint: string;
  reviewEvidence?: ReviewEvidence;
  summary?: Omit<ReturnType<typeof reviewSummary>, 'others' | 'feedback'>;
  others?: Observation['others'];
  feedback?: FeedbackRead;
};
type Batch = { items: (Hint | null)[]; remaining?: number; resetAt?: number };

const fields = (i: number) => `
  id databaseId nameWithOwner
  pullRequest(number: $number${i}) {
    number state isDraft headRefOid baseRefName merged title author { login } updatedAt ${labelFields}
    ${reviewFields.replace('submittedAt', `updatedAt ${reviewerFields}`)}
    commits(last: 1) { nodes { commit { oid committedDate ${checkFields} } } }
    ${triageFields}
    comments(first:10) { totalCount nodes { id updatedAt ${authorFields} } }
    reviewThreads { totalCount }
  }`;

function count(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
}
function time(s: unknown) {
  return typeof s === 'string' && Number.isFinite(Date.parse(s)) ? Date.parse(s) : undefined;
}

function decode(ref: Ref, data: unknown, at: number, logins: Logins): Hint | null {
  const { own } = logins;
  const repo = data as {
    id: string;
    databaseId?: number;
    nameWithOwner: string;
    pullRequest: {
      number: number;
      state: string;
      isDraft: boolean;
      headRefOid: string;
      baseRefName: string;
      merged: boolean;
      labels?: { nodes?: unknown } | null;
      title: string;
      author?: unknown;
      updatedAt: string;
      reviewDecision: string | null;
      commits: { nodes: { commit: { oid: string; statusCheckRollup: { state: string } | null } }[] };
      comments: { totalCount: number; nodes?: unknown[] };
      gateReviews: { totalCount: number; nodes: unknown[] };
      reviewThreads: { totalCount: number };
    };
  };
  if (
    !repo ||
    typeof repo.nameWithOwner !== 'string' ||
    repo.nameWithOwner.toLowerCase() !== ref.repo.toLowerCase() ||
    (repo.id !== ref.repoId &&
      !(count(repo.databaseId) && repo.databaseId > 0 && String(repo.databaseId) === ref.repoId))
  )
    return null;
  const pr = repo.pullRequest;
  const nodes = pr?.commits?.nodes;
  if (
    !pr ||
    pr.number !== ref.number ||
    !['OPEN', 'MERGED', 'CLOSED'].includes(pr.state) ||
    pr.merged !== (pr.state === 'MERGED') ||
    typeof pr.isDraft !== 'boolean' ||
    typeof pr.baseRefName !== 'string' ||
    !pr.baseRefName ||
    /[\x00-\x20\x7f]/.test(pr.baseRefName) ||
    typeof pr.title !== 'string' ||
    time(pr.updatedAt) === undefined ||
    typeof pr.headRefOid !== 'string' ||
    !/^[a-f0-9]{40}$/.test(pr.headRefOid) ||
    !Array.isArray(nodes) ||
    nodes.length !== 1 ||
    nodes[0]?.commit?.oid !== pr.headRefOid ||
    !count(pr.comments?.totalCount) ||
    !count(pr.gateReviews?.totalCount) ||
    !Array.isArray(pr.gateReviews.nodes) ||
    pr.gateReviews.nodes.length > 100 ||
    !count(pr.reviewThreads?.totalCount) ||
    (pr.reviewDecision !== null &&
      !['APPROVED', 'CHANGES_REQUESTED', 'REVIEW_REQUIRED'].includes(pr.reviewDecision))
  )
    return null;
  const rollup = nodes[0].commit.statusCheckRollup;
  if (rollup !== null && !['EXPECTED', 'ERROR', 'FAILURE', 'PENDING', 'SUCCESS'].includes(rollup?.state))
    return null;
  const reviewEvidence = parseReviewEvidence(pr, pr.headRefOid);
  const { checks, failed, passed, awaiting } = readCommitChecks(nodes[0].commit);
  const hint = {
    head: pr.headRefOid,
    state: pr.state.toLowerCase() as Hint['state'],
    draft: pr.isDraft,
    base: pr.baseRefName,
    merged: pr.merged,
    ...(labelledMerged(pr) && { landed: true as const }),
    title: pr.title,
    checks,
    updatedAt: pr.updatedAt,
  };
  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify([
        hint,
        pr.reviewDecision,
        pr.comments.totalCount,
        pr.gateReviews.totalCount,
        // A renamed or deleted author is not a change to the review.
        pr.gateReviews.nodes
          .map((node) => JSON.stringify({ ...(node as object), author: undefined, viewerDidAuthor: undefined, authorAssociation: undefined, url: undefined }))
          .sort(),
        pr.reviewThreads.totalCount,
      ]),
    )
    .digest('hex');
  let summary;
  let others: Observation['others'];
  const feedback: FeedbackRead = {};
  if (pr.gateReviews.totalCount <= 100) {
    try {
      ({ others, feedback: feedback.reviews, ...summary } = reviewSummary(pr.gateReviews, own));
    } catch {
      return null;
    }
  }
  let comments;
  if (!pr.reviewThreads.totalCount && pr.comments.totalCount <= 10) {
    try {
      const read = commentSummary({ ...pr.comments, nodes: pr.comments.nodes ?? [] }, own);
      comments = read.comments;
      others = { ...others, ...read.others };
      feedback.comments = read.feedback;
    } catch {
      /* Request details separately when the comment page is incomplete. */
    }
  }
  // The author and the number of passed checks stay out of the fingerprint.
  // A rename, or one more check that passes, is not a change to the PR.
  return { at, ...hint, author: loginOf(pr.author),
    ...(pr.gateReviews.totalCount <= 100 && readDecisions(pr.gateReviews.nodes)), ...(failed && { failed }), ...(passed !== undefined && { passed }),
    ...(awaiting !== undefined && { awaiting }), ...readTriage(pr, pr.gateReviews, logins), comments, fingerprint, summary, others, feedback, ...(reviewEvidence && { reviewEvidence }) };
}

export async function readBatch(refs: Ref[], run = gh, discover?: (i:number, repoId:string)=>void,
  logins: Logins = noLogins): Promise<Batch> {
  if (refs.length > 25) throw Error('At most 25 PRs per GitHub batch');
  const items: Batch['items'] = refs.map(() => null);
  const variables: string[] = [],
    bindings: string[] = [],
    queries: string[] = [];
  const aliases = new Map<string, number>();
  refs.forEach((ref, i) => {
    if (
      typeof ref?.repoId !== 'string' ||
      typeof ref.repo !== 'string' ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(ref.repoId) ||
      !count(ref.number) ||
      ref.number > 2147483647
    )
      return;
    try {
      parseReference(ref.repo + '#' + ref.number);
    } catch {
      return;
    }
    const [owner, name] = ref.repo.split('/');
    variables.push(`$owner${i}:String!,$name${i}:String!,$number${i}:Int!`);
    bindings.push(
      '-f',
      'owner' + i + '=' + owner,
      '-f',
      'name' + i + '=' + name,
      '-F',
      'number' + i + '=' + ref.number,
    );
    aliases.set('r' + i, i);
    queries.push(`r${i}: repository(owner:$owner${i},name:$name${i}) {${fields(i)}}`);
  });
  if (!aliases.size) return { items };
  const query = `query LedgerBatch(${variables.join(',')}) { rateLimit { remaining resetAt } ${queries.join('\n')} }`;
  const at = Date.now();
  const failure = 'GitHub batch read failed';
  let result;
  try {
    result = JSON.parse(
      await run(['api', 'graphql', '--hostname', 'github.com', '-f', 'query=' + query, ...bindings]),
    );
  } catch (e) {
    // gh exits nonzero for partial GraphQL failures. Never surface stderr or raw JSON.
    if (!(e instanceof Error && 'stdout' in e && typeof e.stdout === 'string')) throw Error(failure);
    try {
      result = JSON.parse(e.stdout);
    } catch {
      throw Error(failure);
    }
    if (!result?.errors?.length) throw Error(failure);
  }
  if (
    !result?.data ||
    typeof result.data !== 'object' ||
    Array.isArray(result.data) ||
    (result.errors !== undefined && !Array.isArray(result.errors))
  )
    throw Error(failure);
  const invalid = new Set<string>();
  for (const error of result.errors ?? []) {
    const alias = Array.isArray(error?.path) && error.path[0];
    if (!aliases.has(alias)) throw Error(failure);
    invalid.add(alias);
  }
  for (const [alias, i] of aliases) {
    if (invalid.has(alias)) continue;
    const repo = result.data[alias];
    if (discover && !(count(repo?.databaseId) && repo.databaseId > 0)) continue;
    const repoId = discover ? String(repo.databaseId) : refs[i].repoId;
    items[i] = decode({...refs[i],repoId},repo,at,logins);
    if (items[i]) discover?.(i,repoId);
  }
  const rate = result.data.rateLimit;
  const resetAt = time(rate?.resetAt);
  return {
    items,
    ...(count(rate?.remaining) && { remaining: rate.remaining }),
    ...(resetAt !== undefined && { resetAt }),
  };
}
