import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Worker } from 'node:worker_threads';
import { Lab } from './coordinator.js';
import type { Command, Plan, Principal, Result } from './types.js';

const patch = `diff --git a/message.txt b/message.txt
new file mode 100644
index 0000000..ce01362
--- /dev/null
+++ b/message.txt
@@ -0,0 +1 @@
+hello
`;
const digest = createHash('sha256').update(patch).digest('hex');

function trial(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'lab-'));
  const path = join(root, 'trial.sqlite');
  let now = Date.now();
  const plan: Plan = {
    run: randomUUID(), operation: randomUUID(), revision: 1, task: randomUUID(),
    parent: randomUUID(), worker: randomUUID(), base: 'a'.repeat(40), branch: 'trial',
    root, paths: ['message.txt'], test: 'node --test', provider: 'fixture', model: 'fixture',
    account: 'local', mode: 'default', deadline: now + 3600000, budgetMs: 900000,
  };
  const parent: Principal = { role: 'parent', installation: plan.parent };
  const worker: Principal = { role: 'worker', installation: plan.worker };
  const operator: Principal = { role: 'operator', installation: randomUUID() };
  const reader: Principal = { role: 'reader', installation: randomUUID() };
  const thread = randomUUID();
  const open = () => new Lab(path, plan, () => now);
  let lab = open();
  t.after(() => { lab.close(); rmSync(root, { recursive: true, force: true }); });
  const { run, operation, revision } = plan;
  const execute = (who: Principal, cmd: Command): Result => lab.execute(who, cmd);
  const read = (action = 'run', who = parent, after?: number) =>
    execute(who, { run, operation, revision, action, after });
  const write = (action: string, data: Command['data'] = {}): Command =>
    ({ run, operation, revision, action, data, request: randomUUID(), expected: read().version });
  const preflight = () => execute(operator, write('preflight', { plan, at: now }));
  const reserve = () => { preflight(); execute(parent, write('admit')); };
  const delivery = { thread, base: plan.base, commit: 'b'.repeat(40), paths: plan.paths,
    patch, test: plan.test, summary: '1 passed', usage: 'unavailable' };
  return { path, plan, parent, worker, operator, reader, thread, delivery, read, write, execute,
    reserve, preflight, advance(ms: number) { now += ms; }, restart() { lab.close(); lab = open(); } };
}

test('scope and fresh evidence gate the permit, including after reservation', t => {
  const { execute, read, write, parent, worker, reader, operator, plan, advance, preflight } = trial(t);
  const admit = write('admit');
  assert.equal(admit.expected, 0);
  for (const who of [worker, reader, { ...parent, installation: randomUUID() }])
    assert.throws(() => execute(who, admit));
  for (const change of [{ run: randomUUID() }, { operation: randomUUID() }, { revision: 2 }])
    assert.throws(() => execute(parent, { ...admit, ...change }));
  assert.throws(() => execute(operator, write('preflight', {
    plan: { ...plan, paths: ['other.txt'] }, at: plan.deadline - 3600000,
  })));
  execute(parent, admit);
  assert.throws(() => execute(parent, write('consume')));
  preflight();
  advance(300001);
  assert.throws(() => execute(parent, write('consume')));
  assert.equal(read().state, 'reserved');
  preflight();
  assert.equal(execute(parent, write('consume')).permit, true);
});

test('two connections race for one permit, lost reply cannot authorize a retry', async t => {
  const { path, plan, parent, reserve, write, read, restart, execute } = trial(t);
  reserve();
  const commands = [write('consume'), write('consume')];
  const callers = commands.map(command => new Worker(`
    const { parentPort, workerData: d } = require('node:worker_threads');
    import('tsx/esm/api').then(async ({ tsImport }) => {
      const { Lab } = await tsImport('./coordinator.ts', d.url);
      const lab = new Lab(d.path, d.plan);
      parentPort.once('message', () => {
        try { parentPort.postMessage(lab.execute(d.parent, d.command).permit === true); }
        catch { parentPort.postMessage(false); }
        finally { lab.close(); }
      });
      parentPort.postMessage('ready');
    });
  `, { eval: true, workerData: { path, plan, parent, command, url: import.meta.url } }));
  t.after(async () => { await Promise.all(callers.map(c => c.terminate())); });
  await Promise.all(callers.map(c => once(c, 'message')));
  const results = await Promise.all(callers.map(c => {
    const reply = once(c, 'message');
    c.postMessage('go');
    return reply.then(([permit]) => permit);
  }));
  assert.equal(results.filter(Boolean).length, 1);
  restart();
  const replay = execute(parent, commands[results.indexOf(true)]);
  assert.ok(!replay.permit);
  assert.equal(replay.plan.operation, plan.operation);
  assert.equal(read().state, 'dispatched');
  assert.throws(() => execute(parent, write('consume')));
  assert.throws(() => execute(parent, write('admit')));
});

