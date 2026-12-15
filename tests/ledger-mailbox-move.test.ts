// LLP 0004 "Moving an active task", "Pickup" and "Trust": a move request, its pickup by the owner's ledger serve, the
// owner's ledger task move --request that writes its outcome, and the requester's wait for it.
import assert from 'node:assert/strict';
import { Console } from 'node:console';
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setLocationBullet } from '../tools/ledger/edit.js';
import { claimText, parseLedger } from '../tools/ledger/format.js';
import { gitStore } from '../tools/ledger/git-store.js';
import { CLOCK_SKEW_MS, isMoveId, MOVE_DEADLINE_MS, parseMessage, parseRequest, parseResult, resultFor, type MailboxResult, type MoveRequest, type ResultState } from '../tools/ledger/mailbox.js';
import { withLaunchLog } from '../tools/ledger/mailbox-local.js';
import { pickUpMoves, type MoveT3 } from '../tools/ledger/mailbox-pickup.js';
import { reportRequests } from '../tools/ledger/mailbox-report.js';
import { claim, keepOverClaim, pushResult } from '../tools/ledger/mailbox-store.js';
import { moveByRequest, moveRoute, requestMove, waitForMove, type MoveWait } from '../tools/ledger/move-request.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import { Collected, inRun } from '../tools/ledger/run-io.js';
import type { LedgerStore } from '../tools/ledger/store.js';
import { allowRemoteForTests, syncLedgers } from '../tools/ledger/sync.js';
import type { MessageDelivery, ThreadModel } from '../tools/ledger/t3-client.js';
import { addRepoToThisHost } from '../tools/ledger/this-host.js';
import type { Context } from '../tools/ledger/write.js';
import { fakeClock, git, LEDGER_BIN, type FakeClock } from './ledger-core-fixtures.js';
import { APP_KEY, APP_ORIGIN, failed, ledgerOk, ledgerOkHere, needsOperator, plainClone, pushFrom, quietEnv, remoteFiles, remoteText, runHere, type Machine } from './ledger-git-fixtures.js';
import { writeSettings } from './ledger-other-machines-shared.js';
import { onAAndBOnGitStorage } from './ledger-task-move-shared.js';

const MINUTE = 60_000;
const SERVING = { commit: 'a1b2c3d', since: '2026-12-12T10:00:00.000Z' };

// ----------------------------------------------------------------------------------------------------------- sides

type Side = { m: Machine; clock: FakeClock };

function within<T>({ m, clock }: Side, work: (context: Context) => T): T {
  return inRun({ env: quietEnv(m), console: new Console(new Collected()), clock }, () => {
    const store: LedgerStore = gitStore(ledgerPaths(m.h), { backgroundSync: false });
    try {
      return work({ paths: ledgerPaths(m.h), cwd: m.app, store });
    } finally {
      store.close?.();
    }
  });
}

const sync = (side: Side): void => within(side, ({ paths }) => syncLedgers(paths, () => {}, { quiet: true }));

/** Names the mailbox in the host record of `side`, as ledger serve does while it takes requests. */
function serving(side: Side, host: string, on = true): void {
  within(side, ({ store }) => {
    const record = store.hosts.read(host) ?? assert.fail(`no host record of ${host}`);
    const { mailbox: _mailbox, ...rest } = record;
    store.hosts.write(on ? { ...rest, mailbox: SERVING } : rest);
  });
  sync(side);
}

/**
 * Machine A owns `slug`, active in its worktree, in T3 thread thread-a, claimed by a-session; machine B requests the
 * moves. Both run on git storage with the writers on and a mailbox in their host records, on one clock that starts now.
 */
async function owned(t: TestContext, slug: string): Promise<{ a: Side; b: Side; bare: string }> {
  const { a: am, b: bm } = await onAAndBOnGitStorage(t, slug);
  writeSettings(am, { storage: 'git', host: 'machine-a', mailboxWriters: true });
  writeSettings(bm, { storage: 'git', host: 'machine-b', mailboxWriters: true });
  allowRemoteForTests(am.bare);
  const clock = fakeClock(new Date().toISOString());
  const [a, b] = [{ m: am, clock }, { m: bm, clock }];
  serving(a, 'machine-a');
  serving(b, 'machine-b');
  sync(a);
  return { a, b, bare: am.bare };
}

/** B asks A to move `slug` to B; A pulls the request. */
function requested(a: Side, b: Side, slug: string, { destination = 'machine-b' } = {}): MoveRequest {
  const sent = within(b, (context) => requestMove(context, { task: { repo: APP_KEY, slug }, destination, operator: true, to: 'machine-a', thread: 'thread-b' }));
  assert.equal(sent.kind, 'requested', JSON.stringify(sent));
  sync(a);
  return (sent as { request: MoveRequest }).request;
}

function resultOn(bare: string, id: string): MailboxResult | undefined {
  const file = `results/machine-a/${id}.json`;
  if (!remoteFiles(bare).includes(file)) return undefined;
  const read = parseResult(remoteText(bare, file));
  assert.ok(!('problem' in read), JSON.stringify(read));
  return read;
}

const moveLine = (slug: string, id: string): string => `move ${slug}@${APP_KEY} #move:${id}`;

// ------------------------------------------------------------------------------------------------------------ t3

/** A t3 that keeps each delivery and each thread it starts; `reply` decides how a delivery ends. */
function fakeT3() {
  const delivered: { thread: string; text: string }[] = [];
  const started: { root: string; message: string; key?: string }[] = [];
  /** The provider and model of each thread start, undefined for one with neither. */
  const models: (ThreadModel | undefined)[] = [];
  const added: string[] = [];
  const state = { reply: (): MessageDelivery => ({ kind: 'sent' }) };
  const t3: MoveT3 = {
    deliverMessage: (thread, text) => {
      delivered.push({ thread, text });
      return state.reply();
    },
    startThread: (root, message, opts) => {
      started.push({ root, message, ...(opts?.idempotencyKey === undefined ? {} : { key: opts.idempotencyKey }) });
      models.push(opts?.model);
      return { kind: 'started', threadId: 'thread-new', projectId: 'project-a' };
    },
    addProject: (root) => {
      added.push(root);
      return { kind: 'added' };
    },
  };
  return { t3, delivered, started, models, added, state };
}

