import type {
  CycleCategory,
  CycleEdgeKind,
  CycleNode,
  CycleStep,
  CycleWitness,
  DeliveryMode,
  DependencyEdge,
  GraphError,
  GraphInput,
  GraphTask,
  GraphValidationResult,
  MilestoneEdge,
  MilestoneEdgeKind,
  MilestoneGraph,
  MilestoneKind,
  MilestoneNode,
  TaskCompletionState,
  TaskId,
} from './types.js';

const DELIVERY_MODES: ReadonlySet<string> = new Set<DeliveryMode>([
  'none',
  'single-pr',
  'stack',
  'merged',
]);

const TASK_STATES: ReadonlySet<string> = new Set<TaskCompletionState>([
  'open',
  'landed',
  'done',
  'retired',
]);

const MILESTONE_RANK: Readonly<Record<CycleNode['milestone'], number>> = {
  parent: 0,
  ready: 1,
  land: 2,
  'wrap-up': 3,
  merge: 4,
  complete: 5,
};

const CATEGORY_RANK: Readonly<Record<CycleCategory, number>> = {
  parent: 0,
  dependency: 1,
  'implicit-single-pr': 2,
  mixed: 3,
};

const IMPLICIT_CROSS_TASK_KINDS: ReadonlySet<CycleEdgeKind> = new Set<CycleEdgeKind>([
  'parent-readiness',
  'child-completion',
  'single-pr-child-landing',
  'single-pr-parent-merge',
]);

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareCycleNodes(a: CycleNode, b: CycleNode): number {
  return compareStrings(a.taskId, b.taskId) || MILESTONE_RANK[a.milestone] - MILESTONE_RANK[b.milestone];
}

function nodeKey(taskId: TaskId, milestone: CycleNode['milestone']): string {
  return `${taskId}\0${milestone}`;
}

function makeMilestoneNode(taskId: TaskId, milestone: MilestoneKind): MilestoneNode {
  return { id: `${taskId}:${milestone}`, taskId, milestone };
}

function makeParentNode(taskId: TaskId): CycleNode {
  return { id: `${taskId}:parent`, taskId, milestone: 'parent' };
}

/**
 * Checks whether a string is a valid stable task ID:
 * non-empty, no whitespace, and no ASCII control characters.
 */
export function isValidTaskId(id: string): boolean {
  return typeof id === 'string' && id.length > 0 && !/[\s\u0000-\u001f\u007f]/.test(id);
}

function isCompleted(task: GraphTask): boolean {
  const state = task.state ?? 'open';
  return state === 'done' || (state === 'retired' && task.retirementOutcome === 'completed');
}

interface IndexedGraph {
  readonly tasksById: ReadonlyMap<TaskId, GraphTask>;
  readonly sortedTasks: readonly GraphTask[];
  readonly validDependencies: readonly DependencyEdge[];
  readonly errors: readonly GraphError[];
}

