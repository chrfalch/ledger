import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parallelAdvice, type ParallelInput } from './parallel.js';

const now = 100_000;
function fixture(at = now): ParallelInput {
  const machines = ['a', 'b'].map(id => ({ id, lastSeen: at, runningTasks: 0, freeBytes: 100,
    maxRuns: 3, subscriptionRemaining: 75, capabilities: ['codex.quota', 'runtime.node26'] }));
  const bindings = machines.map(m => ({ machine: m.id, instance: 'local', provider: 'codex', subscription: 'shared' }));
  return { machines, verified: bindings.map(b => ({ ...b, at })),
    tasks: ['first', 'second', 'third'].map(id => ({ id, provider: 'codex', diskBytes: 60, required: ['runtime.node26'],
      budget: { dispatchAllowed: true, validUntil: at + 90_000 } })),
    pool: { subscriptions: [{ id: 'shared', provider: 'codex', slots: 3 }], bindings, reservations: [],
      reports: [{ subscription: 'shared', at, remaining: 75 }] } };
}

test('stable priority, expiring boosts, spreading and projected disk without modifying observations', () => {
  const input = fixture();
  Object.assign(input.tasks[1], { priority: 5, priorityUntil: now });
  input.tasks[2].priority = 1;
  const before = structuredClone(input);
  const result = parallelAdvice(input, now);
  assert.deepEqual(result.decisions.map(d => [d.task, d.assignment?.machine]), [
    ['third', 'a'], ['first', 'b'], ['second', undefined],
  ]);
  assert.deepEqual(result.decisions[1].rankedHosts, ['b']);
  assert.ok(result.decisions[2].candidates.every(c => c.reason === 'Insufficient disk'));
  assert.deepEqual(input, before);
  for (const task of input.tasks) task.diskBytes = 5;
  assert.deepEqual(parallelAdvice(input, now).decisions.map(d => d.assignment?.machine), ['a', 'b', 'a']);
  for (const m of input.machines) m.maxRuns = 1;
  assert.ok(parallelAdvice(input, now).decisions[2].candidates.every(c => c.reason === 'No confirmed host slot'));
});

test('shared slots, existing pins, minimum quota and binding drift are independent of CLI telemetry', () => {
  const input = fixture();
  input.pool.reservations = [{ ...input.verified[0], session: 'first' }, { ...input.verified[0], session: 'held' }];
  const [a, b, c] = parallelAdvice(input, now).decisions;
  assert.match(a.reason!, /pinned/);
  assert.equal(b.assignment?.machine, 'a');
  assert.equal(c.assignment, undefined);
  assert.match(c.candidates.find(r => r.machine === 'b')!.reason!, /slots/);
  input.pool.reports = [...input.pool.reports, { subscription: 'shared', at: now - 1, remaining: 0 }];
  assert.ok(parallelAdvice(input, now).decisions.every(d => !d.assignment));
  input.pool.reports = input.pool.reports.slice(0,1);
  input.verified[0].subscription = 'other';
  input.verified[1].at = now - 60_001;
  const result = parallelAdvice(input, now).decisions[1];
  assert.deepEqual(result.rankedHosts, ['a','b']);
  assert.ok(result.candidates.every(c => c.reason?.includes('binding')));
  assert.equal(result.assignment, undefined);
});

test('deny unknown or stale input, missing budgets and unavailable explicit choices', () => {
  for (const patch of [{ freeBytes: null }, { lastSeen: now - 60_001 }, { runningTasks: null },
    { lastSeen: now + 2000 }, { capabilities: ['codex.quota'] }]) {
    const input = fixture();
    for (const m of input.machines) Object.assign(m, patch);
    assert.ok(parallelAdvice(input, now).decisions.every(d => !d.assignment && !d.rankedHosts.length));
  }
  const input = fixture();
  input.tasks[0].budget = undefined;
  input.tasks[1].budget!.validUntil = now;
  input.tasks[2].budget!.dispatchAllowed = false;
  assert.ok(parallelAdvice(input, now).decisions.every(d => !d.assignment && d.reason?.includes('Budget')));
  const pinned = fixture();
  pinned.tasks[0].machine = 'b';
  pinned.tasks[1].model = 'unsupported';
  pinned.tasks[2].machine = 'missing';
  assert.deepEqual(parallelAdvice(pinned, now).decisions.map(d => d.assignment?.machine), ['b', undefined, undefined]);
  pinned.tasks[0].id = pinned.tasks[1].id;
  assert.throws(() => parallelAdvice(pinned, now), /Duplicate/);
});

