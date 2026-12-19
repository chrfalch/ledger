import { settleSupervised } from './settle.js';
import { DatabaseSync } from 'node:sqlite';
import { ExecutionJournal, FixtureWitness } from '../execution/journal.js';
import { SubscriptionRegistry } from '../subscriptions/index.js';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { apply, initialise, inspect, publicKey, request, type Policy } from './signed.js';
import { ownership } from './tree.js';

const key = () => generateKeyPairSync('ed25519').privateKey;
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'signed-owner-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = join(dir, 'hub.db');
  const keys = { parent: key(), helper: key(), worker: key(), operator: key(), hub: key() };
  const members = { worker: publicKey(keys.worker), parent: publicKey(keys.parent), helper: publicKey(keys.helper), operator: publicKey(keys.operator) };
  const setup = { root: 'mobile', owner: 'parent', repositories: ['expo/expo', 'facebook/react-native'], members };
  const address = initialise(file, setup, keys.hub);
  const policy: Policy = { active: () => true };
  const submit = (p: ReturnType<typeof request>) => inspect(p, apply(file, keys.hub, p, policy), address);
  const show = () => submit(request(address, 'helper', keys.helper, null)).view;
  function edit(actor: keyof typeof members, action: string, ...args: string[]) {
    const { revision, generation } = show();
    return request(address, actor, keys[actor], { revision, generation, action, args });
  }
  // Test-only operator. Each consent covers exactly one immutable request.
  function approve(p: ReturnType<typeof request>) {
    const digest = createHash('sha256').update(p.body).digest('hex');
    policy.confirm = (hash, input) => input.actor === 'operator' && hash === digest;
    try { return submit(p); } finally { delete policy.confirm; }
  }
  return { file, setup, keys, members, address, policy, submit, show, edit, approve };
}

test('signed cross-repo relay, lost reply, explicit succession and unanswered decisions across reopens', t => {
  const { edit, approve, submit, show } = fixture(t);
  const instruction = edit('helper', 'relay', '*', 'Coordinate Expo and React Native');
  assert.equal(submit(instruction).view.revision, 2);
  assert.equal(submit(instruction).replay, true);
  assert.throws(() => submit(edit('helper', 'ack', '2')), /fenced/);
  submit(edit('parent', 'ack', '2'));
  submit(edit('parent', 'ask', '2', 'Which release?'));
  const stale = edit('parent', 'relay', 'expo/expo', 'Do not apply');
  const lost = edit('operator', 'lost', 'parent');
  assert.throws(() => submit(lost), /confirmation/);
  assert.equal(show().lost, false);
  approve(lost);
  assert.throws(() => submit(stale), /Fenced/);
  submit(edit('helper', 'relay', 'facebook/react-native', 'Review the upstream pin'));
  assert.throws(() => submit(edit('helper', 'succeed', 'helper')), /Operator/);
  const successor = edit('operator', 'succeed', 'helper');
  assert.throws(() => submit(successor), /confirmation/);
  approve(successor);
  assert.equal(submit(successor).replay, true);
  assert.equal(show().generation, 2);
  assert.deepEqual(show().unanswered, [4]);
  assert.ok(show().pending.every(i => i.needsAck));
  assert.throws(() => submit(edit('parent', 'ack', '2')), /Fenced/);
  submit(edit('helper', 'ack', '2'));
  assert.throws(() => submit(edit('helper', 'outcome', '2', 'done')), /Review pending/);
  submit(edit('helper', 'ack', '6'));
  assert.throws(() => submit(edit('helper', 'outcome', '2', 'done')), /Unanswered/);
  approve(edit('operator', 'decision', '4', 'release-55'));
  submit(edit('helper', 'outcome', '2', 'Aligned both plans'));
  assert.deepEqual(show().pending, [{ instruction: 6, needsAck: false }]);
  assert.equal(show().instructions[0].outcome?.actor, 'helper');
});

