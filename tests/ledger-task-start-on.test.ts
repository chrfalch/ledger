// LLP 0004 "Each machine starts its own threads": `ledger task start --on <host>` starts a task on another machine. With
// no mailbox on one side, as the memory store has none, the start line goes back to the T3 hook to launch over MCP.
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { setLocationBullet } from '../tools/ledger/edit.js';
import type { Start, StartParent } from '../tools/ledger/format.js';
import type { HostRecord } from '../tools/ledger/hosts.js';
import { launchLogFile, withLaunchLog, type LaunchHistory } from '../tools/ledger/mailbox-local.js';
import { badRequiresText } from '../tools/ledger/requires.js';
import { reserveStart } from '../tools/ledger/start-reservation.js';
import { dropReservedStart, startTask, type StartResult } from '../tools/ledger/start-task.js';
import type { LedgerStore } from '../tools/ledger/store.js';
import { backlogTask, ok, THIS_HOST } from './ledger-core-fixtures.js';
import { ENVIRONMENT, fakeT3, heldElsewhere, inside, jsonOf, ledgerOf, liveStart, MINUTE, NOW, recordCheckout, recordParentThread, seedStart, SESSION, world, type World } from './ledger-task-start-shared.js';

const THERE = 'host-b';
const B_APP = '/Users/b/repos/app';
const IN_THREAD = { CLAUDE_CODE_SESSION_ID: SESSION, T3CODE_THREAD_ID: 'thread-a' };
const IN_SESSION = { CLAUDE_CODE_SESSION_ID: SESSION };

const fixLogin = (w: World): void => void backlogTask(w.h, w.app, { slug: 'fix-login' }, { store: w.store });

/** Host B's record, with no mailbox, naming its checkout of app unless `fields` say otherwise. */
const recordB = (w: World, fields: Partial<HostRecord> = {}): void =>
  w.store.hosts.write({ host: THERE, claims: [], repos: { [w.key]: B_APP }, reposFolder: '/Users/b/repos', writtenAt: NOW, ...fields });

/** startTask of fix-login on `on`, as a caller with `env` calls it. */
const startOn = (w: World, on: string, { env = IN_THREAD, t3 = fakeT3() }: { env?: NodeJS.ProcessEnv; t3?: ReturnType<typeof fakeT3> } = {}): StartResult =>
  inside(w, { env }, (context) => startTask(context, { name: 'fix-login' }, { on }, t3));

function as<S extends StartResult['status']>(result: StartResult, status: S): Extract<StartResult, { status: S }> {
  assert.equal(result.status, status, JSON.stringify(result));
  return result as Extract<StartResult, { status: S }>;
}

function launchLog(w: World, id: string): LaunchHistory {
  const read = withLaunchLog(w.h, id, (log) => log.read());
  assert.notEqual(read, 'busy');
  return (read as { value: LaunchHistory }).value;
}

const startBlock = (w: World) => ledgerOf(w, 'fix-login').location.start;

/** `opened` with `before` run right ahead of its first update of a backlog record. */
function beforeFirstUpdate(opened: LedgerStore, before: () => void): LedgerStore {
  let fired = false;
  const update: LedgerStore['backlog']['update'] = (repo, slug, change) => {
    if (!fired) {
      fired = true;
      before();
    }
    return opened.backlog.update(repo, slug, change);
  };
  return { ...opened, backlog: { ...opened.backlog, update } };
}

/** `opened` with `after` run right once its first update of a backlog record, the reservation, is written. */
function afterFirstUpdate(opened: LedgerStore, after: () => void): LedgerStore {
  let fired = false;
  const update: LedgerStore['backlog']['update'] = (repo, slug, change) => {
    const written = opened.backlog.update(repo, slug, change);
    if (!fired) {
      fired = true;
      after();
    }
    return written;
  };
  return { ...opened, backlog: { ...opened.backlog, update } };
}

/** Puts a line in the launch log of `id` that its reader refuses, so each later read of it throws. */
function breakLaunchLog(w: World, id: string): void {
  const file = launchLogFile(w.h, id);
  mkdirSync(path.dirname(file), { recursive: true });
  appendFileSync(file, 'not a log entry\n');
}

const PARENT: StartParent = { repoKey: 'github.com/me/app', slug: 'epic', thread: 'thread-epic', environment: ENVIRONMENT };

