import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  RetirementHub,
  RetirementOwnerNode,
  SyntheticArchiveStore,
  SyntheticGitRepo,
  type ArchiveReport,
  type CallerInterface,
  type ConfirmedMerge,
} from './retirement.js';

const CHILD1_SHA = '1'.repeat(40);
const CHILD1_ADVANCED_SHA = '9'.repeat(40);
const CHILD2_SHA = '2'.repeat(40);
const PARENT_BRANCH_SHA = '3'.repeat(40);
const REVIEWED_INT_HEAD = 'a'.repeat(40);
const SQUASH_MERGE_COMMIT = 'f'.repeat(40);
const RECOVERY_REF = 'refs/ledger/recovery/run-d2a/integration-head';
const INTEGRATION_REF = 'refs/heads/ledger/run-d2a/integration';
const OP = { kind: 'operator' as const, id: 'operator-alice', grantId: 'op-grant-1' };

const summaryReport = (summary: string): ArchiveReport => ({
  kind: 'summary', summary, diffDigest: 'd'.repeat(64), testSummary: '4/4 passed',
});

function failReason(res: { readonly ok: true } | { readonly ok: false; readonly reason: string } | undefined): string {
  assert.ok(res && !res.ok, 'expected failure result');
  return res.reason;
}

function makeFixture(child1Db?: DatabaseSync) {
  let now = 1_700_000_000_000;
  const tick = () => (now += 1000);
  const repo = new SyntheticGitRepo('repo-disposable-1');
  const archiveStore = new SyntheticArchiveStore();
  const hub = new RetirementHub({ repo, archiveStore, nowMs: tick });
  hub.grantOperatorAuthority('op-grant-1', 'operator-alice');
  archiveStore.grantReaderAccess('reader-device-2');

  const parentOwner = new RetirementOwnerNode('owner-a', tick);
  const child1Owner = new RetirementOwnerNode('owner-b', tick, child1Db);
  const child2Owner = new RetirementOwnerNode('owner-c', tick);

  const evParent = archiveStore.putEvidence({ artifactId: 'ev-parent', runId: 'run-d2a', taskId: 'parent-1', combinedDiff: '+parent combined diff', testSummary: 'all passed' });
  const evChild1 = archiveStore.putEvidence({ artifactId: 'ev-child-1', runId: 'run-d2a', taskId: 'child-1', combinedDiff: '+child 1 diff', testSummary: '3/3 passed' });
  const evChild2 = archiveStore.putEvidence({ artifactId: 'ev-child-2', runId: 'run-d2a', taskId: 'child-2', combinedDiff: '+child 2 diff', testSummary: '2/2 passed' });

  repo.setBranch(INTEGRATION_REF, REVIEWED_INT_HEAD);
  repo.setBranch('refs/heads/feat/parent-1', PARENT_BRANCH_SHA);
  repo.setBranch('refs/heads/feat/child-1', CHILD1_SHA);
  repo.setBranch('refs/heads/feat/child-2', CHILD2_SHA);
  repo.pinRecoveryRef(RECOVERY_REF, REVIEWED_INT_HEAD, [CHILD1_SHA, CHILD2_SHA]);
  repo.registerWorktree({ path: '/synthetic/wt/parent-1', branchRef: 'refs/heads/feat/parent-1', dirty: false });
  repo.registerWorktree({ path: '/synthetic/wt/child-1', branchRef: 'refs/heads/feat/child-1', dirty: false });
  repo.registerWorktree({ path: '/synthetic/wt/child-2', branchRef: 'refs/heads/feat/child-2', dirty: false });

  hub.registerRun({
    runId: 'run-d2a', destinationRepo: 'repo-disposable-1', destinationBranch: 'refs/heads/main',
    parent: { taskId: 'parent-1', role: 'parent', ownerId: 'owner-a', branchRef: 'refs/heads/feat/parent-1', worktreePath: '/synthetic/wt/parent-1', evidenceArtifactId: evParent.artifactId, expectedEvidenceDigest: evParent.digest },
    children: [
      { taskId: 'child-1', role: 'child', ownerId: 'owner-b', branchRef: 'refs/heads/feat/child-1', worktreePath: '/synthetic/wt/child-1', landedSha: CHILD1_SHA, evidenceArtifactId: evChild1.artifactId, expectedEvidenceDigest: evChild1.digest },
      { taskId: 'child-2', role: 'child', ownerId: 'owner-c', branchRef: 'refs/heads/feat/child-2', worktreePath: '/synthetic/wt/child-2', landedSha: CHILD2_SHA, evidenceArtifactId: evChild2.artifactId, expectedEvidenceDigest: evChild2.digest },
    ],
  });
  hub.recordInclusionProof('run-d2a', { childId: 'child-1', landedSha: CHILD1_SHA, reviewedIntegrationHeadSha: REVIEWED_INT_HEAD, recoveryRef: RECOVERY_REF });
  hub.recordInclusionProof('run-d2a', { childId: 'child-2', landedSha: CHILD2_SHA, reviewedIntegrationHeadSha: REVIEWED_INT_HEAD, recoveryRef: RECOVERY_REF });

  const confirmedMerge: ConfirmedMerge = {
    runId: 'run-d2a', deliveryRevision: 1, destinationRepo: 'repo-disposable-1', destinationBranch: 'refs/heads/main',
    reviewedIntegrationHeadSha: REVIEWED_INT_HEAD, mergeCommitSha: SQUASH_MERGE_COMMIT,
    method: 'squash', integrationRef: INTEGRATION_REF, protectedMergeEnabled: false,
  };
  return { repo, archiveStore, hub, parentOwner, child1Owner, child2Owner, confirmedMerge };
}

