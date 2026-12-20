import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { readOrders, type OrderCommand } from './delivery-order.js';
import { PlanningStore } from './planning.js';

const npm = { type: 'npm', taskId: 'a', name: '@org/cli', version: '1.0.0' } as const;
const pr = { type: 'pr', taskId: 'b', repoId: 'r', number: 1 } as const;
const link = { action: 'link-pr', operation: 'link', taskId: 'b', revision: 0, spaceId: 's',
  kind: 'delivery', base: 'main', pr: { forge: 'github.com', repo: 'org/cli', repoId: 'r', number: 1 } } as const;
const order: OrderCommand = { action: 'set-delivery-order', operation: 'first', revision: 0,
  spaceId: 's', source: npm, prerequisites: [pr], fulfilment: 'agent-with-approval' };

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-order-'));
  const file = join(dir, 'plan.sqlite');
  const store = PlanningStore.create(file);
  t.after(() => { store.close(); rmSync(dir, { recursive: true }); });
  for (const spaceId of ['s', 'other']) store.apply({ action: 'create-space', spaceId, operation: spaceId, title: spaceId });
  for (const id of ['a', 'b']) {
    store.createAndPlace({ action: 'create', kind: 'task', id, title: id, operation: id }, 's', 'place-' + id);
    store.apply({ action: 'add-placement', spaceId: 'other', itemId: id, operation: 'other-' + id, revision: 0 });
  }
  store.applyNpmRequirement({ action: 'link-npm', taskId: 'a', spaceId: 's', name: npm.name, version: npm.version,
    operation: 'release', kind: 'delivery', revision: 0 });
  store.applyPrRequirement(link);
  return {
    store,
    apply: (cmd: OrderCommand) => store.applyDeliveryOrder(cmd),
    read: (space = 's') => PlanningStore.withSnapshot(file, false, db => readOrders(db, space)),
  };
}

test('a rule is space scoped, revisioned and replayable after replacement or clearing', t => {
  const { apply, read } = fixture(t);
  assert.deepEqual(read(), []);
  const first = apply(order);
  assert.equal(first.revision, 1);
  assert.deepEqual(read(), [first]);
  assert.deepEqual(read('other'), []);
  assert.deepEqual(apply({ ...order, prerequisites: [{number: 1, repoId: 'r', taskId: 'b', type: 'pr'}] }), first);
  assert.throws(() => apply({ ...order, fulfilment: 'agent' }), /Operation reused/);
  assert.throws(() => apply({ ...order, operation: 'repeat' }), /Stale revision/);
  const cleared = apply({ ...order, operation: 'clear', revision: 1, prerequisites: [], fulfilment: undefined });
  assert.deepEqual(cleared, { revision: 2, source: npm, prerequisites: [] });
  assert.deepEqual(apply(order), first);
  assert.deepEqual(read(), [cleared]);
  assert.equal(apply({ ...order, operation: 'restore', revision: 2 }).revision, 3);
});

test('only matching active delivery identities and placed task prerequisites are accepted', t => {
  const { apply, read, store } = fixture(t);
  store.applyPrRequirement({ ...link, kind: 'tracking', operation: 'track', revision: 1, base: undefined });
  for (const invalid of [
    { source: pr, prerequisites: [] }, { prerequisites: [pr] }, { prerequisites: [pr, pr] },
    { source: { ...npm, version: 'latest' } }, { source: { ...npm, version: '2.0.0' } },
    { source: { type: 'task', taskId: 'b' } }, { revision: 0.1 }, { fulfilment: 'publish' },
    { prerequisites: [{ type: 'task', taskId: 'unknown' }] }, { prerequisites: [{ ...pr, repo: 'org/cli' }] },
    { unexpected: true }, { prerequisites: null },
  ]) assert.throws(() => apply({ ...order, ...invalid } as OrderCommand));
  assert.deepEqual(read(), []);
});

