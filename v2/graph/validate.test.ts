import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  buildMilestoneGraph,
  formatCycleWitness,
  isValidTaskId,
  validateGraph,
  type CycleWitness,
  type DependencyEdge,
  type GraphInput,
  type GraphTask,
} from './index.js';

function assertClosedElementaryWitness(witness: CycleWitness) {
  assert.ok(witness.steps.length >= 1, 'cycle witness must contain at least one step');
  assert.equal(
    witness.steps[0]!.from.id,
    witness.steps.at(-1)!.to.id,
    'cycle witness steps must close at the starting milestone',
  );
  const visitedFrom = new Set<string>();
  for (let i = 0; i < witness.steps.length; i += 1) {
    const step = witness.steps[i]!;
    assert.ok(!visitedFrom.has(step.from.id), `non-elementary cycle repeats ${step.from.id}`);
    visitedFrom.add(step.from.id);
    const next = witness.steps[(i + 1) % witness.steps.length]!;
    assert.equal(step.to.id, next.from.id, `disconnected step at index ${i}`);
    assert.ok(step.reason.length > 0, 'step must include a human-readable reason');
  }
  assert.ok(witness.taskIds.length >= 2, 'taskIds must form a closed loop');
  assert.equal(witness.taskIds[0], witness.taskIds.at(-1), 'taskIds must start and end at same ID');
  assert.equal(witness.summary, formatCycleWitness(witness));
}

describe('v2/graph stable IDs and structural validation', () => {
  test('accepts empty graph and valid DAGs across delivery modes', () => {
    assert.equal(validateGraph({ tasks: [] }).ok, true);

    const dag: GraphInput = {
      tasks: [
        { id: 'feat-1', delivery: 'single-pr', runId: 'run', integrationRef: 'ref', title: 'Single PR parent' },
        { id: 'c1', parentId: 'feat-1' },
        { id: 'c2', parentId: 'feat-1' },
        { id: 'c3', parentId: 'feat-1' },
        { id: 'feat-2', delivery: 'merged' },
        { id: 'm1', parentId: 'feat-2' },
        { id: 'm2', parentId: 'feat-2' },
        { id: 'feat-3', delivery: 'stack' },
        { id: 's1', parentId: 'feat-3' },
        { id: 's2', parentId: 'feat-3' },
        { id: 'ext' },
      ],
      dependencies: [
        // Diamond among single-pr siblings sharing parent's integration ref.
        { taskId: 'c2', dependsOn: 'c1' },
        { taskId: 'c3', dependsOn: 'c1' },
        { taskId: 'c3', dependsOn: 'c2' },
        // External consumer waits on single-pr child (one-way, no cycle back).
        { taskId: 'ext', dependsOn: 'c1' },
        // Stack and merged dependencies.
        { taskId: 'm2', dependsOn: 'm1' },
        { taskId: 's2', dependsOn: 's1' },
      ],
    };

    const result = validateGraph(dag);
    assert.equal(result.ok, true);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.cycles, []);
    assert.ok(result.milestones.nodes.length > 0);
    assert.ok(result.milestones.edges.length > 0);
  });

  test('binds strictly by stable ID even when titles collide or change (LLP 0009)', () => {
    // Archived original task and revived task share the same title/slug, distinct stable IDs.
    const graph: GraphInput = {
      tasks: [
        { id: 'task-original-1', title: 'export-invoices', state: 'retired', retirementOutcome: 'completed' },
        { id: 'task-revived-2', title: 'export-invoices', state: 'open' },
        { id: 'consumer', title: 'downstream' },
      ],
      dependencies: [
        // Consumer stays bound to original completed incarnation; revived task depends on consumer.
        { taskId: 'consumer', dependsOn: 'task-original-1' },
        { taskId: 'task-revived-2', dependsOn: 'consumer' },
      ],
    };

    const result = validateGraph(graph);
    assert.equal(result.ok, true);

    // Renaming titles never changes graph validation or milestone edges.
    const renamed = validateGraph({
      ...graph,
      tasks: graph.tasks.map((t, i) => ({ ...t, title: `renamed-${i}` })),
    });
    assert.deepEqual(renamed, result);
  });

  test('supports printable stable IDs containing colons without milestone key collisions', () => {
    const graph: GraphInput = {
      tasks: [{ id: 'a' }, { id: 'a:ready' }, { id: 'repo:task/1' }],
      dependencies: [
        { taskId: 'a:ready', dependsOn: 'a' },
        { taskId: 'repo:task/1', dependsOn: 'a:ready' },
      ],
    };
    const result = validateGraph(graph);
    assert.equal(result.ok, true);
  });

  test('rejects invalid IDs, duplicate IDs, unknown parents, unknown dependencies, and invalid enums', () => {
    assert.equal(isValidTaskId('task-1'), true);
    assert.equal(isValidTaskId(''), false);
    assert.equal(isValidTaskId('  '), false);
    assert.equal(isValidTaskId('task 1'), false);
    assert.equal(isValidTaskId('task\0id'), false);
    assert.equal(isValidTaskId('task\nid'), false);

    const result = validateGraph({
      tasks: [
        { id: '' },
        { id: 'ok', parentId: 'missing-parent' },
        { id: 'ok', title: 'duplicate' },
        {
          id: 'bad-enums',
          delivery: 'invalid' as unknown as GraphTask['delivery'],
          state: 'bogus' as unknown as GraphTask['state'],
        },
      ],
      dependencies: [
        { taskId: 'ok', dependsOn: 'missing-dep' },
        { taskId: 'missing-consumer', dependsOn: 'ok' },
        { taskId: 'ok', dependsOn: 'bad id' },
      ],
    });

    assert.equal(result.ok, false);
    const codes = result.errors.map((e) => e.code);
    assert.ok(codes.includes('invalid-task-id'));
    assert.ok(codes.includes('duplicate-task-id'));
    assert.ok(codes.includes('unknown-parent'));
    assert.ok(codes.includes('unknown-task'));
    assert.ok(codes.includes('unknown-dependency'));
    assert.ok(codes.includes('invalid-delivery-mode'));
    assert.ok(codes.includes('invalid-task-state'));
  });
});

