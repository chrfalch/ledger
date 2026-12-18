import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { Worker } from 'node:worker_threads';
import { SubscriptionRegistry, type SubscriptionRequest } from './index.js';

const local = { machine: 'm1', provider: 'p', instance: 'one', subscription: 'shared' };
const remote = { ...local, machine: 'm2', instance: 'two' };
const other = { ...local, instance: 'three', subscription: 'backup' };
const request = { machine: 'm1', provider: 'p', session: 'first', now: 100, maxAgeMs: 10 };
const second = { ...request, machine: 'm2', session: 'second' };

function fixture(t: TestContext, slots = 1, path = ':memory:') {
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  const registry = SubscriptionRegistry.create(db);
  registry.register({ id: 'shared', provider: 'p', slots });
  registry.bind(local);
  registry.bind(remote);
  return { db, registry };
}

function backup(registry: SubscriptionRegistry) {
  registry.register({ id: 'backup', provider: 'p', slots: 1 });
  registry.bind(other);
  registry.report({ ...other, at: 100, remaining: 80 }, 100);
}

test('accept only registered providers and exact reporting bindings with valid readings', t => {
  const { registry } = fixture(t);
  for (const slots of [0, 1.5, NaN, Infinity])
    assert.throws(() => registry.register({ id: 'x', provider: 'p', slots }));
  assert.throws(() => registry.register({ id: 'shared', provider: 'q', slots: 9 }));
  assert.throws(() => registry.bind({ ...other, provider: 'q', subscription: 'shared' }));
  assert.throws(() => registry.bind(other));
  for (const patch of [{ provider: 'q' }, { machine: 'm2' }, { subscription: 'backup' },
    { instance: 'one\0suffix' }, { at: 101 }, { at: 1.5 }, { remaining: -1 }, { remaining: 101 },
    { remaining: NaN }])
    assert.throws(() => registry.report({ ...local, at: 100, remaining: 90, ...patch }, 100));
  assert.equal(registry.reserve(request).kind, 'blocked');
  backup(registry);
  assert.throws(() => registry.bind({ ...other, instance: local.instance }));
  assert.equal(registry.reserve(second).kind, 'blocked');
});

test('lowest fresh report wins until expiry, including ties, delayed holds and future clock skew', t => {
  const { registry } = fixture(t);
  registry.report({ ...local, at: 100, remaining: 90 }, 100);
  registry.report({ ...remote, at: 90, remaining: 0 }, 100);
  registry.report({ ...local, at: 90, remaining: 95 }, 100);
  assert.equal(registry.reserve(request).kind, 'blocked');
  assert.equal(registry.reserve({ ...request, now: 89 }).kind, 'blocked');
  assert.equal(registry.reserve({ ...request, now: 111 }).kind, 'blocked');
  assert.deepEqual(registry.reserveNew({ ...request, now: 101 }), { ...local, session: 'first' });
});

test('weight shared capacity once, preserve pins across quota loss and retire the exact released session', t => {
  const { registry } = fixture(t, 2);
  backup(registry);
  registry.report({ ...remote, at: 100, remaining: 40 }, 100);
  const pin = registry.reserveNew(request);
  assert.deepEqual(pin, { ...local, session: 'first' }); // 40 × 2 ties 80, earlier registration wins
  assert.deepEqual(registry.reserveNew({ ...request, session: 'extra' }), { ...other, session: 'extra' });
  registry.report({ ...remote, at: 100, remaining: 0 }, 100);
  assert.deepEqual(registry.reserve(request), { kind: 'pinned', pin });
  assert.throws(() => registry.reserveNew(request), /already pinned/);
  assert.equal(registry.reserve({ ...request, machine: remote.machine }).kind, 'blocked');
  assert.equal(registry.reserve({ ...request, provider: 'q' }).kind, 'blocked');
  for (const field of Object.keys(pin)) assert.equal(registry.release({ ...pin, [field]: 'wrong' }), false);
  assert.equal(registry.release(pin), true);
  assert.equal(registry.release(pin), false);
  registry.report({ ...remote, at: 120, remaining: 100 }, 120);
  assert.equal(registry.reserve({ ...request, now: 120 }).kind, 'blocked');
  assert.deepEqual(registry.reserveNew({ ...second, now: 120 }), { ...remote, session: 'second' });
});

test('read-only pickup check rejects a changed binding without freeing or redirecting the slot', t => {
  const { db, registry } = fixture(t);
  registry.report({ ...remote, at: 100, remaining: 90 }, 100);
  const pin = { ...local, session: request.session };
  assert.equal(registry.isPinned(pin), false);
  assert.deepEqual(registry.reserveNew(request), pin);
  assert.equal(registry.isPinned(pin), true);
  assert.equal(registry.isPinned({ ...pin, ...remote }), false);
  db.prepare('UPDATE subscription_bindings SET instance=? WHERE machine=?').run('changed', local.machine);
  assert.equal(registry.isPinned(pin), false);
  assert.equal(registry.reserve(request).kind, 'blocked');
  assert.equal(registry.reserve(second).kind, 'blocked');
  assert.equal(registry.release(pin), true);
  assert.equal(registry.reserve(second).kind, 'reserved');
});

