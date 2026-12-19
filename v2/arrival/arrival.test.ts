import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign, verify } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ArrivalJournal, type LaunchReceipt, type LaunchRequest } from './index.js';

const request: LaunchRequest = {
  operationId: 'start-1', taskId: 'task', sessionId: 'session', target: 'installation-A',
  model: 'fixture', reasoningEffort: 'high', providerInstance: 'local-a', provider: 'test', runtimeMode: 'approval-required', subscriptionId: 'pool-1',
  projectId: 'disposable', firstMessageDigest: createHash('sha256').update('hello').digest('hex'),
};
const receipt = { request, threadId: 'thread', runId: 'run' };

test('one pickup across connections, lost reply, delayed authenticated evidence, durable arrival', t => {
  const directory = mkdtempSync(join(tmpdir(), 'ledger-arrival-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'arrival.sqlite');
  const keys = generateKeyPairSync('ed25519');
  const bytes = (value: LaunchReceipt) => Buffer.from(JSON.stringify([Object.entries(value.request).sort(([a], [b]) => a.localeCompare(b, 'en')), value.threadId, value.runId]));
  let proof: Buffer | undefined;
  const open = () => new ArrivalJournal(path, request.target,
    value => !!proof && verify(null, bytes(value), keys.publicKey, proof));
  const first = open();
  const second = open();
  assert.equal(first.pickup(request).status, 'launch');
  assert.equal(second.pickup(request).status, 'uncertain');
  first.close();
  second.close();
  assert.throws(() => new ArrivalJournal(path, 'replacement', () => true), /installation/);
  const restarted = open();
  assert.equal(restarted.pickup(request).status, 'uncertain');
  assert.throws(() => restarted.reconcile(receipt), /Unverified/);
  proof = sign(null, bytes(receipt), keys.privateKey);
  assert.throws(() => restarted.reconcile({ ...receipt, threadId: 'quoted-marker' }), /Unverified/);
  assert.throws(() => restarted.reconcile({ ...receipt, runId: 'wrong-run' }), /Unverified/);
  assert.equal(restarted.pickup(request).status, 'uncertain');
  const arrived = restarted.reconcile(receipt);
  assert.deepEqual(restarted.reconcile(receipt), arrived);
  restarted.close();
  const replay = open();
  assert.deepEqual(replay.pickup(request), { status: 'arrived', receipt });
  replay.close();
});

test('authenticated evidence still needs the exact pickup and a unique session, thread and run', t => {
  const journal = new ArrivalJournal(':memory:', request.target, () => true);
  t.after(() => journal.close());
  assert.throws(() => journal.reconcile(receipt), /Unknown/);
  journal.pickup(request);
  for (const field of Object.keys(request)) {
    const changed = { ...request, [field]: field === 'firstMessageDigest' ? '0'.repeat(64) : 'other' };
    assert.throws(() => journal.pickup(changed));
    assert.throws(() => journal.reconcile({ ...receipt, request: changed }));
  }
  assert.equal(journal.pickup(request).status, 'uncertain');
  journal.reconcile(receipt);
  assert.throws(() => journal.reconcile({ ...receipt, threadId: 'other' }), /conflicting/);
  const next = { ...request, operationId: 'start-2', sessionId: 'fresh', subscriptionId: 'pool-2' };
  journal.pickup(next);
  assert.throws(() => journal.reconcile({ ...receipt, request: next, runId: 'fresh' }), /UNIQUE/);
  assert.throws(() => journal.reconcile({ ...receipt, request: next, threadId: 'fresh' }), /UNIQUE/);
  assert.equal(journal.pickup(next).status, 'uncertain');
  assert.deepEqual(journal.pickup(request), { status: 'arrived', receipt });
});
