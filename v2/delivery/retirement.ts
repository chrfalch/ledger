// @ref LLP 0009#retiring-a-squashed-child-branch
// @ref LLP 0009#finishing-a-single-pr-run-across-machines
// @ref LLP 0009#evidence-from-remote-workers
// @ref LLP 0011#work-breakdown

import { verifyChildInclusion } from './inclusion.js';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export type TaskRole = 'child' | 'parent';
export type RetirementChoice = 'retire' | 'keep';
export type CallerInterface = 'cli' | 'hook' | 'browser' | 'worker';
export type ActorKind = 'operator' | 'parent' | 'worker';

export type BlockerCode =
  | 'completion-not-acknowledged' | 'missing-confirmed-merge' | 'merge-head-mismatch'
  | 'destination-mismatch' | 'missing-inclusion-proof' | 'inclusion-head-mismatch'
  | 'branch-missing' | 'branch-tip-changed' | 'dirty-worktree' | 'other-worktree-active'
  | 'missing-evidence' | 'corrupt-evidence' | 'child-cleanup-pending' | 'child-report-unverified';

export type Blocker = Readonly<{ code: BlockerCode; detail: string }>;

export type ConfirmedMerge = Readonly<{
  runId: string; deliveryRevision: number; destinationRepo: string; destinationBranch: string;
  reviewedIntegrationHeadSha: string; mergeCommitSha: string; method: 'squash' | 'merge' | 'rebase';
  integrationRef: string; protectedMergeEnabled: false;
}>;

export type InclusionProof = Readonly<{
  childId: string; landedSha: string; reviewedIntegrationHeadSha: string; recoveryRef: string;
}>;

export type SyntheticWorktree = { path: string; branchRef: string; dirty: boolean; otherActiveWorktrees: number };

export type ArchiveReport =
  | Readonly<{ kind: 'summary'; summary: string; diffDigest: string; testSummary: string }>
  | Readonly<{ kind: 'empty'; explicitEmpty: true; reason: string }>;

export type EvidenceArtifact = Readonly<{
  artifactId: string; runId: string; taskId: string; combinedDiff: string; testSummary: string; digest: string;
}>;

export type SourceAttribution = Readonly<{
  taskId: string; ownerId: string; ownerGeneration: number; operationId: string;
}>;

export type ArchiveManifest = Readonly<{
  runId: string; taskId: string; role: TaskRole; ownerId: string;
  archiveRevision: number; archiveDigest: string; evidenceArtifactId: string; evidenceDigest: string;
  landedSha: string | null; reviewedIntegrationHeadSha: string; mergeCommitSha: string;
  terminalOutcome: 'completed'; report: ArchiveReport; sourceAttribution: SourceAttribution; archivedAtMs: number;
}>;

export type DryRunPlan = Readonly<{
  dryRunPlanId: string; runId: string; taskId: string; role: TaskRole; planRevision: number;
  ownerId: string; ownerGeneration: number; branchRef: string; expectedBranchTip: string | null;
  worktreePath: string; evidenceArtifactId: string; evidenceDigest: string;
  inclusionDigest: string; inclusionVerified: boolean; blockers: readonly Blocker[]; eligibleForRetire: boolean; createdAtMs: number;
}>;

export type DecisionActor = Readonly<{ kind: ActorKind; id: string; grantId?: string }>;

export type DecisionRequest = Readonly<{
  requestId: string; interface: CallerInterface; actor: DecisionActor;
  runId: string; taskId: string; dryRunPlanId: string; planRevision: number;
  choice: RetirementChoice; mergeConsentOnly?: boolean; force?: boolean;
}>;

export type BatchDecisionItem = Readonly<{
  taskId: string; dryRunPlanId: string; planRevision: number; choice: RetirementChoice;
}>;

export type BatchDecisionRequest = Readonly<{
  requestId: string; interface: CallerInterface; actor: DecisionActor; runId: string;
  items: readonly BatchDecisionItem[]; mergeConsentOnly?: boolean; force?: boolean;
}>;

export type RecordedDecision = Readonly<{
  requestId: string; runId: string; taskId: string; dryRunPlanId: string; planRevision: number;
  choice: RetirementChoice; operatorId: string; operatorGrantId: string; interface: CallerInterface;
  ownerId: string; ownerGeneration: number; expectedBranchTip: string | null; evidenceDigest: string; decidedAtMs: number;
}>;

export type CompletionOperation = {
  readonly operationId: string; readonly runId: string; readonly childId: string;
  ownerId: string; ownerGeneration: number; status: 'pending' | 'acknowledged'; acknowledgedAtMs: number | null;
};

export type ParentReportOperation = {
  readonly operationId: string; readonly parentRunId: string; readonly childId: string;
  readonly archiveRevision: number; readonly archiveDigest: string;
  readonly report: ArchiveReport; readonly sourceAttribution: SourceAttribution;
  ownerId: string; ownerGeneration: number; status: 'pending' | 'processed'; processedAtMs: number | null;
};

export type RetiredChildMark = Readonly<{
  childId: string; archiveRevision: number; archiveDigest: string;
  ownerId: string; processedOperationId: string; markedAtMs: number;
}>;

export type ParentChildReportEntry = Readonly<{
  childId: string; archiveRevision: number; archiveDigest: string;
  report: ArchiveReport; sourceAttribution: SourceAttribution; recordedAtMs: number;
}>;

export type ChildRetirementAckRequest = Readonly<{
  operationId: string; runId: string; taskId: string; ownerId: string; ownerGeneration: number;
  planRevision: number; archiveRevision: number; archiveDigest: string; report: ArchiveReport; cleanupOutcome: 'retired';
}>;

export type RetirementAckReceipt =
  | Readonly<{ ok: true; operationId: string; taskId: string; archiveRevision: number; archiveDigest: string; parentReportOperationId: string | null; replayed: boolean }>
  | Readonly<{ ok: false; reason: string }>;

export type ProcessParentReportRequest = Readonly<{
  operationId: string; parentRunId: string; parentOwnerId: string; parentOwnerGeneration: number;
  childId: string; archiveRevision: number; archiveDigest: string; report: ArchiveReport;
}>;

export type ProcessParentReportReceipt =
  | Readonly<{ ok: true; operationId: string; childId: string; archiveRevision: number; archiveDigest: string; replayed: boolean }>
  | Readonly<{ ok: false; reason: string }>;

export type RunTaskSpec = Readonly<{
  taskId: string; role: TaskRole; ownerId: string; branchRef: string; worktreePath: string;
  landedSha?: string; evidenceArtifactId: string; expectedEvidenceDigest: string;
}>;

export type RunRegistration = Readonly<{
  runId: string; destinationRepo: string; destinationBranch: string;
  parent: RunTaskSpec & Readonly<{ role: 'parent' }>;
  children: readonly (RunTaskSpec & Readonly<{ role: 'child'; landedSha: string }>)[];
}>;