/** A start block that ran out a minute ago, after a launch on `host` that may have opened a thread. */
const expiredLaunch = (w: World, fields: Partial<Start>): Start => {
  const now = w.clock.now().getTime();
  return liveStart(w, { state: 'launching', caller: 'thread-old', since: new Date(now - 11 * MINUTE).toISOString(), attempt: new Date(now - 11 * MINUTE).toISOString(), expires: new Date(now - MINUTE).toISOString(), ...fields });
};

// ------------------------------------------------------------------------------------------------ the MCP fallback

test('task start --on a machine with no mailbox reserves the task for it, records the MCP path, and gives the start line to launch there', (t) => {
  const w = world(t);
  fixLogin(w);
  recordB(w);
  const t3 = fakeT3();

  const relay = as(startOn(w, THERE, { t3 }), 'relay');

  assert.deepEqual(relay, { status: 'relay', slug: 'fix-login', repo: w.key, host: THERE, start: relay.start, expires: startBlock(w)?.expires, line: `go fix-login@${w.key} #start:${relay.start}`, root: B_APP });
  assert.deepEqual([startBlock(w)?.id, startBlock(w)?.state, startBlock(w)?.host, startBlock(w)?.caller], [relay.start, 'reserved', THERE, 'thread-a']);
  assert.equal(launchLog(w, relay.start).path, 'mcp');
  assert.deepEqual(t3.calls, { started: [], looked: [], sent: [] }, 'nothing is launched on this machine');
});

test('task start --on --json gives the relay with the start line', async (t) => {
  const w = world(t);
  fixLogin(w);
  recordB(w);

  const relay = jsonOf(await w.runWith(w.h, { clock: w.clock, env: IN_THREAD }, 'task', 'start', 'fix-login', '--on', THERE, '--json'));

  assert.equal(relay.status, 'relay', JSON.stringify(relay));
  assert.equal(relay.line, `go fix-login@${w.key} #start:${String(relay.start)}`);
});

test('a start id the launch log sends by the mailbox is never relayed over MCP, and its reservation is kept', (t) => {
  const w = world(t);
  fixLogin(w);
  recordB(w);
  seedStart(w, 'fix-login', liveStart(w, { id: 'Mailed-1', host: THERE, caller: 'thread-a' }));
  withLaunchLog(w.h, 'Mailed-1', (log) => log.recordPath('mailbox'));

  const refused = as(startOn(w, THERE), 'refused');

  assert.match(refused.reason, /mailbox/);
  assert.equal(startBlock(w)?.id, 'Mailed-1');
});

test('a second start --on of the same caller, while its first relay may be out, relays nothing more', (t) => {
  const w = world(t);
  fixLogin(w);
  recordB(w);

  const first = as(startOn(w, THERE), 'relay');
  const second = as(startOn(w, THERE), 'starting');

  assert.deepEqual(second, { status: 'starting', slug: 'fix-login', repo: w.key, host: THERE });
  assert.equal(startBlock(w)?.id, first.start);
});

test('two start --on runs of one caller that both read the task before either reserves it relay its start once: the other finds it under way', (t) => {
  const w = world(t);
  fixLogin(w);
  recordB(w);
  let inner: StartResult | undefined;

  const outer = inside(w, { env: IN_THREAD, store: (opened) => beforeFirstUpdate(opened, () => (inner = startOn(w, THERE))) }, (context) =>
    startTask(context, { name: 'fix-login' }, { on: THERE }, fakeT3()),
  );

  assert.ok(inner !== undefined, 'the second run did not run between the read and the reservation of the first');
  const relayed = [inner, outer].filter((result) => result.status === 'relay');
  assert.equal(relayed.length, 1, JSON.stringify([inner, outer]));
  assert.deepEqual([inner, outer].find((result) => result.status !== 'relay'), { status: 'starting', slug: 'fix-login', repo: w.key, host: THERE });
  assert.equal(launchLog(w, as(relayed[0], 'relay').start).attempts.length, 1);
});

test('a start --on of one caller that runs while its relay to another machine is out leaves that relay\'s reservation', (t) => {
  const w = world(t);
  fixLogin(w);
  recordB(w);
  w.store.hosts.write({ host: 'host-c', claims: [], repos: { [w.key]: '/Users/c/repos/app' }, writtenAt: NOW });
  let inner: StartResult | undefined;

  const outer = inside(w, { env: IN_THREAD, store: (opened) => beforeFirstUpdate(opened, () => (inner = startOn(w, THERE))) }, (context) =>
    startTask(context, { name: 'fix-login' }, { on: 'host-c' }, fakeT3()),
  );

  const relay = as(inner ?? assert.fail('the second run did not run'), 'relay');
  const { reason } = as(outer, 'refused');
  assert.match(reason, new RegExp(`fix-login is reserved for ${THERE} by an earlier start of this caller`));
  assert.doesNotMatch(reason, /may have opened a thread/);
  assert.deepEqual([startBlock(w)?.id, startBlock(w)?.host], [relay.start, THERE]);
});

