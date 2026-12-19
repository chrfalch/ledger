// @ref LLP 0009#when-a-merge-becomes-irrevocable
// @ref LLP 0009#one-completion-decision-per-delivered-pr
// @ref LLP 0009#build-and-decide-in-stages

import { createHash } from 'node:crypto';
import { closeSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import {
  ATOMIC_CAPABLE_FIXTURE_CAPABILITIES,
  GITHUB_DOCUMENTED_CAPABILITIES,
  type ForgeCapabilities,
} from './capabilities.js';
import {
  evaluateDequeueAuthorisation,
  evaluateMergeSubmission,
  reconcileMergeOutcome,
  type BranchProtectionSnapshot,
  type CheckObservation,
  type CurrentAuthorityState,
  type LivePrSnapshot,
  type MergeDecision,
  type MergeGrant,
  type MergeMethod,
  type MergeObservation,
  type PrIdentity,
  type QueueEntryBinding,
  type ReconciliationDecision,
  type ReviewSnapshot,
} from './decision.js';

export type ForgeProfile = 'github-documented' | 'atomic-capable';

export interface DirectMergeCall {
  readonly pr: PrIdentity;
  readonly expectedHeadSha: string;
  readonly expectedDestinationRepositoryId?: string;
  readonly expectedBaseRef?: string;
  readonly expectedBaseSha?: string;
  readonly method: MergeMethod;
  readonly requireAllChecksIncludingOptional?: boolean;
  readonly simulateLostReply?: boolean;
}

export type DirectMergeResult =
  | Readonly<{
      status: 'merged';
      mergeCommitSha: string;
      mergedAt: string;
      actualDestinationRepositoryId: string;
      actualBaseRef: string;
      actualBaseSha: string;
      actualHeadSha: string;
      method: MergeMethod;
    }>
  | Readonly<{ status: 'rejected'; code: 405 | 409 | 422; reason: string }>
  | Readonly<{ status: 'lost-reply' }>;

export type DequeueResult =
  | Readonly<{
      status: 'merged';
      entryId: string;
      mergeCommitSha: string;
      mergedAt: string;
      actualBaseRef: string;
      actualBaseSha: string;
      actualHeadSha: string;
    }>
  | Readonly<{ status: 'dequeued-rejected'; entryId: string; reason: string }>
  | Readonly<{ status: 'empty' }>;

interface StoredMergeRecord {
  readonly mergeCommitSha: string;
  readonly mergedAt: string;
  readonly destinationRepositoryId: string;
  readonly baseRef: string;
  readonly mergeTimeBaseSha: string;
  readonly headRepositoryId: string;
  readonly headSha: string;
  readonly method: MergeMethod;
}

function sha1Hex(seed: string): string {
  return createHash('sha1').update(seed).digest('hex');
}

function cloneSnapshot(pr: LivePrSnapshot): LivePrSnapshot {
  return Object.freeze({
    ...pr,
    pr: Object.freeze({ ...pr.pr }),
    checks: Object.freeze({
      complete: pr.checks.complete,
      items: Object.freeze(pr.checks.items.map((item) => Object.freeze({ ...item }))),
    }),
    reviews: Object.freeze({ ...pr.reviews }),
    protection: Object.freeze({ ...pr.protection }),
  });
}

/**
 * Disposable in-process local forge fixture. Performs no network calls,
 * repository creation, or live mutations. Can operate in either:
 * - `github-documented`: mirrors actual documented GitHub API enforcement gaps
 *   (pins only head SHA, ignores retarget/base advance on loose branches and
 *   optional check failures, and lacks synchronous dequeue final authorisation).
 * - `atomic-capable`: enforces all LLP 0009 atomic guarantees so hub decision
 *   logic, dequeue boundaries, and race handling can be verified end-to-end.
 */
export class DisposableLocalForge {
  readonly capabilities: ForgeCapabilities;
  #pr: LivePrSnapshot;
  #queue: QueueEntryBinding[] = [];
  #mergeRecord: StoredMergeRecord | null = null;
  #mergeSequence = 0;
  #testMergeCommitSha: string;
  #nowMs: () => number;

  constructor(options: {
    readonly profile: ForgeProfile;
    readonly initialPr: LivePrSnapshot;
    readonly nowMs?: () => number;
  }) {
    this.capabilities =
      options.profile === 'github-documented'
        ? GITHUB_DOCUMENTED_CAPABILITIES
        : ATOMIC_CAPABLE_FIXTURE_CAPABILITIES;
    this.#pr = cloneSnapshot(options.initialPr);
    this.#nowMs = options.nowMs ?? (() => Date.UTC(2026, 11, 16, 18, 0, 0));
    this.#testMergeCommitSha = sha1Hex(`test-merge:${this.#pr.baseSha}:${this.#pr.headSha}`);
  }

  snapshot(): LivePrSnapshot {
    return cloneSnapshot(this.#pr);
  }

  retargetBase(baseRef: string, baseSha = this.#pr.baseSha, destinationRepositoryId = this.#pr.destinationRepositoryId): void {
    this.#pr = cloneSnapshot({
      ...this.#pr,
      destinationRepositoryId,
      baseRef,
      baseSha,
    });
    this.#testMergeCommitSha = sha1Hex(`test-merge:${this.#pr.baseSha}:${this.#pr.headSha}`);
  }

  advanceBase(newBaseSha: string): void {
    this.#pr = cloneSnapshot({
      ...this.#pr,
      baseSha: newBaseSha,
    });
    this.#testMergeCommitSha = sha1Hex(`test-merge:${this.#pr.baseSha}:${this.#pr.headSha}`);
  }

  pushHead(newHeadSha: string, options?: { readonly dismissStaleReviews?: boolean }): void {
    const dismiss = options?.dismissStaleReviews ?? false;
    this.#pr = cloneSnapshot({
      ...this.#pr,
      headSha: newHeadSha,
      reviews: dismiss
        ? {
            ...this.#pr.reviews,
            approvalCount: 0,
            staleApprovalDismissed: true,
          }
        : this.#pr.reviews,
    });
    this.#testMergeCommitSha = sha1Hex(`test-merge:${this.#pr.baseSha}:${this.#pr.headSha}`);
  }

  setCheck(check: CheckObservation): void {
    const others = this.#pr.checks.items.filter((item) => item.name !== check.name);
    this.#pr = cloneSnapshot({
      ...this.#pr,
      checks: {
        complete: this.#pr.checks.complete,
        items: [...others, check],
      },
    });
  }

  clearChecks(): void {
    this.#pr = cloneSnapshot({
      ...this.#pr,
      checks: { complete: true, items: [] },
    });
  }

  setChecksComplete(complete: boolean): void {
    this.#pr = cloneSnapshot({
      ...this.#pr,
      checks: { ...this.#pr.checks, complete },
    });
  }

  updateReviews(patch: Partial<ReviewSnapshot>): void {
    this.#pr = cloneSnapshot({
      ...this.#pr,
      reviews: { ...this.#pr.reviews, ...patch },
    });
  }

  setProtection(patch: Partial<BranchProtectionSnapshot>): void {
    this.#pr = cloneSnapshot({
      ...this.#pr,
      protection: { ...this.#pr.protection, ...patch },
    });
  }

  setAutoMerge(enabled: boolean): void {
    this.#pr = cloneSnapshot({
      ...this.#pr,
      autoMergeEnabled: enabled,
    });
  }

  setPrState(patch: Partial<Pick<LivePrSnapshot, 'state' | 'draft' | 'mergeable'>>): void {
    this.#pr = cloneSnapshot({
      ...this.#pr,
      ...patch,
    });
  }

  /**
   * Simulates an external merge (e.g. merged manually on the forge UI or by another actor).
   */
  recordExternalMerge(method: MergeMethod = 'merge'): StoredMergeRecord {
    return this.#commitMerge(method);
  }

  executeDirectMerge(call: DirectMergeCall): DirectMergeResult {
    if (this.#pr.state !== 'open' || this.#pr.draft || this.#pr.mergeable !== true) {
      return { status: 'rejected', code: 405, reason: 'Pull request is not mergeable' };
    }
    if (this.#pr.pr.pullRequestId !== call.pr.pullRequestId || this.#pr.pr.repositoryId !== call.pr.repositoryId) {
      return { status: 'rejected', code: 405, reason: 'Pull request identity mismatch' };
    }
    if (this.#pr.headSha !== call.expectedHeadSha) {
      return { status: 'rejected', code: 409, reason: 'Head branch was modified (sha mismatch)' };
    }

    if (this.capabilities.forge === 'github') {
      // Faithfully models documented GitHub REST/GraphQL direct merge behavior:
      // - Does NOT enforce expectedBaseRef or expectedBaseSha.
      // - Only enforces named required status checks (ignoring optional checks and zero-check PRs).
      // - Skipped required checks count as passing on GitHub.
      // - Only enforces required approvals when protection is enabled and not bypassed.
      if (this.#pr.protection.enforced && !this.#pr.protection.bypassUsed) {
        const failedRequired = this.#pr.checks.items.some(
          (item) =>
            item.required &&
            (item.status !== 'completed' ||
              (item.conclusion !== 'success' && item.conclusion !== 'skipped')),
        );
        if (failedRequired) {
          return { status: 'rejected', code: 405, reason: 'Required status check did not pass' };
        }
        if (
          this.#pr.reviews.changesRequested ||
          this.#pr.reviews.approvalCount < this.#pr.reviews.requiredApprovalCount
        ) {
          return { status: 'rejected', code: 405, reason: 'Required pull request review not met' };
        }
      }
      const record = this.#commitMerge(call.method);
      if (call.simulateLostReply) return { status: 'lost-reply' };
      return {
        status: 'merged',
        mergeCommitSha: record.mergeCommitSha,
        mergedAt: record.mergedAt,
        actualDestinationRepositoryId: record.destinationRepositoryId,
        actualBaseRef: record.baseRef,
        actualBaseSha: record.mergeTimeBaseSha,
        actualHeadSha: record.headSha,
        method: record.method,
      };
    }

    // Atomic-capable fixture forge enforces destination, base ref, base SHA,
    // branch protections, reviews, and checks atomically at execution.
    if (call.expectedDestinationRepositoryId && this.#pr.destinationRepositoryId !== call.expectedDestinationRepositoryId) {
      return { status: 'rejected', code: 409, reason: 'Destination repository changed' };
    }
    if (call.expectedBaseRef && this.#pr.baseRef !== call.expectedBaseRef) {
      return { status: 'rejected', code: 409, reason: 'Base ref retargeted' };
    }
    if (call.expectedBaseSha && this.#pr.baseSha !== call.expectedBaseSha) {
      return { status: 'rejected', code: 409, reason: 'Base branch advanced' };
    }
    if (!this.#pr.protection.enforced || this.#pr.protection.bypassUsed) {
      return { status: 'rejected', code: 405, reason: 'Required branch protections not intact' };
    }
    if (!this.#pr.checks.complete || this.#pr.checks.items.length === 0) {
      return { status: 'rejected', code: 422, reason: 'Missing or zero status checks' };
    }
    for (const check of this.#pr.checks.items) {
      if (check.status !== 'completed' || check.conclusion !== 'success') {
        if (check.required || call.requireAllChecksIncludingOptional) {
          return { status: 'rejected', code: 422, reason: `Check ${check.name} not passing` };
        }
      }
    }
    if (
      !this.#pr.reviews.complete ||
      this.#pr.reviews.withdrawn ||
      this.#pr.reviews.changesRequested ||
      this.#pr.reviews.staleApprovalDismissed ||
      this.#pr.reviews.approvalCount < this.#pr.reviews.requiredApprovalCount ||
      this.#pr.reviews.approvedHeadSha !== this.#pr.headSha ||
      this.#pr.reviews.approvedBaseRef !== this.#pr.baseRef ||
      this.#pr.reviews.approvedBaseSha !== this.#pr.baseSha
    ) {
      return { status: 'rejected', code: 422, reason: 'Live review predicate failed' };
    }

    const record = this.#commitMerge(call.method);
    if (call.simulateLostReply) return { status: 'lost-reply' };
    return {
      status: 'merged',
      mergeCommitSha: record.mergeCommitSha,
      mergedAt: record.mergedAt,
      actualDestinationRepositoryId: record.destinationRepositoryId,
      actualBaseRef: record.baseRef,
      actualBaseSha: record.mergeTimeBaseSha,
      actualHeadSha: record.headSha,
      method: record.method,
    };
  }

  enqueue(entry: QueueEntryBinding): { readonly queued: boolean; readonly reason?: string } {
    if (this.#pr.headSha !== entry.headSha) {
      return { queued: false, reason: 'Head SHA mismatch on enqueue' };
    }
    if (this.capabilities.enforcesBaseRefAtomically && this.#pr.baseRef !== entry.baseRef) {
      return { queued: false, reason: 'Base ref mismatch on enqueue' };
    }
    if (this.capabilities.enforcesBaseShaAtomically && this.#pr.baseSha !== entry.baseSha) {
      return { queued: false, reason: 'Base SHA mismatch on enqueue' };
    }
    this.#queue.push(Object.freeze({ ...entry }));
    this.#pr = cloneSnapshot({ ...this.#pr, inMergeQueue: true });
    return { queued: true };
  }

  dequeueAndAttemptMerge(
    method: MergeMethod,
    finalAuthorise: (entry: QueueEntryBinding, livePr: LivePrSnapshot) => MergeDecision,
  ): DequeueResult {
    const entry = this.#queue.shift();
    if (!entry) return { status: 'empty' };
    this.#pr = cloneSnapshot({ ...this.#pr, inMergeQueue: this.#queue.length > 0 });

    if (!this.capabilities.enforcesDequeueFinalAuthorisationAtomically) {
      return {
        status: 'dequeued-rejected',
        entryId: entry.entryId,
        reason: 'Forge lacks synchronous dequeue final-authorisation boundary',
      };
    }

    const live = this.snapshot();
    const auth = finalAuthorise(entry, live);
    if (!auth.allowed) {
      return {
        status: 'dequeued-rejected',
        entryId: entry.entryId,
        reason: auth.reasons.join(', '),
      };
    }

    const mergeResult = this.executeDirectMerge({
      pr: auth.boundPr,
      expectedHeadSha: auth.boundHeadSha,
      expectedDestinationRepositoryId: auth.boundDestinationRepositoryId,
      expectedBaseRef: auth.boundBaseRef,
      expectedBaseSha: auth.boundBaseSha,
      method,
      requireAllChecksIncludingOptional: true,
    });
    if (mergeResult.status !== 'merged') {
      return {
        status: 'dequeued-rejected',
        entryId: entry.entryId,
        reason: mergeResult.status === 'rejected' ? mergeResult.reason : 'lost-reply',
      };
    }

    return {
      status: 'merged',
      entryId: entry.entryId,
      mergeCommitSha: mergeResult.mergeCommitSha,
      mergedAt: mergeResult.mergedAt,
      actualBaseRef: mergeResult.actualBaseRef,
      actualBaseSha: mergeResult.actualBaseSha,
      actualHeadSha: mergeResult.actualHeadSha,
    };
  }

  observeMerge(options?: {
    readonly omitMergeTimeBaseProof?: boolean;
    readonly omitMergeCommitSha?: boolean;
    readonly omitMethod?: boolean;
    readonly inferOnlyFromBranchTip?: boolean;
    readonly reportPreMergeTestCommitAsMerged?: boolean;
  }): MergeObservation {
    if (options?.inferOnlyFromBranchTip) {
      return Object.freeze({
        pr: this.#pr.pr,
        state: 'merged',
        merged: true,
        mergedAt: new Date(this.#nowMs()).toISOString(),
        mergeCommitSha: this.#pr.baseSha,
        observedDestinationRepositoryId: this.#pr.destinationRepositoryId,
        observedBaseRef: this.#pr.baseRef,
        mergeTimeBaseSha: this.#pr.baseSha,
        observedHeadRepositoryId: this.#pr.headRepositoryId,
        observedHeadSha: this.#pr.headSha,
        observedMethod: 'merge',
        inferredOnlyFromBranchTip: true,
      });
    }

    if (!this.#mergeRecord) {
      return Object.freeze({
        pr: this.#pr.pr,
        state: this.#pr.state,
        merged: options?.reportPreMergeTestCommitAsMerged ? true : false,
        mergedAt: null,
        // Mirrors GitHub GET /pulls: merge_commit_sha holds the temporary test merge commit while open.
        mergeCommitSha: this.#pr.mergeable === true ? this.#testMergeCommitSha : null,
        observedDestinationRepositoryId: this.#pr.destinationRepositoryId,
        observedBaseRef: this.#pr.baseRef,
        mergeTimeBaseSha: null,
        observedHeadRepositoryId: this.#pr.headRepositoryId,
        observedHeadSha: this.#pr.headSha,
        observedMethod: null,
        inferredOnlyFromTestMergeCommit: options?.reportPreMergeTestCommitAsMerged ?? false,
      });
    }

    const r = this.#mergeRecord;
    return Object.freeze({
      pr: this.#pr.pr,
      state: 'merged',
      merged: true,
      mergedAt: r.mergedAt,
      mergeCommitSha: options?.omitMergeCommitSha ? null : r.mergeCommitSha,
      observedDestinationRepositoryId: r.destinationRepositoryId,
      observedBaseRef: r.baseRef,
      mergeTimeBaseSha: options?.omitMergeTimeBaseProof ? null : r.mergeTimeBaseSha,
      observedHeadRepositoryId: r.headRepositoryId,
      observedHeadSha: r.headSha,
      observedMethod: options?.omitMethod ? null : r.method,
    });
  }

  #commitMerge(method: MergeMethod): StoredMergeRecord {
    this.#mergeSequence += 1;
    const mergedAt = new Date(this.#nowMs()).toISOString();
    const mergeCommitSha = sha1Hex(
      `merge:${this.#mergeSequence}:${method}:${this.#pr.baseRef}:${this.#pr.baseSha}:${this.#pr.headSha}`,
    );
    const record: StoredMergeRecord = Object.freeze({
      mergeCommitSha,
      mergedAt,
      destinationRepositoryId: this.#pr.destinationRepositoryId,
      baseRef: this.#pr.baseRef,
      mergeTimeBaseSha: this.#pr.baseSha,
      headRepositoryId: this.#pr.headRepositoryId,
      headSha: this.#pr.headSha,
      method,
    });
    this.#mergeRecord = record;
    this.#pr = cloneSnapshot({
      ...this.#pr,
      state: 'merged',
      inMergeQueue: false,
      autoMergeEnabled: false,
      baseSha: mergeCommitSha,
    });
    return record;
  }
}

