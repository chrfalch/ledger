import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ArrivalJournal } from './index.js';
import { T3ArrivalVerifier, type FixtureAuthorities } from './t3.js';

const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const prompt = 'Start fixture [start-1]';
const binding = { clientRequestId: 'key-1', environmentId: 'env-2', projectRoot: '/fixture', callerId: 'initiator' };
const request = {
  operationId: 'start-1', taskId: 'task', sessionId: 'session', target: 'installation-2', binding,
  projectId: 'project', firstMessageDigest: digest(prompt), provider: 'codex', providerInstance: 'instance',
  subscriptionId: 'pool', model: 'model', reasoningEffort: 'high', runtimeMode: 'approval-required',
};
const receipt = { request, threadId: 'thread', runId: 'first' };
const launch = { request, threadId: 'thread', firstRunId: 'first', firstMessageDigest: digest(prompt) };
const mapping = { kind: 'w1a.creation', complete: true, launches: [launch] };
const effective = {
  kind: 'w1a.effective', environmentId: 'env-2', clientRequestId: 'key-1', threadId: 'thread', runId: 'first',
  target: 'installation-2', projectId: 'project', projectRoot: '/fixture', provider: 'codex',
  providerInstanceId: 'instance', subscriptionId: 'pool', executedModel: 'model', reasoningEffort: 'high',
  runtimeMode: 'approval-required', sandbox: 'read-only', network: 'restricted',
};

function signed(key: KeyObject, value: unknown) {
  const body = JSON.stringify(value);
  return { body, signature: sign(null, Buffer.from(body), key) };
}

function fixture() {
  const creation = generateKeyPairSync('ed25519');
  const runtime = generateKeyPairSync('ed25519');
  const source: FixtureAuthorities = {
    creationKey: creation.publicKey, runtimeKey: runtime.publicKey,
    lookup: () => signed(creation.privateKey, mapping),
    runtime: () => signed(runtime.privateKey, effective),
  };
  const open = (path = ':memory:') => new ArrivalJournal(path, request.target, new T3ArrivalVerifier(source));
  return { source, open, creation, runtime };
}

