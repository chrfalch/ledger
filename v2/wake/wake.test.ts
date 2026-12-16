import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { WakeJournal, type Adapter, type Binding, type Consumption,
  type Decision, type Notification, type Question } from './index.js';

const parent: Binding = {
  runId: 'run', revision: 7, installation: 'worker', environment: 'env', threadId: 'parent', generation: 1,
};
const question: Question = {
  target: parent, requestId: 'request', questionId: 'question', offerDigest: 'a'.repeat(64),
};
const payload = Buffer.from('synthetic private value\0with exact bytes\n');
const successor = { ...parent, generation: 2 };

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-wake-'));
  const path = join(dir, 'worker.sqlite');
  const key = randomBytes(32);
  const state = { target: parent, pending: [] as Question[], now: 0 };
  const queued: Notification[] = [];
  const answers: Decision[] = [];
  const adapter: Adapter = {
    inspect: () => state,
    queueOnly: {
      enqueue(n) {
        assert.equal(n.mode, 'queue');
        assert.equal(n.kind, 'parent.resume');
        assert.deepEqual(n.target, state.target);
        queued.push(n);
      },
      accepted(deliveryId) {
        const notification = queued.find(n => n.deliveryId === deliveryId);
        if (notification) return { kind: 'wake.accepted', notification };
      },
    },
    exactAnswer: {
      respond(decision, bytes) {
        assert.deepEqual(decision.question.target, state.target);
        assert.deepEqual(state.pending.find(q => q.requestId === decision.question.requestId), decision.question);
        assert.deepEqual(bytes, payload);
        assert.equal(decision.digest, createHash('sha256').update(bytes).digest('hex'));
        answers.push(decision);
        state.pending = state.pending.filter(q => q.requestId !== decision.question.requestId);
      },
      consumed: () => undefined,
    },
  };
  const open = (secret = key) => new WakeJournal(path, secret, adapter, () => state.now);
  let db = open();
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  return { get db() { return db; }, path, state, adapter, queued, answers, open,
    restart() { db.close(); db = open(); } };
}

test('defer a known question, then queue through another opening during delivery', t => {
  const f = fixture(t);
  f.db.record('resume', parent);
  f.state.pending = [question];
  assert.equal(f.db.notify('resume'), 'question-pending');
  assert.throws(() => f.db.process('resume', parent, () => 'incorrect'), /Question pending/);
  f.restart();
  assert.deepEqual(f.db.outstanding().wakes, ['resume']);
  assert.equal(f.queued.length, 0);
  f.state.pending = [];
  const queue = f.adapter.queueOnly!;
  const enqueue = queue.enqueue;
  queue.enqueue = notification => {
    f.state.pending = [question];
    enqueue(notification);
  };
  assert.equal(f.db.notify('resume'), 'accepted');
  assert.deepEqual(f.state.pending, [question]);
  assert.equal(f.answers.length, 0);
  assert.equal(f.queued.length, 1);
  assert.equal(f.db.status('resume').result, null);
  f.state.now = 60_000;
  assert.equal(f.db.notify('resume'), 'question-pending');
  assert.equal(f.queued.length, 1);
});

test('unsupported adapters fail closed even with an idle parent', t => {
  const f = fixture(t);
  delete f.adapter.queueOnly;
  delete f.adapter.exactAnswer;
  f.db.record('resume', parent);
  assert.equal(f.db.notify('resume'), 'unsupported');
  assert.deepEqual(f.db.status('resume').attempts, []);
  f.state.pending = [question];
  f.db.accept(question, 'd', payload);
  assert.equal(f.db.apply('d'), 'unsupported');
  assert.equal(f.db.answerStatus('d'), 'accepted');
});

test('lost queue reply, reopen, receipt and one atomic processing result for manual and automatic resume', t => {
  const f = fixture(t);
  f.db.record('resume', parent);
  const queue = f.adapter.queueOnly!;
  const enqueue = queue.enqueue;
  queue.enqueue = n => {
    assert.equal(f.db.status('resume').attempts[0].accepted, false);
    enqueue(n);
    throw new Error('lost reply');
  };
  assert.throws(() => f.db.notify('resume'), /lost reply/);
  f.restart();
  f.db.record('resume', parent);
  assert.equal(f.db.notify('resume'), 'accepted');
  assert.equal(f.db.status('resume').attempts[0].accepted, true);
  assert.throws(() => f.db.process('resume', parent, () => { throw new Error('crash'); }), /crash/);
  assert.equal(f.db.status('resume').result, null);
  assert.equal(f.db.process('resume', parent, () => 'ready'), 'ready');
  f.restart();
  f.state.now = 600_000;
  assert.equal(f.db.notify('resume'), 'processed');
  assert.equal(f.db.process('resume', parent, () => assert.fail()), 'ready');
  assert.equal(f.queued.length, 1);
  assert.deepEqual(f.db.outstanding().wakes, []);
});

