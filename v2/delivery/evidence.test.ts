import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { EvidenceStore } from './evidence.js';

const rev = { run: 'feature', task: 'combined', attempt: 'a1', installation: 'm5',
  base: 'a'.repeat(40), head: 'b'.repeat(40) };
const data = { diff: '+ add feature', tests: 'passed ✓' };

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'evidence-'));
  const hub = join(root, 'hub'), replica = join(root, 'replica');
  const viewers = new Set(['reviewer']);
  const open = () => new EvidenceStore(hub, replica, (principal, action, r) =>
    action === 'upload' ? principal === r.installation && r.run === rev.run : viewers.has(principal));
  let store = open();
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  return { store, viewers, hub, replica, reopen(loseHub = false) {
    store.close();
    if (loseHub) rmSync(hub);
    store = open();
    return store;
  } };
}

function sql(file: string, query: string) {
  const db = new DatabaseSync(file);
  try { db.exec(query); } finally { db.close(); }
}

test('acknowledged evidence survives immediate hub loss with worker offline', t => {
  const f = fixture(t);
  const manifest = f.store.publish('m5', 'upload', rev, data);
  assert.equal(manifest.files[1].size, Buffer.byteLength(data.tests));
  const restored = f.reopen(true);
  const read = () => restored.read('reviewer', 'upload', rev, manifest.digest);
  assert.throws(read, /Missing/);
  restored.restore('upload', rev, manifest.digest);
  assert.deepEqual(read(), data);
  f.viewers.clear();
  assert.throws(read, /denied/);
});

test('lost acknowledgement replays only the exact revision and bytes', t => {
  const f = fixture(t);
  const manifest = f.store.publish('m5', 'upload', rev, data);
  const reopened = f.reopen();
  assert.deepEqual(reopened.publish('m5', 'upload', rev, data), manifest);
  assert.throws(() => reopened.publish('m5', 'upload', rev, { ...data, tests: 'different' }), /Conflicting/);
  for (const key of Object.keys(rev)) {
    const changed = { ...rev, [key]: 'c'.repeat(40) };
    assert.throws(() => reopened.read('reviewer', 'upload', changed, manifest.digest), /Stale/);
  }
  assert.throws(() => reopened.read('reviewer', 'upload', rev, '0'.repeat(64)), /damaged/);
});

test('manifest acknowledgement barrier fails closed until an exact retry', t => {
  const f = fixture(t);
  sql(f.replica, "CREATE TRIGGER outage BEFORE INSERT ON manifests BEGIN SELECT RAISE(ABORT,'offline'); END");
  assert.throws(() => f.store.publish('m5', 'upload', rev, data), /offline/);
  const db = new DatabaseSync(f.hub);
  const digest = String(db.prepare('SELECT commitment FROM objects').get()!.commitment);
  db.close();
  const store = f.reopen();
  assert.throws(() => store.read('reviewer', 'upload', rev, digest), /Missing/);
  sql(f.replica, 'DROP TRIGGER outage');
  assert.equal(store.publish('m5', 'upload', rev, data).digest, digest);
  assert.deepEqual(store.read('reviewer', 'upload', rev, digest), data);
});

test('reject corrupt local evidence and prevent restoring a damaged replica', t => {
  const f = fixture(t);
  const { digest } = f.store.publish('m5', 'upload', rev, data);
  sql(f.hub, "UPDATE objects SET body=replace(body,'passed','failed')");
  assert.throws(() => f.store.read('reviewer', 'upload', rev, digest), /damaged/);
  sql(f.replica, 'DELETE FROM objects');
  assert.throws(() => f.reopen(true).restore('upload', rev, digest), /Missing/);
});

test('reject unassigned producers, undeclared inputs and unsafe fixture content', t => {
  const f = fixture(t);
  assert.throws(() => new EvidenceStore(f.hub, f.hub, () => true), /Separate/);
  assert.throws(() => f.store.publish('stranger', 'upload', rev, data), /denied/);
  const extra = { ...data, path: 'private' };
  assert.throws(() => f.store.publish('m5', 'upload', rev, extra), /fields/);
  for (const tests of ['token=private', '\0', 'a'.repeat(262145)])
    assert.throws(() => f.store.publish('m5', 'upload', rev, { ...data, tests }), /Unsafe/);
});
