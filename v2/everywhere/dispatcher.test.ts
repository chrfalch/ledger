import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test, { type TestContext } from 'node:test';
import { PlanningStore } from '../core/planning.js';
import { startFixtureServer } from '../server/server.js';
import { addRepository, createDispatcher, localRecords, offer, readConfig, saveConfig, type LocalRecord } from './dispatcher.mjs';
import { dispatchJob, machine } from './machine.mjs';
import { recordingAdapter } from './record-adapter.mjs';

// LLP 0023 qualification for the dispatcher on its machine, with the
// recording adapter only: Duplicates (two processes), In flight, Interrupted
// and Upgrades, the launchd job, and that no request carries a path. Child
// processes share one machine directory and one key; nothing real is
// installed and no agent is started.
// @ref LLP 0023#qualification

const minute = 60_000, hour = 60 * minute, day = 24 * hour;
const choice = { installation: 'mac', repository: 'owner/repo', base: 'main', adapter: 'record', provider: 'record', model: 'record', mode: 'record' };
let ids = 0;
const newId = (prefix: string) => prefix + '-' + String(++ids).padStart(16, '0');
const dispatcherFile = pathToFileURL(join(import.meta.dirname, 'dispatcher.mjs')).href;

const signer = async (dir: string, name: string) => {
  const key = createPrivateKey(readFileSync(join(dir, name)));
  const open = createPublicKey(key);
  return { keyId: createHash('sha256').update(open.export({ type: 'spki', format: 'der' })).digest('hex'),
    publicKey: String(open.export({ type: 'spki', format: 'pem' })), signature: (body: string) => sign(null, Buffer.from(body), key).toString('base64') };
};

type Gate = { reached: Promise<void>; open: () => void; wait: () => Promise<void> };
function gate(): Gate {
  let reach!: () => void, open!: () => void;
  const reached = new Promise<void>(done => { reach = done; });
  const opened = new Promise<void>(done => { open = done; });
  return { reached, open, wait: () => { reach(); return opened; } };
}