test('unknown and accepted deliveries share bounded backoff and a single logical claim', t => {
  const f = fixture(t);
  f.db.record('resume', parent);
  const queue = f.adapter.queueOnly!;
  const accepted = queue.accepted;
  queue.accepted = () => undefined;
  assert.equal(f.db.notify('resume'), 'unresolved');
  f.restart();
  const second = f.open();
  try {
    for (const delay of [30, 60, 120, 240, 300, 300]) {
      f.state.now += delay * 1000 - 1;
      const count = f.queued.length;
      assert.equal(f.db.notify('resume'), 'unresolved');
      assert.equal(f.queued.length, count);
      f.state.now++;
      assert.equal(second.notify('resume'), 'unresolved');
      assert.equal(f.db.notify('resume'), 'unresolved');
      assert.equal(f.queued.length, count + 1);
    }
    assert.equal(new Set(f.queued.map(n => n.deliveryId)).size, 7);
    queue.accepted = accepted;
    assert.equal(f.db.notify('resume'), 'accepted');
    assert.ok(f.db.status('resume').attempts.every(a => a.accepted));
    f.state.now += 300_000;
    assert.equal(f.db.notify('resume'), 'accepted');
    for (const n of [...f.queued].reverse()) {
      assert.equal(n.operationId, 'resume');
      assert.equal(second.process(n.operationId, n.target, () => n.deliveryId), f.queued.at(-1)!.deliveryId);
    }
  } finally { second.close(); }
});

test('recheck binding at pickup and processing, reconcile before explicit replacement', t => {
  const f = fixture(t);
  f.db.record('resume', parent);
  for (const key of Object.keys(parent) as (keyof Binding)[]) {
    const other = { ...parent, [key]: typeof parent[key] === 'number' ? 23 : 'other' };
    assert.throws(() => f.db.record('resume', other), /conflict/);
    assert.throws(() => f.db.process('resume', other, () => 'wrong'), /Wrong parent/);
    f.state.target = other;
    assert.throws(() => f.db.notify('resume'), /Stale/);
    assert.throws(() => f.db.process('resume', parent, () => 'wrong'), /Stale/);
  }
  f.state.target = parent;
  const queue = f.adapter.queueOnly!;
  const accepted = queue.accepted;
  queue.accepted = () => undefined;
  assert.equal(f.db.notify('resume'), 'unresolved');
  const replacement = { ...successor, threadId: 'replacement' };
  f.state.target = replacement;
  assert.throws(() => f.db.rebind('resume', replacement), /Unresolved/);
  queue.accepted = () => ({ kind: 'wake.accepted', notification: { ...f.queued[0], target: replacement } });
  assert.throws(() => f.db.rebind('resume', replacement), /Conflicting/);
  queue.accepted = accepted;
  f.db.rebind('resume', replacement);
  f.restart();
  f.db.record('resume', parent);
  assert.throws(() => f.db.process('resume', parent, () => 'old'), /Wrong parent/);
  assert.equal(f.db.notify('resume'), 'accepted');
  assert.deepEqual(f.queued[1].target, replacement);
  assert.equal(f.db.process('resume', replacement, () => 'ready'), 'ready');
});

test('an uncertain answer blocks a wake and rebind until the original receiver confirms it', t => {
  const f = fixture(t);
  f.db.record('resume', parent);
  f.state.pending = [question];
  assert.equal(f.db.notify('resume'), 'question-pending');
  f.db.accept(question, 'd', payload);
  assert.equal(f.db.apply('d'), 'unresolved');
  assert.deepEqual(f.state.pending, []);
  f.restart();
  assert.equal(f.db.notify('resume'), 'question-pending');
  assert.throws(() => f.db.process('resume', parent, () => 'wrong'), /Question pending/);
  f.state.target = successor;
  assert.throws(() => f.db.rebind('resume', successor), /Question pending/);
  assert.equal(f.queued.length, 0);
  f.adapter.exactAnswer!.consumed = () => ({ kind: 'answer.consumed', decision: f.answers[0] });
  assert.equal(f.db.apply('d'), 'applied');
  f.db.rebind('resume', successor);
  assert.equal(f.db.notify('resume'), 'accepted');
  assert.deepEqual(f.queued.map(n => n.target), [successor]);
  assert.equal(f.db.process('resume', successor, () => 'ready'), 'ready');
});

