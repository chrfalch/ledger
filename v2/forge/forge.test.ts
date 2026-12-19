import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  ATOMIC_CAPABLE_FIXTURE_CAPABILITIES,
  DisposableLocalForge,
  DisposableMergeHub,
  GITHUB_DOCUMENTED_CAPABILITIES,
  GITHUB_OFFICIAL_DOCS,
  evaluateDequeueAuthorisation,
  evaluateForgeCapabilities,
  evaluateMergeSubmission,
  reconcileMergeOutcome,
  type AutomaticMergeConsent,
  type CurrentAuthorityState,
  type LivePrSnapshot,
  type MergeGrant,
  type MergeRoute,
  type PrIdentity,
  type QueueEntryBinding,
} from './index.js';

const BASE_SHA = '1'.repeat(40);
const BASE_SHA_ADVANCED = '2'.repeat(40);
const HEAD_SHA = 'a'.repeat(40);
const HEAD_SHA_NEW = 'b'.repeat(40);
const EVIDENCE_DIGEST = createHash('sha256').update('combined-diff-and-tests-v1').digest('hex');

const PR_ID: PrIdentity = Object.freeze({
  forge: 'github',
  repositoryId: 'R_repo_1001',
  pullRequestId: 'PR_kwDO_42',
  pullNumber: 42,
});

function makePr(overrides?: Partial<LivePrSnapshot>): LivePrSnapshot {
  return {
    pr: PR_ID,
    state: 'open',
    draft: false,
    destinationRepositoryId: 'R_repo_1001',
    baseRef: 'refs/heads/main',
    baseSha: BASE_SHA,
    headRepositoryId: 'R_repo_1001',
    headRef: 'refs/heads/feat/d1-proof',
    headSha: HEAD_SHA,
    mergeable: true,
    autoMergeEnabled: false,
    inMergeQueue: false,
    checks: {
      complete: true,
      items: [
        { name: 'ci/unit', required: true, status: 'completed', conclusion: 'success' },
        { name: 'ci/lint', required: false, status: 'completed', conclusion: 'success' },
      ],
    },
    reviews: {
      complete: true,
      approvalCount: 1,
      requiredApprovalCount: 1,
      changesRequested: false,
      staleApprovalDismissed: false,
      withdrawn: false,
      approvedHeadSha: HEAD_SHA,
      approvedBaseRef: 'refs/heads/main',
      approvedBaseSha: BASE_SHA,
    },
    protection: {
      enforced: true,
      requiresMergeQueue: false,
      requiredChecksStrict: true,
      bypassUsed: false,
    },
    ...overrides,
  };
}

function makeAutomaticConsent(overrides?: Partial<AutomaticMergeConsent>): AutomaticMergeConsent {
  return {
    runId: 'run-1',
    deliveryRevision: 1,
    childId: 'child-1',
    childInRun: true,
    parentRetired: false,
    childAutonomy: 'merge',
    allowedDestinationRepositoryIds: ['R_repo_1001'],
    allowedBaseRefs: ['refs/heads/main'],
    expectedPrId: PR_ID.pullRequestId,
    expectedHeadRepositoryId: 'R_repo_1001',
    expectedHeadRef: 'refs/heads/feat/d1-proof',
    expectedHeadSha: HEAD_SHA,
    ...overrides,
  };
}

function makeGrant(overrides?: Partial<MergeGrant>): MergeGrant {
  const mode = overrides?.mode ?? 'manual';
  const route: MergeRoute =
    overrides?.route ?? (mode === 'manual' ? 'manual-direct' : 'automatic-direct');
  return {
    grantId: 'grant-1',
    operationId: 'op-merge-1',
    principal: 'operator@example',
    mode,
    route,
    runId: 'run-1',
    planRevision: 1,
    deliveryRevision: 1,
    pr: PR_ID,
    target: {
      destinationRepositoryId: 'R_repo_1001',
      baseRef: 'refs/heads/main',
      reviewedBaseSha: BASE_SHA,
      headRepositoryId: 'R_repo_1001',
      headRef: 'refs/heads/feat/d1-proof',
      reviewedHeadSha: HEAD_SHA,
    },
    evidenceManifestDigest: EVIDENCE_DIGEST,
    method: 'squash',
    issuedAtMs: 1_000,
    expiresAtMs: 61_000,
    ledgerReview: {
      passed: true,
      headSha: HEAD_SHA,
      baseRef: 'refs/heads/main',
      baseSha: BASE_SHA,
      reviewRevision: 3,
    },
    ...(mode === 'automatic' ? { policyConsent: makeAutomaticConsent() } : {}),
    ...overrides,
  };
}

