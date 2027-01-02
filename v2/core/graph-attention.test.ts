import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { PlanningStore } from './planning.js';
import type { Report } from './progress.js';

function fixture(t: TestContext, file?: string) {
  const store = file ? PlanningStore.create(file) : PlanningStore.memory();
  t.after(() => store.close());
  for (const spaceId of ['one', 'two'])
    store.apply({ action: 'create-space', spaceId, title: spaceId, operation: spaceId });
  for (const id of ['a', 'b', 'c', 'd']) {
    store.createAndPlace({ action: 'create', id, title: id, kind: 'task', operation: id }, 'one', 'place-' + id);
    store.apply({ action: 'add-placement', itemId: id, spaceId: 'two', revision: 0, operation: 'other-' + id });
  }
  function edge(taskId: string, dependsOn: string, revision = 0) {
    store.apply({ action: revision % 2 ? 'remove-dependency' : 'add-dependency', taskId, dependsOn,
      revision, operation: taskId + dependsOn + revision });
  }
  function send(itemId: string, revision: number, stage: Report['stage'], spaceId = 'one') {
    return store.report({ itemId, revision, spaceId, agent: 'Agent', stage, note: 'Evidence',
      ...(stage === 'Review' && { review: { reviewer: 'operator', evidence: 'Passed', check: 'Accept?' } }) });
  }
  const rows = () => store.attention().map(n => [n.space, n.task, n.kind].join(':'));
  return { store, edge, send, rows };
}

test('only the final verified prerequisite signals each planned or waiting branch', t => {
  const { store, edge, send, rows } = fixture(t);
  edge('b', 'a');
  edge('c', 'a');
  edge('c', 'd');
  send('c', 0, 'Waiting');
  store.preview(() => send('a', 0, 'Verified'));
  assert.deepEqual(rows(), []);
  send('a', 0, 'Verified');
  assert.deepEqual(rows(), ['one:b:ready']);
  const [{ id }] = store.attention();
  send('a', 0, 'Verified');
  send('a', 1, 'Verified');
  assert.equal(store.attention()[0].id, id);
  send('b', 0, 'Working');
  assert.deepEqual(rows(), []);
  send('d', 0, 'Verified');
  assert.deepEqual(rows(), ['one:c:ready']);
  send('c', 1, 'Verified');
  assert.deepEqual(rows(), []);
  assert.equal(store.view('one')!.entries.find(e => e.item.id === 'b')!.updates![0].stage, 'Working');
});

test('lost verification and new blockers affect active consumers without reviving a stale receipt', t => {
  const { store, edge, send, rows } = fixture(t);
  edge('b', 'a');
  edge('c', 'a');
  send('c', 0, 'Working');
  send('a', 0, 'Verified');
  const [{ id }] = store.attention();
  send('a', 1, 'Working');
  assert.deepEqual(rows().sort(), ['one:b:blocked', 'one:c:blocked']);
  send('a', 2, 'Verified');
  assert.deepEqual(rows(), ['one:b:ready']);
  store.acknowledgeAttention('b', [id], 'one');
  assert.ok(store.attention()[0].id > id);
  send('a', 3, 'Blocked');
  assert.deepEqual(rows().sort(), ['one:a:blocked', 'one:b:blocked', 'one:c:blocked']);
  send('a', 4, 'Working');
  assert.deepEqual(rows(), []);
});

