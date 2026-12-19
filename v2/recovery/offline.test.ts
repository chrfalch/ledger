import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { confirm, prepare, restore, store, worker } from './checkpoint.js';
import { assessmentBytes, reconcileOffline } from './offline.js';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'd6-offline-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const hub = join(root, 'hub'), remote = join(root, 'worker'), target = join(root, 'replacement');
  worker(remote);
  const { digest } = prepare(hub, join(remote, 'enrollment'));
  const receipt = store(remote, join(hub, 'packet'), digest);
  const original = confirm(hub, receipt);
  copyFileSync(join(hub, 'escrow'), join(root, 'escrow'));
  copyFileSync(join(remote, 'checkpoint'), join(root, 'checkpoint'));
  rmSync(hub, { recursive: true });
  rmSync(remote, { recursive: true });
  const saved = restore(target, join(root, 'escrow'), join(root, 'checkpoint'), receipt);
  assert.deepEqual(saved, original);
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  function evidence(outcome: 'picked' | 'finished' | 'unused', review = 'review-1') {
    return { outcome, review, proof: sign(null, assessmentBytes(saved, { outcome, review }), privateKey) };
  }
  function run(report?: ReturnType<typeof evidence>) {
    return reconcileOffline(target, saved, publicKey, report);
  }
  function released() {
    const db = new DatabaseSync(join(target, 'hub.sqlite'), { readOnly: true });
    try { return db.prepare('SELECT released FROM subscription_pins').all().map(r => r.released); }
    finally { db.close(); }
  }
  return { run, evidence, released, target };
}

test('offline worker stays held across restart and prior pickup is reconstructed only once', t => {
  const { run, evidence, released } = fixture(t);
  assert.equal(run().state, 'queued');
  assert.equal(run().state, 'queued');
  assert.deepEqual(released(), [0]);
  assert.throws(() => run(evidence('finished')), /Invalid reconciliation/);
  const picked = evidence('picked');
  assert.equal(run(picked).state, 'uncertain');
  assert.equal(run(picked).state, 'uncertain');
  assert.throws(() => run(evidence('unused')), /Conflicting/);
  assert.deepEqual(released(), [0]);
  const done = evidence('finished');
  assert.equal(run(done).state, 'finished');
  assert.deepEqual(run(done), run());
  assert.equal(run(picked).state, 'finished');
  assert.throws(() => run(evidence('finished', 'different')), /Invalid reconciliation/);
  assert.deepEqual(released(), [1]);
});

test('cross-trial or altered evidence cannot release a pin, confirmed non-start can', t => {
  const { run, evidence, released } = fixture(t);
  assert.throws(() => run(fixture(t).evidence('unused')), /Invalid owner/);
  assert.throws(() => run({ ...evidence('unused'), review: 'changed' }), /Invalid owner/);
  assert.deepEqual(released(), [0]);
  assert.equal(run(evidence('unused')).state, 'unused');
  assert.equal(run(evidence('picked')).state, 'unused');
  assert.deepEqual(released(), [1]);
});

test('binding drift and revocation block reconciliation even with a signed report', t => {
  for (const sql of ['DELETE FROM subscription_bindings', 'UPDATE installations SET revoked=1']) {
    const { run, evidence, target, released } = fixture(t);
    const db = new DatabaseSync(join(target, 'hub.sqlite'));
    try { db.exec(sql); } finally { db.close(); }
    assert.throws(() => run(evidence('unused')), /drift|mismatch/);
    assert.deepEqual(released(), [0]);
  }
});