test('tampering, wrong actors, cross-store replay, revoked keys and the unsigned CLI fail closed', t => {
  const { setup, address, keys, edit, policy, file, submit, show } = fixture(t);
  const packet = edit('helper', 'relay', 'expo/expo', 'one');
  assert.throws(() => submit({ ...packet, body: packet.body.replace('one', 'two') }), /signature/);
  assert.throws(() => submit(request(address, 'operator', keys.parent, null)), /signature/);
  assert.throws(() => submit(request(address, 'parent', keys.parent, null, Date.now() - 120001)), /Expired/);
  assert.throws(() => submit(edit('helper', 'relay', 'elsewhere/app', 'two')), /scope/);
  assert.throws(() => ownership(file, setup.root, 'operator', '1', '1', 'lost', 'parent'));
  const other = file + '.second';
  initialise(other, setup, keys.hub);
  assert.throws(() => apply(other, keys.hub, packet, policy), /authority/);
  const stale = edit('parent', 'relay', '*', 'conflict');
  const receipt = apply(file, keys.hub, packet, policy);
  assert.throws(() => inspect(stale, receipt, address), /Unrelated/);
  assert.throws(() => inspect(packet, receipt, { ...address, incarnation: 'new' }), /address/);
  assert.throws(() => inspect(packet, { ...receipt, body: receipt.body + ' ' }, address), /signature/);
  assert.throws(() => submit(stale), /Stale/);
  assert.throws(() => submit(request(address, 'helper', keys.helper, null, Date.now(), JSON.parse(packet.body)[1].operation)), /conflict/);
  assert.equal(show().revision, 2);
  policy.active = actor => actor !== 'helper';
  assert.throws(() => submit(packet), /Inactive/);
  assert.throws(show, /Inactive/);
  assert.throws(() => initialise(file + '.dup', { ...setup, members: { ...setup.members, helper: publicKey(keys.parent) } }, keys.hub), /Duplicate/);
});

test('two hub connections record one intent and restart cannot turn an uncertain attempt into a new handoff', async t => {
  const { file, keys, edit, policy, approve, show, submit } = fixture(t);
  const intent = (actor: 'parent' | 'helper', char: string) =>
    edit(actor, 'intent', 'task', 'expo/expo', 'worker', char.repeat(64));
  const first = intent('parent', 'a');
  assert.throws(() => submit(first), /reservation/);
  const packets = [first, intent('parent', 'b')];
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const writers = packets.map(packet => new Worker(`
    const { parentPort, workerData: { gate, file, key, packet, path } } = require('node:worker_threads');
    const { apply } = require(path);
    parentPort.postMessage('ready');
    Atomics.wait(gate, 0, 0);
    try {
      apply(file, key, packet, { active: () => true, reserved: () => true });
      // Lose the signed reply after committing. No native call is made.
      parentPort.postMessage('committed');
    } catch (err) { parentPort.postMessage(err.message); }
  `, { eval: true, execArgv: ['--require', 'tsx/cjs'],
    workerData: { gate, file, key: keys.hub, packet, path: join(import.meta.dirname, 'signed.ts') } }));
  try {
    await Promise.all(writers.map(w => once(w, 'message')));
    const replies = writers.map(w => once(w, 'message'));
    Atomics.store(gate, 0, 1);
    Atomics.notify(gate, 0);
    const results = (await Promise.all(replies)).flat();
    assert.deepEqual([...results].sort(), ['Stale snapshot', 'committed']);
    assert.equal(submit(packets[results.indexOf('committed')]).replay, true);
  } finally { await Promise.all(writers.map(w => w.terminate())); }

  assert.equal(show().handoffs.length, 1);
  assert.throws(() => submit(edit('helper', 'report', '2', 'done')), /assigned/);
  approve(edit('operator', 'lost', 'parent'));
  approve(edit('operator', 'succeed', 'helper'));
  policy.reserved = () => true;
  assert.throws(() => submit(intent('parent', 'e')), /Fenced/);
  assert.throws(() => submit(intent('helper', 'c')), /held/);
  submit(edit('worker', 'report', '2', 'worker-receipt'));
  assert.throws(() => submit(edit('helper', 'reconcile', '2', 'worker-receipt')), /Independent/);
  assert.throws(() => submit(intent('helper', 'c')), /held/);
  policy.stopped = (address, held, ref) => address.root === 'mobile' && held.intent.generation === 1 &&
    held.report?.actor === 'worker' && ref === 'verified-stop';
  submit(edit('helper', 'reconcile', '2', 'verified-stop'));
  const previous = show().handoffs[0];
  assert.equal(previous.resolution?.generation, 2);
  assert.throws(() => submit(intent('helper', previous.intent.args[3][0])), /already recorded/);
  submit(intent('helper', 'c'));
  assert.equal(show().handoffs.length, 2);
});

