import { parseReviewEvidence, reviewFields } from './review-gate.js';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { parseReference } from './reference.js';
import { reviewStates, type ReviewState, type Observation, type Ref } from './store.js';
import { authorFields, checkFields, labelFields, labelledMerged, latestFeedback, loginOf, readApprovals, readChecks, readFeedback, reviewerFields } from './evidence.js';

// Query status metadata without bodies. Inline comments belong to review
// threads and are not part of the PR's top-level issue comments connection.
const query = `query LedgerFollow($owner:String!, $name:String!, $number:Int!) {
  repository(owner:$owner,name:$name) {
    id databaseId nameWithOwner
    pullRequest(number:$number) {
      number state isDraft headRefOid title author { login } baseRefName merged ${labelFields}
      ${reviewFields}
      commits(last:1) { nodes { commit { oid ${checkFields} } } }
      reviews(first:100) { totalCount nodes { id state updatedAt ${reviewerFields} } }
      comments(first:100) { totalCount nodes { id updatedAt ${authorFields} } }
      reviewThreads(first:100) { totalCount nodes {
        id isResolved comments(first:100) { totalCount nodes { id updatedAt ${authorFields} } }
      } }
    }
  }
}`;

type Runner = (args: string[]) => Promise<string>;
export const gh: Runner = async args => (await promisify(execFile)('gh', args, {
  timeout: 15_000, killSignal: 'SIGKILL', maxBuffer: 2 * 1024 * 1024, encoding: 'utf8',
  env: { ...process.env, GH_PROMPT_DISABLED: '1' },
})).stdout;

function requireData(valid: unknown): asserts valid {
  if (!valid) throw Error('Incomplete GitHub PR observation');
}
function token(value: unknown): string {
  requireData(typeof value === 'string' && /^[!-~]{1,256}$/.test(value));
  return value;
}
function rows(connection: unknown, fields: (node: Record<string, unknown>) => unknown[]) {
  const { totalCount, nodes } = (connection ?? {}) as Record<string, unknown>;
  requireData(Array.isArray(nodes) && nodes.length === totalCount && nodes.length <= 100);
  const ids = new Set<string>();
  return nodes.map(node => {
    const id = token(node?.id);
    requireData(!ids.has(id));
    ids.add(id);
    return JSON.stringify([id, ...fields(node)]);
  }).sort();
}
function comments(connection: unknown): string[] {
  return rows(connection, n => [token(n.updatedAt)]);
}
// A deleted or missing author is someone else, so the event stays unread.
export function isOwn(node: unknown, own: ReadonlySet<string>) {
  const { author, viewerDidAuthor } = node as { author?: { login?: unknown } | null; viewerDidAuthor?: unknown };
  return viewerDidAuthor === true || (typeof author?.login === 'string' && own.has(author.login.toLowerCase()));
}
function without(connection: unknown, own: ReadonlySet<string>) {
  const nodes = (connection as { nodes: Record<string, unknown>[] }).nodes.filter(node => !isOwn(node, own));
  return { totalCount: nodes.length, nodes };
}
const latest = (connection: unknown) => (connection as { nodes: { updatedAt: string }[] }).nodes
  .map(node => Date.parse(node.updatedAt));
function newest(times: number[]) {
  // An unreadable time must not pass for an old one.
  return times.length ? { at: times.every(Number.isFinite) ? Math.max(...times) : Number.MAX_SAFE_INTEGER } : {};
}
function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function commentSummary(connection: unknown, own: ReadonlySet<string>) {
  const summary = digest([comments(connection), []]);
  const rest = without(connection, own);
  return { comments: summary, others: { comments: digest([comments(rest), []]), ...newest(latest(rest)) },
    feedback: latestFeedback(readFeedback('comment', (connection as { nodes: unknown[] }).nodes, node => isOwn(node, own))) };
}

export function reviewSummary(connection: unknown, own: ReadonlySet<string>) {
  const read = (page: unknown) => rows(page, n => {
    const state = token(n.state) as ReviewState;
    requireData(reviewStates.includes(state));
    return [state, token(n.updatedAt)];
  });
  const reviews = read(connection);
  // Someone else can dismiss the operator's review.
  const nodes = (connection as { nodes: Record<string, unknown>[] }).nodes
    .filter(node => node.state === 'DISMISSED' || !isOwn(node, own));
  return { reviews:digest(reviews), reviewStates:reviews.map(row => JSON.parse(row)[1] as ReviewState),
    reviewFingerprints:reviews.map(digest), others:{ reviews:digest(read({ totalCount:nodes.length, nodes })) },
    feedback:latestFeedback(readFeedback('review', (connection as { nodes: unknown[] }).nodes, node => isOwn(node, own))) };
}