function makeAuthority(overrides?: Partial<CurrentAuthorityState>): CurrentAuthorityState {
  return {
    nowMs: 10_000,
    operatorAccessActive: true,
    planRevision: 1,
    deliveryRevision: 1,
    grantConsumed: false,
    grantRevoked: false,
    consentRevoked: false,
    ledgerGatesPassed: true,
    evidenceRetrievable: true,
    hubReachable: true,
    ...overrides,
  };
}

function makeQueueEntry(grant: MergeGrant, overrides?: Partial<QueueEntryBinding>): QueueEntryBinding {
  return {
    entryId: 'mq-entry-1',
    pr: grant.pr,
    destinationRepositoryId: grant.target.destinationRepositoryId,
    baseRef: grant.target.baseRef,
    baseSha: grant.target.reviewedBaseSha,
    headSha: grant.target.reviewedHeadSha,
    grantId: grant.grantId,
    planRevision: grant.planRevision,
    deliveryRevision: grant.deliveryRevision,
    ...overrides,
  };
}

test('documented GitHub capabilities keep all protected merge routes disabled and cite official docs', () => {
  assert.ok(GITHUB_OFFICIAL_DOCS.length >= 10);
  for (const ref of GITHUB_OFFICIAL_DOCS) {
    assert.match(ref.url, /^https:\/\/docs\.github\.com\/en\//);
    assert.ok(ref.summary.length > 20);
  }

  const report = evaluateForgeCapabilities(GITHUB_DOCUMENTED_CAPABILITIES);
  assert.equal(report.protectedMergeBlocked, true);
  assert.equal(report.queuedMergeEnabled, false);
  assert.equal(report.automaticMergeEnabled, false);

  for (const route of ['manual-direct', 'manual-queued', 'automatic-direct', 'automatic-queued'] as const) {
    assert.equal(report.routes[route].enabled, false);
    assert.ok(report.routes[route].gaps.includes('missing-atomic-base-ref'));
    assert.ok(report.routes[route].gaps.includes('missing-atomic-base-sha'));
    assert.ok(report.routes[route].gaps.includes('missing-merge-time-evidence'));
  }
  assert.ok(report.routes['manual-queued'].gaps.includes('missing-atomic-dequeue-authorisation'));
  assert.ok(report.routes['automatic-direct'].gaps.includes('missing-atomic-at-least-one-check'));
  assert.ok(report.routes['automatic-direct'].gaps.includes('missing-atomic-all-checks-including-optional'));
  assert.ok(report.routes['automatic-direct'].gaps.includes('missing-atomic-live-review-predicates'));

  // Hub submission against GitHub capabilities fails closed even when PR and grant look clean.
  const decision = evaluateMergeSubmission({
    capabilities: GITHUB_DOCUMENTED_CAPABILITIES,
    grant: makeGrant(),
    pr: makePr(),
    authority: makeAuthority(),
  });
  assert.equal(decision.allowed, false);
  assert.ok(decision.reasons.includes('route-disabled'));
  assert.ok(decision.capabilityGaps.includes('missing-atomic-base-ref'));
});

test('github-documented local fixture demonstrates why client-side reads cannot prevent retarget or optional check races', () => {
  const forge = new DisposableLocalForge({
    profile: 'github-documented',
    initialPr: makePr(),
  });

  // Retarget to another base branch with the exact same head SHA AND fail an optional check.
  forge.retargetBase('refs/heads/release', BASE_SHA_ADVANCED);
  forge.setCheck({ name: 'ci/lint', required: false, status: 'completed', conclusion: 'failure' });

  // A naive caller invoking GitHub's head-SHA-only merge API after an earlier read merges into the wrong base!
  const unsafeResult = forge.executeDirectMerge({
    pr: PR_ID,
    expectedHeadSha: HEAD_SHA,
    method: 'squash',
  });
  assert.equal(unsafeResult.status, 'merged');
  assert.equal(unsafeResult.actualBaseRef, 'refs/heads/release');
  assert.equal(unsafeResult.actualBaseSha, BASE_SHA_ADVANCED);

  // Reconciliation catches the unexpected destination and base SHA without fabricating consent.
  const reconciliation = reconcileMergeOutcome({
    grant: makeGrant(),
    observation: forge.observeMerge(),
  });
  assert.equal(reconciliation.status, 'needs-review');
  assert.equal(reconciliation.createReviewItem, true);
  assert.equal(reconciliation.blockDependentWorkAndCleanup, true);
  assert.equal(reconciliation.fabricateConsent, false);
  assert.ok(reconciliation.reasons.includes('unexpected-base-ref'));
  assert.ok(reconciliation.reasons.includes('unexpected-merge-time-base-sha'));
});

test('retarget and base advancement with unchanged head SHA are rejected at hub and atomic forge', () => {
  const grant = makeGrant();

  // 1. Retargeted base ref with unchanged head SHA -> rejected at hub.
  const retargetedPr = makePr({ baseRef: 'refs/heads/release' });
  const retargetDecision = evaluateMergeSubmission({
    capabilities: ATOMIC_CAPABLE_FIXTURE_CAPABILITIES,
    grant,
    pr: retargetedPr,
    authority: makeAuthority(),
  });
  assert.equal(retargetDecision.allowed, false);
  assert.ok(retargetDecision.reasons.includes('pr-retargeted'));
  assert.equal(retargetDecision.requiresRenewedReview, true);

  // 2. Retargeted destination repository -> rejected at hub.
  const wrongDestDecision = evaluateMergeSubmission({
    capabilities: ATOMIC_CAPABLE_FIXTURE_CAPABILITIES,
    grant,
    pr: makePr({ destinationRepositoryId: 'R_repo_other' }),
    authority: makeAuthority(),
  });
  assert.equal(wrongDestDecision.allowed, false);
  assert.ok(wrongDestDecision.reasons.includes('pr-retargeted'));

  // 3. Base branch advances while head SHA is unchanged -> rejected at hub.
  const advancedBaseDecision = evaluateMergeSubmission({
    capabilities: ATOMIC_CAPABLE_FIXTURE_CAPABILITIES,
    grant,
    pr: makePr({ baseSha: BASE_SHA_ADVANCED }),
    authority: makeAuthority(),
  });
  assert.equal(advancedBaseDecision.allowed, false);
  assert.ok(advancedBaseDecision.reasons.includes('base-advanced'));
  assert.equal(advancedBaseDecision.requiresRenewedReview, true);

  // 4. Mid-flight race after hub validation: atomic-capable forge rejects both retarget and base advance.
  const forgeRetarget = new DisposableLocalForge({ profile: 'atomic-capable', initialPr: makePr() });
  const approved = evaluateMergeSubmission({
    capabilities: forgeRetarget.capabilities,
    grant,
    pr: forgeRetarget.snapshot(),
    authority: makeAuthority(),
  });
  assert.equal(approved.allowed, true);
  forgeRetarget.retargetBase('refs/heads/release', BASE_SHA);
  const resRetarget = forgeRetarget.executeDirectMerge({
    pr: approved.boundPr,
    expectedHeadSha: approved.boundHeadSha,
    expectedDestinationRepositoryId: approved.boundDestinationRepositoryId,
    expectedBaseRef: approved.boundBaseRef,
    expectedBaseSha: approved.boundBaseSha,
    method: approved.method,
    requireAllChecksIncludingOptional: true,
  });
  assert.equal(resRetarget.status, 'rejected');
  assert.equal(resRetarget.code, 409);

  const forgeAdvance = new DisposableLocalForge({ profile: 'atomic-capable', initialPr: makePr() });
  forgeAdvance.advanceBase(BASE_SHA_ADVANCED);
  const resAdvance = forgeAdvance.executeDirectMerge({
    pr: approved.boundPr,
    expectedHeadSha: approved.boundHeadSha,
    expectedDestinationRepositoryId: approved.boundDestinationRepositoryId,
    expectedBaseRef: approved.boundBaseRef,
    expectedBaseSha: approved.boundBaseSha,
    method: approved.method,
    requireAllChecksIncludingOptional: true,
  });
  assert.equal(resAdvance.status, 'rejected');
  assert.equal(resAdvance.code, 409);
});

test('stale approvals, head advances, and expired or replayed grants are rejected', () => {
  const grant = makeGrant();

  // Head advances after approval.
  const headChanged = evaluateMergeSubmission({
    capabilities: ATOMIC_CAPABLE_FIXTURE_CAPABILITIES,
    grant,
    pr: makePr({ headSha: HEAD_SHA_NEW }),
    authority: makeAuthority(),
  });
  assert.equal(headChanged.allowed, false);
  assert.ok(headChanged.reasons.includes('head-changed'));
  assert.ok(headChanged.reasons.includes('stale-ledger-review'));
  assert.ok(headChanged.reasons.includes('stale-approval'));
  assert.equal(headChanged.requiresRenewedReview, true);

  // Stale forge approval dismissed even if head matches.
  const dismissed = evaluateMergeSubmission({
    capabilities: ATOMIC_CAPABLE_FIXTURE_CAPABILITIES,
    grant,
    pr: makePr({
      reviews: {
        ...makePr().reviews,
        staleApprovalDismissed: true,
      },
    }),
    authority: makeAuthority(),
  });
  assert.equal(dismissed.allowed, false);
  assert.ok(dismissed.reasons.includes('stale-approval'));
  assert.equal(dismissed.requiresRenewedReview, true);

  // Forge review was approved on an older base SHA or base ref.
  const staleReviewBase = evaluateMergeSubmission({
    capabilities: ATOMIC_CAPABLE_FIXTURE_CAPABILITIES,
    grant,
    pr: makePr({
      reviews: {
        ...makePr().reviews,
        approvedBaseSha: BASE_SHA_ADVANCED,
      },
    }),
    authority: makeAuthority(),
  });
  assert.equal(staleReviewBase.allowed, false);
  assert.ok(staleReviewBase.reasons.includes('stale-approval'));

  // Ledger review bound to old head or not passed.
  const failedLedgerReview = evaluateMergeSubmission({
    capabilities: ATOMIC_CAPABLE_FIXTURE_CAPABILITIES,
    grant: makeGrant({
      ledgerReview: {
        passed: false,
        headSha: HEAD_SHA,
        baseRef: 'refs/heads/main',
        baseSha: BASE_SHA,
        reviewRevision: 3,
      },
    }),
    pr: makePr(),
    authority: makeAuthority(),
  });
  assert.equal(failedLedgerReview.allowed, false);
  assert.ok(failedLedgerReview.reasons.includes('stale-ledger-review'));

  // Expired grant, consumed grant replay, inactive operator access.
  const expired = evaluateMergeSubmission({
    capabilities: ATOMIC_CAPABLE_FIXTURE_CAPABILITIES,
    grant,
    pr: makePr(),
    authority: makeAuthority({ nowMs: 61_000, grantConsumed: true, operatorAccessActive: false }),
  });
  assert.equal(expired.allowed, false);
  assert.ok(expired.reasons.includes('grant-expired'));
  assert.ok(expired.reasons.includes('grant-already-consumed'));
  assert.ok(expired.reasons.includes('operator-access-inactive'));
});

test('checks and reviews changing block merge, including zero checks, optional failures, skipped jobs and withdrawn reviews', () => {
  const autoGrant = makeGrant({ mode: 'automatic', route: 'automatic-direct' });
  const manualGrant = makeGrant({ mode: 'manual', route: 'manual-direct' });

  // Zero checks blocked (never reuse v1 zero-check success rule).
  for (const grant of [manualGrant, autoGrant]) {
    const zero = evaluateMergeSubmission({
      capabilities: ATOMIC_CAPABLE_FIXTURE_CAPABILITIES,
      grant,
      pr: makePr({ checks: { complete: true, items: [] } }),
      authority: makeAuthority(),
    });
    assert.equal(zero.allowed, false);
    assert.ok(zero.reasons.includes('zero-checks-blocked'));
  }

  // Late optional check failure on unchanged head blocks both automatic and manual delivery merges.
  const optFailPr = makePr({
    checks: {
      complete: true,
      items: [
        { name: 'ci/unit', required: true, status: 'completed', conclusion: 'success' },
        { name: 'ci/lint', required: false, status: 'completed', conclusion: 'failure' },
      ],
    },
  });
  const optFail = evaluateMergeSubmission({
    capabilities: ATOMIC_CAPABLE_FIXTURE_CAPABILITIES,
    grant: autoGrant,
    pr: optFailPr,
    authority: makeAuthority(),
  });
  assert.equal(optFail.allowed, false);
  assert.ok(optFail.reasons.includes('optional-check-failed'));

  // Skipped check does NOT count as passing (guarding GitHub's documented skipped=Success rule).
  const skipped = evaluateMergeSubmission({
    capabilities: ATOMIC_CAPABLE_FIXTURE_CAPABILITIES,
    grant: autoGrant,
    pr: makePr({
      checks: {
        complete: true,
        items: [{ name: 'ci/unit', required: true, status: 'completed', conclusion: 'skipped' }],
      },
    }),
    authority: makeAuthority(),
  });
  assert.equal(skipped.allowed, false);
  assert.ok(skipped.reasons.includes('skipped-check-not-passing'));

  // Pending check blocks merge.
  const pending = evaluateMergeSubmission({
    capabilities: ATOMIC_CAPABLE_FIXTURE_CAPABILITIES,
    grant: autoGrant,
    pr: makePr({
      checks: {
        complete: true,
        items: [{ name: 'ci/unit', required: true, status: 'in_progress', conclusion: null }],
      },
    }),
    authority: makeAuthority(),
  });
  assert.equal(pending.allowed, false);
  assert.ok(pending.reasons.includes('check-pending'));

  // Withdrawn review on unchanged head blocks merge.
  const withdrawn = evaluateMergeSubmission({
    capabilities: ATOMIC_CAPABLE_FIXTURE_CAPABILITIES,
    grant: autoGrant,
    pr: makePr({
      reviews: { ...makePr().reviews, withdrawn: true, approvalCount: 0 },
    }),
    authority: makeAuthority(),
  });
  assert.equal(withdrawn.allowed, false);
  assert.ok(withdrawn.reasons.includes('review-withdrawn'));
  assert.ok(withdrawn.reasons.includes('missing-required-approval'));
  assert.equal(withdrawn.requiresRenewedReview, true);

  // Changes requested blocks merge.
  const changesReq = evaluateMergeSubmission({
    capabilities: ATOMIC_CAPABLE_FIXTURE_CAPABILITIES,
    grant: manualGrant,
    pr: makePr({
      reviews: { ...makePr().reviews, changesRequested: true },
    }),
    authority: makeAuthority(),
  });
  assert.equal(changesReq.allowed, false);
  assert.ok(changesReq.reasons.includes('changes-requested'));

  // Automatic merge child authority: lowering autonomy or changing child PR record blocks dispatch.
  const loweredAutonomy = evaluateMergeSubmission({
    capabilities: ATOMIC_CAPABLE_FIXTURE_CAPABILITIES,
    grant: makeGrant({
      mode: 'automatic',
      route: 'automatic-direct',
      policyConsent: makeAutomaticConsent({ childAutonomy: 'pr-only' }),
    }),
    pr: makePr(),
    authority: makeAuthority(),
  });
  assert.equal(loweredAutonomy.allowed, false);
  assert.ok(loweredAutonomy.reasons.includes('child-autonomy-insufficient'));

  const mismatchedChildPr = evaluateMergeSubmission({
    capabilities: ATOMIC_CAPABLE_FIXTURE_CAPABILITIES,
    grant: makeGrant({
      mode: 'automatic',
      route: 'automatic-direct',
      policyConsent: makeAutomaticConsent({ expectedPrId: 'PR_other' }),
    }),
    pr: makePr(),
    authority: makeAuthority(),
  });
  assert.equal(mismatchedChildPr.allowed, false);
  assert.ok(mismatchedChildPr.reasons.includes('child-record-mismatch'));
  assert.equal(mismatchedChildPr.requiresReconciliation, true);
});

test('queued merges stay disabled on GitHub and fail closed on expiry, revocation, plan edit or unreachable hub with unchanged refs', (t) => {
  // Direct route rejects branches requiring merge queue or PRs with auto-merge enabled.
  const autoQueueRisk = evaluateMergeSubmission({
    capabilities: ATOMIC_CAPABLE_FIXTURE_CAPABILITIES,
    grant: makeGrant({ route: 'manual-direct' }),
    pr: makePr({
      autoMergeEnabled: true,
      protection: { ...makePr().protection, requiresMergeQueue: true },
    }),
    authority: makeAuthority(),
  });
  assert.equal(autoQueueRisk.allowed, false);
  assert.ok(autoQueueRisk.reasons.includes('queue-entry-disabled'));
  assert.ok(autoQueueRisk.reasons.includes('unexpected-auto-merge-enabled'));

  // Queued dequeue on GitHub capabilities is always rejected.
  const ghGrant = makeGrant({ mode: 'manual', route: 'manual-queued' });
  const ghDequeue = evaluateDequeueAuthorisation({
    capabilities: GITHUB_DOCUMENTED_CAPABILITIES,
    grant: ghGrant,
    entry: makeQueueEntry(ghGrant),
    pr: makePr(),
    authority: makeAuthority(),
  });
  assert.equal(ghDequeue.allowed, false);
  assert.ok(ghDequeue.reasons.includes('route-disabled'));
  assert.ok(ghDequeue.capabilityGaps.includes('missing-atomic-dequeue-authorisation'));

  // Exercise all queued dequeue failure modes with UNCHANGED refs on the atomic-capable fixture.
  type Scenario = {
    name: string;
    mutate: (hub: DisposableMergeHub, advanceClock: (ms: number) => void, grant: MergeGrant) => void;
    expectedReason: string;
  };
  const scenarios: Scenario[] = [
    {
      name: 'revoked consent/grant while queued with unchanged refs',
      mutate: (hub, _clock, grant) => {
        hub.revokeGrant(grant.grantId);
        hub.revokeConsent();
      },
      expectedReason: 'grant-revoked',
    },
    {
      name: 'expired grant while queued with unchanged refs',
      mutate: (_hub, advanceClock) => {
        advanceClock(61_000);
      },
      expectedReason: 'grant-expired',
    },
    {
      name: 'plan edit while queued with unchanged refs',
      mutate: (hub) => {
        hub.bumpPlanRevision();
      },
      expectedReason: 'plan-revision-changed',
    },
    {
      name: 'unreachable hub at dequeue fails closed',
      mutate: (hub) => {
        hub.setReachable(false);
      },
      expectedReason: 'hub-unreachable',
    },
  ];

  for (const scenario of scenarios) {
    let now = 10_000;
    const hub = new DisposableMergeHub({ path: ':memory:', nowMs: () => now });
    t.after(() => hub.close());
    const forge = new DisposableLocalForge({
      profile: 'atomic-capable',
      initialPr: makePr({ protection: { ...makePr().protection, requiresMergeQueue: true } }),
      nowMs: () => now,
    });
    const grant = makeGrant({ mode: 'automatic', route: 'automatic-queued' });
    const entry = makeQueueEntry(grant);
    assert.equal(forge.enqueue(entry).queued, true);

    // Mutate hub state while refs stay completely unchanged.
    scenario.mutate(hub, (ms) => {
      now = ms;
    }, grant);

    const result = forge.dequeueAndAttemptMerge(grant.method, (queuedEntry, livePr) =>
      hub.authoriseDequeue({ capabilities: forge.capabilities, grant, entry: queuedEntry, pr: livePr }),
    );
    assert.equal(result.status, 'dequeued-rejected', scenario.name);
    assert.match(result.reason, new RegExp(scenario.expectedReason), scenario.name);
    assert.equal(forge.snapshot().state, 'open', scenario.name);
    assert.equal(hub.getAttempt(grant.operationId), undefined, scenario.name);
  }

  // Happy path on atomic-capable forge: dequeue commits dispatching at dequeue and merges.
  const hubOk = new DisposableMergeHub({ path: ':memory:', nowMs: () => 10_000 });
  t.after(() => hubOk.close());
  const forgeOk = new DisposableLocalForge({
    profile: 'atomic-capable',
    initialPr: makePr({ protection: { ...makePr().protection, requiresMergeQueue: true } }),
    nowMs: () => 10_000,
  });
  const okGrant = makeGrant({ mode: 'manual', route: 'manual-queued' });
  const okEntry = makeQueueEntry(okGrant);
  assert.equal(forgeOk.enqueue(okEntry).queued, true);
  const okResult = forgeOk.dequeueAndAttemptMerge(okGrant.method, (queuedEntry, livePr) =>
    hubOk.authoriseDequeue({ capabilities: forgeOk.capabilities, grant: okGrant, entry: queuedEntry, pr: livePr }),
  );
  assert.equal(okResult.status, 'merged');
  assert.equal(hubOk.getAttempt(okGrant.operationId)?.status, 'dispatching');
});

test('direct merge dispatch boundary serializes revocation in both orders and prevents grant reuse', (t) => {
  // Order 1: revocation wins before dispatch -> dispatch rejected, zero forge calls.
  const hubA = new DisposableMergeHub({ path: ':memory:', nowMs: () => 10_000 });
  t.after(() => hubA.close());
  const grantA = makeGrant({ grantId: 'grant-a', operationId: 'op-a' });
  assert.equal(hubA.revokeGrant(grantA.grantId).revokedBeforeDispatch, true);
  const decA = hubA.commitDispatch({
    capabilities: ATOMIC_CAPABLE_FIXTURE_CAPABILITIES,
    grant: grantA,
    pr: makePr(),
  });
  assert.equal(decA.allowed, false);
  assert.ok(decA.reasons.includes('grant-revoked'));
  assert.equal(hubA.getAttempt(grantA.operationId), undefined);

  // Order 2: dispatch wins before revocation -> single attempt is irrevocable, later revocation blocks reuse.
  const hubB = new DisposableMergeHub({ path: ':memory:', nowMs: () => 10_000 });
  t.after(() => hubB.close());
  const grantB = makeGrant({ grantId: 'grant-b', operationId: 'op-b' });
  const decB = hubB.commitDispatch({
    capabilities: ATOMIC_CAPABLE_FIXTURE_CAPABILITIES,
    grant: grantB,
    pr: makePr(),
  });
  assert.equal(decB.allowed, true);
  assert.equal(hubB.revokeGrant(grantB.grantId).revokedBeforeDispatch, false);

  // Attempting to dispatch again with the same grant fails.
  const retryB = hubB.commitDispatch({
    capabilities: ATOMIC_CAPABLE_FIXTURE_CAPABILITIES,
    grant: { ...grantB, operationId: 'op-b-retry' },
    pr: makePr(),
  });
  assert.equal(retryB.allowed, false);
  assert.ok(retryB.reasons.includes('grant-already-consumed'));
  assert.ok(retryB.reasons.includes('grant-revoked'));
});

test('missing proof, branch-tip inference, and pre-merge test merge commits never mark a PR merged', () => {
  const grant = makeGrant();

  // Missing check proof, missing review proof, unretrievable evidence, and bad digest block submission.
  const missingPre = evaluateMergeSubmission({
    capabilities: ATOMIC_CAPABLE_FIXTURE_CAPABILITIES,
    grant: makeGrant({ evidenceManifestDigest: 'not-a-digest' }),
    pr: makePr({
      checks: { complete: false, items: [] },
      reviews: { ...makePr().reviews, complete: false },
    }),
    authority: makeAuthority({ evidenceRetrievable: false, ledgerGatesPassed: false }),
  });
  assert.equal(missingPre.allowed, false);
  assert.ok(missingPre.reasons.includes('missing-check-proof'));
  assert.ok(missingPre.reasons.includes('missing-review-proof'));
  assert.ok(missingPre.reasons.includes('evidence-unretrievable'));
  assert.ok(missingPre.reasons.includes('missing-evidence-digest'));
  assert.ok(missingPre.reasons.includes('ledger-gates-failed'));

  // Open PR with GitHub's pre-merge test merge_commit_sha populated -> not-merged, requires fresh authority.
  const openForge = new DisposableLocalForge({ profile: 'atomic-capable', initialPr: makePr() });
  const openObs = openForge.observeMerge();
  assert.equal(openObs.merged, false);
  assert.match(openObs.mergeCommitSha ?? '', /^[a-f0-9]{40}$/);
  const openRec = reconcileMergeOutcome({ grant, observation: openObs });
  assert.equal(openRec.status, 'not-merged');
  assert.equal(openRec.reason, 'pr-still-open');
  assert.equal(openRec.retryAllowed, false);
  assert.equal(openRec.requiresFreshAuthority, true);

  // Mistakenly reporting GitHub's pre-merge test merge commit as merged -> needs-review.
  const fakeTestMerge = reconcileMergeOutcome({
    grant,
    observation: openForge.observeMerge({ reportPreMergeTestCommitAsMerged: true }),
  });
  assert.equal(fakeTestMerge.status, 'needs-review');
  assert.ok(fakeTestMerge.reasons.includes('inferred-from-test-merge-commit'));

  // Inferring merge from today's branch tip -> needs-review.
  const tipOnly = reconcileMergeOutcome({
    grant,
    observation: openForge.observeMerge({ inferOnlyFromBranchTip: true }),
  });
  assert.equal(tipOnly.status, 'needs-review');
  assert.deepEqual(tipOnly.reasons, ['inferred-from-branch-tip']);

  // Merged PR missing merge-time base SHA proof, merge commit SHA, or merge method -> needs-review.
  const mergedForge = new DisposableLocalForge({ profile: 'atomic-capable', initialPr: makePr() });
  mergedForge.recordExternalMerge('squash');
  const missingBase = reconcileMergeOutcome({
    grant,
    observation: mergedForge.observeMerge({ omitMergeTimeBaseProof: true }),
  });
  assert.equal(missingBase.status, 'needs-review');
  assert.deepEqual(missingBase.reasons, ['missing-merge-time-base-proof']);

  const missingCommitAndMethod = reconcileMergeOutcome({
    grant,
    observation: mergedForge.observeMerge({ omitMergeCommitSha: true, omitMethod: true }),
  });
  assert.equal(missingCommitAndMethod.status, 'needs-review');
  assert.ok(missingCommitAndMethod.reasons.includes('missing-merge-commit'));
  assert.ok(missingCommitAndMethod.reasons.includes('missing-method-proof'));
});

test('lost merge reply reconciles durably across SQLite restart and creates one review item on unexpected merge', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-forge-d1-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'forge-hub.sqlite');

  const forge = new DisposableLocalForge({
    profile: 'atomic-capable',
    initialPr: makePr(),
    nowMs: () => 20_000,
  });
  const grant = makeGrant({ grantId: 'grant-lost-1', operationId: 'op-lost-1' });

  const hub1 = new DisposableMergeHub({ path: dbPath, nowMs: () => 20_000 });
  const dispatch = hub1.commitDispatch({
    capabilities: forge.capabilities,
    grant,
    pr: forge.snapshot(),
  });
  assert.equal(dispatch.allowed, true);

  // Forge merges, but network reply is lost before hub receives it.
  const callResult = forge.executeDirectMerge({
    pr: dispatch.boundPr,
    expectedHeadSha: dispatch.boundHeadSha,
    expectedDestinationRepositoryId: dispatch.boundDestinationRepositoryId,
    expectedBaseRef: dispatch.boundBaseRef,
    expectedBaseSha: dispatch.boundBaseSha,
    method: dispatch.method,
    requireAllChecksIncludingOptional: true,
    simulateLostReply: true,
  });
  assert.equal(callResult.status, 'lost-reply');
  hub1.close();

  // Reopen hub from disk and reconcile against actual merge-time forge observation.
  const hub2 = new DisposableMergeHub({ path: dbPath, nowMs: () => 25_000 });
  t.after(() => hub2.close());
  assert.equal(hub2.getAttempt(grant.operationId)?.status, 'dispatching');

  const obs = forge.observeMerge();
  const rec1 = hub2.reconcile(grant.operationId, obs);
  assert.equal(rec1.status, 'verified-merged');
  assert.equal(rec1.verifiedBaseRef, 'refs/heads/main');
  assert.equal(rec1.verifiedBaseSha, BASE_SHA);
  assert.equal(rec1.verifiedHeadSha, HEAD_SHA);

  // Repeated observations return the identical verified result without review items.
  const rec2 = hub2.reconcile(grant.operationId, obs);
  assert.deepEqual(rec2, rec1);
  assert.equal(hub2.getAttempt(grant.operationId)?.status, 'verified-merged');
  assert.equal(hub2.listReviewItems().length, 0);

  // Unexpected merge (wrong merge method / retargeted) creates exactly ONE review item across retries.
  const badGrant = makeGrant({ grantId: 'grant-bad-1', operationId: 'op-bad-1', method: 'squash' });
  const badForge = new DisposableLocalForge({ profile: 'atomic-capable', initialPr: makePr() });
  const badDispatch = hub2.commitDispatch({
    capabilities: badForge.capabilities,
    grant: badGrant,
    pr: badForge.snapshot(),
  });
  assert.equal(badDispatch.allowed, true);
  badForge.retargetBase('refs/heads/other', BASE_SHA_ADVANCED);
  badForge.recordExternalMerge('merge');

  const badObs = badForge.observeMerge();
  const r1 = hub2.reconcile(badGrant.operationId, badObs);
  const r2 = hub2.reconcile(badGrant.operationId, badObs);
  assert.equal(r1.status, 'needs-review');
  assert.equal(r2.status, 'needs-review');
  assert.ok(r1.reasons.includes('unexpected-base-ref'));
  assert.ok(r1.reasons.includes('unexpected-merge-time-base-sha'));
  assert.ok(r1.reasons.includes('unexpected-merge-method'));
  assert.equal(hub2.listReviewItems().length, 1);
  assert.equal(hub2.getAttempt(badGrant.operationId)?.status, 'needs-review');
});

test('refuse an existing unrelated database before opening it for writes', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-forge-isolation-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'unrelated.sqlite');
  writeFileSync(path, '');
  assert.throws(() => new DisposableMergeHub({ path, nowMs: () => 1 }), /Expected a D1/);
  assert.equal(statSync(path).size, 0);
});