for (const [winner, loser] of [['parent', 'operator'], ['operator', 'parent']]) {
  test(`one winner when ${winner} arrives first, encrypted recovery and exact pending request`, t => {
    const f = fixture(t);
    const other = { ...question, requestId: 'other', questionId: 'other' };
    f.state.pending = [other, question];
    const second = f.open();
    try {
      assert.equal(f.db.accept(question, winner, payload), 'accepted');
      assert.throws(() => second.accept(question, loser, payload), /already accepted/);
      assert.throws(() => second.accept(question, winner, Buffer.from('changed')), /conflict/);
      assert.equal(second.accept(question, winner, payload), 'accepted');
    } finally { second.close(); }
    assert.ok(!readFileSync(f.path).includes(payload));
    f.restart();
    const wrong = f.open(randomBytes(32));
    try { assert.throws(() => wrong.apply(winner)); } finally { wrong.close(); }
    assert.deepEqual(f.db.outstanding().answers, [winner]);
    const port = f.adapter.exactAnswer!;
    port.consumed = () => ({ kind: 'answer.consumed', decision: f.answers[0] });
    assert.equal(f.db.apply(winner), 'applied');
    assert.deepEqual(f.state.pending, [other]);
    assert.equal(f.answers.length, 1);
    assert.equal(f.answers[0].decisionId, winner);
    assert.equal(f.db.accept(question, winner, payload), 'applied');
    assert.throws(() => f.db.apply(loser), /Unknown/);
  });
}

test('reset or changed request before pickup never retargets accepted bytes', t => {
  const f = fixture(t);
  f.state.pending = [question];
  f.db.accept(question, 'd', payload);
  f.restart();
  for (const pending of [[], [question, question], [{ ...question, requestId: 'reused' }],
    [{ ...question, questionId: 'different' }], [{ ...question, offerDigest: 'b'.repeat(64) }]]) {
    f.state.pending = pending;
    assert.throws(() => f.db.apply('d'), /pending request/);
  }
  f.state.target = successor;
  f.state.pending = [{ ...question, target: successor }];
  assert.throws(() => f.db.apply('d'), /Stale/);
  assert.equal(f.db.answerStatus('d'), 'accepted');
  assert.equal(f.answers.length, 0);
});

test('lost answer reply, restart both sides, require durable exact consumption even after reset', t => {
  const f = fixture(t);
  const receiptPath = join(f.path, '..', 'receiver.sqlite');
  f.state.pending = [question];
  f.db.accept(question, 'd', payload);
  const port = f.adapter.exactAnswer!;
  const respond = port.respond;
  port.respond = (d, bytes) => {
    assert.equal(f.db.answerStatus('d'), 'unresolved');
    respond(d, bytes);
    const receiver = new DatabaseSync(receiptPath);
    receiver.exec('CREATE TABLE evidence(receipt TEXT)');
    receiver.prepare('INSERT INTO evidence VALUES (?)').run(JSON.stringify({ kind: 'answer.consumed', decision: d }));
    receiver.close();
    throw new Error('lost reply');
  };
  assert.throws(() => f.db.apply('d'), /lost reply/);
  f.restart();
  assert.deepEqual(f.state.pending, []);
  assert.equal(f.db.apply('d'), 'unresolved');
  f.state.target = successor;
  const decision = f.answers[0];
  for (const forged of [{ ...decision, question: { ...question, target: successor } },
    { ...decision, question: { ...question, requestId: 'other' } },
    { ...decision, decisionId: 'other' }, { ...decision, digest: 'f'.repeat(64) }]) {
    port.consumed = () => ({ kind: 'answer.consumed', decision: forged });
    assert.throws(() => f.db.apply('d'), /Conflicting/);
    assert.equal(f.db.answerStatus('d'), 'unresolved');
  }
  port.consumed = () => {
    const receiver = new DatabaseSync(receiptPath, { readOnly: true });
    try { return JSON.parse(receiver.prepare('SELECT receipt FROM evidence').get()!.receipt as string) as Consumption; }
    finally { receiver.close(); }
  };
  assert.equal(f.db.apply('d'), 'applied');
  f.restart();
  delete f.adapter.exactAnswer;
  assert.equal(f.db.apply('d'), 'applied');
  assert.deepEqual(f.db.outstanding().answers, []);
  assert.equal(f.answers.length, 1);
});

test('a dispatch sequence and a still-pending request cannot authorise a second attempt', t => {
  const f = fixture(t);
  f.state.pending = [question];
  f.db.accept(question, 'd', payload);
  let calls = 0;
  f.adapter.exactAnswer!.respond = () => ({ sequence: ++calls });
  assert.equal(f.db.apply('d'), 'unresolved');
  f.restart();
  assert.equal(f.db.apply('d'), 'unresolved');
  assert.throws(() => f.db.accept(question, 'another', payload), /already accepted/);
  assert.equal(calls, 1);
});
