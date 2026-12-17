import { extractUsageRecord, HubMeterStore } from '../meter/index.js';
import { withBudget } from './budget.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { ExecutionJournal, FixtureWitness, type Scheduled } from '../execution/journal.js';
import { SubscriptionRegistry } from '../subscriptions/index.js';
import { Coordinator, withSubscriptions } from './coordinator.js';

function job(id: string, host = 'one', priority = 0, dependsOn: string[] = []): Scheduled {
  return {
    start: { operation: id, caller: 'operator', task: id, repo: 'fixture', host, installation: host,
      parentRun: 'feature', session: null, provider: null, model: null, runtime: null },
    settings: { provider: 'fixture', model: 'recording', runtime: 'restricted', policyRevision: 'r1' },
    job: { operation: id, dependsOn, priority, deadline: Date.now() + 60000 },
  };
}
const inspect = () => ({ kind: 'ready' as const, hostLimit: 1, parentLimit: 2, outside: 0,
  validUntil: Date.now() + 30000, policyRevision: 'r1' });

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'o2-'));
  const witness = new FixtureWitness(join(dir, 'witness'));
  const path = join(dir, 'db');
  let db = new DatabaseSync(path);
  const journal = ExecutionJournal.create(db, witness);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  return { journal, db, restart() {
    db.close();
    db = new DatabaseSync(path);
    return ExecutionJournal.open(db, witness);
  } };
}

test('two workers, interrupted release, recovered context and one dependent pickup', t => {
  const { journal, restart } = fixture(t);
  const queue = new Coordinator(journal, inspect);
  const tree = [job('join', 'one', 10, ['match', 'ui']), job('match'), job('ui', 'two'), job('extra', 'three')];
  const first = queue.submit(tree);
  assert.deepEqual(first.map(op => op.detail), ['Waiting for match, ui', null, null, 'Parent full']);
  assert.equal(queue.next('one', inspect)?.start.task, 'match');
  assert.equal(queue.next('two', inspect)?.start.task, 'ui');
  journal.reconcile('match', 'one', 'finished', 'match-receipt');
  // Simulated process loss before the normal post-release scan.
  const reopened = restart();
  const resumed = new Coordinator(reopened, inspect);
  assert.equal(reopened.status('extra', 'operator').state, 'queued');
  assert.equal(resumed.next('two', inspect), null);
  assert.equal(resumed.next('one', inspect), null);
  resumed.resolve('ui', 'two', 'finished', 'ui-receipt');
  const next = resumed.next('one', inspect)!;
  assert.deepEqual(next.settings, tree[0].settings);
  assert.deepEqual(next.start, tree[0].start);
  assert.deepEqual(next.schedule?.job.dependsOn, ['match', 'ui']);
  assert.equal(resumed.next('one', inspect), null);
  assert.equal(resumed.submit(tree)[0].state, 'uncertain');
});

test('single last slot goes to highest eligible priority across parents then FIFO', t => {
  const { journal, restart } = fixture(t);
  const low = job('early'), high = job('urgent', 'one', 3);
  high.start.parentRun = 'other';
  journal.schedule([low, job('late')]);
  journal.schedule([high]);
  const queue = new Coordinator(restart(), inspect);
  for (const id of ['urgent', 'early', 'late']) {
    assert.equal(queue.next('one', inspect)?.start.operation, id);
    queue.resolve(id, 'one', 'finished', id);
  }
});

test('changed priority, ordering and dependency bypass fail without partial registration', t => {
  const { journal } = fixture(t);
  const a = job('a'), b = job('b','one',1,['a']);
  journal.schedule([a,b]);
  assert.throws(() => journal.reserve(b.start, inspect), /queue scan/);
  assert.throws(() => journal.schedule([b,a]), /Conflicting/);
  assert.throws(() => journal.schedule([job('new'),a]), /Conflicting/);
  assert.throws(() => journal.status('new', 'operator'), /Unknown/);
  b.job.priority++;
  assert.throws(() => journal.schedule([a,b]), /Conflicting/);
  const queue = new Coordinator(journal, inspect);
  queue.resolve('a','one','unused','withdrawn');
  assert.equal(queue.next('one',inspect), null);
});

test('deadline, permission and capacity changes cannot silently start or duplicate work', t => {
  const { journal } = fixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const queue = new Coordinator(journal, inspect);
  const a = job('queued'), b = job('running','two'), c = job('waiting');
  c.job.deadline += 120000;
  queue.submit([a,b,c]);
  assert.equal(queue.next('one', () => ({ ...inspect(), policyRevision: 'r2' })), null);
  assert.equal(queue.next('two',inspect)?.start.task, 'running');
  now += 60001;
  assert.equal(journal.pickup('queued','one',inspect).picked, false);
  assert.deepEqual(queue.refresh().map(op => op.state), ['unused','uncertain','queued']);
  assert.equal(queue.next('one', () => ({ ...inspect(), outside: 1 })), null);
  assert.equal(queue.next('one',inspect)?.start.task, 'waiting');
});

