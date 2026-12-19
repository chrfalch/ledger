import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { Command } from '../core/planning.js';
import { selectionFixture } from './fixture.js';

const alice = { installation: 'local', environment: 'lab', thread: 'alice', generation: 1 };
const denied = { message: 'Selection unavailable' };
const target = { parentId: 'parent', spaceId: 'work' };
const add = { ...target, operation: 'add', title: 'Review' };

function setup(t: TestContext) {
  const hub = selectionFixture();
  const { store } = hub;
  t.after(() => store.close());
  const channel = hub.openSession(alice);
  const pairing = hub.confirm(channel.challenge(), alice);
  const parent = store.apply({
    action: 'create', operation: 'parent', id: target.parentId, kind: 'task', title: 'Plan',
  });
  function place(spaceId: string) {
    const space = store.apply({ action: 'create-space', operation: spaceId, spaceId, title: spaceId });
    store.apply({ action: 'add-placement', operation: spaceId + '-place', spaceId, itemId: parent.id, revision: 0 });
    return space;
  }
  const space = place(target.spaceId);
  const other = place('private');
  const read = hub.share(pairing, [parent]);
  const edit = hub.grantEdit(pairing, parent, space, 1);
  const promotionRequest = () => ({ ...target, operation: 'promote', ...channel.addRow(edit, add) });
  const rows = () => store.view(space.id)!.entries.find(entry => entry.item.id === parent.id)!.rows;
  return { hub, store, channel, pairing, parent, space, other, read, edit, promotionRequest, rows };
}

test('one new row and child, with no wider read, event, placement or execution access', t => {
  const { hub, store, channel, pairing, parent, space, other, read, edit, rows } = setup(t);
  const hidden = store.apply({
    action: 'create-row', operation: 'add', parentId: parent.id, rowId: 'hidden',
    revision: 0, title: 'Canary', link: 'https://example.invalid/private',
  });
  const events: unknown[] = [];
  channel.subscribe(read, item => events.push(item));
  assert.throws(() => channel.read(edit), denied);
  assert.throws(() => channel.subscribe(edit, () => assert.fail()), denied);
  for (const token of [read, pairing, Symbol()]) assert.throws(() => channel.addRow(token, add), denied);
  for (const extra of [{ link: hidden.link }, { completed: true }, { rowId: hidden.rowId },
    { action: 'launch' }, { thread: 'bob' }]) {
    assert.throws(() => channel.addRow(edit, { ...add, ...extra }), denied);
  }
  assert.deepEqual(rows(), [hidden]);
  const row = channel.addRow(edit, add);
  assert.deepEqual(row, { rowId: row.rowId, revision: 1 });
  assert.throws(() => channel.addRow(edit, { ...add, title: 'Changed' }), denied);
  assert.throws(() => channel.addRow(edit, { ...add, operation: 'second' }), denied);
  const request = { ...target, operation: 'promote', ...row };
  const another = hub.grantEdit(pairing, parent, space, 1);
  for (const token of [read, pairing, another]) assert.throws(() => channel.promoteRow(token, request), denied);
  for (const change of [{ rowId: hidden.rowId }, { rowId: 'missing' }, { childId: 'chosen' },
    { operation: add.operation }, { revision: 2 }, { action: 'launch' }]) {
    assert.throws(() => channel.promoteRow(edit, { ...request, ...change }), denied);
  }
  const result = channel.promoteRow(edit, request);
  const { childId } = result;
  assert.deepEqual(result, { childId, revision: 1 });
  assert.throws(() => channel.promoteRow(edit, { ...request, operation: 'second' }), denied);
  assert.deepEqual(store.get(childId), {
    id: childId, kind: 'task', title: add.title, parentId: parent.id, sourceRowId: row.rowId,
    revision: 1, link: null, completed: false,
  });
  assert.equal(rows()!.length, 2);
  assert.deepEqual(rows()![0], hidden);
  assert.equal(rows()![1].childId, childId);
  assert.equal(store.getPlacement(space.id, childId)?.revision, 1);
  assert.equal(store.getPlacement(other.id, childId), undefined);
  for (const id of [hidden.rowId, row.rowId, childId, parent.id]) hub.publish(id);
  assert.deepEqual(events, [parent]);
  assert.deepEqual(channel.read(read), [parent]);
});