const pickUp = (side: Side, t3: MoveT3) => within(side, (context) => pickUpMoves(context, { t3 }));

// --------------------------------------------------------------------------------------------------- the request

test('a move request gets a new move id each time, a deadline 10 minutes on, and lands in the requester folder as written', async (t) => {
  const slug = 'mv-request';
  const { a, b, bare } = await owned(t, slug);

  const request = requested(a, b, slug);
  const again = requested(a, b, slug);

  assert.match(request.id, /^move-[0-9a-f]{20}$/);
  assert.ok(isMoveId(request.id));
  assert.notEqual(again.id, request.id);
  assert.equal(Date.parse(request.deadline) - Date.parse(request.at), 10 * MINUTE);
  assert.deepEqual(
    { kind: request.kind, task: request.task, destination: request.destination, operator: request.operator, from: request.from, to: request.to },
    { kind: 'move', task: { repo: APP_KEY, slug }, destination: 'machine-b', operator: true, from: { host: 'machine-b', thread: 'thread-b' }, to: 'machine-a' },
  );
  assert.deepEqual(parseRequest(remoteText(bare, `requests/machine-b/${request.id}.json`)), request);
});

test('with the writers off, no move request is written', async (t) => {
  const slug = 'mv-request-off';
  const { b, bare } = await owned(t, slug);
  writeSettings(b.m, { storage: 'git', host: 'machine-b', mailboxWriters: false });

  const sent = within(b, (context) => requestMove(context, { task: { repo: APP_KEY, slug }, destination: 'machine-b', operator: false, to: 'machine-a', thread: null }));

  assert.deepEqual(sent, { kind: 'off', cause: 'setting' });
  assert.ok(!remoteFiles(bare).some((file) => file.startsWith('requests/')));
});

test('a move id is move- and 20 hex digits; a move request with another id, and a result field of the wrong kind, read as problems', () => {
  const common = { version: 1, from: { host: 'machine-b', thread: null }, to: 'machine-a', at: '2026-12-14T10:00:00.000Z', deadline: '2026-12-14T10:10:00.000Z' };
  const move = { ...common, kind: 'move', id: 'move-0123456789abcdef0123', task: { repo: APP_KEY, slug: 'fix' }, destination: 'machine-b', operator: false };
  assert.deepEqual(parseRequest(JSON.stringify(move)), move);
  for (const id of ['mv-7a8b', 'move-0123456789ABCDEF0123', 'move-0123456789abcdef012', 'send-0123456789abcdef0123']) {
    assert.equal(isMoveId(id), false, id);
    assert.ok('problem' in parseRequest(JSON.stringify({ ...move, id })), id);
  }
  const result = { version: 1, id: move.id, kind: 'move', host: 'machine-a', at: common.at, destination: 'machine-b', operator: false };
  const moved = { ...result, state: 'moved' };
  assert.deepEqual(parseResult(JSON.stringify(moved)), moved);
  assert.ok('problem' in parseResult(JSON.stringify({ ...result, state: 'refused' })), 'a refused move names its reason');
  assert.ok('problem' in parseResult(JSON.stringify({ ...result, state: 'moved', destination: 'Machine B' })), 'a destination is a host label');
  const { destination: _destination, ...nowhere } = moved;
  assert.ok('problem' in parseResult(JSON.stringify(nowhere)), 'a move result names its destination');
  const { operator: _operator, ...unasked } = moved;
  assert.ok('problem' in parseResult(JSON.stringify(unasked)), 'a move result says whether the operator asked');
  assert.ok('problem' in parseResult(JSON.stringify({ ...moved, operator: 'yes' })), '"operator" is true or false');
  for (const id of ['st-1', 'mv-7a8b', 'move-0123456789ABCDEF0123']) {
    assert.ok('problem' in parseResult(JSON.stringify({ ...moved, id })), `a move result of the id ${id}`);
  }
  const start = { version: 1, id: 'st-1', kind: 'start', host: 'machine-a', at: common.at, state: 'expired' };
  assert.ok(!('problem' in parseResult(JSON.stringify(start))));
  assert.ok('problem' in parseResult(JSON.stringify({ ...start, destination: 'machine-b' })), 'only a move result names a destination');
  assert.ok('problem' in parseResult(JSON.stringify({ ...start, operator: true })), 'only a move result says whether the operator asked');
});

test('a move request whose deadline is more than 10 minutes and the clock skew after its time reads as a problem', () => {
  const at = '2026-12-14T10:00:00.000Z';
  const after = (ms: number): string => new Date(Date.parse(at) + ms).toISOString();
  const move = { version: 1, kind: 'move', id: 'move-0123456789abcdef0123', from: { host: 'machine-b', thread: null }, to: 'machine-a', at, task: { repo: APP_KEY, slug: 'fix' }, destination: 'machine-b', operator: false };
  assert.ok(!('problem' in parseRequest(JSON.stringify({ ...move, deadline: after(MOVE_DEADLINE_MS + CLOCK_SKEW_MS) }))));
  assert.ok('problem' in parseRequest(JSON.stringify({ ...move, deadline: after(MOVE_DEADLINE_MS + CLOCK_SKEW_MS + 1) })));
  assert.equal(MOVE_DEADLINE_MS, 10 * MINUTE);
  assert.ok(CLOCK_SKEW_MS > 0 && CLOCK_SKEW_MS <= MINUTE, 'a small clock skew');
});

test('a report record says whether the operator asked, as true or false only', () => {
  const report = { version: 1, id: 'report-move-0123456789abcdef0123', kind: 'report', request: 'move-0123456789abcdef0123', outcome: 'moved', text: 'Moved.', at: '2026-12-14T10:00:00.000Z', operator: true };
  const read = parseMessage(JSON.stringify(report));
  assert.ok(!('problem' in read), JSON.stringify(read));
  assert.equal((read as { operator?: boolean }).operator, true);
  assert.ok('problem' in parseMessage(JSON.stringify({ ...report, operator: 'yes' })));
});

