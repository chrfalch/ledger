import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { verifyChildInclusion, type InclusionFailure, type InclusionRequest } from './inclusion.js';

const env = { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
const CHILD = 'refs/heads/feat/child';
const RECOVERY = 'refs/ledger/recovery/r1/integration-head';
const INTEGRATION = 'refs/heads/ledger/r1';

// A squash-merged run whose integration branch has already been deleted.
function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-inclusion-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, 'repo');
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=Fixture',
    '-c', 'user.email=f@example.invalid', '-c', 'core.hooksPath=/dev/null', ...args], {
    env, encoding: 'utf8', stdio: 'pipe',
  }).trim();
  const commit = (message: string, ...parents: string[]) =>
    git('commit-tree', git('write-tree'), ...parents.flatMap((p) => ['-p', p]), '-m', message);

  git('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'tracked.txt'), 'base\n');
  git('add', 'tracked.txt');
  git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  const landed = commit('child', base);
  const head = commit('sibling', landed);
  const squash = commit('squash', base);
  git('update-ref', CHILD, landed);
  git('update-ref', INTEGRATION, head);
  git('update-ref', RECOVERY, head);
  git('update-ref', 'refs/heads/main', squash);
  git('update-ref', '-d', INTEGRATION);

  const request: InclusionRequest = {
    repo, childRef: CHILD,
    proof: { childId: 'child-1', landedSha: landed, reviewedIntegrationHeadSha: head, recoveryRef: RECOVERY },
    merge: { reviewedIntegrationHeadSha: head, mergeCommitSha: squash, method: 'squash', destinationBranch: 'refs/heads/main' },
  };
  const withProof = (proof: Partial<InclusionRequest['proof']>): InclusionRequest =>
    ({ ...request, proof: { ...request.proof, ...proof } });
  const withMerge = (merge: Partial<InclusionRequest['merge']>): InclusionRequest =>
    ({ ...request, merge: { ...request.merge, ...merge } });
  return { dir, repo, git, commit, base, landed, head, squash, request, withProof, withMerge };
}

function refused(request: InclusionRequest, reason: InclusionFailure) {
  assert.deepEqual(verifyChildInclusion(request), { ok: false, reason });
}

// Every path, including .git, with its bytes and modification time.
function snapshot(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort().map((name) => {
    const path = join(dir, name);
    const stat = lstatSync(path);
    return `${name} ${stat.mtimeMs} ${stat.isFile() ? readFileSync(path).toString('base64') : ''}`;
  });
}

test('proves a squashed child after integration branch deletion without touching dirty files', (t) => {
  const f = setup(t);
  writeFileSync(join(f.repo, 'tracked.txt'), 'staged\n');
  f.git('add', 'tracked.txt');
  writeFileSync(join(f.repo, 'tracked.txt'), 'unstaged\n');
  writeFileSync(join(f.repo, 'untracked.txt'), 'keep me\n');
  assert.throws(() => f.git('merge-base', '--is-ancestor', f.landed, 'refs/heads/main'));
  const before = snapshot(f.repo);

  assert.deepEqual(verifyChildInclusion(f.request), { ok: true, destinationTipSha: f.squash });
  refused(f.withProof({ recoveryRef: 'refs/ledger/recovery/r1/absent' }), 'recovery-ref-missing');
  assert.deepEqual(snapshot(f.repo), before);
});

test('accepts an advanced destination and a merge commit whose parent is the reviewed head', (t) => {
  const f = setup(t);
  const later = f.commit('later', f.squash);
  f.git('update-ref', 'refs/heads/main', later);
  assert.deepEqual(verifyChildInclusion(f.request), { ok: true, destinationTipSha: later });

  const merged = f.commit('merge', later, f.head);
  f.git('update-ref', 'refs/heads/main', merged);
  assert.equal(verifyChildInclusion(f.withMerge({ method: 'merge', mergeCommitSha: merged })).ok, true);
  // Containing the head further back is not a merge of that exact head.
  const newer = f.commit('unreviewed', f.head);
  const other = f.commit('merge newer', merged, newer);
  f.git('update-ref', 'refs/heads/main', other);
  refused(f.withMerge({ method: 'merge', mergeCommitSha: other }), 'merge-not-proven');
});

