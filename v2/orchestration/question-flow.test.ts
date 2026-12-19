import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { ExecutionJournal, FixtureWitness, type Scheduled } from '../execution/journal.js';
import { Coordinator } from './coordinator.js';
import { QuestionFlow } from './question-flow.js';

function child(id: string, host: string, dependsOn: string[] = []): Scheduled {
  return {
    start: {
      operation: id, caller: 'operator', task: id, repo: 'fixture', host, installation: host,
      parentRun: 'feature', session: null, provider: null, model: null, runtime: null,
    },
    settings: { provider: 'fixture', model: 'recording', runtime: 'restricted', policyRevision: 'r1' },
    job: { operation: id, dependsOn, priority: 0, deadline: Date.now() + 60_000 },
  };
}

const inspect = () => ({
  kind: 'ready' as const, hostLimit: 1, parentLimit: 2, outside: 0,
  validUntil: Date.now() + 30_000, policyRevision: 'r1',
});

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'question-flow-'));
  const witness = new FixtureWitness(join(dir, 'witness'));
  const execPath = join(dir, 'execution.sqlite');
  const qPath = join(dir, 'questions.sqlite');
  let execDb = new DatabaseSync(execPath);
  let qDb = new DatabaseSync(qPath);
  let journal = ExecutionJournal.create(execDb, witness);
  let flow = new QuestionFlow(qDb, new Coordinator(journal, inspect));

  t.after(() => {
    qDb.close();
    execDb.close();
    rmSync(dir, { recursive: true, force: true });
  });

  return {
    get journal() { return journal; },
    get flow() { return flow; },
    restart() {
      qDb.close();
      execDb.close();
      execDb = new DatabaseSync(execPath);
      qDb = new DatabaseSync(qPath);
      journal = ExecutionJournal.open(execDb, witness);
      flow = new QuestionFlow(qDb, new Coordinator(journal, inspect));
      return flow;
    },
  };
}

test('two-child dependency blocks completion on pending question across restart with durable answer identity and one dependent pickup', t => {
  const f = fixture(t);
  const tree = [child('child-1', 'one'), child('child-2', 'two', ['child-1'])];

  const submitted = f.flow.submit(tree);
  assert.deepEqual(submitted.map(op => [op.start.operation, op.state, op.detail]), [
    ['child-1', 'queued', null],
    ['child-2', 'registered', 'Waiting for child-1'],
  ]);
  assert.equal(f.flow.next('two', inspect), null);

  const first = f.flow.next('one', inspect)!;
  assert.equal(first.start.operation, 'child-1');
  assert.equal(first.state, 'uncertain');
  assert.equal(f.flow.next('one', inspect), null);

  const q = f.flow.ask({
    questionId: 'q-1', operation: 'child-1', installation: 'one', prompt: 'Use strict schema?',
  });
  assert.deepEqual(f.flow.pending('child-1'), [q]);
  assert.throws(() => f.flow.resolve('child-1', 'one', 'finished', 'premature'), /Question pending/);
  assert.equal(f.flow.next('two', inspect), null);

  // Process restart while question is still pending keeps completion and dependent blocked.
  f.restart();
  assert.deepEqual(f.flow.pending('child-1'), [q]);
  assert.throws(() => f.flow.resolve('child-1', 'one', 'finished', 'still-blocked'), /Question pending/);
  assert.equal(f.journal.status('child-1', 'operator').state, 'uncertain');
  assert.equal(f.journal.status('child-2', 'operator').state, 'registered');
  assert.equal(f.flow.next('one', inspect), null);
  assert.equal(f.flow.next('two', inspect), null);

  const answer = f.flow.answer({ questionId: 'q-1', answerId: 'ans-1', value: 'Yes, strict' });
  assert.match(answer.digest, /^[0-9a-f]{64}$/);
  assert.deepEqual(f.flow.pending('child-1'), []);
  assert.deepEqual(f.flow.answer({ questionId: 'q-1', answerId: 'ans-1', value: 'Yes, strict' }), answer);
  assert.throws(() => f.flow.answer({ questionId: 'q-1', answerId: 'ans-1', value: 'Changed' }), /Conflicting answer/);
  assert.throws(() => f.flow.answer({ questionId: 'q-1', answerId: 'ans-2', value: 'Yes, strict' }), /already answered/);

  // Restart after answering preserves durable answer identity and replay guards.
  f.restart();
  assert.deepEqual(f.flow.pending('child-1'), []);
  assert.deepEqual(f.flow.answers('child-1'), [answer]);
  assert.deepEqual(f.flow.answer({ questionId: 'q-1', answerId: 'ans-1', value: 'Yes, strict' }), answer);
  assert.throws(() => f.flow.answer({ questionId: 'q-1', answerId: 'ans-1', value: 'Tampered' }), /Conflicting answer/);
  assert.throws(() => f.flow.answer({ questionId: 'q-1', answerId: 'ans-2', value: 'Yes, strict' }), /already answered/);

  const receipt = `verified:${answer.answerId}:${answer.digest}`;
  f.flow.resolve('child-1', 'one', 'finished', receipt);
  assert.equal(f.journal.status('child-1', 'operator').state, 'finished');
  assert.equal(f.journal.status('child-2', 'operator').state, 'queued');

  const second = f.flow.next('two', inspect)!;
  assert.equal(second.start.operation, 'child-2');
  assert.equal(second.state, 'uncertain');
  assert.deepEqual(second.schedule?.job.dependsOn, ['child-1']);
  assert.equal(f.flow.next('two', inspect), null);

  // Restart, tree resubmission and completion replay cannot trigger a duplicate dependent pickup.
  f.restart();
  assert.equal(f.flow.next('two', inspect), null);
  assert.equal(f.flow.next('one', inspect), null);
  assert.equal(f.flow.submit(tree)[1].state, 'uncertain');
  f.flow.resolve('child-1', 'one', 'finished', receipt);
  assert.equal(f.flow.next('two', inspect), null);

  f.flow.resolve('child-2', 'two', 'finished', 'child-2-verified');
  assert.equal(f.journal.status('child-2', 'operator').state, 'finished');
  assert.equal(f.flow.next('one', inspect), null);
  assert.equal(f.flow.next('two', inspect), null);
});