test('verified inclusion: squash merge after integration ref deletion retires unchanged child and blocks tip drift, dirty/other worktrees or missing proof', () => {
  const { repo, hub, child1Owner, child2Owner, confirmedMerge } = makeFixture();
  hub.recordConfirmedMerge(confirmedMerge);
  assert.equal(repo.deleteIntegrationRef(INTEGRATION_REF), true);
  assert.deepEqual(child1Owner.reconcile(hub).completedChildren, ['child-1']);
  assert.deepEqual(child2Owner.reconcile(hub).completedChildren, ['child-2']);

  const dry1 = child1Owner.runDryRun(hub, 'run-d2a', 'child-1');
  assert.equal(dry1.ok && dry1.plan.inclusionVerified && dry1.plan.eligibleForRetire, true);
  assert.equal(repo.branchDeleteCount, 0);
  if (!dry1.ok) return;

  assert.equal(hub.recordDecision({ requestId: 'c1-retire', interface: 'browser', actor: OP, runId: 'run-d2a', taskId: 'child-1', dryRunPlanId: dry1.plan.dryRunPlanId, planRevision: dry1.plan.planRevision, choice: 'retire' }).ok, true);

  // Branch tip drift after approval blocks deletion.
  repo.setBranch('refs/heads/feat/child-1', CHILD1_ADVANCED_SHA);
  assert.equal(failReason(child1Owner.executeApprovedRetirement(hub, 'run-d2a', 'child-1', summaryReport('c1'))), 'branch-tip-changed');
  assert.equal(repo.getBranchTip('refs/heads/feat/child-1'), CHILD1_ADVANCED_SHA);

  // Dirty worktree and other active worktrees block deletion.
  repo.setBranch('refs/heads/feat/child-1', CHILD1_SHA);
  repo.getWorktree('/synthetic/wt/child-1')!.dirty = true;
  assert.equal(failReason(child1Owner.executeApprovedRetirement(hub, 'run-d2a', 'child-1', summaryReport('c1'))), 'dirty-worktree');
  repo.getWorktree('/synthetic/wt/child-1')!.dirty = false;
  repo.getWorktree('/synthetic/wt/child-1')!.otherActiveWorktrees = 1;
  assert.equal(failReason(child1Owner.executeApprovedRetirement(hub, 'run-d2a', 'child-1', summaryReport('c1'))), 'other-worktree-active');
  assert.equal(repo.branchDeleteCount, 0);

  // Clean worktree with unchanged tip retires once via conditional ref update.
  repo.getWorktree('/synthetic/wt/child-1')!.otherActiveWorktrees = 0;
  assert.equal(child1Owner.executeApprovedRetirement(hub, 'run-d2a', 'child-1', summaryReport('c1')).ok, true);
  assert.equal(repo.getBranchTip('refs/heads/feat/child-1'), null);
  assert.equal(repo.getWorktree('/synthetic/wt/child-1'), null);
  assert.equal(repo.branchDeleteCount, 1);
  assert.equal(repo.worktreeRemoveCount, 1);

  // Missing inclusion proof blocks child-2 dry run and retains its branch.
  hub.removeInclusionProof('run-d2a', 'child-2');
  const dry2 = child2Owner.runDryRun(hub, 'run-d2a', 'child-2');
  assert.equal(dry2.ok && !dry2.plan.eligibleForRetire && !dry2.plan.inclusionVerified, true);
  if (dry2.ok) assert.equal(dry2.plan.blockers[0]?.code, 'missing-inclusion-proof');
  assert.equal(repo.getBranchTip('refs/heads/feat/child-2'), CHILD2_SHA);
});

