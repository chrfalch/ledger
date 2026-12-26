import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { PlanningStore } from '../core/planning.js';
import type { Claim, LookupRequest, Poll } from '../core/dispatch.js';
import { startFixtureServer } from './server.js';
import { offer } from '../everywhere/dispatcher.mjs';
import { cliModels, cliModes } from '../everywhere/cli-adapter.mjs';
import { t3Modes } from '../everywhere/t3-adapter.mjs';

// LLP 0023 qualification for the signed dispatcher routes: Signatures, Clock,
// Deadlines, In flight, Resolving unknown, Deadline events and the claim items
// under Duplicates. A recording dispatcher signs real requests and never
// starts a process.
// @ref LLP 0023#qualification

const minute = 60_000, hour = 60 * minute;
const choice = { installation: 'mac', repository: 'owner/repo', base: 'main', adapter: 'record', provider: 'p', model: 'm', mode: 'narrow' };
const receipt = { thread: 'thread-1', mode: 'narrow', account: 'work' };
let ids = 0;
const newId = (prefix: string) => prefix + '-' + String(++ids).padStart(16, '0');

type Key = { keyId: string; publicKey: string; privateKey: KeyObject };
function key(): Key {
  const pair = generateKeyPairSync('ed25519');
  return { keyId: createHash('sha256').update(pair.publicKey.export({ type: 'spki', format: 'der' })).digest('hex'),
    publicKey: String(pair.publicKey.export({ type: 'spki', format: 'pem' })), privateKey: pair.privateKey };
}

async function world(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-25T12:00:00Z') });
  const dir = mkdtempSync(join(tmpdir(), 'ledger-dispatcher-'));
  const store = PlanningStore.create(join(dir, 'planning.sqlite'));
  const grantFile = join(dir, 'planning-grants.json');
  writeFileSync(grantFile, '{}');
  const { server, url } = await startFixtureServer(store, dir, 0, undefined, undefined, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, grantFile, undefined, () => true);
  t.after(() => new Promise<void>(done => { server.close(() => { store.close(); rmSync(dir, { recursive: true, force: true }); done(); });
    server.closeAllConnections(); }));
  for (const space of ['s', 't']) store.apply({ action: 'create-space', operation: 'space-' + space, spaceId: space, title: space });
  const add = (space: string, id: string) => {
    store.apply({ action: 'create', operation: 'c-' + id, id, kind: 'task', title: 'Task ' + id });
    store.apply({ action: 'add-placement', operation: 'p-' + id, spaceId: space, itemId: id, revision: 0 });
  };
  add('s', 'a'); add('t', 'b');
  const space = (task: string) => task === 'a' ? 's' : 't';
  // The operator's press, through the store: the browser route has its own tests.
  const start = (task = 'a', installation = 'mac') => {
    const sheet = store.openStartSheet(space(task), task, newId('sheet'));
    store.dispatchStart({ space: space(task), task, action: sheet.action, sheet: sheet.prompt.sheet, prompt: sheet.prompt.revision,
      press: newId('press'), choice: { ...choice, installation }, confirmations: [], by: 'operator' }, () => true);
    return sheet.action;
  };
  const attempt = (action: string, number = 1) =>
    store.startActions({}).find(a => a.id === action)!.attempts.find(a => a.number === number)!;
  const grants: Record<string, object> = {};
  const grant = (k: Key, entry: object) => {
    grants[k.keyId] = { publicKey: k.publicKey, expiresAt: Date.now() + hour, ...entry };
    writeFileSync(grantFile, JSON.stringify(grants));
  };
  const revoke = (k: Key) => { delete grants[k.keyId]; writeFileSync(grantFile, JSON.stringify(grants)); };
  const post = async (path: string, body: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(url + path, { method: 'POST', body: JSON.stringify(body),
      headers: { origin: url, 'content-type': 'application/json', 'x-ledger-fixture': '1', ...headers } });
    return { status: response.status, body: await response.json() };
  };
  const operator = (task: string, body: object) => post(`/api/spaces/${space(task)}/items/${task}/start`, body);
  const tick = (ms: number) => t.mock.timers.tick(ms);
  return { store, url, start, attempt, grant, revoke, post, operator, tick };
}