test('pending guidance, an expired check and a revoked target each prevent recording intent', t => {
  const { edit, policy, submit, show, file, keys } = fixture(t);
  const intent = () => edit('parent', 'intent', 'task', 'facebook/react-native', 'worker', 'a'.repeat(64));
  policy.reserved = () => true;
  submit(edit('helper', 'relay', '*', 'Review new requirements'));
  assert.throws(() => submit(intent()), /Pending guidance/);
  submit(edit('parent', 'ack', '2'));
  const now = Date.now();
  let at = now;
  policy.reserved = () => { at += 130000; return true; };
  assert.throws(() => apply(file, keys.hub, intent(), policy, () => at), /Expired/);
  policy.active = actor => actor !== 'worker';
  assert.throws(() => submit(intent()), /Inactive/);
  assert.deepEqual(show().handoffs, []);
});

test('choosing an assigned worker as successor cannot convert its own report into stop evidence', t => {
  const { policy, submit, edit, approve, show } = fixture(t);
  const intent = edit('parent', 'intent', 'task', 'expo/expo', 'worker', 'a'.repeat(64));
  const operation = JSON.parse(intent.body)[1].operation;
  policy.reserved = (_, event) => event.operation === operation;
  submit(intent);
  approve(edit('operator', 'lost', 'parent'));
  approve(edit('operator', 'succeed', 'worker'));
  submit(edit('worker', 'report', '2', 'self-report'));
  assert.throws(() => submit(edit('worker', 'reconcile', '2', 'self-report')), /Independent/);
  assert.throws(() => submit(edit('worker', 'intent', 'task', 'expo/expo', 'helper', 'b'.repeat(64))), /held/);
  const [held] = show().handoffs;
  assert.equal(held.intent.operation, operation);
  assert.equal(held.resolution, undefined);
});

for (const source of ['supervised', 'stopped', 'independent']) test(
  `signed handoff retains the last slot until ${source} recovery after parent replacement`, t => {
  const { file, policy, address, keys, submit, edit, approve, show } = fixture(t);
  const witness = new FixtureWitness(file + '.witness');
  let db = new DatabaseSync(file + '.journal');
  t.after(() => db.close());
  let journal = ExecutionJournal.create(db, witness);
  let registry = SubscriptionRegistry.create(db);
  registry.register({ id: 'only', provider: 'test', slots: 1 });
  const defaults = { provider: 'test', model: 'small', runtime: 'approval-required', policyRevision: 'v1' };
  const ready = () => ({ kind: 'ready' as const, policyRevision: 'v1', hostLimit: 1, outside: 0, validUntil: Date.now() + 5000 });
  function register(host: string, task: string, actor: string, generation: number) {
    const binding = { machine: host, provider: 'test', subscription: 'only', instance: host };
    registry.bind(binding);
    registry.report({ ...binding, at: 100, remaining: 80 }, 100);
    const start = { operation: 'op-' + task, caller: JSON.stringify([address.incarnation, generation, actor]),
      task, repo: 'expo/expo', host, installation: 'install-' + host, session: 'session-' + task,
      parentRun: null, provider: null, model: null, runtime: null };
    journal.register(start, defaults);
    return start;
  }
  const first = register('one', 'a', 'parent', 1);
  const reserve = (input: typeof first) => journal.reserve(input, ready, connection =>
    new SubscriptionRegistry(connection).reserveNew({ machine: input.host, provider: 'test',
      session: input.session, now: 100, maxAgeMs: 10 }));
  const op = reserve(first);
  const digest = createHash('sha256').update(JSON.stringify(op)).digest('hex');
  policy.reserved = (scope, event) => {
    const current = journal.status(event.operation!, JSON.stringify([scope.incarnation, event.generation, event.actor]));
    const [task, repo, worker, hash] = event.args;
    return current.state === 'queued' && current.start.task === task && current.start.repo === repo &&
      worker === 'worker' && current.start.installation === 'install-one' && !!current.pin && registry.isPinned(current.pin) &&
      createHash('sha256').update(JSON.stringify(current)).digest('hex') === hash;
  };
  const intent = (repo: string) => request(address, 'parent', keys.parent,
    { revision: 1, generation: 1, action: 'intent', args: ['a', repo, 'worker', digest] }, Date.now(), first.operation);
  assert.throws(() => submit(intent('facebook/react-native')), /reservation/);
  const envelope = intent(first.repo);
  submit(envelope);
  assert.equal(journal.pickup(first.operation, first.installation, ready).picked, true);
  db.close(); // Simulate losing the pickup response and restarting both sides.
  db = new DatabaseSync(file + '.journal');
  journal = ExecutionJournal.open(db, witness);
  registry = new SubscriptionRegistry(db);
  assert.equal(submit(envelope).replay, true);
  approve(edit('operator', 'lost', 'parent'));
  approve(edit('operator', 'succeed', 'helper'));
  const held = show().handoffs[0].intent;
  assert.equal(held.operation, first.operation);
  assert.equal(journal.pickup(held.operation!, first.installation, ready).picked, false);
  const next = register('two', 'b', 'helper', 2);
  assert.throws(() => reserve(next), /available slots/);
  assert.equal(registry.isPinned(op.pin!), true);
  policy.stopped = (_, h, ref) => {
    const current = journal.status(h.intent.operation!, first.caller);
    return current.state === 'finished' && current.detail === ref;
  };
  const resolve = edit('helper', 'reconcile', '2', 'test-stop');
  assert.throws(() => submit(resolve), /Independent/);
  if (source !== 'independent') {
    const assignment = ['2', first.operation, 'worker', digest];
    const pending = edit('helper', 'supervise', ...assignment, 'uncertain', 'looking-up');
    const waiting = apply(file, keys.hub, pending, policy);
    assert.throws(() => settleSupervised(journal, address, first.operation, pending, waiting,
      () => assert.fail('Released pending assignment')), /No supervised/);
    assert.ok(registry.isPinned(op.pin!));
    const outcome = edit('helper', 'supervise', ...assignment, source === 'stopped' ? 'stopped' : 'finished', 'checked-worker');
    submit(outcome); // Lose the reply. Only a durable resolution may release the pin.
    const read = request(address, 'helper', keys.helper, null);
    const receipt = apply(file, keys.hub, read, policy);
    assert.throws(() => settleSupervised(journal, address, first.operation, read, { ...receipt, signature: '' }, undefined),
      /signature/);
    assert.throws(() => settleSupervised(journal, address, next.operation, read, receipt, undefined), /No supervised/);
    assert.throws(() => settleSupervised(journal, address, first.operation, read, receipt, () => false), /release failed/);
    assert.ok(registry.isPinned(op.pin!));
    let releases = 0;
    for (let retry = 0; retry < 2; retry++) {
      settleSupervised(journal, address, first.operation, read, receipt,
        (_, pin) => { releases++; return registry.release(pin); });
    }
    assert.equal(releases, 1);
    assert.equal(journal.status(first.operation, first.caller).state, source === 'stopped' ? 'stopped' : 'finished');
  } else {
    journal.reconcile(first.operation, first.installation, 'finished', 'test-stop', (_, pin) => registry.release(pin));
    submit(resolve);
  }
  assert.equal(reserve(next).state, 'queued');
});

