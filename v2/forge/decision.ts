// @ref LLP 0009#who-can-approve-a-browser-action
// @ref LLP 0009#when-a-merge-becomes-irrevocable
// @ref LLP 0009#one-completion-decision-per-delivered-pr

import {
  evaluateRouteCapability,
  type CapabilityGap,
  type ForgeCapabilities,
  type MergeRoute,
} from './capabilities.js';

export type MergeMethod = 'merge' | 'squash' | 'rebase';
export type MergeMode = 'manual' | 'automatic';

export interface PrIdentity {
  readonly forge: string;
  readonly repositoryId: string;
  readonly pullRequestId: string;
  readonly pullNumber: number;
}

export interface MergeTarget {
  readonly destinationRepositoryId: string;
  readonly baseRef: string;
  readonly reviewedBaseSha: string;
  readonly headRepositoryId: string;
  readonly headRef: string;
  readonly reviewedHeadSha: string;
}

export interface LedgerReviewProof {
  readonly passed: boolean;
  readonly headSha: string;
  readonly baseRef: string;
  readonly baseSha: string;
  readonly reviewRevision: number;
}

export interface AutomaticMergeConsent {
  readonly runId: string;
  readonly deliveryRevision: number;
  readonly childId: string;
  readonly childInRun: boolean;
  readonly parentRetired: boolean;
  readonly childAutonomy: 'merge' | 'pr-only' | 'none';
  readonly allowedDestinationRepositoryIds: readonly string[];
  readonly allowedBaseRefs: readonly string[];
  readonly expectedPrId: string;
  readonly expectedHeadRepositoryId: string;
  readonly expectedHeadRef: string;
  readonly expectedHeadSha: string;
  readonly revokedAtMs?: number;
}

export interface MergeGrant {
  readonly grantId: string;
  readonly operationId: string;
  readonly principal: string;
  readonly mode: MergeMode;
  readonly route: MergeRoute;
  readonly runId: string;
  readonly planRevision: number;
  readonly deliveryRevision: number;
  readonly pr: PrIdentity;
  readonly target: MergeTarget;
  readonly evidenceManifestDigest: string;
  readonly method: MergeMethod;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
  readonly revokedAtMs?: number;
  readonly ledgerReview: LedgerReviewProof;
  readonly policyConsent?: AutomaticMergeConsent;
}

export type CheckStatus = 'queued' | 'in_progress' | 'completed';
export type CheckConclusion =
  | 'success'
  | 'failure'
  | 'neutral'
  | 'skipped'
  | 'cancelled'
  | 'timed_out'
  | 'action_required'
  | 'startup_failure'
  | 'error';

export interface CheckObservation {
  readonly name: string;
  readonly required: boolean;
  readonly status: CheckStatus;
  readonly conclusion: CheckConclusion | null;
}

export interface ChecksSnapshot {
  readonly complete: boolean;
  readonly items: readonly CheckObservation[];
}

export interface ReviewSnapshot {
  readonly complete: boolean;
  readonly approvalCount: number;
  readonly requiredApprovalCount: number;
  readonly changesRequested: boolean;
  readonly staleApprovalDismissed: boolean;
  readonly withdrawn: boolean;
  readonly approvedHeadSha: string | null;
  readonly approvedBaseRef: string | null;
  readonly approvedBaseSha: string | null;
}

export interface BranchProtectionSnapshot {
  readonly enforced: boolean;
  readonly requiresMergeQueue: boolean;
  readonly requiredChecksStrict: boolean;
  readonly bypassUsed: boolean;
}

export interface LivePrSnapshot {
  readonly pr: PrIdentity;
  readonly state: 'open' | 'closed' | 'merged';
  readonly draft: boolean;
  readonly destinationRepositoryId: string;
  readonly baseRef: string;
  readonly baseSha: string;
  readonly headRepositoryId: string;
  readonly headRef: string;
  readonly headSha: string;
  readonly mergeable: boolean | null;
  readonly autoMergeEnabled: boolean;
  readonly inMergeQueue: boolean;
  readonly checks: ChecksSnapshot;
  readonly reviews: ReviewSnapshot;
  readonly protection: BranchProtectionSnapshot;
}

export interface CurrentAuthorityState {
  readonly nowMs: number;
  readonly operatorAccessActive: boolean;
  readonly planRevision: number;
  readonly deliveryRevision: number;
  readonly grantConsumed: boolean;
  readonly grantRevoked: boolean;
  readonly consentRevoked: boolean;
  readonly ledgerGatesPassed: boolean;
  readonly evidenceRetrievable: boolean;
  readonly hubReachable?: boolean;
}

