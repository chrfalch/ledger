import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { Hub } from './hub.js';
import { Mailbox } from './mailbox.js';
import { day, encode, type Note } from './note.js';

const a = { host: 'alpha', installation: 'a1' };
const b = { host: 'beta', installation: 'b1' };
const other = { host: 'gamma', installation: 'c1' };
const replacement = { host: 'beta', installation: 'b2' };
const text = '/ledger:go example\u0000\n#sync: 🧪';

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-inbox-'));
  let time = Date.UTC(2026, 11, 15);
  const now = () => time;
  const open = (name: string) => new DatabaseSync(join(dir, name));
  function connect() {
    const hubDb = open('hub');
    const senderDb = open('sender');
    const receiverDb = open('receiver');
    return {
      hubDb, receiverDb,
      hub: new Hub(hubDb, now),
      sender: new Mailbox(senderDb, a, now),
      receiver: new Mailbox(receiverDb, b, now),
      close() {
        for (const db of [hubDb, senderDb, receiverDb]) db.close();
      },
    };
  }
  const f = {
    ...connect(), now,
    advance(ms: number) { time += ms; },
    restart() {
      f.close();
      Object.assign(f, connect());
    },
    async queue() {
      const id = await f.sender.prepare(f.hub, b.host, text);
      await f.sender.send(f.hub, id);
      return f.hub.pending(b.installation).find(note => note.id === id)!;
    },
    state(id: string) { return f.hub.status(a.installation, id).state; },
  };
  t.after(() => {
    f.close();
    rmSync(dir, { recursive: true, force: true });
  });
  for (const address of [a, b, other]) f.hub.enroll(address);
  return f;
}

test('lost acceptance reply replays the bound request after restart and age cutoff', async t => {
  const f = fixture(t);
  await assert.rejects(() => f.sender.prepare(f.hub, 'missing', text), /Unknown host/);
  assert.deepEqual(f.sender.outbox(), []);
  const id = await f.sender.prepare(f.hub, b.host, text);
  const [{ note }] = f.sender.outbox();
  f.advance(2_000);
  const accepted = f.hub.post(a.installation, note); // reply never reaches outbox
  f.restart();
  assert.deepEqual(f.sender.outbox(), [{ note, acceptance: null }]);
  f.advance(day - 1);
  assert.deepEqual(await f.sender.send(f.hub, id), accepted);
  assert.deepEqual(f.hub.pending(b.installation), [note]);
  assert.throws(() => f.hub.post(other.installation, note), /ID conflict/);
  assert.throws(() => f.hub.post(a.installation, { ...note, payload: { text: 'new' } }), /ID conflict/);
  assert.throws(() => f.hub.post(a.installation, { ...note, to: replacement }), /ID conflict/);
  assert.throws(() => f.hub.post(a.installation, { ...note, id: 'old' }), /creation window/);
  f.restart();
  assert.deepEqual(f.sender.outbox(), [{ note, acceptance: accepted }]);
  f.hub.enroll({ host: a.host, installation: 'a2' });
  assert.throws(() => f.hub.post('a2', note), /ID conflict/);
  assert.throws(() => f.hub.status('a2', id), /No access/);
});

test('replacement before submission or after acceptance never inherits the request', async t => {
  const f = fixture(t);
  const dropped = await f.sender.prepare(f.hub, b.host, text);
  const accepted = await f.queue();
  f.hub.enroll(replacement);
  f.restart();
  await assert.rejects(() => f.sender.send(f.hub, dropped), /Inactive/);
  assert.equal((await f.sender.send(f.hub, accepted.id)).state, 'queued');
  assert.deepEqual(f.hub.pending(replacement.installation), []);
  assert.throws(() => f.hub.enroll(b), /UNIQUE/);
  for (const actor of [b.installation, replacement.installation]) {
    assert.throws(() => f.hub.attempt(actor, accepted.id, encode(accepted).digest));
    assert.throws(() => f.hub.status(actor, accepted.id));
  }
  const fresh = await f.sender.prepare(f.hub, b.host, text);
  await f.sender.send(f.hub, fresh);
  assert.deepEqual(f.hub.pending(replacement.installation).map(note => note.id), [fresh]);
});