describe('v2/graph parent hierarchy cycles', () => {
  test('rejects self-parenting with closed witness', () => {
    const result = validateGraph({
      tasks: [{ id: 'a', parentId: 'a' }],
    });
    assert.equal(result.ok, false);
    assert.equal(result.cycles.length, 1);
    const [cycle] = result.cycles;
    assert.equal(cycle!.category, 'parent');
    assert.equal(cycle!.hasImplicitEdge, false);
    assert.deepEqual(cycle!.taskIds, ['a', 'a']);
    assertClosedElementaryWitness(cycle!);
  });

  test('rejects multi-node parent cycles and excludes non-cycle descendants from witness', () => {
    const result = validateGraph({
      tasks: [
        { id: 'tail-child', parentId: 'b' },
        { id: 'c', parentId: 'a' },
        { id: 'a', parentId: 'b' },
        { id: 'b', parentId: 'c' },
      ],
    });
    assert.equal(result.ok, false);
    assert.equal(result.cycles.length, 1);
    const [cycle] = result.cycles;
    assert.equal(cycle!.category, 'parent');
    assert.deepEqual(cycle!.taskIds, ['a', 'b', 'c', 'a']);
    assert.ok(!cycle!.taskIds.includes('tail-child'));
    assertClosedElementaryWitness(cycle!);
  });

  test('reports both parent cycles and unrelated explicit dependency cycles without duplication', () => {
    const result = validateGraph({
      tasks: [
        { id: 'p1', parentId: 'p2' },
        { id: 'p2', parentId: 'p1' },
        { id: 'd1' },
        { id: 'd2' },
      ],
      dependencies: [
        { taskId: 'd1', dependsOn: 'd2' },
        { taskId: 'd2', dependsOn: 'd1' },
      ],
    });
    assert.equal(result.ok, false);
    assert.equal(result.cycles.length, 2);
    assert.equal(result.cycles[0]!.category, 'parent');
    assert.deepEqual(result.cycles[0]!.taskIds, ['p1', 'p2', 'p1']);
    assert.equal(result.cycles[1]!.category, 'dependency');
    assert.deepEqual(result.cycles[1]!.taskIds, ['d1', 'd2', 'd1']);
    for (const cycle of result.cycles) assertClosedElementaryWitness(cycle);
  });
});

