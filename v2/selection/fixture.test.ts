import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { selectionFixture } from './fixture.js';

const alice = { installation: 'local', environment: 'lab', thread: 'alice', generation: 1 };
const bob = { ...alice, thread: 'bob' };
const denied = /Selection unavailable/;
const unexpectedDelivery = () => assert.fail('Unexpected selection delivery');

function fixture(t: TestContext) {
  const hub = selectionFixture();
  t.after(() => hub.store.close());
  return hub;
}

function paired(t: TestContext) {
  const hub = fixture(t);
  const channel = hub.openSession(alice);
  const challenge = channel.challenge();
  const pairing = hub.confirm(challenge, alice);
  const item = hub.store.apply({ action: 'create', operation: 'new', kind: 'idea', id: 'one', title: 'Plan' });
  const grant = hub.share(pairing, [item]);
  return { hub, channel, challenge, pairing, item, grant };
}

test('independent sessions pair before any task exists and cannot exchange grants', t => {
  const hub = fixture(t);
  const a = hub.openSession(alice);
  const b = hub.openSession(bob);
  const unpaired = hub.openSession({ ...alice, thread: 'other' });
  const challenge = a.challenge();
  assert.throws(() => hub.confirm(challenge, bob), denied);
  assert.throws(() => hub.confirm(challenge, { ...alice, generation: 2 }), denied);
  const first = hub.confirm(challenge, alice);
  assert.throws(() => hub.confirm(challenge, alice), denied);
  const second = hub.confirm(b.challenge(), bob);
  const one = hub.store.apply({ action: 'create', operation: 'a', kind: 'task', id: 'one', title: 'A' });
  const two = hub.store.apply({ action: 'create', operation: 'b', kind: 'task', id: 'two', title: 'B' });
  hub.store.apply({ action: 'create', operation: 'c', kind: 'task', id: 'private', title: 'Canary' });
  const left = hub.share(first, [one]);
  const right = hub.share(second, [two]);

  assert.deepEqual(Object.keys(a).sort(), ['addRow', 'challenge', 'promoteRow', 'read', 'subscribe']);
  assert.throws(() => a.read(first), denied);
  assert.throws(() => a.read(right), denied);
  assert.throws(() => b.read.call(a, left), denied);
  for (const other of [b, unpaired, hub.openSession({ ...alice, environment: 'other' }),
    hub.openSession({ ...alice, installation: 'other' })]) {
    assert.throws(() => other.read(left), denied);
    assert.throws(() => other.subscribe(left, unexpectedDelivery), denied);
  }
  assert.deepEqual(a.read(left), [one]);
  assert.deepEqual(b.read(right), [two]);
  const leftEvents: unknown[] = [];
  a.subscribe(left, item => leftEvents.push(item));
  const events: unknown[] = [];
  const stream = b.subscribe(right, item => events.push(item));
  for (const id of [one.id, two.id, 'private']) hub.publish(id);
  assert.deepEqual(leftEvents, [one]);
  assert.deepEqual(events, [two]);
  hub.revoke(first);
  hub.publish(two.id);
  assert.equal(events.length, 2);
  assert.equal(stream.closed, false);
  stream.close();
  hub.publish(two.id);
  assert.deepEqual(events, [two, two]);
});

test('promoted child reads and events omit its private origin, attachment, history and dependencies', t => {
  const { hub, channel, pairing, item } = paired(t);
  const { store } = hub;
  const parent = store.apply({ action: 'create', operation: 'p', kind: 'task', id: 'private', title: 'Canary' });
  const row = store.apply({
    action: 'create-row', operation: 'r', parentId: parent.id, rowId: 'private-row',
    revision: 0, title: 'Private history', link: 'https://example.invalid/private-attachment',
  });
  const { child } = store.apply({
    action: 'promote-row', operation: 'promote', parentId: parent.id, rowId: row.rowId,
    revision: row.revision, childId: 'child',
  });
  const current = store.apply({ action: 'rename', operation: 'edit', id: child.id, revision: 1, title: 'Public' });
  const blocker = store.apply({ action: 'create', operation: 'q', kind: 'task', id: 'blocker', title: 'Hidden' });
  store.apply({ action: 'add-dependency', operation: 'edge', taskId: child.id, dependsOn: blocker.id, revision: 0 });
  assert.equal(store.get(child.id)?.link, row.link);
  assert.equal(store.history(child.id)[0].title, row.title);

  const focus = [current];
  const grant = hub.share(pairing, focus);
  focus.splice(0, 1, parent, blocker);
  const other = hub.share(pairing, [item]);
  const expected = { id: 'child', revision: 2, kind: 'task', title: 'Public' };
  const events: unknown[] = [];
  channel.subscribe(grant, value => events.push(value));
  for (const id of [parent.id, blocker.id, row.rowId, item.id, child.id]) hub.publish(id);
  assert.deepEqual(events, [expected]);
  assert.deepEqual(channel.read(other), [item]);
  channel.read(grant)[0].title = 'Changed locally';
  assert.deepEqual(channel.read(grant), [expected]);
});