test('only valid notes and host addresses enter the hub and receiver', async t => {
  const f = fixture(t);
  await f.sender.prepare(f.hub, b.host, text);
  const [{ note }] = f.sender.outbox();
  for (const bad of [
    { ...note, version: 2 },
    { ...note, type: 'thread.send' },
    { ...note, createdAt: '2026-02-30T00:00:00Z' },
    { ...note, to: { ...b, thread: 't' } },
    { ...note, from: { ...note.from, thread: 't' } },
    { ...note, payload: { text: '🧪'.repeat(4096) + '!' } },
  ]) {
    assert.throws(() => f.hub.post(a.installation, bad as Note));
    await assert.rejects(() => f.receiver.receive(f.hub, bad as Note));
  }
  assert.throws(() => f.hub.post(a.installation, { ...note, from: { host: 'fake' } }), /sender/);
  assert.throws(() => f.hub.post(a.installation, { ...note, to: { ...b, host: 'fake' } }), /binding/);
  const future = new Date(f.now() + 300_001).toISOString();
  assert.throws(() => f.hub.post(a.installation, { ...note, createdAt: future }), /creation window/);
  assert.deepEqual(f.hub.pending(b.installation), []);
  for (const value of ['🧪'.repeat(4096), '\u0000'.repeat(16384)]) {
    const id = await f.sender.prepare(f.hub, b.host, value);
    await f.sender.send(f.hub, id);
  }
  await f.receiver.reconnect(f.hub);
  assert.deepEqual(f.receiver.inbox().map(n => Buffer.byteLength(n.payload.text)), [16384, 16384]);
});

test('deadline wins at equality, or one grant wins just before it', async t => {
  const f = fixture(t);
  const first = await f.queue();
  const second = await f.queue();
  const attempt = (note: Note) => f.hub.attempt(b.installation, note.id, encode(note).digest);
  f.advance(day - 1);
  assert.equal(f.state(first.id), 'queued');
  assert.throws(() => f.hub.attempt(b.installation, first.id, 'wrong'), /digest/);
  const grant = attempt(first)!;
  assert.ok(grant.token);
  assert.deepEqual(attempt(first), grant);
  assert.equal('token' in f.hub.status(a.installation, first.id), false);
  for (const actor of [a.installation, other.installation]) {
    assert.throws(() => f.hub.lookup(actor, first.id), /recipient/);
  }
  f.advance(1);
  assert.equal(attempt(second), undefined);
  assert.equal(attempt(first), undefined);
  f.restart();
  assert.equal(f.state(second.id), 'expired');
  assert.equal(f.state(first.id), 'unknown');
  assert.deepEqual(f.hub.lookup(b.installation, first.id), grant);
  assert.deepEqual(f.hub.unresolved(b.installation), [first.id]);
  assert.deepEqual(f.hub.pending(b.installation), []);
  const receipt = { ...grant, outcome: 'denied' as const };
  assert.throws(() => f.hub.acknowledge(b.installation, { ...receipt, id: second.id }), /Invalid/);
  assert.equal(f.hub.acknowledge(b.installation, receipt).state, 'denied');
});

test('a journal failure prevents the grant request', async t => {
  const f = fixture(t);
  const note = await f.queue();
  f.receiverDb.exec(`CREATE TEMP TRIGGER stop BEFORE INSERT ON journal
    BEGIN SELECT RAISE(ABORT, 'journal unavailable'); END`);
  await assert.rejects(() => f.receiver.receive(f.hub, note), /journal unavailable/);
  assert.equal(f.state(note.id), 'queued');
  f.restart();
  await f.receiver.reconnect(f.hub);
  assert.equal(f.state(note.id), 'delivered');
});