test('refuses missing or mismatched refs, commits, ancestry and merge records', (t) => {
  const f = setup(t);
  const absent = '1'.repeat(40);
  const stray = f.commit('stray', f.base);

  refused(f.withProof({ landedSha: f.landed.slice(0, 12) }), 'invalid-input');
  refused(f.withProof({ recoveryRef: CHILD }), 'invalid-input');
  refused({ ...f.request, childRef: 'refs/heads/main' }, 'invalid-input');
  refused(f.withMerge({ reviewedIntegrationHeadSha: stray }), 'merge-head-mismatch');
  refused({ ...f.request, repo: join(f.dir, 'absent') }, 'invalid-repository');
  mkdirSync(join(f.repo, 'sub'));
  refused({ ...f.request, repo: join(f.repo, 'sub') }, 'invalid-repository');

  refused({ ...f.request, childRef: 'refs/heads/feat/absent' }, 'child-ref-missing');
  refused({ ...f.request, childRef: 'refs/heads/feat/Child' }, 'child-ref-missing');
  refused(f.withMerge({ destinationBranch: 'refs/heads/release' }), 'destination-ref-missing');
  refused(f.withMerge({ mergeCommitSha: absent }), 'commit-missing');
  refused(f.withMerge({ mergeCommitSha: stray }), 'merge-not-proven');
  refused(f.withMerge({ mergeCommitSha: f.base }), 'merge-not-proven');

  f.git('update-ref', CHILD, stray);
  refused(f.request, 'child-tip-mismatch');
  refused(f.withProof({ landedSha: stray }), 'child-not-included');
  f.git('update-ref', CHILD, f.landed);

  f.git('update-ref', RECOVERY, stray);
  refused(f.request, 'recovery-ref-mismatch');
  f.git('tag', '-a', '-m', 'annotated', 'reviewed', f.head);
  f.git('update-ref', RECOVERY, f.git('rev-parse', 'refs/tags/reviewed'));
  refused(f.request, 'recovery-ref-mismatch');
  // A symbolic ref would disappear with its target, so it retains nothing.
  f.git('update-ref', INTEGRATION, f.head);
  f.git('symbolic-ref', RECOVERY, INTEGRATION);
  refused(f.request, 'recovery-ref-missing');
});

test('replacement refs and grafts cannot invent inclusion, and shallow history is refused', (t) => {
  const f = setup(t);
  const stray = f.commit('stray', f.base);
  f.git('update-ref', CHILD, stray);
  const request = f.withProof({ landedSha: stray });
  refused(request, 'child-not-included');

  f.git('replace', '--graft', f.head, stray);
  f.git('merge-base', '--is-ancestor', stray, f.head);
  refused(request, 'child-not-included');
  f.git('replace', '-d', f.head);

  mkdirSync(join(f.repo, '.git', 'info'), { recursive: true });
  writeFileSync(join(f.repo, '.git', 'info', 'grafts'), `${f.head} ${stray}\n`);
  f.git('merge-base', '--is-ancestor', stray, f.head);
  refused(request, 'child-not-included');

  writeFileSync(join(f.repo, '.git', 'shallow'), `${f.base}\n`);
  refused(request, 'shallow-repository');
});

test('refuses when a ref moves during the check or ancestry cannot be read', (t) => {
  const f = setup(t);
  const moved = f.commit('moved', f.landed);
  const real = execFileSync('/usr/bin/which', ['git'], { encoding: 'utf8' }).trim();
  const bin = join(f.dir, 'bin');
  mkdirSync(bin);
  const path = process.env.PATH;
  t.after(() => { process.env.PATH = path; });
  // Stand in for a concurrent writer or a failing Git, on this process's PATH only.
  const onAncestry = (action: string) => {
    writeFileSync(join(bin, 'git'),
      `#!/bin/sh\ncase " $* " in *" merge-base "*) ${action} ;; esac\nexec '${real}' "$@"\n`);
    chmodSync(join(bin, 'git'), 0o755);
    process.env.PATH = bin + delimiter + path;
  };

  onAncestry('exit 128');
  refused(f.request, 'git-uncertain');
  onAncestry(`'${real}' -C '${f.repo}' update-ref ${CHILD} ${moved}`);
  refused(f.request, 'refs-changed');
});

async function retirementFixture(t: TestContext) {
  const { repo: path, git, request, landed, head } = setup(t);
  const { RetirementHub, SyntheticArchiveStore, SyntheticGitRepo } = await import('./retirement.js');
  const repo = new SyntheticGitRepo('fixture');
  const archiveStore = new SyntheticArchiveStore();
  const hub = new RetirementHub({ repo, archiveStore, mirror: { id: 'fixture', path } });
  repo.setBranch(CHILD, landed);
  repo.pinRecoveryRef(RECOVERY, head, [landed]);
  repo.registerWorktree({ path: '/fixture/child', branchRef: CHILD, dirty: false });
  const runId = 'r1', ownerId = 'worker', taskId = request.proof.childId;
  function task(id: string, branchRef: string, worktreePath: string) {
    const evidence = archiveStore.putEvidence({ artifactId: id, runId, taskId: id, combinedDiff: '+reviewed', testSummary: 'passed' });
    return { taskId: id, branchRef, worktreePath, ownerId,
      evidenceArtifactId: id, expectedEvidenceDigest: evidence.digest };
  }
  const destination = { runId, destinationRepo: 'fixture', destinationBranch: request.merge.destinationBranch };
  hub.registerRun({ ...destination, parent: { ...task('parent', INTEGRATION, '/fixture/parent'), role: 'parent' },
    children: [{ ...task(taskId, CHILD, '/fixture/child'), role: 'child', landedSha: landed }] });
  hub.recordInclusionProof(runId, request.proof);
  hub.recordConfirmedMerge({ ...destination, ...request.merge, deliveryRevision: 1,
    integrationRef: INTEGRATION, protectedMergeEnabled: false });
  assert.ok(hub.acknowledgeChildCompletion({ runId, childId: taskId, ownerId, ownerGeneration: 1 }).ok);
  const dry = () => hub.runDryRun({ runId, ownerId, taskId, ownerGeneration: 1 });
  return { hub, repo, git, path, landed, head, runId, taskId, dry, request };
}

