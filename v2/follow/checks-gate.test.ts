import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateChecks, readChecksEvidence, validChecksEvidence } from './checks-gate.js';
import type { Followed } from './store.js';

const target = { repoId: 'R_1', repo: 'org/repo', number: 9, base: 'main', head: 'a'.repeat(40), at: 100 };
const connection = (nodes: unknown[]) => ({ totalCount: nodes.length, nodes, pageInfo: { hasNextPage: false } });
const build = { __typename: 'CheckRun', name: 'build', checkSuite: { app: { databaseId: 8 } },
  isRequired: true, status: 'COMPLETED', conclusion: 'SUCCESS' };
const lint = { __typename: 'StatusContext', context: 'lint', state: 'SUCCESS', isRequired: true };

function sample(nodes: unknown[] = [build, lint]) {
  return { id: target.repoId, databaseId: 42, pullRequest: {
    number: target.number, baseRefName: target.base, headRefOid: target.head,
    baseRef: {
      branchProtectionRule: { requiresStatusChecks: true, requiredStatusChecks: [{ context: 'lint', app: null }] },
      rules: connection([{ type: 'REQUIRED_STATUS_CHECKS', parameters: {
        requiredStatusChecks: [{ context: 'build', integrationId: 8 }],
      } }]),
    },
    commits: { nodes: [{ commit: { oid: target.head, statusCheckRollup: { contexts: connection(nodes) } } }] },
  } };
}

async function read(repository = sample()) {
  let args: string[] = [];
  const evidence = await readChecksEvidence(async input => {
    args = input;
    return JSON.stringify({ data: { repository } });
  }, target);
  assert.ok(args.includes('number=9') && args.includes('owner=org') && args.includes('name=repo'));
  assert.match(args.join(' '), /isRequired\(pullRequestNumber:\$number\)/);
  return evidence;
}

async function record(nodes?: unknown[]): Promise<Followed> {
  return { ...target, active: true, standalone: true, tasks: [], gapAt: null,
    observation: { at: target.at, head: target.head, base: target.base, state: 'open', draft: false, merged: false,
      checks: 'SUCCESS', reviews: 'r', comments: 'c', checksEvidence: await read(sample(nodes)) } };
}

test('both classic and ruleset checks must pass, including required reruns and app pins', async () => {
  const outcome = async (...nodes: unknown[]) => evaluateChecks(await record(nodes), target, 101).outcome;
  assert.equal(await outcome(build, lint, { ...build, isRequired: false, conclusion: 'FAILURE' }), 'satisfied');
  assert.equal(await outcome(build), 'waiting');
  assert.equal(await outcome(lint), 'waiting');
  assert.equal(await outcome(), 'waiting');
  assert.equal(await outcome(lint, { ...build, checkSuite: { app: { databaseId: 7 } } }), 'waiting');
  assert.equal(await outcome(build, { ...lint, state: 'FAILURE' }), 'blocked');
  assert.equal(await outcome(build, lint, { ...build, status: 'IN_PROGRESS' }), 'waiting');
  assert.equal(await outcome({ ...build, conclusion: 'FAILURE' }, lint), 'blocked');
  assert.equal(await outcome({ ...build, conclusion: 'NEUTRAL' }, lint), 'satisfied');
  assert.equal(await outcome({ ...build, conclusion: 'STALE' }, lint), 'unknown');
});

test('green aggregate, missing policy and stale or superseded observations cannot satisfy checks', async () => {
  const current = await record();
  assert.equal(evaluateChecks(current, target, 101).outcome, 'satisfied');
  assert.equal(evaluateChecks(current, target, 999999).outcome, 'unknown');
  assert.equal(evaluateChecks({ ...current, gapAt: 101 }, target, 102).outcome, 'unknown');
  for (const patch of [{ head: 'b'.repeat(40) }, { base: 'dev' }, { at: 101 }, { checksEvidence: undefined }]) {
    const observation = { ...current.observation!, ...patch };
    assert.equal(evaluateChecks({ ...current, observation }, target, 102).outcome, 'unknown');
  }
  for (const patch of [{ repoId: 'other' }, { number: 7 }, { base: 'dev' }])
    assert.equal(evaluateChecks(current, { ...target, ...patch }, 101).outcome, 'unknown');
  for (const required of [[], ['bogus'], [null]])
    assert.equal(validChecksEvidence({ ...target, required }), false);
});

test('partial pages, unsupported policies, changed targets and permission errors yield no evidence', async () => {
  const repo = sample();
  repo.pullRequest.baseRef.rules.pageInfo.hasNextPage = true;
  assert.equal(await read(repo), undefined);
  const partial = sample();
  partial.pullRequest.commits.nodes[0].commit.statusCheckRollup.contexts.totalCount++;
  assert.equal(await read(partial), undefined);
  const unsupported = sample();
  unsupported.pullRequest.baseRef.rules.nodes.push({ type: 'REQUIRED_WORKFLOWS' });
  assert.equal(await read(unsupported), undefined);
  const noPolicy = sample();
  noPolicy.pullRequest.baseRef.rules = connection([]);
  noPolicy.pullRequest.baseRef.branchProtectionRule.requiresStatusChecks = false;
  assert.equal(await read(noPolicy), undefined);
  const drift = sample();
  drift.pullRequest.headRefOid = 'b'.repeat(40);
  assert.equal(await read(drift), undefined);
  assert.equal(await read({ ...sample(), id: 'other' }), undefined);
  assert.equal(await readChecksEvidence(async () => { throw Error('permission denied'); }, target), undefined);
  assert.equal(await readChecksEvidence(async () => JSON.stringify({ errors: [{}], data: { repository: sample() } }), target), undefined);
});