function indexAndCheckStructure(input: GraphInput): IndexedGraph {
  const errors: GraphError[] = [];
  const tasksById = new Map<TaskId, GraphTask>();

  for (const task of input.tasks) {
    if (!isValidTaskId(task.id)) {
      errors.push({
        code: 'invalid-task-id',
        taskId: String(task.id),
        message: `Invalid stable task ID ${JSON.stringify(task.id)}.`,
      });
      continue;
    }
    if (tasksById.has(task.id)) {
      errors.push({
        code: 'duplicate-task-id',
        taskId: task.id,
        message: `Duplicate task ID "${task.id}".`,
      });
      continue;
    }
    if (task.delivery !== undefined && !DELIVERY_MODES.has(task.delivery)) {
      errors.push({
        code: 'invalid-delivery-mode',
        taskId: task.id,
        message: `Task "${task.id}" has invalid delivery mode ${JSON.stringify(task.delivery)}.`,
      });
    }
    if (task.state !== undefined && !TASK_STATES.has(task.state)) {
      errors.push({
        code: 'invalid-task-state',
        taskId: task.id,
        message: `Task "${task.id}" has invalid state ${JSON.stringify(task.state)}.`,
      });
    }
    tasksById.set(task.id, task);
  }

  const sortedTasks = [...tasksById.values()].sort((a, b) => compareStrings(a.id, b.id));

  for (const task of sortedTasks) {
    if (task.parentId == null) continue;
    if (!isValidTaskId(task.parentId)) {
      errors.push({
        code: 'invalid-task-id',
        taskId: task.id,
        targetId: String(task.parentId),
        message: `Task "${task.id}" has invalid parent ID ${JSON.stringify(task.parentId)}.`,
      });
    } else if (!tasksById.has(task.parentId)) {
      errors.push({
        code: 'unknown-parent',
        taskId: task.id,
        targetId: task.parentId,
        message: `Task "${task.id}" references unknown parent "${task.parentId}".`,
      });
    }
  }

  const seenDependencies = new Set<string>();
  const validDependencies: DependencyEdge[] = [];

  for (const edge of input.dependencies ?? []) {
    let validEndpoints = true;
    if (!isValidTaskId(edge.taskId)) {
      errors.push({
        code: 'invalid-task-id',
        taskId: String(edge.taskId),
        targetId: typeof edge.dependsOn === 'string' ? edge.dependsOn : undefined,
        message: `Dependency edge has invalid consumer task ID ${JSON.stringify(edge.taskId)}.`,
      });
      validEndpoints = false;
    } else if (!tasksById.has(edge.taskId)) {
      errors.push({
        code: 'unknown-task',
        taskId: edge.taskId,
        targetId: typeof edge.dependsOn === 'string' ? edge.dependsOn : undefined,
        message: `Dependency consumer "${edge.taskId}" does not exist.`,
      });
      validEndpoints = false;
    }

    if (!isValidTaskId(edge.dependsOn)) {
      errors.push({
        code: 'invalid-task-id',
        taskId: typeof edge.taskId === 'string' ? edge.taskId : String(edge.taskId),
        targetId: String(edge.dependsOn),
        message: `Dependency edge for "${edge.taskId}" has invalid target ID ${JSON.stringify(edge.dependsOn)}.`,
      });
      validEndpoints = false;
    } else if (!tasksById.has(edge.dependsOn)) {
      errors.push({
        code: 'unknown-dependency',
        taskId: edge.taskId,
        targetId: edge.dependsOn,
        message: `Task "${edge.taskId}" depends on unknown task "${edge.dependsOn}".`,
      });
      validEndpoints = false;
    }

    if (!validEndpoints) continue;

    const dedupKey = `${edge.taskId}\0${edge.dependsOn}`;
    if (!seenDependencies.has(dedupKey)) {
      seenDependencies.add(dedupKey);
      validDependencies.push(edge);
    }
  }

  validDependencies.sort(
    (a, b) => compareStrings(a.taskId, b.taskId) || compareStrings(a.dependsOn, b.dependsOn),
  );

  errors.sort(
    (a, b) =>
      compareStrings(a.code, b.code) ||
      compareStrings(a.taskId, b.taskId) ||
      compareStrings(a.targetId ?? '', b.targetId ?? '') ||
      compareStrings(a.message, b.message),
  );

  // Deduplicate identical structural errors (e.g. duplicate dangling dependency rows).
  const dedupedErrors: GraphError[] = [];
  for (const error of errors) {
    const prev = dedupedErrors.at(-1);
    if (
      prev &&
      prev.code === error.code &&
      prev.taskId === error.taskId &&
      prev.targetId === error.targetId &&
      prev.message === error.message
    ) {
      continue;
    }
    dedupedErrors.push(error);
  }

  return {
    tasksById,
    sortedTasks,
    validDependencies,
    errors: dedupedErrors,
  };
}

interface DirectedStep {
  readonly fromKey: string;
  readonly toKey: string;
  readonly step: CycleStep;
}