// ------------------------------------------------------------------------------------------------------- pickup

test('a move for a task that is not active on the owner is denied, by the check task, and nothing is delivered', async (t) => {
  const slug = 'mv-denied';
  const { a, b, bare } = await owned(t, slug);
  await ledgerOkHere(a.m, 'task', 'new', `${slug}-backlog`, '--goal', 'Not started.');
  await ledgerOkHere(a.m, 'store', 'sync');
  const request = requested(a, b, `${slug}-backlog`);
  const fake = fakeT3();

  pickUp(a, fake.t3);

  const result = resultOn(bare, request.id);
  assert.equal(result?.state, 'denied');
  assert.equal(result?.check, 'task');
  assert.equal(result?.destination, 'machine-b');
  assert.deepEqual([fake.delivered, fake.started], [[], []]);
});

test('a move with less than 2 minutes left expires with no claim, and nothing is delivered', async (t) => {
  const slug = 'mv-expired';
  const { a, b, bare } = await owned(t, slug);
  const request = requested(a, b, slug);
  a.clock.advance(8 * MINUTE + 1);
  const fake = fakeT3();

  pickUp(a, fake.t3);

  assert.equal(resultOn(bare, request.id)?.state, 'expired');
  assert.deepEqual(fake.delivered, []);
});

test('a move takes a delivering claim, then delivers its one move line to the task thread once; a later pickup delivers nothing', async (t) => {
  const slug = 'mv-deliver';
  const { a, b, bare } = await owned(t, slug);
  const request = requested(a, b, slug);
  const fake = fakeT3();
  fake.state.reply = () => {
    assert.equal(resultOn(bare, request.id)?.state, 'delivering', 'the claim is on the remote before the delivery');
    return { kind: 'sent' };
  };

  const picked = pickUp(a, fake.t3);
  pickUp(a, fake.t3);
  sync(a);
  pickUp(a, fake.t3);

  assert.ok(Array.isArray(picked) && picked.length === 1, JSON.stringify(picked));
  assert.deepEqual(fake.delivered, [{ thread: 'thread-a', text: moveLine(slug, request.id) }]);
  assert.deepEqual(fake.started, []);
  const result = resultOn(bare, request.id);
  assert.deepEqual({ state: result?.state, destination: result?.destination }, { state: 'delivering', destination: 'machine-b' });
});

test('a move whose task thread is gone opens one new thread in the task project with only the move line', async (t) => {
  const slug = 'mv-thread-gone';
  const { a, b, bare } = await owned(t, slug);
  const request = requested(a, b, slug);
  const fake = fakeT3();
  fake.state.reply = () => ({ kind: 'failed', error: 'Thread thread-a was not found.' });

  pickUp(a, fake.t3);
  pickUp(a, fake.t3);

  assert.equal(fake.delivered.length, 1);
  assert.deepEqual(fake.started, [{ root: a.m.app, message: moveLine(slug, request.id), key: request.id }]);
  assert.equal(resultOn(bare, request.id)?.state, 'delivering');
});

test('a move line the task thread takes as the answer to its waiting question opens one new thread in the task project', async (t) => {
  const slug = 'mv-answered';
  const { a, b, bare } = await owned(t, slug);
  const request = requested(a, b, slug);
  const fake = fakeT3();
  fake.state.reply = () => ({ kind: 'sent', delivery: 'answered' });

  const picked = pickUp(a, fake.t3);
  pickUp(a, fake.t3);

  assert.equal(fake.delivered.length, 1);
  assert.deepEqual(fake.started, [{ root: a.m.app, message: moveLine(slug, request.id), key: request.id }]);
  assert.match(JSON.stringify(picked), /answer/);
  assert.equal(resultOn(bare, request.id)?.state, 'delivering');
});

test('a move whose task has no thread opens a new thread in the task project', async (t) => {
  const slug = 'mv-no-thread';
  const { a, b } = await owned(t, slug);
  within(a, ({ store }) => assert.ok(store.active.update(APP_KEY, slug, (text) => setLocationBullet(text, 'thread', undefined))));
  sync(a);
  const request = requested(a, b, slug);
  const fake = fakeT3();

  pickUp(a, fake.t3);

  assert.deepEqual(fake.delivered, []);
  assert.deepEqual(fake.started, [{ root: a.m.app, message: moveLine(slug, request.id), key: request.id }]);
});

/** Gives A the pool tight and roomy, where roomy has more weekly quota per hour left, and both as Claude instances of its T3. */
function poolOn(a: Side): void {
  writeSettings(a.m, { storage: 'git', host: 'machine-a', mailboxWriters: true, dispatch: { model: 'claude-opus-5-5', accounts: { pool: ['tight', 'roomy'], usageFile: '~/usage.json' } } });
  const now = a.clock.now();
  const window = (used: number, hours: number) => ({ used_percentage: used, resets_at: Math.round(now.getTime() / 1000 + hours * 3600) });
  const accounts = { tight: { five_hour: window(10, 3), seven_day: window(80, 100) }, roomy: { five_hour: window(10, 3), seven_day: window(20, 100) } };
  writeFileSync(path.join(a.m.h, 'usage.json'), JSON.stringify({ writtenAt: now.toISOString(), accounts }));
  mkdirSync(path.join(a.m.h, '.t3/userdata'), { recursive: true });
  const claude = { driver: 'claudeAgent', enabled: true };
  writeFileSync(path.join(a.m.h, '.t3/userdata/settings.json'), JSON.stringify({ providerInstances: { tight: claude, roomy: claude } }));
}

