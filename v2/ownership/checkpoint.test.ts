import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { apply, initialise, inspect, publicKey, request, type Policy } from './signed.js';

function trial(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'd4-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'authority.db');
  const key = () => generateKeyPairSync('ed25519').privateKey;
  const hub = key();
  const keys = { parent: key(), next: key(), operator: key() };
  const members = Object.fromEntries(Object.entries(keys).map(([id, k]) => [id, publicKey(k)]));
  const address = initialise(file, { root: 'mobile', owner: 'parent', repositories: ['expo/expo'], members }, hub);
  const policy: Policy = { active: () => true, conversationalSuccessor: () => true };
  let now = 1_800_000_000_000;
  const start = now;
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
  const staleGeneration = () => request(address, 'parent', keys.parent, {
    revision: read().revision, generation: 1, action: 'resume', args: ['checkpoint-1'],
  }, now);
  const budget = () => edit('operator', 'budget', String(start), String(start + 1000));
  return { file, staleGeneration, submit, read, edit, approve, budget, start, advance: (ms: number) => { now += ms; } };
}

test('checkpoint fences pre-reset requests and keeps work idle until explicit, time-bounded resume', t => {
  const { file, staleGeneration, submit, read, edit, approve, budget, start, advance } = trial(t);
  assert.throws(() => submit(edit('parent', 'checkpoint', 'before-budget')));
  assert.throws(() => submit(budget()), /confirmation/i);
  approve(budget());
  assert.throws(() => approve(budget()));
  assert.throws(() => submit(edit('next', 'checkpoint', 'unauthorised')));
  const old = edit('parent', 'relay', '*', 'Superseded request');
  const pause = edit('parent', 'checkpoint', 'checkpoint-1');
  const paused = submit(pause).view;
  assert.equal(paused.generation, 2);
  assert.equal(paused.checkpoint?.args[0], 'checkpoint-1');
  assert.equal(paused.paused, true);
  assert.equal(submit(pause).replay, true);
  assert.throws(() => submit(old), /stale/i);
  assert.throws(() => submit(staleGeneration()), /stale/i);
  assert.throws(() => submit(edit('next', 'resume', 'checkpoint-1')));
  assert.throws(() => submit(edit('parent', 'resume', 'wrong-checkpoint')));
  const resume = edit('parent', 'resume', 'checkpoint-1');
  const before = readFileSync(file);
  advance(1000);
  // Signed reads each reopen the database. Elapsed time cannot itself
  // create a resume, issue an intent, consume a decision or move ownership.
  assert.deepEqual(read(), paused);
  assert.deepEqual(readFileSync(file), before);
  assert.throws(() => submit(resume));
  const extension = edit('operator', 'extend', String(start + 2000), 'approval-1');
  assert.throws(() => submit(extension), /confirmation/i);
  assert.throws(() => submit(edit('parent', 'extend', String(start + 2000), 'approval-1')));
  approve(extension);
  assert.equal(submit(extension).replay, true);
  assert.equal(read().deadline?.deadline, start + 2000);
  assert.equal(read().paused, true);
  assert.throws(() => submit(resume), /stale/i);
  const fresh = edit('parent', 'resume', 'checkpoint-1');
  const resumed = submit(fresh).view;
  assert.equal(resumed.paused, false);
  assert.deepEqual(resumed.handoffs, []);
  assert.equal(submit(fresh).replay, true);
  assert.throws(() => submit(edit('parent', 'resume', 'checkpoint-1')));
  assert.throws(() => submit(edit('parent', 'checkpoint', 'checkpoint-1')));
});

test('takeover retains unanswered questions and a lost consumption reply cannot apply the decision twice', t => {
  const { submit, read, edit, approve, budget } = trial(t);
  approve(budget());
  const relay = String(submit(edit('next', 'relay', '*', 'Check release policy')).view.revision);
  submit(edit('parent', 'ack', relay));
  const question = String(submit(edit('parent', 'ask', relay, 'Which release?')).view.revision);
  submit(edit('parent', 'checkpoint', 'saved'));
  submit(edit('next', 'transfer', 'parent', 'next', 'confirmed-in-conversation'));
  const view = read();
  assert.equal(view.owner, 'next');
  assert.equal(view.paused, true);
  assert.deepEqual(view.unanswered, [Number(question)]);
  assert.throws(() => submit(edit('parent', 'ack', relay)), /fenced/i);
  const resume = () => edit('next', 'resume', 'saved');
  assert.throws(() => submit(resume()));
  const decision = approve(edit('operator', 'decision', question, 'release-55')).view;
  const args = [question, String(decision.revision), 'release-55', 'receipt-1'];
  assert.deepEqual(decision.unconsumed, [Number(question)]);
  assert.throws(() => submit(edit('next', 'consume', ...args)), /acknowledge/i);
  submit(edit('next', 'ack', relay));
  assert.throws(() => submit(resume()));
  for (const index of [0, 1, 2]) {
    const changed = [...args];
    changed[index] = index === 2 ? 'release-56' : '999';
    assert.throws(() => submit(edit('next', 'consume', ...changed)));
  }
  const consume = edit('next', 'consume', ...args);
  submit(consume); // Ignore the reply, reopen and retry the same immutable request.
  const replay = submit(consume);
  assert.equal(replay.replay, true);
  const receipt = replay.view.questions[0].consumed;
  assert.equal(receipt?.actor, 'next');
  assert.equal(receipt?.generation, view.generation);
  assert.deepEqual(receipt?.args, args);
  assert.throws(() => submit(edit('next', 'consume', ...args.slice(0, 3), 'other-receipt')));
  assert.throws(() => approve(edit('operator', 'decision', question, 'release-56')));
  assert.equal(read().paused, true);
  assert.deepEqual(read().unconsumed, []);
  assert.throws(() => submit(edit('next', 'outcome', relay, 'Complete')), /paused/i);
  assert.equal(submit(resume()).view.paused, false);
  assert.deepEqual(read().questions[0].consumed, receipt);
});

test('one receipt cannot cover two decisions and expiry cannot be bypassed by consuming while paused', t => {
  const { submit, read, edit, approve, budget, advance, start } = trial(t);
  approve(budget());
  const relay = String(submit(edit('next', 'relay', '*', 'Confirm release choices')).view.revision);
  submit(edit('parent', 'ack', relay));
  const ask = (text: string) => String(submit(edit('parent', 'ask', relay, text)).view.revision);
  const first = ask('Which release?');
  const second = ask('Which branch?');
  submit(edit('parent', 'checkpoint', 'saved'));
  submit(edit('parent', 'ack', relay));
  const decide = (q: string, ref: string) => String(approve(edit('operator', 'decision', q, ref)).view.revision);
  const release = decide(first, 'release-55');
  const branch = decide(second, 'branch-55');
  submit(edit('parent', 'consume', first, release, 'release-55', 'receipt-a'));
  const consume = (ref: string) => edit('parent', 'consume', second, branch, 'branch-55', ref);
  assert.throws(() => submit(consume('receipt-a')), /unique receipt/i);
  const pending = consume('receipt-b');
  advance(1000);
  assert.throws(() => submit(pending));
  assert.deepEqual(read().unconsumed, [Number(second)]);
  approve(edit('operator', 'extend', String(start + 2000), 'extension-1'));
  submit(consume('receipt-b'));
  assert.equal(read().paused, true);
  submit(edit('parent', 'resume', 'saved'));
  assert.deepEqual(read().questions.map(q => q.consumed?.args[3]), ['receipt-a', 'receipt-b']);
});