function findStronglyConnectedComponents(
  nodeKeys: readonly string[],
  adjacency: ReadonlyMap<string, readonly DirectedStep[]>,
): string[][] {
  const index = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const components: string[][] = [];
  let nextIndex = 0;

  // Iterative Tarjan avoids call-stack overflows on deep graphs while staying deterministic.
  interface Frame {
    readonly key: string;
    readonly edges: readonly DirectedStep[];
    edgeIndex: number;
  }

  for (const root of nodeKeys) {
    if (index.has(root)) continue;
    const callStack: Frame[] = [];

    const enter = (key: string) => {
      index.set(key, nextIndex);
      lowlink.set(key, nextIndex);
      nextIndex += 1;
      stack.push(key);
      onStack.add(key);
      callStack.push({ key, edges: adjacency.get(key) ?? [], edgeIndex: 0 });
    };

    enter(root);

    while (callStack.length > 0) {
      const frame = callStack[callStack.length - 1]!;
      if (frame.edgeIndex < frame.edges.length) {
        const edge = frame.edges[frame.edgeIndex]!;
        frame.edgeIndex += 1;
        const target = edge.toKey;
        if (!index.has(target)) {
          enter(target);
        } else if (onStack.has(target)) {
          lowlink.set(frame.key, Math.min(lowlink.get(frame.key)!, index.get(target)!));
        }
      } else {
        callStack.pop();
        if (callStack.length > 0) {
          const parentFrame = callStack[callStack.length - 1]!;
          lowlink.set(
            parentFrame.key,
            Math.min(lowlink.get(parentFrame.key)!, lowlink.get(frame.key)!),
          );
        }
        if (lowlink.get(frame.key) === index.get(frame.key)) {
          const component: string[] = [];
          while (true) {
            const member = stack.pop()!;
            onStack.delete(member);
            component.push(member);
            if (member === frame.key) break;
          }
          components.push(component);
        }
      }
    }
  }

  return components;
}

function shortestElementaryCycleFrom(
  startKey: string,
  componentSet: ReadonlySet<string>,
  adjacency: ReadonlyMap<string, readonly DirectedStep[]>,
): CycleStep[] {
  const incomingEdge = new Map<string, DirectedStep>();
  const visited = new Set<string>();
  const queue: string[] = [];

  for (const edge of adjacency.get(startKey) ?? []) {
    if (!componentSet.has(edge.toKey)) continue;
    if (edge.toKey === startKey) return [edge.step];
    if (!visited.has(edge.toKey)) {
      visited.add(edge.toKey);
      incomingEdge.set(edge.toKey, edge);
      queue.push(edge.toKey);
    }
  }

  let head = 0;
  while (head < queue.length) {
    const current = queue[head]!;
    head += 1;
    for (const edge of adjacency.get(current) ?? []) {
      if (!componentSet.has(edge.toKey)) continue;
      if (edge.toKey === startKey) {
        const steps: CycleStep[] = [edge.step];
        let cursor = current;
        while (cursor !== startKey) {
          const prev = incomingEdge.get(cursor)!;
          steps.push(prev.step);
          cursor = prev.fromKey;
        }
        steps.reverse();
        return steps;
      }
      if (!visited.has(edge.toKey)) {
        visited.add(edge.toKey);
        incomingEdge.set(edge.toKey, edge);
        queue.push(edge.toKey);
      }
    }
  }

  throw new Error(`Expected elementary cycle in strongly connected component starting at ${startKey}`);
}

function deriveCycleTaskIds(steps: readonly CycleStep[]): TaskId[] {
  const collapsed: TaskId[] = [];
  const pushTask = (taskId: TaskId) => {
    if (collapsed.at(-1) !== taskId) collapsed.push(taskId);
  };
  pushTask(steps[0]!.from.taskId);
  for (const step of steps) pushTask(step.to.taskId);
  if (collapsed.length === 1) collapsed.push(collapsed[0]!);
  return collapsed;
}