test('disconnect after local commit, reopen past deadline and correct unknown exactly once', async t => {
  const f = fixture(t);
  const note = await f.queue();
  await f.receiver.receive(f.hub, note);
  const [receipt] = f.receiver.pendingReceipts();
  assert.equal(receipt.outcome, 'delivered');
  f.restart();
  f.advance(day);
  assert.equal(f.state(note.id), 'unknown');
  assert.deepEqual(f.hub.pending(b.installation), []);
  assert.deepEqual(f.receiver.pendingReceipts(), [receipt]);
  await f.receiver.reconnect(f.hub);
  await f.receiver.receive(f.hub, note);
  await f.receiver.reconnect(f.hub);
  assert.equal(f.state(note.id), 'delivered');
  assert.deepEqual(f.receiver.inbox(), [note]);
  assert.deepEqual(f.receiver.pendingReceipts(), []);
  assert.equal(f.hubDb.prepare('SELECT body FROM messages').get()?.body, null);
  assert.equal((await f.sender.send(f.hub, note.id)).state, 'delivered');
});

test('failure writing receipt rolls back inbox, leaving a durable grant and proof of failure', async t => {
  const f = fixture(t);
  const note = await f.queue();
  f.receiverDb.exec(`CREATE TEMP TRIGGER stop BEFORE UPDATE OF outcome ON journal
    WHEN EXISTS(SELECT 1 FROM inbox)
    BEGIN SELECT RAISE(ABORT, 'receipt unavailable'); END`);
  await assert.rejects(() => f.receiver.receive(f.hub, note), /receipt unavailable/);
  f.restart();
  assert.deepEqual(f.receiver.inbox(), []);
  assert.deepEqual(f.receiver.pendingReceipts(), []);
  const token = f.hub.lookup(b.installation, note.id)!.token;
  assert.equal(f.receiverDb.prepare('SELECT token FROM journal').get()?.token, token);
  f.advance(day);
  await f.receiver.reconnect(f.hub);
  assert.equal(f.state(note.id), 'failed');
  assert.deepEqual(f.receiver.inbox(), []);
});

for (const late of [false, true]) {
  test(`grant reply lost, recover ${late ? 'after' : 'before'} deadline without pending mail`, async t => {
    const f = fixture(t);
    const note = await f.queue();
    const attempt = f.hub.attempt.bind(f.hub);
    t.mock.method(f.hub, 'attempt', (...args: Parameters<Hub['attempt']>) => {
      attempt(...args);
      throw new Error('lost grant');
    });
    await assert.rejects(() => f.receiver.receive(f.hub, note), /lost grant/);
    f.restart();
    assert.equal(f.receiverDb.prepare('SELECT token FROM journal').get()?.token, null);
    if (late) f.advance(day);
    assert.equal(f.state(note.id), late ? 'unknown' : 'attempting');
    assert.deepEqual(f.hub.pending(b.installation), []);
    await f.receiver.reconnect(f.hub);
    assert.equal(f.state(note.id), late ? 'failed' : 'delivered');
    assert.deepEqual(f.receiver.inbox(), late ? [] : [note]);
  });
}

test('missing history cannot turn a stale fetch into evidence of non-delivery', async t => {
  const f = fixture(t);
  const note = await f.queue();
  await f.receiver.receive(f.hub, note);
  const empty = new DatabaseSync(':memory:');
  t.after(() => empty.close());
  const lost = new Mailbox(empty, b, f.now);
  await lost.receive(f.hub, note);
  f.advance(day);
  await lost.reconnect(f.hub);
  assert.equal(f.state(note.id), 'unknown');
  assert.deepEqual(lost.inbox(), []);
  await f.receiver.flush(f.hub);
  assert.equal(f.state(note.id), 'delivered');
});