test('CLI never prints private fields and returns partial advice when subscriptions are unverified', t => {
  const dir = mkdtempSync(join(tmpdir(), 'parallel-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = join(dir, 'input.json');
  const run = () => spawnSync(process.execPath, ['--import', 'tsx', join(import.meta.dirname, 'parallel.ts'), file], { encoding: 'utf8' });
  const input = fixture(Date.now());
  input.tasks.length = 2;
  writeFileSync(file, JSON.stringify(input));
  assert.equal(run().status, 0);
  input.tasks[0].account = 'unavailable';
  writeFileSync(file, JSON.stringify(input));
  const pinned = run();
  assert.equal(pinned.status, 2);
  assert.deepEqual(JSON.parse(pinned.stdout).decisions[0].picks, []);
  assert.match(JSON.parse(pinned.stdout).decisions[0].reason, /requested account/);
  writeFileSync(file, JSON.stringify({ ...input, verified: [], extra: 'PRIVATE' }));
  const blocked = run();
  assert.equal(blocked.status, 2);
  assert.equal(JSON.parse(blocked.stdout).advisoryOnly, true);
  assert.doesNotMatch(blocked.stdout, /PRIVATE/);
  writeFileSync(file, 'PRIVATE');
  const bad = run();
  assert.equal(bad.status, 1);
  assert.doesNotMatch(bad.stdout + bad.stderr, /PRIVATE/);
});

test('a Claude parent can plan mixed workers without borrowing quota from either provider', () => {
  const input = fixture();
  input.tasks[0].provider = 'claudeAgent';
  input.tasks[1].provider = 'codex';
  input.tasks[2].provider = 'claudeAgent';
  const binding = { machine: 'a', instance: 'sonnet', provider: 'claudeAgent', subscription: 'claude' };
  input.machines[0].runningTasks = 0;
  input.machines[0].capabilities = ['runtime.node26'];
  input.pool.bindings = [...input.pool.bindings, binding];
  input.pool.subscriptions = [...input.pool.subscriptions, { id: 'claude', provider: 'claudeAgent', slots: 1 }];
  input.verified.push({ ...binding, at: now });
  assert.equal(parallelAdvice(input, now).decisions[0].assignment, undefined);
  input.pool.reports = [...input.pool.reports, { subscription: 'claude', remaining: 25, at: now }];
  const result = parallelAdvice(input, now);
  assert.deepEqual(result.decisions.map(d => d.assignment && [d.assignment.provider, d.assignment.machine]),
    [['claudeAgent', 'a'], ['codex', 'b'], undefined]);
  input.verified.pop();
  assert.equal(parallelAdvice(input, now).decisions[0].assignment, undefined);
});

test('an unfamiliar worker needs no harness integration and a missing provider only ranks hosts', () => {
  const input = fixture();
  for (const task of input.tasks) task.provider = 'future-worker';
  input.tasks[0].provider = undefined;
  for (const host of input.machines) host.capabilities = ['runtime.node26'];
  for (const row of [...input.pool.subscriptions, ...input.pool.bindings, ...input.verified])
    row.provider = 'future-worker';
  const [unspecified, first, second] = parallelAdvice(input, now).decisions;
  assert.deepEqual(unspecified.rankedHosts, ['a', 'b']);
  assert.equal(unspecified.assignment, undefined);
  assert.equal(first.assignment?.provider, 'future-worker');
  assert.equal(second.assignment?.machine, 'b');
});

test('parallel placement checks Xcode version before reserving capacity', () => {
  const input = fixture();
  input.machines[0].capabilities.push('tool.xcode');
  input.machines[1].capabilities.push('tool.xcode.27.10');
  input.tasks[0].required.push('tool.xcode>=27.3');
  assert.equal(parallelAdvice(input, now).decisions[0].assignment?.machine, 'b');
  input.tasks[0].required = ['tool.xcode=27.3'];
  assert.equal(parallelAdvice(input, now).decisions[0].assignment, undefined);
});

test('D.18 pins an enrolled account even when a higher-quota alternative is available', () => {
  const input = fixture();
  const extra = { machine: 'b', instance: 'other', provider: 'codex', subscription: 'alternate' };
  input.pool.bindings = [...input.pool.bindings, extra];
  input.pool.subscriptions = [...input.pool.subscriptions, { id: 'alternate', provider: 'codex', slots: 4 }];
  input.pool.reports = [...input.pool.reports, { subscription: 'alternate', at: now, remaining: 100 }];
  input.verified.push({ ...extra, at: now });
  input.tasks[0].account = 'shared';
  input.tasks[0].machine = 'b';
  const decide = () => parallelAdvice(input, now).decisions[0];
  assert.equal(decide().assignment?.subscription, 'shared');
  input.verified[1].at = now - 60_001;
  assert.deepEqual(decide().picks, []);
  assert.match(decide().reason!, /account binding/);
  input.tasks[0].machine = 'unknown';
  assert.equal(decide().reason, 'Requested machine absent');
  input.tasks[0].account = '';
  assert.throws(decide, /Invalid planning label/);
});

test('D.18 reports clock skew and expired tools rather than moving to an incompatible machine', () => {
  const input = fixture();
  const task = input.tasks[0];
  task.required.push('tool.xcode>=27.3');
  const [m5, mini] = input.machines;
  m5.capabilities.push('tool.xcode.27.2');
  mini.capabilities.push('tool.xcode.27.3');
  mini.runningTasks = 2;
  const decide = () => parallelAdvice(input, now).decisions[0];
  assert.deepEqual(decide().picks, ['b']);
  const match = decide().candidates.find(c => c.machine === 'b')!;
  assert.deepEqual(match.evidence, { lastSeen: now, xcode: '27.3', runningTasks: 2 });
  assert.equal(match.bindingAt, now);
  assert.equal(match.quotaAt, now);
  mini.lastSeen -= 60_001;
  assert.deepEqual(decide().picks, []);
  task.machine = 'b';
  assert.match(decide().reason!, /stale/);
  mini.lastSeen = now + 2000;
  assert.match(decide().reason!, /clock ahead/);
});

test('D.18 never borrows Codex quota or uses past Neon success to infer current capacity', () => {
  const input = fixture();
  const task = input.tasks[0];
  task.provider = 'antigravity';
  task.machine = 'a';
  const decide = () => parallelAdvice(input, now).decisions[0];
  input.machines[0].capabilities.push('neon.completed.24h');
  assert.match(decide().reason!, /binding/);
  const neon = { machine: 'a', instance: 'neon', provider: 'antigravity', subscription: 'neon-plan' };
  input.pool.bindings = [...input.pool.bindings, neon];
  input.verified.push({ ...neon, at: now });
  input.pool.subscriptions = [...input.pool.subscriptions, { provider: neon.provider, id: neon.subscription, slots: 1 }];
  assert.match(decide().reason!, /quota missing/);
  const report = { subscription: neon.subscription, at: now, remaining: 0 };
  input.pool.reports = [...input.pool.reports, report];
  assert.match(decide().reason!, /quota exhausted/);
  report.remaining = 30;
  report.at = now + 1;
  assert.match(decide().reason!, /clock ahead/);
  report.at = now - 60_001;
  assert.match(decide().reason!, /quota stale/);
  report.at = now;
  assert.equal(decide().assignment?.provider, 'antigravity');
  task.account = 'shared';
  assert.deepEqual(decide().picks, []);
});

test('D.18 exposes tied alternatives without crediting the same slot twice', () => {
  const input = fixture();
  input.pool.subscriptions[0].slots = 1;
  const before = structuredClone(input);
  const result = parallelAdvice(input, now);
  assert.equal(result.advisoryOnly, true);
  assert.deepEqual(result.decisions.map(d => d.picks), [['a', 'b'], [], []]);
  assert.deepEqual(input, before);
});