export interface QueueEntryBinding {
  readonly entryId: string;
  readonly pr: PrIdentity;
  readonly destinationRepositoryId: string;
  readonly baseRef: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly grantId: string;
  readonly planRevision: number;
  readonly deliveryRevision: number;
}

export type MergeRejectionReason =
  | 'route-disabled'
  | 'mode-route-mismatch'
  | 'hub-unreachable'
  | 'operator-access-inactive'
  | 'grant-expired'
  | 'grant-revoked'
  | 'grant-already-consumed'
  | 'plan-revision-changed'
  | 'delivery-revision-changed'
  | 'ledger-gates-failed'
  | 'evidence-unretrievable'
  | 'missing-evidence-digest'
  | 'pr-identity-mismatch'
  | 'head-repository-mismatch'
  | 'head-ref-mismatch'
  | 'pr-not-open'
  | 'pr-is-draft'
  | 'pr-not-mergeable'
  | 'pr-retargeted'
  | 'base-advanced'
  | 'head-changed'
  | 'stale-ledger-review'
  | 'stale-approval'
  | 'missing-check-proof'
  | 'zero-checks-blocked'
  | 'check-pending'
  | 'required-check-failed'
  | 'optional-check-failed'
  | 'skipped-check-not-passing'
  | 'missing-review-proof'
  | 'review-withdrawn'
  | 'changes-requested'
  | 'missing-required-approval'
  | 'branch-protection-missing'
  | 'branch-protection-bypassed'
  | 'queue-entry-disabled'
  | 'unexpected-auto-merge-enabled'
  | 'missing-automatic-consent'
  | 'consent-revoked'
  | 'consent-scope-mismatch'
  | 'parent-retired'
  | 'child-not-in-run'
  | 'child-autonomy-insufficient'
  | 'child-record-mismatch'
  | 'queue-entry-mismatch';

export type MergeDecision =
  | Readonly<{
      allowed: true;
      route: MergeRoute;
      mode: MergeMode;
      method: MergeMethod;
      boundPr: PrIdentity;
      boundDestinationRepositoryId: string;
      boundBaseRef: string;
      boundBaseSha: string;
      boundHeadSha: string;
    }>
  | Readonly<{
      allowed: false;
      route: MergeRoute;
      reasons: readonly MergeRejectionReason[];
      capabilityGaps: readonly CapabilityGap[];
      requiresRenewedReview: boolean;
      requiresReconciliation: boolean;
    }>;

export interface MergeObservation {
  readonly pr: PrIdentity;
  readonly state: 'open' | 'closed' | 'merged';
  readonly merged: boolean;
  readonly mergedAt: string | null;
  readonly mergeCommitSha: string | null;
  readonly observedDestinationRepositoryId: string | null;
  readonly observedBaseRef: string | null;
  readonly mergeTimeBaseSha: string | null;
  readonly observedHeadRepositoryId: string | null;
  readonly observedHeadSha: string | null;
  readonly observedMethod: MergeMethod | null;
  /** True when the caller only checked the current branch tip rather than merge-time evidence. */
  readonly inferredOnlyFromBranchTip?: boolean;
  /** True when mergeCommitSha was read from GitHub's pre-merge test merge commit. */
  readonly inferredOnlyFromTestMergeCommit?: boolean;
}

export type ReconciliationIssue =
  | 'inferred-from-branch-tip'
  | 'inferred-from-test-merge-commit'
  | 'missing-merge-commit'
  | 'missing-merged-at'
  | 'missing-destination-proof'
  | 'missing-merge-time-base-proof'
  | 'missing-head-proof'
  | 'missing-method-proof'
  | 'unexpected-pr-identity'
  | 'unexpected-destination-repository'
  | 'unexpected-base-ref'
  | 'unexpected-merge-time-base-sha'
  | 'unexpected-head-repository'
  | 'unexpected-head-sha'
  | 'unexpected-merge-method'
  | 'conflicting-merge-observation';