test('acknowledgement is exact, space-local and durable, including a repeated decision', t => {
  const dir = mkdtempSync(join(tmpdir(), 'graph-attention-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'planning.sqlite');
  const { store, send, rows } = fixture(t, file);
  function read() {
    const reader = PlanningStore.openReadOnly(file);
    try { return reader.attention(); } finally { reader.close(); }
  }
  assert.deepEqual(read(), []);
  send('a', 0, 'Review');
  send('a', 0, 'Review', 'two');
  const [{ id }] = read();
  store.acknowledgeAttention('a', [id], 'two');
  store.acknowledgeAttention('b', [id], 'one');
  assert.equal(read().length, 2);
  store.acknowledgeAttention('a', [id], 'one');
  send('a', 1, 'Review');
  assert.deepEqual(rows(), ['two:a:decision']);
  send('a', 2, 'Working');
  send('a', 3, 'Review');
  store.acknowledgeAttention('a', [id], 'one');
  assert.equal(read().length, 2);
  store.apply({ action: 'remove-placement', spaceId: 'two', itemId: 'a', revision: 1, operation: 'remove' });
  assert.deepEqual(rows(), ['one:a:decision']);
  send('a', 4, 'Verified');
  assert.deepEqual(read(), []);
});

test('replanning invalidates readiness, a missing placement cannot count as verified', t => {
  const { store, edge, send, rows } = fixture(t);
  edge('b', 'a');
  send('a', 0, 'Verified');
  edge('b', 'd');
  assert.deepEqual(rows(), []);
  store.apply({ action: 'remove-placement', spaceId: 'one', itemId: 'a', revision: 1, operation: 'remove' });
  send('d', 0, 'Verified');
  assert.deepEqual(rows(), []);
  edge('b', 'a', 1);
  send('d', 1, 'Working');
  send('d', 2, 'Verified');
  assert.deepEqual(rows(), ['one:b:ready']);
  edge('b', 'd', 1);
  assert.deepEqual(rows(), []);
});

test('verification of a folded child can unlock consumers of its parent', t => {
  const { store, edge, send, rows } = fixture(t);
  store.apply({ action: 'create-row', operation: 'row', rowId: 'row', parentId: 'a', title: 'child', revision: 0 });
  store.promoteAndPlace({ action: 'promote-row', rowId: 'row', parentId: 'a', childId: 'child', revision: 1,
    operation: 'promote' }, 'one', 'place-child');
  store.apply({ action: 'update-placement', itemId: 'a', spaceId: 'one', revision: 1, operation: 'fold',
    folded: true, position: null, bookmarked: false });
  edge('b', 'a');
  send('child', 0, 'Verified');
  assert.deepEqual(rows(), ['one:b:ready']);
});

test('resolving one regression leaves the other until its own edge disappears', t => {
  const { store, edge, send, rows } = fixture(t);
  edge('b', 'a');
  edge('b', 'c');
  edge('b', 'd');
  send('a', 0, 'Verified');
  send('c', 0, 'Verified');
  send('a', 1, 'Working');
  send('c', 1, 'Working');
  assert.deepEqual(rows(), ['one:b:blocked']);
  send('c', 2, 'Verified');
  assert.deepEqual(rows(), ['one:b:blocked']);
  edge('b', 'a', 1);
  assert.deepEqual(store.attention(), []);
});

test('delivery handoff suppresses task readiness before and after an external wait begins', t => {
  const { store, edge, send, rows } = fixture(t);
  for (const taskId of ['b', 'c']) {
    edge(taskId, 'a');
    send(taskId, 0, 'Waiting');
    store.applyPrRequirement({ action: 'link-pr', spaceId: 'one', taskId, kind: 'delivery', revision: 0,
      operation: 'link-' + taskId, pr: { forge: 'github.com', repoId: 'R_1', repo: 'org/repo', number: 12 } });
  }
  function handoff(taskId: string) {
    store.applyPrRequirement({ action: 'set-pr-handoff', spaceId: 'one', taskId, revision: 0,
      operation: 'handoff-' + taskId, localWorkComplete: true });
  }
  handoff('b');
  send('a', 0, 'Verified');
  assert.deepEqual(rows(), ['one:c:ready']);
  handoff('c');
  assert.deepEqual(rows(), []);
});

test('inherited verification resolves the parent’s prior ready signal', t => {
  const { store, edge, send, rows } = fixture(t);
  store.apply({ action: 'create-row', operation: 'row', rowId: 'row', parentId: 'b', title: 'child', revision: 0 });
  store.promoteAndPlace({ action: 'promote-row', rowId: 'row', parentId: 'b', childId: 'child', revision: 1,
    operation: 'promote' }, 'one', 'place-child');
  edge('b', 'a');
  send('a', 0, 'Verified');
  assert.deepEqual(rows(), ['one:b:ready']);
  send('child', 0, 'Verified');
  assert.deepEqual(rows(), []);
});

test('ending a card or its tree is quiet inside the tree, and visible outside it', t => {
  const { store, edge, send, rows } = fixture(t);
  store.createAndPlace({ action: 'create', id: 'tree', title: 'tree', kind: 'task', operation: 'tree' }, 'one', 'place-tree');
  ['x', 'y', 'z'].forEach(id => {
    store.apply({ action: 'create-row', parentId: 'tree', rowId: 'row-' + id, title: id, revision: 0, operation: 'row-' + id });
    store.promoteAndPlace({ action: 'promote-row', parentId: 'tree', rowId: 'row-' + id, childId: id, revision: 1, operation: 'promote-' + id }, 'one', 'place-' + id);
  });
  edge('y', 'x');
  edge('z', 'y');
  edge('a', 'x');
  // Steps end one by one, before the tree does.
  send('x', 0, 'Abandoned');
  assert.deepEqual(rows().sort(), ['one:a:blocked', 'one:y:blocked']);
  send('tree', 0, 'Abandoned');
  assert.deepEqual(rows(), ['one:a:blocked']);
  send('y', 0, 'Verified');
  assert.deepEqual(rows(), ['one:a:blocked']);
  send('y', 1, 'Archived');
  assert.deepEqual(rows(), ['one:a:blocked']);
  // Opening the tree again brings back what still waits for an ended step.
  send('tree', 1, 'Working');
  assert.deepEqual(rows().sort(), ['one:a:blocked', 'one:z:blocked']);
});

test('an unfinished card in a finished tree still hears about what it waits for elsewhere', t => {
  const { store, edge, send, rows } = fixture(t);
  store.apply({ action: 'create-row', operation: 'row', rowId: 'row', parentId: 'a', title: 'child', revision: 0 });
  store.promoteAndPlace({ action: 'promote-row', rowId: 'row', parentId: 'a', childId: 'child', revision: 1,
    operation: 'promote' }, 'one', 'place-child');
  edge('child', 'b');
  send('a', 0, 'Verified');
  send('b', 0, 'Blocked');
  assert.deepEqual(rows().sort(), ['one:b:blocked', 'one:child:blocked']);
  send('b', 1, 'Verified');
  assert.deepEqual(rows(), ['one:child:ready']);
});

test('archiving a prerequisite leaves a notice on the card that waits for it', t => {
  const { store, edge, send, rows } = fixture(t);
  edge('b', 'a');
  edge('c', 'a');
  edge('d', 'a');
  send('c', 0, 'Working');
  send('a', 0, 'Verified');
  assert.deepEqual(rows(), ['one:b:ready', 'one:d:ready']);
  send('d', 0, 'Verified');
  send('a', 1, 'Archived');
  assert.deepEqual(rows().sort(), ['one:b:blocked', 'one:c:blocked']);
  const notice = store.attention().find(n => n.task === 'b')!;
  assert.equal(notice.text, 'A prerequisite was archived or abandoned');
  // Putting the same card away twice is one piece of news.
  store.acknowledgeAttention('b', [notice.id], 'one');
  send('a', 2, 'Abandoned');
  assert.deepEqual(rows(), ['one:c:blocked']);
  send('a', 3, 'Verified');
  assert.deepEqual(rows(), ['one:b:ready']);
});

test('a prerequisite that is put away before it finished is news, whoever reports it', t => {
  for (const stage of ['Archived', 'Abandoned'] as const) {
    const { store, edge, send, rows } = fixture(t);
    edge('b', 'a');
    send('a', 0, 'Blocked');
    store.acknowledgeAttention('b', [store.attention().find(n => n.task === 'b')!.id], 'one');
    store.report({ itemId: 'a', revision: 1, spaceId: 'one', agent: 'Ledger', stage, note: 'Not doing this' });
    assert.deepEqual(rows(), ['one:b:blocked']);
  }
});

test('an archived prerequisite is not lost on a card that Ledger had verified', t => {
  const { store, edge, send, rows } = fixture(t);
  const tick = () => store.settleCompletion('one', () => []);
  const stage = () => store.latestReports('one', ['b'])[0]?.report.stage;
  store.apply({ action: 'create-row', operation: 'row', rowId: 'row', parentId: 'b', title: 'Only step', revision: 0 });
  store.apply({ action: 'edit-row', operation: 'tick', rowId: 'row', parentId: 'b', revision: 1, completed: true });
  edge('b', 'a');
  send('a', 0, 'Verified');
  tick();
  assert.equal(stage(), 'Verified');
  send('a', 1, 'Archived');
  assert.deepEqual(rows(), []);
  tick();
  assert.equal(stage(), 'Waiting');
  assert.deepEqual(rows(), ['one:b:blocked']);
  store.acknowledgeAttention('b', [store.attention()[0].id], 'one');
  tick();
  assert.deepEqual(rows(), []);
});
