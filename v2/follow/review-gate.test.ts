import assert from 'node:assert/strict';
import test from 'node:test';
import { mergeFreshnessMs } from './merge.js';
import { evaluateReview, parseReviewEvidence, validReviewEvidence } from './review-gate.js';
import type { Followed, Observation } from './store.js';

const head = 'a'.repeat(40);
const other = 'b'.repeat(40);
const ref = { repoId: 'R1', number: 1 };
const review = { ...ref, condition: 'review' as const, base: 'main', baseline: 1000 };
const approval = { ...review, condition: 'approval' as const };
const submitted = { id: 'review1', state: 'APPROVED', commit: { oid: head }, submittedAt: '1970-01-01T00:00:02Z' };
const page = { nodes: [submitted], totalCount: 1, pageInfo: { hasNextPage: false } };
const pr = { headRefOid: head, baseRefName: 'main', reviewDecision: 'APPROVED', gateReviews: page };
function record(nodes: unknown[], decision: string | null = 'APPROVED', patch: Partial<Observation> = {}): Followed {
  const reviewEvidence = parseReviewEvidence({ ...pr, reviewDecision: decision,
    gateReviews: { ...page, nodes, totalCount: nodes.length } }, head);
  return { ...ref, active: true, gapAt: null, repo: 'org/repo', standalone: false, tasks: ['t'],
    observation: { at: 3000, draft: false, merged: false, state: 'open', head, base: 'main',
      checks: 'SUCCESS', reviews: 'hash', comments: 'hash', reviewEvidence, ...patch } };
}

test('a submitted review after the baseline is distinct from approval, comments and pending reviews', () => {
  for (const state of ['COMMENTED', 'CHANGES_REQUESTED', 'APPROVED']) {
    const current = record([{ ...submitted, state }], null);
    assert.equal(evaluateReview(current, review, 3000).outcome, 'satisfied');
    assert.equal(evaluateReview(current, { ...review, baseline: 2000 }, 3000).outcome, 'waiting');
    assert.equal(evaluateReview(current, approval, 3000).outcome, 'unknown');
  }
  for (const nodes of [[], [{ id: 'draft', state: 'PENDING' }], [{ ...submitted, state: 'DISMISSED' }],
    [{ ...submitted, commit: { oid: other } }]]) {
    const current = record(nodes);
    assert.equal(evaluateReview(current, review, 3000).outcome, 'waiting');
    assert.equal(evaluateReview(current, approval, 3000).outcome, 'waiting');
  }
  for (const baseline of [NaN, -1, 3500])
    assert.equal(evaluateReview(record([submitted]), { ...review, baseline }, 4000).outcome, 'unknown');
});

test('approval needs both GitHub policy and a current-head approval, irrespective of the review baseline', () => {
  const two = [submitted, { ...submitted, id: 'review2' }];
  for (const nodes of [[submitted], two]) {
    for (const decision of ['CHANGES_REQUESTED', 'REVIEW_REQUIRED'])
      assert.equal(evaluateReview(record(nodes, decision), approval, 3000).outcome, 'waiting');
  }
  const ready = record(two);
  assert.equal(evaluateReview(ready, { ...approval, baseline: 2500 }, 3000).outcome, 'satisfied');
  assert.equal(evaluateReview(record(two, null), approval, 3000).outcome, 'unknown');
  assert.equal(evaluateReview(record([{ ...submitted, state: 'COMMENTED' }]), approval, 3000).outcome, 'waiting');
});

test('stale policy, pushes, gaps, missing evidence, mismatched repository or target withhold outcomes', () => {
  const current = record([submitted]);
  for (const request of [review, approval]) {
    for (const bad of [undefined, { ...current, gapAt: 3001 }, { ...current, active: false },
      { ...current, repoId: 'R2' }, { ...current, number: 2 }, record([submitted], 'APPROVED', { head: other }),
      record([submitted], 'APPROVED', { base: 'dev' }), record([submitted], 'APPROVED', { at: 1500 }),
      record([submitted], 'APPROVED', { reviewEvidence: undefined })])
      assert.equal(evaluateReview(bad, request, 3001).outcome, 'unknown');
    assert.equal(evaluateReview(current, request, 3001 + mergeFreshnessMs).outcome, 'unknown');
    assert.equal(evaluateReview(current, { ...request, base: 'dev' }, 3001).outcome, 'unknown');
  }
});

test('incomplete or malformed GraphQL evidence cannot satisfy a requirement', () => {
  const parsed = parseReviewEvidence(pr, head);
  assert.deepEqual(parsed, { head, base: 'main', decision: 'APPROVED', submittedAt: 2000, approvedAt: 2000 });
  assert.equal(parseReviewEvidence(pr, other), undefined);
  assert.equal(validReviewEvidence({ ...parsed, approvedAt: 2500 }), false);
  assert.equal(validReviewEvidence({ ...parsed, body: 'unexpected' }), false);
  for (const patch of [{ totalCount: 2 }, { nodes: null }, { pageInfo: null }, { pageInfo: { hasNextPage: true } },
    { nodes: [submitted, submitted], totalCount: 2 }, { nodes: [null] }, { nodes: [{ ...submitted, commit: null }] },
    { nodes: [{ ...submitted, submittedAt: '2026-02-30T00:00:00Z' }] }, { nodes: [{ ...submitted, state: 'unknown' }] }])
    assert.equal(parseReviewEvidence({ ...pr, gateReviews: { ...page, ...patch } }, head), undefined);
});