export type ReconciliationDecision =
  | Readonly<{
      status: 'not-merged';
      reason: 'pr-still-open' | 'pr-closed-unmerged';
      retryAllowed: false;
      requiresFreshAuthority: true;
    }>
  | Readonly<{
      status: 'verified-merged';
      pr: PrIdentity;
      mergeCommitSha: string;
      mergedAt: string;
      verifiedDestinationRepositoryId: string;
      verifiedBaseRef: string;
      verifiedBaseSha: string;
      verifiedHeadRepositoryId: string;
      verifiedHeadSha: string;
      method: MergeMethod;
    }>
  | Readonly<{
      status: 'needs-review';
      createReviewItem: true;
      blockDependentWorkAndCleanup: true;
      fabricateConsent: false;
      reasons: readonly ReconciliationIssue[];
    }>;

const SHA_RE = /^[a-f0-9]{40}$/;

function isSha(value: string | null | undefined): value is string {
  return typeof value === 'string' && SHA_RE.test(value);
}

function samePr(a: PrIdentity, b: PrIdentity): boolean {
  return (
    a.forge === b.forge &&
    a.repositoryId === b.repositoryId &&
    a.pullRequestId === b.pullRequestId &&
    a.pullNumber === b.pullNumber
  );
}

function routeMatchesMode(mode: MergeMode, route: MergeRoute): boolean {
  return mode === 'manual'
    ? route === 'manual-direct' || route === 'manual-queued'
    : route === 'automatic-direct' || route === 'automatic-queued';
}

function addUnique<T>(list: T[], value: T): void {
  if (!list.includes(value)) list.push(value);
}

function checkAuthority(
  grant: MergeGrant,
  authority: CurrentAuthorityState,
  reasons: MergeRejectionReason[],
): void {
  if (authority.hubReachable === false) addUnique(reasons, 'hub-unreachable');
  if (!authority.operatorAccessActive) addUnique(reasons, 'operator-access-inactive');
  if (authority.grantConsumed) addUnique(reasons, 'grant-already-consumed');
  if (authority.grantRevoked || grant.revokedAtMs !== undefined) addUnique(reasons, 'grant-revoked');
  if (authority.nowMs >= grant.expiresAtMs || authority.nowMs < grant.issuedAtMs) {
    addUnique(reasons, 'grant-expired');
  }
  if (authority.planRevision !== grant.planRevision) addUnique(reasons, 'plan-revision-changed');
  if (authority.deliveryRevision !== grant.deliveryRevision) {
    addUnique(reasons, 'delivery-revision-changed');
  }
  if (!authority.ledgerGatesPassed) addUnique(reasons, 'ledger-gates-failed');
  if (!authority.evidenceRetrievable) addUnique(reasons, 'evidence-unretrievable');
  if (!/^[a-f0-9]{64}$/.test(grant.evidenceManifestDigest)) {
    addUnique(reasons, 'missing-evidence-digest');
  }
}

