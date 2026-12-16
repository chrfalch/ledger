import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { ExecutionJournal, FixtureWitness, type Start } from '../execution/journal.js';
import { SubscriptionRegistry } from '../subscriptions/index.js';

test('two machines compete for one account, then recover and hand off without a stranded task', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-admission-'));
  const file = join(dir, 'hub.sqlite');
  const witness = new FixtureWitness(join(dir, 'second.sqlite'));
  let db = new DatabaseSync(file);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  let hub = ExecutionJournal.create(db, witness);
  let pool = SubscriptionRegistry.create(db);
  const defaults = { provider: 'test', model: 'small', runtime: 'approval-required', policyRevision: 'policy' };
  const inspect = () => ({ kind: 'ready' as const, policyRevision: 'policy', validUntil: Date.now() + 10000,
    hostLimit: 1, outside: 0 });
  pool.register({ id: 'shared', provider: 'test', slots: 1 });
  function start(host: string, caller: string): Start {
    const binding = { machine: host, provider: 'test', instance: host + '-local', subscription: 'shared' };
    pool.bind(binding);
    pool.report({ ...binding, at: 100, remaining: 80 }, 100);
    const input = { caller, operation: 'op-' + host, task: 'task-' + host, host,
      installation: 'install-' + host, session: 'session-' + host, repo: 'fixture',
      parentRun: null, provider: null, model: null, runtime: null };
    hub.register(input, defaults);
    return input;
  }
  const first = start('a', 'canvas');
  const second = start('b', 'cli');
  function reserve(connection: DatabaseSync, input: Start) {
    assert.ok(connection.isTransaction);
    return new SubscriptionRegistry(connection).reserveNew({ machine: input.host, provider: 'test',
      session: input.session!, now: 100, maxAgeMs: 10 });
  }
  const winner = hub.reserve(first, inspect, reserve);
  assert.equal(winner.pin?.instance, 'a-local');
  assert.throws(() => hub.reserve(second, inspect, reserve), /available slots/);
  assert.equal(hub.status(second.operation, second.caller).state, 'registered');
  db.close();
  db = new DatabaseSync(file);
  hub = ExecutionJournal.open(db, witness);
  pool = new SubscriptionRegistry(db);
  assert.deepEqual(hub.reserve(first, inspect, reserve), winner);
  assert.equal(hub.pickup(first.operation, first.installation, inspect).picked, true);
  assert.equal(hub.pickup(first.operation, first.installation, inspect).picked, false);
  assert.throws(() => hub.reserve(second, inspect, reserve), /available slots/);
  hub.reconcile(first.operation, first.installation, 'finished', 'fixture-receipt', (_, pin) => pool.release(pin));
  assert.equal(pool.isPinned(winner.pin!), false);
  assert.equal(hub.reserve(second, inspect, reserve).pin?.instance, 'b-local');
});