test('a move whose task has no thread opens its new thread with no provider without a pool, and on the account the pool picks with one', async (t) => {
  for (const pool of [false, true]) {
    const slug = pool ? 'mv-pooled' : 'mv-unpooled';
    const { a, b } = await owned(t, slug);
    if (pool) poolOn(a);
    within(a, ({ store }) => assert.ok(store.active.update(APP_KEY, slug, (text) => setLocationBullet(text, 'thread', undefined))));
    sync(a);
    requested(a, b, slug);
    const fake = fakeT3();

    const picked = pickUp(a, fake.t3);

    assert.ok(Array.isArray(picked) && picked.length === 1, JSON.stringify(picked));
    const text = picked[0]?.text ?? '';
    if (pool) {
      assert.deepEqual(fake.models, [{ provider: 'roomy', model: 'claude-opus-5-5' }]);
      assert.match(text, /opened thread thread-new in .*, on account roomy \(most weekly quota per hour left\)$/);
    } else {
      assert.deepEqual(fake.models, [undefined]);
      assert.doesNotMatch(text, /account/);
    }
  }
});

test('a move whose task has no thread opens its new thread in the checkout the host record names, not in the one its ledger names', async (t) => {
  const slug = 'mv-recorded-checkout';
  const { a, b } = await owned(t, slug);
  within(a, ({ store }) => assert.ok(store.active.update(APP_KEY, slug, (text) => setLocationBullet(text, 'thread', undefined))));
  const recorded = path.join(a.m.h, 'work', 'app');
  git(a.m.h, a.m.h, 'clone', '--quiet', APP_ORIGIN, recorded);
  assert.ok(within(a, ({ store }) => addRepoToThisHost(store, a.m.h, [], [APP_KEY, recorded])));
  sync(a);
  const request = requested(a, b, slug);
  const fake = fakeT3();

  pickUp(a, fake.t3);

  assert.deepEqual({ added: fake.added, started: fake.started }, { added: [recorded], started: [{ root: recorded, message: moveLine(slug, request.id), key: request.id }] });
});

test('a delivery that fails for another reason writes nothing more: the claim stays, and no pickup delivers again', async (t) => {
  const slug = 'mv-deliver-fails';
  const { a, b, bare } = await owned(t, slug);
  const request = requested(a, b, slug);
  const fake = fakeT3();
  fake.state.reply = () => ({ kind: 'unknown', reason: 't3 timed out' });

  pickUp(a, fake.t3);
  fake.state.reply = () => ({ kind: 'sent' });
  pickUp(a, fake.t3);

  assert.equal(fake.delivered.length, 1);
  assert.deepEqual(fake.started, []);
  assert.equal(resultOn(bare, request.id)?.state, 'delivering');
});

test('a pickup reads the task again for each move request, so a request after a move in the same pickup is denied', async (t) => {
  const slug = 'mv-twice-in-one-pickup';
  const { a, b, bare } = await owned(t, slug);
  const requests = [requested(a, b, slug), requested(a, b, slug)];
  const fake = fakeT3();
  fake.state.reply = () => {
    // As the receiving session's ledger task move would, while this pickup still runs.
    ledgerOk(a.m, 'task', 'move', slug, '--to', 'machine-b');
    return { kind: 'sent' };
  };

  pickUp(a, fake.t3);

  assert.equal(fake.delivered.length, 1);
  assert.deepEqual(requests.map((request) => resultOn(bare, request.id)?.state).sort(), ['delivering', 'denied']);
});

// ------------------------------------------------------------------------------------------- ledger task move --request

/** A request of B that A picked up and delivered, so its delivering claim is on the remote. */
function delivered(a: Side, b: Side, slug: string): MoveRequest {
  const request = requested(a, b, slug);
  pickUp(a, fakeT3().t3);
  return request;
}

type MovedJson = { to: string; request: { id: string; state: ResultState; published: string } };

/** `session` is the session that runs the command; a-session, which holds the claim of the task, unless given. */
const moveBy = (m: Machine, slug: string, to: string, id: string, { json = true, session = 'a-session' } = {}) =>
  runHere(m, ['task', 'move', slug, '--to', to, '--request', id, '--session', session, ...(json ? ['--json'] : [])]);

test('ledger task move --request refuses a request that is not this task move to this destination on this host with a delivering claim, and writes nothing', async (t) => {
  const slug = 'mv-by-wrong';
  const { a, b, bare } = await owned(t, slug);
  const request = delivered(a, b, slug);
  const unclaimed = requested(a, b, slug);

  assert.match(failed(await moveBy(a.m, slug, 'machine-b', 'not-a-move')), /not-a-move is no move request id/);
  assert.match(failed(await moveBy(a.m, slug, 'machine-b', 'move-00000000000000000000')), /no move request move-00000000000000000000 for machine-a/);
  assert.match(failed(await moveBy(a.m, slug, 'machine-c', request.id)), new RegExp(`${request.id} moves ${slug} to machine-b, not machine-c`));
  assert.match(failed(await moveBy(a.m, slug, 'machine-b', unclaimed.id)), /no delivering claim of machine-a/);
  assert.match(failed(await moveBy(b.m, slug, 'machine-b', request.id)), new RegExp(`no move request ${request.id} for machine-b`));

  assert.equal(resultOn(bare, request.id)?.state, 'delivering');
  assert.equal(resultOn(bare, unclaimed.id), undefined);
  assert.equal(hostOf(a, slug), 'machine-a');
});

test('ledger task move --request refuses a task another session holds live, says it runs there, and writes refused', async (t) => {
  const slug = 'mv-by-live';
  const { a, b, bare } = await owned(t, slug);
  const request = delivered(a, b, slug);

  const message = failed(await moveBy(a.m, slug, 'machine-b', request.id, { json: false, session: 'other-session' }));

  assert.match(message, /a-session/);
  assert.match(message, /running/);
  assert.match(message, /Continue there/);
  const result = resultOn(bare, request.id);
  assert.equal(result?.state, 'refused');
  assert.match(result?.reason ?? '', /running/);
  assert.equal(hostOf(a, slug), 'machine-a');
});

test('ledger task move --request writes refused with the reason of a move that refuses, and keeps its exit code', async (t) => {
  const slug = 'mv-by-parked';
  const { a, b, bare } = await owned(t, slug);
  const request = delivered(a, b, slug);
  await ledgerOkHere(a.m, 'task', 'park', slug, '--reason', 'Waits for review.');

  const message = failed(await moveBy(a.m, slug, 'machine-b', request.id));

  assert.match(message, /is parked, so it was not moved/);
  const result = resultOn(bare, request.id);
  assert.deepEqual({ state: result?.state, destination: result?.destination }, { state: 'refused', destination: 'machine-b' });
  assert.match(result?.reason ?? '', /is parked, so it was not moved/);
});