function checkTargetAndReviews(
  grant: MergeGrant,
  pr: LivePrSnapshot,
  reasons: MergeRejectionReason[],
): { requiresRenewedReview: boolean; requiresReconciliation: boolean } {
  let requiresRenewedReview = false;
  let requiresReconciliation = false;

  if (!samePr(grant.pr, pr.pr)) {
    addUnique(reasons, 'pr-identity-mismatch');
    requiresReconciliation = true;
  }
  if (pr.headRepositoryId !== grant.target.headRepositoryId) {
    addUnique(reasons, 'head-repository-mismatch');
    requiresReconciliation = true;
  }
  if (pr.headRef !== grant.target.headRef) {
    addUnique(reasons, 'head-ref-mismatch');
    requiresReconciliation = true;
  }
  if (pr.state !== 'open') {
    addUnique(reasons, 'pr-not-open');
    if (pr.state === 'merged') requiresReconciliation = true;
  }
  if (pr.draft) addUnique(reasons, 'pr-is-draft');
  if (pr.mergeable !== true) addUnique(reasons, 'pr-not-mergeable');

  // Retarget check (destination repository or base ref changed, even with identical head SHA).
  if (
    pr.destinationRepositoryId !== grant.target.destinationRepositoryId ||
    pr.baseRef !== grant.target.baseRef
  ) {
    addUnique(reasons, 'pr-retargeted');
    requiresRenewedReview = true;
  }

  // Base advancement check (reviewed base SHA changed, even with identical head SHA).
  if (pr.baseSha !== grant.target.reviewedBaseSha) {
    addUnique(reasons, 'base-advanced');
    requiresRenewedReview = true;
  }

  // Head change check.
  if (pr.headSha !== grant.target.reviewedHeadSha) {
    addUnique(reasons, 'head-changed');
    requiresRenewedReview = true;
  }

  // Ledger review proof must be passed and bound to exact reviewed head, base ref and base SHA.
  const lr = grant.ledgerReview;
  if (
    !lr.passed ||
    lr.headSha !== pr.headSha ||
    lr.baseRef !== pr.baseRef ||
    lr.baseSha !== pr.baseSha
  ) {
    addUnique(reasons, 'stale-ledger-review');
    requiresRenewedReview = true;
  }

  // Forge review snapshot checks.
  if (!pr.reviews.complete) {
    addUnique(reasons, 'missing-review-proof');
  } else {
    if (pr.reviews.withdrawn) {
      addUnique(reasons, 'review-withdrawn');
      requiresRenewedReview = true;
    }
    if (pr.reviews.changesRequested) {
      addUnique(reasons, 'changes-requested');
      requiresRenewedReview = true;
    }
    if (pr.reviews.approvalCount < pr.reviews.requiredApprovalCount) {
      addUnique(reasons, 'missing-required-approval');
      requiresRenewedReview = true;
    }
    if (
      pr.reviews.staleApprovalDismissed ||
      pr.reviews.approvedHeadSha !== pr.headSha ||
      pr.reviews.approvedBaseRef !== pr.baseRef ||
      pr.reviews.approvedBaseSha !== pr.baseSha
    ) {
      addUnique(reasons, 'stale-approval');
      requiresRenewedReview = true;
    }
  }

  // Checks snapshot: missing proof and zero checks always block delivery runs.
  if (!pr.checks.complete) {
    addUnique(reasons, 'missing-check-proof');
  } else if (pr.checks.items.length === 0) {
    addUnique(reasons, 'zero-checks-blocked');
  } else {
    for (const check of pr.checks.items) {
      if (check.status !== 'completed' || check.conclusion === null) {
        addUnique(reasons, 'check-pending');
      } else if (check.conclusion === 'skipped') {
        addUnique(reasons, 'skipped-check-not-passing');
      } else if (check.conclusion !== 'success') {
        addUnique(reasons, check.required ? 'required-check-failed' : 'optional-check-failed');
      }
    }
  }

  // Required branch protections must remain intact without bypass.
  if (!pr.protection.enforced) addUnique(reasons, 'branch-protection-missing');
  if (pr.protection.bypassUsed) addUnique(reasons, 'branch-protection-bypassed');

  return { requiresRenewedReview, requiresReconciliation };
}

function checkAutomaticConsent(
  grant: MergeGrant,
  pr: LivePrSnapshot,
  authority: CurrentAuthorityState,
  reasons: MergeRejectionReason[],
): boolean {
  if (grant.mode !== 'automatic') return false;
  let requiresReconciliation = false;
  const consent = grant.policyConsent;
  if (!consent) {
    addUnique(reasons, 'missing-automatic-consent');
    return false;
  }
  if (authority.consentRevoked || consent.revokedAtMs !== undefined) {
    addUnique(reasons, 'consent-revoked');
  }
  if (consent.parentRetired) addUnique(reasons, 'parent-retired');
  if (!consent.childInRun) addUnique(reasons, 'child-not-in-run');
  if (consent.childAutonomy !== 'merge') addUnique(reasons, 'child-autonomy-insufficient');
  if (
    consent.runId !== grant.runId ||
    consent.deliveryRevision !== grant.deliveryRevision ||
    !consent.allowedDestinationRepositoryIds.includes(pr.destinationRepositoryId) ||
    !consent.allowedBaseRefs.includes(pr.baseRef)
  ) {
    addUnique(reasons, 'consent-scope-mismatch');
  }
  if (
    consent.expectedPrId !== pr.pr.pullRequestId ||
    consent.expectedHeadRepositoryId !== pr.headRepositoryId ||
    consent.expectedHeadRef !== pr.headRef ||
    consent.expectedHeadSha !== pr.headSha
  ) {
    addUnique(reasons, 'child-record-mismatch');
    requiresReconciliation = true;
  }
  return requiresReconciliation;
}