test('enforces active-operation preconditions, multiple pending questions and cross-question answer identity', t => {
  const f = fixture(t);
  const tree = [child('child-1', 'one'), child('child-2', 'two', ['child-1'])];
  f.flow.submit(tree);

  assert.throws(
    () => f.flow.ask({ questionId: 'early', operation: 'child-1', installation: 'one', prompt: 'Too soon?' }),
    /active operation/
  );
  assert.throws(
    () => f.flow.answer({ questionId: 'missing', answerId: 'ans-0', value: 'none' }),
    /Unknown question/
  );

  assert.equal(f.flow.next('one', inspect)?.start.operation, 'child-1');
  assert.throws(
    () => f.flow.ask({ questionId: 'wrong-inst', operation: 'child-1', installation: 'two', prompt: 'Wrong worker?' }),
    /active operation/
  );

  const qA = f.flow.ask({ questionId: 'q-a', operation: 'child-1', installation: 'one', prompt: 'First?' });
  const qB = f.flow.ask({ questionId: 'q-b', operation: 'child-1', installation: 'one', prompt: 'Second?' });
  assert.deepEqual(f.flow.ask({ questionId: 'q-a', operation: 'child-1', installation: 'one', prompt: 'First?' }), qA);
  assert.throws(
    () => f.flow.ask({ questionId: 'q-a', operation: 'child-1', installation: 'one', prompt: 'Altered?' }),
    /Conflicting question/
  );

  f.flow.answer({ questionId: 'q-a', answerId: 'ans-a', value: 'One' });
  f.restart();
  assert.deepEqual(f.flow.pending('child-1'), [qB]);
  assert.throws(() => f.flow.resolve('child-1', 'one', 'finished', 'partial'), /Question pending/);
  assert.throws(
    () => f.flow.answer({ questionId: 'q-b', answerId: 'ans-a', value: 'Two' }),
    /Conflicting answer/
  );

  f.flow.answer({ questionId: 'q-b', answerId: 'ans-b', value: 'Two' });
  f.flow.resolve('child-1', 'one', 'finished', 'both-answered');
  assert.throws(
    () => f.flow.ask({ questionId: 'late', operation: 'child-1', installation: 'one', prompt: 'After done?' }),
    /active operation/
  );
  assert.equal(f.flow.next('two', inspect)?.start.operation, 'child-2');
  assert.equal(f.flow.next('two', inspect), null);
});

test('interrupted completion before rescan promotes dependent child for exactly one pickup after restart', t => {
  const f = fixture(t);
  f.flow.submit([child('child-1', 'one'), child('child-2', 'two', ['child-1'])]);
  assert.equal(f.flow.next('one', inspect)?.start.operation, 'child-1');
  f.flow.ask({ questionId: 'q-1', operation: 'child-1', installation: 'one', prompt: 'Proceed?' });
  f.flow.answer({ questionId: 'q-1', answerId: 'ans-1', value: 'Proceed' });

  // Simulate process loss after journal reconciliation before the coordinator rescan.
  f.journal.reconcile('child-1', 'one', 'finished', 'reconciled-before-crash');
  f.restart();
  assert.equal(f.journal.status('child-2', 'operator').state, 'queued');
  assert.equal(f.flow.next('two', inspect)?.start.operation, 'child-2');
  assert.equal(f.flow.next('two', inspect), null);

  f.restart();
  assert.equal(f.flow.next('two', inspect), null);
});