test('dry-run consent: enforces operator-only authority across all interfaces, refuses parent Retire vs operator Keep, and validates atomic batches', () => {
  const { repo, hub, child1Owner, child2Owner, confirmedMerge } = makeFixture();
  hub.recordConfirmedMerge(confirmedMerge);
  child1Owner.reconcile(hub);
  child2Owner.reconcile(hub);
  const dry1 = child1Owner.runDryRun(hub, 'run-d2a', 'child-1');
  const dry2 = child2Owner.runDryRun(hub, 'run-d2a', 'child-2');
  if (!dry1.ok || !dry2.ok) assert.fail('dry runs must succeed');

  const interfaces: readonly CallerInterface[] = ['cli', 'hook', 'browser', 'worker'];
  for (const iface of interfaces) {
    assert.equal(failReason(hub.recordDecision({ requestId: `p-${iface}`, interface: iface, actor: { kind: 'parent', id: 'parent-1' }, runId: 'run-d2a', taskId: 'child-1', dryRunPlanId: dry1.plan.dryRunPlanId, planRevision: dry1.plan.planRevision, choice: 'retire' })), 'operator-authority-required');
    assert.equal(failReason(hub.recordDecision({ requestId: `w-${iface}`, interface: iface, actor: { kind: 'worker', id: 'owner-b' }, runId: 'run-d2a', taskId: 'child-1', dryRunPlanId: dry1.plan.dryRunPlanId, planRevision: dry1.plan.planRevision, choice: 'retire' })), 'operator-authority-required');
  }
  assert.equal(failReason(hub.recordDecision({ requestId: 'merge-only', interface: 'cli', actor: OP, runId: 'run-d2a', taskId: 'child-1', dryRunPlanId: dry1.plan.dryRunPlanId, planRevision: dry1.plan.planRevision, choice: 'retire', mergeConsentOnly: true })), 'merge-consent-insufficient');
  assert.equal(failReason(hub.recordDecision({ requestId: 'force-op', interface: 'cli', actor: OP, runId: 'run-d2a', taskId: 'child-1', dryRunPlanId: dry1.plan.dryRunPlanId, planRevision: dry1.plan.planRevision, choice: 'retire', force: true })), 'forced-cleanup-forbidden');

  // Operator Keep wins against late parent Retire; files preserved and worker execution refused.
  assert.equal(hub.recordDecision({ requestId: 'op-keep-c1', interface: 'cli', actor: OP, runId: 'run-d2a', taskId: 'child-1', dryRunPlanId: dry1.plan.dryRunPlanId, planRevision: dry1.plan.planRevision, choice: 'keep' }).ok, true);
  assert.equal(failReason(hub.recordDecision({ requestId: 'late-parent', interface: 'worker', actor: { kind: 'parent', id: 'parent-1' }, runId: 'run-d2a', taskId: 'child-1', dryRunPlanId: dry1.plan.dryRunPlanId, planRevision: dry1.plan.planRevision, choice: 'retire' })), 'operator-authority-required');
  assert.equal(failReason(child1Owner.executeApprovedRetirement(hub, 'run-d2a', 'child-1', summaryReport('nope'))), 'task-kept-by-operator');
  assert.equal(repo.getBranchTip('refs/heads/feat/child-1'), CHILD1_SHA);

  // Batch approval is atomic: stale plan in one item rejects whole batch without committing child-2.
  const badBatch = hub.recordBatchDecision({
    requestId: 'batch-bad', interface: 'browser', actor: OP, runId: 'run-d2a',
    items: [
      { taskId: 'child-2', dryRunPlanId: dry2.plan.dryRunPlanId, planRevision: dry2.plan.planRevision, choice: 'retire' },
      { taskId: 'child-1', dryRunPlanId: 'dryrun:run-d2a:child-1:r999', planRevision: 999, choice: 'keep' },
    ],
  });
  assert.equal(failReason(badBatch), 'stale-dry-run-plan');
  assert.equal(hub.getTaskSnapshot('run-d2a', 'child-2').decision, null);

  // Valid batch commits and replays idempotently; revoking grant afterwards blocks execution with 0 deletions.
  const req = { requestId: 'batch-ok', interface: 'browser' as const, actor: OP, runId: 'run-d2a', items: [{ taskId: 'child-2', dryRunPlanId: dry2.plan.dryRunPlanId, planRevision: dry2.plan.planRevision, choice: 'retire' as const }] };
  const b1 = hub.recordBatchDecision(req);
  const b2 = hub.recordBatchDecision(req);
  assert.equal(b1.ok && !b1.replayed && b2.ok && b2.replayed, true);
  hub.revokeOperatorAuthority('op-grant-1');
  assert.equal(failReason(child2Owner.executeApprovedRetirement(hub, 'run-d2a', 'child-2', summaryReport('c2'))), 'operator-grant-revoked');
  assert.equal(repo.branchDeleteCount, 0);
});

