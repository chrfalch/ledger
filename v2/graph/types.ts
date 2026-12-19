export type TaskId = string;

export type DeliveryMode = 'none' | 'single-pr' | 'stack' | 'merged';

/**
 * Completion state used to prune already satisfied waits (LLP 0009).
 * - 'open': neither landed nor completed
 * - 'landed': landed on integration ref (satisfies same-ref sibling waits only)
 * - 'done': verified completion. Retirement alone carries no completion evidence.
 */
export type TaskCompletionState = 'open' | 'landed' | 'done' | 'retired';

export interface GraphTask {
  /** Immutable stable task identifier. Edges bind strictly to this ID. */
  readonly id: TaskId;
  /** Optional display title; never used for identity or edge resolution. */
  readonly title?: string;
  /** Stable ID of the parent task, or null/undefined for a top-level task. */
  readonly parentId?: TaskId | null;
  /** Delivery mode governing how this task's children ship. Defaults to 'none'. */
  readonly delivery?: DeliveryMode;
  /**
   * Integration ref scope for single-PR sibling landing eligibility.
   * Children inherit their parent's integrationRef when omitted.
   */
  readonly integrationRef?: string | null;
  /**
   * Run identifier for single-PR sibling landing eligibility.
   * Children inherit their parent's runId when omitted.
   */
  readonly runId?: string | null;
  /** Current satisfaction state. Defaults to 'open'. */
  readonly state?: TaskCompletionState;
  /** Supplied by the authority from verified archive evidence. Missing means unknown. */
  readonly retirementOutcome?: 'completed' | 'abandoned' | 'unknown';
  /**
   * Whether this child is required for its parent's wrap-up/merge/completion.
   * Defaults to true.
   */
  readonly required?: boolean;
}

export interface DependencyEdge {
  /** Stable ID of the waiting (consumer) task. */
  readonly taskId: TaskId;
  /** Stable ID of the required (prerequisite) task. */
  readonly dependsOn: TaskId;
}

export interface GraphInput {
  readonly tasks: readonly GraphTask[];
  readonly dependencies?: readonly DependencyEdge[];
}

export type MilestoneKind = 'ready' | 'land' | 'wrap-up' | 'merge' | 'complete';

export interface MilestoneNode {
  /** Deterministic human-readable milestone identifier (`<taskId>:<milestone>`). */
  readonly id: string;
  readonly taskId: TaskId;
  readonly milestone: MilestoneKind;
}

export type MilestoneEdgeKind =
  | 'explicit-dependency'
  | 'parent-readiness'
  | 'task-work'
  | 'task-completion'
  | 'child-completion'
  | 'parent-wrap-up'
  | 'parent-merge'
  | 'single-pr-child-landing'
  | 'single-pr-parent-merge';

export interface MilestoneEdge {
  readonly from: MilestoneNode;
  readonly to: MilestoneNode;
  readonly kind: MilestoneEdgeKind;
  /** True when the edge represents an implicit cross-task prerequisite. */
  readonly implicit: boolean;
  readonly reason: string;
}

export interface MilestoneGraph {
  readonly nodes: readonly MilestoneNode[];
  readonly edges: readonly MilestoneEdge[];
}

export type GraphErrorCode =
  | 'invalid-task-id'
  | 'duplicate-task-id'
  | 'invalid-delivery-mode'
  | 'invalid-task-state'
  | 'unknown-parent'
  | 'unknown-task'
  | 'unknown-dependency';

export interface GraphError {
  readonly code: GraphErrorCode;
  readonly taskId: TaskId;
  readonly targetId?: TaskId;
  readonly message: string;
}

export type CycleEdgeKind = 'parent' | MilestoneEdgeKind;

export interface CycleNode {
  readonly id: string;
  readonly taskId: TaskId;
  readonly milestone: MilestoneKind | 'parent';
}

export interface CycleStep {
  readonly from: CycleNode;
  readonly to: CycleNode;
  readonly kind: CycleEdgeKind;
  readonly implicit: boolean;
  readonly reason: string;
}

export type CycleCategory =
  | 'parent'
  | 'dependency'
  | 'implicit-single-pr'
  | 'mixed';

export interface CycleWitness {
  readonly category: CycleCategory;
  /** True when the cycle depends on at least one implicit cross-task edge. */
  readonly hasImplicitEdge: boolean;
  /** Closed sequence of task IDs around the cycle (starts and ends at the same ID). */
  readonly taskIds: readonly TaskId[];
  /** Closed sequence of elementary cycle steps (`steps[0].from` equals `steps.at(-1).to`). */
  readonly steps: readonly CycleStep[];
  /** Concise deterministic description of the cycle chain, including implicit edges. */
  readonly summary: string;
}

export type GraphValidationResult =
  | {
      readonly ok: true;
      readonly errors: readonly [];
      readonly cycles: readonly [];
      readonly milestones: MilestoneGraph;
    }
  | {
      readonly ok: false;
      readonly errors: readonly GraphError[];
      readonly cycles: readonly CycleWitness[];
      readonly milestones: MilestoneGraph;
    };