type World = Awaited<ReturnType<typeof world>>;
type Local = { claim: Claim; result?: string };

// The recording dispatcher. Its local records are exclusive by action and
// attempt, so processes that share them call the adapter once per attempt.
function dispatcher(w: World, k: Key, options: { records?: Map<string, Local>; clock?: number; signer?: Key } = {}) {
  const records = options.records ?? new Map<string, Local>();
  const calls: Claim[] = [];
  let last = 0;
  const send = async (command: object, sentAt?: number) => {
    const at = sentAt ?? Math.max(Date.now() + (options.clock ?? 0), last + 1);
    last = Math.max(last, at);
    const full = { action: 'dispatch', ...command, sentAt: at };
    const signature = sign(null, Buffer.from(JSON.stringify(['ledger-dispatch-v1', w.url, full])), (options.signer ?? k).privateKey).toString('base64');
    return w.post('/api/dispatch', { command: full }, { 'x-ledger-key': k.keyId, 'x-ledger-signature': signature });
  };
  const poll = (lookups?: unknown[], sentAt?: number) => send({ verb: 'poll', ...(lookups && { lookups }) }, sentAt);
  const result = (action: string, attempt: number, body: object) => send({ verb: 'result', result: { action, attempt, ...body } });
  // Poll, record each new claim, and call the adapter once for it.
  const run = async (options: { deliver?: boolean; lookups?: unknown[] } = {}) => {
    const reply = await poll(options.lookups);
    if (reply.status !== 200) return reply;
    for (const claim of (reply.body as Poll).claims) {
      assert.equal(createHash('sha256').update(claim.prompt).digest('hex'), claim.digest);
      const id = claim.action + '.' + claim.attempt;
      if (records.has(id)) continue;
      records.set(id, { claim });
      calls.push(claim);
      if (options.deliver !== false) {
        const sent = await result(claim.action, claim.attempt, { state: 'delivered', receipt });
        assert.equal(sent.status, 200);
        records.get(id)!.result = 'delivered';
      }
    }
    return reply;
  };
  return { send, poll, result, run, calls, records };
}

test('Signatures: keys without a dispatch grant with an installation, expired, revoked or forged are refused', async t => {
  const w = await world(t);
  const action = w.start();
  const k = key();
  const d = dispatcher(w, k);
  const refused = async () => {
    const reply = await d.run();
    assert.equal(reply.status, 403);
    assert.deepEqual(d.calls, []);
  };
  await refused();
  for (const entry of [{ access: 'machine-report', installation: 'mac' }, { access: 'all-spaces' }, { spaceId: 's' },
    { access: 'dispatch' }, { access: 'dispatch', installation: '' }, { access: 'dispatch', installation: '../mac' },
    { access: 'dispatch', installation: 'mac', expiresAt: Date.now() - 1 }]) {
    w.grant(k, entry);
    await refused();
  }
  w.grant(k, { access: 'dispatch', installation: 'mac' });
  const forged = dispatcher(w, k, { signer: key() });
  assert.equal((await forged.run()).status, 403);
  assert.deepEqual(forged.calls, []);
  // A changed command under the same signature fails too.
  const command = { action: 'dispatch', verb: 'poll', sentAt: Date.now() };
  const signature = sign(null, Buffer.from(JSON.stringify(['ledger-dispatch-v1', w.url, command])), k.privateKey).toString('base64');
  assert.equal((await w.post('/api/dispatch', { command: { ...command, sentAt: command.sentAt + 1 } },
    { 'x-ledger-key': k.keyId, 'x-ledger-signature': signature })).status, 403);
  assert.equal((await w.post('/api/dispatch', { command }, { 'x-ledger-key': k.keyId, 'x-ledger-signature':
    sign(null, Buffer.from(JSON.stringify(['ledger-planning-v1', w.url, command])), k.privateKey).toString('base64') })).status, 403);
  w.revoke(k);
  await refused();
  assert.equal(w.attempt(action).state, 'dispatched');
});