test('edits stay bound to the issuing session, store, parent and destination even after refocusing', t => {
  const { hub, channel, pairing, parent, space, other, edit, promotionRequest, rows } = setup(t);
  const bob = { ...alice, thread: 'bob' };
  const second = hub.openSession(bob);
  hub.confirm(second.challenge(), bob);
  const outsiders = [second, hub.openSession({ ...bob, environment: 'other' }), setup(t).channel];
  for (const outsider of outsiders) assert.throws(() => outsider.addRow.call(channel, edit, add), denied);
  const changes = [{ spaceId: other.id }, { spaceId: 'missing' }, { parentId: 'unselected' }];
  for (const change of changes) assert.throws(() => channel.addRow(edit, { ...add, ...change }), denied);
  assert.equal(rows(), undefined);
  const request = promotionRequest();
  const focus = hub.grantEdit(pairing, parent, other, 1);
  space.id = other.id;
  parent.id = 'unselected';
  for (const outsider of outsiders) assert.throws(() => outsider.promoteRow(edit, request), denied);
  for (const change of changes) assert.throws(() => channel.promoteRow(edit, { ...request, ...change }), denied);
  assert.throws(() => channel.promoteRow(focus, { ...request, spaceId: other.id }), denied);
  channel.promoteRow(edit, request);
});

test('only an actively placed task qualifies for a grant', t => {
  const { hub, store, pairing, parent, space } = setup(t);
  const idea = store.apply({ action: 'create', operation: 'idea', kind: 'idea', id: 'idea', title: 'Idea' });
  store.apply({ action: 'add-placement', operation: 'place', itemId: idea.id, spaceId: space.id, revision: 0 });
  assert.throws(() => hub.grantEdit(pairing, idea, space, 1), denied);
  const empty = store.apply({ action: 'create-space', operation: 'empty', spaceId: 'empty', title: 'Empty' });
  assert.throws(() => hub.grantEdit(pairing, parent, empty, 0), denied);
  const removed = store.apply({
    action: 'remove-placement', operation: 'remove', itemId: parent.id, spaceId: space.id, revision: 1,
  });
  assert.throws(() => hub.grantEdit(pairing, parent, space, removed.revision), denied);
});

test('stale task, space and parent placement block grant issue, writes and retries', t => {
  for (const change of ['task', 'space', 'layout', 'remove', 're-add']) {
    const { hub, store, channel, pairing, parent, space, edit, promotionRequest, rows } = setup(t);
    const fresh = hub.grantEdit(pairing, parent, space, 1);
    const request = promotionRequest();
    if (change === 'task') {
      store.apply({ action: 'rename', operation: 'rename', id: parent.id, title: 'New', revision: 1 });
    } else if (change === 'space') {
      store.apply({ action: 'rename-space', operation: 'rename', spaceId: space.id, title: 'New', revision: 1 });
    } else if (change === 'layout') {
      store.apply({
        action: 'update-placement', operation: 'fold', spaceId: space.id, itemId: parent.id,
        revision: 1, folded: true, bookmarked: false, position: null,
      });
    } else {
      const key = { spaceId: space.id, itemId: parent.id };
      store.apply({ action: 'remove-placement', operation: 'remove', ...key, revision: 1 });
      if (change === 're-add') store.apply({ action: 'add-placement', operation: 'back', ...key, revision: 2 });
    }
    assert.throws(() => hub.grantEdit(pairing, parent, space, 1), denied);
    assert.throws(() => channel.addRow(fresh, add), denied);
    assert.throws(() => channel.addRow(edit, add), denied);
    assert.throws(() => channel.promoteRow(edit, request), denied);
    assert.equal(store.view(space.id)!.entries.some(entry => entry.item.id !== parent.id), false);
    if (change !== 'remove') assert.equal(rows()![0].promoted, false);
  }
});

test('a concurrent private row edit blocks promotion even with a guessed current revision', t => {
  const { store, channel, edit, promotionRequest, rows } = setup(t);
  const request = promotionRequest();
  const changed = store.apply({
    action: 'edit-row', parentId: request.parentId, rowId: request.rowId, revision: 1,
    operation: 'external', title: 'Canary', link: 'https://example.invalid/private',
  });
  assert.throws(() => channel.promoteRow(edit, request), denied);
  assert.throws(() => channel.promoteRow(edit, { ...request, revision: changed.revision }), denied);
  assert.deepEqual(rows(), [changed]);
});