export async function readGitHub(ref: ReturnType<typeof parseReference>, run: Runner = gh,
  own: ReadonlySet<string> = new Set()):
  Promise<{ ref: Ref; observation: Observation; databaseId?: number }> {
  const target = parseReference(ref.url);
  requireData(target.repo === ref.repo && target.number === ref.number && target.number <= 2147483647);
  const [owner, name] = target.repo.split('/');
  const at = Date.now();
  let result;
  try {
    result = JSON.parse(await run(['api', 'graphql', '--hostname', 'github.com',
      '-f', 'query=' + query, '-f', 'owner=' + owner, '-f', 'name=' + name, '-F', 'number=' + target.number]));
  } catch {
    // gh stderr and GraphQL error messages may include private data.
    throw Error('GitHub PR read failed');
  }
  const repo = result?.data?.repository;
  const pr = repo?.pullRequest;
  requireData((result?.errors === undefined || (Array.isArray(result.errors) && !result.errors.length)) &&
    pr?.number === target.number && ['OPEN', 'CLOSED', 'MERGED'].includes(pr.state));
  // Legacy GraphQL node IDs may carry base64 padding outside the store's
  // identity alphabet. Use GitHub's numeric repository ID in that case.
  const nodeId = token(repo.id);
  const repoId = /^[A-Za-z0-9+/]+={1,2}$/.test(nodeId) && Number.isSafeInteger(repo.databaseId) &&
    repo.databaseId > 0 ? String(repo.databaseId) : nodeId;
  requireData(/^[A-Za-z0-9_-]{1,128}$/.test(repoId));
  const slug = parseReference(token(repo.nameWithOwner) + '#' + target.number).repo;
  const head = token(pr.headRefOid);
  const commits = pr.commits?.nodes;
  requireData(/^[a-f0-9]{40}$/.test(head) && Array.isArray(commits) && commits.length === 1 &&
    commits[0]?.commit?.oid === head);
  const rollup = commits[0].commit.statusCheckRollup;
  if (rollup !== null) token(rollup?.state);
  const checks = rollup === null ? { checks: 'unknown' } : readChecks(rollup);
  requireData(pr.isDraft === undefined || typeof pr.isDraft === 'boolean');
  requireData(pr.merged === undefined || pr.merged === (pr.state === 'MERGED'));
  requireData(pr.title === undefined || typeof pr.title === 'string');
  requireData(pr.baseRefName === undefined || (typeof pr.baseRefName === 'string' &&
    pr.baseRefName.length > 0 && !/[\x00-\x20\x7f]/.test(pr.baseRefName)));
  const reviewEvidence = parseReviewEvidence(pr, head);
  const threads = rows(pr.reviewThreads, n => {
    requireData(typeof n.isResolved === 'boolean');
    return [n.isResolved, comments(n.comments)];
  });
  const topLevel = comments(pr.comments);
  // Anyone may resolve a thread, so its state counts as someone else's even
  // when the operator wrote every comment in it.
  const discussions = (pr.reviewThreads.nodes as { isResolved: boolean; comments: { nodes: unknown[] } }[])
    .map(thread => ({ ...thread, comments: without(thread.comments, own) }))
    .filter(thread => thread.isResolved || thread.comments.nodes.length);
  const rest = without(pr.comments, own);
  const { others, feedback, ...reviews } = reviewSummary(pr.reviews, own);
  const mine = (node: unknown) => isOwn(node, own);
  const inline = (pr.reviewThreads.nodes as { comments: { nodes: unknown[] } }[]).flatMap(thread => thread.comments.nodes);
  return {
    ...(Number.isSafeInteger(repo.databaseId) && repo.databaseId > 0 ? { databaseId: repo.databaseId } : {}),
    ref: { repoId, number: target.number, repo: slug },
    observation: {
      at, head, state: pr.state.toLowerCase(), ...checks,
      ...(pr.isDraft !== undefined && { draft: pr.isDraft }),
      ...(pr.merged !== undefined && { merged: pr.merged }),
      ...(labelledMerged(pr) && { landed: true as const }),
      ...(pr.title !== undefined && { title: pr.title }),
      author: loginOf(pr.author), approvals: readApprovals(pr.reviews.nodes),
      ...(pr.baseRefName !== undefined && { base: pr.baseRefName }),
      ...(reviewEvidence && { reviewEvidence }),
      ...reviews, comments: digest([topLevel, threads]),
      others: { ...others, comments: digest([comments(rest), rows({ totalCount: discussions.length, nodes: discussions },
        n => [n.isResolved, comments(n.comments)])]),
        ...newest([rest, ...discussions.map(thread => thread.comments)].flatMap(latest)) },
      feedback: { reviews: feedback, comments: latestFeedback([
        ...readFeedback('comment', pr.comments.nodes, mine), ...readFeedback('inline', inline, mine)]) },
    },
  };
}