function classifyCycle(steps: readonly CycleStep[]): {
  category: CycleCategory;
  hasImplicitEdge: boolean;
} {
  if (steps.some((step) => step.kind === 'parent')) {
    return { category: 'parent', hasImplicitEdge: false };
  }
  if (
    steps.some(
      (step) => step.kind === 'single-pr-parent-merge' || step.kind === 'single-pr-child-landing',
    )
  ) {
    return { category: 'implicit-single-pr', hasImplicitEdge: true };
  }
  if (steps.some((step) => IMPLICIT_CROSS_TASK_KINDS.has(step.kind))) {
    return { category: 'mixed', hasImplicitEdge: true };
  }
  return { category: 'dependency', hasImplicitEdge: false };
}

/**
 * Formats a CycleWitness into a concise deterministic human-readable explanation
 * that surfaces implicit edges (such as single-PR parent merge edges).
 */
export function formatCycleWitness(cycle: Pick<CycleWitness, 'category' | 'steps'>): string {
  const label =
    cycle.category === 'parent'
      ? 'Parent cycle'
      : cycle.category === 'implicit-single-pr'
        ? 'Implicit single-PR cycle'
        : cycle.category === 'mixed'
          ? 'Parent/dependency cycle'
          : 'Dependency cycle';

  const parts = cycle.steps.map((step) => {
    const tag = step.implicit ? ` [${step.kind}: ${step.reason}]` : ` [${step.kind}]`;
    return `${step.from.id} -> ${step.to.id}${tag}`;
  });
  return `${label}: ${parts.join('; ')}`;
}

function extractCycles(
  nodesByKey: ReadonlyMap<string, CycleNode>,
  edges: readonly DirectedStep[],
): { cycles: CycleWitness[]; cyclicNodeKeys: Set<string> } {
  const sortedNodeKeys = [...nodesByKey.keys()].sort((a, b) =>
    compareCycleNodes(nodesByKey.get(a)!, nodesByKey.get(b)!),
  );

  const adjacency = new Map<string, DirectedStep[]>();
  for (const edge of edges) {
    let list = adjacency.get(edge.fromKey);
    if (!list) {
      list = [];
      adjacency.set(edge.fromKey, list);
    }
    list.push(edge);
  }
  for (const list of adjacency.values()) {
    list.sort(
      (a, b) =>
        compareCycleNodes(a.step.to, b.step.to) ||
        compareStrings(a.step.kind, b.step.kind) ||
        compareStrings(a.step.reason, b.step.reason),
    );
  }

  const components = findStronglyConnectedComponents(sortedNodeKeys, adjacency);
  const cycles: CycleWitness[] = [];
  const cyclicNodeKeys = new Set<string>();

  for (const component of components) {
    const hasSelfLoop =
      component.length === 1 &&
      (adjacency.get(component[0]!) ?? []).some((edge) => edge.toKey === component[0]);
    if (component.length <= 1 && !hasSelfLoop) continue;

    for (const key of component) cyclicNodeKeys.add(key);

    component.sort((a, b) => compareCycleNodes(nodesByKey.get(a)!, nodesByKey.get(b)!));
    const startKey = component[0]!;
    const componentSet = new Set(component);
    const steps = shortestElementaryCycleFrom(startKey, componentSet, adjacency);
    const { category, hasImplicitEdge } = classifyCycle(steps);
    const taskIds = deriveCycleTaskIds(steps);
    const summary = formatCycleWitness({ category, steps });
    cycles.push({ category, hasImplicitEdge, taskIds, steps, summary });
  }

  return { cycles, cyclicNodeKeys };
}

function detectParentCycles(indexed: IndexedGraph): {
  parentCycles: CycleWitness[];
  parentCycleTaskIds: Set<TaskId>;
} {
  const nodesByKey = new Map<string, CycleNode>();
  const edges: DirectedStep[] = [];

  for (const task of indexed.sortedTasks) {
    const node = makeParentNode(task.id);
    const key = nodeKey(task.id, 'parent');
    nodesByKey.set(key, node);
    if (task.parentId != null && indexed.tasksById.has(task.parentId)) {
      const parentNode = makeParentNode(task.parentId);
      const parentKey = nodeKey(task.parentId, 'parent');
      edges.push({
        fromKey: key,
        toKey: parentKey,
        step: {
          from: node,
          to: parentNode,
          kind: 'parent',
          implicit: false,
          reason: `${task.id} has parent ${task.parentId}`,
        },
      });
    }
  }

  const { cycles, cyclicNodeKeys } = extractCycles(nodesByKey, edges);
  const parentCycleTaskIds = new Set<TaskId>();
  for (const key of cyclicNodeKeys) {
    const node = nodesByKey.get(key);
    if (node) parentCycleTaskIds.add(node.taskId);
  }

  return { parentCycles: cycles, parentCycleTaskIds };
}

