import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { authorize, confirm, prepare, restore, store, worker } from './checkpoint.js';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'r2-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const remote = join(root, 'worker');
  const hub = join(root, 'hub');
  const target = join(root, 'restore');
  worker(remote);
  const enrollment = join(remote, 'enrollment');
  const { status, digest } = prepare(hub, enrollment);
  assert.equal(status, 'unconfirmed');
  const packet = join(hub, 'packet');
  const checkpoint = join(remote, 'checkpoint');
  const escrow = join(root, 'key');
  copyFileSync(join(hub, 'escrow'), escrow);
  return { remote, hub, target, enrollment, digest, packet, checkpoint, escrow };
}

test('outage withholds recording, lost receipt retries, total hub loss preserves exact pin and revocation', t => {
  const { remote, hub, target, enrollment, digest, packet, checkpoint, escrow } = fixture(t);
  assert.throws(() => confirm(hub, ''), /Invalid proof/);
  assert.equal(existsSync(join(hub, 'recorded')), false);
  const proof = store(remote, packet, digest);
  assert.equal(store(remote, packet, digest), proof);
  assert.equal(existsSync(join(hub, 'recorded')), false);
  const evidence = confirm(hub, proof);
  assert.deepEqual(confirm(hub, proof), evidence);
  assert.equal(readFileSync(checkpoint).includes(evidence.operation), false);
  rmSync(hub, { recursive: true });
  assert.deepEqual(restore(target, escrow, checkpoint, proof), evidence);
  assert.equal(existsSync(join(target, 'recorded')), false);
  const { trial, old, current } = JSON.parse(readFileSync(enrollment, 'utf8'));
  const db = new DatabaseSync(join(target, 'hub.sqlite'));
  try {
    assert.throws(() => authorize(db, trial, old), /Revoked/);
    assert.throws(() => authorize(db, trial, { ...current, proof: old.proof }), /Invalid proof/);
    assert.throws(() => authorize(db, 'other', current), /Unknown/);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM subscription_pins').get()?.n, 1);
  } finally { db.close(); }
});

test('wrong receipt, conflicting append, corrupt storage and missing or incorrect keys fail closed', t => {
  const a = fixture(t);
  const b = fixture(t);
  const proof = store(a.remote, a.packet, a.digest);
  assert.throws(() => confirm(b.hub, proof), /Invalid proof/);
  assert.throws(() => store(a.remote, b.packet, a.digest), /Wrong transfer/);
  assert.throws(() => store(a.remote, b.packet, b.digest), /Wrong transfer/);
  assert.throws(() => restore(a.target, 'missing-key', a.checkpoint, proof));
  const trust = JSON.parse(readFileSync(a.escrow, 'utf8'));
  writeFileSync(a.escrow, JSON.stringify({ ...trust, key: '00'.repeat(32) }));
  assert.throws(() => restore(a.target, a.escrow, a.checkpoint, proof), /authenticate/);
  writeFileSync(a.checkpoint, 'corrupt');
  assert.throws(() => store(a.remote, a.packet, a.digest), /conflict/);
  assert.throws(() => restore(a.target, a.escrow, a.checkpoint, proof), /mismatch/);
  assert.equal(existsSync(a.target), false);
});

test('receipt cannot publish a changed local database', t => {
  const a = fixture(t);
  const proof = store(a.remote, a.packet, a.digest);
  const db = new DatabaseSync(join(a.hub, 'hub.sqlite'));
  db.exec('UPDATE installations SET revoked=0');
  db.close();
  assert.throws(() => confirm(a.hub, proof), /Hub changed/);
  assert.equal(existsSync(join(a.hub, 'recorded')), false);
});