export function evaluateMergeSubmission(input: {
  readonly capabilities: ForgeCapabilities;
  readonly grant: MergeGrant;
  readonly pr: LivePrSnapshot;
  readonly authority: CurrentAuthorityState;
}): MergeDecision {
  const { capabilities, grant, pr, authority } = input;
  const reasons: MergeRejectionReason[] = [];
  const routePolicy = evaluateRouteCapability(capabilities, grant.route);

  if (!routeMatchesMode(grant.mode, grant.route)) {
    addUnique(reasons, 'mode-route-mismatch');
  }
  if (!routePolicy.enabled) {
    addUnique(reasons, 'route-disabled');
  }

  const isDirectRoute = grant.route === 'manual-direct' || grant.route === 'automatic-direct';
  if (isDirectRoute && (pr.protection.requiresMergeQueue || pr.inMergeQueue)) {
    addUnique(reasons, 'queue-entry-disabled');
  }
  if (isDirectRoute && pr.autoMergeEnabled) {
    addUnique(reasons, 'unexpected-auto-merge-enabled');
  }

  checkAuthority(grant, authority, reasons);
  const targetFlags = checkTargetAndReviews(grant, pr, reasons);
  const consentNeedsReconciliation = checkAutomaticConsent(grant, pr, authority, reasons);

  if (reasons.length > 0) {
    return Object.freeze({
      allowed: false,
      route: grant.route,
      reasons: Object.freeze(reasons),
      capabilityGaps: routePolicy.gaps,
      requiresRenewedReview: targetFlags.requiresRenewedReview,
      requiresReconciliation: targetFlags.requiresReconciliation || consentNeedsReconciliation,
    });
  }

  return Object.freeze({
    allowed: true,
    route: grant.route,
    mode: grant.mode,
    method: grant.method,
    boundPr: pr.pr,
    boundDestinationRepositoryId: pr.destinationRepositoryId,
    boundBaseRef: pr.baseRef,
    boundBaseSha: pr.baseSha,
    boundHeadSha: pr.headSha,
  });
}

/**
 * Evaluates a forge-enforced final authorisation callback at dequeue time.
 * Per LLP 0009, queued routes must remain revocable while waiting and fail closed
 * on expiry, changed plan, revoked consent, ref drift or an unreachable hub.
 */
export function evaluateDequeueAuthorisation(input: {
  readonly capabilities: ForgeCapabilities;
  readonly grant: MergeGrant;
  readonly entry: QueueEntryBinding;
  readonly pr: LivePrSnapshot;
  readonly authority: CurrentAuthorityState;
}): MergeDecision {
  const { capabilities, grant, entry, pr, authority } = input;
  const reasons: MergeRejectionReason[] = [];
  const routePolicy = evaluateRouteCapability(capabilities, grant.route);

  const isQueuedRoute = grant.route === 'manual-queued' || grant.route === 'automatic-queued';
  if (!isQueuedRoute || !routeMatchesMode(grant.mode, grant.route)) {
    addUnique(reasons, 'mode-route-mismatch');
  }
  if (!routePolicy.enabled) {
    addUnique(reasons, 'route-disabled');
  }

  checkAuthority(grant, authority, reasons);
  const targetFlags = checkTargetAndReviews(grant, pr, reasons);
  const consentNeedsReconciliation = checkAutomaticConsent(grant, pr, authority, reasons);

  let entryMismatch = false;
  if (
    entry.grantId !== grant.grantId ||
    !samePr(entry.pr, grant.pr) ||
    !samePr(entry.pr, pr.pr) ||
    entry.destinationRepositoryId !== grant.target.destinationRepositoryId ||
    entry.destinationRepositoryId !== pr.destinationRepositoryId ||
    entry.baseRef !== grant.target.baseRef ||
    entry.baseRef !== pr.baseRef ||
    entry.baseSha !== grant.target.reviewedBaseSha ||
    entry.baseSha !== pr.baseSha ||
    entry.headSha !== grant.target.reviewedHeadSha ||
    entry.headSha !== pr.headSha ||
    entry.planRevision !== authority.planRevision ||
    entry.deliveryRevision !== authority.deliveryRevision
  ) {
    addUnique(reasons, 'queue-entry-mismatch');
    entryMismatch = true;
  }

  if (reasons.length > 0) {
    return Object.freeze({
      allowed: false,
      route: grant.route,
      reasons: Object.freeze(reasons),
      capabilityGaps: routePolicy.gaps,
      requiresRenewedReview: targetFlags.requiresRenewedReview,
      requiresReconciliation:
        targetFlags.requiresReconciliation || consentNeedsReconciliation || entryMismatch,
    });
  }

  return Object.freeze({
    allowed: true,
    route: grant.route,
    mode: grant.mode,
    method: grant.method,
    boundPr: pr.pr,
    boundDestinationRepositoryId: pr.destinationRepositoryId,
    boundBaseRef: pr.baseRef,
    boundBaseSha: pr.baseSha,
    boundHeadSha: pr.headSha,
  });
}