test('owner offline recovery & distributed finalisation: offline merge, crash after archive, lost ack reply, and parent archival gate', () => {
  const { repo, hub, parentOwner, child1Owner, child2Owner, confirmedMerge } = makeFixture();
  child1Owner.setOnline(hub, false);
  hub.recordConfirmedMerge(confirmedMerge);
  repo.deleteIntegrationRef(INTEGRATION_REF);

  const statusOffline = hub.getRunStatus('run-d2a');
  assert.equal(statusOffline.label, 'Merged, cleanup pending');
  assert.ok(statusOffline.pendingActions.some((a) => a.ownerId === 'owner-b' && a.ownerOffline));
  assert.equal(statusOffline.parentEligibleForRetirement, false);

  // Keep child-2; premature parent dry run is blocked while child-1 is pending.
  child2Owner.reconcile(hub);
  const dry2 = child2Owner.runDryRun(hub, 'run-d2a', 'child-2');
  if (!dry2.ok) assert.fail('dry2');
  assert.equal(hub.recordDecision({ requestId: 'keep-c2', interface: 'browser', actor: OP, runId: 'run-d2a', taskId: 'child-2', dryRunPlanId: dry2.plan.dryRunPlanId, planRevision: dry2.plan.planRevision, choice: 'keep' }).ok, true);
  const earlyParent = parentOwner.runDryRun(hub, 'run-d2a', 'parent-1');
  assert.equal(earlyParent.ok && !earlyParent.plan.eligibleForRetire && earlyParent.plan.blockers[0]?.code === 'child-cleanup-pending', true);

  // Reconnect child-1 owner -> completion -> dry run -> Retire -> crash after archive -> lost ack reply -> reconcile.
  child1Owner.setOnline(hub, true);
  assert.deepEqual(child1Owner.reconcile(hub).completedChildren, ['child-1']);
  const dry1 = child1Owner.runDryRun(hub, 'run-d2a', 'child-1');
  if (!dry1.ok) assert.fail('dry1');
  assert.equal(hub.recordDecision({ requestId: 'retire-c1', interface: 'cli', actor: OP, runId: 'run-d2a', taskId: 'child-1', dryRunPlanId: dry1.plan.dryRunPlanId, planRevision: dry1.plan.planRevision, choice: 'retire' }).ok, true);

  const crashed = child1Owner.executeApprovedRetirement(hub, 'run-d2a', 'child-1', summaryReport('c1'), { failAfterStep: 'archive-evidence' });
  assert.equal(!crashed.ok && crashed.status === 'interrupted', true);
  const opId = crashed.operationId!;
  const rev1 = child1Owner.getJournal(opId)!.archived!.archiveRevision;
  assert.equal(repo.branchDeleteCount, 0);

  const lostAck = child1Owner.executeApprovedRetirement(hub, 'run-d2a', 'child-1', summaryReport('c1'), { dropHubAckReply: true });
  assert.equal(!lostAck.ok && lostAck.status === 'ack-reply-lost', true);
  assert.equal(child1Owner.getJournal(opId)!.archived!.archiveRevision, rev1);
  assert.equal(repo.branchDeleteCount, 1);

  const rec = child1Owner.reconcile(hub);
  assert.equal(rec.resumedRetirements.length, 1);
  assert.equal(rec.resumedRetirements[0]?.ok && rec.resumedRetirements[0].replayed && rec.resumedRetirements[0].archiveRevision === rev1, true);
  assert.equal(repo.branchDeleteCount, 1);
  assert.equal(repo.worktreeRemoveCount, 1);

  // Parent still blocked until child-1 report is processed; kept child-2 has no retirement mark.
  const preReport = parentOwner.runDryRun(hub, 'run-d2a', 'parent-1');
  assert.equal(preReport.ok && preReport.plan.blockers[0]?.code === 'child-report-unverified', true);
  assert.equal(parentOwner.reconcile(hub).processedReports[0]?.ok, true);
  assert.equal(hub.getParentRecord('run-d2a').retiredChildMarks.has('child-1'), true);
  assert.equal(hub.getParentRecord('run-d2a').retiredChildMarks.has('child-2'), false);

  // Only parent owner can dry-run and retire parent; releases recovery refs while keeping child-2 intact.
  assert.equal(failReason(child1Owner.runDryRun(hub, 'run-d2a', 'parent-1')), 'owner-mismatch');
  const pDry = parentOwner.runDryRun(hub, 'run-d2a', 'parent-1');
  if (!pDry.ok) assert.fail('pDry');
  assert.equal(pDry.plan.eligibleForRetire, true);
  assert.equal(hub.recordDecision({ requestId: 'retire-parent', interface: 'browser', actor: OP, runId: 'run-d2a', taskId: 'parent-1', dryRunPlanId: pDry.plan.dryRunPlanId, planRevision: pDry.plan.planRevision, choice: 'retire' }).ok, true);
  assert.equal(parentOwner.executeApprovedRetirement(hub, 'run-d2a', 'parent-1', summaryReport('parent')).ok, true);

  const done = hub.getRunStatus('run-d2a');
  assert.equal(done.phase, 'retired');
  assert.equal(done.recoveryRefsReleased, true);
  assert.equal(repo.recoveryRefs.size, 0);
  assert.equal(repo.getBranchTip('refs/heads/feat/child-2'), CHILD2_SHA);
});