describe('v2/graph explicit dependency and mixed parent/dependency cycles', () => {
  test('rejects direct self-dependency (including on done tasks and single-PR children)', () => {
    for (const task of [
      { id: 'a', state: 'open' as const },
      { id: 'a', state: 'done' as const },
    ]) {
      const result = validateGraph({
        tasks: [task],
        dependencies: [{ taskId: 'a', dependsOn: 'a' }],
      });
      assert.equal(result.ok, false);
      assert.equal(result.cycles.length, 1);
      assert.equal(result.cycles[0]!.category, 'dependency');
      assert.deepEqual(result.cycles[0]!.taskIds, ['a', 'a']);
      assertClosedElementaryWitness(result.cycles[0]!);
    }

    const singlePrSelf = validateGraph({
      tasks: [
        { id: 'p', delivery: 'single-pr', runId: 'run', integrationRef: 'ref' },
        { id: 'a1', parentId: 'p' },
      ],
      dependencies: [{ taskId: 'a1', dependsOn: 'a1' }],
    });
    assert.equal(singlePrSelf.ok, false);
    assert.equal(singlePrSelf.cycles.length, 1);
    assert.equal(singlePrSelf.cycles[0]!.category, 'dependency');
    assert.deepEqual(singlePrSelf.cycles[0]!.taskIds, ['a1', 'a1']);
  });

  test('rejects explicit 2-node and 3-node dependency cycles and multiple disjoint cycles', () => {
    const result = validateGraph({
      tasks: [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'x' }, { id: 'y' }],
      dependencies: [
        { taskId: 'a', dependsOn: 'b' },
        { taskId: 'b', dependsOn: 'c' },
        { taskId: 'c', dependsOn: 'a' },
        { taskId: 'x', dependsOn: 'y' },
        { taskId: 'y', dependsOn: 'x' },
      ],
    });
    assert.equal(result.ok, false);
    assert.equal(result.cycles.length, 2);
    assert.deepEqual(result.cycles[0]!.taskIds, ['a', 'b', 'c', 'a']);
    assert.deepEqual(result.cycles[1]!.taskIds, ['x', 'y', 'x']);
    assert.equal(result.cycles[0]!.category, 'dependency');
    assert.equal(result.cycles[0]!.hasImplicitEdge, false);
    for (const cycle of result.cycles) assertClosedElementaryWitness(cycle);
  });

  test('rejects mutual sibling dependency cycle under single-PR parent', () => {
    const result = validateGraph({
      tasks: [
        { id: 'p', delivery: 'single-pr', runId: 'run', integrationRef: 'ref' },
        { id: 'a1', parentId: 'p' },
        { id: 'a2', parentId: 'p' },
      ],
      dependencies: [
        { taskId: 'a1', dependsOn: 'a2' },
        { taskId: 'a2', dependsOn: 'a1' },
      ],
    });
    assert.equal(result.ok, false);
    assert.equal(result.cycles.length, 1);
    assert.equal(result.cycles[0]!.category, 'dependency');
    assert.deepEqual(result.cycles[0]!.taskIds, ['a1', 'a2', 'a1']);
    assertClosedElementaryWitness(result.cycles[0]!);
  });

  test('rejects child depending on its own parent or ancestor', () => {
    const result = validateGraph({
      tasks: [
        { id: 'gp' },
        { id: 'p', parentId: 'gp' },
        { id: 'c', parentId: 'p' },
      ],
      dependencies: [{ taskId: 'c', dependsOn: 'gp' }],
    });
    assert.equal(result.ok, false);
    assert.equal(result.cycles.length, 1);
    const [cycle] = result.cycles;
    assert.equal(cycle!.category, 'mixed');
    assert.equal(cycle!.hasImplicitEdge, true);
    assert.deepEqual(cycle!.taskIds, ['c', 'gp', 'p', 'c']);
    assertClosedElementaryWitness(cycle!);
  });

  test('rejects parent depending on its own child or transitively via external task', () => {
    const direct = validateGraph({
      tasks: [
        { id: 'p', delivery: 'merged' },
        { id: 'c', parentId: 'p' },
      ],
      dependencies: [{ taskId: 'p', dependsOn: 'c' }],
    });
    assert.equal(direct.ok, false);
    assert.equal(direct.cycles.length, 1);
    assert.equal(direct.cycles[0]!.category, 'mixed');
    assert.deepEqual(direct.cycles[0]!.taskIds, ['c', 'p', 'c']);
    assertClosedElementaryWitness(direct.cycles[0]!);

    const indirect = validateGraph({
      tasks: [
        { id: 'p', delivery: 'none' },
        { id: 'c', parentId: 'p' },
        { id: 'x' },
      ],
      dependencies: [
        { taskId: 'p', dependsOn: 'x' },
        { taskId: 'x', dependsOn: 'c' },
      ],
    });
    assert.equal(indirect.ok, false);
    assert.equal(indirect.cycles.length, 1);
    assert.equal(indirect.cycles[0]!.category, 'mixed');
    assert.deepEqual(indirect.cycles[0]!.taskIds, ['c', 'p', 'x', 'c']);
    assertClosedElementaryWitness(indirect.cycles[0]!);
  });

  test('rejects external task waiting on parent while child waits on external task', () => {
    const result = validateGraph({
      tasks: [
        { id: 'p', delivery: 'merged' },
        { id: 'c', parentId: 'p' },
        { id: 'b' },
      ],
      dependencies: [
        { taskId: 'b', dependsOn: 'p' },
        { taskId: 'c', dependsOn: 'b' },
      ],
    });
    assert.equal(result.ok, false);
    assert.equal(result.cycles.length, 1);
    assert.equal(result.cycles[0]!.category, 'mixed');
    assert.deepEqual(result.cycles[0]!.taskIds, ['b', 'p', 'c', 'b']);
    assertClosedElementaryWitness(result.cycles[0]!);
  });
});