test('a start --on of one caller that resumes the reservation of its first start, refused before that start relayed it, leaves that reservation for its relay', (t) => {
  const w = world(t);
  fixLogin(w);
  recordB(w);
  w.store.hosts.write({ host: 'host-c', claims: [], repos: { [w.key]: '/Users/c/repos/app' }, writtenAt: NOW });
  let first: Start | undefined;
  const reserveFirst = (): void => {
    const reservation = inside(w, { env: IN_THREAD }, (context) => reserveStart(context, { repo: w.key, slug: 'fix-login' }, { host: THERE, caller: 'thread-a', parent: PARENT, inPlace: false }));
    first = reservation.kind === 'reserved' ? reservation.start : assert.fail(JSON.stringify(reservation));
  };

  const second = inside(w, { env: IN_THREAD, store: (opened) => beforeFirstUpdate(opened, reserveFirst) }, (context) => startTask(context, { name: 'fix-login' }, { on: 'host-c' }, fakeT3()));

  assert.match(as(second, 'refused').reason, new RegExp(`fix-login is reserved for ${THERE} by an earlier start of this caller`));
  assert.deepEqual(startBlock(w), first);
  assert.equal(as(startOn(w, THERE), 'relay').start, first?.id);
});

test('a start --on whose reservation turned out a takeover of a start that may have opened a thread there relays nothing, and keeps that start\'s id', (t) => {
  const w = world(t);
  fixLogin(w);
  recordB(w);
  const expired = expiredLaunch(w, { id: 'There-1', host: THERE });

  const result = inside(w, { env: IN_THREAD, store: (opened) => beforeFirstUpdate(opened, () => seedStart(w, 'fix-login', expired)) }, (context) =>
    startTask(context, { name: 'fix-login' }, { on: THERE }, fakeT3()),
  );

  assert.match(as(result, 'refused').reason, /could open a second one/);
  assert.deepEqual([startBlock(w)?.id, startBlock(w)?.state, startBlock(w)?.thread], ['There-1', 'launching', undefined]);
  assert.deepEqual(launchLog(w, 'There-1').attempts, []);
});

test('a start --on whose reservation turned out a takeover, refused before it sent anything, puts that start back with its caller, parent and expiry, though its log holds an attempt', (t) => {
  const w = world(t);
  fixLogin(w);
  recordB(w);
  const original = expiredLaunch(w, { id: 'There-1', host: THERE, parent: PARENT });
  withLaunchLog(w.h, 'There-1', (log) => log.recordAttempt(original.attempt ?? NOW));

  const result = inside(w, { env: IN_THREAD, store: (opened) => beforeFirstUpdate(opened, () => seedStart(w, 'fix-login', original)) }, (context) =>
    startTask(context, { name: 'fix-login' }, { on: THERE }, fakeT3()),
  );

  assert.match(as(result, 'refused').reason, /could open a second one/);
  assert.deepEqual(startBlock(w), original);
});

test('a start --on whose relay claim throws hands no relay out, so its reservation is dropped and the error goes on', (t) => {
  const w = world(t);
  fixLogin(w);
  recordB(w);
  const breakIt = (): void => breakLaunchLog(w, startBlock(w)?.id ?? assert.fail('nothing reserved'));

  assert.throws(() => inside(w, { env: IN_THREAD, store: (opened) => afterFirstUpdate(opened, breakIt) }, (context) => startTask(context, { name: 'fix-login' }, { on: THERE }, fakeT3())), /cannot be read/);

  assert.equal(startBlock(w), undefined);
});