test('idempotent archive/report acknowledgements: offline parent, ownership reassignment, explicit empty report, and replay deduplication', () => {
  const { hub, parentOwner, child1Owner, child2Owner, confirmedMerge } = makeFixture();
  hub.recordConfirmedMerge(confirmedMerge);
  child1Owner.reconcile(hub);
  child2Owner.reconcile(hub);
  parentOwner.setOnline(hub, false);

  const dry1 = child1Owner.runDryRun(hub, 'run-d2a', 'child-1');
  const dry2 = child2Owner.runDryRun(hub, 'run-d2a', 'child-2');
  if (!dry1.ok || !dry2.ok) assert.fail('dry');
  assert.equal(hub.recordBatchDecision({
    requestId: 'batch-c', interface: 'cli', actor: OP, runId: 'run-d2a',
    items: [
      { taskId: 'child-1', dryRunPlanId: dry1.plan.dryRunPlanId, planRevision: dry1.plan.planRevision, choice: 'retire' },
      { taskId: 'child-2', dryRunPlanId: dry2.plan.dryRunPlanId, planRevision: dry2.plan.planRevision, choice: 'retire' },
    ],
  }).ok, true);

  // Blank summary rejected; explicit empty report accepted.
  assert.equal(failReason(child1Owner.executeApprovedRetirement(hub, 'run-d2a', 'child-1', { kind: 'summary', summary: ' ', diffDigest: 'd'.repeat(64), testSummary: 'ok' })), 'empty-report-requires-explicit-marker');
  const emptyReport: ArchiveReport = { kind: 'empty', explicitEmpty: true, reason: 'No extra child notes' };
  const ret1 = child1Owner.executeApprovedRetirement(hub, 'run-d2a', 'child-1', emptyReport);
  const ret2 = child2Owner.executeApprovedRetirement(hub, 'run-d2a', 'child-2', summaryReport('c2'));
  if (!ret1.ok || !ret2.ok) assert.fail('ret');

  // Replay child ack idempotently; reject conflicting digest under same operationId.
  const ackReplay = hub.acknowledgeRetirement({ operationId: ret1.operationId, runId: 'run-d2a', taskId: 'child-1', ownerId: 'owner-b', ownerGeneration: 1, planRevision: dry1.plan.planRevision, archiveRevision: ret1.archiveRevision, archiveDigest: ret1.archiveDigest, report: emptyReport, cleanupOutcome: 'retired' });
  assert.equal(ackReplay.ok && ackReplay.replayed && ackReplay.parentReportOperationId === `parent-report:run-d2a:child-1:rev${ret1.archiveRevision}`, true);
  assert.equal(failReason(hub.acknowledgeRetirement({ operationId: ret1.operationId, runId: 'run-d2a', taskId: 'child-1', ownerId: 'owner-b', ownerGeneration: 1, planRevision: dry1.plan.planRevision, archiveRevision: ret1.archiveRevision, archiveDigest: '0'.repeat(64), report: emptyReport, cleanupOutcome: 'retired' })), 'idempotency-conflict');

  // Reassign parent owner to owner-d: same operation IDs, generation 2; stale gen-1 rejected.
  assert.deepEqual(hub.reassignOwner('run-d2a', 'parent-1', 'owner-d'), { ownerId: 'owner-d', ownerGeneration: 2 });
  const newParent = new RetirementOwnerNode('owner-d');
  const pending = hub.getPendingParentReportOps('owner-d');
  assert.equal(pending.length, 2);
  const op1 = pending.find((o) => o.childId === 'child-1')!;
  assert.equal(failReason(hub.processParentChildReport({ operationId: op1.operationId, parentRunId: 'run-d2a', parentOwnerId: 'owner-a', parentOwnerGeneration: 1, childId: op1.childId, archiveRevision: op1.archiveRevision, archiveDigest: op1.archiveDigest, report: op1.report })), 'stale-owner-generation');

  // Process with dropped reply, then replay -> exactly one mark & source-attributed report per archive revision.
  newParent.reconcile(hub, { dropParentReportReply: true });
  const rep = hub.processParentChildReport({ operationId: op1.operationId, parentRunId: 'run-d2a', parentOwnerId: 'owner-d', parentOwnerGeneration: 2, childId: op1.childId, archiveRevision: op1.archiveRevision, archiveDigest: op1.archiveDigest, report: op1.report });
  assert.equal(rep.ok && rep.replayed, true);

  const pRec = hub.getParentRecord('run-d2a');
  assert.equal(pRec.retiredChildMarks.size, 2);
  assert.equal(pRec.childReports.length, 2);
  const c1Rep = pRec.childReports.find((r) => r.childId === 'child-1')!;
  assert.deepEqual(c1Rep.report, emptyReport);
  assert.equal(c1Rep.sourceAttribution.ownerId, 'owner-b');
});