test('task, PR and release loops are rejected even through a promoted child', t => {
  const { apply, store, read } = fixture(t);
  store.apply({ action: 'create-row', operation: 'row', parentId: 'b', title: 'Child', rowId: 'row', revision: 0 });
  store.promoteAndPlace({ action: 'promote-row', parentId: 'b', rowId: 'row', childId: 'c',
    revision: 1, operation: 'child' }, 's', 'place-c');
  store.apply({ action: 'add-dependency', taskId: 'c', dependsOn: 'a', operation: 'needs-a', revision: 0 });
  assert.throws(() => apply({ ...order, prerequisites: [{ type: 'task', taskId: 'b' }] }), /cycle/);
  assert.throws(() => apply({ ...order, prerequisites: [npm] }), /cycle/);
  const first = apply(order);
  const reverse = { ...order, source: pr, prerequisites: [npm], operation: 'reverse' };
  assert.throws(() => apply(reverse), /cycle/);
  assert.deepEqual(read(), [first]);
  assert.equal(apply({ ...reverse, spaceId: 'other' }).revision, 1);
});

test('lost targets stay unresolved and restoring an edge cannot introduce a cycle', t => {
  const { apply, store, read } = fixture(t);
  store.createAndPlace({ action: 'create', kind: 'task', id: 'c', title: 'C', operation: 'c' }, 's', 'place-c');
  const first = apply(order);
  const second = apply({ ...order, source: pr, operation: 'after-c', prerequisites: [{ type: 'task', taskId: 'c' }] });
  const edge = { action: 'add-dependency', taskId: 'c', dependsOn: 'a', operation: 'needs-a', revision: 0 } as const;
  assert.throws(() => store.apply(edge), /cycle/);
  store.applyPrRequirement({ action: 'unlink-pr', operation: 'unlink', taskId: 'b', revision: 1, spaceId: 's',
    pr: { forge: 'github.com', repoId: 'r', number: 1 } });
  assert.deepEqual(read(), [first, second]);
  assert.throws(() => apply({ ...order, revision: 1, operation: 'inactive' }), /active delivery/);
  // Restoring the PR would create a -> npm -> PR -> c -> a.
  store.apply(edge);
  assert.throws(() => store.applyPrRequirement({ ...link, operation: 'restore', revision: 2 }), /cycle/);
  assert.ok(store.readPrRequirements('s').links[0].removed);
  assert.deepEqual(read(), [first, second]);
});

test('unplaced targets cannot be linked and a restored placement must still be acyclic', t => {
  const { apply, store, read } = fixture(t);
  const cmd: OrderCommand = { ...order, prerequisites: [{ type: 'task', taskId: 'b' }] };
  assert.deepEqual(store.preview(() => apply(cmd)).result.revision, 1);
  assert.deepEqual(read(), []);
  const first = apply(cmd);
  store.apply({ action: 'remove-placement', itemId: 'b', spaceId: 's', revision: 1, operation: 'remove' });
  assert.throws(() => apply({ ...cmd, revision: 1, operation: 'missing' }), /in this space/);
  store.apply({ action: 'add-dependency', taskId: 'b', dependsOn: 'a', operation: 'after-a', revision: 0 });
  assert.throws(() => store.apply({ action: 'add-placement', itemId: 'b', spaceId: 's', revision: 2,
    operation: 'replace' }), /cycle/);
  assert.deepEqual(read(), [first]);
});

test('restore rechecks shared task edits made while the rule space was archived', t => {
  const { apply, store, read } = fixture(t);
  const first = apply({ ...order, prerequisites: [{ type: 'task', taskId: 'b' }] });
  store.setSpaceRemoved('s', 1, true);
  assert.throws(() => read(), /removed space/);
  store.apply({ action: 'add-dependency', taskId: 'b', dependsOn: 'a', operation: 'shared', revision: 0 });
  assert.throws(() => store.setSpaceRemoved('s', 2, false), /cycle/);
  assert.equal(store.removedSpaces()[0].revision, 2);
  store.apply({ action: 'remove-dependency', taskId: 'b', dependsOn: 'a', operation: 'undo', revision: 1 });
  store.setSpaceRemoved('s', 2, false);
  assert.deepEqual(read(), [first]);
});