async function world(t: TestContext, { mockDate = true } = {}) {
  if (mockDate) t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-25T12:00:00Z') });
  // Short, so the lock sockets fit in a Unix socket path.
  const dir = mkdtempSync(join(tmpdir(), 'ld-'));
  const store = PlanningStore.create(join(dir, 'planning.sqlite'));
  const grantFile = join(dir, 'planning-grants.json');
  // No replacement for check 4: the recorded offers decide.
  const { server, url } = await startFixtureServer(store, dir, 0, undefined, undefined, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, grantFile);
  t.after(() => new Promise<void>(done => { server.close(() => { store.close(); rmSync(dir, { recursive: true, force: true }); done(); });
    server.closeAllConnections(); }));
  store.apply({ action: 'create-space', operation: 'space-s', spaceId: 's', title: 's' });
  for (const id of ['a', 'b']) {
    store.apply({ action: 'create', operation: 'c-' + id, id, kind: 'task', title: 'Task ' + id });
    store.apply({ action: 'add-placement', operation: 'p-' + id, spaceId: 's', itemId: id, revision: 0 });
  }
  const root = join(dir, 'm');
  mkdirSync(root);
  const checkout = join(dir, 'checkout');
  mkdirSync(checkout);
  execFileSync('git', ['init', '-q', checkout]);
  writeFileSync(join(root, 'dispatch-key.pem'), generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const { keyId, publicKey } = await signer(root, 'dispatch-key.pem');
  writeFileSync(grantFile, JSON.stringify({ [keyId]: { publicKey, access: 'dispatch', installation: 'mac', expiresAt: Date.now() + 30 * day } }));
  saveConfig(root, { installation: 'mac' });
  addRepository(root, 'owner/repo', checkout);
  const requests: string[] = [];
  const fetcher = (input: string, init: RequestInit) => { requests.push(String(init.body)); return fetch(input, init); };
  const make = (deps: Record<string, unknown> = {}) => createDispatcher({ root, origin: url, signer }, { fetch: fetcher, ...deps });
  const recorded = () => recordingAdapter(join(root, 'dispatch', 'recording.jsonl')).calls();
  const start = (task = 'a', choose: Partial<typeof choice> = {}) => {
    const sheet = store.openStartSheet('s', task, newId('sheet'));
    store.dispatchStart({ space: 's', task, action: sheet.action, sheet: sheet.prompt.sheet, prompt: sheet.prompt.revision,
      press: newId('press'), choice: { ...choice, ...choose }, confirmations: [], by: 'operator' });
    return sheet.action;
  };
  const attempt = (action: string, number = 1) => store.startActions({}).find(a => a.id === action)!.attempts.find(a => a.number === number)!;
  const operator = async (body: object, task = 'a') => {
    const response = await fetch(url + '/api/spaces/s/items/' + task + '/start', { method: 'POST', body: JSON.stringify(body),
      headers: { origin: url, 'content-type': 'application/json', 'x-ledger-fixture': '1' } });
    return { status: response.status, body: await response.json() };
  };
  // Runs the dispatcher in another process, sharing this machine's directory.
  const child = (options: { crash?: boolean; hold?: number }) => {
    const script = join(dir, 'child.mjs');
    writeFileSync(script, `
      import { createDispatcher } from ${JSON.stringify(dispatcherFile)};
      import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
      import { readFileSync } from 'node:fs';
      import { join } from 'node:path';
      const { root, origin, crash, hold } = JSON.parse(process.env.LEDGER_CHILD);
      const signer = async (dir, name) => {
        const key = createPrivateKey(readFileSync(join(dir, name)));
        const open = createPublicKey(key);
        return { keyId: createHash('sha256').update(open.export({ type: 'spki', format: 'der' })).digest('hex'),
          signature: body => sign(null, Buffer.from(body), key).toString('base64') };
      };
      const hooks = {
        afterRecord: crash ? () => process.kill(process.pid, 'SIGKILL') : undefined,
        beforeCall: hold ? () => new Promise(done => setTimeout(done, hold)) : undefined,
      };
      const d = createDispatcher({ root, origin, signer }, { hooks });
      // Two processes share a key, so one may be refused for its sentAt.
      for (let i = 0; i < 100; i++) { if ((await d.cycle()).polled) break; await new Promise(done => setTimeout(done, 10)); }
      await d.idle();
    `);
    const proc = spawn(process.execPath, [script], { env: { ...process.env, LEDGER_CHILD: JSON.stringify({ root, origin: url, ...options }) },
      stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', chunk => { stderr += chunk; });
    return new Promise<{ code: number | null; signal: string | null; stderr: string }>(done =>
      proc.on('exit', (code, signal) => done({ code, signal, stderr })));
  };
  const tick = (ms: number) => t.mock.timers.tick(ms);
  return { store, url, root, dir, checkout, grantFile, requests, make, recorded, start, attempt, operator, child, tick };
}

test('Check 4: Start is offered only for a machine whose dispatcher polled in the last 2 minutes and offers the choice', async t => {
  const w = await world(t);
  assert.throws(() => w.start(), /no longer offers/);
  const d = w.make();
  assert.equal((await d.cycle()).polled, true);
  const [online] = w.store.dispatchers();
  assert.deepEqual(online.offer.repositories, [{ repository: 'owner/repo', adapters: [{ adapter: 'record',
    providers: [{ provider: 'record', models: ['record'], modes: [{ mode: 'record', allows: 'Records the call on this machine and starts nothing.' }] }] }] }]);
  assert.equal(online.offer.inFlight, false);
  for (const wrong of [{ mode: 'wide' }, { model: 'other' }, { provider: 'other' }, { adapter: 't3' }, { repository: 'owner/other' }, { installation: 'elsewhere' }])
    assert.throws(() => w.start('a', wrong), /no longer offers/);
  w.tick(2 * minute + 1);
  assert.throws(() => w.start(), /no longer offers/);
  await d.cycle();
  const action = w.start();
  assert.equal(w.attempt(action).state, 'dispatched');
});

test('a claim is recorded, called once, and delivered with the receipt; the branch is ledger/<action>.<attempt>', async t => {
  const w = await world(t);
  const d = w.make();
  await d.cycle();
  const action = w.start();
  await d.cycle();
  await d.idle();
  assert.deepEqual(w.recorded().map(c => [c.key, c.branch]), [[action + '.1', 'ledger/' + action + '.1']]);
  assert.equal(w.attempt(action).state, 'delivered');
  assert.deepEqual(w.attempt(action).receipt, { session: 'record-' + action + '.1', mode: 'record', account: 'record' });
  await d.cycle();
  await d.idle();
  assert.equal(w.recorded().length, 1);
  assert.deepEqual((await localRecords(w.root)).map(r => [r.state, r.result, r.sent]), [['done', 'delivered', true]]);
});

test('a branch that exists fails the attempt with branch exists and calls nothing; an unserved repository fails not served', async t => {
  const w = await world(t);
  const d = w.make();
  await d.cycle();
  const action = w.start();
  const git = (...args: string[]) => execFileSync('git', ['-C', w.checkout, '-c', 'user.name=t', '-c', 'user.email=t@example.org', ...args]);
  git('commit', '-q', '--allow-empty', '-m', 'base');
  git('branch', 'ledger/' + action + '.1');
  await d.cycle();
  await d.idle();
  assert.deepEqual(w.attempt(action).reason, { kind: 'branch exists' });
  // A repository the operator removed after the poll is not served.
  const other = w.start('b');
  saveConfig(w.root, { ...readConfig(w.root), repositories: {} });
  await d.cycle();
  await d.idle();
  assert.deepEqual(w.attempt(other).reason, { kind: 'not served' });
  assert.deepEqual(w.recorded(), []);
});

test('Duplicates: two dispatcher processes on one machine give one local record and one adapter call', async t => {
  const w = await world(t, { mockDate: false });
  await w.make().cycle();
  const action = w.start();
  const [one, two] = await Promise.all([w.child({ hold: 400 }), w.child({ hold: 400 })]);
  assert.deepEqual([one.code, two.code, one.stderr + two.stderr], [0, 0, '']);
  assert.equal(w.recorded().length, 1);
  const records = readdirSync(join(w.root, 'dispatch')).filter(name => /^act-[0-9a-f]{16}\.\d+\.json$/.test(name));
  assert.deepEqual(records, [action + '.1.json']);
  assert.equal(w.attempt(action).state, 'delivered');
  assert.equal(w.attempt(action).events.filter(e => e.kind === 'result').length, 1);
});

test('Interrupted: a dispatcher killed between its record and the call reports interrupted, runs the lookup and launches nothing', async t => {
  const w = await world(t, { mockDate: false });
  await w.make().cycle();
  const action = w.start();
  const killed = await w.child({ crash: true });
  assert.equal(killed.signal, 'SIGKILL');
  assert.deepEqual((await localRecords(w.root)).map(r => [r.id, r.state]), [[action + '.1', 'interrupted']]);
  assert.equal(w.attempt(action).state, 'claimed');
  // The restarted dispatcher: lookup, then unknown with the findings.
  let lookups = 0;
  const adapter = recordingAdapter(join(w.root, 'dispatch', 'recording.jsonl'));
  const watched = { ...adapter, launch: () => assert.fail('launched again'), lookup: (call: { key: string; data: unknown }) => { lookups++; return adapter.lookup(call); } };
  const d = w.make({ adapters: { record: watched } });
  assert.deepEqual(await d.recover(), [{ id: action + '.1', state: 'interrupted' }]);
  assert.equal(lookups, 1);
  const attempt = w.attempt(action);
  assert.equal(attempt.state, 'unknown');
  assert.deepEqual(attempt.events.find(e => e.kind === 'result')!.findings, ['interrupted before a result', 'no recorded call with the key']);
  // Later polls and a repeated claim never call the adapter.
  await d.cycle();
  await d.idle();
  assert.equal((await d.handle({ action, attempt: 1, prompt: '', digest: createHash('sha256').update('').digest('hex') } as never) as { skipped: string }).skipped, 'done');
  assert.deepEqual(w.recorded(), []);
});

test('In flight: a restart reports a held record as in flight and waits; the result comes from the process that holds it', async t => {
  const w = await world(t, { mockDate: false });
  await w.make().cycle();
  const action = w.start();
  const running = w.child({ hold: 1500 });
  const file = join(w.root, 'dispatch', action + '.1.json');
  while (!existsSync(file)) await new Promise(done => setTimeout(done, 10));
  const d = w.make();
  assert.deepEqual(await d.recover(), [{ id: action + '.1', state: 'in flight' }]);
  assert.equal(existsSync(join(w.root, 'dispatch', action + '.1.result.json')), false);
  const status = await machine(['status'], { origin: w.url, space: 's', root: w.root, home: w.dir, env: {}, signer, version: '0.50.0' });
  assert.deepEqual(status.dispatcher.inFlight, [action + '.1']);
  assert.equal((await running).code, 0);
  assert.equal(w.recorded().length, 1);
  assert.equal(w.attempt(action).state, 'delivered');
});

test('In flight: while the adapter call is open Not started is refused, and after the result deadline the attempt resolves to one agent', async t => {
  const w = await world(t);
  const call = gate();
  const d = w.make({ hooks: { beforeCall: call.wait } });
  await d.cycle();
  const action = w.start();
  await d.cycle();
  await call.reached;
  w.tick(5 * minute);
  assert.equal(w.attempt(action).state, 'unknown');
  const notStarted = () => w.operator({ step: 'answer', action, attempt: 1, answer: { kind: 'answered not started', confirmed: true } });
  await w.operator({ step: 'lookup', action, attempt: 1 });
  assert.equal((await d.cycle()).lookups, 1);
  w.tick(1);
  await d.cycle();
  assert.equal(w.attempt(action).lookup?.answer?.inFlight, true);
  assert.deepEqual(w.attempt(action).lookup?.answer?.findings, [{ attempt: 1, findings: ['in flight', 'no recorded call with the key'] }]);
  assert.match((await notStarted()).body.error, /still in flight/);
  assert.equal(JSON.parse(w.requests.at(-1)!).command.offer.inFlight, true);
  call.open();
  await d.idle();
  assert.equal(w.attempt(action).state, 'delivered');
  w.tick(1);
  await d.cycle();
  await d.idle();
  assert.equal(w.recorded().length, 1);
});

test('a poll never opens a finished record, and still sees every open one', async t => {
  const w = await world(t);
  const d = w.make();
  await d.cycle();
  const action = w.start();
  await d.cycle();
  await d.idle();
  const at = (id: string, end: string) => join(w.root, 'dispatch', id + end);
  // Reading a directory throws, so a poll that opens this result fails.
  rmSync(at(action + '.1', '.result.json'));
  mkdirSync(at(action + '.1', '.result.json'));
  w.tick(1);
  assert.equal((await d.cycle()).polled, true);
  rmSync(at(action + '.1', '.result.json'), { recursive: true });

  // Every mix of files, against the records read in full.
  const dir = join(w.root, 'dispatch');
  const listeners: Server[] = [];
  let n = 0;
  for (const result of [null, '{"state":"failed","reason":"adapter"}', '{', '[]'])
    for (const sent of [false, true]) for (const lock of ['none', 'left', 'held']) {
      const id = 'act-' + String(++n).padStart(16, '0') + '.1';
      writeFileSync(at(id, '.json'), '{}');
      if (result !== null) writeFileSync(at(id, '.result.json'), result);
      if (sent) writeFileSync(at(id, '.sent'), '{}');
      const path = join(dir, createHash('sha256').update(id).digest('hex').slice(0, 12) + '.sock');
      if (lock === 'left') writeFileSync(path, '');
      if (lock === 'held') listeners.push(await new Promise<Server>(done => { const s = createServer(c => c.end()); s.listen(path, () => done(s)); }));
    }
  try {
    const matters = (records: LocalRecord[]) => records.filter(r => r.state === 'in flight' || (r.state === 'done' && !r.sent));
    const all = await localRecords(w.root), open = await localRecords(w.root, { open: true });
    assert.equal(all.length, n + 1);
    assert.deepEqual(matters(open), matters(all));
    assert.deepEqual([...new Set(matters(all).map(r => r.state))].sort(), ['done', 'in flight']);
    assert.ok(open.length < all.length);
  } finally { await Promise.all(listeners.map(s => new Promise(done => s.close(done)))); }
});

test('Upgrades: a new installed client stops claiming, waits for the adapter call, then exits', async t => {
  const w = await world(t);
  const releases = join(w.dir, 'releases');
  mkdirSync(join(releases, 'one'), { recursive: true });
  mkdirSync(join(releases, 'two'));
  symlinkSync(join(releases, 'one'), join(w.root, 'current'));
  const call = gate();
  const d = w.make({ hooks: { beforeCall: call.wait }, sleep: () => new Promise(done => setTimeout(done, 5)) });
  await d.cycle();
  const action = w.start();
  let exited: unknown;
  const running = d.run().then(value => { exited = value; });
  await call.reached;
  rmSync(join(w.root, 'current'));
  symlinkSync(join(releases, 'two'), join(w.root, 'current'));
  await new Promise(done => setTimeout(done, 50));
  const polls = () => w.requests.filter(body => JSON.parse(body).command.verb === 'poll').length;
  const before = polls();
  await new Promise(done => setTimeout(done, 50));
  assert.equal(exited, undefined);
  assert.equal(d.draining, true);
  assert.equal(polls(), before);
  assert.deepEqual((await d.cycle()).reason, 'draining');
  call.open();
  await running;
  assert.deepEqual(exited, { exited: 'upgrade', recovered: [] });
  assert.equal(w.attempt(action).state, 'delivered');
  assert.equal(w.recorded().length, 1);
});

test('Upgrades: launchd stopping the job also waits for the adapter call', async t => {
  const w = await world(t);
  const call = gate();
  const d = w.make({ hooks: { beforeCall: call.wait }, upgraded: () => false, sleep: () => new Promise(done => setTimeout(done, 5)) });
  await d.cycle();
  const action = w.start();
  const running = d.run();
  await call.reached;
  d.stop();
  let done = false;
  void running.then(() => { done = true; });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(done, false);
  call.open();
  assert.deepEqual(await running, { exited: 'stopped', recovered: [] });
  assert.equal(w.attempt(action).state, 'delivered');
});

test('Privacy: no request carries a path, even when the adapter or the lookup names one', async t => {
  const w = await world(t);
  const adapter = recordingAdapter(join(w.root, 'dispatch', 'recording.jsonl'));
  const failing = { ...adapter, launch: async () => { throw Error(`spawn failed in ${w.checkout}/sub and ~/x`); },
    lookup: async () => ({ found: false, findings: ['looked in ' + w.root] }) };
  const call = gate();
  let block = false;
  const d = w.make({ adapters: { record: failing }, hooks: { beforeCall: () => block ? call.wait() : undefined } });
  await d.cycle();
  const first = w.start();
  await d.cycle();
  await d.idle();
  assert.deepEqual(w.attempt(first).reason, { kind: 'adapter', message: 'spawn failed in [path] and [path]' });
  block = true;
  const second = w.start('b');
  await d.cycle();
  await call.reached;
  w.tick(5 * minute);
  assert.equal((await w.operator({ step: 'lookup', action: second, attempt: 1 }, 'b')).status, 200);
  await d.cycle();
  w.tick(1);
  await d.cycle();
  assert.deepEqual(w.attempt(second).lookup?.answer?.findings, [{ attempt: 1, findings: ['in flight', 'looked in [path]'] }]);
  call.open();
  await d.idle();
  assert.ok(w.requests.length > 4);
  for (const body of w.requests) {
    for (const path of [w.dir, w.root, w.checkout, tmpdir(), '/Users/', '~/']) assert.ok(!body.includes(path), body);
    assert.doesNotMatch(body, /"\/|\[path\]\/|=\//);
  }
  assert.deepEqual(offer({ repositories: { 'owner/repo': { path: w.checkout, adapters: ['record'] } } }, { record: adapter }, false)
    .repositories.map(r => Object.keys(r)), [['repository', 'adapters']]);
});

test('machine dispatch add keeps the path on the machine and checks it', async t => {
  const w = await world(t);
  const context = { origin: w.url, space: 's', root: w.root, home: w.dir, env: {}, signer, version: '0.50.0' };
  await assert.rejects(machine(['dispatch', 'add', 'owner', w.checkout], context), /owner\/name/);
  await assert.rejects(machine(['dispatch', 'add', 'owner/x', 'relative'], context), /absolute path of a checkout/);
  await assert.rejects(machine(['dispatch', 'add', 'owner/x', w.dir + '/missing'], context), /absolute path of a checkout/);
  await assert.rejects(machine(['dispatch', 'add', 'owner/x', w.checkout, '--adapter', 'codex'], context), /Expected adapter record or cli or t3/);
  assert.deepEqual(await machine(['dispatch', 'add', 'owner/y', w.checkout, '--adapter', 'cli'], context), { repository: 'owner/y', adapters: ['cli'] });
  assert.deepEqual(await machine(['dispatch', 'add', 'owner/y', w.checkout, '--adapter', 'cli', '--adapter', 't3'], context),
    { repository: 'owner/y', adapters: ['cli', 't3'] });
  assert.deepEqual(readConfig(w.root).repositories?.['owner/y']?.adapters, ['cli', 't3']);
  assert.deepEqual(await machine(['dispatch', 'add', 'owner/y', w.checkout, '--adapter', 't3'], context), { repository: 'owner/y', adapters: ['t3'] },
    'each add sets the whole list');
  await assert.rejects(machine(['dispatch', 'add', 'owner/y', w.checkout, '--adapter', 'cli', '--adapter', 'cli'], context), /once/);
  await assert.rejects(machine(['dispatch', 'add', 'owner/y', w.checkout, '--adapter', 'cli', '--adapter'], context), /Expected machine dispatch/);
  await assert.rejects(machine(['dispatch', 'add', 'owner/y', w.checkout, '--adapter', 'cli', 't3'], context), /Expected machine dispatch/);
  await assert.rejects(machine(['dispatch', 'add', 'owner/y', w.checkout, '--adapter', 'cli', '--adapter', 'codex'], context), /Expected adapter record or cli or t3/);
  await assert.rejects(machine(['dispatch', 'add', 'owner/y', w.checkout, '--adapter', '--adapter'], context), /Expected adapter/);
  await assert.rejects(machine(['dispatch', 'add', 'owner/y', '--adapter', 'cli'], context), /Expected machine dispatch/);
  assert.deepEqual(readConfig(w.root).repositories?.['owner/y']?.adapters, ['t3']);
  assert.deepEqual(await machine(['dispatch', 'forget', 'owner/y'], context), { forgotten: true });
  assert.deepEqual(await machine(['dispatch', 'add', 'Owner/X', w.checkout], context), { repository: 'owner/x', adapters: ['record'] });
  assert.deepEqual(Object.keys(readConfig(w.root).repositories ?? {}).sort(), ['owner/repo', 'owner/x']);
  assert.deepEqual(await machine(['dispatch', 'forget', 'owner/x'], context), { forgotten: true });
  await assert.rejects(machine(['dispatch', 'start'], context), /Expected machine dispatch/);
});

test('install --dispatch and remove use only the job, the key, the grant entry and a fake launchctl', async t => {
  const home = mkdtempSync(join(tmpdir(), 'ld-home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, 'ledger');
  mkdirSync(root);
  let now = Date.parse('2026-12-25T12:00:00Z');
  const calls: string[][] = [];
  const context = { origin: 'https://canvas.example.ts.net', space: 's', root, home, env: { SHELL: '/bin/zsh' }, signer, version: '0.50.0', now: () => now,
    control: async (args: string[]) => { calls.push(args); return true; } };
  await assert.rejects(machine(['install', '--dispatch', '--days', '0'], context), /--days N/);
  await assert.rejects(machine(['install', '--dispatch', '--space', '../x'], context), /--space SPACE/);
  const done = await machine(['install', '--dispatch', '--space', 'ledger', '--days', '30'], context);
  assert.equal(done.installed, join(home, 'Library/LaunchAgents/local.ledger-v2.dispatch.plist'));
  assert.equal(statSync(done.key).mode & 0o777, 0o600);
  assert.match(done.installation, /^mac-[0-9a-f]{12}$/);
  assert.deepEqual(done.grant, { [done.keyId]: { publicKey: done.publicKey, access: 'dispatch', installation: done.installation,
    expiresAt: now + 30 * day, spaceId: 'ledger' } });
  assert.deepEqual(calls.map(args => [args[0], args.at(-1)!.replace(/^gui\/\d+\//, '')]),
    [['bootout', 'local.ledger-v2.dispatch'], ['bootstrap', done.installed]]);
  // Renewing keeps the key and installation and prints a new entry for all spaces.
  now += 20 * day;
  const status = await machine(['status'], context);
  assert.match(status.dispatcher.warning, /^The dispatch grant expires on 2027-01-24\. Run machine install --dispatch/);
  const renewed = await machine(['install', '--dispatch'], context);
  assert.equal(renewed.keyId, done.keyId);
  assert.equal(renewed.installation, done.installation);
  assert.deepEqual(Object.keys(renewed.grant[renewed.keyId]).sort(), ['access', 'expiresAt', 'installation', 'publicKey']);
  assert.equal((await machine(['status'], context)).dispatcher.warning, undefined);
  now += 75 * day;
  assert.equal((await machine(['status'], context)).dispatcher.warning, undefined);
  now += 1 * day;
  assert.match((await machine(['status'], context)).dispatcher.warning, /^The dispatch grant expires on/);
  now += 14 * day;
  assert.match((await machine(['status'], context)).dispatcher.warning, /^The dispatch grant expired on/);
  // Remove stops both jobs and keeps the local attempt records.
  mkdirSync(join(root, 'dispatch'));
  writeFileSync(join(root, 'dispatch', 'act-0000000000000000.1.json'), '{}');
  assert.equal((await machine(['remove'], context)).removed, true);
  assert.deepEqual(calls.slice(-2).map(args => args.at(-1)!.replace(/^gui\/\d+\//, '')), ['local.ledger-v2.machine', 'local.ledger-v2.dispatch']);
  for (const path of [done.key, done.installed, join(root, 'dispatch.json')]) assert.equal(existsSync(path), false);
  assert.equal(existsSync(join(root, 'dispatch', 'act-0000000000000000.1.json')), true);
  assert.equal((await machine(['status'], context)).dispatcher, undefined);
  await assert.rejects(machine(['dispatch', 'run'], context), /no dispatch key/);
});

test('the dispatcher job stays alive and leaves the agents it started running when it exits', () => {
  const plist = dispatchJob('/Users/a&b', '/bin/zsh; rm');
  assert.match(plist, /<string>\/bin\/zsh<\/string><string>-lc<\/string><string>exec &quot;\$HOME\/\.local\/bin\/ledger-v2&quot; machine dispatch run<\/string>/);
  assert.match(plist, /\/Users\/a&amp;b/);
  if (process.platform !== 'darwin') return;
  const dir = mkdtempSync(join(tmpdir(), 'ld-plist-'));
  try {
    writeFileSync(join(dir, 'job.plist'), plist);
    const parsed = JSON.parse(spawnSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', join(dir, 'job.plist')], { encoding: 'utf8' }).stdout);
    assert.equal(parsed.Label, 'local.ledger-v2.dispatch');
    assert.equal(parsed.KeepAlive, true);
    // launchd kills the job's process group on exit unless this is set.
    assert.equal(parsed.AbandonProcessGroup, true);
    assert.equal(parsed.RunAtLoad, true);
    assert.deepEqual(parsed.ProgramArguments, ['/bin/zsh', '-lc', 'exec "$HOME/.local/bin/ledger-v2" machine dispatch run']);
    assert.equal(parsed.StartInterval, undefined);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the recording adapter cannot start a process', () => {
  const source = readFileSync(join(import.meta.dirname, 'record-adapter.mjs'), 'utf8');
  assert.deepEqual([...source.matchAll(/from '([^']+)'/g)].map(m => m[1]), ['node:fs']);
  assert.doesNotMatch(source, /import\(|require\(|child_process|worker_threads|cluster|process\./);
});

test('The dispatcher keeps running while it is idle, and exits soon after launchd stops it', async t => {
  // Short, so the lock sockets fit in a Unix socket path.
  const dir = mkdtempSync(join(tmpdir(), 'ld-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(dir, 'idle.mjs');
  // The default sleep, a host that answers each poll with no work, and a
  // top-level await as in the launchd job.
  writeFileSync(script, `
    import { createDispatcher } from ${JSON.stringify(dispatcherFile)};
    const root = ${JSON.stringify(join(dir, 'm'))};
    const signer = async () => ({ keyId: 'k', signature: () => 's' });
    // Says when it was polled, so the test knows the SIGTERM handler is in place.
    const fetch = async () => { process.stderr.write('polled\\n'); return new Response('{}', { status: 200 }); };
    const d = createDispatcher({ root, origin: 'http://127.0.0.1:1', signer }, { fetch, adapters: {} });
    process.once('SIGTERM', () => d.stop());
    const result = await d.run();
    process.stdout.write(JSON.stringify(result));
  `);
  const proc = spawn(process.execPath, [script], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  proc.stdout.on('data', chunk => { stdout += chunk; });
  proc.stderr.on('data', chunk => { stderr += chunk; });
  const polled = new Promise<void>(done => proc.stderr.on('data', () => { if (stderr.includes('polled')) done(); }));
  // 'close', not 'exit': stdout is read only after it has ended.
  const exited = new Promise<number | null>(done => proc.on('close', code => done(code)));
  t.after(() => { proc.kill('SIGKILL'); });
  await Promise.race([polled, exited]);
  // On main the process ends right after its first poll.
  await new Promise(done => setTimeout(done, 300));
  assert.equal(proc.exitCode, null, 'exited while idle: ' + stderr);
  const stoppedAt = Date.now();
  proc.kill('SIGTERM');
  assert.equal(await exited, 0, stderr);
  assert.ok(Date.now() - stoppedAt < 5000, 'waited for the poll interval after the stop');
  assert.deepEqual(JSON.parse(stdout), { exited: 'stopped', recovered: [] });
});
