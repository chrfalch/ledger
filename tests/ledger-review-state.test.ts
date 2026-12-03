import assert from 'node:assert/strict';
import test from 'node:test';
import { parsePrFacts, prFactsArgs } from '../tools/ledger/git.js';
import { reviewStateOf } from '../tools/ledger/review-state.js';

const open = (unresolvedThreads = 0) => ({ state: 'OPEN', isDraft: false, unresolvedThreads });

test('an open PR that is not a draft is ready while the review stage has not passed', () => {
  for (const stage of ['plan', 'build', 'verify', 'review', undefined]) assert.equal(reviewStateOf('code', stage, open()), 'ready', String(stage));
});

test('an open PR is in review once the review stage has passed and no thread is unresolved', () => {
  assert.equal(reviewStateOf('code', 'pr', open()), 'in-review');
  assert.equal(reviewStateOf('code', 'finished', open()), 'in-review');
});

test('an open PR past review stays ready while a thread is unresolved, or while how many is unknown', () => {
  assert.equal(reviewStateOf('code', 'pr', open(2)), 'ready');
  assert.equal(reviewStateOf('code', 'finished', { ...open(), unresolvedThreads: undefined }), 'ready');
});

test('a draft, a closed or merged PR, no PR, and a PR whose draft flag is unknown have no review state', () => {
  assert.equal(reviewStateOf('code', 'pr', { ...open(), isDraft: true }), undefined);
  assert.equal(reviewStateOf('code', 'build', { ...open(), isDraft: true }), undefined);
  assert.equal(reviewStateOf('code', 'pr', { ...open(), state: 'CLOSED' }), undefined);
  assert.equal(reviewStateOf('code', 'pr', { ...open(), state: 'MERGED' }), undefined);
  assert.equal(reviewStateOf('code', 'pr', undefined), undefined);
  assert.equal(reviewStateOf('code', 'pr', { state: 'OPEN', unresolvedThreads: 0 }), undefined);
});

test('each kind passes review at its own stages, and a task with no kind is code', () => {
  assert.equal(reviewStateOf('docs', 'build', open()), 'ready');
  assert.equal(reviewStateOf('docs', 'review', open()), 'ready');
  assert.equal(reviewStateOf('docs', 'pr', open()), 'in-review');
  assert.equal(reviewStateOf('investigation', 'report', open()), 'ready');
  assert.equal(reviewStateOf('investigation', 'review', open()), 'ready');
  assert.equal(reviewStateOf('investigation', 'finished', open()), 'in-review');
  assert.equal(reviewStateOf(undefined, 'verify', open()), 'ready');
  assert.equal(reviewStateOf(undefined, 'pr', open()), 'in-review');
});

const answer = (pullRequest: unknown): string => JSON.stringify({ data: { repository: { pullRequest } } });
const threads = (resolved: boolean[], totalCount = resolved.length) => ({ totalCount, nodes: resolved.map((isResolved) => ({ isResolved })) });

test("GitHub's answer gives the PR's state, merge time, draft flag and unresolved threads", () => {
  assert.deepEqual(parsePrFacts(answer({ state: 'OPEN', mergedAt: null, isDraft: false, reviewThreads: threads([true, false, false]) })), {
    state: 'OPEN',
    mergedAt: null,
    isDraft: false,
    unresolvedThreads: 2,
  });
  assert.deepEqual(parsePrFacts(answer({ state: 'MERGED', mergedAt: '2026-12-02T10:00:00Z', isDraft: false, reviewThreads: threads([]) })), {
    state: 'MERGED',
    mergedAt: '2026-12-02T10:00:00Z',
    isDraft: false,
    unresolvedThreads: 0,
  });
});

test('threads GitHub left out make the count unknown only when every thread it gave is resolved', () => {
  const facts = (reviewThreads: unknown) => parsePrFacts(answer({ state: 'OPEN', mergedAt: null, isDraft: false, reviewThreads }));
  assert.deepEqual(facts(threads(Array<boolean>(100).fill(true), 150)), { state: 'OPEN', mergedAt: null, isDraft: false, unresolvedThreads: undefined });
  assert.deepEqual(facts(threads([false, ...Array<boolean>(99).fill(true)], 150)), { state: 'OPEN', mergedAt: null, isDraft: false, unresolvedThreads: 1 });
  assert.deepEqual(facts(undefined), { state: 'OPEN', mergedAt: null, isDraft: false, unresolvedThreads: undefined });
});

test('an answer without a PR state or draft flag is an error', () => {
  for (const stdout of ['not json', JSON.stringify({ errors: [{ message: 'Could not resolve to a PullRequest' }] }), answer(null), answer({ state: 'OPEN', mergedAt: null })]) {
    assert.ok('error' in parsePrFacts(stdout), stdout);
  }
});

test('the GraphQL call names the repo and number of a PR address, and the repo of the folder for a bare number', () => {
  const args = prFactsArgs('https://github.com/me/app/pull/42');
  assert.deepEqual(args?.slice(0, 3), ['api', 'graphql', '-f']);
  assert.match(args?.[3] ?? '', /^query=.*reviewThreads\(first: 100\)/s);
  assert.deepEqual(args?.slice(4), ['-f', 'owner=me', '-f', 'name=app', '-F', 'number=42']);
  assert.deepEqual(prFactsArgs('42')?.slice(4), ['-F', 'owner={owner}', '-F', 'name={repo}', '-F', 'number=42']);
  assert.equal(prFactsArgs('PR #42'), undefined);
});