test('admission and handoff join the caller transaction, including rollback and caught failures', t => {
  const { db, registry } = fixture(t);
  registry.report({ ...local, at: 100, remaining: 70 }, 100);
  db.exec('CREATE TABLE admissions(session TEXT PRIMARY KEY); BEGIN IMMEDIATE');
  const pin = new SubscriptionRegistry(db).reserveNew(request);
  db.prepare('INSERT INTO admissions VALUES (?)').run(pin.session);
  db.exec('ROLLBACK');
  assert.equal(db.prepare('SELECT 1 FROM admissions').get(), undefined);
  assert.deepEqual(registry.reserveNew(request), pin);

  db.exec("BEGIN IMMEDIATE; INSERT INTO admissions VALUES ('first')");
  assert.throws(() => registry.rebalance(pin, request, () => true), /released/);
  assert.throws(() => registry.rebalance(pin, { ...second, now: 120 }, () => true), /fresh quota/);
  assert.equal(registry.reserve(second).kind, 'blocked');
  assert.deepEqual(registry.reserve(request), { kind: 'pinned', pin });
  assert.equal(db.prepare('SELECT session FROM admissions').get()?.session, 'first');
  assert.deepEqual(registry.rebalance(pin, second, () => true), { ...remote, session: 'second' });
  db.exec('ROLLBACK');
  assert.deepEqual(registry.reserve(request), { kind: 'pinned', pin });

  backup(registry);
  const next = { ...request, session: 'fresh' };
  assert.deepEqual(registry.rebalance(pin, next, () => true), { ...other, session: next.session });
  assert.throws(() => registry.rebalance(pin, second, () => true), /No matching/);
  assert.equal(registry.reserve(request).kind, 'blocked');
  assert.equal(registry.reserve(second).kind, 'reserved');
});

async function race(path: string, requests: SubscriptionRequest[]) {
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const workers = requests.map(request => new Worker(`
    const { workerData: { path, request, gate, modulePath }, parentPort } = require('node:worker_threads');
    const { DatabaseSync } = require('node:sqlite');
    const { SubscriptionRegistry } = require(modulePath);
    const db = new DatabaseSync(path);
    db.exec('PRAGMA busy_timeout=5000');
    parentPort.postMessage('ready');
    Atomics.wait(gate, 0, 0);
    const result = new SubscriptionRegistry(db).reserve(request);
    db.close();
    parentPort.postMessage(result);
  `, { eval: true, execArgv: ['--require', 'tsx/cjs'],
    workerData: { path, request, gate, modulePath: join(import.meta.dirname, 'index.ts') } }));
  try {
    await Promise.all(workers.map(worker => once(worker, 'message')));
    const replies = workers.map(worker => once(worker, 'message'));
    Atomics.store(gate, 0, 1);
    Atomics.notify(gate, 0);
    return (await Promise.all(replies)).map(([reply]) => reply as ReturnType<SubscriptionRegistry['reserve']>);
  } finally {
    await Promise.all(workers.map(worker => worker.terminate()));
  }
}

test('independent writers race for the final fleet slot and replay after reopening', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'ledger-subscriptions-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'authority.sqlite');
  const { registry } = fixture(t, 1, path);
  registry.report({ ...local, at: 100, remaining: 90 }, 100);
  const requests = [request, second];
  const results = await race(path, requests);
  assert.deepEqual(results.map(r => r.kind).sort(), ['blocked', 'reserved']);
  const winner = results.findIndex(r => r.kind === 'reserved');
  const admitted = results[winner];
  assert.equal(admitted.kind, 'reserved');
  const reopened = new DatabaseSync(path);
  try {
    const authority = new SubscriptionRegistry(reopened);
    const replay = authority.reserve(requests[winner]);
    assert.equal(replay.kind, 'pinned');
    assert.deepEqual(replay.pin, admitted.pin);
    assert.equal(authority.reserve(requests[1 - winner]).kind, 'blocked');
    assert.equal(authority.release(replay.pin), true);
    const retries = await race(path, [requests[1 - winner], requests[1 - winner]]);
    assert.deepEqual(retries.map(r => r.kind).sort(), ['pinned', 'reserved']);
    for (const result of retries) {
      assert.ok(result.kind !== 'blocked');
      assert.equal(result.pin.session, requests[1 - winner].session);
    }
  } finally { reopened.close(); }
});

test('handoff approval is required for the actual replacement and refusal preserves the old pin', t => {
  const { registry } = fixture(t);
  registry.report({ ...local, at: 100, remaining: 90 }, 100);
  const pin = registry.reserveNew(request);
  assert.throws(() => registry.rebalance(pin, second, undefined as never), /not authorised/);
  assert.throws(() => registry.rebalance(pin, second, (_, to) => to.instance === 'other'), /not authorised/);
  assert.throws(() => registry.rebalance(pin, second, () => { throw Error('offline'); }), /offline/);
  assert.ok(registry.isPinned(pin));
  const replacement = registry.rebalance(pin, second, (from, to) => {
    assert.deepEqual(from, pin);
    assert.deepEqual(to, { ...remote, session: second.session });
    return Object.isFrozen(from) && Object.isFrozen(to);
  });
  assert.ok(registry.isPinned(replacement));
  assert.equal(registry.isPinned(pin), false);
});
