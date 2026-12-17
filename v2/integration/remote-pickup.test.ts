import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { registry } from '../../tools/models.js';
import { V1_PLACEMENT_FIXTURES } from '../baseline/fixtures.js';
import { ExecutionJournal, FixtureWitness, Unconfirmed } from '../execution/journal.js';
import { SubscriptionRegistry } from '../subscriptions/index.js';
import { pickupRemote, reserveRemote } from './remote-pickup.js';

const remote = V1_PLACEMENT_FIXTURES.find(s => s.id === 'heavy-task-picks-large-remote')!;
const scenario = { ...remote, settings: { ...remote.settings, hosts: {
  alpha: { runtimeMode: 'approval-required' }, beta: { runtimeMode: 'approval-required' },
} } };
const binding = { machine: 'beta', provider: 'claudeAgent', instance: 'acct-roomy', subscription: 'shared' };
const fallback = { ...binding, instance: 'acct-tight', subscription: 'backup' };
const live = { projectId: 'project', reasoningEffort: 'high', firstMessageDigest: 'a'.repeat(64),
  binding: { clientRequestId: 'request', environmentId: 'env-beta', projectRoot: '/synthetic/beta/repos/app' } };

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'remote-pickup-'));
  const path = join(dir, 'hub.sqlite');
  const witness = new FixtureWitness(join(dir, 'witness.sqlite'));
  let db = new DatabaseSync(path);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  let hub = ExecutionJournal.create(db, witness);
  let pool = SubscriptionRegistry.create(db);
  const now = Date.now();
  for (const account of [fallback, binding]) {
    pool.register({ id: account.subscription, provider: account.provider, slots: 1 });
    pool.bind(account);
    pool.report({ ...account, at: now, remaining: account === fallback ? 10 : 80 }, now);
  }
  const preflight = { kind: 'ready' as const, policyRevision: 'policy', validUntil: now + 60_000, hostLimit: 2, outside: 0 };
  const input = { operation: 'op', caller: 'cli', task: 'task', session: 'session', preflight,
    maxAgeMs: 60_000, installations: new Map([['env-beta', 'worker']]) };
  const reserve = () => reserveRemote(hub, scenario, registry(), input);
  const target = () => ({ ...preflight, registry: pool, installation: 'worker', observedBinding: binding,
    repo: scenario.repoKey, model: 'claude-opus-5-5', runtime: 'approval-required' });
  function reopen() {
    db.close();
    db = new DatabaseSync(path);
    hub = ExecutionJournal.open(db, witness);
    pool = new SubscriptionRegistry(db);
  }
  return { reserve, target, witness, reopen, get hub() { return hub; } };
}

test('remote placement pins the ranked subscription and refuses drift or an unverified live adapter', t => {
  const f = fixture(t);
  const queued = f.reserve();
  assert.equal(queued.state, 'queued');
  assert.deepEqual(queued.pin, { ...binding, session: 'session' });
  const target = f.target();
  for (const change of [{ observedBinding: fallback }, { observedBinding: null }, { runtime: 'full-access' },
    { repo: 'other' }, { model: 'other' }]) {
    const result = pickupRemote(f.hub, 'op', { ...target, ...change }, 'simulate');
    assert.equal(result.picked, false);
    assert.match(result.op.detail!, /changed|unavailable/);
  }
  const refused = pickupRemote(f.hub, 'op', target, live);
  assert.equal(refused.picked, false);
  assert.equal(refused.op.detail, 'Unverified live adapter');
  assert.deepEqual(f.hub.status('op', 'cli'), queued);
  assert.ok(target.registry.isPinned(queued.pin));
  assert.equal(pickupRemote(f.hub, 'op', target, 'simulate').picked, true);
});

test('interrupted pickup retains the same pin and never grants a second pickup', t => {
  const f = fixture(t);
  const queued = f.reserve();
  f.reopen();
  assert.deepEqual(f.reserve(), queued);
  const fault = t.mock.method(f.witness, 'append', () => { throw Error('interrupted'); });
  assert.throws(() => pickupRemote(f.hub, 'op', f.target(), 'simulate'), Unconfirmed);
  fault.mock.restore();
  f.reopen();
  // A fresh allocation would now choose the backup account.
  const now = Date.now();
  f.target().registry.report({ ...binding, at: now, remaining: 0 }, now);
  assert.deepEqual(f.reserve(), { ...queued, state: 'uncertain' });
  const retry = pickupRemote(f.hub, 'op', f.target(), 'simulate');
  assert.equal(retry.picked, false);
  assert.deepEqual(retry.op, { ...queued, state: 'uncertain' });
  assert.ok(f.target().registry.isPinned(queued.pin!));
});
