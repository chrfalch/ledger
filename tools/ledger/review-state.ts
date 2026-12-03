import { FINISHED, isKind, STAGES } from './kinds.js';

export type ReviewState = 'ready' | 'in-review';

/** What GitHub says of a task's PR; `isDraft` is left out when unknown, and `unresolvedThreads` when GitHub's answer cannot tell. */
export type ReviewFacts = { state: string; isDraft?: boolean; unresolvedThreads?: number };

/** A skipped review passes too, as the stage moves on past it. */
function reviewPassed(kind = 'code', stage: string | undefined): boolean {
  if (stage === FINISHED) return true;
  const stages = isKind(kind) ? STAGES[kind] : [];
  return stage !== undefined && stages.indexOf(stage) > stages.indexOf('review');
}

/**
 * The review state of a task of `kind`, code when none, at `stage`, whose PR GitHub describes as `pr`: an open PR that
 * is not a draft is ready, and in review once the review stage has passed and no review thread is unresolved. Any other
 * PR, or none, has no review state.
 */
export function reviewStateOf(kind: string | undefined, stage: string | undefined, pr: ReviewFacts | undefined): ReviewState | undefined {
  if (pr?.state !== 'OPEN' || pr.isDraft !== false) return undefined;
  return reviewPassed(kind, stage) && pr.unresolvedThreads === 0 ? 'in-review' : 'ready';
}