describe('v2/graph implicit single-PR external consumer wait (LLP 0009)', () => {
  test('rejects canonical LLP 0009 cycle: B waits for A1, A2 waits for B under single-PR parent P', () => {
    const graph: GraphInput = {
      tasks: [
        { id: 'P', delivery: 'single-pr', runId: 'run', integrationRef: 'ref' },
        { id: 'A1', parentId: 'P' },
        { id: 'A2', parentId: 'P' },
        { id: 'B' },
      ],
      dependencies: [
        { taskId: 'B', dependsOn: 'A1' },
        { taskId: 'A2', dependsOn: 'B' },
      ],
    };

    const result = validateGraph(graph);
    assert.equal(result.ok, false);
    assert.equal(result.errors.length, 0);
    assert.equal(result.cycles.length, 1);

    const [cycle] = result.cycles;
    assert.equal(cycle!.category, 'implicit-single-pr');
    assert.equal(cycle!.hasImplicitEdge, true);
    assert.deepEqual(cycle!.taskIds, ['A1', 'P', 'A2', 'B', 'A1']);
    assertClosedElementaryWitness(cycle!);

    // Must explicitly witness the implicit single-PR parent merge and child landing edges.
    assert.ok(
      cycle!.steps.some(
        (s) =>
          s.kind === 'single-pr-parent-merge' &&
          s.implicit &&
          s.from.taskId === 'A1' &&
          s.from.milestone === 'complete' &&
          s.to.taskId === 'P' &&
          s.to.milestone === 'merge',
      ),
      'witness must include implicit A1:complete -> P:merge edge',
    );
    assert.ok(
      cycle!.steps.some(
        (s) =>
          s.kind === 'single-pr-child-landing' &&
          s.implicit &&
          s.from.taskId === 'P' &&
          s.from.milestone === 'wrap-up' &&
          s.to.taskId === 'A2' &&
          s.to.milestone === 'land',
      ),
      'witness must include implicit P:wrap-up -> A2:land edge',
    );
    assert.match(cycle!.summary, /single-pr-parent-merge/);
    assert.match(cycle!.summary, /A1:complete -> P:merge/);
  });

  test('allows the same B -> A1 / A2 -> B topology when delivery is none, merged, or stack', () => {
    for (const delivery of ['none', 'merged', 'stack'] as const) {
      const result = validateGraph({
        tasks: [
          { id: 'P', delivery },
          { id: 'A1', parentId: 'P' },
          { id: 'A2', parentId: 'P' },
          { id: 'B' },
        ],
        dependencies: [
          { taskId: 'B', dependsOn: 'A1' },
          { taskId: 'A2', dependsOn: 'B' },
        ],
      });
      assert.equal(result.ok, true, `expected delivery=${delivery} to be acyclic`);
    }
  });

  test('allows the corrected split when B joins P on the same single-PR integration ref', () => {
    const result = validateGraph({
      tasks: [
        { id: 'P', delivery: 'single-pr', integrationRef: 'refs/heads/int-p', runId: 'run-1' },
        { id: 'A1', parentId: 'P' },
        { id: 'B', parentId: 'P' },
        { id: 'A2', parentId: 'P' },
      ],
      dependencies: [
        { taskId: 'B', dependsOn: 'A1' },
        { taskId: 'A2', dependsOn: 'B' },
      ],
    });
    assert.equal(result.ok, true);

    // Verify B -> A1 resolved to A1:land rather than A1:complete.
    const bWait = result.milestones.edges.find(
      (e) => e.from.taskId === 'B' && e.to.taskId === 'A1' && e.kind === 'explicit-dependency',
    );
    assert.ok(bWait);
    assert.equal(bWait.to.milestone, 'land');
  });

  test('enforces same integrationRef and runId for single-PR sibling landing eligibility', () => {
    const differentRef = validateGraph({
      tasks: [
        { id: 'P', delivery: 'single-pr', integrationRef: 'refs/heads/int-1', runId: 'run-1' },
        { id: 'A1', parentId: 'P', integrationRef: 'refs/heads/int-1' },
        { id: 'A2', parentId: 'P', integrationRef: 'refs/heads/int-2' },
      ],
      dependencies: [{ taskId: 'A2', dependsOn: 'A1' }],
    });
    assert.equal(differentRef.ok, false);
    assert.equal(differentRef.cycles[0]!.category, 'implicit-single-pr');
    assertClosedElementaryWitness(differentRef.cycles[0]!);

    const differentRun = validateGraph({
      tasks: [
        { id: 'P', delivery: 'single-pr', integrationRef: 'refs/heads/int-1', runId: 'run-1' },
        { id: 'A1', parentId: 'P', runId: 'run-1' },
        { id: 'A2', parentId: 'P', runId: 'run-2' },
      ],
      dependencies: [{ taskId: 'A2', dependsOn: 'A1' }],
    });
    assert.equal(differentRun.ok, false);
    assert.equal(differentRun.cycles[0]!.category, 'implicit-single-pr');
    assertClosedElementaryWitness(differentRun.cycles[0]!);
  });

  test('a landing alone never releases an external consumer, while done/retired or landed A2 breaks the cycle', () => {
    // A1 already landed, NOT done: external consumer B still waits on A1 completion -> STILL a cycle!
    const a1Landed = validateGraph({
      tasks: [
        { id: 'P', delivery: 'single-pr', runId: 'run', integrationRef: 'ref' },
        { id: 'A1', parentId: 'P', state: 'landed' },
        { id: 'A2', parentId: 'P', state: 'open' },
        { id: 'B', state: 'open' },
      ],
      dependencies: [
        { taskId: 'B', dependsOn: 'A1' },
        { taskId: 'A2', dependsOn: 'B' },
      ],
    });
    assert.equal(a1Landed.ok, false);
    assert.equal(a1Landed.cycles[0]!.category, 'implicit-single-pr');
    assertClosedElementaryWitness(a1Landed.cycles[0]!);

    // A1 done or retired: B's wait is already satisfied -> acyclic!
    for (const state of ['done', 'retired'] as const) {
      const a1Finished = validateGraph({
        tasks: [
          { id: 'P', delivery: 'single-pr', runId: 'run', integrationRef: 'ref' },
          { id: 'A1', parentId: 'P', state, retirementOutcome: 'completed' },
          { id: 'A2', parentId: 'P', state: 'open' },
          { id: 'B', state: 'open' },
        ],
        dependencies: [
          { taskId: 'B', dependsOn: 'A1' },
          { taskId: 'A2', dependsOn: 'B' },
        ],
      });
      assert.equal(a1Finished.ok, true, `expected A1 state=${state} to satisfy B's wait`);
    }

    // A2 already landed: P no longer waits on A2 to land -> acyclic!
    const a2Landed = validateGraph({
      tasks: [
        { id: 'P', delivery: 'single-pr', runId: 'run', integrationRef: 'ref' },
        { id: 'A1', parentId: 'P', state: 'open' },
        { id: 'A2', parentId: 'P', state: 'landed' },
        { id: 'B', state: 'open' },
      ],
      dependencies: [
        { taskId: 'B', dependsOn: 'A1' },
        { taskId: 'A2', dependsOn: 'B' },
      ],
    });
    assert.equal(a2Landed.ok, true);

    // A2 optional (required: false): P merge does not wait on A2 -> acyclic!
    const a2Optional = validateGraph({
      tasks: [
        { id: 'P', delivery: 'single-pr', runId: 'run', integrationRef: 'ref' },
        { id: 'A1', parentId: 'P' },
        { id: 'A2', parentId: 'P', required: false },
        { id: 'B' },
      ],
      dependencies: [
        { taskId: 'B', dependsOn: 'A1' },
        { taskId: 'A2', dependsOn: 'B' },
      ],
    });
    assert.equal(a2Optional.ok, true);

    // An archived prerequisite must still block unless completion was verified.
    for (const retirementOutcome of ['abandoned', 'unknown', undefined] as const) {
      const edge = { taskId: 'B', dependsOn: 'A1', satisfied: true };
      const blocked = validateGraph({
        tasks: [{ id: 'A1', state: 'retired', retirementOutcome }, { id: 'B' }],
        dependencies: [edge],
      });
      assert.ok(blocked.milestones.edges.some(e => e.from.taskId === 'B' && e.to.taskId === 'A1'));
    }
  });

  test('missing or stale integration scope cannot release a sibling', () => {
    for (const runId of [undefined, 'new-run']) {
      const graph = validateGraph({
        tasks: [
          { id: 'P', delivery: 'single-pr', runId, integrationRef: 'ref' },
          { id: 'A', parentId: 'P', state: 'landed', runId: runId && 'old-run' },
          { id: 'B', parentId: 'P', runId: runId && 'old-run' },
        ],
        dependencies: [{ taskId: 'B', dependsOn: 'A' }],
      });
      assert.ok(graph.milestones.edges.some(e => e.from.taskId === 'B' && e.to.id === 'A:complete'));
    }
  });

  test('detects cross-parent deadlock between two single-PR parents (even when one child landed)', () => {
    const graph: GraphInput = {
      tasks: [
        { id: 'P', delivery: 'single-pr', runId: 'run', integrationRef: 'ref' },
        { id: 'P1', parentId: 'P' },
        { id: 'P2', parentId: 'P' },
        { id: 'Q', delivery: 'single-pr', runId: 'run', integrationRef: 'ref' },
        { id: 'Q1', parentId: 'Q', state: 'landed' },
        { id: 'Q2', parentId: 'Q' },
      ],
      dependencies: [
        { taskId: 'Q2', dependsOn: 'P1' },
        { taskId: 'P2', dependsOn: 'Q1' },
      ],
    };

    const result = validateGraph(graph);
    assert.equal(result.ok, false);
    assert.equal(result.cycles.length, 1);
    const [cycle] = result.cycles;
    assert.equal(cycle!.category, 'implicit-single-pr');
    assert.deepEqual(cycle!.taskIds, ['P', 'P2', 'Q1', 'Q', 'Q2', 'P1', 'P']);
    assertClosedElementaryWitness(cycle!);

    const mergeEdges = cycle!.steps.filter((s) => s.kind === 'single-pr-parent-merge');
    assert.equal(mergeEdges.length, 2);

    // Switching both parents to 'merged' breaks the implicit deadlock.
    const asMerged = validateGraph({
      ...graph,
      tasks: graph.tasks.map((t) =>
        t.id === 'P' || t.id === 'Q' ? { ...t, delivery: 'merged' as const } : t,
      ),
    });
    assert.equal(asMerged.ok, true);
  });

  test('detects multi-hop external consumer chain under single-PR and handles empty single-PR parent', () => {
    assert.equal(validateGraph({ tasks: [{ id: 'empty-pr', delivery: 'single-pr', runId: 'run', integrationRef: 'ref' }] }).ok, true);

    const multiHop = validateGraph({
      tasks: [
        { id: 'P', delivery: 'single-pr', runId: 'run', integrationRef: 'ref' },
        { id: 'A1', parentId: 'P' },
        { id: 'A2', parentId: 'P' },
        { id: 'B1' },
        { id: 'B2' },
        { id: 'B3' },
      ],
      dependencies: [
        { taskId: 'B1', dependsOn: 'A1' },
        { taskId: 'B2', dependsOn: 'B1' },
        { taskId: 'B3', dependsOn: 'B2' },
        { taskId: 'A2', dependsOn: 'B3' },
      ],
    });
    assert.equal(multiHop.ok, false);
    assert.equal(multiHop.cycles.length, 1);
    assert.equal(multiHop.cycles[0]!.category, 'implicit-single-pr');
    assert.deepEqual(multiHop.cycles[0]!.taskIds, ['A1', 'P', 'A2', 'B3', 'B2', 'B1', 'A1']);
    assertClosedElementaryWitness(multiHop.cycles[0]!);
  });
});