test('a relay that was dropped is never handed out again: its start gives starting, and once it expires a new start gets a new id', (t) => {
  const w = world(t);
  fixLogin(w);
  recordB(w);
  const dropped = liveStart(w, { id: 'Dropped-1', host: THERE, caller: 'thread-a' });
  seedStart(w, 'fix-login', dropped);
  withLaunchLog(w.h, 'Dropped-1', (log) => {
    log.recordPath('mcp');
    log.recordAttempt(NOW);
    log.recordDropped(NOW);
  });

  assert.deepEqual(startOn(w, THERE), { status: 'starting', slug: 'fix-login', repo: w.key, host: THERE });
  assert.deepEqual(launchLog(w, 'Dropped-1').attempts.length, 1);

  w.clock.set(new Date(Date.parse(dropped.expires) + 1).toISOString());
  assert.notEqual(as(startOn(w, THERE), 'relay').start, 'Dropped-1');
});

test('a relay whose start this caller got already, though its launch never ran, gives starting until the reservation expires', (t) => {
  const w = world(t);
  fixLogin(w);
  recordB(w);
  seedStart(w, 'fix-login', liveStart(w, { id: 'Relayed-1', host: THERE, caller: 'thread-a' }));
  withLaunchLog(w.h, 'Relayed-1', (log) => {
    log.recordPath('mcp');
    log.recordAttempt(NOW);
  });

  assert.deepEqual(startOn(w, THERE), { status: 'starting', slug: 'fix-login', repo: w.key, host: THERE });
  assert.equal(startBlock(w)?.id, 'Relayed-1');
});

test('task start --on another machine of a task whose expired start may have opened a thread on this machine is refused before it reserves, naming this machine', (t) => {
  const w = world(t);
  fixLogin(w);
  recordB(w);
  const expired = expiredLaunch(w, { id: 'Here-1', host: THIS_HOST });
  seedStart(w, 'fix-login', expired);

  const refused = as(startOn(w, THERE), 'refused');

  assert.match(refused.reason, new RegExp(`may have opened a thread on ${THIS_HOST}`));
  assert.doesNotMatch(refused.reason, new RegExp(`on ${THERE},`));
  assert.deepEqual(startBlock(w), expired);
});

test('task start --on whose start id another process on this machine holds gives starting and keeps the reservation', async (t) => {
  const w = world(t);
  fixLogin(w);
  recordB(w);
  seedStart(w, 'fix-login', liveStart(w, { id: 'Busy-1', host: THERE, caller: 'thread-a' }));
  const holder = await heldElsewhere(w.h, 'Busy-1');
  try {
    assert.deepEqual(startOn(w, THERE), { status: 'starting', slug: 'fix-login', repo: w.key, host: THERE });
  } finally {
    await holder.release();
  }
  assert.equal(startBlock(w)?.id, 'Busy-1');
});

test('task start --on a machine with no mailbox outside a T3 thread is refused, as only a T3 thread can launch there, and reserves nothing', (t) => {
  const w = world(t);
  fixLogin(w);
  recordB(w);

  const refused = as(startOn(w, THERE, { env: IN_SESSION }), 'refused');

  assert.match(refused.reason, /mailbox/);
  assert.match(refused.reason, /T3 thread/);
  assert.equal(startBlock(w), undefined);
});

test('task start --on a machine whose record names no checkout of the repo, which it cannot clone, is refused and reserves nothing', (t) => {
  const w = world(t);
  fixLogin(w);
  recordB(w, { repos: {} });

  const refused = as(startOn(w, THERE), 'refused');

  assert.match(refused.reason, new RegExp(`${THERE} has no checkout of`));
  assert.equal(startBlock(w), undefined);
});

// ------------------------------------------------------------------------------------------------------ the machine

test('task start --on this machine’s own host label starts it here, as a start with no --on does', (t) => {
  const w = world(t);
  fixLogin(w);
  recordCheckout(w, w.key, w.app);
  const t3 = fakeT3();

  const started = as(startOn(w, THIS_HOST, { t3 }), 'started');

  assert.deepEqual({ ...started, start: '' }, { status: 'started', slug: 'fix-login', repo: w.key, host: THIS_HOST, project: w.app, thread: 'thread-1', start: '' });
  assert.equal(t3.calls.started.length, 1);
});

test('task start --on a host label no record names is refused with the known hosts, and reserves nothing', (t) => {
  const w = world(t);
  fixLogin(w);
  recordCheckout(w, w.key, w.app);
  recordB(w);

  const refused = as(startOn(w, 'nowhere'), 'refused');

  assert.match(refused.reason, /nowhere/);
  assert.match(refused.reason, new RegExp(`Known hosts: .*${THERE}`));
  assert.equal(startBlock(w), undefined);
});