test('lost replies after each commit recover one row, one child and one placement', t => {
  const { store, channel, space, edit, promotionRequest, rows } = setup(t);
  const apply = store.apply.bind(store);
  t.mock.method(store, 'apply', (command: Command) => {
    apply(command);
    throw Error('Lost creation reply');
  }, { times: 1 });
  assert.throws(promotionRequest, denied);
  const request = promotionRequest();
  const promote = store.promoteAndPlace.bind(store);
  t.mock.method(store, 'promoteAndPlace', (...args: Parameters<typeof promote>) => {
    promote(...args);
    throw Error('Lost promotion reply');
  }, { times: 1 });
  assert.throws(() => channel.promoteRow(edit, request), denied);
  assert.equal(rows()![0].promoted, true);
  assert.equal(store.view(space.id)!.entries.length, 2);
  const result = channel.promoteRow(edit, request);
  assert.deepEqual(promotionRequest(), request);
  assert.deepEqual(channel.promoteRow(edit, request), result);
  assert.equal(rows()!.length, 1);
  assert.equal(rows()![0].childId, result.childId);
  assert.equal(store.history(result.childId).length, 1);
  assert.equal(store.view(space.id)!.entries.length, 2);
  store.apply({ action: 'rename', operation: 'rename', id: result.childId, revision: 1, title: 'Private' });
  assert.deepEqual(channel.promoteRow(edit, request), result);
  const key = { spaceId: space.id, itemId: result.childId };
  const removed = store.apply({ action: 'remove-placement', operation: 'remove', ...key, revision: 1 });
  assert.deepEqual(channel.promoteRow(edit, request), result);
  assert.deepEqual(store.getPlacement(space.id, result.childId), removed);
});

test('failed placement rolls back promotion and both receipts before a retry', t => {
  const { store, channel, space, edit, promotionRequest, rows } = setup(t);
  const request = promotionRequest();
  const promote = store.promoteAndPlace.bind(store);
  let childId = '';
  t.mock.method(store, 'promoteAndPlace', (command: Parameters<typeof promote>[0], _: string, operation: string) => {
    childId = command.childId;
    return promote(command, 'missing', operation);
  }, { times: 1 });
  assert.throws(() => channel.promoteRow(edit, request), denied);
  assert.ok(childId);
  assert.equal(store.get(childId), undefined);
  assert.deepEqual(store.history(childId), []);
  assert.equal(rows()![0].promoted, false);
  const child = channel.promoteRow(edit, request);
  assert.equal(store.getPlacement(space.id, child.childId)?.revision, 1);
});

test('revocation, expiry, replacement and reset block both new writes and replay', t => {
  for (const change of ['revoke', 'expire', 'replace', 'reset']) {
    const { hub, channel, pairing, parent, space, edit, promotionRequest, rows } = setup(t);
    const fresh = hub.grantEdit(pairing, parent, space, 1);
    const request = promotionRequest();
    if (change === 'revoke') hub.revoke(pairing);
    if (change === 'expire') hub.advance(300_000);
    if (change === 'replace') hub.openSession({ ...alice, generation: 2 });
    if (change === 'reset') hub.resetAuthority();
    assert.throws(() => hub.grantEdit(pairing, parent, space, 1), denied);
    assert.throws(() => channel.addRow(fresh, add), denied);
    assert.throws(() => channel.addRow(edit, add), denied);
    assert.throws(() => channel.promoteRow(edit, request), denied);
    assert.equal(rows()![0].promoted, false);
  }
});

test('expiry after a lost promotion reply denies retry and preserves the placed child', t => {
  const { hub, store, channel, space, edit, promotionRequest, rows } = setup(t);
  const request = promotionRequest();
  const promote = store.promoteAndPlace.bind(store);
  t.mock.method(store, 'promoteAndPlace', (...args: Parameters<typeof promote>) => {
    promote(...args);
    throw Error('Lost reply');
  }, { times: 1 });
  assert.throws(() => channel.promoteRow(edit, request), denied);
  hub.advance(300_000);
  assert.throws(() => channel.promoteRow(edit, request), denied);
  assert.equal(rows()![0].promoted, true);
  assert.equal(store.view(space.id)!.entries.length, 2);
});