test('late dispatch preserves delivery, missed completion survives restart and one decision', t => {
  const { execute, read, write, parent, worker, reader, thread, delivery, reserve, restart } = trial(t);
  reserve();
  const consume = write('consume');
  assert.ok(execute(parent, consume).permit);
  const claim = write('claim', { thread });
  assert.throws(() => execute(worker, write('deliver', delivery)));
  execute(worker, claim);
  assert.throws(() => execute(worker, write('claim', { thread: randomUUID() })));
  assert.throws(() => execute(worker, { ...claim, data: { thread: randomUUID() } }));
  assert.throws(() => execute({ ...worker, installation: randomUUID() }, claim));
  assert.throws(() => execute(worker, { ...write('progress', { thread, reason: 'late' }), expected: claim.expected }));
  execute(worker, write('progress', { thread, reason: 'testing' }));
  for (const change of [{ paths: ['other.txt'] }, { patch: patch.replaceAll('message.txt', 'other.txt') },
    { base: 'c'.repeat(40) }, { test: 'other' }, { patch: '' }, { patch: patch + 'x'.repeat(262144) }])
    assert.throws(() => execute(worker, write('deliver', { ...delivery, ...change })));
  const deliver = write('deliver', delivery);
  execute(worker, deliver);
  restart();
  assert.ok(!execute(parent, consume).permit);
  assert.throws(() => execute(parent, write('record-dispatch', { thread: randomUUID() })));
  assert.equal(execute(parent, write('record-dispatch', { thread })).state, 'review');
  execute(worker, deliver);
  assert.equal(read('pending').pending, true);
  assert.deepEqual(read('review').review, { ...delivery, digest });
  assert.throws(() => read('review', reader));
  const decision = { choice: 'accept', digest, reason: 'verified' };
  assert.throws(() => execute(parent, write('decide', { ...decision, digest: '0'.repeat(64) })));
  for (const invalid of [{ tests: 'raw private log' }, { openIssues: -1 }, { openIssues: 1.5 },
    { tests: 'failed' }, { tests: 'not-run' }, { openIssues: 1 }])
    assert.throws(() => execute(parent, write('decide', { ...decision, ...invalid })));
  const accept = write('decide', decision);
  execute(parent, accept);
  restart();
  assert.equal(execute(parent, accept).state, 'accepted');
  assert.throws(() => execute(parent, write('decide', { ...decision, choice: 'escalate' })));
  assert.equal(read('pending').pending, false);
  const events = read('history', reader).events!;
  for (const action of ['consume', 'claim', 'progress', 'deliver', 'record-dispatch', 'decide'])
    assert.equal(events.filter(e => e.action === action).length, 1, action);
  assert.deepEqual(read('history', reader, events[2].sequence).events, events.slice(3));
  assert.ok(!JSON.stringify(events).includes('+hello'));
  assert.deepEqual(events.at(-1)?.reviewed, { base: delivery.base, head: delivery.commit, digest,
    files: 1, bytes: Buffer.byteLength(patch) });
});

for (const stop of ['expiry', 'revocation']) test(`${stop} stops a claimed worker`, t => {
  const { execute, write, parent, worker, operator, thread, delivery, reserve, advance, restart } = trial(t);
  reserve();
  execute(parent, write('consume'));
  execute(worker, write('claim', { thread }));
  if (stop === 'expiry') advance(3600001);
  else execute(operator, write('revoke', { reason: 'stop trial' }));
  restart();
  assert.throws(() => execute(worker, write('progress', { thread, reason: 'late' })));
  assert.throws(() => execute(worker, write('deliver', delivery)));
});

test('late dispatch keeps the claim and the worker can report a context mismatch', t => {
  const { execute, write, parent, worker, thread, reserve, restart, read } = trial(t);
  reserve();
  execute(parent, write('consume'));
  execute(worker, write('claim', { thread }));
  assert.equal(execute(parent, write('record-dispatch', { thread })).state, 'claimed');
  execute(worker, write('blocked', { thread, reason: 'checkout root mismatch' }));
  restart();
  assert.equal(read().state, 'blocked');
  assert.ok(!read('pending').pending);
});

test('elapsed worker budget is pinned at dispatch across reopen', t => {
  const f = trial(t);
  f.reserve();
  const result = f.execute(f.parent, f.write('consume'));
  assert.equal(result.expiresAt, result.preflightAt! + f.plan.budgetMs);
  f.advance(f.plan.budgetMs);
  f.restart();
  assert.match(f.read().next, /Expired/);
  assert.throws(() => f.execute(f.worker, f.write('claim', { thread: f.thread })));
});