export type HubAttemptStatus =
  | 'dispatching'
  | 'verified-merged'
  | 'not-merged'
  | 'needs-review';

export interface HubAttemptRecord {
  readonly operationId: string;
  readonly grantId: string;
  readonly status: HubAttemptStatus;
  readonly mergeCommitSha: string | null;
  readonly reviewItemId: string | null;
}

export interface HubReviewItem {
  readonly reviewItemId: string;
  readonly operationId: string;
  readonly reasons: readonly string[];
}

function openHubDb(path: string, initialPlanRevision: number, initialDeliveryRevision: number): DatabaseSync {
  let fresh = path === ':memory:';
  if (!fresh) {
    try {
      closeSync(openSync(path, 'wx', 0o600));
      fresh = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const probe = new DatabaseSync(path, { readOnly: true });
      try {
        if (probe.prepare('PRAGMA application_id').get()?.application_id !== 0x44463131)
          throw Error('Expected a D1 forge fixture');
      } finally { probe.close(); }
    }
  }
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL');
    if (fresh) {
      db.exec(`BEGIN IMMEDIATE;
        PRAGMA application_id = 0x44463131;
        CREATE TABLE hub_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          plan_revision INTEGER NOT NULL,
          delivery_revision INTEGER NOT NULL,
          operator_access_active INTEGER NOT NULL,
          consent_revoked INTEGER NOT NULL,
          ledger_gates_passed INTEGER NOT NULL,
          evidence_retrievable INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE revoked_grants (
          grant_id TEXT PRIMARY KEY
        ) STRICT;
        CREATE TABLE merge_attempts (
          operation_id TEXT PRIMARY KEY,
          grant_id TEXT UNIQUE NOT NULL,
          grant_json TEXT NOT NULL,
          status TEXT NOT NULL,
          merge_commit_sha TEXT,
          review_item_id TEXT UNIQUE
        ) STRICT;
        CREATE TABLE review_items (
          review_item_id TEXT PRIMARY KEY,
          operation_id TEXT UNIQUE NOT NULL,
          reasons_json TEXT NOT NULL
        ) STRICT;`);
      db.prepare(
        `INSERT INTO hub_state(id, plan_revision, delivery_revision, operator_access_active, consent_revoked, ledger_gates_passed, evidence_retrievable)
         VALUES (1, ?, ?, 1, 0, 1, 1)`,
      ).run(initialPlanRevision, initialDeliveryRevision);
      db.exec('COMMIT');
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/**
 * Disposable SQLite-backed hub fixture demonstrating LLP 0009's serialized
 * dispatch boundary (revocation/plan-edit vs `dispatching`), single-use grant
 * consumption, dequeue callback checks, and idempotent lost-reply reconciliation
 * across restarts.
 */
export class DisposableMergeHub {
  readonly #db: DatabaseSync;
  #nowMs: () => number;
  #reachable = true;

  constructor(options: {
    readonly path: string;
    readonly initialPlanRevision?: number;
    readonly initialDeliveryRevision?: number;
    readonly nowMs?: () => number;
  }) {
    this.#db = openHubDb(
      options.path,
      options.initialPlanRevision ?? 1,
      options.initialDeliveryRevision ?? 1,
    );
    this.#nowMs = options.nowMs ?? (() => Date.UTC(2026, 11, 16, 18, 0, 0));
  }

  close(): void {
    this.#db.close();
  }

  setReachable(reachable: boolean): void {
    this.#reachable = reachable;
  }

  setOperatorAccess(active: boolean): void {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      this.#db.prepare('UPDATE hub_state SET operator_access_active=? WHERE id=1').run(active ? 1 : 0);
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  setLedgerGatesPassed(passed: boolean): void {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      this.#db.prepare('UPDATE hub_state SET ledger_gates_passed=? WHERE id=1').run(passed ? 1 : 0);
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  setEvidenceRetrievable(retrievable: boolean): void {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      this.#db.prepare('UPDATE hub_state SET evidence_retrievable=? WHERE id=1').run(retrievable ? 1 : 0);
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  bumpPlanRevision(): number {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      this.#db.prepare('UPDATE hub_state SET plan_revision = plan_revision + 1 WHERE id=1').run();
      const row = this.#db.prepare('SELECT plan_revision FROM hub_state WHERE id=1').get() as { plan_revision: number };
      this.#db.exec('COMMIT');
      return row.plan_revision;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  bumpDeliveryRevision(): number {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      this.#db.prepare('UPDATE hub_state SET delivery_revision = delivery_revision + 1 WHERE id=1').run();
      const row = this.#db.prepare('SELECT delivery_revision FROM hub_state WHERE id=1').get() as {
        delivery_revision: number;
      };
      this.#db.exec('COMMIT');
      return row.delivery_revision;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  /**
   * Serializes grant revocation against `commitDispatch`. If dispatch already
   * committed, returns `{ revokedBeforeDispatch: false }` so callers know the
   * one-attempt boundary was already crossed (while still blocking future attempts).
   */
  revokeGrant(grantId: string): Readonly<{ revokedBeforeDispatch: boolean }> {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      this.#db.prepare('INSERT OR IGNORE INTO revoked_grants(grant_id) VALUES (?)').run(grantId);
      const existing = this.#db
        .prepare('SELECT 1 FROM merge_attempts WHERE grant_id=?')
        .get(grantId);
      this.#db.exec('COMMIT');
      return Object.freeze({ revokedBeforeDispatch: existing === undefined });
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  revokeConsent(): void {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      this.#db.prepare('UPDATE hub_state SET consent_revoked=1 WHERE id=1').run();
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  authorityFor(grantId: string): CurrentAuthorityState {
    const state = this.#db.prepare('SELECT * FROM hub_state WHERE id=1').get() as {
      plan_revision: number;
      delivery_revision: number;
      operator_access_active: number;
      consent_revoked: number;
      ledger_gates_passed: number;
      evidence_retrievable: number;
    };
    const revoked = this.#db.prepare('SELECT 1 FROM revoked_grants WHERE grant_id=?').get(grantId) !== undefined;
    const consumed = this.#db.prepare('SELECT 1 FROM merge_attempts WHERE grant_id=?').get(grantId) !== undefined;
    return Object.freeze({
      nowMs: this.#nowMs(),
      operatorAccessActive: state.operator_access_active === 1,
      planRevision: state.plan_revision,
      deliveryRevision: state.delivery_revision,
      grantConsumed: consumed,
      grantRevoked: revoked,
      consentRevoked: state.consent_revoked === 1,
      ledgerGatesPassed: state.ledger_gates_passed === 1,
      evidenceRetrievable: state.evidence_retrievable === 1,
      hubReachable: this.#reachable,
    });
  }

  /**
   * Conditional hub transition to `dispatching` (last revocable point for direct merges).
   * Atomically rechecks authority, grant, and live PR snapshot and consumes the grant once.
   */
  commitDispatch(input: {
    readonly capabilities: ForgeCapabilities;
    readonly grant: MergeGrant;
    readonly pr: LivePrSnapshot;
  }): MergeDecision {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const authority = this.authorityFor(input.grant.grantId);
      const decision = evaluateMergeSubmission({
        capabilities: input.capabilities,
        grant: input.grant,
        pr: input.pr,
        authority,
      });
      if (!decision.allowed) {
        this.#db.exec('ROLLBACK');
        return decision;
      }
      this.#db
        .prepare(
          `INSERT INTO merge_attempts(operation_id, grant_id, grant_json, status)
           VALUES (?, ?, ?, 'dispatching')`,
        )
        .run(input.grant.operationId, input.grant.grantId, JSON.stringify(input.grant));
      this.#db.exec('COMMIT');
      return decision;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  /**
   * Synchronous fail-closed dequeue final-authorisation step for queued routes.
   * Only commits the single-attempt `dispatching` transition at dequeue time.
   */
  authoriseDequeue(input: {
    readonly capabilities: ForgeCapabilities;
    readonly grant: MergeGrant;
    readonly entry: QueueEntryBinding;
    readonly pr: LivePrSnapshot;
  }): MergeDecision {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const authority = this.authorityFor(input.grant.grantId);
      const decision = evaluateDequeueAuthorisation({
        capabilities: input.capabilities,
        grant: input.grant,
        entry: input.entry,
        pr: input.pr,
        authority,
      });
      if (!decision.allowed) {
        this.#db.exec('ROLLBACK');
        return decision;
      }
      this.#db
        .prepare(
          `INSERT INTO merge_attempts(operation_id, grant_id, grant_json, status)
           VALUES (?, ?, ?, 'dispatching')`,
        )
        .run(input.grant.operationId, input.grant.grantId, JSON.stringify(input.grant));
      this.#db.exec('COMMIT');
      return decision;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  /**
   * Reconciles a forge observation against a recorded `dispatching` attempt.
   * Idempotent across retries; creates at most one review item per operation on
   * missing proof or unexpected merge.
   */
  reconcile(operationId: string, observation: MergeObservation): ReconciliationDecision {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.#db
        .prepare('SELECT grant_json, status, merge_commit_sha, review_item_id FROM merge_attempts WHERE operation_id=?')
        .get(operationId) as
        | {
            grant_json: string;
            status: HubAttemptStatus;
            merge_commit_sha: string | null;
            review_item_id: string | null;
          }
        | undefined;
      if (!row) {
        throw new Error(`Unknown merge operation: ${operationId}`);
      }
      const grant = JSON.parse(row.grant_json) as MergeGrant;
      const decision = reconcileMergeOutcome({ grant, observation });

      if (row.status === 'verified-merged') {
        if (decision.status === 'verified-merged' && decision.mergeCommitSha === row.merge_commit_sha) {
          this.#db.exec('COMMIT');
          return decision;
        }
        // Conflicting later observation after verified merge requires review.
        const reviewId = row.review_item_id ?? `review:${operationId}`;
        const conflictReasons = Object.freeze(['conflicting-merge-observation'] as const);
        this.#db
          .prepare('INSERT OR IGNORE INTO review_items(review_item_id, operation_id, reasons_json) VALUES (?, ?, ?)')
          .run(reviewId, operationId, JSON.stringify(conflictReasons));
        this.#db
          .prepare('UPDATE merge_attempts SET status=?, review_item_id=? WHERE operation_id=?')
          .run('needs-review', reviewId, operationId);
        this.#db.exec('COMMIT');
        return Object.freeze({
          status: 'needs-review',
          createReviewItem: true,
          blockDependentWorkAndCleanup: true,
          fabricateConsent: false,
          reasons: conflictReasons,
        });
      }

      if (decision.status === 'verified-merged') {
        this.#db
          .prepare('UPDATE merge_attempts SET status=?, merge_commit_sha=? WHERE operation_id=?')
          .run('verified-merged', decision.mergeCommitSha, operationId);
      } else if (decision.status === 'not-merged') {
        this.#db
          .prepare('UPDATE merge_attempts SET status=? WHERE operation_id=?')
          .run('not-merged', operationId);
      } else {
        const reviewId = row.review_item_id ?? `review:${operationId}`;
        this.#db
          .prepare('INSERT OR IGNORE INTO review_items(review_item_id, operation_id, reasons_json) VALUES (?, ?, ?)')
          .run(reviewId, operationId, JSON.stringify(decision.reasons));
        this.#db
          .prepare('UPDATE merge_attempts SET status=?, review_item_id=? WHERE operation_id=?')
          .run('needs-review', reviewId, operationId);
      }

      this.#db.exec('COMMIT');
      return decision;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  getAttempt(operationId: string): HubAttemptRecord | undefined {
    const row = this.#db
      .prepare('SELECT operation_id, grant_id, status, merge_commit_sha, review_item_id FROM merge_attempts WHERE operation_id=?')
      .get(operationId) as
      | {
          operation_id: string;
          grant_id: string;
          status: HubAttemptStatus;
          merge_commit_sha: string | null;
          review_item_id: string | null;
        }
      | undefined;
    if (!row) return undefined;
    return Object.freeze({
      operationId: row.operation_id,
      grantId: row.grant_id,
      status: row.status,
      mergeCommitSha: row.merge_commit_sha,
      reviewItemId: row.review_item_id,
    });
  }

  listReviewItems(): readonly HubReviewItem[] {
    const rows = this.#db
      .prepare('SELECT review_item_id, operation_id, reasons_json FROM review_items ORDER BY review_item_id')
      .all() as Array<{ review_item_id: string; operation_id: string; reasons_json: string }>;
    return Object.freeze(
      rows.map((row) =>
        Object.freeze({
          reviewItemId: row.review_item_id,
          operationId: row.operation_id,
          reasons: Object.freeze(JSON.parse(row.reasons_json) as string[]),
        }),
      ),
    );
  }
}