test('task start --on a machine that does not meet what the task requires is refused, though the operator named it', async (t) => {
  const w = world(t);
  fixLogin(w);
  recordB(w, { xcode: ['15.4'] });
  ok(await w.runWith(w.app, { clock: w.clock }, 'task', 'requires', 'fix-login', 'xcode>=16'));

  const refused = as(startOn(w, THERE), 'refused');

  assert.match(refused.reason, /needs xcode>=16, has 15\.4/);
  assert.equal(startBlock(w), undefined);
});

test('task start --on of a task whose - requires: line does not read is refused before it reserves, as ledger go there would refuse it', (t) => {
  const w = world(t);
  fixLogin(w);
  recordB(w, { xcode: ['26.0'] });
  assert.ok(w.store.backlog.update(w.key, 'fix-login', (text) => setLocationBullet(text, 'requires', 'swift>=6') ?? assert.fail('fix-login has no ## Location')));

  const refused = as(startOn(w, THERE), 'refused');

  assert.equal(refused.reason, `fix-login cannot start on ${THERE}: ${badRequiresText('swift>=6', 'fix-login')}`);
  assert.equal(startBlock(w), undefined);
});

test('task start --on of a child whose parent runs on a machine with no mailbox is refused with the parent’s rule, as the pick refuses it', async (t) => {
  const w = world(t);
  fixLogin(w);
  ok(await w.runWith(w.app, { clock: w.clock }, 'task', 'new', 'epic', '--goal', 'The parent.'));
  ok(await w.runWith(w.app, { clock: w.clock }, 'tree', 'add', 'epic', 'fix-login'));
  recordParentThread(w, 'epic', 'thread-epic', ENVIRONMENT);
  w.store.hosts.write({ host: THIS_HOST, environment: ENVIRONMENT, claims: [], repos: { [w.key]: w.app }, writtenAt: NOW });
  recordB(w, { mailbox: { commit: 'a1b2c3d', since: NOW } });

  const refused = as(startOn(w, THERE), 'refused');

  assert.equal(refused.reason, `fix-login cannot start on ${THERE}: its parent epic runs on ${THIS_HOST}, and ${THIS_HOST} has no mailbox. Its questions and its retire wake could not reach the parent. Start it on ${THIS_HOST}.`);
  assert.equal(startBlock(w), undefined);
});

test('task start --on another machine of a task active on this one is refused, with the move that hands it there', async (t) => {
  const w = world(t);
  fixLogin(w);
  recordCheckout(w, w.key, w.app);
  recordB(w);
  ok(await w.runWith(w.app, { clock: w.clock, env: IN_SESSION }, 'go', 'fix-login'));

  const refused = as(startOn(w, THERE), 'refused');

  assert.match(refused.reason, new RegExp(`ledger task move fix-login --to ${THERE}`));
});

// --------------------------------------------------------------------------------------------------- drop-start

test('task drop-start drops the reserved start of its caller, so a new start need not wait out the block', async (t) => {
  const w = world(t);
  fixLogin(w);
  recordB(w);
  const relay = as(startOn(w, THERE), 'relay');

  const kept = jsonOf(await w.runWith(w.h, { clock: w.clock, env: { CLAUDE_CODE_SESSION_ID: 'session-x', T3CODE_THREAD_ID: 'thread-x' } }, 'task', 'drop-start', `fix-login@${w.key}`, '--start', relay.start, '--json'));
  assert.equal(kept.dropped, false, 'another caller’s start was dropped');
  assert.equal(startBlock(w)?.id, relay.start);

  const dropped = jsonOf(await w.runWith(w.h, { clock: w.clock, env: IN_THREAD }, 'task', 'drop-start', `fix-login@${w.key}`, '--start', relay.start, '--json'));
  assert.equal(dropped.dropped, true, JSON.stringify(dropped));
  assert.equal(startBlock(w), undefined);

  const again = as(startOn(w, THERE), 'relay');
  assert.notEqual(again.start, relay.start);
});

test('task drop-start logs the relay of the start it drops as dropped, so nothing of the id holds a later start back', async (t) => {
  const w = world(t);
  fixLogin(w);
  recordB(w);
  const relay = as(startOn(w, THERE), 'relay');

  ok(await w.runWith(w.h, { clock: w.clock, env: IN_THREAD }, 'task', 'drop-start', `fix-login@${w.key}`, '--start', relay.start, '--json'));

  assert.deepEqual(launchLog(w, relay.start).attempts.map(({ dropped }) => dropped), [true]);
});