test('Signatures: a dispatch key never plans, and a machine-report grant names its installation', async t => {
  const w = await world(t);
  const k = key();
  w.grant(k, { access: 'dispatch', installation: 'mac', spaceId: 's' });
  const command = { action: 'apply-proposal', spaceId: 's' };
  const signature = sign(null, Buffer.from(JSON.stringify(['ledger-planning-v1', w.url, command])), k.privateKey).toString('base64');
  assert.equal((await w.post('/api/spaces/s/proposals', { command }, { 'x-ledger-key': k.keyId, 'x-ledger-signature': signature })).status, 403);
  const report = key();
  w.grant(report, { access: 'machine-report', name: 'Desk', installation: 'mac' });
  const view = await (await fetch(w.url + '/api/machines')).json() as { machines: { name: string; installation?: string }[] };
  assert.deepEqual(view.machines.map(m => [m.name, m.installation]), [['Desk', 'mac']]);
});

test('Signatures: a result from another installation than the claiming one is refused', async t => {
  const w = await world(t);
  const action = w.start();
  const mine = key(), theirs = key();
  w.grant(mine, { access: 'dispatch', installation: 'mac' });
  w.grant(theirs, { access: 'dispatch', installation: 'other' });
  await dispatcher(w, mine).run({ deliver: false });
  const other = dispatcher(w, theirs);
  const reply = await other.result(action, 1, { state: 'delivered', receipt });
  assert.deepEqual(reply, { status: 403, body: { error: 'Another installation claimed this attempt' } });
  assert.equal(w.attempt(action).state, 'claimed');
});

test('Clock: a dispatcher off by more than 2 minutes, or repeating its sentAt, is refused with the clock reason and launches nothing', async t => {
  const w = await world(t);
  const action = w.start();
  const k = key();
  w.grant(k, { access: 'dispatch', installation: 'mac' });
  for (const clock of [2 * minute + 1, -2 * minute - 1]) {
    const d = dispatcher(w, k, { clock });
    const reply = await d.run();
    assert.equal(reply.status, 409);
    assert.equal(reply.body.reason, 'clock');
    assert.match(reply.body.error, /^Machine clock differs from the canvas host/);
    assert.deepEqual(d.calls, []);
  }
  assert.equal(w.attempt(action).state, 'dispatched');
  const d = dispatcher(w, k, { clock: 2 * minute });
  const sentAt = Date.now();
  assert.equal((await d.poll(undefined, sentAt)).status, 200);
  const again = await d.poll(undefined, sentAt);
  assert.equal(again.status, 409);
  assert.equal(again.body.reason, 'clock');
});

test('Claim: one claim per attempt, checks only on the first, a result deadline 5 minutes ahead', async t => {
  const w = await world(t);
  const action = w.start();
  const k = key();
  w.grant(k, { access: 'dispatch', installation: 'mac' });
  const d = dispatcher(w, k);
  const first = (await d.poll()).body as Poll;
  assert.equal(first.claims.length, 1);
  assert.equal(first.claims[0].resultDeadline, Date.now() + 5 * minute);
  assert.equal(w.attempt(action).state, 'claimed');
  // The task stops being startable; asking again still returns the claim unchanged.
  w.store.apply({ action: 'create-row', operation: 'r', parentId: 'a', rowId: 'row', revision: 0, title: 'Child' });
  w.store.apply({ action: 'promote-row', operation: 'pr', parentId: 'a', rowId: 'row', revision: 1, childId: 'child' });
  w.tick(1000);
  assert.deepEqual(((await d.poll()).body as Poll).claims, first.claims);
  // A dispatched attempt whose check fails ends refused at claim, with the check named.
  const second = w.start('b');
  w.store.apply({ action: 'create-row', operation: 'r2', parentId: 'b', rowId: 'row2', revision: 0, title: 'Child' });
  w.store.apply({ action: 'promote-row', operation: 'pr2', parentId: 'b', rowId: 'row2', revision: 1, childId: 'child2' });
  const third = ((await d.poll()).body as Poll).claims;
  assert.deepEqual(third.map(c => c.action), [action]);
  assert.deepEqual(w.attempt(second).reason, { kind: 'refused at claim', check: 2 });
});

