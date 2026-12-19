// @ref LLP 0009#when-a-merge-becomes-irrevocable
// @ref LLP 0009#one-completion-decision-per-delivered-pr
// @ref LLP 0011#work-breakdown

export type MergeRoute =
  | 'manual-direct'
  | 'manual-queued'
  | 'automatic-direct'
  | 'automatic-queued';

export type MergeTimeEvidenceSupport = 'full' | 'partial' | 'none';

export interface ForgeDocReference {
  readonly id: string;
  readonly title: string;
  readonly url: string;
  readonly summary: string;
}

export interface ForgeCapabilities {
  readonly forge: string;
  /** Enforces approved PR head SHA atomically at merge/enqueue execution (e.g. REST `sha`, GraphQL `expectedHeadOid`). */
  readonly enforcesHeadShaAtomically: boolean;
  /** Enforces approved destination repository and full base ref atomically at merge/enqueue execution. */
  readonly enforcesBaseRefAtomically: boolean;
  /** Enforces exact reviewed base commit SHA atomically at merge/enqueue execution (rejects base advancement). */
  readonly enforcesBaseShaAtomically: boolean;
  /** Enforces required branch protections intact (without silent bypass) atomically at execution. */
  readonly enforcesBranchProtectionsAtomically: boolean;
  /** Enforces at least one check present (never treats zero checks as passing) atomically at execution. */
  readonly enforcesAtLeastOneCheckAtomically: boolean;
  /** Enforces every check passing (including optional checks and non-skipped status) atomically at execution. */
  readonly enforcesAllChecksIncludingOptionalAtomically: boolean;
  /** Enforces live review predicates (passed Ledger review, no change request, no remaining required approval) atomically at execution. */
  readonly enforcesLiveReviewPredicatesAtomically: boolean;
  /** Enforces a synchronous, fail-closed final authorisation step at dequeue bound to entry, revisions, plan and consent. */
  readonly enforcesDequeueFinalAuthorisationAtomically: boolean;
  /** Guarantees direct merge calls will not silently enter a merge queue or enable auto-merge. */
  readonly preventsAutomaticQueueEntry: boolean;
  /** Whether forge records recover actual destination, merge-time base SHA and head SHA after a lost reply. */
  readonly mergeTimeEvidence: MergeTimeEvidenceSupport;
}

export type CapabilityGap =
  | 'missing-atomic-head-sha'
  | 'missing-atomic-base-ref'
  | 'missing-atomic-base-sha'
  | 'missing-atomic-branch-protections'
  | 'missing-merge-time-evidence'
  | 'automatic-queue-entry-risk'
  | 'missing-atomic-dequeue-authorisation'
  | 'missing-atomic-at-least-one-check'
  | 'missing-atomic-all-checks-including-optional'
  | 'missing-atomic-live-review-predicates';

export interface RoutePolicyDecision {
  readonly route: MergeRoute;
  readonly enabled: boolean;
  readonly gaps: readonly CapabilityGap[];
}

export interface ForgeCapabilityReport {
  readonly forge: string;
  readonly routes: Readonly<Record<MergeRoute, RoutePolicyDecision>>;
  readonly protectedMergeBlocked: boolean;
  readonly queuedMergeEnabled: boolean;
  readonly automaticMergeEnabled: boolean;
}

