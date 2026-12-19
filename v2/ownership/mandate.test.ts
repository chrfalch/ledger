import { nextWork } from './tree.js';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Worker } from 'node:worker_threads';
import { apply, initialise, inspect, publicKey, request, type Policy } from './signed.js';

const repo = 'org/repo';
const scope = ['a', repo, 'b', repo, 'c', repo];
function trial(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'mandate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'tree.db');
  const key = () => generateKeyPairSync('ed25519').privateKey;
  const hub = key();
  const keys = { parent: key(), next: key(), operator: key(), worker: key() };
  const members = Object.fromEntries(Object.entries(keys).map(([id, k]) => [id, publicKey(k)]));
  const address = initialise(file, { root: 'release', owner: 'parent', repositories: [repo, 'org/other'], members }, hub);
  let now = 1_800_000_000_000;
  const policy: Policy = { active: () => true, reserved: () => true, conversationalSuccessor: () => true };
  type Packet = ReturnType<typeof request>;
  const submit = (p: Packet) => inspect(p, apply(file, hub, p, policy, () => now), address);
  const read = () => submit(request(address, 'next', keys.next, null, now)).view;
  function edit(actor: keyof typeof keys, action: string, ...args: string[]) {
    const { revision, generation } = read();
    return request(address, actor, keys[actor], { revision, generation, action, args }, now);
  }
  function approve(p: Packet) {
    const digest = createHash('sha256').update(p.body).digest('hex');
    policy.confirm = (hash, input) => input.actor === 'operator' && hash === digest;
    try { return submit(p); } finally { delete policy.confirm; }
  }
  let number = 0;
  function start(task: string, actor: 'parent' | 'next' = 'parent', self = false, repository = repo) {
    return edit(actor, self ? 'self' : 'intent', task, repository, self ? actor : 'worker',
      createHash('sha256').update(String(++number)).digest('hex'));
  }
  function settle(index: number, outcome: string, actor: 'parent' | 'next' = 'parent') {
    const { intent } = read().handoffs[index];
    return submit(edit(actor, 'supervise', String(intent.revision), intent.operation!, intent.args[2],
      intent.args[3], outcome, 'evidence')).view;
  }
  const grant = (cap: string) => approve(edit('operator', 'mandate', cap, ...scope));
  const transfer = () => submit(edit('next', 'transfer', 'parent', 'next', 'confirmed-in-conversation'));
  return { file, hub, policy, submit, read, edit, approve, start, settle, grant, transfer, now, advance: () => { now += 1000; } };
}

test('scope alone constrains both owner and delegates, with exact consent for grant and revocation', t => {
  const { edit, submit, approve, read, start, policy, settle } = trial(t);
  const grant = edit('operator', 'mandate', '*', ...scope);
  assert.throws(() => submit(grant), /confirmation/i);
  assert.throws(() => submit(edit('parent', 'mandate', '*', ...scope)));
  approve(grant);
  assert.equal(submit(grant).replay, true);
  assert.throws(() => submit(start('d')));
  assert.throws(() => submit(start('a', 'parent', true, 'org/other')));
  delete policy.reserved;
  assert.throws(() => submit(start('a', 'parent', true)), /reservation/i);
  assert.throws(() => submit(start('a')), /reservation/i);
  assert.deepEqual(read().mandate?.used, []);
  policy.reserved = () => true;
  submit(start('a', 'parent', true));
  submit(start('b'));
  const revoke = edit('operator', 'revoke');
  assert.throws(() => submit(revoke), /confirmation/i);
  approve(revoke);
  assert.equal(read().mandate?.revoked, true);
  assert.throws(() => submit(start('c')));
  assert.throws(() => submit(start('c', 'parent', true)));
  assert.deepEqual(settle(1, 'finished').mandate?.used, ['a', 'b']);
});

test('uncertain work holds the allowance across takeover and only confirmed non-start restores it', t => {
  const { start, grant, submit, settle, transfer, read } = trial(t);
  grant('1');
  const original = start('a');
  submit(original);
  assert.equal(submit(original).replay, true);
  settle(0, 'uncertain');
  transfer();
  assert.throws(() => submit(start('b', 'parent')), /fenced/i);
  assert.throws(() => submit(start('b', 'next')));
  assert.deepEqual(read().mandate?.used, ['a']);
  assert.deepEqual(settle(0, 'never-started', 'next').mandate?.used, []);
  submit(start('b', 'next'));
  settle(1, 'stopped', 'next');
  submit(start('b', 'next'));
  settle(2, 'never-started', 'next');
  assert.deepEqual(read().mandate?.used, ['b']);
  assert.throws(() => submit(start('c', 'next')));
});

