import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { apply, initialise, inspect, publicKey, request } from '../ownership/signed.js';
import { bindReports, coordinatorSnapshot } from './report-owner.js';

const now = 1800000000000;
const repo = 'private/project';
function trial(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'coord-'));
  const db = new DatabaseSync(':memory:');
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  db.exec(`CREATE TABLE items(id TEXT PRIMARY KEY, kind TEXT);
    CREATE TABLE inline_rows(parentId TEXT, childId TEXT);
    INSERT INTO items VALUES('root','task'),('child','task');
    INSERT INTO inline_rows VALUES('root','child')`);
  assert.equal(coordinatorSnapshot(db, 'root'), undefined);
  const key = () => generateKeyPairSync('ed25519').privateKey;
  const hub = key(), keys = { owner: key(), next: key(), worker: key(), operator: key() };
  const members = Object.fromEntries(Object.entries(keys).map(([id, k]) => [id, publicKey(k)]));
  const journal = join(dir, 'journal.db'), roster = join(dir, 'roster.json');
  writeFileSync(roster, JSON.stringify({ members }));
  const address = initialise(journal, { root: 'root', owner: 'owner', repositories: [repo], members }, hub);
  db.exec('BEGIN');
  bindReports(db, address, journal, roster);
  db.exec('COMMIT');
  const snap = (at = now) => coordinatorSnapshot(db, 'root', at);
  let revision = 1, generation = 1;
  function edit(actor: keyof typeof keys, action: string, ...args: string[]) {
    const packet = request(address, actor, keys[actor], { revision, generation, action, args }, now);
    const receipt = apply(journal, hub, packet, { active: () => true, confirm: () => true,
      reserved: () => true, conversationalSuccessor: () => true }, () => now);
    const { view } = inspect(packet, receipt, address);
    ({ revision, generation } = view);
    return view;
  }
  return { edit, snap, db, journal, roster };
}

test('only an enrolled active root is readable and a new read checks owner loss and revocation', t => {
  const { db, journal, roster, snap, edit } = trial(t);
  assert.equal(coordinatorSnapshot(db, 'child'), undefined);
  const before = readFileSync(journal);
  assert.equal(snap()?.owner, 'owner');
  assert.equal(snap()?.mandate, null);
  assert.deepEqual(readFileSync(journal), before);
  edit('operator', 'lost', 'owner');
  assert.equal(snap(), undefined);
  edit('operator', 'succeed', 'next');
  assert.equal(snap()?.owner, 'next');
  writeFileSync(roster, JSON.stringify({ members: {} }));
  assert.equal(snap(), undefined);
  rmSync(journal);
  assert.equal(snap(), undefined);
});

test('admissions and unresolved worker receipts survive takeover without leaking private references', t => {
  const { snap, edit } = trial(t);
  edit('operator', 'budget', String(now), String(now + 1000));
  edit('operator', 'mandate', '2', 'privateTask', repo, 'other', repo);
  edit('owner', 'self', 'other', repo, 'owner', 'a'.repeat(64));
  const { intent } = edit('owner', 'intent', 'privateTask', repo, 'worker', 'b'.repeat(64)).handoffs[1];
  const args = [String(intent.revision), intent.operation!, 'worker', intent.args[3]];
  assert.equal(snap()?.workers.uncertain, 1);
  assert.equal(snap()?.hold, 'limit');
  assert.equal(snap(now + 1000)?.hold, 'deadline');
  edit('owner', 'supervise', ...args, 'running', 'privateEvidence');
  assert.equal(snap()?.workers.running, 1);
  edit('worker', 'report', String(intent.revision), 'privateReceipt');
  assert.equal(snap()?.workers.reported, 1);
  edit('owner', 'stop', 'waiting', 'private continuation');
  const result = snap()!;
  assert.equal(result.lastStop, 'waiting');
  assert.deepEqual(result.mandate, { used: 2, remaining: 0, revision: 3, limit: 2 });
  assert.doesNotMatch(JSON.stringify(result), /private|signature|roster|journal|bbbbbbb/);
  edit('next', 'transfer', 'owner', 'next', 'confirmed-in-conversation');
  assert.equal(snap()?.generation, 2);
  assert.equal(snap()?.lastStop, null);
  assert.deepEqual(snap()?.workers, { running: 0, uncertain: 1, reported: 0 });
  edit('next', 'supervise', ...args, 'finished', 'checked');
  assert.equal(snap()?.workers.uncertain, 0);
  assert.equal(snap()?.mandate?.used, 2);
});

test('non-start returns one place while pause and revocation hold the tree', t => {
  const { snap, edit } = trial(t);
  edit('operator', 'mandate', '1', 'child', repo);
  const { intent } = edit('owner', 'intent', 'child', repo, 'worker', 'c'.repeat(64)).handoffs[0];
  edit('owner', 'supervise', String(intent.revision), intent.operation!, 'worker', intent.args[3], 'never-started', 'checked');
  assert.equal(snap()?.mandate?.remaining, 1);
  edit('operator', 'pause');
  assert.equal(snap()?.hold, 'paused');
  edit('operator', 'revoke');
  assert.equal(snap()?.hold, 'revoked');
});