test('conversational approval is limited to the exact transfer and never authorises decisions', t => {
  const { policy, submit, edit, show } = fixture(t);
  policy.conversationalSuccessor = () => true;
  const transfer = () => edit('helper', 'transfer', 'parent', 'helper', 'confirmed-in-conversation');
  const stale = transfer();
  submit(edit('parent', 'relay', '*', 'Wait for approval'));
  assert.throws(() => submit(stale), /Stale/);
  assert.throws(() => submit(edit('helper', 'transfer', 'parent', 'worker', 'confirmed-in-conversation')), /incoming owner/);
  assert.throws(() => submit(edit('helper', 'transfer', 'parent', 'helper', 'cancel')), /confirmed/);
  const competing = edit('worker', 'transfer', 'parent', 'worker', 'confirmed-in-conversation');
  submit(transfer());
  assert.throws(() => submit(competing), /Stale/);
  assert.throws(() => submit(edit('parent', 'transfer', 'helper', 'parent', 'confirmed-in-conversation')), /Fenced/);
  submit(edit('helper', 'ack', '2'));
  submit(edit('helper', 'ask', '2', 'Release?'));
  assert.throws(() => submit(edit('helper', 'decision', '5', 'yes')), /Operator/);
  assert.throws(() => submit(edit('operator', 'decision', '5', 'yes')), /confirmation/);
  assert.deepEqual(show().unanswered, [5]);
});