test('Duplicates: two dispatchers give one claim, two processes one adapter call, a lost reply the same claim', async t => {
  const w = await world(t);
  const action = w.start();
  const mac = key(), other = key();
  w.grant(mac, { access: 'dispatch', installation: 'mac' });
  w.grant(other, { access: 'dispatch', installation: 'other' });
  const elsewhere = dispatcher(w, other);
  await elsewhere.run();
  assert.deepEqual(elsewhere.calls, []);
  // A lost claim reply: the dispatcher asks again and gets the same claim.
  const lost = dispatcher(w, mac);
  const dropped = ((await lost.poll()).body as Poll).claims;
  w.tick(1);
  // Two processes on one machine share its key and its local records.
  const records = new Map<string, Local>();
  const one = dispatcher(w, mac, { records }), two = dispatcher(w, mac, { records });
  const [a, b] = [await one.run({ deliver: false }), (w.tick(1), await two.run({ deliver: false }))];
  assert.deepEqual((a.body as Poll).claims, dropped);
  assert.deepEqual((b.body as Poll).claims, dropped);
  assert.equal(one.calls.length + two.calls.length, 1);
  await elsewhere.run();
  assert.deepEqual(elsewhere.calls, []);
  assert.equal(w.attempt(action).claimedBy, 'mac');
});

test('Results: unknown is replaced by a later final result; a different final result is evidence and conflicting', async t => {
  const w = await world(t);
  const action = w.start();
  const k = key();
  w.grant(k, { access: 'dispatch', installation: 'mac' });
  const d = dispatcher(w, k);
  await d.run({ deliver: false });
  assert.equal((await d.result(action, 1, { state: 'unknown', findings: ['no thread yet'] })).body.state, 'unknown');
  assert.equal((await d.result(action, 1, { state: 'delivered', receipt })).body.state, 'delivered');
  const conflict = await d.result(action, 1, { state: 'failed', reason: 'adapter', message: 'boom' });
  assert.equal(conflict.body.state, 'delivered');
  assert.deepEqual(conflict.body.flags.map((f: { name: string }) => f.name), ['conflicting results']);
  assert.equal((await d.result(action, 1, { state: 'delivered', receipt: { thread: '/Users/me/x' } })).status, 400);
  assert.equal((await d.result(action, 9, { state: 'delivered', receipt })).status, 404);
});

test('Results: a grant for one space claims and reports only there', async t => {
  const w = await world(t);
  const here = w.start('a'), there = w.start('b');
  const k = key(), all = key();
  w.grant(k, { access: 'dispatch', installation: 'mac', spaceId: 's' });
  const d = dispatcher(w, k);
  await d.run({ deliver: false });
  assert.deepEqual(d.calls.map(c => c.action), [here]);
  w.grant(all, { access: 'dispatch', installation: 'mac' });
  const wide = dispatcher(w, all);
  await wide.run({ deliver: false });
  assert.deepEqual(wide.calls.map(c => c.action), [here, there]);
  assert.equal((await d.result(there, 1, { state: 'delivered', receipt })).status, 404);
  assert.equal((await wide.result(there, 1, { state: 'delivered', receipt })).status, 200);
});

test('Deadlines: a late claim is refused, an uncollected attempt fails, an offline machine launches nothing on return', async t => {
  const w = await world(t);
  const action = w.start();
  const k = key();
  w.grant(k, { access: 'dispatch', installation: 'mac' });
  w.tick(2 * minute + 1);
  const actions = await (await fetch(w.url + '/api/spaces/s/items/a/actions')).json();
  assert.deepEqual(actions[0].attempts[0].reason, { kind: 'not collected' });
  const d = dispatcher(w, k);
  assert.deepEqual(((await d.run()).body as Poll).claims, []);
  assert.deepEqual(d.calls, []);
  assert.equal(w.attempt(action).state, 'failed');
});