test('retirement dry run checks the actual retained ref again after owner reconciliation', async t => {
  const { dry, git, landed } = await retirementFixture(t);
  const before = dry();
  assert.ok(before.ok && before.plan.inclusionVerified && before.plan.eligibleForRetire);
  git('update-ref', '-d', RECOVERY);
  const after = dry();
  assert.ok(after.ok && !after.plan.inclusionVerified && !after.plan.eligibleForRetire);
  assert.equal(git('rev-parse', CHILD), landed);
});

test('reviewed Git proof is pinned at consent and checked again after owner restart before parent archival', async t => {
  const { RetirementOwnerNode } = await import('./retirement.js');
  const { hub, repo, git, path, landed, head, runId, taskId, dry, request } = await retirementFixture(t);
  const actor = { kind: 'operator' as const, id: 'alice', grantId: 'grant' };
  hub.grantOperatorAuthority(actor.grantId, actor.id);
  const proposal = dry();
  assert.ok(proposal.ok && proposal.plan.eligibleForRetire);
  const consent = { runId, taskId, actor, requestId: 'approval', interface: 'cli' as const, choice: 'retire' as const,
    dryRunPlanId: proposal.plan.dryRunPlanId, planRevision: proposal.plan.planRevision };
  git('update-ref', RECOVERY, landed);
  assert.deepEqual(hub.recordDecision(consent), { ok: false, reason: 'blockers-present:inclusion-head-mismatch' });
  git('update-ref', RECOVERY, head);
  assert.ok(hub.recordDecision(consent).ok);

  const file = join(path, '..', 'owner.sqlite');
  let db = new DatabaseSync(file);
  t.after(() => db.close());
  const restart = () => {
    db.close();
    db = new DatabaseSync(file);
    return new RetirementOwnerNode('worker', undefined, db);
  };
  const report = { kind: 'empty' as const, explicitEmpty: true as const, reason: 'No additional notes' };
  const result = new RetirementOwnerNode('worker', undefined, db)
    .executeApprovedRetirement(hub, runId, taskId, report, { failAfterStep: 'archive-evidence' });
  assert.equal(result.status, 'interrupted');
  git('update-ref', RECOVERY, landed);
  assert.equal(restart().reconcile(hub).resumedRetirements[0]?.status, 'blocked');
  git('update-ref', RECOVERY, head);
  const replacement = RECOVERY + '-other';
  git('update-ref', replacement, head);
  repo.pinRecoveryRef(replacement, head, [landed]);
  hub.recordInclusionProof(runId, { ...request.proof, recoveryRef: replacement });
  const stale = restart().reconcile(hub).resumedRetirements[0];
  assert.ok(stale && !stale.ok && stale.reason === 'stale-approval-requires-new-dry-run');
  assert.equal(repo.worktreeRemoveCount, 0);
  assert.equal(repo.branchDeleteCount, 0);

  hub.recordInclusionProof(runId, request.proof);
  // A separate parent owner processes reports, even when the child has already acknowledged cleanup.
  hub.reassignOwner(runId, 'parent', 'supervisor');
  repo.setBranch(INTEGRATION, head);
  const retried = restart().reconcile(hub).resumedRetirements[0];
  assert.ok(retried?.ok && retried.archiveRevision === 1);
  assert.equal(hub.getRunStatus(runId).parentEligibleForRetirement, false);
  const op = hub.getPendingParentReportOps('supervisor')[0]!;
  const forged = hub.processParentChildReport({ operationId: op.operationId, parentRunId: runId,
    parentOwnerId: 'supervisor', parentOwnerGeneration: op.ownerGeneration, childId: taskId,
    archiveRevision: op.archiveRevision, archiveDigest: op.archiveDigest, report: { ...report, reason: 'changed' } });
  assert.deepEqual(forged, { ok: false, reason: 'archive-manifest-mismatch' });
  assert.equal(hub.getRunStatus(runId).parentEligibleForRetirement, false);
  const parent = new RetirementOwnerNode('supervisor');
  assert.equal(parent.reconcile(hub).processedReports.length, 1);
  assert.equal(restart().reconcile(hub).resumedRetirements.length, 0);
  assert.equal(hub.getParentRecord(runId).childReports.length, 1);
  const plan = parent.runDryRun(hub, runId, 'parent');
  assert.ok(plan.ok && plan.plan.eligibleForRetire);
  assert.ok(hub.recordDecision({ ...consent, taskId: 'parent', requestId: 'parent-approval',
    dryRunPlanId: plan.plan.dryRunPlanId, planRevision: plan.plan.planRevision }).ok);
  assert.ok(parent.executeApprovedRetirement(hub, runId, 'parent', report).ok);
  assert.equal(hub.getRunStatus(runId).phase, 'retired');
  assert.equal(git('rev-parse', CHILD), landed);
  assert.equal(git('rev-parse', RECOVERY), head);
});
