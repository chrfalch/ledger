import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { Hub } from './hub.js';
import { Mailbox } from './mailbox.js';
import { day, encode, type Note } from './note.js';
import { freezeHubForRestore, reconcileHubRestore } from './restore.js';

const a = { host: 'alpha', installation: 'a1' };
const b = { host: 'beta', installation: 'b1' };
const roster = [a, b];

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'ledger-inbox-restore-'));
  let time = Date.UTC(2026, 11, 15);
  const now = () => time;
  const files = new Map<string, DatabaseSync>();
  function open(name: string) {
    const db = new DatabaseSync(join(directory, name));
    files.set(name, db);
    return db;
  }
  function reopen(name: string) {
    files.get(name)!.close();
    return open(name);
  }
  t.after(() => {
    for (const db of files.values()) db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const hubDb = open('live-hub');
  const hub = new Hub(hubDb, now);
  for (const address of roster) hub.enroll(address);
  const f = {
    hub,
    sender: new Mailbox(open('sender'), a, now),
    receiver: new Mailbox(open('receiver'), b, now),
    advance(ms: number) { time += ms; },
    async prepare() {
      const id = await f.sender.prepare(hub, b.host, 'Synthetic restore note');
      return f.sender.outbox().find(row => row.note.id === id)!.note;
    },
    async queue() {
      const note = await f.prepare();
      await f.sender.send(hub, note.id);
      return note;
    },
    receiverDb: () => files.get('receiver')!,
    snapshot() {
      hubDb.prepare('VACUUM INTO ?').run(join(directory, 'snapshot'));
    },
    restore() {
      hubDb.close();
      files.delete('live-hub');
      f.sender = new Mailbox(reopen('sender'), a, now);
      f.receiver = new Mailbox(reopen('receiver'), b, now);
      freezeHubForRestore(open('snapshot'));
      // Even an ordinary Hub opened independently must observe the persisted freeze.
      const db = reopen('snapshot');
      return {
        db, hub: new Hub(db, now),
        reconcile: () => reconcileHubRestore(db, roster, [f.sender, f.receiver]),
      };
    },
  };
  return f;
}

for (const boundary of ['before acceptance', 'after acceptance', 'after grant', 'after acknowledgement']) {
  test(`restore delivered mail from a snapshot ${boundary}`, async t => {
    const f = fixture(t);
    const note = await f.prepare();
    if (boundary === 'before acceptance') f.snapshot();
    f.advance(2_000);
    const acceptance = await f.sender.send(f.hub, note.id);
    if (boundary === 'after acceptance') f.snapshot();
    const attempt = f.hub.attempt.bind(f.hub);
    t.mock.method(f.hub, 'attempt', (...args: Parameters<Hub['attempt']>) => {
      const grant = attempt(...args);
      if (boundary === 'after grant') f.snapshot();
      return grant;
    });
    await f.receiver.receive(f.hub, note);
    const [receipt] = f.receiver.pendingReceipts();
    assert.equal(receipt.outcome, 'delivered');
    await f.receiver.flush(f.hub);
    if (boundary === 'after acknowledgement') f.snapshot();

    f.advance(day);
    const restored = f.restore();
    assert.deepEqual(f.receiver.pendingReceipts(), []);
    const before = restored.db.prepare('SELECT state, token FROM messages').all();
    assertFrozen(restored.hub, note);
    assert.throws(() => restored.hub.acknowledge(b.installation, receipt), /frozen/);
    assert.deepEqual(restored.db.prepare('SELECT state, token FROM messages').all(), before);
    restored.reconcile();

    const delivered = { ...acceptance, state: 'delivered' };
    assert.deepEqual(restored.hub.status(a.installation, note.id), delivered);
    assert.deepEqual(restored.hub.acknowledge(b.installation, receipt), delivered);
    assert.throws(() => restored.hub.acknowledge(b.installation, { ...receipt, token: 'different' }), /Invalid receipt/);
    assert.equal(restored.hub.attempt(b.installation, note.id, receipt.digest), undefined);
    await f.receiver.reconnect(restored.hub);
    await f.receiver.receive(restored.hub, note);
    assert.deepEqual(await f.sender.send(restored.hub, note.id), delivered);
    assert.deepEqual(f.receiver.inbox(), [note]);
    assert.equal(restored.db.prepare('SELECT body FROM messages').get()?.body, null);
  });
}

function assertFrozen(hub: Hub, note: Note) {
  const { id } = note;
  const calls = [
    () => hub.post(a.installation, note),
    () => hub.post(a.installation, { ...note, id: 'new-note' }),
    () => hub.status(a.installation, id),
    () => hub.pendingPage(b.installation, 0, 1),
    () => hub.unresolvedPage(b.installation, 0, 1),
    () => hub.attempt(b.installation, id, encode(note).digest),
    () => hub.lookup(b.installation, id),
    () => hub.enroll({ host: b.host, installation: 'b2' }),
  ];
  for (const call of calls) assert.throws(call, /Hub is frozen/);
}

test('restore a missing acceptance and expire untouched mail at its original deadline', async t => {
  const f = fixture(t);
  const note = await f.prepare();
  f.snapshot();
  f.advance(2_000);
  const acceptance = await f.sender.send(f.hub, note.id);
  const restored = f.restore();
  f.advance(day - 1);
  assertFrozen(restored.hub, note);
  restored.reconcile();
  assert.deepEqual(restored.hub.status(a.installation, note.id), acceptance);
  assert.deepEqual(restored.hub.pending(b.installation), [note]);
  f.advance(1);
  assert.deepEqual(restored.hub.status(a.installation, note.id), { ...acceptance, state: 'expired' });
  assert.deepEqual(f.receiver.inbox(), []);
});

test('a lost acceptance reply with no snapshot proof leaves even absent ID retries frozen', async t => {
  const f = fixture(t);
  const note = await f.prepare();
  f.snapshot();
  f.hub.post(a.installation, note);
  const restored = f.restore();
  assert.throws(restored.reconcile, /Uncertain acceptance/);
  assert.equal(restored.db.prepare('SELECT COUNT(*) AS count FROM messages').get()?.count, 0);
  assertFrozen(restored.hub, note);
});

for (const snapshotHasGrant of [false, true]) {
  test(`lost grant reply with a snapshot ${snapshotHasGrant ? 'after' : 'before'} the grant`, async t => {
    const f = fixture(t);
    const note = await f.queue();
    if (!snapshotHasGrant) f.snapshot();
    const attempt = f.hub.attempt.bind(f.hub);
    t.mock.method(f.hub, 'attempt', (...args: Parameters<Hub['attempt']>) => {
      attempt(...args);
      if (snapshotHasGrant) f.snapshot();
      throw new Error('lost grant reply');
    });
    await assert.rejects(() => f.receiver.receive(f.hub, note), /lost grant reply/);
    const original = f.hub.lookup(b.installation, note.id)!;
    const restored = f.restore();
    if (!snapshotHasGrant) {
      assert.throws(restored.reconcile, /Uncertain grant/);
      assertFrozen(restored.hub, note);
      return;
    }
    restored.reconcile();
    assert.equal(restored.hub.status(a.installation, note.id).state, 'unknown');
    assert.deepEqual(restored.hub.lookup(b.installation, note.id), original);
    assert.equal(restored.hub.attempt(b.installation, note.id, original.digest), undefined);
    await f.receiver.reconnect(restored.hub);
    assert.equal(restored.hub.status(a.installation, note.id).state, 'failed');
    assert.deepEqual(f.receiver.inbox(), []);
  });
}

test('restore a post-snapshot grant and a receipt whose upload never reached the old hub', async t => {
  const f = fixture(t);
  const note = await f.queue();
  f.snapshot();
  await f.receiver.receive(f.hub, note);
  const [receipt] = f.receiver.pendingReceipts();
  assert.equal(f.hub.status(a.installation, note.id).state, 'attempting');
  const restored = f.restore();
  restored.reconcile();
  await f.receiver.reconnect(restored.hub);
  assert.deepEqual(f.receiver.pendingReceipts(), []);
  assert.equal(restored.hub.status(a.installation, note.id).state, 'delivered');
  assert.equal(restored.db.prepare('SELECT token FROM messages').get()?.token, receipt.token);
  assert.deepEqual(f.receiver.inbox(), [note]);
});

test('restore a post-snapshot grant from the journal without authorizing delivery', async t => {
  const f = fixture(t);
  const note = await f.queue();
  f.snapshot();
  const status = f.hub.status.bind(f.hub);
  t.mock.method(f.hub, 'status', (...args: Parameters<Hub['status']>) => {
    const current = status(...args);
    if (current.state === 'attempting') throw new Error('disconnected after saving grant');
    return current;
  });
  await assert.rejects(() => f.receiver.receive(f.hub, note), /disconnected after saving grant/);
  const original = f.hub.lookup(b.installation, note.id)!;
  const restored = f.restore();
  restored.reconcile();
  assert.equal(restored.hub.status(a.installation, note.id).state, 'unknown');
  assert.deepEqual(restored.hub.lookup(b.installation, note.id), original);
  assert.equal(restored.hub.attempt(b.installation, note.id, original.digest), undefined);
  assert.deepEqual(f.receiver.inbox(), []);
  assert.deepEqual(f.receiver.pendingReceipts(), []);
});

test('a snapshot grant without a receiver journal keeps the hub frozen', async t => {
  const f = fixture(t);
  const note = await f.queue();
  // Model lost receiver history by committing a grant without the local journal.
  f.hub.attempt(b.installation, note.id, encode(note).digest);
  f.snapshot();
  const restored = f.restore();
  assert.throws(restored.reconcile, /Missing receiver journal/);
  assertFrozen(restored.hub, note);
});

test('disconnected receiver and replacement enrollment both keep the snapshot frozen', async t => {
  const f = fixture(t);
  const note = await f.queue();
  f.snapshot();
  await f.receiver.receive(f.hub, note);
  const replacement = { ...b, installation: 'b2' };
  f.hub.enroll(replacement);
  const restored = f.restore();
  assert.throws(() => reconcileHubRestore(restored.db, roster, [f.sender]), /Missing mailbox evidence/);
  assert.throws(() => reconcileHubRestore(restored.db, [a, replacement], [f.sender, f.receiver]), /Enrollment differs/);
  assertFrozen(restored.hub, note);
  assert.throws(() => restored.hub.pendingPage(replacement.installation, 0, 1), /frozen/);
  assert.deepEqual(f.receiver.inbox(), [note]);
});

test('conflicting grant evidence rolls back an earlier reconstructed acceptance', async t => {
  const f = fixture(t);
  const absent = await f.prepare();
  const note = await f.queue();
  await f.receiver.receive(f.hub, note);
  f.snapshot();
  await f.sender.send(f.hub, absent.id);
  const restored = f.restore();
  // Inject a competing token into the disposable snapshot.
  restored.db.prepare('UPDATE messages SET token = ? WHERE id = ?').run('different', note.id);
  assert.throws(restored.reconcile, /Conflicting receiver evidence/);
  assert.equal(restored.db.prepare('SELECT id FROM messages WHERE id = ?').get(absent.id), undefined);
  assert.equal(restored.db.prepare('SELECT token FROM messages').get()?.token, 'different');
  assertFrozen(restored.hub, absent);
});

test('an inbox row surviving a lost journal cannot be restored as untouched mail', async t => {
  const f = fixture(t);
  const note = await f.queue();
  f.snapshot();
  await f.receiver.receive(f.hub, note);
  await f.receiver.flush(f.hub);
  // Simulate restoring only one of the receiver's tables in the disposable file.
  f.receiverDb().exec('PRAGMA foreign_keys=OFF; DELETE FROM journal; PRAGMA foreign_keys=ON');
  f.advance(day);
  const restored = f.restore();
  assert.throws(restored.reconcile, /Missing receiver journal/);
  assertFrozen(restored.hub, note);
  assert.deepEqual(f.receiver.inbox(), [note]);
});