test('ledger task move --request moves the task whose live claim the receiving session holds, and writes moved once the store holds the move', async (t) => {
  const slug = 'mv-by-moved';
  const { a, b, bare } = await owned(t, slug);
  const request = delivered(a, b, slug);

  const ran = await moveBy(a.m, slug, 'machine-b', request.id);

  assert.equal(ran.status, 0, ran.stderr);
  const shown = JSON.parse(ran.stdout) as MovedJson;
  assert.deepEqual([shown.to, shown.request], ['machine-b', { id: request.id, state: 'moved', published: 'pushed' }]);
  const result = resultOn(bare, request.id);
  assert.deepEqual({ state: result?.state, destination: result?.destination, operator: result?.operator }, { state: 'moved', destination: 'machine-b', operator: true });
  sync(b);
  assert.equal(hostOf(b, slug), 'machine-b');
});

test('ledger task move --request whose store does not sync moves the task and gives unsynced', async (t) => {
  const slug = 'mv-by-unsynced';
  const { a, b } = await owned(t, slug);
  const request = delivered(a, b, slug);
  renameSync(a.m.bare, `${a.m.bare}.away`);

  const ran = await moveBy(a.m, slug, 'machine-b', request.id);

  assert.equal(ran.status, 0, ran.stderr);
  const shown = JSON.parse(ran.stdout) as MovedJson;
  assert.deepEqual([shown.request.state, shown.request.published], ['unsynced', 'kept']);
  renameSync(`${a.m.bare}.away`, a.m.bare);
  assert.equal(resultOn(a.m.bare, request.id)?.state, 'delivering');
  await ledgerOkHere(a.m, 'store', 'sync');
  assert.equal(resultOn(a.m.bare, request.id)?.state, 'unsynced', 'the next sync pushes the result kept in the clone');
  sync(b);
  assert.equal(hostOf(b, slug), 'machine-b');
});

test('ledger task move --request whose refused result cannot be pushed keeps it in the clone, and the next sync pushes it', async (t) => {
  const slug = 'mv-by-kept-refusal';
  const { a, b, bare } = await owned(t, slug);
  const request = delivered(a, b, slug);
  await ledgerOkHere(a.m, 'task', 'park', slug, '--reason', 'Waits for review.');
  renameSync(bare, `${bare}.away`);

  const message = failed(await moveBy(a.m, slug, 'machine-b', request.id));

  assert.match(message, /is parked, so it was not moved/);
  assert.doesNotMatch(message, /not on the remote/);
  renameSync(`${bare}.away`, bare);
  await ledgerOkHere(a.m, 'store', 'sync');
  assert.equal(resultOn(bare, request.id)?.state, 'refused');
});

test('ledger task move --request takes the task by its repo key and the destination from the request, with no --to', async (t) => {
  const slug = 'mv-by-key';
  const { a, b, bare } = await owned(t, slug);
  const request = delivered(a, b, slug);

  const ran = await runHere(a.m, ['task', 'move', '--request', request.id, '--session', 'a-session', '--json', '--', `${slug}@${APP_KEY}`]);

  assert.equal(ran.status, 0, `${ran.stdout}${ran.stderr}`);
  assert.equal((JSON.parse(ran.stdout) as MovedJson).to, 'machine-b');
  assert.equal(resultOn(bare, request.id)?.state, 'moved');
});

test('ledger task move with neither --to nor --request names what is missing', async (t) => {
  const slug = 'mv-no-to';
  const { a } = await owned(t, slug);

  assert.match(failed(await runHere(a.m, ['task', 'move', slug])), /--to <host>/);
});

test('ledger task move --request moves a task whose claim another session let expire', async (t) => {
  const slug = 'mv-by-expired-claim';
  const { a, b, bare } = await owned(t, slug);
  const request = delivered(a, b, slug);
  const old = new Date(Date.now() - 3 * 60 * MINUTE).toISOString();
  within(a, ({ store }) => assert.ok(store.active.update(APP_KEY, slug, (text) => setLocationBullet(text, 'claim', claimText({ session: 'old-session', since: old, active: old })))));
  sync(a);

  const ran = await moveBy(a.m, slug, 'machine-b', request.id, { session: 'other-session' });

  assert.equal(ran.status, 0, `${ran.stdout}${ran.stderr}`);
  assert.equal(resultOn(bare, request.id)?.state, 'moved');
});

test('ledger task move --request refuses a task another session claims while its branch is pushed, and does not move it', async (t) => {
  const slug = 'mv-by-claimed-in-push';
  const { a, b, bare } = await owned(t, slug);
  const request = delivered(a, b, slug);
  claimOnPush(a.m, slug, 'other-session');

  const message = failed(await moveBy(a.m, slug, 'machine-b', request.id, { json: false }));

  assert.match(message, /other-session/);
  assert.match(message, /Continue there/);
  assert.equal(resultOn(bare, request.id)?.state, 'refused');
  assert.equal(hostOf(a, slug), 'machine-a');
});