test('remote evidence durability: second device inspects archives while workers are offline, denies revoked access, and blocks corrupt or missing evidence', () => {
  const { archiveStore, hub, parentOwner, child1Owner, child2Owner, confirmedMerge } = makeFixture();
  hub.recordConfirmedMerge(confirmedMerge);
  child1Owner.reconcile(hub);
  child2Owner.reconcile(hub);

  archiveStore.corruptEvidence('ev-child-2');
  const dryCorrupt = child2Owner.runDryRun(hub, 'run-d2a', 'child-2');
  if (!dryCorrupt.ok) assert.fail('dryCorrupt');
  assert.equal(dryCorrupt.plan.blockers[0]?.code, 'corrupt-evidence');
  assert.equal(failReason(hub.recordDecision({ requestId: 'bad-c2', interface: 'browser', actor: OP, runId: 'run-d2a', taskId: 'child-2', dryRunPlanId: dryCorrupt.plan.dryRunPlanId, planRevision: dryCorrupt.plan.planRevision, choice: 'retire' })), 'blockers-present:corrupt-evidence');

  const dry1 = child1Owner.runDryRun(hub, 'run-d2a', 'child-1');
  if (!dry1.ok) assert.fail('dry1');
  assert.equal(hub.recordDecision({ requestId: 'ok-c1', interface: 'cli', actor: OP, runId: 'run-d2a', taskId: 'child-1', dryRunPlanId: dry1.plan.dryRunPlanId, planRevision: dry1.plan.planRevision, choice: 'retire' }).ok, true);
  const ret1 = child1Owner.executeApprovedRetirement(hub, 'run-d2a', 'child-1', summaryReport('c1'));
  if (!ret1.ok) assert.fail('ret1');

  parentOwner.setOnline(hub, false);
  child1Owner.setOnline(hub, false);
  child2Owner.setOnline(hub, false);

  const read = archiveStore.inspectFromSecondDevice('reader-device-2', 'child-1', ret1.archiveRevision);
  assert.equal(read.ok && read.manifest.archiveDigest === ret1.archiveDigest && read.manifest.terminalOutcome === 'completed', true);
  archiveStore.revokeReaderAccess('reader-device-2');
  assert.equal(failReason(archiveStore.inspectFromSecondDevice('reader-device-2', 'child-1', ret1.archiveRevision)), 'access-revoked');
  archiveStore.grantReaderAccess('reader-device-2');
  archiveStore.corruptEvidence('ev-child-1');
  assert.equal(failReason(archiveStore.inspectFromSecondDevice('reader-device-2', 'child-1', ret1.archiveRevision)), 'corrupt-evidence');
  archiveStore.deleteEvidence('ev-child-1');
  assert.equal(failReason(archiveStore.inspectFromSecondDevice('reader-device-2', 'child-1', ret1.archiveRevision)), 'missing-evidence');
});