describe('v2/graph scale and stack safety', () => {
  test('validates deep DAG and large cycle deterministically without stack overflow', () => {
    const count = 400;
    const tasks: GraphTask[] = Array.from({ length: count }, (_, i) => ({
      id: `t${String(i).padStart(4, '0')}`,
    }));
    const dependencies: DependencyEdge[] = Array.from({ length: count - 1 }, (_, i) => ({
      taskId: `t${String(i + 1).padStart(4, '0')}`,
      dependsOn: `t${String(i).padStart(4, '0')}`,
    }));

    assert.equal(validateGraph({ tasks, dependencies }).ok, true);

    const cyclic = validateGraph({
      tasks,
      dependencies: [...dependencies, { taskId: 't0000', dependsOn: `t${String(count - 1).padStart(4, '0')}` }],
    });
    assert.equal(cyclic.ok, false);
    assert.equal(cyclic.cycles.length, 1);
    assert.equal(cyclic.cycles[0]!.taskIds.length, count + 1);
    assertClosedElementaryWitness(cyclic.cycles[0]!);
  });
});

describe('v2/graph determinism and purity', () => {
  test('produces identical results across permutations of tasks and dependencies and never mutates input', () => {
    const tasks: GraphTask[] = [
      { id: 'P', delivery: 'single-pr', runId: 'run', integrationRef: 'ref' },
      { id: 'A1', parentId: 'P' },
      { id: 'A2', parentId: 'P' },
      { id: 'B' },
      { id: 'X' },
      { id: 'Y' },
      { id: 'L1', parentId: 'L2' },
      { id: 'L2', parentId: 'L1' },
    ];
    const dependencies: DependencyEdge[] = [
      { taskId: 'B', dependsOn: 'A1' },
      { taskId: 'A2', dependsOn: 'B' },
      { taskId: 'X', dependsOn: 'Y' },
      { taskId: 'Y', dependsOn: 'X' },
      { taskId: 'B', dependsOn: 'A1' }, // duplicate edge
    ];

    const frozenTasks = Object.freeze(tasks.map((t) => Object.freeze({ ...t })));
    const frozenDeps = Object.freeze(dependencies.map((d) => Object.freeze({ ...d })));
    const baseline = validateGraph(Object.freeze({ tasks: frozenTasks, dependencies: frozenDeps }));
    const baselineMilestones = buildMilestoneGraph({ tasks: frozenTasks, dependencies: frozenDeps });

    assert.equal(baseline.ok, false);
    assert.equal(baseline.cycles.length, 3);
    assert.deepEqual(baseline.milestones, baselineMilestones);

    // Reverse, rotate, and interleaved shuffles must all match baseline identically.
    const permutations: Array<[GraphTask[], DependencyEdge[]]> = [
      [[...tasks].reverse(), [...dependencies].reverse()],
      [
        [...tasks.slice(3), ...tasks.slice(0, 3)],
        [...dependencies.slice(2), ...dependencies.slice(0, 2)],
      ],
      [
        [tasks[5]!, tasks[1]!, tasks[7]!, tasks[0]!, tasks[3]!, tasks[6]!, tasks[2]!, tasks[4]!],
        [dependencies[3]!, dependencies[0]!, dependencies[4]!, dependencies[1]!, dependencies[2]!],
      ],
    ];

    for (const [permTasks, permDeps] of permutations) {
      const res = validateGraph({ tasks: permTasks, dependencies: permDeps });
      assert.deepEqual(res, baseline);
      assert.deepEqual(buildMilestoneGraph({ tasks: permTasks, dependencies: permDeps }), baselineMilestones);
    }
  });
});