test('Deadlines and In flight: no result becomes unknown, the claim is not handed out again, and a late result resolves to one agent', async t => {
  const w = await world(t);
  const action = w.start();
  const k = key();
  w.grant(k, { access: 'dispatch', installation: 'mac' });
  const d = dispatcher(w, k);
  await d.run({ deliver: false });
  w.tick(5 * minute);
  assert.equal(w.attempt(action).state, 'unknown');
  await d.run();
  w.tick(10 * minute);
  await d.run();
  assert.equal(d.calls.length, 1);
  const late = await d.result(action, 1, { state: 'delivered', receipt });
  assert.equal(late.body.state, 'delivered');
  assert.deepEqual(late.body.receipt, receipt);
});

test('In flight and Resolving unknown: Not started needs the in-flight check, a fresh lookup and the confirmation', async t => {
  const w = await world(t);
  const action = w.start();
  const k = key();
  w.grant(k, { access: 'dispatch', installation: 'mac' });
  const d = dispatcher(w, k);
  await d.run({ deliver: false });
  w.tick(5 * minute);
  const notStarted = (confirmed: unknown = true) => w.operator('a', { step: 'answer', action, attempt: 1, answer: { kind: 'answered not started', confirmed } });
  const check = async () => (await w.operator('a', { step: 'lookup', action, attempt: 1 })).body.lookup.request as number;
  const pending = async () => ((await d.poll()).body as Poll).lookups;
  assert.match((await notStarted()).body.error, /dispatcher has not confirmed/);
  // While the adapter call is open, Not started is refused.
  const first = await check();
  const [asked] = await pending();
  assert.deepEqual(asked, { action, attempt: 1, request: first, attempts: [1] } satisfies LookupRequest);
  assert.match((await notStarted()).body.error, /dispatcher has not confirmed/);
  w.tick(1);
  await d.poll([{ action, attempt: 1, request: first, inFlight: true, findings: [] }]);
  assert.deepEqual(await pending(), []);
  assert.match((await notStarted()).body.error, /still in flight/);
  // A new check needs a fresh answer: the old one never counts.
  const second = await check();
  assert.match((await notStarted()).body.error, /dispatcher has not confirmed/);
  // An answer to the old request, sent again, is ignored.
  w.tick(1);
  await d.poll([{ action, attempt: 1, request: first, inFlight: false, findings: [] }]);
  assert.match((await notStarted()).body.error, /dispatcher has not confirmed/);
  w.tick(1);
  await d.poll([{ action, attempt: 1, request: second, inFlight: false, findings: [{ attempt: 1, findings: ['no thread with the key'] }] }]);
  assert.equal(w.attempt(action).lookup?.answer?.inFlight, false);
  assert.equal((await notStarted(false)).status, 400);
  assert.equal(w.attempt(action).state, 'unknown');
  const failed = await notStarted();
  assert.equal(failed.status, 200);
  assert.deepEqual(failed.body.reason, { kind: 'not started' });
  assert.deepEqual(failed.body.evidence.at(-1).findings, ['attempt 1: no thread with the key']);
  // A lookup answer with a path, or for another installation's attempt, refuses the whole poll.
  assert.equal((await d.poll([{ action, attempt: 1, request: second, inFlight: false, findings: [{ attempt: 1, findings: ['/Users/me'] }] }])).status, 400);
});

test('Resolving unknown: Started settles the attempt as delivered', async t => {
  const w = await world(t);
  const action = w.start();
  const k = key();
  w.grant(k, { access: 'dispatch', installation: 'mac' });
  await dispatcher(w, k).run({ deliver: false });
  w.tick(5 * minute);
  const started = await w.operator('a', { step: 'answer', action, attempt: 1, answer: { kind: 'answered started', thread: 'thread-9' } });
  assert.equal(started.body.state, 'delivered');
  assert.deepEqual(started.body.receipt, { thread: 'thread-9' });
});