test('the whole snapshot must still match on issue, read, subscribe and every delivery', t => {
  const { hub, channel, pairing, item } = paired(t);
  const sibling = hub.store.apply({ action: 'create', operation: 'b', kind: 'idea', id: 'two', title: 'B' });
  for (const invalid of [[], [item, item], [{ id: 'missing', revision: 1 }]]) {
    assert.throws(() => hub.share(pairing, invalid), denied);
  }
  const refs = [item, sibling];
  const grant = hub.share(pairing, refs);
  assert.deepEqual(channel.read(grant), refs);
  const stream = channel.subscribe(grant, unexpectedDelivery);
  const changed = hub.store.apply({ action: 'rename', operation: 'edit', id: sibling.id, revision: 1, title: 'New' });
  hub.publish(item.id);
  assert.equal(stream.closed, true);
  assert.throws(() => hub.share(pairing, refs), denied);
  assert.throws(() => channel.read(grant), denied);
  assert.throws(() => channel.subscribe(grant, unexpectedDelivery), denied);
  assert.deepEqual(channel.read(hub.share(pairing, [changed])), [changed]);
});

test('revocation during delivery closes every stream on that pairing and requires fresh confirmation', t => {
  const { hub, channel, pairing, grant, item, challenge } = paired(t);
  const delivered: unknown[] = [];
  const first = channel.subscribe(grant, value => {
    delivered.push(value);
    hub.revoke(pairing);
  });
  const second = channel.subscribe(grant, unexpectedDelivery);
  const another = channel.subscribe(hub.share(pairing, [item]), unexpectedDelivery);
  hub.publish(item.id);
  assert.ok(first.closed && second.closed && another.closed);
  hub.publish(item.id);
  assert.deepEqual(delivered, [item]);
  assert.throws(() => channel.read(grant), denied);
  assert.throws(() => channel.subscribe(grant, unexpectedDelivery), denied);
  assert.throws(() => hub.share(pairing, [item]), denied);
  assert.throws(() => hub.confirm(challenge, alice), denied);
  const fresh = hub.confirm(channel.challenge(), alice);
  assert.deepEqual(channel.read(hub.share(fresh, [item])), [item]);
  assert.throws(() => channel.read(grant), denied);
});

test('challenge and pairing expire at their deadlines, including idle streams and late grants', t => {
  const { hub, channel, pairing, item, grant } = paired(t);
  const pending = hub.openSession(bob).challenge();
  const stream = channel.subscribe(grant, unexpectedDelivery);
  hub.advance(30_000);
  assert.throws(() => hub.confirm(pending, bob), denied);
  hub.advance(269_999);
  const late = hub.share(pairing, [item]);
  assert.deepEqual(channel.read(late), [item]);
  assert.equal(stream.closed, false);
  hub.advance(1);
  assert.equal(stream.closed, true);
  assert.throws(() => channel.read(late), denied);
  assert.throws(() => channel.subscribe(grant, unexpectedDelivery), denied);
  assert.throws(() => hub.share(pairing, [item]), denied);
  hub.publish(item.id);
});

test('a session reset fences both generations from old grants and outstanding challenges', t => {
  const { hub, channel, pairing, grant, item } = paired(t);
  const stream = channel.subscribe(grant, unexpectedDelivery);
  const next = { ...alice, generation: 2 };
  const replacement = hub.openSession(next);
  assert.equal(stream.closed, true);
  assert.throws(() => hub.openSession(alice), denied);
  assert.throws(() => hub.openSession(next), denied);
  assert.throws(() => channel.challenge(), denied);
  assert.throws(() => channel.read(grant), denied);
  assert.throws(() => replacement.read(grant), denied);
  assert.throws(() => hub.share(pairing, [item]), denied);
  const pending = replacement.challenge();
  const third = { ...alice, generation: 3 };
  const fresh = hub.openSession(third);
  assert.throws(() => hub.confirm(pending, next), denied);
  const token = hub.share(hub.confirm(fresh.challenge(), third), [item]);
  assert.deepEqual(fresh.read(token), [item]);
  hub.publish(item.id);
});

test('identical IDs and revisions cannot bridge stores or authority epochs', t => {
  const { hub, channel, pairing, grant, item } = paired(t);
  const other = paired(t);
  assert.throws(() => other.channel.read(grant), denied);
  assert.throws(() => other.hub.share(pairing, [item]), denied);
  const stream = channel.subscribe(grant, unexpectedDelivery);
  const pending = hub.openSession(bob).challenge();
  hub.resetAuthority();
  assert.equal(stream.closed, true);
  const fresh = hub.openSession(alice);
  hub.openSession(bob);
  assert.throws(() => hub.confirm(pending, bob), denied);
  assert.throws(() => channel.challenge(), denied);
  assert.throws(() => channel.read(grant), denied);
  assert.throws(() => hub.share(pairing, [item]), denied);
  const token = hub.share(hub.confirm(fresh.challenge(), alice), [item]);
  assert.throws(() => fresh.read(grant), denied);
  assert.throws(() => channel.read(token), denied);
  assert.deepEqual(fresh.read(token), [item]);
});