test('lost final response retries the same receipt and rejects conflicting evidence', async t => {
  const f = fixture(t);
  const note = await f.queue();
  await f.receiver.receive(f.hub, note);
  const [receipt] = f.receiver.pendingReceipts();
  const delivered = f.hub.acknowledge(b.installation, receipt);
  f.restart();
  f.advance(day);
  assert.deepEqual(f.receiver.pendingReceipts(), [receipt]);
  await f.receiver.flush(f.hub);
  assert.deepEqual(f.receiver.pendingReceipts(), []);
  assert.deepEqual(f.hub.acknowledge(b.installation, receipt), delivered);
  assert.throws(() => f.hub.acknowledge(other.installation, receipt), /recipient/);
  for (const changed of [{ token: 'wrong' }, { digest: 'wrong' }, { installation: 'wrong' },
    { outcome: 'failed' as const }]) {
    assert.throws(() => f.hub.acknowledge(b.installation, { ...receipt, ...changed }));
  }
  assert.deepEqual(f.receiver.inbox(), [note]);
});

test('reject unrelated databases and rebinding local history', async t => {
  const f = fixture(t);
  assert.throws(() => new Mailbox(f.receiverDb, replacement, f.now), /Wrong inbox fixture/);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE unrelated (id TEXT)');
  assert.throws(() => new Hub(db, f.now));
  assert.deepEqual(db.prepare('SELECT name FROM sqlite_schema').all().map(row => row.name), ['unrelated']);
});

test('a delayed grant is evidence only after hub expiry even with a slow receiver clock', async t => {
  const f = fixture(t);
  const note = await f.queue();
  const beforeDeadline = f.now();
  const slow = new Mailbox(f.receiverDb, b, () => beforeDeadline);
  const attempt = f.hub.attempt.bind(f.hub);
  t.mock.method(f.hub, 'attempt', (...args: Parameters<Hub['attempt']>) => {
    const grant = attempt(...args);
    f.advance(day);
    return grant;
  });
  await slow.receive(f.hub, note);
  assert.equal(f.state(note.id), 'unknown');
  assert.deepEqual(slow.inbox(), []);
  await slow.flush(f.hub);
  assert.equal(f.state(note.id), 'failed');
});

test('a mismatched grant cannot be saved or used, but a matching lookup can recover', async t => {
  const f = fixture(t);
  const note = await f.queue();
  const attempt = f.hub.attempt.bind(f.hub);
  t.mock.method(f.hub, 'attempt', (...args: Parameters<Hub['attempt']>) => {
    return { ...attempt(...args), digest: 'wrong' };
  });
  await assert.rejects(() => f.receiver.receive(f.hub, note), /match journal/);
  assert.deepEqual(f.receiver.inbox(), []);
  assert.equal(f.receiverDb.prepare('SELECT token FROM journal').get()?.token, null);
  f.restart();
  await f.receiver.reconnect(f.hub);
  assert.deepEqual(f.receiver.inbox(), [note]);
  assert.equal(f.state(note.id), 'delivered');
});

for (const field of ['token', 'expiresAt'] as const) {
  test(`a corrupt ${field} in the initial grant does not poison recovery`, async t => {
    const f = fixture(t);
    const note = await f.queue();
    const attempt = f.hub.attempt.bind(f.hub);
    t.mock.method(f.hub, 'attempt', (...args: Parameters<Hub['attempt']>) => {
      const grant = attempt(...args)!;
      return { ...grant, [field]: field === 'token' ? 'wrong' : grant.expiresAt + day };
    });
    await assert.rejects(() => f.receiver.receive(f.hub, note), /match hub/);
    assert.deepEqual(f.receiver.inbox(), []);
    assert.equal(f.receiverDb.prepare('SELECT token FROM journal').get()?.token, null);
    f.restart();
    await f.receiver.reconnect(f.hub);
    assert.deepEqual(f.receiver.inbox(), [note]);
    assert.equal(f.state(note.id), 'delivered');
  });
}
