import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { ExecutionJournal, FixtureWitness } from '../execution/journal.js';
import { WakeJournal, type Notification, type Question } from '../wake/index.js';
import { hybrid, planRevision, type Plan } from './index.js';

const parent = { runId: 'feature', revision: 1, threadId: 'planner', generation: 1,
  environment: 'lab', installation: 'one' };
const research = { operation: 'a', task: 'research', repo: 'lab', host: 'worker', installation: 'two',
  caller: 'cli', parentRun: parent.runId, session: null, provider: null, model: null, runtime: null };
const followUp = { ...research, operation: 'b', task: 'synthesis' };
const ready = (op: { settings: { policyRevision: string } }) => ({ kind: 'ready' as const, hostLimit: 1, outside: 0, parentLimit: 1,
  policyRevision: op.settings.policyRevision, validUntil: Date.now() + 60000 });

function fixture(t: TestContext, review: Plan['review'] = 'parent', deadline = Date.now() + 60000) {
  const plan = { parent, research, followUp, review, deadline };
  const dir = mkdtempSync(join(tmpdir(), 'hybrid-'));
  const witness = new FixtureWitness(join(dir, 'copy'));
  const key = randomBytes(32);
  const pending: Question[] = [];
  const queued: Notification[] = [];
  function open(create = false) {
    const db = new DatabaseSync(join(dir, 'hub'));
    const hub = create ? ExecutionJournal.create(db, witness) : ExecutionJournal.open(db, witness);
    const wakes = new WakeJournal(join(dir, 'wake'), key, {
      inspect: () => ({ target: parent, pending }),
      queueOnly: {
        enqueue(n) { queued.push(n); },
        accepted(id) {
          const notification = queued.find(n => n.deliveryId === id);
          return notification && { kind: 'wake.accepted', notification };
        },
      },
    });
    if (create) {
      for (const op of [research, followUp]) hub.register(op, {
        model: 'model', runtime: 'approval-required', provider: 'fixture', policyRevision: planRevision(plan),
      });
      hub.reserve(research, ready);
      hub.pickup('a', 'two', ready);
    }
    return { hub, ...hybrid(plan, hub, wakes),
      change: (patch: Partial<Plan>) => hybrid({ ...plan, ...patch }, hub, wakes),
      close() { wakes.close(); db.close(); } };
  }
  let current = open(true);
  t.after(() => { current.close(); rmSync(dir, { recursive: true, force: true }); });
  return { get run() { return current; }, queued, pending,
    finish() { current.hub.reconcile('a', 'two', 'finished', 'research-report'); },
    restart() { current.close(); current = open(); } };
}

test('pre-approved work retries on capacity, never repeats uncertain pickup', t => {
  const f = fixture(t, 'automatic');
  assert.deepEqual(f.run.tick(ready), { state: 'prerequisite', detail: 'uncertain' });
  f.finish();
  assert.equal(f.run.tick(op => ({ ...ready(op), outside: 1 })).detail, 'Host full');
  f.restart();
  assert.equal(f.run.tick(ready).state, 'queued');
  assert.ok(f.run.hub.pickup('b', 'two', ready).picked);
  f.restart();
  assert.equal(f.run.tick(() => assert.fail()).state, 'uncertain');
  assert.equal(f.queued.length, 0);
});

test('pending question, queue acceptance and restart cannot substitute for a parent decision', t => {
  const f = fixture(t);
  f.finish();
  f.restart();
  f.pending.push({ target: parent, questionId: 'q', requestId: 'r', offerDigest: 'a'.repeat(64) });
  assert.equal(f.run.tick(ready).detail, 'question-pending');
  assert.equal(f.queued.length, 0);
  f.pending.pop();
  assert.equal(f.run.tick(ready).state, 'review');
  f.restart();
  assert.equal(f.run.tick(ready).state, 'review');
  assert.equal(f.queued.length, 1);
  assert.throws(() => f.run.decide({ ...parent, generation: 2 }, 'continue'), /Wrong parent/);
  f.run.decide(parent, 'continue');
  f.restart();
  assert.equal(f.run.tick(ready).state, 'queued');
  assert.equal(f.run.tick(() => assert.fail()).state, 'queued');
});

test('scope escalation wins against a late continue', t => {
  const f = fixture(t);
  f.finish();
  f.run.tick(ready);
  f.run.decide(parent, 'escalate');
  f.restart();
  assert.equal(f.run.decide(parent, 'continue'), 'escalate');
  assert.equal(f.run.tick(() => assert.fail()).state, 'operator');
});

test('expired plan never requests admission', t => {
  const f = fixture(t, 'automatic', Date.now() - 1);
  f.finish();
  assert.equal(f.run.tick(() => assert.fail()).state, 'expired');
});

test('restart cannot remove review or extend the registered deadline', t => {
  const f = fixture(t);
  f.finish();
  f.restart();
  assert.throws(() => f.run.change({ review: 'automatic' }), /Invalid fixture plan/);
  assert.throws(() => f.run.change({ deadline: Date.now() + 1000000 }), /Invalid fixture plan/);
  assert.equal(f.run.tick(ready).state, 'review');
});
