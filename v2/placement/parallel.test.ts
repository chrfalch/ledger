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
    tasks: ['first', 'second', 'third'].map(id => ({ id, diskBytes: 60, required: ['runtime.node26'],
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
    { lastSeen: now + 2000 }, { subscriptionRemaining: null }, { capabilities: ['codex.quota'] }]) {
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
