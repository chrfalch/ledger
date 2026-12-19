import { prSnapshot, type MergeEvaluation } from './merge.js';
import type { Followed, Key } from './store.js';

// Keep gate evidence separate from comment and review-change fingerprints.
export const reviewFields = `
  reviewDecision
  gateReviews: reviews(first: 100) {
    totalCount pageInfo { hasNextPage }
    nodes { id state submittedAt commit { oid } }
  }`;

export type ReviewEvidence = {
  head: string;
  base: string;
  decision: 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | null;
  submittedAt: number | null;
  approvedAt: number | null;
};

function timestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function validReviewEvidence(value: unknown): value is ReviewEvidence {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { head, base, decision, submittedAt, approvedAt } = value as Partial<ReviewEvidence>;
  return Object.keys(value).length === 5 && typeof head === 'string' && /^[a-f0-9]{40}$/.test(head) &&
    typeof base === 'string' && !!base && !/[\x00-\x20\x7f]/.test(base) &&
    (decision === null || decision === 'APPROVED' || decision === 'CHANGES_REQUESTED' || decision === 'REVIEW_REQUIRED') &&
    (submittedAt === null || timestamp(submittedAt)) &&
    (approvedAt === null || (timestamp(approvedAt) && timestamp(submittedAt) && approvedAt <= submittedAt));
}

// Omit partial pages, even if an early review appears sufficient. Never persist
// authors, review bodies, IDs or a previous head's decision in this projection.
export function parseReviewEvidence(pr: any, head: string): ReviewEvidence | undefined {
  const page = pr?.gateReviews;
  if (pr?.headRefOid !== head || !Array.isArray(page?.nodes) || page.nodes.length > 100 ||
      page.totalCount !== page.nodes.length || page.pageInfo?.hasNextPage !== false) return;
  const evidence: ReviewEvidence = {
    head, base: pr.baseRefName, decision: pr.reviewDecision ?? null, submittedAt: null, approvedAt: null,
  };
  const seen = new Set<string>();
  for (const review of page.nodes) {
    if (typeof review?.id !== 'string' || !review.id.trim() || seen.has(review.id)) return;
    seen.add(review.id);
    if (review.state === 'PENDING' || review.state === 'DISMISSED') continue;
    if (!['COMMENTED', 'APPROVED', 'CHANGES_REQUESTED'].includes(review.state)) return;
    const oid = review.commit?.oid;
    if (typeof oid !== 'string' || !/^[a-f0-9]{40}$/.test(oid)) return;
    if (oid !== head) continue;
    const time = review.submittedAt;
    if (typeof time !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(time)) return;
    const at = Date.parse(time);
    if (!timestamp(at) || new Date(at).toISOString().slice(0, 19) !== time.slice(0, 19)) return;
    evidence.submittedAt = Math.max(at, evidence.submittedAt ?? 0);
    if (review.state === 'APPROVED') evidence.approvedAt = Math.max(at, evidence.approvedAt ?? 0);
  }
  return validReviewEvidence(evidence) ? evidence : undefined;
}

export function evaluateReview(record: Followed | undefined,
  expected: Key & { base: string; condition: 'review' | 'approval'; baseline: number },
  now = Date.now()): MergeEvaluation {
  if (!record || record.repoId !== expected.repoId || record.number !== expected.number)
    return { state: 'unknown', fresh: false, outcome: 'unknown', reason: 'No matching repository and PR number' };
  const snapshot = prSnapshot(record, now);
  const evidence = record.observation?.reviewEvidence;
  if (!snapshot.fresh || snapshot.base !== expected.base || !validReviewEvidence(evidence) ||
      evidence.head !== snapshot.head || evidence.base !== expected.base ||
      (evidence.submittedAt !== null && evidence.submittedAt > snapshot.observedAt!))
    return { ...snapshot, outcome: 'unknown', reason: 'Refresh missing, stale or incomplete review evidence for this head and base' };

  if (expected.condition === 'review') {
    if (!timestamp(expected.baseline) || expected.baseline > snapshot.observedAt!)
      return { ...snapshot, outcome: 'unknown', reason: 'A review baseline and a subsequent observation are required' };
    if (evidence.submittedAt !== null && evidence.submittedAt > expected.baseline)
      return { ...snapshot, outcome: 'satisfied', reason: 'Review submitted on this head after the baseline' };
    return { ...snapshot, outcome: 'waiting', reason: 'Waiting for a submitted review on this head after the baseline' };
  }
  // GitHub applies its reviewer, count and code-owner rules. A raw approval
  // count cannot establish that policy, even with a complete review page.
  if (evidence.decision === null)
    return { ...snapshot, outcome: 'unknown', reason: 'GitHub review policy decision unavailable' };
  if (evidence.decision === 'APPROVED' && evidence.approvedAt !== null)
    return { ...snapshot, outcome: 'satisfied', reason: 'GitHub approval policy met with approval on this head' };
  return { ...snapshot, outcome: 'waiting', reason: evidence.decision === 'CHANGES_REQUESTED'
    ? 'Changes requested by a reviewer' : 'Waiting for approval on this head under GitHub review policy' };
}
