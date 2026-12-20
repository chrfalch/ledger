import { parseReviewEvidence, reviewFields } from './review-gate.js';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { parseReference } from './reference.js';
import { reviewStates, type ReviewState, type Observation, type Ref } from './store.js';

// Query status metadata without bodies or authors. Inline comments belong to review
// threads and are not part of the PR's top-level issue comments connection.
const query = `query LedgerFollow($owner:String!, $name:String!, $number:Int!) {
  repository(owner:$owner,name:$name) {
    id databaseId nameWithOwner
    pullRequest(number:$number) {
      number state isDraft headRefOid title baseRefName merged
      ${reviewFields}
      commits(last:1) { nodes { commit { oid statusCheckRollup { state } } } }
      reviews(first:100) { totalCount nodes { id state updatedAt } }
      comments(first:100) { totalCount nodes { id updatedAt } }
      reviewThreads(first:100) { totalCount nodes {
        id isResolved comments(first:100) { totalCount nodes { id updatedAt } }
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
function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function commentSummary(connection: unknown) {
  return digest([comments(connection), []]);
}

export function reviewSummary(connection: unknown) {
  const reviews = rows(connection, n => {
    const state = token(n.state) as ReviewState;
    requireData(reviewStates.includes(state));
    return [state, token(n.updatedAt)];
  });
  return { reviews:digest(reviews), reviewStates:reviews.map(row => JSON.parse(row)[1] as ReviewState),
    reviewFingerprints:reviews.map(digest) };
}

export async function readGitHub(ref: ReturnType<typeof parseReference>, run: Runner = gh):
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
  const checks = rollup === null ? 'unknown' : token(rollup?.state);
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
  return {
    ...(Number.isSafeInteger(repo.databaseId) && repo.databaseId > 0 ? { databaseId: repo.databaseId } : {}),
    ref: { repoId, number: target.number, repo: slug },
    observation: {
      at, head, state: pr.state.toLowerCase(), checks,
      ...(pr.isDraft !== undefined && { draft: pr.isDraft }),
      ...(pr.merged !== undefined && { merged: pr.merged }),
      ...(pr.title !== undefined && { title: pr.title }),
      ...(pr.baseRefName !== undefined && { base: pr.baseRefName }),
      ...(reviewEvidence && { reviewEvidence }),
      ...reviewSummary(pr.reviews), comments: digest([comments(pr.comments), threads]),
    },
  };
}