test('recovery edge cases: ownership transfer invalidates prior approval, mid-crash worktree drift blocks deletion, and Keep works on dirty done task', () => {
  const { repo, hub, child1Owner, child2Owner, confirmedMerge } = makeFixture();
  hub.recordConfirmedMerge(confirmedMerge);
  child1Owner.reconcile(hub);
  child2Owner.reconcile(hub);

  const dry1 = child1Owner.runDryRun(hub, 'run-d2a', 'child-1');
  if (!dry1.ok) assert.fail('dry1');
  assert.equal(hub.recordDecision({ requestId: 'c1-d', interface: 'cli', actor: OP, runId: 'run-d2a', taskId: 'child-1', dryRunPlanId: dry1.plan.dryRunPlanId, planRevision: dry1.plan.planRevision, choice: 'retire' }).ok, true);
  assert.equal(failReason(hub.recordDecision({ requestId: 'c1-d', interface: 'cli', actor: OP, runId: 'run-d2a', taskId: 'child-1', dryRunPlanId: dry1.plan.dryRunPlanId, planRevision: dry1.plan.planRevision, choice: 'keep' })), 'idempotency-conflict');

  hub.reassignOwner('run-d2a', 'child-1', 'owner-d');
  const ownerD = new RetirementOwnerNode('owner-d');
  assert.equal(failReason(ownerD.executeApprovedRetirement(hub, 'run-d2a', 'child-1', summaryReport('c1'))), 'missing-operator-decision');

  const dry1Fresh = ownerD.runDryRun(hub, 'run-d2a', 'child-1');
  if (!dry1Fresh.ok) assert.fail('dry1Fresh');
  assert.equal(hub.recordDecision({ requestId: 'c1-d2', interface: 'browser', actor: OP, runId: 'run-d2a', taskId: 'child-1', dryRunPlanId: dry1Fresh.plan.dryRunPlanId, planRevision: dry1Fresh.plan.planRevision, choice: 'retire' }).ok, true);
  assert.equal(ownerD.executeApprovedRetirement(hub, 'run-d2a', 'child-1', summaryReport('c1'), { failAfterStep: 'archive-evidence' }).status, 'interrupted');

  repo.getWorktree('/synthetic/wt/child-1')!.dirty = true;
  const blocked = ownerD.reconcile(hub);
  assert.equal(failReason(blocked.resumedRetirements[0]), 'dirty-worktree');
  assert.equal(repo.branchDeleteCount, 0);

  // A new approval cannot authorise the interrupted operation from an older plan.
  repo.getWorktree('/synthetic/wt/child-1')!.dirty = false;
  const newer = ownerD.runDryRun(hub, 'run-d2a', 'child-1');
  assert.ok(newer.ok);
  assert.ok(hub.recordDecision({
    requestId: 'c1-d3', interface: 'browser', actor: OP, runId: 'run-d2a', taskId: 'child-1',
    dryRunPlanId: newer.plan.dryRunPlanId, planRevision: newer.plan.planRevision, choice: 'retire',
  }).ok);
  assert.equal(failReason(ownerD.reconcile(hub).resumedRetirements[0]), 'stale-dry-run-plan');
  assert.equal(repo.worktreeRemoveCount, 0);
  assert.equal(repo.branchDeleteCount, 0);

  repo.getWorktree('/synthetic/wt/child-2')!.dirty = true;
  const dry2 = child2Owner.runDryRun(hub, 'run-d2a', 'child-2');
  if (!dry2.ok) assert.fail('dry2');
  assert.equal(failReason(hub.recordDecision({ requestId: 'c2-ret', interface: 'cli', actor: OP, runId: 'run-d2a', taskId: 'child-2', dryRunPlanId: dry2.plan.dryRunPlanId, planRevision: dry2.plan.planRevision, choice: 'retire' })), 'blockers-present:dirty-worktree');
  assert.equal(hub.recordDecision({ requestId: 'c2-keep', interface: 'cli', actor: OP, runId: 'run-d2a', taskId: 'child-2', dryRunPlanId: dry2.plan.dryRunPlanId, planRevision: dry2.plan.planRevision, choice: 'keep' }).ok, true);
  assert.equal(hub.getTaskSnapshot('run-d2a', 'child-2').cleanupState, 'kept');
  assert.equal(repo.getBranchTip('refs/heads/feat/child-2'), CHILD2_SHA);
});