function buildMilestoneGraphFromIndexed(
  indexed: IndexedGraph,
  parentCycleTaskIds: ReadonlySet<TaskId>,
): {
  milestones: MilestoneGraph;
  nodesByKey: Map<string, MilestoneNode>;
  directedSteps: DirectedStep[];
} {
  const { tasksById, sortedTasks, validDependencies } = indexed;
  const nodesByKey = new Map<string, MilestoneNode>();
  const edgeMap = new Map<string, MilestoneEdge>();

  const ensureNode = (taskId: TaskId, milestone: MilestoneKind): MilestoneNode => {
    const key = nodeKey(taskId, milestone);
    let node = nodesByKey.get(key);
    if (!node) {
      node = makeMilestoneNode(taskId, milestone);
      nodesByKey.set(key, node);
    }
    return node;
  };

  const addEdge = (
    fromTaskId: TaskId,
    fromMilestone: MilestoneKind,
    toTaskId: TaskId,
    toMilestone: MilestoneKind,
    kind: MilestoneEdgeKind,
    implicit: boolean,
    reason: string,
  ) => {
    const from = ensureNode(fromTaskId, fromMilestone);
    const to = ensureNode(toTaskId, toMilestone);
    const key = `${nodeKey(fromTaskId, fromMilestone)}\u0001${nodeKey(toTaskId, toMilestone)}\u0001${kind}`;
    if (!edgeMap.has(key)) {
      edgeMap.set(key, { from, to, kind, implicit, reason });
    }
  };

  const validParentOf = (task: GraphTask): GraphTask | undefined => {
    if (task.parentId == null) return undefined;
    if (parentCycleTaskIds.has(task.id) && parentCycleTaskIds.has(task.parentId)) return undefined;
    return tasksById.get(task.parentId);
  };

  const requiredChildrenByParent = new Map<TaskId, GraphTask[]>();
  for (const task of sortedTasks) {
    const parent = validParentOf(task);
    if (!parent || task.required === false) continue;
    let list = requiredChildrenByParent.get(parent.id);
    if (!list) {
      list = [];
      requiredChildrenByParent.set(parent.id, list);
    }
    list.push(task);
  }

  const isSinglePrChild = (task: GraphTask): boolean => {
    const parent = validParentOf(task);
    return parent !== undefined && (parent.delivery ?? 'none') === 'single-pr' && task.required !== false;
  };

  function matchesScope(task: GraphTask, parent: GraphTask): boolean {
    return !!parent.runId && !!parent.integrationRef &&
      (task.runId === undefined || task.runId === parent.runId) &&
      (task.integrationRef === undefined || task.integrationRef === parent.integrationRef);
  }

  function isLanded(task: GraphTask): boolean {
    if (isCompleted(task)) return true;
    const parent = validParentOf(task);
    return task.state === 'landed' && parent?.delivery === 'single-pr' && matchesScope(task, parent);
  }

  const sharesSinglePrIntegrationScope = (consumer: GraphTask, dependency: GraphTask): boolean => {
    if (consumer.id === dependency.id) return false;
    const consumerParent = validParentOf(consumer);
    const dependencyParent = validParentOf(dependency);
    if (!consumerParent || !dependencyParent || consumerParent.id !== dependencyParent.id) {
      return false;
    }
    if ((consumerParent.delivery ?? 'none') !== 'single-pr') return false;
    if (dependency.required === false) return false;

    return matchesScope(consumer, consumerParent) && matchesScope(dependency, dependencyParent);
  };

  // Ensure baseline milestones exist for every indexed task and wire lifecycle/hierarchy edges.
  for (const task of sortedTasks) {
    const parent = validParentOf(task);
    const delivery = task.delivery ?? 'none';
    const requiredChildren = requiredChildrenByParent.get(task.id) ?? [];
    const hasChildren = requiredChildren.length > 0;
    const needsWrapUp = hasChildren || delivery === 'single-pr';

    ensureNode(task.id, 'ready');
    ensureNode(task.id, 'land');
    ensureNode(task.id, 'complete');
    if (needsWrapUp) ensureNode(task.id, 'wrap-up');
    if (delivery === 'single-pr') ensureNode(task.id, 'merge');

    if (parent && !isCompleted(task) && !isCompleted(parent)) {
      addEdge(
        task.id,
        'ready',
        parent.id,
        'ready',
        'parent-readiness',
        true,
        `child ${task.id} waits for parent ${parent.id} readiness`,
      );
    }

    if (!isLanded(task)) {
      if (hasChildren) {
        if (delivery === 'single-pr') {
          addEdge(
            task.id,
            'land',
            task.id,
            'merge',
            'parent-merge',
            false,
            `${task.id} delivery requires parent merge`,
          );
        } else {
          addEdge(
            task.id,
            'land',
            task.id,
            'wrap-up',
            'parent-wrap-up',
            false,
            `${task.id} delivery requires parent wrap-up`,
          );
        }
      } else {
        addEdge(
          task.id,
          'land',
          task.id,
          'ready',
          'task-work',
          false,
          `${task.id} landing requires ${task.id} to be ready`,
        );
      }
    }

    if (needsWrapUp && !isCompleted(task)) {
      addEdge(
        task.id,
        'wrap-up',
        task.id,
        'ready',
        'parent-wrap-up',
        false,
        `${task.id} wrap-up requires ${task.id} to be ready`,
      );
      for (const child of requiredChildren) {
        if (delivery === 'single-pr') {
          if (!isLanded(child)) {
            addEdge(
              task.id,
              'wrap-up',
              child.id,
              'land',
              'single-pr-child-landing',
              true,
              `single-PR parent ${task.id} wrap-up requires child ${child.id} to land`,
            );
          }
        } else if (!isCompleted(child)) {
          addEdge(
            task.id,
            'wrap-up',
            child.id,
            'complete',
            'child-completion',
            true,
            `parent ${task.id} wrap-up requires child ${child.id} completion`,
          );
        }
      }
    }

    if (delivery === 'single-pr' && !isCompleted(task)) {
      addEdge(
        task.id,
        'merge',
        task.id,
        'wrap-up',
        'parent-merge',
        false,
        `single-PR parent ${task.id} merge requires wrap-up`,
      );
    }

    if (!isCompleted(task)) {
      if (isSinglePrChild(task) && parent && !isCompleted(parent)) {
        addEdge(
          task.id,
          'complete',
          parent.id,
          'merge',
          'single-pr-parent-merge',
          true,
          `single-PR child ${task.id} completes only when parent ${parent.id} merges`,
        );
      } else if (delivery === 'single-pr') {
        addEdge(
          task.id,
          'complete',
          task.id,
          'merge',
          'parent-merge',
          false,
          `single-PR parent ${task.id} completes when merged`,
        );
      } else if (hasChildren) {
        addEdge(
          task.id,
          'complete',
          task.id,
          'wrap-up',
          'parent-wrap-up',
          false,
          `parent ${task.id} completes after wrap-up`,
        );
      } else {
        addEdge(
          task.id,
          'complete',
          task.id,
          'land',
          'task-completion',
          false,
          `${task.id} completion requires ${task.id} delivery`,
        );
      }
    }
  }

  // Wire explicit dependency edges (pruning already satisfied waits per LLP 0009).
  for (const edge of validDependencies) {
    const consumer = tasksById.get(edge.taskId)!;
    const dependency = tasksById.get(edge.dependsOn)!;

    if (consumer.id === dependency.id) {
      addEdge(
        consumer.id,
        'ready',
        consumer.id,
        'ready',
        'explicit-dependency',
        false,
        `${consumer.id} cannot depend on itself`,
      );
      continue;
    }

    if (sharesSinglePrIntegrationScope(consumer, dependency)) {
      if (!isLanded(dependency)) {
        addEdge(
          consumer.id,
          'ready',
          dependency.id,
          'land',
          'explicit-dependency',
          false,
          `${consumer.id} waits for single-PR sibling ${dependency.id} to land`,
        );
      }
      continue;
    }

    if (!isCompleted(dependency)) {
      const depParent = validParentOf(dependency);
      const consumerParent = validParentOf(consumer);
      const reason = isSinglePrChild(dependency)
        ? depParent && consumerParent && depParent.id === consumerParent.id
          ? `${consumer.id} waits for ${dependency.id} completion (different integration ref or run)`
          : `${consumer.id} waits for ${dependency.id} completion (external consumer of single-PR child)`
        : `${consumer.id} waits for ${dependency.id} completion`;

      addEdge(
        consumer.id,
        'ready',
        dependency.id,
        'complete',
        'explicit-dependency',
        false,
        reason,
      );
    }
  }

  const nodes = [...nodesByKey.values()].sort(compareCycleNodes);
  const edges = [...edgeMap.values()].sort(
    (a, b) =>
      compareCycleNodes(a.from, b.from) ||
      compareCycleNodes(a.to, b.to) ||
      compareStrings(a.kind, b.kind),
  );

  const directedSteps: DirectedStep[] = edges.map((edge) => ({
    fromKey: nodeKey(edge.from.taskId, edge.from.milestone),
    toKey: nodeKey(edge.to.taskId, edge.to.milestone),
    step: edge,
  }));

  return {
    milestones: { nodes, edges },
    nodesByKey,
    directedSteps,
  };
}