test('a shared subscription defers one host, expires an unused pin, then holds an uncertain pin', t => {
  const { journal, db } = fixture(t);
  const pool = SubscriptionRegistry.create(db);
  const provider = 'fixture';
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  pool.register({ id: 'shared', provider, slots: 1 });
  const tree = [job('a'), job('b','two')];
  for (const { start } of tree) {
    const binding = { machine: start.host, instance: 'local', subscription: 'shared', provider };
    pool.bind(binding);
    pool.report({ ...binding, at: now, remaining: 80 }, now);
    start.session = start.operation;
  }
  tree[0].job.deadline = now + 10;
  const queue = new Coordinator(journal, ...withSubscriptions(inspect, 100000));
  const [first, second] = queue.submit(tree);
  assert.ok(pool.isPinned(first.pin!));
  assert.equal(second.state, 'registered');
  assert.ok(second.detail);
  now += 11;
  const [, promoted] = queue.refresh();
  assert.equal(pool.isPinned(first.pin!), false);
  assert.equal(promoted.pin?.session, 'b');
  assert.equal(queue.next('two', inspect)?.state, 'uncertain');
  now += 60000;
  queue.refresh();
  assert.ok(pool.isPinned(promoted.pin!));
  queue.resolve('b', 'two', 'finished', 'verified');
  assert.equal(pool.isPinned(promoted.pin!), false);
});

test('a stale parent policy cannot be overridden by a ready worker', t => {
  const { journal } = fixture(t);
  let policyRevision = 'r1';
  const coordinator = new Coordinator(journal, () => ({ ...inspect(), policyRevision }));
  coordinator.submit([job('first')]);
  policyRevision = 'r2';
  assert.equal(coordinator.next('one', inspect), null);
  assert.equal(journal.status('first', 'operator').state, 'queued');
});

test('meter gaps defer admission and block pickup across a parent restart', t => {
  const { journal, restart } = fixture(t);
  const meter = HubMeterStore.memory();
  t.after(() => meter.close());
  const check = withBudget(inspect, meter, (id, rev) => id === 'work' && rev === 'r1'
    ? { tokens: { enforcement: 'hard', providerEnforceable: true, limitTokens: 100 } } : {});
  const gap = () => meter.recordOfflineGap({ installation: 'one', taskId: 'work', pendingRecords: 1,
    reason: 'upload pending', observedAt: Date.now() });
  gap();
  const queue = new Coordinator(journal, check);
  const [work, other] = queue.submit([job('work', 'one', 5), job('other')]);
  assert.equal(work.state, 'registered');
  assert.match(work.detail!, /offline-gap/);
  assert.equal(other.state, 'queued');
  meter.clearOfflineGap('one', 'work');
  queue.resolve('other', 'one', 'unused', 'Confirmed no pickup');
  assert.equal(journal.status('work', 'operator').state, 'queued');
  gap();
  const resumed = new Coordinator(restart(), check);
  assert.equal(resumed.next('one', inspect), null);
  meter.clearOfflineGap('one', 'work');
  assert.equal(resumed.next('one', inspect)?.start.task, 'work');
});

test('budget preflight distinguishes unsupported caps, advisory limits and expired time', t => {
  const { journal } = fixture(t);
  const meter = HubMeterStore.memory();
  t.after(() => meter.close());
  const check = withBudget(inspect, meter, id => {
    if (id === 'missing') return undefined;
    if (id === 'elapsed') return { time: { clockBasis: 'utc-wall-ms', firstExecutionAt: Date.now() - 5000, limitMs: 1000 } };
    return { tokens: { enforcement: id === 'hard' ? 'hard' : 'advisory', providerEnforceable: false, limitTokens: 10 } };
  });
  const queue = new Coordinator(journal, check);
  const ops = queue.submit(['missing', 'elapsed', 'hard', 'soft'].map(id => job(id)));
  assert.deepEqual(ops.map(o => o.state), ['registered', 'registered', 'refused', 'queued']);
  assert.match(ops[1].detail!, /time-box-expired/);
  assert.equal(queue.next('one', inspect)?.start.task, 'soft');
});

test('a child consuming the remaining tree budget prevents an already reserved pickup', t => {
  const { journal } = fixture(t);
  const meter = HubMeterStore.memory();
  t.after(() => meter.close());
  const queue = new Coordinator(journal, withBudget(inspect, meter, () => ({
    tokens: { enforcement: 'hard', providerEnforceable: true, limitTokens: 100 },
  })));
  assert.equal(queue.submit([job('root')])[0].state, 'queued');
  meter.ingest({ batchId: 'final', installation: 'one', events: [], usage: [extractUsageRecord({
    provider: 'anthropic', model: 'claude-opus-5-5', transcriptId: 'transcript', messageId: 'message',
    observedAt: Date.now(), usage: { input_tokens: 90, output_tokens: 10 },
    attribution: { taskId: 'child', parentTaskId: 'root', installation: 'one', runId: 'run',
      attemptId: 'attempt', sessionId: 'session', workflowVersion: 'v1' },
  })] });
  assert.equal(queue.next('one', inspect), null);
  assert.equal(journal.status('root', 'operator').state, 'queued');
});
