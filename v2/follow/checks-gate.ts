import { prSnapshot, type MergeEvaluation } from './merge.js';
import type { Followed, Key, Ref } from './store.js';

type Pin = Key & { base: string; head: string; at: number };
type Result = 'passed' | 'pending' | 'failed' | 'missing';
export type ChecksEvidence = Pin & { required: Result[] };

// Read the policy and the head in one response. isRequired alone cannot
// enumerate contexts which have not reported yet. Do not use rollup.state.
const query = `query LedgerRequiredChecks($owner:String!, $name:String!, $number:Int!) {
  repository(owner:$owner,name:$name) {
    id databaseId
    pullRequest(number:$number) {
      number headRefOid baseRefName
      baseRef {
        branchProtectionRule { requiresStatusChecks requiredStatusChecks { context app { databaseId } } }
        rules(first:100) { totalCount pageInfo { hasNextPage } nodes {
          type parameters { ... on RequiredStatusChecksParameters { requiredStatusChecks { context integrationId } } }
        } }
      }
      commits(last:1) { nodes { commit { oid statusCheckRollup {
        contexts(first:100) { totalCount pageInfo { hasNextPage } nodes {
          __typename
          ... on CheckRun { name status conclusion checkSuite { app { databaseId } }
            isRequired(pullRequestNumber:$number) }
          ... on StatusContext { context state isRequired(pullRequestNumber:$number) }
        } }
      } } } }
    }
  }
}`;

export function validChecksEvidence(input: unknown): input is ChecksEvidence {
  const e = input as ChecksEvidence;
  return !!e && typeof e.repoId === 'string' && !!e.repoId && Number.isSafeInteger(e.number) && e.number > 0 &&
    typeof e.base === 'string' && !!e.base && typeof e.head === 'string' && /^[0-9a-f]{40}$/.test(e.head) &&
    Number.isSafeInteger(e.at) && e.at >= 0 && Array.isArray(e.required) && e.required.length > 0 &&
    Array.from(e.required).every(value => ['passed', 'pending', 'failed', 'missing'].includes(value));
}

function requireData(ok: unknown): asserts ok {
  if (!ok) throw Error('Incomplete required checks');
}

function complete(connection: any): any[] {
  requireData(connection?.pageInfo?.hasNextPage === false && Array.isArray(connection.nodes) &&
    connection.totalCount === connection.nodes.length && connection.totalCount <= 100);
  return connection.nodes;
}

function result(node: any): Result {
  if (node.__typename === 'StatusContext') {
    if (node.state === 'SUCCESS') return 'passed';
    if (['PENDING', 'EXPECTED'].includes(node.state)) return 'pending';
    requireData(['FAILURE', 'ERROR'].includes(node.state));
    return 'failed';
  }
  if (node.status !== 'COMPLETED') {
    requireData(['QUEUED', 'REQUESTED', 'PENDING', 'IN_PROGRESS', 'WAITING'].includes(node.status));
    return 'pending';
  }
  if (['SUCCESS', 'SKIPPED', 'NEUTRAL'].includes(node.conclusion)) return 'passed';
  requireData(['FAILURE', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE'].includes(node.conclusion));
  return 'failed';
}

function requiredResults(pr: any): Result[] {
  const policy = new Map<string, { name: string; app: number | null }>();
  function add(name: string, app: number | null) {
    requireData(typeof name === 'string' && name.trim() && (app === null || (Number.isSafeInteger(app) && app > 0)));
    policy.set(JSON.stringify([name, app]), { name, app });
  }
  const classic = pr.baseRef.branchProtectionRule;
  requireData(classic === null || typeof classic.requiresStatusChecks === 'boolean');
  if (classic?.requiresStatusChecks) {
    requireData(Array.isArray(classic.requiredStatusChecks) && classic.requiredStatusChecks.length);
    for (const check of classic.requiredStatusChecks) add(check.context, check.app === null ? null : check.app.databaseId);
  }
  for (const rule of complete(pr.baseRef.rules)) {
    requireData(typeof rule.type === 'string' && !rule.type.includes('WORKFLOW'));
    if (rule.type !== 'REQUIRED_STATUS_CHECKS') continue;
    const checks = rule.parameters.requiredStatusChecks;
    requireData(Array.isArray(checks) && checks.length);
    for (const check of checks) add(check.context, check.integrationId);
  }
  requireData(policy.size);
  const commit = pr.commits.nodes[0].commit;
  requireData(pr.commits.nodes.length === 1 && commit.oid === pr.headRefOid);
  const nodes = commit.statusCheckRollup === null ? [] : complete(commit.statusCheckRollup.contexts);
  const actual = nodes.filter(node => {
    requireData(typeof node.isRequired === 'boolean' && ['StatusContext', 'CheckRun'].includes(node.__typename));
    return node.isRequired;
  }).map(node => ({
    name: node.__typename === 'CheckRun' ? node.name : node.context,
    app: node.checkSuite?.app?.databaseId,
    status: result(node),
  }));
  const outcomes = actual.map(node => node.status);
  for (const { name, app } of policy.values()) {
    if (!actual.some(node => node.name === name && (app === null || node.app === app))) outcomes.push('missing');
  }
  // Never choose the first or last same-name run. All contexts marked
  // required by the provider must pass, including a pending rerun.
  return outcomes.sort();
}

export async function readChecksEvidence(run: (args: string[]) => Promise<string>,
  target: Ref & Pin): Promise<ChecksEvidence | undefined> {
  try {
    const { repoId, number, base, head, at } = target;
    const [owner, name] = target.repo.split('/');
    const data = JSON.parse(await run(['api', 'graphql', '--hostname', 'github.com', '-f', 'query=' + query,
      '-f', 'owner=' + owner, '-f', 'name=' + name, '-F', 'number=' + number]));
    requireData(data.errors === undefined || (Array.isArray(data.errors) && !data.errors.length));
    const repo = data.data.repository;
    const pr = repo.pullRequest;
    requireData((repo.id === repoId || (Number.isSafeInteger(repo.databaseId) && String(repo.databaseId) === repoId)) &&
      pr.number === number && pr.headRefOid === head && pr.baseRefName === base);
    const evidence = { repoId, number, base, head, at, required: requiredResults(pr) };
    if (validChecksEvidence(evidence)) return evidence;
  } catch {
    // Optional read. Permission errors and incomplete pages leave this gate unknown.
  }
}

export function evaluateChecks(record: Followed | undefined, expected: Key & { base: string },
  now = Date.now()): MergeEvaluation {
  if (!record || record.repoId !== expected.repoId || record.number !== expected.number)
    return { state: 'unknown', fresh: false, outcome: 'unknown', reason: 'No matching repository and PR number' };
  const snapshot = prSnapshot(record, now);
  const e = record.observation?.checksEvidence;
  if (!snapshot.fresh || !validChecksEvidence(e) || e.repoId !== expected.repoId || e.number !== expected.number ||
      e.base !== expected.base || e.base !== snapshot.base || e.head !== snapshot.head || e.at !== snapshot.observedAt)
    return { ...snapshot, outcome: 'unknown', reason: 'Refresh required checks and target policy on the current head' };
  if (e.required.includes('failed')) return { ...snapshot, outcome: 'blocked', reason: 'Required check failed or was cancelled' };
  if (e.required.includes('missing')) return { ...snapshot, outcome: 'waiting', reason: 'Required check has not reported' };
  if (e.required.includes('pending')) return { ...snapshot, outcome: 'waiting', reason: 'Required checks pending' };
  return { ...snapshot, outcome: 'satisfied', reason: 'Required checks passed on the current head' };
}
