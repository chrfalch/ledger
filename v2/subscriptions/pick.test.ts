import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickSubscription, type Pool } from './pick.js';

const request = { machine: 'm1', provider: 'p', session: 'new', now: 100, maxAgeMs: 10 };
const a = { subscription: 'a', machine: 'm1', provider: 'p', instance: 'local-a' };
const remote = { ...a, machine: 'm2', instance: 'other-name' };
const pool: Pool = {
  subscriptions: [{ id: 'a', provider: 'p', slots: 2 }, { id: 'b', provider: 'p', slots: 1 }],
  bindings: [a, remote, { ...a, subscription: 'b', instance: 'local-b' }],
  reports: [{ subscription: 'a', at: 100, remaining: 45 }, { subscription: 'b', at: 100, remaining: 80 }],
  reservations: [],
};
test('weight free slots and count remote reservations against the same subscription', () => {
  assert.equal(pickSubscription(pool, request).subscription, 'a');
  const busy = { ...pool, reservations: [{ ...remote, session: 'existing' }] };
  assert.equal(pickSubscription(busy, request).subscription, 'b');
  assert.equal(pickSubscription(busy, { ...request, machine: 'm2' }).instance, 'other-name');
  assert.equal(pickSubscription({ ...busy, reservations: [...busy.reservations, { ...a, session: 'next' }] },
    { ...request, machine: 'm2' }).kind, 'blocked');
});
test('take the lowest fresh observation once across hosts, independent of order', () => {
  const reports = [...pool.reports, { subscription: 'a', at: 90, remaining: 5 }];
  for (const rows of [reports, [...reports].reverse()])
    assert.equal(pickSubscription({ ...pool, reports: rows }, request).subscription, 'b');
});
test('missing, stale, future, exhausted or invalid readings cannot enable a proposal', () => {
  for (const [at, remaining] of [[89, 90], [101, 90], [100, 0], [100, NaN], [100, 101]])
    assert.equal(pickSubscription({ ...pool, reports: [{ subscription: 'a', at, remaining }] }, request).kind, 'blocked');
  assert.equal(pickSubscription(pool, { ...request, provider: 'other' }).kind, 'blocked');
});
test('preserve the exact session binding, block drift and reconsider only for a fresh session', () => {
  const active = { ...pool, reservations: [{ ...a, session: 'new' }] };
  assert.equal(pickSubscription({ ...active, reports: [] }, request).kind, 'pinned');
  assert.equal(pickSubscription(active, { ...request, machine: 'm2' }).kind, 'blocked');
  assert.equal(pickSubscription({ ...active, bindings: pool.bindings.slice(1) }, request).kind, 'blocked');
  assert.equal(pickSubscription(active, { ...request, session: 'fresh' }).subscription, 'b');
});
test('reject conflicting local aliases or duplicate session records', () => {
  assert.throws(() => pickSubscription({ ...pool, bindings: [a, { ...a, subscription: 'b' }] }, request));
  assert.throws(() => pickSubscription({ ...pool, reservations: [a, remote].map(b => ({ ...b, session: 'x' })) }, request));
});

test('an assigned worker cannot redirect uncertain pickup when fleet quota changes', async t => {
  const { ArrivalJournal } = await import('../arrival/index.js');
  const journal = new ArrivalJournal(':memory:', request.machine, () => false);
  t.after(() => journal.close());
  const bind = (snapshot: Pool) => {
    const selected = pickSubscription(snapshot, request);
    assert.notEqual(selected.kind, 'blocked');
    return { operationId: 'start', taskId: 'task', sessionId: request.session, target: request.machine,
      model: 'fixture', provider: request.provider, reasoningEffort: 'high', runtimeMode: 'approval-required',
      projectId: 'project', firstMessageDigest: 'a'.repeat(64),
      providerInstance: selected.instance!, subscriptionId: selected.subscription! };
  };
  const first = bind(pool);
  assert.equal(journal.pickup(first).status, 'launch');
  const changed = { ...pool, reports: pool.reports.slice(1) };
  assert.throws(() => journal.pickup(bind(changed)), /conflict/);
  const reserved = { ...changed, reservations: [{ ...a, session: request.session }] };
  assert.equal(journal.pickup(bind(reserved)).status, 'uncertain');
});