/**
 * Reconciles an observed forge state (after a lost reply or via polling/webhooks)
 * against the original merge grant. Never marks done on missing or conflicting proof,
 * never infers merge from today's branch tip or GitHub's pre-merge test merge commit,
 * and never reuses an interrupted authorisation for a retry.
 */
export function reconcileMergeOutcome(input: {
  readonly grant: MergeGrant;
  readonly observation: MergeObservation;
}): ReconciliationDecision {
  const { grant, observation } = input;
  const issues: ReconciliationIssue[] = [];

  if (observation.inferredOnlyFromBranchTip) {
    addUnique(issues, 'inferred-from-branch-tip');
    return Object.freeze({
      status: 'needs-review',
      createReviewItem: true,
      blockDependentWorkAndCleanup: true,
      fabricateConsent: false,
      reasons: Object.freeze(issues),
    });
  }

  if (!observation.merged) {
    if (observation.state === 'open') {
      return Object.freeze({
        status: 'not-merged',
        reason: 'pr-still-open',
        retryAllowed: false,
        requiresFreshAuthority: true,
      });
    }
    if (observation.state === 'closed') {
      return Object.freeze({
        status: 'not-merged',
        reason: 'pr-closed-unmerged',
        retryAllowed: false,
        requiresFreshAuthority: true,
      });
    }
    // State says merged while merged flag is false -> conflicting proof.
    addUnique(issues, 'missing-merge-commit');
    return Object.freeze({
      status: 'needs-review',
      createReviewItem: true,
      blockDependentWorkAndCleanup: true,
      fabricateConsent: false,
      reasons: Object.freeze(issues),
    });
  }

  if (observation.inferredOnlyFromTestMergeCommit) {
    addUnique(issues, 'inferred-from-test-merge-commit');
  }
  if (!samePr(grant.pr, observation.pr)) {
    addUnique(issues, 'unexpected-pr-identity');
  }
  if (!isSha(observation.mergeCommitSha)) {
    addUnique(issues, 'missing-merge-commit');
  }
  if (!observation.mergedAt || !observation.mergedAt.trim()) {
    addUnique(issues, 'missing-merged-at');
  }

  if (!observation.observedDestinationRepositoryId || !observation.observedBaseRef) {
    addUnique(issues, 'missing-destination-proof');
  } else {
    if (observation.observedDestinationRepositoryId !== grant.target.destinationRepositoryId) {
      addUnique(issues, 'unexpected-destination-repository');
    }
    if (observation.observedBaseRef !== grant.target.baseRef) {
      addUnique(issues, 'unexpected-base-ref');
    }
  }

  if (!isSha(observation.mergeTimeBaseSha)) {
    addUnique(issues, 'missing-merge-time-base-proof');
  } else if (observation.mergeTimeBaseSha !== grant.target.reviewedBaseSha) {
    addUnique(issues, 'unexpected-merge-time-base-sha');
  }

  if (!observation.observedHeadRepositoryId || !isSha(observation.observedHeadSha)) {
    addUnique(issues, 'missing-head-proof');
  } else {
    if (observation.observedHeadRepositoryId !== grant.target.headRepositoryId) {
      addUnique(issues, 'unexpected-head-repository');
    }
    if (observation.observedHeadSha !== grant.target.reviewedHeadSha) {
      addUnique(issues, 'unexpected-head-sha');
    }
  }

  if (!observation.observedMethod) {
    addUnique(issues, 'missing-method-proof');
  } else if (observation.observedMethod !== grant.method) {
    addUnique(issues, 'unexpected-merge-method');
  }

  if (issues.length > 0) {
    return Object.freeze({
      status: 'needs-review',
      createReviewItem: true,
      blockDependentWorkAndCleanup: true,
      fabricateConsent: false,
      reasons: Object.freeze(issues),
    });
  }

  return Object.freeze({
    status: 'verified-merged',
    pr: observation.pr,
    mergeCommitSha: observation.mergeCommitSha!,
    mergedAt: observation.mergedAt!,
    verifiedDestinationRepositoryId: observation.observedDestinationRepositoryId!,
    verifiedBaseRef: observation.observedBaseRef!,
    verifiedBaseSha: observation.mergeTimeBaseSha!,
    verifiedHeadRepositoryId: observation.observedHeadRepositoryId!,
    verifiedHeadSha: observation.observedHeadSha!,
    method: observation.observedMethod!,
  });
}
