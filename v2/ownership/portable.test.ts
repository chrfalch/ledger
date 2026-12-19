import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { ExecutionJournal, FixtureWitness } from '../execution/journal.js';
import { SubscriptionRegistry } from '../subscriptions/index.js';
import { createHash, createPrivateKey } from 'node:crypto';
import type { Handoff } from './tree.js';
import { apply, request } from './signed.js';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildSync } from 'esbuild';

function client(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), 'owner-client-'));
  t.after(() => rmSync(cwd, { recursive: true }));
  const outfile = process.env.LEDGER_OWNER_BUNDLE ?? join(cwd, 'owner.mjs');
  if (!process.env.LEDGER_OWNER_BUNDLE) buildSync({ entryPoints: [join(import.meta.dirname, 'portable.ts')], outfile, bundle: true, platform: 'node', format: 'esm' });
  const write = (file: string, value: unknown) => writeFileSync(join(cwd, file), JSON.stringify(value));
  function run(...args: string[]) {
    const result = spawnSync(process.execPath, [outfile, ...args], { cwd, env: {}, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  return { cwd, outfile, run, write };
}

test('independent shell clients exchange signed changes without a harness or shared database access', t => {
  const { cwd, run, write } = client(t);
  const hub = ['receive', 'tree.db', 'hub.pem', 'roster.json', 'request.json'];
  const members = Object.fromEntries(['parent', 'helper', 'operator'].map(a => [a, run('key', a + '.pem').publicKey]));
  run('key', 'hub.pem');
  const setup = { root: 'release', owner: 'parent', repositories: ['expo/expo', 'facebook/react-native'], members };
  write('roster.json', setup);
  const address = run('init', 'tree.db', 'hub.pem', 'roster.json');
  write('address.json', address);
  function exchange(actor: string, revision?: number, action?: string, ...args: string[]) {
    if (revision) write('edit.json', { revision, generation: 1, action, args });
    write('request.json', run('request', 'address.json', actor, actor + '.pem', ...(revision ? ['edit.json'] : [])));
    write('receipt.json', run(...hub));
    return run('inspect', 'address.json', 'request.json', 'receipt.json').view;
  }
  // Seed a separate disposable, reserved handoff through the library.
  // The CLI never grants itself a reservation.
  const other = run('init', 'held.db', 'hub.pem', 'roster.json');
  const key = (name: string) => createPrivateKey(readFileSync(join(cwd, name + '.pem')));
  const digest = 'a'.repeat(64);
  const start = request(other, 'parent', key('parent'), { revision: 1, generation: 1,
    action: 'intent', args: ['task', 'expo/expo', 'helper', digest] }, Date.now(), 'op-trial');
  apply(join(cwd, 'held.db'), key('hub'), start, { active: () => true, reserved: () => true });
  write('other.json', other);
  write('edit.json', { revision: 2, generation: 1, action: 'supervise',
    args: ['2', 'op-trial', 'helper', digest, 'finished', 'checked-result'] });
  write('request.json', run('request', 'other.json', 'parent', 'parent.pem', 'edit.json'));
  write('receipt.json', run('receive', 'held.db', 'hub.pem', 'roster.json', 'request.json'));
  const settled = run('inspect', 'other.json', 'request.json', 'receipt.json');
  assert.equal(settled.view.handoffs[0].resolution.action, 'supervise');
  assert.equal(exchange('helper').revision, 1);
  const summary = run('check-in', 'address.json', 'request.json', 'receipt.json');
  assert.equal(summary.paused, false);
  assert.deepEqual(summary.held, []);
  assert.equal(summary.budget, null);
  exchange('helper', 1, 'relay', '*', 'Coordinate the release');
  assert.throws(() => run('check-in', 'address.json', 'request.json', 'receipt.json'), /refused/);
  run(...hub); // Simulate a lost reply and a restarted receiver.
  const received = exchange('parent');
  assert.deepEqual(received.repositories, setup.repositories);
  assert.equal(received.instructions.length, 1);
  assert.deepEqual(received.instructions[0].relay.args, ['*', 'Coordinate the release']);
  exchange('parent', 2, 'ack', '2');
  exchange('parent', 3, 'ask', '2', 'Which release?');
  assert.deepEqual(exchange('helper').unanswered, [4]);
  const packet = ['address.json', 'request.json', 'receipt.json'];
  const proposal = run('preview-transfer', ...packet);
  assert.equal(proposal.from, 'parent');
  assert.equal(proposal.to, 'helper');
  assert.equal(exchange('helper').owner, 'parent'); // cancellation leaves no trace
  const fresh = run('preview-transfer', ...packet);
  assert.throws(() => run('confirm-transfer', ...packet, 'helper.pem', proposal.digest), /refused/);
  const confirmed = run('confirm-transfer', ...packet, 'helper.pem', fresh.digest);
  write('request.json', confirmed);
  assert.throws(() => run(...hub), /refused/); // ordinary enrolment alone is insufficient
  write('roster.json', { ...setup, conversationalSuccessors: ['helper'] });
  run(...hub);
  write('receipt.json', run(...hub));
  const result = run('inspect', ...packet);
  assert.equal(result.replay, true);
  assert.equal(result.view.owner, 'helper');
  assert.equal(result.view.generation, 2);
  assert.deepEqual(result.view.unanswered, [4]);
  assert.equal(result.view.pending[0].needsAck, true);
  assert.throws(() => exchange('parent', 5, 'relay', '*', 'old writer'), /refused/);
  exchange('helper');
  write('roster.json', { ...setup, members: { parent: members.parent } });
  assert.throws(() => run(...hub), /refused/);
});

test('portable clients contend for one pinned assignment and recover without a second pickup', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'owner-slot-'));
  t.after(() => rmSync(cwd, { recursive: true }));
  const outfile = process.env.LEDGER_OWNER_BUNDLE ?? join(cwd, 'owner.mjs');
  if (!process.env.LEDGER_OWNER_BUNDLE) buildSync({ entryPoints: [join(import.meta.dirname, 'portable.ts')], outfile, bundle: true, platform: 'node', format: 'esm' });
  const write = (file: string, value: unknown) => writeFileSync(join(cwd, file), JSON.stringify(value));
  function run(...args: string[]) {
    const result = spawnSync(process.execPath, [outfile, ...args], { cwd, env: {}, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  const repo = 'org/repo';
  const members = Object.fromEntries(['parent', 'next', 'worker', 'operator'].map(a => [a, run('key', a).publicKey]));
  run('key', 'hub');
  const setup = { root: 'release', owner: 'parent', repositories: [repo], members, conversationalSuccessors: ['next'] };
  write('roster', setup);
  const address = run('init', 'tree', 'hub', 'roster');
  write('address', address);
  const receive = ['receive', 'tree', 'hub', 'roster'];
  function packet(name: string, actor: string, edit?: unknown) {
    if (edit) write('edit', edit);
    const p = run('request', 'address', actor, actor, ...(edit ? ['edit'] : []));
    write(name, p);
    return p;
  }
  const sha = (body: string) => createHash('sha256').update(body).digest('hex');
  const grant = { revision: 1, generation: 1, action: 'mandate', args: ['1', 'a', repo, 'b', repo] };
  const approved = packet('grant', 'operator', grant);
  assert.throws(() => run(...receive, 'grant'), /refused/);
  write('roster', { ...setup, confirmedMandateRequest: sha(approved.body) });
  packet('changed', 'operator', { ...grant, args: ['2', ...grant.args.slice(1)] });
  assert.throws(() => run(...receive, 'changed'), /refused/);
  run(...receive, 'grant');

  const db = new DatabaseSync(join(cwd, 'journal'));
  t.after(() => db.close());
  const witness = new FixtureWitness(join(cwd, 'witness'));
  const journal = ExecutionJournal.create(db, witness);
  const registry = SubscriptionRegistry.create(db);
  const binding = { machine: 'host', instance: 'test', subscription: 'only', provider: 'test' };
  registry.register({ id: 'only', provider: 'test', slots: 1 });
  registry.bind(binding);
  registry.report({ ...binding, at: 100, remaining: 80 }, 100);
  const ready = () => ({ kind: 'ready' as const, policyRevision: 'v1', hostLimit: 2, outside: 0, validUntil: Date.now() + 5000 });
  const starts = ['a', 'b'].map(task => ({
    operation: 'op-' + task, caller: JSON.stringify([address.incarnation, 1, 'parent']),
    task, repo, host: 'host', installation: 'target', session: 'session-' + task,
    parentRun: null, provider: null, model: null, runtime: null,
  }));
  for (const start of starts)
    journal.register(start, { provider: 'test', model: 'small', runtime: 'approval-required', policyRevision: 'v1' });

  // Race independent journal connections for the final slot before the signed
  // handoff. An unconfirmed concurrent snapshot must be reconciled, never launched.
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const writers = starts.map(start => new Worker(`
    const { parentPort, workerData: { cwd, start, modules, gate } } = require('node:worker_threads');
    const { DatabaseSync } = require('node:sqlite');
    const { ExecutionJournal, FixtureWitness, Unconfirmed } = require(modules + '/execution/journal.ts');
    const { SubscriptionRegistry } = require(modules + '/subscriptions/index.ts');
    const db = new DatabaseSync(cwd + '/journal');
    const journal = ExecutionJournal.open(db, new FixtureWitness(cwd + '/witness'));
    parentPort.postMessage('ready');
    Atomics.wait(gate, 0, 0);
    try {
      const op = journal.reserve(start, () => ({kind:'ready',policyRevision:'v1',hostLimit:2,outside:0,validUntil:Date.now()+5000}),
        db => new SubscriptionRegistry(db).reserveNew({machine:'host',provider:'test',session:start.session,now:100,maxAgeMs:10}));
      parentPort.postMessage(op.state);
    } catch (e) {
      if (!(e instanceof Unconfirmed) && !/available slots/.test(e.message)) throw e;
      parentPort.postMessage('held');
    } finally { db.close(); }
  `, { eval: true, execArgv: ['--require', 'tsx/cjs'], workerData: { cwd, start, gate, modules: join(import.meta.dirname, '..') } }));
  try {
    await Promise.all(writers.map(w => once(w, 'message')));
    const replies = writers.map(w => once(w, 'message'));
    Atomics.store(gate, 0, 1);
    Atomics.notify(gate, 0);
    assert.deepEqual((await Promise.all(replies)).flat().sort(), ['held', 'queued']);
  } finally { await Promise.all(writers.map(w => w.terminate())); }
  journal.recover();
  const snapshots = starts.map(s => journal.status(s.operation, s.caller));
  const op = snapshots.find(s => s.state === 'queued')!;
  const other = snapshots.find(s => s.state === 'registered')!;
  assert.equal(other.pin, null);
  const { operation, installation, session, task } = op.start;
  const edit = { revision: 2, generation: 1, action: 'intent', operation, args: [task, repo, 'worker', sha(JSON.stringify(op))] };
  const first = packet('one', 'parent', edit);
  assert.throws(() => run(...receive, 'one'), /refused/);
  const reservations = { journal: 'journal', witness: 'witness', workers: { worker: { installation, session } } };
  write('roster', { ...setup, reservations: { ...reservations, workers: { worker: { installation, session: 'other' } } } });
  assert.throws(() => run(...receive, 'one'), /refused/);
  write('roster', { ...setup, reservations });
  packet('forged', 'parent', { ...edit, args: [task, repo, 'worker', 'f'.repeat(64)] });
  assert.throws(() => run(...receive, 'forged'), /refused/);
  packet('wrong', 'parent', { ...edit, args: [other.start.task, ...edit.args.slice(1)] });
  assert.throws(() => run(...receive, 'wrong'), /refused/);
  // Separate clients of the sole owner sign distinct requests for the same operation.
  assert.notEqual(packet('two', 'parent', edit).body, first.body);
  const clients = ['one', 'two'];
  const results = await Promise.all(clients.map(async name => {
    const child = spawn(process.execPath, [outfile, ...receive, name], { cwd, env: {}, stdio: 'ignore' });
    return (await once(child, 'exit'))[0];
  }));
  assert.deepEqual([...results].sort(), [0, 1]);
  const winner = clients[results.indexOf(0)];
  write('retry', run(...receive, winner));
  assert.equal(run('inspect', 'address', winner, 'retry').replay, true);
  assert.equal(journal.pickup(operation, installation, ready).picked, true); // lose pickup receipt
  packet('read', 'next');
  write('reply', run(...receive, 'read'));
  const files = ['address', 'read', 'reply'];
  const { digest } = run('preview-transfer', ...files);
  write('transfer', run('confirm-transfer', ...files, 'next', digest));
  write('receipt', run(...receive, 'transfer'));
  const { view } = run('inspect', 'address', 'transfer', 'receipt');
  assert.equal(view.owner, 'next');
  assert.deepEqual(view.mandate.used, [task]);
  assert.deepEqual(view.handoffs.map((h: Handoff) => [h.intent.operation, h.resolution]), [[operation, undefined]]);
  assert.throws(() => run(...receive, winner), /refused/);
  assert.throws(() => journal.reserve(other.start, ready, connection => new SubscriptionRegistry(connection).reserveNew({
    machine: 'host', provider: 'test', session: other.start.session!, now: 100, maxAgeMs: 10 })), /available slots/);
  assert.equal(journal.status(other.start.operation, other.start.caller).state, 'registered');
  assert.equal(registry.isPinned(op.pin!), true);
  const retry = ExecutionJournal.open(db, witness).pickup(operation, installation, ready);
  assert.equal(retry.picked, false);
  assert.equal(retry.op.state, 'uncertain');
});