export const GITHUB_OFFICIAL_DOCS: readonly ForgeDocReference[] = Object.freeze([
  Object.freeze({
    id: 'rest-merge-pr',
    title: 'REST API: Merge a pull request',
    url: 'https://docs.github.com/en/rest/pulls/pulls#merge-a-pull-request',
    summary: 'PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge accepts only sha (PR head), merge_method, commit_title, and commit_message; no expected base ref or base SHA parameter exists.',
  }),
  Object.freeze({
    id: 'rest-merge-pr-async',
    title: 'REST API: Merge a pull request asynchronously',
    url: 'https://docs.github.com/en/rest/pulls/pulls#merge-a-pull-request-asynchronously',
    summary: 'PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge-async accepts sha (PR head), merge_method, merge_action (defaults to default, which enters a merge queue when configured), and bypass_rules; no base ref or base SHA parameter exists.',
  }),
  Object.freeze({
    id: 'rest-get-pr',
    title: 'REST API: Get a pull request',
    url: 'https://docs.github.com/en/rest/pulls/pulls#get-a-pull-request',
    summary: 'GET /repos/{owner}/{repo}/pulls/{pull_number} populates merge_commit_sha before merge with the temporary test merge commit when mergeable is true; after merge it reflects the merge, squash, or updated rebase commit.',
  }),
  Object.freeze({
    id: 'graphql-pulls',
    title: 'GraphQL API: Pull request input objects and fields',
    url: 'https://docs.github.com/en/graphql/reference/pulls',
    summary: 'MergePullRequestInput, EnqueuePullRequestInput, and EnablePullRequestAutoMergeInput accept expectedHeadOid and pullRequestId, with no expected base ref or base OID. DequeuePullRequestInput is an asynchronous client mutation.',
  }),
  Object.freeze({
    id: 'rulesets',
    title: 'Available rules for rulesets',
    url: 'https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets',
    summary: 'Rulesets enforce explicitly named required status checks (strict or loose) and configured PR review rules on the target branch, with optional bypass actors; they do not enforce optional checks or arbitrary zero-check bans globally.',
  }),
  Object.freeze({
    id: 'protected-branches',
    title: 'About protected branches',
    url: 'https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches',
    summary: 'Branch protections enforce named required status checks and required reviews on matching branches; admins and bypass roles are exempt unless explicitly included.',
  }),
  Object.freeze({
    id: 'status-checks',
    title: 'About status checks',
    url: 'https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/collaborating-on-repositories-with-code-quality-features/about-status-checks',
    summary: 'Only checks marked required block merging; a skipped job reports status as Success and does not block merge even when required.',
  }),
  Object.freeze({
    id: 'change-base-branch',
    title: 'Changing the base branch of a pull request',
    url: 'https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/proposing-changes-to-your-work-with-pull-requests/changing-the-base-branch-of-a-pull-request',
    summary: 'GitHub sets a PR base commit when opened and does not update that base commit when the base branch advances; changing base retargets the PR while keeping the same head SHA.',
  }),
  Object.freeze({
    id: 'merge-queue',
    title: 'Managing a merge queue',
    url: 'https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue',
    summary: 'Merge queues run asynchronous required checks against temporary gh-readonly-queue/{base_branch} commits; no synchronous dequeue-time final-authorisation hook exists.',
  }),
  Object.freeze({
    id: 'merge-queue-use',
    title: 'Merging a pull request with a merge queue',
    url: 'https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/merging-a-pull-request-with-a-merge-queue',
    summary: 'gh pr merge and Merge when ready automatically enqueue or enable auto-merge on branches requiring a merge queue.',
  }),
  Object.freeze({
    id: 'auto-merge',
    title: 'Automatically merging a pull request',
    url: 'https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/incorporating-changes-from-a-pull-request/automatically-merging-a-pull-request',
    summary: 'Auto-merge is automatically disabled only when someone without write permissions pushes to head or switches the base branch.',
  }),
  Object.freeze({
    id: 'webhooks-merge-group',
    title: 'Webhook events and payloads: merge_group',
    url: 'https://docs.github.com/en/webhooks/webhook-events-and-payloads#merge_group',
    summary: 'merge_group emits asynchronous checks_requested and destroyed webhooks; reporting a check run is asynchronous and cannot serve as an atomic dequeue-time authorisation barrier.',
  }),
]);

/**
 * Capability profile verified against official GitHub documentation (2026-12-16).
 * Keep protected direct, queued, and automatic merge routes disabled on GitHub
 * under LLP 0009 unless GitHub adds atomic destination/base/check/dequeue guarantees
 * and a live disposable-repo D1 probe verifies them.
 */