test('lost launch reply, restart without adapter, then one arrival by saved request key', t => {
  const directory = mkdtempSync(join(tmpdir(), 'ledger-t3-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'arrival.sqlite');
  const { source, creation, runtime, open } = fixture();
  const before = open(path);
  assert.throws(() => before.recover(request.operationId), /Unknown/);
  const created = new Map<string, ReturnType<typeof signed>>();
  function attempt(worker: ArrivalJournal) {
    const permit = worker.pickup(request);
    if (permit.status !== 'launch') return permit;
    const key = permit.request.binding!.clientRequestId;
    assert.equal(created.has(key), false);
    created.set(key, signed(creation.privateKey, { ...mapping, launches: [{ ...launch, request: permit.request }] }));
    throw new Error('launch reply interrupted');
  }
  assert.throws(() => attempt(before), /launch reply interrupted/);
  before.close();
  const offline = new ArrivalJournal(path, request.target, new T3ArrivalVerifier());
  assert.equal(attempt(offline).status, 'uncertain');
  assert.equal(offline.recover(request.operationId).status, 'uncertain');
  offline.close();
  const generic = new ArrivalJournal(path, request.target, () => true);
  assert.throws(() => generic.reconcile(receipt), /Unverified/);
  generic.close();

  const after = open(path);
  const calls: string[][] = [];
  source.lookup = () => { throw new Error('read interrupted'); };
  assert.equal(after.recover(request.operationId).status, 'uncertain');
  source.lookup = (...args) => { calls.push(args); return created.get(args[1]); };
  source.runtime = (...args) => { calls.push(args); return signed(runtime.privateKey, effective); };
  const arrived = { status: 'arrived', receipt };
  assert.deepEqual(after.recover(request.operationId), arrived);
  assert.deepEqual(calls, [['env-2', 'key-1'], ['env-2', 'thread', 'first']]);
  after.close();
  const replay = open(path);
  assert.deepEqual(replay.recover(request.operationId), arrived);
  assert.deepEqual(attempt(replay), arrived);
  assert.equal(created.size, 1);
  assert.equal(calls.length, 2);
  replay.close();
});

test('titles, quotes, later messages and copied prompts cannot establish creation', t => {
  const { open, source, creation, runtime } = fixture();
  const journal = open();
  t.after(() => journal.close());
  journal.pickup(request);
  const decoy = { threadId: 'copy', title: prompt, items: [{ text: '> ' + prompt }, { text: prompt }] };
  const other = { ...launch, threadId: 'copy' };
  for (const record of [
    decoy, { ...decoy, items: [{ text: prompt }] },
    { ...mapping, complete: false }, { ...mapping, launches: [] },
    { ...mapping, launches: [other, launch] },
    { ...mapping, launches: [{ ...launch, firstMessageDigest: digest('> ' + prompt) }] },
    { ...mapping, launches: [{ ...other, request: { ...request, binding: { ...binding, clientRequestId: 'copy' } } }] },
  ]) {
    source.lookup = () => signed(creation.privateKey, record);
    assert.equal(journal.recover(request.operationId).status, 'uncertain');
  }
  source.lookup = () => signed(runtime.privateKey, mapping);
  assert.throws(() => journal.reconcile(receipt), /Unverified/);
  source.lookup = () => signed(creation.privateKey, mapping);
  assert.throws(() => journal.reconcile({ ...receipt, threadId: 'copy' }), /Unverified/);
  assert.throws(() => journal.reconcile({ ...receipt, runId: 'later' }), /Unverified/);
  assert.equal(journal.pickup(request).status, 'uncertain');
  assert.deepEqual(journal.reconcile(receipt), { status: 'arrived', receipt });
});

test('pin the caller, checkout, environment, request key and execution settings across retries', t => {
  const { open, creation, source } = fixture();
  const journal = open();
  t.after(() => journal.close());
  assert.equal(journal.pickup(request).status, 'launch');
  assert.throws(() => journal.pickup({ ...request, operationId: 'other', sessionId: 'other' }), /UNIQUE/);
  for (const changed of [
    ...Object.keys(binding).map(key => ({ ...request, binding: { ...binding, [key]: '/other' } })),
    ...['provider', 'providerInstance', 'model', 'reasoningEffort', 'runtimeMode', 'subscriptionId', 'projectId']
      .map(key => ({ ...request, [key]: 'other' })),
  ]) {
    assert.throws(() => journal.pickup(changed), /conflict/);
    source.lookup = () => signed(creation.privateKey, { ...mapping, launches: [{ ...launch, request: changed }] });
    assert.equal(journal.recover(request.operationId).status, 'uncertain');
  }
});

test('public reads cannot enable a launch and unverifiable restrictions never prove arrival', t => {
  const unsupported = new ArrivalJournal(':memory:', request.target, new T3ArrivalVerifier());
  t.after(() => unsupported.close());
  assert.throws(() => unsupported.pickup(request), /Unsupported/);
  assert.throws(() => unsupported.recover(request.operationId), /Unknown/);
  const { open, source, runtime, creation } = fixture();
  assert.throws(() => new T3ArrivalVerifier({ ...source, runtimeKey: source.creationKey }), /independent/);
  const journal = open();
  t.after(() => journal.close());
  assert.throws(() => journal.pickup({ ...request, runtimeMode: 'full-access' }), /Unsupported/);
  assert.throws(() => journal.pickup({ ...request, binding: undefined }), /Unsupported/);
  journal.pickup(request);
  source.runtime = () => undefined;
  assert.equal(journal.recover(request.operationId).status, 'uncertain');
  source.runtime = () => signed(creation.privateKey, effective);
  assert.equal(journal.recover(request.operationId).status, 'uncertain');
  for (const record of [
    { runtimeMode: 'approval-required' },
    { ...effective, network: undefined }, { ...effective, sandbox: undefined },
    { ...effective, network: 'enabled' }, { ...effective, sandbox: 'workspace-write' },
    ...Object.keys(effective).map(key => ({ ...effective, [key]: 'other' })),
  ]) {
    source.runtime = () => signed(runtime.privateKey, record);
    assert.equal(journal.recover(request.operationId).status, 'uncertain');
    assert.throws(() => journal.reconcile(receipt), /Unverified/);
  }
  assert.equal(journal.pickup(request).status, 'uncertain');
});
