import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { Worker } from 'node:worker_threads';
import { SubscriptionRegistry } from '../subscriptions/index.js';
import { ExecutionJournal, FixtureWitness, Unconfirmed, type Start } from './journal.js';

const start: Start = {
  operation: 'cli', caller: 'alice', task: 'task', repo: 'org/app', host: 'mac', installation: 'mac-1',
  parentRun: 'parent', session: null, provider: null, model: null, runtime: null,
};
const defaults = { provider: 'codex', model: 'small', runtime: 'approval', policyRevision: 'p1' };
const ready = () => ({ kind: 'ready' as const, policyRevision: 'p1', validUntil: Date.now() + 60_000,
  hostLimit: 1, outside: 0, parentLimit: 1 });
const unexpected = (): never => assert.fail('Unexpected retry of admission');

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-start-'));
  const path = join(dir, 'witness.sqlite');
  const hub = join(dir, 'hub.sqlite');
  const witness = new FixtureWitness(path);
  const db = new DatabaseSync(hub);
  const journal = ExecutionJournal.create(db, witness);
  t.after(() => {
    if (db.isOpen) db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { journal, witness, db, path, hub };
}

test('registration pins defaults and binds the caller, task, target, parent and explicit settings', t => {
  const { journal } = fixture(t);
  const first = journal.register(start, defaults);
  assert.deepEqual(journal.register({ ...start }, { ...defaults, model: 'changed' }), first);
  for (const key of Object.keys(start).filter(key => key !== 'operation')) {
    assert.throws(() => journal.register({ ...start, [key]: 'changed' }, defaults), /Conflicting/);
  }
  assert.throws(() => journal.reserve({ ...start, model: defaults.model }, ready), /conflicting/);
  assert.throws(() => journal.status('cli', 'bob'), /Unknown/);
  assert.throws(() => journal.register({ ...start, operation: 'bad\0id' }, defaults), /Invalid/);
  assert.equal(journal.reserve(start, () => ({ ...ready(), validUntil: 0 })).state, 'registered');
  assert.equal(journal.reserve(start, () => ({ ...ready(), policyRevision: 'p2' })).state, 'registered');
  const refusal = journal.reserve(start, () => ({ kind: 'refused', reason: 'No target' }));
  assert.equal(refusal.state, 'refused');
  assert.deepEqual(journal.reserve(start, unexpected), refusal);
});

test('independent connections share task ownership, host and parent charges through uncertain pickup', t => {
  const { hub, journal, witness } = fixture(t);
  const db = new DatabaseSync(hub);
  try {
    const other = ExecutionJournal.open(db, witness);
    const same = { ...start, operation: 'canvas' };
    const local = { ...same, task: 'next', operation: 'local', parentRun: null };
    const remote = { ...same, task: 'next', operation: 'remote', host: 'linux', installation: 'linux-1' };
    for (const input of [start, same, local, remote]) journal.register(input, defaults);
    const queued = journal.reserve(start, ready);
    assert.equal(queued.state, 'queued');
    assert.deepEqual(other.reserve(start, unexpected), queued);
    assert.deepEqual(other.reserve(same, unexpected), { ...other.status('canvas', 'alice'),
      owner: 'cli', detail: 'Task reserved' });
    assert.equal(other.reserve(local, ready).detail, 'Host full');
    assert.equal(other.reserve(remote, ready).detail, 'Parent full');
    assert.throws(() => other.pickup('cli', 'linux-1', ready), /Wrong installation/);
    assert.equal(journal.pickup('cli', 'mac-1', () => ({ ...ready(), outside: 1 })).picked, false);
    assert.equal(other.pickup('cli', 'mac-1', ready).picked, true);
    assert.equal(journal.pickup('cli', 'mac-1', unexpected).picked, false);
    assert.equal(other.reserve(remote, ready).detail, 'Parent full');
    assert.throws(() => journal.reconcile('cli', 'mac-1', 'unused', ''), /Invalid/);
    const done = journal.reconcile('cli', 'mac-1', 'finished', 'receipt');
    assert.deepEqual(other.reconcile('cli', 'mac-1', 'finished', 'receipt'), done);
    assert.throws(() => other.reconcile('cli', 'mac-1', 'unused', 'different'), /Invalid/);
    assert.equal(other.reserve(remote, ready).state, 'queued');
    assert.deepEqual(other.reserve(start, unexpected), done);
  } finally { db.close(); }
});

test('failure after pin rolls back, durable admission captures the pin and does not repeat it', t => {
  const { journal, db, path } = fixture(t);
  const registry = SubscriptionRegistry.create(db);
  const binding = { machine: 'mac', provider: 'codex', instance: 'one', subscription: 'shared' };
  const input = { ...start, session: 's' };
  registry.register({ id: 'shared', provider: 'codex', slots: 1 });
  registry.bind(binding);
  registry.report({ ...binding, at: 1, remaining: 90 }, 1);
  const reserve = (tx: DatabaseSync) => {
    assert.equal(tx, db);
    assert.ok(tx.isTransaction);
    return new SubscriptionRegistry(tx).reserveNew({ machine: 'mac', provider: 'codex',
      session: 's', now: 1, maxAgeMs: 10 });
  };
  journal.register(input, defaults);
  assert.throws(() => journal.reserve(input, ready), /required/);
  assert.throws(() => journal.reserve(input, ready, tx => {
    reserve(tx);
    throw Error('Interrupted');
  }), /Interrupted/);
  assert.equal(journal.status('cli', 'alice').state, 'registered');
  assert.equal(db.prepare('SELECT 1 FROM subscription_pins').get(), undefined);
  const queued = journal.reserve(input, ready, reserve);
  assert.deepEqual(queued.pin, { ...binding, session: 's' });
  assert.deepEqual(journal.reserve(input, unexpected, unexpected), queued);
  const witness = new DatabaseSync(path, { readOnly: true });
  try {
    const changes = witness.prepare('SELECT changes FROM history WHERE seq=2').get()!.changes as Uint8Array;
    const replay = new DatabaseSync(':memory:');
    try {
      SubscriptionRegistry.create(replay);
      assert.ok(replay.applyChangeset(changes, { filter: table => table === 'subscription_pins' }));
      assert.equal(replay.prepare('SELECT session FROM subscription_pins').get()?.session, 's');
    } finally { replay.close(); }
  } finally { witness.close(); }
  assert.throws(() => journal.reconcile('cli', 'mac-1', 'unused', 'proof'), /release failed/);
  assert.equal(journal.status('cli', 'alice').state, 'queued');
  journal.reconcile('cli', 'mac-1', 'unused', 'proof', (tx, pin) => new SubscriptionRegistry(tx).release(pin));
  assert.equal(db.prepare('SELECT released FROM subscription_pins').get()?.released, 1);
});

test('missing append blocks acknowledgement, reads, new work and pickup until restart repairs one tail', t => {
  const { journal, witness, path, db, hub } = fixture(t);
  journal.register(start, defaults);
  witness.append = () => { throw Error('Unavailable'); };
  assert.throws(() => journal.reserve(start, ready), Unconfirmed);
  assert.throws(() => journal.status('cli', 'alice'), Unconfirmed);
  assert.throws(() => journal.register({ ...start, operation: 'next' }, defaults), Unconfirmed);
  assert.throws(() => journal.pickup('cli', 'mac-1', unexpected), Unconfirmed);
  db.close();
  const reopened = new DatabaseSync(hub);
  try {
    const recovered = ExecutionJournal.open(reopened, new FixtureWitness(path));
    assert.equal(recovered.reserve(start, unexpected).state, 'queued');
    assert.throws(() => recovered.status('next', 'alice'), /Unknown/);
    assert.equal(recovered.pickup('cli', 'mac-1', ready).picked, true);
  } finally { reopened.close(); }
});

test('lost append reply uses readback, interrupted pickup never gets a second release', t => {
  const { journal, witness, path, db } = fixture(t);
  const append = witness.append.bind(witness);
  witness.append = (store, entry) => {
    assert.equal(db.isTransaction, false);
    append(store, entry);
    throw Error('Lost reply');
  };
  journal.register(start, defaults);
  journal.reserve(start, ready);
  witness.append = () => {};
  assert.throws(() => journal.pickup('cli', 'mac-1', ready), Unconfirmed);
  const recovered = ExecutionJournal.open(db, new FixtureWitness(path));
  assert.equal(recovered.status('cli', 'alice').state, 'uncertain');
  assert.equal(recovered.pickup('cli', 'mac-1', unexpected).picked, false);
});

test('missing, substituted, corrupted or truncated witness closes the journal', t => {
  const { journal, db, path, hub } = fixture(t);
  const other = fixture(t);
  journal.register(start, defaults);
  journal.reserve(start, ready);
  assert.throws(() => ExecutionJournal.open(db, other.witness), Unconfirmed);
  assert.throws(() => ExecutionJournal.open(db, new FixtureWitness(hub)), Unconfirmed);
  renameSync(path, path + '.saved');
  assert.throws(() => journal.status('cli', 'alice'), Unconfirmed);
  renameSync(path + '.saved', path);
  const witness = new DatabaseSync(path);
  try {
    witness.exec("UPDATE history SET changes=x'00' WHERE seq=1");
    assert.throws(() => journal.pickup('cli', 'mac-1', unexpected), Unconfirmed);
    witness.exec('DELETE FROM history; UPDATE recovery SET confirmed=0');
    assert.throws(() => journal.recover(), Unconfirmed);
    assert.throws(() => journal.reserve(start, unexpected), Unconfirmed);
  } finally { witness.close(); }
});

test('simultaneous CLI and canvas writers get one reservation even after retrying a stale read', async t => {
  const { journal, hub, path } = fixture(t);
  const requests = [start, { ...start, operation: 'canvas' }];
  for (const input of requests) journal.register(input, defaults);
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const workers = requests.map(input => new Worker(`
    const { parentPort, workerData } = require('node:worker_threads');
    const { hub, path, input, gate, src, snapshot } = workerData;
    const { DatabaseSync } = require('node:sqlite');
    const { ExecutionJournal, FixtureWitness, Unconfirmed } = require(src);
    const db = new DatabaseSync(hub);
    const journal = ExecutionJournal.open(db, new FixtureWitness(path));
    parentPort.postMessage('ready');
    Atomics.wait(gate, 0, 0);
    try {
      parentPort.postMessage(journal.reserve(input, () => snapshot).state);
    } catch (error) {
      if (!(error instanceof Unconfirmed)) throw error;
      parentPort.postMessage('retry');
    } finally { db.close(); }
  `, { eval: true, execArgv: ['--require', 'tsx/cjs'], workerData: {
    hub, path, input, gate, src: join(import.meta.dirname, 'journal.ts'), snapshot: ready(),
  } }));
  try {
    await Promise.all(workers.map(worker => once(worker, 'message')));
    const replies = workers.map(worker => once(worker, 'message'));
    Atomics.store(gate, 0, 1);
    Atomics.notify(gate, 0);
    const results = await Promise.all(replies);
    assert.equal(results.filter(([state]) => state === 'queued').length, 1);
    const states = requests.map(input => journal.reserve(input, unexpected).state);
    assert.deepEqual(states.sort(), ['queued', 'registered']);
  } finally {
    await Promise.all(workers.map(worker => worker.terminate()));
  }
});