export const GITHUB_DOCUMENTED_CAPABILITIES: ForgeCapabilities = Object.freeze({
  forge: 'github',
  enforcesHeadShaAtomically: true,
  enforcesBaseRefAtomically: false,
  enforcesBaseShaAtomically: false,
  enforcesBranchProtectionsAtomically: true,
  enforcesAtLeastOneCheckAtomically: false,
  enforcesAllChecksIncludingOptionalAtomically: false,
  enforcesLiveReviewPredicatesAtomically: false,
  enforcesDequeueFinalAuthorisationAtomically: false,
  preventsAutomaticQueueEntry: false,
  mergeTimeEvidence: 'partial',
});

/**
 * Reference capability profile for a hypothetical forge satisfying every LLP 0009
 * D1 atomic contract. Used strictly by disposable local fixtures to exercise
 * hub-side decision logic and race handling independently of GitHub's gaps.
 */
export const ATOMIC_CAPABLE_FIXTURE_CAPABILITIES: ForgeCapabilities = Object.freeze({
  forge: 'local-atomic-fixture',
  enforcesHeadShaAtomically: true,
  enforcesBaseRefAtomically: true,
  enforcesBaseShaAtomically: true,
  enforcesBranchProtectionsAtomically: true,
  enforcesAtLeastOneCheckAtomically: true,
  enforcesAllChecksIncludingOptionalAtomically: true,
  enforcesLiveReviewPredicatesAtomically: true,
  enforcesDequeueFinalAuthorisationAtomically: true,
  preventsAutomaticQueueEntry: true,
  mergeTimeEvidence: 'full',
});

export function evaluateRouteCapability(
  capabilities: ForgeCapabilities,
  route: MergeRoute,
): RoutePolicyDecision {
  const gaps: CapabilityGap[] = [];

  if (!capabilities.enforcesHeadShaAtomically) gaps.push('missing-atomic-head-sha');
  if (!capabilities.enforcesBaseRefAtomically) gaps.push('missing-atomic-base-ref');
  if (!capabilities.enforcesBaseShaAtomically) gaps.push('missing-atomic-base-sha');
  if (!capabilities.enforcesBranchProtectionsAtomically) gaps.push('missing-atomic-branch-protections');
  if (capabilities.mergeTimeEvidence !== 'full') gaps.push('missing-merge-time-evidence');

  const isQueued = route === 'manual-queued' || route === 'automatic-queued';
  const isAutomatic = route === 'automatic-direct' || route === 'automatic-queued';

  if (!isQueued && !capabilities.preventsAutomaticQueueEntry) {
    gaps.push('automatic-queue-entry-risk');
  }
  if (isQueued && !capabilities.enforcesDequeueFinalAuthorisationAtomically) {
    gaps.push('missing-atomic-dequeue-authorisation');
  }
  if (isAutomatic) {
    if (!capabilities.enforcesAtLeastOneCheckAtomically) {
      gaps.push('missing-atomic-at-least-one-check');
    }
    if (!capabilities.enforcesAllChecksIncludingOptionalAtomically) {
      gaps.push('missing-atomic-all-checks-including-optional');
    }
    if (!capabilities.enforcesLiveReviewPredicatesAtomically) {
      gaps.push('missing-atomic-live-review-predicates');
    }
  }

  return Object.freeze({
    route,
    enabled: gaps.length === 0,
    gaps: Object.freeze(gaps),
  });
}

export function evaluateForgeCapabilities(capabilities: ForgeCapabilities): ForgeCapabilityReport {
  const routes: Record<MergeRoute, RoutePolicyDecision> = {
    'manual-direct': evaluateRouteCapability(capabilities, 'manual-direct'),
    'manual-queued': evaluateRouteCapability(capabilities, 'manual-queued'),
    'automatic-direct': evaluateRouteCapability(capabilities, 'automatic-direct'),
    'automatic-queued': evaluateRouteCapability(capabilities, 'automatic-queued'),
  };

  const anyEnabled = Object.values(routes).some((decision) => decision.enabled);
  const queuedMergeEnabled = routes['manual-queued'].enabled || routes['automatic-queued'].enabled;
  const automaticMergeEnabled = routes['automatic-direct'].enabled || routes['automatic-queued'].enabled;

  return Object.freeze({
    forge: capabilities.forge,
    routes: Object.freeze(routes),
    protectedMergeBlocked: !anyEnabled,
    queuedMergeEnabled,
    automaticMergeEnabled,
  });
}