test('ledger task move --request while another run holds the lock of its id moves nothing and says the outcome is unknown; a run after a move moves nothing again', async (t) => {
  const slug = 'mv-by-twice';
  const { a, b, bare } = await owned(t, slug);
  const request = delivered(a, b, slug);

  const inner = within(a, (context) =>
    withLaunchLog(a.m.h, request.id, () => {
      try {
        moveByRequest(context, slug, request.id, { session: 'a-session' });
        return 'moved';
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    }),
  );

  assert.ok(inner !== 'busy');
  assert.match(inner.value, /unknown/);
  assert.equal(hostOf(a, slug), 'machine-a');
  assert.equal(resultOn(bare, request.id)?.state, 'delivering');
  const first = await moveBy(a.m, slug, 'machine-b', request.id);
  assert.equal(first.status, 0, `${first.stdout}${first.stderr}`);
  failed(await moveBy(a.m, slug, 'machine-b', request.id));
  assert.equal(resultOn(bare, request.id)?.state, 'moved');
  sync(a);
  const notes = within(a, ({ store }) => store.active.read(APP_KEY, slug)?.text ?? '').split('Moved from machine-a to machine-b').length - 1;
  assert.equal(notes, 1, 'one handover note: the task moved once');
});

test('ledger task move --request that finds a move begun with no outcome written moves nothing, and says the outcome is unknown', async (t) => {
  const slug = 'mv-by-crashed';
  const { a, b, bare } = await owned(t, slug);
  const request = delivered(a, b, slug);
  within(a, () => withLaunchLog(a.m.h, request.id, (log) => log.recordMoveBegun()));

  const message = needsOperator(await moveBy(a.m, slug, 'machine-b', request.id, { json: false }));

  assert.match(message, /unknown/);
  assert.equal(hostOf(a, slug), 'machine-a');
  assert.equal(resultOn(bare, request.id)?.state, 'delivering');
});

test('ledger task move --request refuses an id two requests for this host share, and writes nothing', async (t) => {
  const slug = 'mv-by-twin';
  const { a, b, bare } = await owned(t, slug);
  const request = delivered(a, b, slug);
  const twin: MoveRequest = { ...request, from: { host: 'machine-c', thread: null }, destination: 'machine-c' };
  const other = plainClone(a.m);
  mkdirSync(path.join(other, 'requests/machine-c'), { recursive: true });
  writeFileSync(path.join(other, `requests/machine-c/${request.id}.json`), `${JSON.stringify(twin, null, 2)}\n`);
  pushFrom(a.m, other, 'a request of machine-c with the id of machine-b');
  sync(a);

  const message = failed(await moveBy(a.m, slug, 'machine-b', request.id));

  assert.match(message, /machine-c/);
  assert.equal(hostOf(a, slug), 'machine-a');
  assert.equal(resultOn(bare, request.id)?.state, 'delivering');
});

test('a move outcome replaces only the claim it answers, never another claim of its id', async (t) => {
  const slug = 'mv-held-claim';
  const { a, b, bare } = await owned(t, slug);
  const request = requested(a, b, slug);
  answer(a, request, 'delivering');
  const other = resultFor({ request, host: 'machine-a' }, 'delivering', { destination: 'machine-c', operator: request.operator });
  const moved = resultFor({ request, host: 'machine-a' }, 'moved', { destination: request.destination, operator: request.operator });

  assert.equal(within(a, (context) => pushResult(context, moved, { claim: other })).kind, 'taken');
  assert.notEqual(within(a, (context) => keepOverClaim(context, moved, other)), undefined);
  assert.equal(resultOn(bare, request.id)?.state, 'delivering');
});

test('ledger task move --request refuses a claim of its id for another destination, and writes nothing', async (t) => {
  const slug = 'mv-by-claim-elsewhere';
  const { a, b, bare } = await owned(t, slug);
  const request = requested(a, b, slug);
  answer(a, request, 'delivering', { destination: 'machine-c' });
  sync(a);

  const message = failed(await moveBy(a.m, slug, 'machine-b', request.id));

  assert.match(message, /machine-c/);
  assert.equal(hostOf(a, slug), 'machine-a');
  assert.equal(resultOn(bare, request.id)?.destination, 'machine-c');
});

test('ledger task move --request with the mailbox writers off moves nothing and writes nothing', async (t) => {
  const slug = 'mv-by-writers-off';
  const { a, b, bare } = await owned(t, slug);
  const request = delivered(a, b, slug);
  writeSettings(a.m, { storage: 'git', host: 'machine-a', mailboxWriters: false });

  const message = failed(await moveBy(a.m, slug, 'machine-b', request.id));

  assert.match(message, /mailboxWriters/);
  assert.equal(hostOf(a, slug), 'machine-a');
  assert.equal(resultOn(bare, request.id)?.state, 'delivering');
});

test('ledger task move --request past the deadline of its request writes refused and moves nothing', async (t) => {
  const slug = 'mv-by-late';
  const { a, b, bare } = await owned(t, slug);
  const past = fakeClock(new Date(Date.now() - 11 * MINUTE).toISOString());
  const request = delivered({ ...a, clock: past }, { ...b, clock: past }, slug);

  const message = failed(await moveBy(a.m, slug, 'machine-b', request.id));

  assert.match(message, /passed its deadline/);
  const result = resultOn(bare, request.id);
  assert.equal(result?.state, 'refused');
  assert.match(result?.reason ?? '', /passed its deadline/);
  assert.equal(hostOf(a, slug), 'machine-a');
});

/** The JSON failure of a run that exits 1. */
const failedJson = (ran: Awaited<ReturnType<typeof runHere>>): { ok: boolean; error: string; code?: string } => JSON.parse(failed(ran)) as { ok: boolean; error: string; code?: string };

const moveBegun = (a: Side, id: string) => within(a, () => withLaunchLog(a.m.h, id, (log) => log.read().moveBegun));

test('ledger task move --request for a task no longer active on this host writes refused, by its repo key or its slug, and begins no move', async (t) => {
  const slug = 'mv-by-retired';
  const { a, b, bare } = await owned(t, slug);
  const byKey = delivered(a, b, slug);
  const bySlug = delivered(a, b, slug);
  await ledgerOkHere(a.m, 'task', 'retire', slug, '--force');

  const keyed = failedJson(await runHere(a.m, ['task', 'move', '--request', byKey.id, '--session', 'a-session', '--json', '--', `${slug}@${APP_KEY}`]));
  const slugged = failedJson(await moveBy(a.m, slug, 'machine-b', bySlug.id));

  assert.deepEqual(keyed, { ok: false, error: `${slug}@${APP_KEY} is no active task on machine-a, so it was not moved.`, code: 'move-refused' });
  assert.equal(slugged.code, 'move-refused', slugged.error);
  for (const [request, shown] of [
    [byKey, keyed],
    [bySlug, slugged],
  ] as const) {
    const result = resultOn(bare, request.id);
    assert.deepEqual({ state: result?.state, reason: result?.reason, destination: result?.destination }, { state: 'refused', reason: shown.error.split('\n')[0], destination: 'machine-b' });
    assert.deepEqual(moveBegun(a, request.id), { value: undefined });
  }
});

test('ledger task move --request for a task this host knows no checkout of writes refused and begins no move', async (t) => {
  const slug = 'mv-by-no-checkout';
  const { a, b, bare } = await owned(t, slug);
  const request = delivered(a, b, slug);
  within(a, ({ store }) =>
    assert.ok(store.active.update(APP_KEY, slug, (text) => setLocationBullet(setLocationBullet(text, 'main', undefined) ?? text, 'worktree', path.join(a.m.h, 'gone', slug)))),
  );
  sync(a);

  const shown = failedJson(await runHere(a.m, ['task', 'move', '--request', request.id, '--session', 'a-session', '--json', '--', `${slug}@${APP_KEY}`]));

  assert.deepEqual(shown, { ok: false, error: `This machine knows no checkout of ${slug}, so it was not moved.`, code: 'move-refused' });
  const result = resultOn(bare, request.id);
  assert.deepEqual({ state: result?.state, reason: result?.reason }, { state: 'refused', reason: shown.error });
  assert.deepEqual(moveBegun(a, request.id), { value: undefined });
  assert.equal(hostOf(a, slug), 'machine-a');
});

test('ledger task move --request naming another task than its request writes refused and moves neither', async (t) => {
  const slug = 'mv-by-other-slug';
  const asked = `${slug}-asked`;
  const { a, b, bare } = await owned(t, slug);
  const request = requested(a, b, asked);
  answer(a, request, 'delivering');
  sync(a);

  const shown = failedJson(await moveBy(a.m, slug, 'machine-b', request.id));

  assert.deepEqual(shown, { ok: false, error: `The move request ${request.id} moves ${asked}@${APP_KEY}, not ${slug}, so ${slug} was not moved.`, code: 'move-refused' });
  const result = resultOn(bare, request.id);
  assert.deepEqual({ state: result?.state, reason: result?.reason }, { state: 'refused', reason: shown.error });
  assert.deepEqual(moveBegun(a, request.id), { value: undefined });
  assert.equal(hostOf(a, slug), 'machine-a');
});

test('ledger task move --request whose refused result the clone cannot commit does not say it is kept', async (t) => {
  const slug = 'mv-by-uncommitted';
  const { a, b, bare } = await owned(t, slug);
  const request = delivered(a, b, slug);
  await ledgerOkHere(a.m, 'task', 'park', slug, '--reason', 'Waits for review.');
  renameSync(bare, `${bare}.away`);
  const lock = path.join(a.m.clone, '.git/index.lock');
  writeFileSync(lock, '');

  const message = failed(await moveBy(a.m, slug, 'machine-b', request.id, { json: false }));

  rmSync(lock);
  renameSync(`${bare}.away`, bare);
  assert.match(message, /is parked, so it was not moved/);
  assert.match(message, /not on the remote/);
});

test('a move request goes from B to A and back: one delivery, the move, and the wait on B gives moved from the result A wrote', async (t) => {
  const slug = 'mv-end-to-end';
  const { a, b } = await owned(t, slug);
  const request = requested(a, b, slug);
  const fake = fakeT3();

  pickUp(a, fake.t3);
  pickUp(a, fake.t3);
  const ran = await runHere(a.m, ['task', 'move', '--request', request.id, '--session', 'a-session', '--json', '--', `${slug}@${APP_KEY}`]);

  assert.deepEqual(fake.delivered, [{ thread: 'thread-a', text: moveLine(slug, request.id) }]);
  assert.equal(ran.status, 0, `${ran.stdout}${ran.stderr}`);
  assert.deepEqual(waitOn(b, request), { status: 'moved' });
  sync(b);
  assert.equal(hostOf(b, slug), 'machine-b');
});

/**
 * Makes the pre-push hook of the app checkout on `m` claim `slug` for `session`, as a session that takes the task while
 * ledger task move pushes its branch.
 */
function claimOnPush(m: Machine, slug: string, session: string): void {
  const script = path.join(m.h, 'claim-on-push.mjs');
  const args = [LEDGER_BIN, 'task', 'claim', slug, '--session', session, '--take-over'];
  writeFileSync(
    script,
    `import { spawnSync } from 'node:child_process';\nspawnSync(${JSON.stringify(args[0])}, ${JSON.stringify(args.slice(1))}, { cwd: ${JSON.stringify(m.app)}, env: ${JSON.stringify(quietEnv(m))}, stdio: 'ignore' });\n`,
  );
  const hook = path.join(m.app, '.git/hooks/pre-push');
  writeFileSync(hook, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)}\n`);
  chmodSync(hook, 0o755);
}

/** The host the record of `slug` names, as `side` reads it in its clone. */
const hostOf = (side: Side, slug: string): string | undefined => within(side, ({ store }) => parseLedger(store.active.read(APP_KEY, slug)?.text ?? '').location.host);

// ----------------------------------------------------------------------------------------------------- the wait

/** Writes `state` as A's result of `request`: a claim, or a final result over none. */
function answer(a: Side, request: MoveRequest, state: ResultState, fields: Partial<MailboxResult> = {}): void {
  const result = resultFor({ request, host: 'machine-a' }, state, { destination: request.destination, ...fields });
  const written = within(a, (context) => (state === 'delivering' ? claim(context, result, { request }) : pushResult(context, result, 'none', request)));
  assert.ok(written.kind === 'claimed' || written.kind === 'pushed', JSON.stringify(written));
}

function waitOn(b: Side, request: MoveRequest, { destination = request.destination, then = (): void => {} } = {}): MoveWait {
  return within(b, (context) =>
    waitForMove(context, {
      id: request.id,
      owner: request.to,
      destination,
      deadline: request.deadline,
      pollMs: 5 * MINUTE,
      clock: b.clock,
      wait: (ms) => {
        b.clock.advance(ms);
        then();
      },
    }),
  );
}

test('the wait gives moved once a moved result of the id and destination lands', async (t) => {
  const slug = 'mv-wait-moved';
  const { a, b } = await owned(t, slug);
  const request = requested(a, b, slug);
  let polls = 0;

  const waited = waitOn(b, request, { then: () => (polls++ === 0 ? answer(a, request, 'moved') : undefined) });

  assert.deepEqual(waited, { status: 'moved' });
  assert.equal(polls, 1);
});

test('the wait gives each other outcome as a refusal with its reason', async (t) => {
  const slug = 'mv-wait-refused';
  const { a, b } = await owned(t, slug);
  const outcomes: [ResultState, Partial<MailboxResult>, string][] = [
    ['refused', { reason: 'mv-wait-refused is parked, so it was not moved.' }, 'mv-wait-refused is parked, so it was not moved.'],
    ['denied', { check: 'task', reason: 'not active here' }, 'denied'],
    ['expired', { reason: 'too late' }, 'expired'],
    ['unsynced', { reason: 'the push failed' }, 'moved, waiting to sync; start again once it lands'],
  ];
  for (const [state, fields, reason] of outcomes) {
    const request = requested(a, b, slug);
    answer(a, request, state, fields);
    assert.deepEqual(waitOn(b, request), { status: 'refused', reason }, state);
  }
});

test('the wait refuses a moved result that names another destination', async (t) => {
  const slug = 'mv-wait-elsewhere';
  const { a, b } = await owned(t, slug);
  const request = requested(a, b, slug);
  answer(a, request, 'moved', { destination: 'machine-c' });

  const waited = waitOn(b, request);

  assert.equal(waited.status, 'refused');
  assert.match((waited as { reason: string }).reason, /machine-c/);
});

test('the wait gives unknown when a claim is still the last state at the deadline and its grace, and expired when no result came', async (t) => {
  const slug = 'mv-wait-unknown';
  const { a, b } = await owned(t, slug);
  const claimed = requested(a, b, slug);
  const silent = requested(a, b, slug);
  answer(a, claimed, 'delivering');

  assert.deepEqual(waitOn(b, claimed), { status: 'refused', reason: 'unknown' });
  assert.ok(b.clock.now().getTime() >= Date.parse(claimed.deadline) + 3 * MINUTE, 'it waited out the grace');
  assert.deepEqual(waitOn(b, silent), { status: 'refused', reason: 'expired' });
});

test('the wait gives unknown when the result at the deadline and its grace cannot be read', async (t) => {
  const slug = 'mv-wait-unreadable';
  const { a, b } = await owned(t, slug);
  const request = requested(a, b, slug);
  const other = plainClone(a.m);
  mkdirSync(path.join(other, 'results/machine-a'), { recursive: true });
  writeFileSync(path.join(other, `results/machine-a/${request.id}.json`), '{ "not": "a result" }\n');
  pushFrom(a.m, other, 'a result no reader takes');

  assert.deepEqual(waitOn(b, request), { status: 'refused', reason: 'unknown' });
});

// ------------------------------------------------------------------------------------------------------ the route

test('a move goes by the mailbox only when both host records have a mailbox', async (t) => {
  const slug = 'mv-route';
  const { a, b } = await owned(t, slug);

  assert.equal(within(b, (context) => moveRoute(context, 'machine-a', 'machine-b')), 'mailbox');
  serving(a, 'machine-a', false);
  sync(b);
  assert.equal(within(b, (context) => moveRoute(context, 'machine-a', 'machine-b')), 'in-session');
  assert.equal(within(b, (context) => moveRoute(context, 'machine-b', 'machine-a')), 'in-session');
});

// ---------------------------------------------------------------------------------------------------- the report

test('the requester reports moved, unsynced and refused each in its own words', async (t) => {
  const slug = 'mv-report';
  const { a, b } = await owned(t, slug);
  const about = (request: MoveRequest): string => `Mailbox: the move request ${request.id} for ${slug}@${APP_KEY} on machine-a`;
  const outcomes: [ResultState, Partial<MailboxResult>, (request: MoveRequest) => string][] = [
    ['moved', {}, (request) => `${about(request)} moved it to machine-b.`],
    ['unsynced', { reason: 'the push failed' }, (request) => `${about(request)}: moved, waiting to sync; start again once it lands.`],
    ['refused', { reason: `${slug} is parked, so it was not moved.` }, (request) => `${about(request)} was refused on machine-a: ${slug} is parked, so it was not moved.`],
  ];
  const requests = outcomes.map(([state, fields]) => {
    const request = requested(a, b, slug);
    answer(a, request, state, fields);
    return request;
  });
  sync(b);

  within(b, (context) => reportRequests(context, b.clock.now(), { t3: { deliverMessage: () => ({ kind: 'sent' }) } }));

  outcomes.forEach(([state, , text], index) => {
    const request = requests[index];
    const done = within(b, () => withLaunchLog(b.m.h, request.id, (log) => log.readReports().report?.text));
    assert.deepEqual(done, { value: text(request) }, state);
  });
});

test('a move report kept as a record says whether the operator asked', async (t) => {
  const slug = 'mv-report-record';
  const { a, b, bare } = await owned(t, slug);
  const sent = within(b, (context) => requestMove(context, { task: { repo: APP_KEY, slug }, destination: 'machine-b', operator: true, to: 'machine-a', thread: null }));
  assert.equal(sent.kind, 'requested', JSON.stringify(sent));
  const { request } = sent as { request: MoveRequest };
  sync(a);
  answer(a, request, 'moved');
  sync(b);

  within(b, (context) => reportRequests(context, b.clock.now(), { t3: { deliverMessage: () => ({ kind: 'sent' }) } }));

  const files = remoteFiles(bare).filter((file) => file.startsWith('messages/machine-b/') && file.includes(request.id));
  assert.equal(files.length, 1, JSON.stringify(remoteFiles(bare)));
  const kept = parseMessage(remoteText(bare, files[0]));
  assert.ok(!('problem' in kept) && kept.kind === 'report', JSON.stringify(kept));
  assert.equal(kept.operator, true);
});