test('Deadline events: reads write nothing, the next accepted poll records them for every space, a refused one records nothing', async t => {
  const w = await world(t);
  const here = w.start('a'), there = w.start('b', 'elsewhere');
  const k = key();
  w.grant(k, { access: 'dispatch', installation: 'mac', spaceId: 's' });
  const d = dispatcher(w, k);
  await d.run({ deliver: false });
  w.tick(5 * minute);
  const deadlines = () => [w.attempt(here).events.find(e => e.kind === 'no result'), w.attempt(there).events.find(e => e.kind === 'not collected')];
  const unrecorded = () => assert.ok(deadlines().every(e => e && e.recordedAt === undefined));
  await fetch(w.url + '/api/spaces/s');
  await fetch(w.url + '/api/spaces/t/items/b/actions');
  await fetch(w.url + '/api/inbox');
  unrecorded();
  // Refused: a clock outside the window, a forged signature, a revoked grant.
  assert.equal((await dispatcher(w, k, { clock: 3 * minute }).poll()).status, 409);
  assert.equal((await dispatcher(w, k, { signer: key() }).poll()).status, 403);
  // A result is not a claim or poll.
  assert.equal((await d.result(here, 1, { state: 'unknown' })).status, 200);
  unrecorded();
  w.tick(1000);
  assert.equal((await d.poll()).status, 200);
  const [noResult, notCollected] = deadlines();
  assert.equal(noResult!.at, w.attempt(here).resultDeadline);
  assert.equal(notCollected!.at, w.attempt(there).claimDeadline);
  assert.deepEqual([noResult!.recordedAt, notCollected!.recordedAt], [Date.now(), Date.now()]);
});

test('Privacy: an offer with a path, or of the wrong shape, refuses the poll and records nothing', async t => {
  const w = await world(t);
  const k = key();
  w.grant(k, { access: 'dispatch', installation: 'mac' });
  const d = dispatcher(w, k);
  const providers = (allows: string) => [{ provider: 'p', models: ['m'], modes: [{ mode: 'narrow', allows }] }];
  const offer = (allows: string) => ({ repositories: [{ repository: 'owner/repo', adapters: [{ adapter: 'record', providers: providers(allows) }] }], inFlight: false });
  for (const bad of [offer('/Users/me/checkout'), offer('Edits in /private/tmp/x'), { ...offer('ok'), path: 'x' }, { repositories: [] },
    { repositories: [{ repository: 'owner/repo', path: '/x', adapters: [] }], inFlight: false }])
    assert.equal((await d.send({ verb: 'poll', offer: bad })).status, 400);
  assert.deepEqual(w.store.dispatchers(), []);
  assert.equal((await d.send({ verb: 'poll', offer: offer('Edits inside the worktree only.') })).status, 200);
  assert.deepEqual(w.store.dispatchers().map(x => [x.installation, x.online]), [['mac', true]]);
});

test('Offer size: a poll with the largest offer a real dispatcher can send is read, not refused as too large', async t => {
  const w = await world(t);
  const k = key();
  w.grant(k, { access: 'dispatch', installation: 'mac' });
  const d = dispatcher(w, k);
  // The real offer builder and mode texts, with 64 repositories (the most an
  // offer may name) on both adapters, and four T3 providers of eight models.
  // The offer leaves out each checkout's path.
  const models = Array.from({ length: 8 }, (_, i) => 'provider-model-' + i);
  const adapters = {
    cli: { describe: () => [{ provider: 'claude', models: cliModels, modes: cliModes }] },
    t3: { describe: () => ['claudeAgent', 'codex', 'cursor', 'opencode'].map(provider => ({ provider, models, modes: t3Modes })) },
  };
  const repositories = Object.fromEntries(Array.from({ length: 64 }, (_, i) => ['some-owner/repository-' + i, { path: '/checkouts/' + i, adapters: ['cli', 't3'] }]));
  const big = offer({ repositories }, adapters, false);
  assert.ok(JSON.stringify(big).length > 200_000);
  assert.equal((await d.send({ verb: 'poll', offer: big })).status, 200);
  assert.equal(w.store.dispatchers()[0].offer.repositories.length, 64);
  // A body past the limit is still refused before it is parsed.
  assert.equal((await d.send({ verb: 'poll', offer: big, padding: ' '.repeat(600 * 1024) })).status, 413);
});