test('only the current owner can attest an exact assignment after investigating an interruption', t => {
  const { edit, policy, submit, show } = fixture(t);
  policy.reserved = () => true;
  policy.conversationalSuccessor = () => true;
  const digest = 'd'.repeat(64);
  submit(edit('parent', 'intent', 'task', 'expo/expo', 'worker', digest));
  const intent = show().handoffs[0].intent;
  const assignment = ['2', intent.operation!, 'worker', digest];
  const finished = [...assignment, 'finished', 'review-1'];
  assert.throws(() => submit(edit('worker', 'supervise', ...finished)), /fenced/);
  assert.throws(() => submit(edit('helper', 'supervise', ...finished)), /fenced/);
  submit(edit('worker', 'report', '2', 'claimed-done'));
  submit(edit('parent', 'supervise', ...assignment, 'uncertain', 'lost-reply'));
  const stale = edit('parent', 'supervise', ...finished);
  submit(edit('helper', 'transfer', 'parent', 'helper', 'confirmed-in-conversation'));
  assert.throws(() => submit(stale), /Fenced/);
  assert.throws(() => submit(edit('helper', 'supervise', ...assignment, 'never-started', 'wrong')), /Conflicting/);
  for (const index of [0, 1, 2, 3, 4]) {
    const wrong = [...finished];
    wrong[index] = 'wrong';
    assert.throws(() => submit(edit('helper', 'supervise', ...wrong)), /assignment|outcome/);
  }
  submit(edit('helper', 'supervise', ...assignment, 'running', 'checked-session'));
  assert.throws(() => submit(edit('helper', 'intent', 'task', 'expo/expo', 'worker', 'b'.repeat(64))), /held/);
  const done = edit('helper', 'supervise', ...finished);
  submit(done);
  const retry = submit(done);
  assert.equal(retry.replay, true);
  const [record] = retry.view.handoffs;
  assert.equal(record.report?.actor, 'worker');
  assert.deepEqual(record.supervision?.map(e => e.args[4]), ['uncertain', 'running', 'finished']);
  assert.equal(record.resolution?.action, 'supervise');
  assert.equal(record.resolution?.actor, 'helper');
  assert.equal(record.resolution?.generation, 2);
  assert.throws(() => submit(edit('helper', 'supervise', ...finished)), /held/);
  submit(edit('helper', 'intent', 'task', 'expo/expo', 'worker', 'b'.repeat(64)));
});

test('trusted stop and confirmed non-start resolve without declaring task success', t => {
  const { edit, policy, submit, show } = fixture(t);
  policy.reserved = () => true;
  for (const outcome of ['never-started', 'stopped']) {
    const digest = (outcome === 'stopped' ? 'a' : 'b').repeat(64);
    submit(edit('parent', 'intent', 'task', 'expo/expo', 'worker', digest));
    const { intent } = show().handoffs.at(-1)!;
    submit(edit('parent', 'supervise', String(intent.revision), intent.operation!, 'worker', digest, outcome, 'review'));
    assert.equal(show().handoffs.at(-1)?.resolution?.args[4], outcome);
  }
});

test('paused or expired trees cannot bypass resume with an intent or outcome', t => {
  const { edit, policy, approve, submit, show, file, keys } = fixture(t);
  const now = Date.now();
  approve(edit('operator', 'budget', String(now - 1000), String(now + 60000)));
  submit(edit('helper', 'relay', '*', 'Check release'));
  submit(edit('parent', 'checkpoint', 'first', 'Compared targets', 'No matching tag', 'Ask about version'));
  submit(edit('parent', 'ack', '3'));
  const intent = () => edit('parent', 'intent', 'task', 'expo/expo', 'worker', 'a'.repeat(64));
  policy.reserved = () => true;
  assert.throws(() => submit(intent()), /paused/);
  assert.throws(() => submit(edit('parent', 'outcome', '3', 'done')), /paused/);
  submit(edit('parent', 'resume', 'first'));
  const crossing = intent();
  let at = Date.now();
  policy.reserved = () => { at = now + 60000; return true; };
  assert.throws(() => apply(file, keys.hub, crossing, policy, () => at), /Deadline/);
  assert.equal(show().handoffs.length, 0);
  policy.reserved = () => true;
  const recorded = submit(intent()).view.revision;
  submit(edit('parent', 'checkpoint', 'second'));
  submit(edit('parent', 'ack', '3'));
  assert.throws(() => submit(edit('parent', 'resume', 'second')), /Unresolved handoff/);
  policy.stopped = () => true;
  submit(edit('parent', 'reconcile', String(recorded), 'stopped'));
  submit(edit('parent', 'resume', 'second'));
  assert.throws(() => submit(edit('parent', 'checkpoint', 'first')), /already recorded/);
});