export type LocalEffectJournal = {
  readonly operationId: string; readonly runId: string; readonly taskId: string;
  readonly ownerId: string; readonly ownerGeneration: number; readonly planRevision: number;
  readonly branchRef: string; readonly expectedBranchTip: string; readonly worktreePath: string; readonly report: ArchiveReport;
  archived: { archiveRevision: number; archiveDigest: string } | null;
  worktreeRemoved: boolean; branchDeleted: boolean; hubAcknowledged: boolean;
};

export type ExecutionFaults = Readonly<{
  failAfterStep?: 'archive-evidence' | 'remove-worktree' | 'delete-branch';
  dropHubAckReply?: boolean;
}>;

export type ExecutionStepResult =
  | Readonly<{ ok: true; status: 'retired'; operationId: string; archiveRevision: number; archiveDigest: string; replayed: boolean }>
  | Readonly<{ ok: false; status: 'offline' | 'interrupted' | 'ack-reply-lost' | 'blocked'; reason: string; operationId?: string }>;

export function sha256Hex(value: unknown): string {
  return createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
}

export function validateArchiveReport(report: ArchiveReport): { ok: true } | { ok: false; reason: string } {
  if (report.kind === 'empty') {
    return report.explicitEmpty === true && report.reason.trim().length > 0
      ? { ok: true } : { ok: false, reason: 'empty-report-requires-explicit-marker' };
  }
  return report.summary.trim().length > 0 ? { ok: true } : { ok: false, reason: 'empty-report-requires-explicit-marker' };
}

// Disposable in-memory Git model: zero real filesystem deletions, commits or subprocesses.
export class SyntheticGitRepo {
  readonly branches = new Map<string, string>();
  readonly recoveryRefs = new Map<string, string>();
  readonly retainedAncestry = new Map<string, Set<string>>();
  readonly worktrees = new Map<string, SyntheticWorktree>();
  branchDeleteCount = 0;
  worktreeRemoveCount = 0;

  constructor(readonly repoId: string) {}
  setBranch(ref: string, sha: string) { this.branches.set(ref, sha); }
  getBranchTip(ref: string) { return this.branches.get(ref) ?? null; }
  deleteIntegrationRef(ref: string) { return this.branches.delete(ref); }
  removeRecoveryRef(ref: string) { return this.recoveryRefs.delete(ref); }
  getWorktree(path: string) { return this.worktrees.get(path) ?? null; }

  pinRecoveryRef(recoveryRef: string, headSha: string, includedShas: readonly string[]) {
    this.recoveryRefs.set(recoveryRef, headSha);
    const set = this.retainedAncestry.get(headSha) ?? new Set<string>([headSha]);
    for (const sha of includedShas) set.add(sha);
    this.retainedAncestry.set(headSha, set);
  }

  registerWorktree(wt: Omit<SyntheticWorktree, 'otherActiveWorktrees'> & { otherActiveWorktrees?: number }) {
    this.worktrees.set(wt.path, { ...wt, otherActiveWorktrees: wt.otherActiveWorktrees ?? 0 });
  }

  verifyRetainedInclusion(sha: string, reviewedHeadSha: string, recoveryRef: string) {
    return this.recoveryRefs.get(recoveryRef) === reviewedHeadSha &&
      (this.retainedAncestry.get(reviewedHeadSha)?.has(sha) ?? false);
  }

  deleteBranchIfTipEquals(branchRef: string, expectedTip: string):
    | { ok: true; deleted: boolean } | { ok: false; reason: 'branch-tip-changed'; actualTip: string | null } {
    const current = this.branches.get(branchRef) ?? null;
    if (current === null) return { ok: true, deleted: false };
    if (current !== expectedTip) return { ok: false, reason: 'branch-tip-changed', actualTip: current };
    this.branches.delete(branchRef);
    this.branchDeleteCount += 1;
    return { ok: true, deleted: true };
  }

  removeWorktree(path: string) {
    if (!this.worktrees.delete(path)) return false;
    this.worktreeRemoveCount += 1;
    return true;
  }
}

// Disposable off-owner archive store readable by authorized second devices while workers are offline.
export class SyntheticArchiveStore {
  readonly #artifacts = new Map<string, { artifact: EvidenceArtifact; corrupted: boolean }>();
  readonly #manifests = new Map<string, ArchiveManifest>();
  readonly #readerGrants = new Set<string>();
  #nextRevision = 0;