test('task drop-start keeps a reserved start that was never relayed, as its request may be out', async (t) => {
  const w = world(t);
  fixLogin(w);
  seedStart(w, 'fix-login', liveStart(w, { id: 'Mailed-1', host: THERE, caller: 'thread-a' }));
  withLaunchLog(w.h, 'Mailed-1', (log) => log.recordPath('mailbox'));

  const kept = jsonOf(await w.runWith(w.h, { clock: w.clock, env: IN_THREAD }, 'task', 'drop-start', `fix-login@${w.key}`, '--start', 'Mailed-1', '--json'));

  assert.equal(kept.dropped, false);
  assert.equal(startBlock(w)?.id, 'Mailed-1');
});

test('task drop-start outside T3 keeps a relayed start, though its --session spells the id of the thread that holds it', async (t) => {
  const w = world(t);
  fixLogin(w);
  recordB(w);
  const relay = as(startOn(w, THERE), 'relay');

  const kept = jsonOf(await w.runWith(w.h, { clock: w.clock, env: IN_SESSION }, 'task', 'drop-start', `fix-login@${w.key}`, '--start', relay.start, '--session', 'thread-a', '--json'));

  assert.equal(kept.dropped, false);
  assert.equal(startBlock(w)?.id, relay.start);
});

test('task drop-start keeps a start that arrived after drop-start read it, as its state is checked where the block is dropped', (t) => {
  const w = world(t);
  fixLogin(w);
  recordB(w);
  const relay = as(startOn(w, THERE), 'relay');
  const reserved = startBlock(w) ?? assert.fail('no start block');
  const arrive = (): void => seedStart(w, 'fix-login', { ...reserved, state: 'arrived', thread: 'thread-b' });

  const kept = inside(w, { env: IN_THREAD, store: (opened) => beforeFirstUpdate(opened, arrive) }, (context) => dropReservedStart(context, `fix-login@${w.key}`, relay.start));

  assert.equal(kept.dropped, false);
  assert.equal(startBlock(w)?.state, 'arrived');
  assert.deepEqual(launchLog(w, relay.start).attempts.map(({ dropped }) => dropped), [undefined]);
});

test('task drop-start keeps a start that arrived', async (t) => {
  const w = world(t);
  fixLogin(w);
  seedStart(w, 'fix-login', liveStart(w, { id: 'Arrived-1', state: 'arrived', host: THERE, caller: 'thread-a' }));

  const kept = jsonOf(await w.runWith(w.h, { clock: w.clock, env: IN_THREAD }, 'task', 'drop-start', `fix-login@${w.key}`, '--start', 'Arrived-1', '--json'));

  assert.equal(kept.dropped, false);
  assert.equal(startBlock(w)?.state, 'arrived');
});

// ------------------------------------------------------------------------------------------------ a runtime mode

test('task start --on with a runtime mode relays the start line over MCP, as the mode needs T3’s launch tool', async (t) => {
  const w = world(t);
  fixLogin(w);
  recordB(w);

  const relay = jsonOf(await w.runWith(w.h, { clock: w.clock, env: IN_THREAD }, 'task', 'start', 'fix-login', '--on', THERE, '--runtime-mode', 'full-access', '--json'));

  assert.equal(relay.status, 'relay', JSON.stringify(relay));
  assert.equal(launchLog(w, String(relay.start)).path, 'mcp');
});

test('task start with a runtime mode and no other machine is refused, as a thread here with a mode launches through T3’s tool, and reserves nothing', (t) => {
  const w = world(t);
  fixLogin(w);
  recordCheckout(w, w.key, w.app);
  const t3 = fakeT3();

  const refused = as(inside(w, { env: IN_THREAD }, (context) => startTask(context, { name: 'fix-login' }, { runtimeMode: 'full-access' }, t3)), 'refused');

  assert.match(refused.reason, /runtime mode/);
  assert.deepEqual([t3.calls.started, startBlock(w)], [[], undefined]);
});

test('task start --on with a runtime mode outside a T3 thread is refused, as only a T3 thread can launch it, and reserves nothing', (t) => {
  const w = world(t);
  fixLogin(w);
  recordB(w, { mailbox: { commit: 'a1b2c3d', since: NOW } });

  const refused = as(inside(w, { env: IN_SESSION }, (context) => startTask(context, { name: 'fix-login' }, { on: THERE, runtimeMode: 'full-access' }, fakeT3())), 'refused');

  assert.match(refused.reason, /T3 thread/);
  assert.equal(startBlock(w), undefined);
});