for (const step of ['archive-evidence', 'remove-worktree', 'delete-branch', 'lost-ack'] as const) {
  test(`reopening the owner after ${step} resumes only unfinished retirement steps`, t => {
    const dir = mkdtempSync(join(tmpdir(), 'retirement-'));
    const file = join(dir, 'owner.sqlite');
    let db = new DatabaseSync(file);
    t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
    function reopen() {
      db.close();
      db = new DatabaseSync(file);
      return new RetirementOwnerNode('owner-b', undefined, db);
    }
    const { repo, hub, child1Owner, confirmedMerge } = makeFixture(db);
    hub.recordConfirmedMerge(confirmedMerge);
    child1Owner.reconcile(hub);
    const dry = child1Owner.runDryRun(hub, 'run-d2a', 'child-1');
    if (!dry.ok) assert.fail('expected a dry run');
    assert.ok(hub.recordDecision({
      requestId: 'approve', interface: 'browser', actor: OP, runId: 'run-d2a', taskId: 'child-1',
      dryRunPlanId: dry.plan.dryRunPlanId, planRevision: dry.plan.planRevision, choice: 'retire',
    }).ok);
    const result = child1Owner.executeApprovedRetirement(
      hub, 'run-d2a', 'child-1', summaryReport('child-1'),
      step === 'lost-ack' ? { dropHubAckReply: true } : { failAfterStep: step },
    );
    assert.equal(result.status, step === 'lost-ack' ? 'ack-reply-lost' : 'interrupted');
    assert.ok(result.operationId);
    const owner = reopen();
    const journal = owner.getJournal(result.operationId);
    assert.ok(journal?.archived);
    assert.equal(journal.worktreeRemoved, step !== 'archive-evidence');
    assert.equal(journal.branchDeleted, step === 'delete-branch' || step === 'lost-ack');
    assert.equal(journal.hubAcknowledged, false);
    assert.equal(repo.worktreeRemoveCount, Number(journal.worktreeRemoved));
    assert.equal(repo.branchDeleteCount, Number(journal.branchDeleted));
    assert.deepEqual(owner.reconcile(hub).resumedRetirements, [{
      ok: true, status: 'retired', operationId: result.operationId, ...journal.archived, replayed: step === 'lost-ack',
    }]);
    const finished = reopen();
    assert.equal(finished.getJournal(result.operationId)?.hubAcknowledged, true);
    assert.deepEqual(finished.reconcile(hub).resumedRetirements, []);
    assert.equal(hub.getTaskSnapshot('run-d2a', 'child-1').cleanupState, 'retired');
    assert.equal(repo.worktreeRemoveCount, 1);
    assert.equal(repo.branchDeleteCount, 1);
  });
}
