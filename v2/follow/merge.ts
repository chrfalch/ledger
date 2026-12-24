import { latestFeedback, type Approval, type Failed, type Feedback } from './evidence.js';
import { parseReference } from './reference.js';
import type { FollowStore, Followed, Key, Ref } from './store.js';
import { coverage, type BotDecision } from './triage.js';

// This is an age limit on explicitly pulled evidence. It never schedules a refresh.
export const mergeFreshnessMs = 15 * 60 * 1000;
export type PrSnapshot = {
  state: 'open' | 'draft' | 'closed' | 'merged' | 'unknown';
  title?: string; author?: string; approvals?: Approval[]; changesRequested?: string[]; checks?: string; reviews?: string; observedAt?: number;
  fresh: boolean; head?: string; base?: string;
  // The earliest planned read. Budget limits and outages can delay it.
  nextCheckAt?: number;
  // feedbackIncomplete: newer comments may exist that Ledger has not read yet.
  // awaiting: workflow runs that have not started, because a maintainer has to approve them.
  // botDecision: `covers` is "unknown" when nothing proves which commit the bot read.
  awaiting?: number; botDecision?: { value: BotDecision['value']; covers: 'current' | 'old' | 'unknown' };
  failed?: Failed; passed?: number; feedback?: Feedback[]; feedbackIncomplete?: true;
};

export function prSnapshot(record: Followed | undefined, now = Date.now()): PrSnapshot {
  const o = record?.observation;
  if (!record?.active || !o) return { state: 'unknown', fresh: false };
  const info = { observedAt: o.at, head: o.head, base: o.base, title: o.title,
    ...(o.author && { author: o.author }),
    ...(o.nextCheckAt !== undefined && { nextCheckAt: o.nextCheckAt }) };
  // Pre-upgrade records lack the base and explicit merged flag. Preserve
  // display context but withhold outcomes until a complete check arrives.
  if (record.gapAt !== null || !Number.isSafeInteger(now) || !Number.isSafeInteger(o.at) ||
      o.at < 0 || o.at > now || now - o.at > mergeFreshnessMs ||
      !o.base || !/^[a-f0-9]{40}$/.test(o.head) || typeof o.draft !== 'boolean' ||
      o.merged !== (o.state === 'merged') || (o.merged && o.draft) ||
      !['open', 'closed', 'merged'].includes(o.state)) {
    return { ...info, state: 'unknown', fresh: false };
  }
  const feedback = latestFeedback([...(o.feedback?.comments ?? []), ...(o.feedback?.reviews ?? [])], 5);
  const count = o.reviewStates?.length;
  return { ...info, state: o.state === 'open' && o.draft ? 'draft' : o.state, fresh: true,
    checks: o.checks, reviews: count === undefined ? undefined : count + (count === 1 ? ' review' : ' reviews'),
    ...(o.approvals && { approvals: o.approvals }),
    ...(o.changesRequested && { changesRequested: o.changesRequested }),
    ...(o.failed && { failed: o.failed }), ...(o.passed !== undefined && { passed: o.passed }),
    ...(o.awaiting && { awaiting: o.awaiting }),
    ...(o.triage?.decision && { botDecision: { value: o.triage.decision.value, covers: coverage(o)! } }), ...(feedback.length && { feedback }),
    ...((o.commentsDue || !o.feedback?.comments || !o.feedback.reviews) && { feedbackIncomplete: true as const }) };
}

// Tracking accepts a complete observation of any age. Delivery never does.
export function trackable(record: Followed | undefined): boolean {
  const at = record?.observation?.at;
  return at !== undefined && at <= Date.now() && prSnapshot(record, at).fresh;
}

export function resolvePr(store: FollowStore, reference: string, now = Date.now(), tracking = false): Ref & { base: string } {
  const { repo, number } = parseReference(reference);
  const matches = store.list().filter(r => r.repo === repo && r.number === number);
  if (matches.length > 1) throw Error('Ambiguous PR identity');
  const record = matches[0];
  const snapshot = prSnapshot(record, now);
  if ((!snapshot.fresh && !(tracking && trackable(record))) || !snapshot.base) throw Error('Follow or refresh this PR before linking it');
  return { repoId: record.repoId, repo, number, base: snapshot.base };
}

export type MergeEvaluation = PrSnapshot & {
  outcome: 'waiting' | 'blocked' | 'satisfied' | 'unknown'; reason: string;
};

// Called only for delivery links requiring merge. Never apply this to a
// tracking link, an approval gate, or a task's human-readable URL. A stacked
// link accepts another destination while open. Only a merge into base satisfies it.
export function evaluateMerge(record: Followed | undefined, expected: Key & { base: string; stacked?: true },
  now = Date.now()): MergeEvaluation {
  if (!record || record.repoId !== expected.repoId || record.number !== expected.number)
    return { state: 'unknown', fresh: false, outcome: 'unknown', reason: 'No matching repository and PR number' };
  const snapshot = prSnapshot(record, now);
  // Age invalidates mutable checks and reviews, but cannot undo an observed
  // merge. Revalidate the original observation, including gaps and identity,
  // without making that snapshot fresh for registration or other gates.
  const elsewhere = snapshot.base !== expected.base;
  const strayed = 'Merged into ' + snapshot.base + ', not ' + expected.base + '. Link the PR that brings it to ' + expected.base;
  if (!snapshot.fresh && Number.isSafeInteger(now) && snapshot.observedAt !== undefined &&
      snapshot.observedAt < now && (!elsewhere || expected.stacked) &&
      prSnapshot(record, snapshot.observedAt).state === 'merged')
    return elsewhere ? { ...snapshot, state: 'merged', outcome: 'blocked', reason: strayed }
      : { ...snapshot, state: 'merged', outcome: 'satisfied', reason: 'PR merged into the required branch' };
  if (!snapshot.fresh)
    return { ...snapshot, outcome: 'unknown', reason: 'Refresh missing, incomplete or stale PR evidence' };
  if (elsewhere && !expected.stacked)
    return { ...snapshot, outcome: 'unknown', reason: 'PR destination differs from the required branch' };
  if (snapshot.state === 'closed')
    return { ...snapshot, outcome: 'blocked', reason: record.observation?.landed
      ? 'Closed on GitHub but labelled Merged. Confirm that it landed'
      : 'PR closed without merging' };
  if (elsewhere && snapshot.state === 'merged')
    return { ...snapshot, outcome: 'blocked', reason: strayed };
  if (snapshot.state === 'merged')
    return { ...snapshot, outcome: 'satisfied', reason: 'PR merged into the required branch' };
  // Describe the next visible step. Only a confirmed merge satisfies this link.
  const waiting = (reason: string): MergeEvaluation => ({ ...snapshot, outcome: 'waiting', reason });
  if (elsewhere) return waiting('Targets ' + snapshot.base + ', must reach ' + expected.base);
  if (snapshot.state === 'draft') return waiting('Waiting to be marked ready for review');
  const review = record.observation?.reviewEvidence;
  if (review && review.head === snapshot.head && review.base === snapshot.base &&
      (review.submittedAt === null || review.submittedAt <= snapshot.observedAt!)) {
    if (review.decision === 'CHANGES_REQUESTED') return waiting('Changes requested by a reviewer');
    if (review.submittedAt === null) return waiting('Waiting for review');
    if (review.decision === 'REVIEW_REQUIRED') return waiting('Waiting for approval');
  } else if (review || record.observation?.reviewStates?.every(s => s === 'PENDING' || s === 'DISMISSED')) {
    return waiting('Waiting for review');
  }
  return waiting('Waiting for merge into ' + expected.base);
}
