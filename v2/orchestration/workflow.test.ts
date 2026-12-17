import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { ExecutionJournal, FixtureWitness } from '../execution/journal.js';
import { Coordinator } from './coordinator.js';
import { pinWorkflow, readWorkflow, workflowCheck, type Permission } from './workflow.js';

const original = { version: 'v1', role: 'reviewer', instructions: 'Check accessibility' };
const edited = { version: 'v2', role: 'reviewer', instructions: 'Also check contrast' };
function task(id: string, workflow = original) {
  return pinWorkflow({
    start: { operation: id, caller: 'owner', task: id, repo: 'fixture', host: 'one', installation: 'one',
      parentRun: 'feature', session: null, provider: null, model: null, runtime: null },
    settings: { provider: 'fixture', model: 'recording', runtime: 'restricted', policyRevision: 'p1' },
    job: { operation: id, dependsOn: [], priority: 0, deadline: Date.now() + 60000 },
  }, workflow, { parentLimit: 1, permissions: ['pickup', 'report'] });
}

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'workflow-'));
  const path = join(dir, 'journal');
  const witness = new FixtureWitness(join(dir, 'witness'));
  let db = new DatabaseSync(path);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const policy = { kind: 'ready' as const, hostLimit: 3, parentLimit: 3, outside: 0,
    validUntil: Date.now() + 30000, policyRevision: 'p1', permissions: ['pickup', 'report', 'draft'] as Permission[] };
  const check = workflowCheck(() => policy);
  return { check, policy, queue: new Coordinator(ExecutionJournal.create(db, witness), check),
    restart() {
      db.close();
      db = new DatabaseSync(path);
      return new Coordinator(ExecutionJournal.open(db, witness), check);
    } };
}

test('restart retains role, instructions and parent cap across edits and rollback', t => {
  const { queue, restart, check } = fixture(t);
  const defaults = { ...edited };
  const tree = [task('first'), task('second', defaults)];
  assert.equal(queue.submit(tree)[1].detail, 'Parent full');
  Object.assign(defaults, original);
  const changed = task('second', defaults);
  changed.job.deadline = tree[1].job.deadline;
  assert.throws(() => queue.submit([tree[0], changed]), /Conflicting/);
  const resumed = restart();
  assert.equal(readWorkflow(resumed.next('one', check)!).instructions, original.instructions);
  assert.equal(resumed.next('one', check), null);
  resumed.resolve('first', 'one', 'finished', 'first-proof');
  const second = resumed.next('one', check)!;
  assert.deepEqual(readWorkflow(second), { ...edited, parentLimit: 1, permissions: ['pickup', 'report'], policy: 'p1' });
  assert.equal(second.schedule?.job.deadline, tree[1].job.deadline);
  assert.equal(readWorkflow(resumed.submit([task('third', defaults)])[0]).version, 'v1');
});

test('queued work rejects revoked hub permission, stale worker policy and expired evidence', t => {
  const { queue, policy, check, restart } = fixture(t);
  queue.submit([task('queued')]);
  policy.permissions = [];
  const resumed = restart();
  assert.equal(resumed.next('one', () => { throw Error('Must stop at hub'); }), null);
  policy.permissions = ['pickup'];
  for (const change of [{ policyRevision: 'old' }, { validUntil: 0 }, { permissions: [] }]) {
    assert.equal(resumed.next('one', workflowCheck(() => ({ ...policy, ...change }))), null);
  }
  assert.equal(resumed.next('one', check)?.state, 'uncertain');
  assert.equal(restart().next('one', check), null);
});

test('live permissions can narrow a picked grant but never expand it', t => {
  const { queue, policy, check } = fixture(t);
  queue.submit([task('picked')]);
  const op = queue.next('one', check)!;
  const report = workflowCheck(() => policy, 'report');
  assert.equal(report(op).kind, 'ready');
  assert.equal(workflowCheck(() => policy, 'draft')(op).kind, 'refused');
  policy.permissions = ['pickup'];
  assert.equal(report(op).kind, 'refused');
  policy.policyRevision = 'p2';
  assert.equal(check(op).kind, 'deferred');
});