  grantReaderAccess(grantId: string) { this.#readerGrants.add(grantId); }
  revokeReaderAccess(grantId: string) { this.#readerGrants.delete(grantId); }
  corruptEvidence(artifactId: string) { const e = this.#artifacts.get(artifactId); if (e) e.corrupted = true; }
  deleteEvidence(artifactId: string) { this.#artifacts.delete(artifactId); }
  getManifest(taskId: string, rev: number) { return this.#manifests.get(`${taskId}:${rev}`) ?? null; }

  putEvidence(input: Omit<EvidenceArtifact, 'digest'>): EvidenceArtifact {
    const digest = sha256Hex({ combinedDiff: input.combinedDiff, testSummary: input.testSummary });
    const artifact = Object.freeze({ ...input, digest });
    this.#artifacts.set(input.artifactId, { artifact, corrupted: false });
    return artifact;
  }

  verifyEvidence(artifactId: string, expectedDigest: string): 'ok' | 'missing' | 'corrupt' {
    const e = this.#artifacts.get(artifactId);
    if (!e) return 'missing';
    if (e.corrupted) return 'corrupt';
    const digest = sha256Hex({ combinedDiff: e.artifact.combinedDiff, testSummary: e.artifact.testSummary });
    return digest === expectedDigest && e.artifact.digest === expectedDigest ? 'ok' : 'corrupt';
  }

  writeArchive(input: Omit<ArchiveManifest, 'archiveRevision' | 'archiveDigest'>): ArchiveManifest {
    const archiveRevision = ++this.#nextRevision;
    const body = { ...input, archiveRevision, report: Object.freeze({ ...input.report }),
      sourceAttribution: Object.freeze({ ...input.sourceAttribution }) };
    const manifest = Object.freeze({ ...body, archiveDigest: sha256Hex(body) });
    this.#manifests.set(`${manifest.taskId}:${archiveRevision}`, manifest);
    return manifest;
  }

  inspectFromSecondDevice(readerGrantId: string, taskId: string, archiveRevision: number):
    | Readonly<{ ok: true; manifest: ArchiveManifest; evidence: EvidenceArtifact }>
    | Readonly<{ ok: false; reason: 'access-revoked' | 'missing-archive' | 'missing-evidence' | 'corrupt-evidence' }> {
    if (!this.#readerGrants.has(readerGrantId)) return { ok: false, reason: 'access-revoked' };
    const manifest = this.getManifest(taskId, archiveRevision);
    if (!manifest) return { ok: false, reason: 'missing-archive' };
    const check = this.verifyEvidence(manifest.evidenceArtifactId, manifest.evidenceDigest);
    if (check !== 'ok') return { ok: false, reason: check === 'missing' ? 'missing-evidence' : 'corrupt-evidence' };
    return { ok: true, manifest, evidence: this.#artifacts.get(manifest.evidenceArtifactId)!.artifact };
  }
}

type ManagedTask = {
  readonly taskId: string; readonly role: TaskRole; readonly branchRef: string; readonly worktreePath: string;
  readonly landedSha: string | null; readonly evidenceArtifactId: string; readonly expectedEvidenceDigest: string;
  ownerId: string; ownerGeneration: number; completionState: 'landed' | 'done'; cleanupState: 'pending' | 'retired' | 'kept';
  planRevision: number; latestDryRun: DryRunPlan | null; decision: RecordedDecision | null;
  archiveRevision: number | null; archiveDigest: string | null;
};

type ManagedRun = {
  readonly runId: string; readonly destinationRepo: string; readonly destinationBranch: string;
  readonly parentId: string; readonly childIds: readonly string[]; readonly tasks: Map<string, ManagedTask>;
  readonly inclusionProofs: Map<string, InclusionProof>; confirmedMerge: ConfirmedMerge | null;
  readonly completionOps: Map<string, CompletionOperation>; readonly parentReportOps: Map<string, ParentReportOperation>;
  readonly retiredChildMarks: Map<string, RetiredChildMark>; readonly parentChildReports: ParentChildReportEntry[];
  recoveryRefsReleased: boolean;
};

export class RetirementHub {
  readonly repo: SyntheticGitRepo;
  readonly archiveStore: SyntheticArchiveStore;
  readonly #runs = new Map<string, ManagedRun>();
  readonly #operatorGrants = new Map<string, { operatorId: string; active: boolean }>();
  readonly #decisionReceipts = new Map<string, { payloadDigest: string; decision: RecordedDecision }>();
  readonly #batchReceipts = new Map<string, { payloadDigest: string; decisions: readonly RecordedDecision[] }>();
  readonly #ackReceipts = new Map<string, { payloadDigest: string; receipt: Extract<RetirementAckReceipt, { ok: true }> }>();
  readonly #reportReceipts = new Map<string, { payloadDigest: string; receipt: Extract<ProcessParentReportReceipt, { ok: true }> }>();
  readonly #offlineOwners = new Set<string>();
  readonly #clockMs: () => number;

  // Optional local mirror of the named repository. Never used for mutations.
  readonly #mirror?: { readonly id: string; readonly path: string };
  constructor(opts: { readonly mirror?: { readonly id: string; readonly path: string }; readonly repo: SyntheticGitRepo; readonly archiveStore: SyntheticArchiveStore; readonly nowMs?: () => number }) {
    this.#mirror = opts.mirror && { ...opts.mirror };
    this.repo = opts.repo;
    this.archiveStore = opts.archiveStore;
    this.#clockMs = opts.nowMs ?? (() => 1_700_000_000_000);
  }

  grantOperatorAuthority(grantId: string, operatorId: string) { this.#operatorGrants.set(grantId, { operatorId, active: true }); }
  revokeOperatorAuthority(grantId: string) { const g = this.#operatorGrants.get(grantId); if (g) g.active = false; }
  setOwnerPresence(ownerId: string, online: boolean) { if (online) this.#offlineOwners.delete(ownerId); else this.#offlineOwners.add(ownerId); }
  isOperatorGrantActive(grantId: string, operatorId?: string) {
    const g = this.#operatorGrants.get(grantId);
    return Boolean(g?.active && (operatorId === undefined || g.operatorId === operatorId));
  }

  registerRun(reg: RunRegistration) {
    if (this.#runs.has(reg.runId)) throw new Error(`Run ${reg.runId} already exists`);
    const makeTask = (spec: RunTaskSpec): ManagedTask => ({
      ...spec, landedSha: spec.landedSha ?? null, ownerGeneration: 1, completionState: 'landed',
      cleanupState: 'pending', planRevision: 0, latestDryRun: null, decision: null, archiveRevision: null, archiveDigest: null,
    });
    const tasks = new Map<string, ManagedTask>([[reg.parent.taskId, makeTask(reg.parent)]]);
    for (const c of reg.children) tasks.set(c.taskId, makeTask(c));
    this.#runs.set(reg.runId, {
      runId: reg.runId, destinationRepo: reg.destinationRepo, destinationBranch: reg.destinationBranch,
      parentId: reg.parent.taskId, childIds: reg.children.map((c) => c.taskId), tasks,
      inclusionProofs: new Map(), confirmedMerge: null, completionOps: new Map(), parentReportOps: new Map(),
      retiredChildMarks: new Map(), parentChildReports: [], recoveryRefsReleased: false,
    });
  }

  recordInclusionProof(runId: string, proof: InclusionProof) { this.#requireRun(runId).inclusionProofs.set(proof.childId, Object.freeze({ ...proof })); }
  removeInclusionProof(runId: string, childId: string) { this.#requireRun(runId).inclusionProofs.delete(childId); }

  recordConfirmedMerge(merge: ConfirmedMerge): readonly CompletionOperation[] {
    if (merge.protectedMergeEnabled !== false) throw new Error('D2a rehearsal requires protected merges disabled');
    const run = this.#requireRun(merge.runId);
    run.confirmedMerge = Object.freeze({ ...merge });
    run.tasks.get(run.parentId)!.completionState = 'done';
    return run.childIds.map((childId) => {
      const child = run.tasks.get(childId)!;
      const opId = `complete:${run.runId}:${childId}`;
      const op = run.completionOps.get(opId) ?? {
        operationId: opId, runId: run.runId, childId, ownerId: child.ownerId,
        ownerGeneration: child.ownerGeneration, status: 'pending' as const, acknowledgedAtMs: null,
      };
      run.completionOps.set(opId, op);
      return { ...op };
    });
  }

  reassignOwner(runId: string, taskId: string, newOwnerId: string) {
    const run = this.#requireRun(runId);
    const task = this.#requireTask(run, taskId);
    task.ownerId = newOwnerId;
    task.ownerGeneration += 1;
    task.latestDryRun = null;
    if (task.cleanupState === 'pending') task.decision = null;
    for (const op of run.completionOps.values()) {
      if (op.childId === taskId && op.status === 'pending') { op.ownerId = newOwnerId; op.ownerGeneration = task.ownerGeneration; }
    }
    if (task.role === 'parent') {
      for (const op of run.parentReportOps.values()) {
        if (op.status === 'pending') { op.ownerId = newOwnerId; op.ownerGeneration = task.ownerGeneration; }
      }
    }
    return { ownerId: task.ownerId, ownerGeneration: task.ownerGeneration };
  }

  getPendingCompletionOps(ownerId: string): readonly CompletionOperation[] {
    return [...this.#runs.values()].flatMap((r) => [...r.completionOps.values()].filter((o) => o.ownerId === ownerId && o.status === 'pending').map((o) => ({ ...o })));
  }

  getPendingParentReportOps(ownerId: string): readonly ParentReportOperation[] {
    return [...this.#runs.values()].flatMap((r) => [...r.parentReportOps.values()].filter((o) => o.ownerId === ownerId && o.status === 'pending').map((o) => ({ ...o })));
  }

  acknowledgeChildCompletion(input: Readonly<{ runId: string; childId: string; ownerId: string; ownerGeneration: number }>):
    | { ok: true; replayed: boolean } | { ok: false; reason: string } {
    const run = this.#requireRun(input.runId);
    const child = this.#requireTask(run, input.childId);
    if (child.role !== 'child') return { ok: false, reason: 'not-a-child-task' };
    if (child.ownerId !== input.ownerId || child.ownerGeneration !== input.ownerGeneration) return { ok: false, reason: 'owner-mismatch' };
    const op = run.completionOps.get(`complete:${run.runId}:${child.taskId}`);
    if (!op) return { ok: false, reason: 'missing-completion-request' };
    if (op.status === 'acknowledged') return { ok: true, replayed: true };
    const blockers = this.#checkMergeAndInclusion(run, child);
    if (blockers.length > 0) return { ok: false, reason: blockers[0]!.code };
    op.status = 'acknowledged';
    op.acknowledgedAtMs = this.#clockMs();
    child.completionState = 'done';
    return { ok: true, replayed: false };
  }

  runDryRun(input: Readonly<{ runId: string; taskId: string; ownerId: string; ownerGeneration: number }>):
    | { ok: true; plan: DryRunPlan } | { ok: false; reason: string } {
    const run = this.#requireRun(input.runId);
    const task = this.#requireTask(run, input.taskId);
    if (task.ownerId !== input.ownerId || task.ownerGeneration !== input.ownerGeneration) return { ok: false, reason: 'owner-mismatch' };
    const blockers = this.#evaluateTaskBlockers(run, task);
    const inclusionCodes = new Set<BlockerCode>(['missing-confirmed-merge', 'merge-head-mismatch', 'destination-mismatch', 'missing-inclusion-proof', 'inclusion-head-mismatch', 'branch-tip-changed']);
    task.planRevision += 1;
    const plan: DryRunPlan = Object.freeze({
      dryRunPlanId: `dryrun:${run.runId}:${task.taskId}:r${task.planRevision}`,
      runId: run.runId, taskId: task.taskId, role: task.role, planRevision: task.planRevision,
      ownerId: task.ownerId, ownerGeneration: task.ownerGeneration, branchRef: task.branchRef,
      expectedBranchTip: this.repo.getBranchTip(task.branchRef), worktreePath: task.worktreePath,
      evidenceArtifactId: task.evidenceArtifactId, evidenceDigest: task.expectedEvidenceDigest,
      inclusionDigest: this.#inclusionDigest(run, task),
      inclusionVerified: !blockers.some((b) => inclusionCodes.has(b.code)),
      blockers: Object.freeze(blockers), eligibleForRetire: blockers.length === 0, createdAtMs: this.#clockMs(),
    });
    task.latestDryRun = plan;
    return { ok: true, plan };
  }

  // Shared consent handler across CLI, hook, browser and worker interfaces.
  recordDecision(req: DecisionRequest): { ok: true; decision: RecordedDecision; replayed: boolean } | { ok: false; reason: string } {
    const payloadDigest = sha256Hex({ ...req, mergeConsentOnly: req.mergeConsentOnly ?? false, force: req.force ?? false });
    const prev = this.#decisionReceipts.get(req.requestId);
    if (prev) return prev.payloadDigest === payloadDigest ? { ok: true, decision: prev.decision, replayed: true } : { ok: false, reason: 'idempotency-conflict' };
    const v = this.#validateSingleDecision(req);
    if (!v.ok) return v;
    const decision = this.#commitDecision(v.run, v.task, v.plan, req.choice, req.requestId, req.interface, req.actor.id, v.operatorGrantId);
    this.#decisionReceipts.set(req.requestId, { payloadDigest, decision });
    return { ok: true, decision, replayed: false };
  }

  recordBatchDecision(req: BatchDecisionRequest): { ok: true; decisions: readonly RecordedDecision[]; replayed: boolean } | { ok: false; reason: string } {
    const payloadDigest = sha256Hex({ ...req, mergeConsentOnly: req.mergeConsentOnly ?? false, force: req.force ?? false });
    const prev = this.#batchReceipts.get(req.requestId);
    if (prev) return prev.payloadDigest === payloadDigest ? { ok: true, decisions: prev.decisions, replayed: true } : { ok: false, reason: 'idempotency-conflict' };
    if (req.items.length === 0) return { ok: false, reason: 'empty-batch-decision' };
    const seen = new Set<string>();
    const validated: Array<{ run: ManagedRun; task: ManagedTask; plan: DryRunPlan; choice: RetirementChoice; operatorGrantId: string }> = [];
    for (const item of req.items) {
      if (seen.has(item.taskId)) return { ok: false, reason: 'duplicate-task-in-batch' };
      seen.add(item.taskId);
      const v = this.#validateSingleDecision({ ...item, requestId: `${req.requestId}:${item.taskId}`, interface: req.interface, actor: req.actor, runId: req.runId, mergeConsentOnly: req.mergeConsentOnly, force: req.force });
      if (!v.ok) return v;
      validated.push({ ...v, choice: item.choice });
    }
    const decisions = Object.freeze(validated.map((e) => this.#commitDecision(e.run, e.task, e.plan, e.choice, `${req.requestId}:${e.task.taskId}`, req.interface, req.actor.id, e.operatorGrantId)));
    this.#batchReceipts.set(req.requestId, { payloadDigest, decisions });
    return { ok: true, decisions, replayed: false };
  }

  verifyExecutionAuthorisation(input: Readonly<{ runId: string; taskId: string; ownerId: string; ownerGeneration: number }>):
    | { ok: true; decision: RecordedDecision; task: Pick<ManagedTask, 'taskId' | 'role' | 'branchRef' | 'worktreePath' | 'landedSha' | 'evidenceArtifactId' | 'expectedEvidenceDigest'>; confirmedMerge: ConfirmedMerge }
    | { ok: false; reason: string; blockers?: readonly Blocker[] } {
    const run = this.#requireRun(input.runId);
    const task = this.#requireTask(run, input.taskId);
    if (task.ownerId !== input.ownerId || task.ownerGeneration !== input.ownerGeneration) return { ok: false, reason: 'owner-mismatch' };
    if (task.cleanupState === 'kept') return { ok: false, reason: 'task-kept-by-operator' };
    if (task.cleanupState === 'retired') return { ok: false, reason: 'already-retired' };
    if (task.completionState !== 'done') return { ok: false, reason: 'completion-not-acknowledged' };
    const d = task.decision;
    if (!d) return { ok: false, reason: 'missing-operator-decision' };
    if (d.choice !== 'retire') return { ok: false, reason: 'task-kept-by-operator' };
    if (!this.isOperatorGrantActive(d.operatorGrantId, d.operatorId)) return { ok: false, reason: 'operator-grant-revoked' };
    if (!task.latestDryRun || task.latestDryRun.dryRunPlanId !== d.dryRunPlanId || task.latestDryRun.planRevision !== d.planRevision || d.ownerId !== task.ownerId || d.ownerGeneration !== task.ownerGeneration) {
      return { ok: false, reason: 'stale-approval-requires-new-dry-run' };
    }
    if (task.latestDryRun.inclusionDigest !== this.#inclusionDigest(run, task))
      return { ok: false, reason: 'stale-approval-requires-new-dry-run' };
    const blockers = this.#evaluateTaskBlockers(run, task, d.expectedBranchTip);
    if (blockers.length > 0) return { ok: false, reason: blockers[0]!.code, blockers };
    return {
      ok: true, decision: d, confirmedMerge: run.confirmedMerge!,
      task: { taskId: task.taskId, role: task.role, branchRef: task.branchRef, worktreePath: task.worktreePath, landedSha: task.landedSha, evidenceArtifactId: task.evidenceArtifactId, expectedEvidenceDigest: task.expectedEvidenceDigest },
    };
  }

  acknowledgeRetirement(req: ChildRetirementAckRequest): RetirementAckReceipt {
    const payloadDigest = sha256Hex({ ...req, operationId: undefined });
    const prev = this.#ackReceipts.get(req.operationId);
    if (prev) return prev.payloadDigest === payloadDigest ? { ...prev.receipt, replayed: true } : { ok: false, reason: 'idempotency-conflict' };
    const run = this.#requireRun(req.runId);
    const task = this.#requireTask(run, req.taskId);
    if (task.ownerId !== req.ownerId || task.ownerGeneration !== req.ownerGeneration) return { ok: false, reason: 'owner-mismatch' };
    if (!task.decision || task.decision.choice !== 'retire' || task.decision.planRevision !== req.planRevision) return { ok: false, reason: 'missing-matching-retire-decision' };
    if (task.latestDryRun?.planRevision !== req.planRevision ||
        task.latestDryRun.inclusionDigest !== this.#inclusionDigest(run, task))
      return { ok: false, reason: 'stale-approval-requires-new-dry-run' };
    if (!this.isOperatorGrantActive(task.decision.operatorGrantId, task.decision.operatorId)) return { ok: false, reason: 'operator-grant-revoked' };
    const rep = validateArchiveReport(req.report);
    if (!rep.ok) return rep;
    const manifest = this.archiveStore.getManifest(req.taskId, req.archiveRevision);
    if (!manifest || manifest.archiveDigest !== req.archiveDigest || manifest.runId !== req.runId ||
        manifest.role !== task.role || manifest.landedSha !== task.landedSha || manifest.ownerId !== req.ownerId ||
        manifest.sourceAttribution.taskId !== task.taskId ||
        manifest.sourceAttribution.operationId !== req.operationId || manifest.sourceAttribution.ownerId !== req.ownerId ||
        manifest.sourceAttribution.ownerGeneration !== req.ownerGeneration ||
        manifest.evidenceDigest !== task.expectedEvidenceDigest || manifest.evidenceArtifactId !== task.evidenceArtifactId ||
        manifest.reviewedIntegrationHeadSha !== run.confirmedMerge?.reviewedIntegrationHeadSha ||
        manifest.mergeCommitSha !== run.confirmedMerge.mergeCommitSha ||
        sha256Hex(manifest.report) !== sha256Hex(req.report)) return { ok: false, reason: 'archive-manifest-mismatch' };
    if (task.role === 'parent') {
      const gate = this.#checkParentArchiveGate(run);
      if (gate.length > 0) return { ok: false, reason: gate[0]!.code };
    }

    task.cleanupState = 'retired';
    task.archiveRevision = req.archiveRevision;
    task.archiveDigest = req.archiveDigest;
    let parentReportOperationId: string | null = null;
    if (task.role === 'child') {
      const parent = run.tasks.get(run.parentId)!;
      parentReportOperationId = `parent-report:${run.runId}:${task.taskId}:rev${req.archiveRevision}`;
      if (!run.parentReportOps.has(parentReportOperationId)) {
        run.parentReportOps.set(parentReportOperationId, {
          operationId: parentReportOperationId, parentRunId: run.runId, childId: task.taskId,
          archiveRevision: req.archiveRevision, archiveDigest: req.archiveDigest, report: manifest.report,
          sourceAttribution: manifest.sourceAttribution, ownerId: parent.ownerId, ownerGeneration: parent.ownerGeneration,
          status: 'pending', processedAtMs: null,
        });
      }
    } else {
      this.#maybeReleaseRecoveryRefs(run);
    }

    const receipt: Extract<RetirementAckReceipt, { ok: true }> = Object.freeze({
      ok: true, operationId: req.operationId, taskId: req.taskId,
      archiveRevision: req.archiveRevision, archiveDigest: req.archiveDigest, parentReportOperationId, replayed: false,
    });
    this.#ackReceipts.set(req.operationId, { payloadDigest, receipt });
    return receipt;
  }

  processParentChildReport(req: ProcessParentReportRequest): ProcessParentReportReceipt {
    const payloadDigest = sha256Hex({ parentRunId: req.parentRunId, childId: req.childId, archiveRevision: req.archiveRevision, archiveDigest: req.archiveDigest, report: req.report });
    const prev = this.#reportReceipts.get(req.operationId);
    if (prev) return prev.payloadDigest === payloadDigest ? { ...prev.receipt, replayed: true } : { ok: false, reason: 'idempotency-conflict' };
    const run = this.#requireRun(req.parentRunId);
    const parent = run.tasks.get(run.parentId)!;
    if (parent.ownerId !== req.parentOwnerId || parent.ownerGeneration !== req.parentOwnerGeneration) return { ok: false, reason: 'stale-owner-generation' };
    if (!run.childIds.includes(req.childId)) return { ok: false, reason: 'child-not-in-parent-run' };
    const op = run.parentReportOps.get(req.operationId);
    if (!op) return { ok: false, reason: 'unknown-parent-report-operation' };
    if (op.childId !== req.childId || op.archiveRevision !== req.archiveRevision || op.archiveDigest !== req.archiveDigest) return { ok: false, reason: 'operation-payload-mismatch' };
    const rep = validateArchiveReport(req.report);
    if (!rep.ok) return rep;
    const manifest = this.archiveStore.getManifest(req.childId, req.archiveRevision);
    if (!manifest || manifest.archiveDigest !== req.archiveDigest ||
        sha256Hex(manifest.report) !== sha256Hex(req.report)) return { ok: false, reason: 'archive-manifest-mismatch' };

    const now = this.#clockMs();
    if (!run.retiredChildMarks.has(req.childId)) {
      run.retiredChildMarks.set(req.childId, Object.freeze({
        childId: req.childId, archiveRevision: req.archiveRevision, archiveDigest: req.archiveDigest,
        ownerId: op.sourceAttribution.ownerId, processedOperationId: req.operationId, markedAtMs: now,
      }));
    }
    if (!run.parentChildReports.some((r) => r.childId === req.childId && r.archiveRevision === req.archiveRevision)) {
      run.parentChildReports.push(Object.freeze({
        childId: req.childId, archiveRevision: req.archiveRevision, archiveDigest: req.archiveDigest,
        report: manifest.report, sourceAttribution: op.sourceAttribution, recordedAtMs: now,
      }));
    }
    op.status = 'processed';
    op.processedAtMs = now;
    const receipt: Extract<ProcessParentReportReceipt, { ok: true }> = Object.freeze({
      ok: true, operationId: req.operationId, childId: req.childId, archiveRevision: req.archiveRevision, archiveDigest: req.archiveDigest, replayed: false,
    });
    this.#reportReceipts.set(req.operationId, { payloadDigest, receipt });
    return receipt;
  }

  getParentRecord(runId: string) {
    const run = this.#requireRun(runId);
    const parent = run.tasks.get(run.parentId)!;
    return {
      parentId: parent.taskId, parentState: parent.cleanupState,
      parentArchiveRevision: parent.archiveRevision, parentArchiveDigest: parent.archiveDigest,
      retiredChildMarks: new Map(run.retiredChildMarks), childReports: [...run.parentChildReports],
    };
  }

  getTaskSnapshot(runId: string, taskId: string) {
    const t = this.#requireTask(this.#requireRun(runId), taskId);
    return {
      taskId: t.taskId, role: t.role, ownerId: t.ownerId, ownerGeneration: t.ownerGeneration,
      completionState: t.completionState, cleanupState: t.cleanupState,
      latestDryRun: t.latestDryRun, decision: t.decision, archiveRevision: t.archiveRevision, archiveDigest: t.archiveDigest,
    };
  }

  getRunStatus(runId: string) {
    const run = this.#requireRun(runId);
    const pendingActions: Array<{ taskId: string; ownerId: string; action: string; ownerOffline: boolean }> = [];
    const remainingOwners = new Set<string>();
    const add = (taskId: string, ownerId: string, action: string) => {
      remainingOwners.add(ownerId);
      pendingActions.push({ taskId, ownerId, action, ownerOffline: this.#offlineOwners.has(ownerId) });
    };
    for (const op of run.completionOps.values()) if (op.status === 'pending') add(op.childId, op.ownerId, 'acknowledge-child-completion');
    for (const id of run.childIds) {
      const c = run.tasks.get(id)!;
      if (c.cleanupState === 'pending') add(c.taskId, c.ownerId, c.decision ? 'execute-child-retirement' : 'dry-run-and-operator-decision');
    }
    for (const op of run.parentReportOps.values()) if (op.status === 'pending') add(run.parentId, op.ownerId, `process-child-report:${op.childId}`);
    const parent = run.tasks.get(run.parentId)!;
    if (parent.cleanupState === 'pending') add(parent.taskId, parent.ownerId, parent.decision ? 'execute-parent-retirement' : 'parent-dry-run-and-operator-decision');

    const parentBlockers = this.#evaluateTaskBlockers(run, parent);
    const phase = pendingActions.length > 0 ? 'merged-cleanup-pending' : parent.cleanupState === 'retired' ? 'retired' : 'cleanup-complete';
    const label = phase === 'merged-cleanup-pending' ? 'Merged, cleanup pending' : phase === 'retired' ? 'Retired' : 'Cleanup complete';
    return {
      runId, phase, label, remainingOwners: [...remainingOwners], pendingActions,
      parentEligibleForRetirement: parentBlockers.length === 0, parentBlockers, recoveryRefsReleased: run.recoveryRefsReleased,
    };
  }

  #commitDecision(run: ManagedRun, task: ManagedTask, plan: DryRunPlan, choice: RetirementChoice, requestId: string, iface: CallerInterface, operatorId: string, operatorGrantId: string): RecordedDecision {
    const decision: RecordedDecision = Object.freeze({
      requestId, runId: run.runId, taskId: task.taskId, dryRunPlanId: plan.dryRunPlanId, planRevision: plan.planRevision,
      choice, operatorId, operatorGrantId, interface: iface, ownerId: task.ownerId, ownerGeneration: task.ownerGeneration,
      expectedBranchTip: plan.expectedBranchTip, evidenceDigest: plan.evidenceDigest, decidedAtMs: this.#clockMs(),
    });
    task.decision = decision;
    if (choice === 'keep') { task.cleanupState = 'kept'; this.#maybeReleaseRecoveryRefs(run); }
    else if (task.cleanupState === 'kept') task.cleanupState = 'pending';
    return decision;
  }

  #validateSingleDecision(req: DecisionRequest):
    | { ok: true; run: ManagedRun; task: ManagedTask; plan: DryRunPlan; operatorGrantId: string } | { ok: false; reason: string } {
    if (req.mergeConsentOnly) return { ok: false, reason: 'merge-consent-insufficient' };
    if (req.force) return { ok: false, reason: 'forced-cleanup-forbidden' };
    if (req.actor.kind !== 'operator') return { ok: false, reason: 'operator-authority-required' };
    if (!req.actor.grantId || !this.isOperatorGrantActive(req.actor.grantId, req.actor.id)) return { ok: false, reason: 'operator-grant-invalid-or-revoked' };
    const run = this.#runs.get(req.runId);
    if (!run) return { ok: false, reason: 'unknown-run' };
    const task = run.tasks.get(req.taskId);
    if (!task) return { ok: false, reason: 'unknown-task' };
    if (task.cleanupState === 'retired') return { ok: false, reason: 'already-retired' };
    if (task.completionState !== 'done') return { ok: false, reason: 'completion-not-acknowledged' };
    if (task.decision && task.decision.planRevision === req.planRevision && task.decision.choice !== req.choice) return { ok: false, reason: 'decision-already-recorded' };
    const plan = task.latestDryRun;
    if (!plan) return { ok: false, reason: 'missing-dry-run' };
    if (plan.dryRunPlanId !== req.dryRunPlanId || plan.planRevision !== req.planRevision) return { ok: false, reason: 'stale-dry-run-plan' };
    if (plan.ownerId !== task.ownerId || plan.ownerGeneration !== task.ownerGeneration) return { ok: false, reason: 'owner-changed-since-dry-run' };
    if (req.choice === 'retire' && !plan.eligibleForRetire) return { ok: false, reason: `blockers-present:${plan.blockers[0]?.code ?? 'unknown'}` };
    if (req.choice === 'retire') {
      if (plan.inclusionDigest !== this.#inclusionDigest(run, task)) return { ok: false, reason: 'stale-dry-run-plan' };
      const [blocker] = this.#evaluateTaskBlockers(run, task, plan.expectedBranchTip);
      if (blocker) return { ok: false, reason: 'blockers-present:' + blocker.code };
    }
    return { ok: true, run, task, plan, operatorGrantId: req.actor.grantId };
  }

  #inclusionDigest(run: ManagedRun, task: ManagedTask) {
    return sha256Hex([run.confirmedMerge, run.inclusionProofs.get(task.taskId)]);
  }

  #checkMergeAndInclusion(run: ManagedRun, task: ManagedTask): Blocker[] {
    const merge = run.confirmedMerge;
    if (!merge) return [{ code: 'missing-confirmed-merge', detail: 'No confirmed merge recorded' }];
    const blockers: Blocker[] = [];
    if (merge.destinationRepo !== run.destinationRepo || merge.destinationBranch !== run.destinationBranch) {
      blockers.push({ code: 'destination-mismatch', detail: 'Merge destination mismatch' });
    }
    if (task.role === 'child') {
      const proof = run.inclusionProofs.get(task.taskId);
      if (!proof) { blockers.push({ code: 'missing-inclusion-proof', detail: `No inclusion proof for ${task.taskId}` }); return blockers; }
      if (this.#mirror && (this.#mirror.id !== run.destinationRepo ||
          !verifyChildInclusion({ repo: this.#mirror.path, childRef: task.branchRef, proof, merge }).ok)) {
        blockers.push({ code: 'inclusion-head-mismatch', detail: 'Local Git inclusion is unproven' });
      }
      if (proof.reviewedIntegrationHeadSha !== merge.reviewedIntegrationHeadSha) {
        blockers.push({ code: 'merge-head-mismatch', detail: 'Inclusion head does not match merged head' });
      }
      if (!task.landedSha || proof.landedSha !== task.landedSha || !this.repo.verifyRetainedInclusion(task.landedSha, proof.reviewedIntegrationHeadSha, proof.recoveryRef)) {
        blockers.push({ code: 'inclusion-head-mismatch', detail: `Landed SHA not verified in retained head for ${task.taskId}` });
      }
    }
    return blockers;
  }

  #checkParentArchiveGate(run: ManagedRun): Blocker[] {
    const blockers: Blocker[] = [];
    for (const childId of run.childIds) {
      const child = run.tasks.get(childId)!;
      if (child.cleanupState === 'kept') continue;
      if (child.cleanupState !== 'retired') { blockers.push({ code: 'child-cleanup-pending', detail: `${childId} pending` }); continue; }
      const mark = run.retiredChildMarks.get(childId);
      const report = run.parentChildReports.find((r) => r.childId === childId && r.archiveRevision === child.archiveRevision);
      const manifest = child.archiveRevision !== null ? this.archiveStore.getManifest(childId, child.archiveRevision) : null;
      if (!mark || !report || !manifest ||
          manifest.reviewedIntegrationHeadSha !== run.confirmedMerge?.reviewedIntegrationHeadSha ||
          manifest.mergeCommitSha !== run.confirmedMerge.mergeCommitSha ||
          mark.archiveRevision !== child.archiveRevision || mark.archiveDigest !== manifest.archiveDigest || report.archiveDigest !== manifest.archiveDigest) {
        blockers.push({ code: 'child-report-unverified', detail: `${childId} mark/report unverified` });
      }
    }
    return blockers;
  }

  #evaluateTaskBlockers(run: ManagedRun, task: ManagedTask, approvedTip?: string | null): Blocker[] {
    const blockers: Blocker[] = [];
    if (task.completionState !== 'done') blockers.push({ code: 'completion-not-acknowledged', detail: 'Completion pending' });
    blockers.push(...this.#checkMergeAndInclusion(run, task));
    const tip = this.repo.getBranchTip(task.branchRef);
    if (tip === null) blockers.push({ code: 'branch-missing', detail: `Missing ${task.branchRef}` });
    else if ((task.role === 'child' && task.landedSha && tip !== task.landedSha) || (approvedTip !== undefined && approvedTip !== null && tip !== approvedTip)) {
      blockers.push({ code: 'branch-tip-changed', detail: `Branch tip changed for ${task.branchRef}` });
    }
    const wt = this.repo.getWorktree(task.worktreePath);
    if (wt?.dirty) blockers.push({ code: 'dirty-worktree', detail: `Dirty worktree ${task.worktreePath}` });
    if (wt && wt.otherActiveWorktrees > 0) blockers.push({ code: 'other-worktree-active', detail: 'Other active worktrees present' });
    const ev = this.archiveStore.verifyEvidence(task.evidenceArtifactId, task.expectedEvidenceDigest);
    if (ev !== 'ok') blockers.push({ code: ev === 'missing' ? 'missing-evidence' : 'corrupt-evidence', detail: `Evidence ${ev}` });
    if (task.role === 'parent') blockers.push(...this.#checkParentArchiveGate(run));
    return blockers;
  }

  #maybeReleaseRecoveryRefs(run: ManagedRun) {
    if (run.recoveryRefsReleased || run.tasks.get(run.parentId)!.cleanupState === 'pending') return;
    if (run.childIds.some((id) => run.tasks.get(id)!.cleanupState === 'pending')) return;
    if ([...run.parentReportOps.values()].some((op) => op.status === 'pending')) return;
    for (const proof of run.inclusionProofs.values()) this.repo.removeRecoveryRef(proof.recoveryRef);
    run.recoveryRefsReleased = true;
  }

  #requireRun(runId: string) { const r = this.#runs.get(runId); if (!r) throw new Error(`Unknown run ${runId}`); return r; }
  #requireTask(run: ManagedRun, taskId: string) { const t = run.tasks.get(taskId); if (!t) throw new Error(`Unknown task ${taskId}`); return t; }
}

// Synthetic worker owner with offline transitions, effect journaling, crash resume and lost-reply replay.
export class RetirementOwnerNode {
  #online = true;
  readonly #db: DatabaseSync;
  readonly #clockMs: () => number;

  // Supply a dedicated, caller-owned fixture connection to survive owner restarts.
  constructor(readonly ownerId: string, nowMs?: () => number, db = new DatabaseSync(':memory:')) {
    this.#clockMs = nowMs ?? (() => 1_700_000_000_000);
    this.#db = db;
    db.exec(`PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS retirement_journal (
        owner TEXT NOT NULL, operation TEXT NOT NULL, entry TEXT NOT NULL,
        PRIMARY KEY (owner, operation)
      ) STRICT`);
  }

  #checkpoint(j: LocalEffectJournal) {
    this.#db.prepare(`INSERT INTO retirement_journal (owner, operation, entry) VALUES (?, ?, ?)
      ON CONFLICT(owner, operation) DO UPDATE SET entry = excluded.entry`)
      .run(this.ownerId, j.operationId, JSON.stringify(j));
  }

  getJournal(operationId: string): LocalEffectJournal | null {
    const row = this.#db.prepare('SELECT entry FROM retirement_journal WHERE owner = ? AND operation = ?')
      .get(this.ownerId, operationId);
    return row ? JSON.parse(String(row.entry)) : null;
  }

  get online() { return this.#online; }
  setOnline(hub: RetirementHub, online: boolean) { this.#online = online; hub.setOwnerPresence(this.ownerId, online); }

  runDryRun(hub: RetirementHub, runId: string, taskId: string) {
    if (!this.#online) return { ok: false as const, reason: 'owner-offline' };
    const snap = hub.getTaskSnapshot(runId, taskId);
    return hub.runDryRun({ runId, taskId, ownerId: this.ownerId, ownerGeneration: snap.ownerGeneration });
  }

  executeApprovedRetirement(hub: RetirementHub, runId: string, taskId: string, report: ArchiveReport, faults?: ExecutionFaults): ExecutionStepResult {
    if (!this.#online) return { ok: false, status: 'offline', reason: 'owner-offline' };
    const snap = hub.getTaskSnapshot(runId, taskId);
    const auth = hub.verifyExecutionAuthorisation({ runId, taskId, ownerId: this.ownerId, ownerGeneration: snap.ownerGeneration });
    if (!auth.ok) return { ok: false, status: 'blocked', reason: auth.reason };
    const rep = validateArchiveReport(report);
    if (!rep.ok) return { ok: false, status: 'blocked', reason: rep.reason };

    const operationId = `retire:${runId}:${taskId}:r${auth.decision.planRevision}`;
    const journal = this.getJournal(operationId) ?? {
      operationId, runId, taskId, ownerId: this.ownerId, ownerGeneration: snap.ownerGeneration,
      planRevision: auth.decision.planRevision, branchRef: auth.task.branchRef,
      expectedBranchTip: auth.decision.expectedBranchTip!, worktreePath: auth.task.worktreePath,
      report, archived: null, worktreeRemoved: false, branchDeleted: false, hubAcknowledged: false,
    };
    this.#checkpoint(journal);
    return this.#continueJournaledRetirement(hub, journal, auth.task, auth.confirmedMerge, faults);
  }

  reconcile(hub: RetirementHub, opts?: Readonly<{ dropParentReportReply?: boolean }>) {
    if (!this.#online) return { skippedOffline: true, completedChildren: [] as string[], resumedRetirements: [] as ExecutionStepResult[], processedReports: [] as ProcessParentReportReceipt[] };

    const completedChildren: string[] = [];
    for (const op of hub.getPendingCompletionOps(this.ownerId)) {
      if (hub.acknowledgeChildCompletion({ runId: op.runId, childId: op.childId, ownerId: this.ownerId, ownerGeneration: op.ownerGeneration }).ok) {
        completedChildren.push(op.childId);
      }
    }

    const resumedRetirements: ExecutionStepResult[] = [];
    const pending = this.#db.prepare(`SELECT entry FROM retirement_journal
      WHERE owner = ? AND json_extract(entry, '$.hubAcknowledged') = 0`).all(this.ownerId);
    for (const row of pending) {
      const j: LocalEffectJournal = JSON.parse(String(row.entry));
      const snap = hub.getTaskSnapshot(j.runId, j.taskId);
      if (snap.ownerId !== this.ownerId || snap.ownerGeneration !== j.ownerGeneration || snap.cleanupState === 'kept') continue;
      resumedRetirements.push(this.#resumeJournal(hub, j));
    }

    const processedReports: ProcessParentReportReceipt[] = [];
    for (const op of hub.getPendingParentReportOps(this.ownerId)) {
      const receipt = hub.processParentChildReport({
        operationId: op.operationId, parentRunId: op.parentRunId, parentOwnerId: this.ownerId,
        parentOwnerGeneration: op.ownerGeneration, childId: op.childId,
        archiveRevision: op.archiveRevision, archiveDigest: op.archiveDigest, report: op.report,
      });
      if (!opts?.dropParentReportReply) processedReports.push(receipt);
    }
    return { skippedOffline: false, completedChildren, resumedRetirements, processedReports };
  }

  #resumeJournal(hub: RetirementHub, j: LocalEffectJournal): ExecutionStepResult {
    if (j.archived && j.worktreeRemoved && j.branchDeleted) return this.#sendAck(hub, j);
    const auth = hub.verifyExecutionAuthorisation({ runId: j.runId, taskId: j.taskId, ownerId: this.ownerId, ownerGeneration: j.ownerGeneration });
    if (!auth.ok) return { ok: false, status: 'blocked', reason: auth.reason, operationId: j.operationId };
    if (auth.decision.planRevision !== j.planRevision) {
      return { ok: false, status: 'blocked', reason: 'stale-dry-run-plan', operationId: j.operationId };
    }
    return this.#continueJournaledRetirement(hub, j, auth.task, auth.confirmedMerge);
  }

  #continueJournaledRetirement(
    hub: RetirementHub, j: LocalEffectJournal,
    task: Pick<ManagedTask, 'taskId' | 'role' | 'branchRef' | 'worktreePath' | 'landedSha' | 'evidenceArtifactId' | 'expectedEvidenceDigest'>,
    merge: ConfirmedMerge, faults?: ExecutionFaults,
  ): ExecutionStepResult {
    if (!j.archived) {
      const m = hub.archiveStore.writeArchive({
        runId: j.runId, taskId: task.taskId, role: task.role, ownerId: this.ownerId,
        evidenceArtifactId: task.evidenceArtifactId, evidenceDigest: task.expectedEvidenceDigest,
        landedSha: task.landedSha, reviewedIntegrationHeadSha: merge.reviewedIntegrationHeadSha,
        mergeCommitSha: merge.mergeCommitSha, terminalOutcome: 'completed', report: j.report,
        sourceAttribution: { taskId: task.taskId, ownerId: this.ownerId, ownerGeneration: j.ownerGeneration, operationId: j.operationId },
        archivedAtMs: this.#clockMs(),
      });
      j.archived = { archiveRevision: m.archiveRevision, archiveDigest: m.archiveDigest };
      this.#checkpoint(j);
      if (faults?.failAfterStep === 'archive-evidence') return { ok: false, status: 'interrupted', reason: 'interrupted-after-archive-evidence', operationId: j.operationId };
    }
    if (!j.worktreeRemoved) {
      if (hub.repo.getWorktree(j.worktreePath)?.dirty) return { ok: false, status: 'blocked', reason: 'dirty-worktree', operationId: j.operationId };
      hub.repo.removeWorktree(j.worktreePath);
      j.worktreeRemoved = true;
      this.#checkpoint(j);
      if (faults?.failAfterStep === 'remove-worktree') return { ok: false, status: 'interrupted', reason: 'interrupted-after-remove-worktree', operationId: j.operationId };
    }
    if (!j.branchDeleted) {
      const del = hub.repo.deleteBranchIfTipEquals(j.branchRef, j.expectedBranchTip);
      if (!del.ok) return { ok: false, status: 'blocked', reason: del.reason, operationId: j.operationId };
      j.branchDeleted = true;
      this.#checkpoint(j);
      if (faults?.failAfterStep === 'delete-branch') return { ok: false, status: 'interrupted', reason: 'interrupted-after-delete-branch', operationId: j.operationId };
    }
    return this.#sendAck(hub, j, faults?.dropHubAckReply);
  }

  #sendAck(hub: RetirementHub, j: LocalEffectJournal, dropReply = false): ExecutionStepResult {
    const ack = hub.acknowledgeRetirement({
      operationId: j.operationId, runId: j.runId, taskId: j.taskId, ownerId: j.ownerId, ownerGeneration: j.ownerGeneration,
      planRevision: j.planRevision, archiveRevision: j.archived!.archiveRevision, archiveDigest: j.archived!.archiveDigest,
      report: j.report, cleanupOutcome: 'retired',
    });
    if (!ack.ok) return { ok: false, status: 'blocked', reason: ack.reason, operationId: j.operationId };
    if (dropReply) return { ok: false, status: 'ack-reply-lost', reason: 'hub-ack-reply-lost', operationId: j.operationId };
    j.hubAcknowledged = true;
    this.#checkpoint(j);
    return { ok: true, status: 'retired', operationId: j.operationId, archiveRevision: ack.archiveRevision, archiveDigest: ack.archiveDigest, replayed: ack.replayed };
  }
}
