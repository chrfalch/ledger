import { extractUsageRecord, HubMeterStore } from '../meter/index.js';
import { withBudget } from './budget.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { ExecutionJournal, FixtureWitness, replacementDigest, type Scheduled } from '../execution/journal.js';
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
  assert.equal(queue.next('two', () => ({ ...inspect(), observedBinding: promoted.pin! }))?.state, 'uncertain');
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

test('tree cap and time box survive retries, extra submissions and a restart', t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { journal, restart } = fixture(t);
  const tree = [job('one'), job('two', 'two'), job('three', 'three')];
  const limits = { concurrency: 1, deadline: now + 100 };
  const queue = new Coordinator(journal, inspect);
  assert.deepEqual(queue.submit(tree, limits).map(op => op.state), ['queued', 'registered', 'registered']);
  assert.throws(() => queue.submit(tree, { ...limits, concurrency: 2 }), /limits/);
  assert.throws(() => queue.submit([job('extra')], { ...limits, deadline: now + 200 }), /limits/);
  assert.throws(() => journal.register(job('direct').start, tree[0].settings), /limits/);
  assert.equal(queue.next('one', inspect)?.state, 'uncertain');
  const db = restart();
  const again = new Coordinator(db, () => ({ ...inspect(), parentLimit: 10 }));
  assert.equal(again.submit(tree, limits)[1].detail, 'Parent full');
  now += 100;
  assert.deepEqual(again.refresh().map(op => op.state), ['uncertain', 'refused', 'refused']);
  assert.equal(again.next('two', inspect), null);
});

test('capacity recovery stays idle until requested and a stopped job never satisfies dependencies', t => {
  const { journal, restart } = fixture(t);
  let outside = 1;
  const check = () => ({ ...inspect(), outside });
  const queue = new Coordinator(journal, check);
  const jobs = [job('old'), job('priority', 'one', 3), job('child', 'two', 5, ['priority'])];
  queue.submit(jobs, { concurrency: 1, deadline: Date.now() + 20000 });
  outside = 0;
  for (const entry of jobs) assert.equal(journal.status(entry.start.operation, 'operator').state, 'registered');
  assert.equal(queue.next('one', check)?.start.operation, 'priority');
  assert.equal(queue.next('one', check), null);
  queue.resolve('priority', 'one', 'stopped', 'interrupted');
  const resumed = new Coordinator(restart(), check);
  assert.equal(resumed.next('one', check)?.start.operation, 'old');
  resumed.resolve('old', 'one', 'finished', 'verified');
  assert.equal(resumed.next('two', check), null);
  assert.equal(resumed.refresh().find(op => op.start.operation === 'child')?.detail, 'Waiting for priority');
});

test('expiry during binding reservation rolls back the pin and the unissued claim', t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { journal, db } = fixture(t);
  const registry = SubscriptionRegistry.create(db);
  const binding = { provider: 'fixture', instance: 'instance', subscription: 'shared', machine: 'one' };
  registry.register({ id: 'shared', provider: 'fixture', slots: 1 });
  registry.bind(binding);
  registry.report({ ...binding, at: now, remaining: 50 }, now);
  const task = job('late');
  task.start.session = 'late';
  journal.schedule([task], { concurrency: 1, deadline: now + 1 });
  assert.throws(() => journal.scan(inspect, () => {
    const pin = registry.reserveNew({ machine: 'one', provider: 'fixture', session: 'late', now, maxAgeMs: 10 });
    now++;
    return pin;
  }), /expired during reservation/);
  assert.equal(registry.isPinned({ ...binding, session: 'late' }), false);
  assert.equal(journal.scan(inspect)[0].state, 'refused');
});

test('scheduled pickup rechecks target identity and current quota, retaining the original pin', t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { journal, db } = fixture(t);
  const registry = SubscriptionRegistry.create(db);
  const observedBinding = { machine: 'one', instance: 'account', provider: 'fixture', subscription: 'shared' };
  registry.register({ id: 'shared', provider: 'fixture', slots: 1 });
  registry.bind(observedBinding);
  const report = (remaining: number) => registry.report({ ...observedBinding, remaining, at: now }, now);
  report(80);
  const queue = new Coordinator(journal, ...withSubscriptions(inspect, 100));
  const task = job('pinned');
  task.start.session = 'session';
  const [op] = queue.submit([task]);
  const valid = () => ({ ...inspect(), observedBinding });
  assert.equal(queue.next('one', inspect), null);
  for (const field of Object.keys(observedBinding)) {
    assert.equal(queue.next('one', () => ({ ...inspect(), observedBinding: { ...observedBinding, [field]: 'other' } })), null);
  }
  now += 101;
  assert.equal(queue.next('one', valid), null);
  report(0);
  report(80);
  assert.equal(queue.next('one', valid), null);
  now += 101;
  report(80);
  assert.ok(registry.isPinned(op.pin!));
  assert.equal(journal.status('pinned', 'operator').state, 'queued');
  assert.equal(queue.next('one', valid)?.state, 'uncertain');
  assert.equal(queue.next('one', valid), null);
});

test('an interrupted worker needs approval bound to the actual replacement after restart', t => {
  const { journal, db, restart } = fixture(t);
  const registry = SubscriptionRegistry.create(db);
  const observedBinding = { machine: 'one', instance: 'local', provider: 'fixture', subscription: 'shared' };
  const other = { ...observedBinding, machine: 'two', instance: 'remote' };
  registry.register({ id: 'shared', provider: 'fixture', slots: 1 });
  registry.bind(observedBinding);
  registry.bind(other);
  const now = Date.now();
  registry.report({ ...observedBinding, at: now, remaining: 50 }, now);
  let approvedReplacement: string | undefined;
  const ports = withSubscriptions(() => ({ ...inspect(), approvedReplacement }), 60000);
  const queue = new Coordinator(journal, ...ports);
  const first = job('original');
  first.start.session = 'initial';
  const next = job('replacement', 'two');
  next.start.task = first.start.task;
  next.start.session = 'fresh';
  queue.submit([first, next]);
  assert.ok(queue.next('one', () => ({ ...inspect(), observedBinding })));
  assert.equal(queue.next('two', () => ({ ...inspect(), observedBinding: other })), null);
  queue.resolve('original', 'one', 'stopped', 'checked-stop');
  const prior = journal.status('original', 'operator');
  assert.equal(queue.refresh()[1].detail, 'Replacement approval required');
  const replacement = { ...next, pin: { ...other, session: 'fresh' } };
  approvedReplacement = replacementDigest(prior, { ...replacement, pin: { ...replacement.pin, instance: 'changed' } });
  assert.equal(queue.refresh()[1].detail, 'Replacement approval mismatch');
  assert.equal(registry.isPinned(replacement.pin), false);
  const reopened = restart();
  const resumed = new Coordinator(reopened, ...ports);
  assert.equal(resumed.refresh()[1].state, 'registered');
  approvedReplacement = replacementDigest(prior, replacement);
  const [, accepted] = resumed.refresh();
  assert.equal(accepted.replaces, 'original');
  assert.equal(accepted.state, 'queued');
  assert.deepEqual(accepted.pin, replacement.pin);
  approvedReplacement = undefined;
  assert.equal(resumed.next('two', () => ({ ...inspect(), observedBinding: other })), null);
  approvedReplacement = replacementDigest(prior, replacement);
  assert.equal(resumed.next('two', () => ({ ...inspect(), observedBinding: other }))?.state, 'uncertain');
  assert.equal(resumed.next('two', () => ({ ...inspect(), observedBinding: other })), null);
});