test('two SQLite writers race for the last slot and replay a lost receipt after reopening', async t => {
  const { file, hub, now, start, grant, submit, read, settle } = trial(t);
  grant('2');
  submit(start('a'));
  settle(0, 'finished');
  const packets = [start('b'), start('c', 'parent', true)];
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const writers = packets.map(packet => new Worker(`
    const { parentPort, workerData: { gate, file, hub, now, packet, path } } = require('node:worker_threads');
    const { apply } = require(path);
    parentPort.postMessage('ready');
    Atomics.wait(gate, 0, 0);
    try {
      apply(file, hub, packet, { active: () => true, reserved: () => true }, () => now);
      parentPort.postMessage('committed');
    } catch (err) { parentPort.postMessage(err.message); }
  `, { eval: true, execArgv: ['--require', 'tsx/cjs'],
    workerData: { gate, file, hub, now, packet, path: join(import.meta.dirname, 'signed.ts') } }));
  try {
    await Promise.all(writers.map(w => once(w, 'message')));
    const replies = writers.map(w => once(w, 'message'));
    Atomics.store(gate, 0, 1);
    Atomics.notify(gate, 0);
    const results = (await Promise.all(replies)).flat();
    assert.deepEqual([...results].sort(), ['Stale snapshot', 'committed']);
    const winner = results.indexOf('committed');
    assert.equal(submit(packets[winner]).replay, true);
    assert.throws(() => submit(start(winner === 0 ? 'c' : 'b')));
    assert.deepEqual(read().mandate?.used, ['a', winner === 0 ? 'b' : 'c']);
    assert.equal(read().handoffs.length, 2);
  } finally { await Promise.all(writers.map(w => w.terminate())); }
});

test('deadline survives takeover and is checked again after a slow reservation verification', t => {
  const { now, grant, approve, edit, start, submit, policy, read, transfer, advance } = trial(t);
  approve(edit('operator', 'budget', String(now), String(now + 1000)));
  grant('2');
  transfer();
  policy.reserved = () => { advance(); return true; };
  assert.throws(() => submit(start('a', 'next', true)), /expired/i);
  assert.throws(() => submit(start('b', 'next')), /expired/i);
  assert.deepEqual(read().mandate?.used, []);
  assert.equal(read().deadline?.deadline, now + 1000);
});

test('malformed scope or limit cannot degrade to an unlimited mandate', t => {
  const { approve, edit, read } = trial(t);
  for (const cap of ['0', '-1', '01', '1.5', '1e2', '9007199254740992', 'all'])
    assert.throws(() => approve(edit('operator', 'mandate', cap, ...scope)), /limit/i);
  for (const tasks of [[], ['a'], ['a', repo, 'a', 'org/other'], ['a', 'unknown/repo']])
    assert.throws(() => approve(edit('operator', 'mandate', '*', ...tasks)));
  assert.equal(read().mandate, undefined);
  assert.equal(read().revision, 1);
});

test('scope-only checkpoint and operator pause preserve accounting and require separate releases', t => {
  const { grant, submit, edit, approve, start, settle, read } = trial(t);
  grant('1');
  submit(start('a'));
  submit(edit('parent', 'checkpoint', 'saved'));
  approve(edit('operator', 'pause'));
  settle(0, 'never-started');
  assert.deepEqual(read().mandate?.used, []);
  assert.throws(() => submit(edit('parent', 'resume', 'saved')));
  assert.throws(() => submit(edit('parent', 'unpause')));
  approve(edit('operator', 'unpause'));
  assert.throws(() => submit(start('b')));
  submit(edit('parent', 'resume', 'saved'));
  submit(start('b'));
  assert.deepEqual(read().mandate?.used, ['b']);
});


test('local guidance holds named tasks and allows independent work until a tree-wide question', t => {
  const { grant, submit, edit, approve, read, start, settle, now } = trial(t);
  grant('*');
  submit(edit('next', 'relay', '*', 'Release'));
  const next = () => nextWork(read(), now)!;
  assert.equal(next().hold, 'guidance');
  submit(edit('parent', 'ack', '3'));
  assert.throws(() => submit(edit('parent', 'ask', '3', 'Which storage?', 'unknown')));
  submit(edit('parent', 'ask', '3', 'Which storage?', 'a', 'c'));
  assert.deepEqual(next().candidates, ['b']);
  assert.throws(() => submit(start('a')));
  submit(start('b', 'parent', true));
  settle(0, 'finished');
  assert.deepEqual(next().review, ['b']);
  approve(edit('operator', 'decision', '5', 'sqlite'));
  assert.deepEqual(next().blocked, ['a', 'c']);
  submit(edit('parent', 'consume', '5', '8', 'sqlite', 'receipt'));
  assert.deepEqual(next().candidates, ['a','c']);
  submit(edit('parent', 'ask', '3', 'Change architecture?'));
  assert.deepEqual(next().candidates, []);
  assert.throws(() => submit(start('c')));
  assert.throws(() => submit(edit('parent', 'stop', 'complete', 'done')));
  submit(edit('parent', 'stop', 'architecture', 'Wait for operator'));
  assert.equal(next().lastStop?.args[0], 'architecture');
});

test('closed legacy answers cannot strand a new scope-only checkpoint', t => {
  const { grant, submit, edit, approve, read } = trial(t);
  submit(edit('next', 'relay', '*', 'Release'));
  submit(edit('parent', 'ack', '2'));
  submit(edit('parent', 'ask', '2', 'Which branch?'));
  approve(edit('operator', 'decision', '4', 'main'));
  submit(edit('parent', 'outcome', '2', 'Confirmed'));
  assert.throws(() => grant('*'), /legacy answer/);
  assert.equal(read().mandate, undefined);
});
