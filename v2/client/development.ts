import type { PlanningStore } from '../core/planning.js';

export const development = 'ledger-v2';
export const milestones = [
  // ID, title, column, lane, prerequisites, completed checks, remaining checks
  ['F1', 'SQLite foundation', 0, 0, [], ['Create, rename and promote', 'Reject stale edits and replay safely'], []],
  ['F2', 'Spaces and task relationships', 1, 0, ['F1'], ['Persist layouts across spaces', 'Promote rows and reject cycles'], []],
  ['C1', 'Interactive planning canvas', 2, 0, ['F2'], ['Edit, fold and reopen cards', 'Inspect history and activity'], []],
  ['B1', 'Capture the v1 baseline', 0, 1, [], ['Capture placement and usage fixtures'], ['Measure live routes and timings', 'Record workflow outcomes']],
  ['R1', 'Compare machine placement', 1, 1, ['F1','B1'], ['Match 14 placement cases', 'Compare earlier account validation'], ['Replay the complete baseline']],
  ['S1', 'Verify planning sessions', 1, 2, [], ['Identify T3 isolation gaps'], ['Prove caller identity', 'Check browser and file isolation']],
  ['C2', 'Plan through T3', 3, 2, ['C1','S1'], ['Test grants and revocation locally', 'Verify CLI edits in Chromium'], ['Try the trusted planning skill', 'Prove isolated T3 edits']],
  ['P1', 'Deliver notes across machines', 2, 3, [], ['Recover lost replies locally', 'Reconcile restored snapshots'], ['Verify enrolment and streams', 'Test a two-machine disconnect']],
  ['W1a', 'Verify remote launches', 2, 4, [], ['Survey T3 launch controls'], ['Prove runtime restrictions', 'Recover a lost launch reply']],
  ['W1b', 'Wake a waiting parent', 3, 4, [], ['Inspect queue support'], ['Preserve a pending question', 'Verify answer after reset']],
  ['R2', 'Start one remote task', 3, 1, ['R1','P1','W1a','C1','C2'], [], ['Enrol workers and journal off-host', 'Check accounts and meter usage', 'Race CLI and canvas starts', 'Interrupt pickup and recover']],
  ['O1', 'Run a research child', 4, 2, ['R2','C2','W1b'], [], ['Preserve deadline across reset', 'Route answers and parent wakes', 'Verify usage from another device']],
  ['O2', 'Orchestrate parallel work', 5, 2, ['O1'], [], ['Rank by priority and queue order', 'Recover capacity and enforce budgets', 'Handle workflow and policy changes']],
  ['D1', 'Prove forge merge controls', 6, 3, [], [], ['Test retargeting and stale approvals', 'Verify checks at execution']],
  ['D2a', 'Deliver a draft PR', 6, 2, ['O2'], [], ['Land children on one branch', 'Keep review evidence available', 'Rehearse approved retirement']],
  ['D2b', 'Qualify protected merges', 7, 3, ['D2a','D1'], [], ['Verify single-PR merge', 'Test stacked and separate PRs']],
  ['M1', 'Rehearse migration and rollback', 7, 1, ['D2a'], [], ['Compare all v1 outcomes', 'Reconcile offline replicas', 'Restore and reverse the import', 'Require D2b for protected cutover']],
] as const;

const key = (id: string) => 'llp11-' + id;
export function seedDevelopment(store: PlanningStore) {
  const spaceId = development;
  store.apply({ action: 'create-space', operation: key('space'), spaceId, title: 'Ledger v2 development' });
  for (const [code, title, col, lane, , done, todo] of milestones) {
    const id = key(code);
    store.createAndPlace({ action: 'create', operation: id, id, title: code + ' · ' + title, kind: 'task' },
      spaceId, id + '-place');
    store.apply({ action: 'update-placement', operation: id + '-layout', spaceId, itemId: id, revision: 1,
      position: { x: col * 342, y: lane * 334 }, folded: !todo.length, bookmarked: ['C2','R2','O1','D2a','M1'].includes(code) });
    [...done, ...todo].forEach((text, index) => {
      const rowId = id + '-' + index;
      store.apply({ action: 'create-row', operation: rowId, rowId, parentId: id, revision: 0,
        title: text, completed: index < done.length });
    });
  }
  for (const [code,,,,needs] of milestones) {
    for (const dep of needs) store.apply({ action: 'add-dependency', operation: key(code + '-' + dep),
      taskId: key(code), dependsOn: key(dep), revision: 0 });
  }
}