function compareCycleWitnesses(a: CycleWitness, b: CycleWitness): number {
  const catDiff = CATEGORY_RANK[a.category] - CATEGORY_RANK[b.category];
  if (catDiff !== 0) return catDiff;
  const tasksDiff = compareStrings(a.taskIds.join('\0'), b.taskIds.join('\0'));
  if (tasksDiff !== 0) return tasksDiff;
  const stepsA = a.steps.map((s) => `${s.from.id}->${s.to.id}:${s.kind}`).join('\0');
  const stepsB = b.steps.map((s) => `${s.from.id}->${s.to.id}:${s.kind}`).join('\0');
  return compareStrings(stepsA, stepsB);
}

/**
 * Builds the deterministic milestone dependency graph for the given input.
 * Excludes already satisfied waits and reflects implicit single-PR delivery prerequisites (LLP 0009).
 */
export function buildMilestoneGraph(input: GraphInput): MilestoneGraph {
  const indexed = indexAndCheckStructure(input);
  const { parentCycleTaskIds } = detectParentCycles(indexed);
  return buildMilestoneGraphFromIndexed(indexed, parentCycleTaskIds).milestones;
}

/**
 * Pure deterministic graph validator for Ledger v2 planning & delivery graphs (LLP 0009 / LLP 0011 F2).
 *
 * Checks:
 * 1. Stable ID validity, uniqueness, and reference integrity.
 * 2. Parent hierarchy cycles.
 * 3. Explicit dependency cycles, parent/child mixed cycles, and implicit single-PR external consumer waits.
 */
export function validateGraph(input: GraphInput): GraphValidationResult {
  const indexed = indexAndCheckStructure(input);
  const { parentCycles, parentCycleTaskIds } = detectParentCycles(indexed);
  const { milestones, nodesByKey, directedSteps } = buildMilestoneGraphFromIndexed(
    indexed,
    parentCycleTaskIds,
  );
  const { cycles: milestoneCycles } = extractCycles(nodesByKey, directedSteps);

  const cycles = [...parentCycles, ...milestoneCycles].sort(compareCycleWitnesses);

  if (indexed.errors.length === 0 && cycles.length === 0) {
    return {
      ok: true,
      errors: [],
      cycles: [],
      milestones,
    };
  }

  return {
    ok: false,
    errors: indexed.errors,
    cycles,
    milestones,
  };
}
