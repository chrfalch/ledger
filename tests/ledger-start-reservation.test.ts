import assert from 'node:assert/strict';
import { Console } from 'node:console';
import { chmodSync, existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { reserveLaunch } from '../tools/ledger/child-launch.js';
import { setLocationBullet } from '../tools/ledger/edit.js';
import { fileStore } from '../tools/ledger/file-store.js';
import { parseLedger, parseStart, startText, type Start } from '../tools/ledger/format.js';
import { gitStore } from '../tools/ledger/git-store.js';
import { lockFile } from '../tools/ledger/lock.js';
import { localMailboxFolder, messageSha256, withLaunchLog, type LaunchHistory, type LaunchTarget } from '../tools/ledger/mailbox-local.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import { mergeRecords } from '../tools/ledger/record-merge.js';
import { parseRecord, readRecordJson, recordJson, renderRecord, type TaskRecord } from '../tools/ledger/record.js';
import { Collected, inRun } from '../tools/ledger/run-io.js';
import { sqliteStore } from '../tools/ledger/sqlite-store.js';
import { dropStart, holdsTask, launchStart, limitStartSyncForTests, markArrived, markLaunching, recordStartThread, RELAUNCH_MS, reserveStart, type Launch, type Reservation, type StartT3, type StartTask } from '../tools/ledger/start-reservation.js';
import { startTask } from '../tools/ledger/start-task.js';
import type { Change, LedgerStore } from '../tools/ledger/store.js';
import { startMarker } from '../tools/ledger/t3-client.js';
import { allowRemoteForTests, syncLedgers } from '../tools/ledger/sync.js';
import type { Context } from '../tools/ledger/write.js';
import { fakeClock, home, ledgerText, noSqlite, ok, runInProcessWith, THIS_HOST, type FakeClock } from './ledger-core-fixtures.js';
import { answerGh, APP_KEY, holdUntil, ledgerOkHere, machine, quietEnv, remote, remoteText, setUpHere, type Machine } from './ledger-git-fixtures.js';
import { remoteHook } from './ledger-git-store-shared.js';

const MINUTE = 60_000;
const EXPIRED = 10 * MINUTE + 1;
const KEY = 'github.com/me/app';
const PROJECT = 'app-project';
const MESSAGE = 'go fix-login@github.com/me/app';

// ------------------------------------------------------------------------------------------------------------ fakes

type StartAnswer = ReturnType<StartT3['startThread']>;
type FindAnswer = ReturnType<StartT3['findStartThread']>;
type AddAnswer = ReturnType<StartT3['addProject']>;
type Calls = { started: { project: string; message: string; key?: string }[]; looked: { project: string; id: string; since: string }[] };

/**
 * A t3 that notes each call; `start`, `find` and `add` answer them, and may throw, as a crash does. `order` holds each
 * lookup, project add and start, as `look <project>`, `add <root>` and `start <project>`, in the order they ran.
 */
function fakeT3({ start, find, add }: { start?: () => StartAnswer; find?: () => FindAnswer; add?: () => AddAnswer } = {}): StartT3 & { calls: Calls; order: string[] } {
  const calls: Calls = { started: [], looked: [] };
  const order: string[] = [];
  return {
    calls,
    order,
    addProject: (root) => {
      order.push(`add ${root}`);
      return add?.() ?? { kind: 'added' };
    },
    startThread: (project, message, opts = {}) => {
      order.push(`start ${project}`);
      calls.started.push({ project, message, ...(opts.idempotencyKey === undefined ? {} : { key: opts.idempotencyKey }) });
      return start?.() ?? { kind: 'started', threadId: `thread-${calls.started.length}` };
    },
    findStartThread: (project, id, since) => {
      order.push(`look ${project}`);
      calls.looked.push({ project, id, since });
      return find?.() ?? { kind: 'none' };
    },
  };
}

/** Where ledger code runs: a HOME, the store it opens there, the environment and the clock of the run. */
type Side = { h: string; env: NodeJS.ProcessEnv; clock: FakeClock; open: () => LedgerStore };

function within<T>(side: Side, work: (context: Context) => T): T {
  return inRun({ env: side.env, console: new Console(new Collected()), clock: side.clock }, () => {
    const store = side.open();
    try {
      return work({ paths: ledgerPaths(side.h), cwd: side.h, store });
    } finally {
      store.close?.();
    }
  });
}

const fileTask = (store: LedgerStore, repo = KEY): StartTask => {
  store.backlog.create(repo, 'fix-login', ledgerText({ slug: 'fix-login' }));
  return { repo, slug: 'fix-login' };
};

function fileSide(t: TestContext): { side: Side; task: StartTask } {
  const h = home(t);
  const side: Side = { h, env: { ...process.env, HOME: h }, clock: fakeClock(new Date().toISOString()), open: () => fileStore(ledgerPaths(h)) };
  return { side, task: within(side, ({ store }) => fileTask(store)) };
}

const reserve = (side: Side, task: StartTask, caller: string, { host = THIS_HOST, inPlace = false } = {}): Reservation =>
  within(side, (context) => reserveStart(context, task, { host, caller, inPlace }));

const reserved = (reservation: Reservation): Start => {
  assert.equal(reservation.kind, 'reserved', JSON.stringify(reservation));
  return (reservation as { start: Start }).start;
};

const launch = (side: Side, task: StartTask, start: Pick<Start, 'id' | 'caller'>, t3: StartT3, { inPlace = false, message = MESSAGE } = {}) =>
  within(side, (context) => launchStart(context, task, start, { project: PROJECT, message, inPlace }, t3));

const storedStart = (side: Side, task: StartTask): Start | undefined =>
  within(side, ({ store }) => parseLedger((store.active.read(task.repo, task.slug) ?? store.backlog.read(task.repo, task.slug))?.text ?? '').location.start);

// ------------------------------------------------------------------------------------------------------ the block

const BLOCK: Start = { id: 'Ab3_x-9kQz2L', state: 'launched', host: 'mini-2', caller: 'thread-a', since: '2026-12-12T10:00:00.000Z', expires: '2026-12-12T10:10:00.000Z' };

test('a start block is one line that reads back as it was, with a parent link and a thread or without', () => {
  const full: Start = { ...BLOCK, parent: { repoKey: 'github.com/me/app', slug: 'tree-parent', thread: 'thread-p', environment: 'env-1' }, thread: 'thread-9' };
  for (const start of [BLOCK, full, { ...full, attempt: '2026-12-12T10:01:00.000Z' }, { ...BLOCK, state: 'reserved' as const }]) {
    const line = startText(start);
    assert.doesNotMatch(line, /\n/);
    assert.deepEqual(parseStart(line), start);
  }
  assert.equal(parseStart('not a start'), undefined);
  assert.equal(parseStart(startText(BLOCK).replace('launched', 'flying')), undefined);
});

test('a task record keeps its start block through Markdown and JSON, and the plugin reader reads it', () => {
  const markdown = ledgerText({ slug: 'fix-login' }).replace('- design refs: none', `- design refs: none\n- start: ${startText(BLOCK)}`);
  const record = parseRecord(markdown);
  assert.deepEqual(record.start, BLOCK);
  assert.deepEqual(parseRecord(renderRecord(record)), record);
  assert.deepEqual(readRecordJson(recordJson(record), 'fix-login.json').start, BLOCK);
  assert.deepEqual(parseLedger(renderRecord(record)).location.start, BLOCK);
  assert.throws(() => readRecordJson(recordJson({ ...record, start: { ...BLOCK, state: 'flying' } as unknown as Start }), 'fix-login.json'), /start\.state/);
});

// ------------------------------------------------------------------------------------------------------ the merge

test('the merge of a start block both sides changed', async (t) => {
  const base = parseRecord(ledgerText({ slug: 'fix-login' }));
  const now = new Date('2026-12-12T10:05:00.000Z');
  const live = (id: string, state: Start['state'] = 'reserved', extra: Partial<Start> = {}): Start => ({ ...BLOCK, id, state, ...extra });
  const old = (id: string): Start => ({ ...BLOCK, id, state: 'reserved', expires: '2026-12-12T10:01:00.000Z' });
  const merged = (remote: Start | undefined, local: Start | undefined, from: TaskRecord = base): Start | undefined => {
    const result = mergeRecords(from, { ...from, start: remote }, { ...from, start: local }, now);
    assert.ok(result.ok, JSON.stringify(result));
    return (result as { record: TaskRecord }).record.start;
  };
  const withStart = (start: Start): TaskRecord => ({ ...base, start });

  await t.test('one id: the later state, with a thread from either side', () => {
    assert.deepEqual(merged(live('one', 'launching'), live('one', 'arrived'), withStart(live('one'))), live('one', 'arrived'));
    assert.deepEqual(merged(live('one', 'launched', { thread: 't-1' }), live('one', 'arrived'), withStart(live('one'))), live('one', 'arrived', { thread: 't-1' }));
    assert.deepEqual(merged(live('one', 'arrived'), live('one', 'launched', { thread: 't-1' }), withStart(live('one'))), live('one', 'arrived', { thread: 't-1' }));
  });
  await t.test('one id in one state: the upstream side', () => {
    assert.deepEqual(merged(live('one', 'launching', { caller: 'up' }), live('one', 'launching', { caller: 'here' }), withStart(old('one'))), live('one', 'launching', { caller: 'up' }));
  });
  await t.test('two ids: the live one', () => {
    assert.deepEqual(merged(old('up'), live('here')), live('here'));
    assert.deepEqual(merged(live('up'), old('here')), live('up'));
    assert.deepEqual(merged(undefined, live('here'), withStart(old('gone'))), live('here'));
  });
  await t.test('an expired launching block and a live other id: a takeover that keeps the old id, so its thread can be found', () => {
    const stale: Start = { ...BLOCK, id: 'old', state: 'launching', since: '2026-12-12T09:50:00.000Z', expires: '2026-12-12T10:01:00.000Z', attempt: '2026-12-12T09:51:00.000Z' };
    const fresh: Start = { ...BLOCK, id: 'new', state: 'reserved', host: 'mini-9', caller: 'caller-b', since: '2026-12-12T10:04:00.000Z', expires: '2026-12-12T10:14:00.000Z' };
    const taken: Start = { ...stale, caller: 'caller-b', expires: fresh.expires };
    assert.deepEqual(merged(stale, fresh), taken);
    assert.deepEqual(merged(fresh, stale), taken);
    assert.deepEqual(merged({ ...stale, state: 'launched', thread: 't-1' }, fresh), { ...taken, state: 'launched', thread: 't-1' });
    assert.deepEqual(merged({ ...stale, state: 'arrived' }, fresh), fresh, 'an arrived block is done');
  });
  await t.test('a live block that may have a thread is never taken over: it stays as it is', () => {
    const stale = (state: Start['state'], extra: Partial<Start> = {}): Start => ({ ...BLOCK, id: 'old', state, since: '2026-12-12T09:50:00.000Z', expires: '2026-12-12T10:01:00.000Z', attempt: '2026-12-12T09:51:00.000Z', ...extra });
    const launchedLive = live('m', 'launched', { thread: 't-m', attempt: '2026-12-12T10:02:00.000Z' });
    const launchingLive = live('m', 'launching', { attempt: '2026-12-12T10:02:00.000Z' });
    assert.deepEqual(merged(launchedLive, stale('launching')), launchedLive);
    assert.deepEqual(merged(stale('launching'), launchedLive), launchedLive);
    assert.deepEqual(merged(launchingLive, stale('launched', { thread: 't-old' })), launchingLive);
    assert.deepEqual(merged(stale('launched', { thread: 't-old' }), launchingLive), launchingLive);
  });
  await t.test('two ids, both live or neither: one that may have a thread wins over one that cannot have', () => {
    const launching = live('l', 'launching', { attempt: '2026-12-12T10:02:00.000Z' });
    assert.deepEqual(merged(live('r'), launching), launching);
    assert.deepEqual(merged(launching, live('r')), launching);
    const expiredLaunching: Start = { ...old('l'), state: 'launching', attempt: '2026-12-12T09:59:00.000Z' };
    assert.deepEqual(merged(old('r'), expiredLaunching), expiredLaunching);
    assert.deepEqual(merged(expiredLaunching, old('r')), expiredLaunching);
    assert.deepEqual(merged(undefined, expiredLaunching, withStart(old('gone'))), expiredLaunching);
  });
  await t.test('two ids, both live: the upstream side', () => {
    assert.deepEqual(merged(live('up'), live('here')), live('up'));
  });
  await t.test('two ids, neither live: the upstream side', () => {
    assert.deepEqual(merged(old('up'), old('here')), old('up'));
    assert.deepEqual(merged(old('up'), { ...live('here'), state: 'arrived' }), old('up'));
  });
});

// ---------------------------------------------------------------------------------------------- file and SQLite

test('file store: of two callers, the first reserves and the second is told the start is on; the first again resumes it', (t) => {
  const { side, task } = fileSide(t);
  const first = reserved(reserve(side, task, 'caller-a'));
  assert.match(first.id, /^[A-Za-z0-9_-]{12}$/);
  assert.equal(first.state, 'reserved');
  assert.equal(first.host, THIS_HOST);
  assert.equal(Date.parse(first.expires) - Date.parse(first.since), 10 * MINUTE);

  assert.deepEqual(reserve(side, task, 'caller-b'), { kind: 'starting', start: first });
  assert.deepEqual(reserve(side, task, 'caller-a'), { kind: 'reserved', start: first, pushed: true });
  assert.deepEqual(storedStart(side, task), first);
});

test('SQLite store: of two callers, the second is told the start is on', { skip: noSqlite }, (t) => {
  const h = home(t);
  const side: Side = { h, env: { ...process.env, HOME: h }, clock: fakeClock(new Date().toISOString()), open: () => sqliteStore(ledgerPaths(h)) };
  writeFileSync(path.join(h, '.claude/ledger-settings.json'), JSON.stringify({ storage: 'sqlite' }));
  const task = within(side, ({ store }) => fileTask(store));
  const first = reserved(reserve(side, task, 'caller-a'));
  assert.deepEqual(reserve(side, task, 'caller-b'), { kind: 'starting', start: first });
});

// ------------------------------------------------------------------------------------------------------- crashes

test('a crash after the reservation: another caller is told the start is on, and once it expires the next start launches once', (t) => {
  const { side, task } = fileSide(t);
  const first = reserved(reserve(side, task, 'caller-a'));
  assert.equal(reserve(side, task, 'caller-b').kind, 'starting');

  side.clock.advance(EXPIRED);
  const next = reserved(reserve(side, task, 'caller-b'));
  assert.notEqual(next.id, first.id, 'an expired reservation that launched nothing is replaced');
  const t3 = fakeT3();
  assert.deepEqual(launch(side, task, next, t3), { kind: 'launched', threadId: 'thread-1', existing: false });
  assert.deepEqual(t3.calls.started, [{ project: PROJECT, message: `${MESSAGE} #start:${next.id}`, key: next.id }]);
  assert.deepEqual(t3.calls.looked, []);
  assert.deepEqual(storedStart(side, task), { ...next, state: 'launched', attempt: side.clock.now().toISOString(), thread: 'thread-1' });
});

test('a crash during the launch: the next start takes the reservation over with its id, and finds the thread it opened', (t) => {
  const { side, task } = fileSide(t);
  const first = reserved(reserve(side, task, 'caller-a'));
  assert.throws(() => launch(side, task, first, fakeT3({ start: () => { throw new Error('crashed'); } })), /crashed/);
  assert.equal(storedStart(side, task)?.state, 'launching');
  assert.equal(reserve(side, task, 'caller-b').kind, 'starting', 'a live launching reservation holds');

  side.clock.advance(EXPIRED);
  const taken = reserved(reserve(side, task, 'caller-b'));
  assert.equal(taken.id, first.id);
  assert.equal(taken.state, 'launching');
  assert.equal(taken.caller, 'caller-b');
  assert.equal(taken.since, first.since, 'the lookup still covers the first attempt');
  assert.equal(Date.parse(taken.expires), side.clock.now().getTime() + 10 * MINUTE);

  const t3 = fakeT3({ find: () => ({ kind: 'found', threadId: 'thread-old' }) });
  assert.deepEqual(launch(side, task, taken, t3), { kind: 'launched', threadId: 'thread-old', existing: true });
  assert.deepEqual(t3.calls.looked, [{ project: PROJECT, id: first.id, since: first.since }]);
  assert.deepEqual(t3.calls.started, []);
  assert.deepEqual(storedStart(side, task), { ...taken, state: 'launched', thread: 'thread-old' });
});

test('a crash during the launch that opened no thread: the next start launches once, with the first id', (t) => {
  const { side, task } = fileSide(t);
  const first = reserved(reserve(side, task, 'caller-a'));
  assert.throws(() => launch(side, task, first, fakeT3({ start: () => { throw new Error('crashed'); } })));
  side.clock.advance(EXPIRED);
  const taken = reserved(reserve(side, task, 'caller-b'));

  const t3 = fakeT3();
  assert.deepEqual(launch(side, task, taken, t3), { kind: 'launched', threadId: 'thread-1', existing: false });
  assert.equal(t3.calls.looked.length, 1);
  assert.deepEqual(t3.calls.started, [{ project: PROJECT, message: `${MESSAGE} #start:${first.id}`, key: first.id }]);
});

test('a lookup that fails launches nothing and keeps the reservation launching', (t) => {
  const { side, task } = fileSide(t);
  const first = reserved(reserve(side, task, 'caller-a'));
  launch(side, task, first, fakeT3({ start: () => ({ kind: 'unknown', message: 't3 timed out' }) }));
  const t3 = fakeT3({ find: () => ({ kind: 'failed', exitCode: 3, message: 'no environment' }) });
  assert.deepEqual(launch(side, task, first, t3), { kind: 'failed', exitCode: 3, message: 'no environment' });
  assert.deepEqual(t3.calls.started, []);
  assert.equal(storedStart(side, task)?.state, 'launching');
});

test('a crash after the launch, before the arrival: the next start gets the thread, and launches nothing', (t) => {
  const { side, task } = fileSide(t);
  const first = reserved(reserve(side, task, 'caller-a'));
  launch(side, task, first, fakeT3());
  assert.equal(reserve(side, task, 'caller-b').kind, 'starting');

  side.clock.advance(EXPIRED);
  const taken = reserved(reserve(side, task, 'caller-b'));
  assert.deepEqual([taken.id, taken.state, taken.thread], [first.id, 'launched', 'thread-1']);
  const t3 = fakeT3();
  assert.deepEqual(launch(side, task, taken, t3), { kind: 'launched', threadId: 'thread-1', existing: true });
  assert.deepEqual(t3.calls, { started: [], looked: [] });
});

test('an arrived start blocks no new reservation, and an arrival with another id is refused', (t) => {
  const { side, task } = fileSide(t);
  const first = reserved(reserve(side, task, 'caller-a'));
  launch(side, task, first, fakeT3());
  const attempt = side.clock.now().toISOString();
  assert.deepEqual(within(side, (context) => markArrived(context, task, 'other-id')), { kind: 'mismatch', start: { ...first, state: 'launched', attempt, thread: 'thread-1' } });
  assert.deepEqual(within(side, (context) => markArrived(context, task, first.id)), { kind: 'arrived', start: { ...first, state: 'arrived', attempt, thread: 'thread-1' } });

  const next = reserved(reserve(side, task, 'caller-b'));
  assert.notEqual(next.id, first.id);
});

test('a launch of unknown outcome stays launching; a failed launch drops the reservation', (t) => {
  const { side, task } = fileSide(t);
  const first = reserved(reserve(side, task, 'caller-a'));
  assert.deepEqual(launch(side, task, first, fakeT3({ start: () => ({ kind: 'unknown', message: 't3 timed out' }) })), { kind: 'unknown', message: 't3 timed out' });
  assert.equal(storedStart(side, task)?.state, 'launching');

  const other = fileSide(t);
  const second = reserved(reserve(other.side, other.task, 'caller-a'));
  assert.deepEqual(launch(other.side, other.task, second, fakeT3({ start: () => ({ kind: 'failed', exitCode: 2, message: 'denied' }) })), { kind: 'failed', exitCode: 2, message: 'denied' });
  assert.equal(storedStart(other.side, other.task), undefined);
});

test('a launch of a start that is not the one reserved, or expired, launches nothing', (t) => {
  const { side, task } = fileSide(t);
  const first = reserved(reserve(side, task, 'caller-a'));
  const t3 = fakeT3();
  assert.deepEqual(launch(side, task, { id: 'other-id', caller: 'caller-a' }, t3), { kind: 'lost' });
  side.clock.advance(EXPIRED);
  assert.deepEqual(launch(side, task, first, t3), { kind: 'expired' });
  assert.deepEqual(t3.calls, { started: [], looked: [] });
});

test('a message that already names the start id is sent as it is', (t) => {
  const { side, task } = fileSide(t);
  const first = reserved(reserve(side, task, 'caller-a'));
  const t3 = fakeT3();
  launch(side, task, first, t3, { message: `go fix-login #start:${first.id}` });
  assert.equal(t3.calls.started[0].message, `go fix-login #start:${first.id}`);
});

test('a lookup that finds no thread relaunches only once the launch began 2 minutes ago', (t) => {
  const { side, task } = fileSide(t);
  const first = reserved(reserve(side, task, 'caller-a'));
  launch(side, task, first, fakeT3({ start: () => ({ kind: 'unknown', message: 't3 timed out' }) }));
  side.clock.advance(MINUTE);
  const t3 = fakeT3();
  assert.deepEqual(launch(side, task, first, t3), { kind: 'pending' });
  assert.deepEqual([t3.calls.looked.length, t3.calls.started.length], [1, 0]);

  side.clock.advance(MINUTE + 1);
  assert.deepEqual(launch(side, task, first, t3), { kind: 'launched', threadId: 'thread-1', existing: false });
  assert.equal(t3.calls.started.length, 1);
  assert.equal(storedStart(side, task)?.attempt, side.clock.now().toISOString(), 'the relaunch is an attempt of its own');
});

// ------------------------------------------------------------------------------------------------- project by root

test('a fresh launch gives its root a T3 project of its own before the block turns launching, then starts the thread there', (t) => {
  const { side, task } = fileSide(t);
  const first = reserved(reserve(side, task, 'caller-a'));
  let stateAtAdd: string | undefined;
  const t3 = fakeT3({
    add: () => {
      stateAtAdd = storedStart(side, task)?.state;
      return { kind: 'added' };
    },
  });
  assert.deepEqual(launch(side, task, first, t3), { kind: 'launched', threadId: 'thread-1', existing: false });
  assert.deepEqual(t3.order, [`add ${PROJECT}`, `start ${PROJECT}`]);
  assert.equal(stateAtAdd, 'reserved');
});

test('a fresh launch whose project add fails launches nothing, drops the block and gives why', (t) => {
  const { side, task } = fileSide(t);
  const first = reserved(reserve(side, task, 'caller-a'));
  const t3 = fakeT3({ add: () => ({ kind: 'unknown', message: 't3 timed out' }) });
  assert.deepEqual(launch(side, task, first, t3), { kind: 'notAdded', failure: { kind: 'unknown', message: 't3 timed out' } });
  assert.deepEqual(t3.order, [`add ${PROJECT}`]);
  assert.equal(storedStart(side, task), undefined);
});

for (const [kind, legacyId] of [
  ['a mailbox id, under its lock', undefined],
  ['an id that is no mailbox id, with no lock', '-legacy0000A'],
] as const) {
  test(`a launch whose project add fails keeps the thread another launch of its start recorded meanwhile: ${kind}`, (t) => {
    const { side, task } = fileSide(t);
    const reservedStart = reserved(reserve(side, task, 'caller-a'));
    const first: Start = legacyId === undefined ? reservedStart : { ...reservedStart, id: legacyId };
    if (legacyId !== undefined) putStart(side, task, first);
    let adds = 0;
    const t3 = fakeT3({
      add: () => {
        adds += 1;
        if (adds > 1) return { kind: 'added' };
        assert.deepEqual(launch(side, task, first, t3), { kind: 'launched', threadId: 'thread-1', existing: false });
        return { kind: 'unknown', message: 't3 timed out' };
      },
    });

    const outer = launch(side, task, first, t3);

    assert.deepEqual([storedStart(side, task)?.state, storedStart(side, task)?.thread], ['launched', 'thread-1']);
    assert.deepEqual(outer, { kind: 'launched', threadId: 'thread-1', existing: true });
    assert.equal(t3.calls.started.length, 1);
  });
}

test('a start dropped while its lookup runs gets no project add and no launch', (t) => {
  const { side, task } = fileSide(t);
  const first = reserved(reserve(side, task, 'caller-a'));
  launch(side, task, first, fakeT3({ start: () => ({ kind: 'unknown', message: 't3 timed out' }) }));
  side.clock.advance(RELAUNCH_MS + 1);
  const t3 = fakeT3({
    find: () => {
      within(side, (context) => dropStart(context, task, first));
      return { kind: 'none' };
    },
  });

  assert.deepEqual(launch(side, task, first, t3), { kind: 'lost' });
  assert.deepEqual(t3.order, [`look ${PROJECT}`]);
});

test('a takeover whose earlier thread the lookup finds records it, and adds no project', (t) => {
  const { side, task } = fileSide(t);
  const first = reserved(reserve(side, task, 'caller-a'));
  assert.throws(() => launch(side, task, first, fakeT3({ start: () => { throw new Error('crashed'); } })), /crashed/);
  side.clock.advance(EXPIRED);
  const taken = reserved(reserve(side, task, 'caller-b'));
  const t3 = fakeT3({ find: () => ({ kind: 'found', threadId: 'thread-old' }) });
  assert.deepEqual(launch(side, task, taken, t3), { kind: 'launched', threadId: 'thread-old', existing: true });
  assert.deepEqual(t3.order, [`look ${PROJECT}`]);
});

test('a relaunch looks for the thread where the last attempt launched before it adds the project', (t) => {
  const { side, task } = fileSide(t);
  const first = reserved(reserve(side, task, 'caller-a'));
  launch(side, task, first, fakeT3({ start: () => ({ kind: 'unknown', message: 't3 timed out' }) }));
  side.clock.advance(RELAUNCH_MS + 1);
  const t3 = fakeT3();
  assert.deepEqual(launch(side, task, first, t3), { kind: 'launched', threadId: 'thread-1', existing: false });
  assert.deepEqual(t3.order, [`look ${PROJECT}`, `add ${PROJECT}`, `start ${PROJECT}`]);
});

test('a thread recorded once the start has arrived leaves it arrived', (t) => {
  const { side, task } = fileSide(t);
  const first = reserved(reserve(side, task, 'caller-a'));
  const t3 = fakeT3({
    start: () => {
      within(side, (context) => markArrived(context, task, first.id));
      return { kind: 'started', threadId: 'thread-1' };
    },
  });
  assert.deepEqual(launch(side, task, first, t3), { kind: 'launched', threadId: 'thread-1', existing: false });
  assert.deepEqual([storedStart(side, task)?.state, storedStart(side, task)?.thread], ['arrived', 'thread-1']);
});

test('a start of a task active on another machine is refused, with the reason', (t) => {
  const h = home(t);
  const side: Side = { h, env: { ...process.env, HOME: h }, clock: fakeClock(new Date().toISOString()), open: () => fileStore(ledgerPaths(h)) };
  const text = ledgerText({ slug: 'fix-login', worktree: '/elsewhere/fix-login' }).replace('- design refs: none', '- design refs: none\n- host: other-mini');
  within(side, ({ store }) => store.active.write(KEY, 'fix-login', text));
  const refused = reserve(side, { repo: KEY, slug: 'fix-login' }, 'caller-a');
  assert.equal(refused.kind, 'refused');
  assert.match((refused as { reason: string }).reason, /other-mini/);
});

test('a message whose start marker is glued to a word gets a marker of its own', (t) => {
  const { side, task } = fileSide(t);
  const first = reserved(reserve(side, task, 'caller-a'));
  const t3 = fakeT3();
  launch(side, task, first, t3, { message: `go x#start:${first.id}` });
  assert.equal(t3.calls.started[0].message, `go x#start:${first.id} #start:${first.id}`);
});

test('a takeover keeps the host the start was reserved for', (t) => {
  const { side, task } = fileSide(t);
  const first = reserved(reserve(side, task, 'caller-a', { host: 'mini-x' }));
  assert.throws(() => launch(side, task, first, fakeT3({ start: () => { throw new Error('crashed'); } })));
  side.clock.advance(EXPIRED);
  assert.equal(reserved(reserve(side, task, 'caller-b')).host, 'mini-x');
});

test('of two takeovers of one id, only the current caller launches', (t) => {
  const { side, task } = fileSide(t);
  const first = reserved(reserve(side, task, 'caller-a'));
  assert.throws(() => launch(side, task, first, fakeT3({ start: () => { throw new Error('crashed'); } })));
  side.clock.advance(EXPIRED);
  const byB = reserved(reserve(side, task, 'caller-b'));
  side.clock.advance(EXPIRED);
  const byC = reserved(reserve(side, task, 'caller-c'));
  assert.equal(byB.id, byC.id);

  const t3 = fakeT3();
  assert.deepEqual(launch(side, task, byB, t3), { kind: 'lost' });
  assert.deepEqual(t3.calls, { started: [], looked: [] });
  assert.equal(launch(side, task, byC, t3).kind, 'launched');
  assert.equal(t3.calls.started.length, 1);
});

/** `side` whose store runs `meanwhile` once, just before the `at`th backlog update a call through it makes. */
function interleaved(side: Side, at: number, meanwhile: () => void): Side {
  let updates = 0;
  return {
    ...side,
    open: () => {
      const store = side.open();
      const update = (repo: string, slug: string, change: Change<string>): boolean => {
        updates += 1;
        if (updates === at) meanwhile();
        return store.backlog.update(repo, slug, change);
      };
      return { ...store, backlog: { ...store.backlog, update } };
    },
  };
}

test('two launches of one caller that both saw the start reserved: only one opens a thread, the other gets it', (t) => {
  const { side, task } = fileSide(t);
  const first = reserved(reserve(side, task, 'caller-a'));
  const t3 = fakeT3();
  let nested: Launch | undefined;
  const outer = launch(interleaved(side, 2, () => (nested = launch(side, task, first, t3))), task, first, t3);
  assert.deepEqual(nested, { kind: 'launched', threadId: 'thread-1', existing: false });
  assert.deepEqual(outer, { kind: 'launched', threadId: 'thread-1', existing: true });
  assert.equal(t3.calls.started.length, 1);
});

test('two launches of one caller that both found no thread: only one launches again', (t) => {
  const { side, task } = fileSide(t);
  const first = reserved(reserve(side, task, 'caller-a'));
  launch(side, task, first, fakeT3({ start: () => ({ kind: 'unknown', message: 't3 timed out' }) }));
  side.clock.advance(3 * MINUTE);
  let nested: Launch | undefined;
  const t3: StartT3 & { calls: Calls } = fakeT3({
    find: () => {
      if (t3.calls.looked.length === 1) nested = launch(side, task, first, t3);
      return { kind: 'none' };
    },
  });
  const outer = launch(side, task, first, t3);
  assert.deepEqual(nested, { kind: 'launched', threadId: 'thread-1', existing: false });
  assert.deepEqual(outer, { kind: 'launched', threadId: 'thread-1', existing: true });
  assert.equal(t3.calls.started.length, 1);
});

test('a second launch of one caller made while the first starts its thread launches nothing', (t) => {
  const { side, task } = fileSide(t);
  const first = reserved(reserve(side, task, 'caller-a'));
  let nested: Launch | undefined;
  const t3: StartT3 & { calls: Calls } = fakeT3({
    start: () => {
      nested ??= launch(side, task, first, t3);
      return { kind: 'started', threadId: 'thread-1' };
    },
  });
  assert.deepEqual(launch(side, task, first, t3), { kind: 'launched', threadId: 'thread-1', existing: false });
  assert.deepEqual(nested, { kind: 'pending' });
  assert.equal(t3.calls.started.length, 1);
});

// ------------------------------------------------------------------------------------------------------ ledger list

test('ledger list shows "start expired" for an expired start that did not arrive, until the next start', async (t) => {
  const { side, task } = fileSide(t);
  reserved(reserve(side, task, 'caller-a'));
  const list = async (...args: string[]): Promise<string> => ok(await runInProcessWith(side.h, side.h, { clock: side.clock }, 'list', ...args));
  assert.doesNotMatch(await list(), /start expired/);

  side.clock.advance(EXPIRED);
  assert.match(await list(), /backlog — start expired/);
  assert.equal((JSON.parse(await list('--json')) as { tasks: { startExpired?: boolean }[] }).tasks[0].startExpired, true);

  reserved(reserve(side, task, 'caller-b'));
  assert.doesNotMatch(await list(), /start expired/);
  assert.equal((JSON.parse(await list('--json')) as { tasks: { startExpired?: boolean }[] }).tasks[0].startExpired, undefined);
});

// ------------------------------------------------------------------------------------------------------ git storage

const GIT_TASK: StartTask = { repo: APP_KEY, slug: 'fix-login' };

/** Two machines on one remote, each with the task fix-login in its clone. */
async function twoMachines(t: TestContext): Promise<{ bare: string; a: Side; b: Side }> {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  await ledgerOkHere(a, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
  await ledgerOkHere(a, 'store', 'sync');
  const b = machine(t, bare);
  answerGh(b.h, { visibility: 'PRIVATE', isEmpty: false });
  await setUpHere(b);
  allowRemoteForTests(bare);
  const clock = fakeClock(new Date().toISOString());
  return { bare, a: gitSide(a, clock), b: gitSide(b, clock) };
}

const gitSide = (m: Machine, clock: FakeClock): Side => ({ h: m.h, env: quietEnv(m), clock, open: () => gitStore(ledgerPaths(m.h), { backgroundSync: false }) });

const remoteStart = (bare: string): Start | undefined => readRecordJson(remoteText(bare, `backlog/${encodeURIComponent(APP_KEY)}/fix-login.json`), 'fix-login.json').start;

/** Reserves, and launches when it reserved, as a start does. */
function start(side: Side, caller: string, t3: StartT3): Reservation {
  const reservation = reserve(side, GIT_TASK, caller);
  if (reservation.kind === 'reserved') launch(side, GIT_TASK, reservation.start, t3);
  return reservation;
}

test('git store: of two machines that both see no start, the one that pushes first wins, and one thread opens', async (t) => {
  const { bare, a, b } = await twoMachines(t);
  const t3 = fakeT3();

  const won = start(a, 'caller-a', t3);
  assert.equal(won.kind, 'reserved');
  assert.equal((won as { pushed: boolean }).pushed, true);
  assert.equal(remoteStart(bare)?.id, (won as { start: Start }).start.id);
  assert.equal(storedStart(b, GIT_TASK), undefined, 'b has not pulled the reservation');

  const lost = start(b, 'caller-b', t3);
  assert.equal(lost.kind, 'starting');
  assert.equal((lost as { start: Start }).start.id, (won as { start: Start }).start.id);
  assert.equal(t3.calls.started.length, 1);
  assert.equal(remoteStart(bare)?.id, (won as { start: Start }).start.id);
});

test('git store: a reservation kept here while offline loses to one pushed meanwhile, once it pulls that one', async (t) => {
  const { bare, a, b } = await twoMachines(t);
  const away = `${bare}-away`;
  renameSync(bare, away);
  const offline = reserve(a, GIT_TASK, 'caller-a', { inPlace: true });
  assert.equal(offline.kind, 'reserved');
  assert.equal((offline as { pushed: boolean }).pushed, false);
  renameSync(away, bare);

  const pushed = reserve(b, GIT_TASK, 'caller-b');
  assert.equal(pushed.kind, 'reserved');
  assert.equal((pushed as { pushed: boolean }).pushed, true);

  const again = reserve(a, GIT_TASK, 'caller-a', { inPlace: true });
  assert.equal(again.kind, 'starting');
  assert.equal((again as { start: Start }).start.id, (pushed as { start: Start }).start.id);
  assert.equal(storedStart(a, GIT_TASK)?.id, (pushed as { start: Start }).start.id);
});

const REAL_GIT = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();

/**
 * `side` with a git that runs `first` before the first push it makes, as when another machine pushes between this
 * one's fetch and its push; `ran` tells whether it did.
 */
function beforeFirstPush(side: Side, first: string): { side: Side; ran: () => boolean } {
  const folder = path.join(side.h, 'push-wrapper');
  mkdirSync(folder);
  const mark = path.join(folder, 'pushed-first');
  const wrapper = path.join(folder, 'git');
  writeFileSync(wrapper, ['#!/bin/sh', `case " $* " in *" push "*) [ -e "${mark}" ] || { touch "${mark}"; ${first}; } ;; esac`, `exec "${REAL_GIT}" "$@"`, ''].join('\n'));
  chmodSync(wrapper, 0o755);
  return { side: { ...side, env: { ...side.env, PATH: `${folder}${path.delimiter}${side.env.PATH ?? ''}` } }, ran: () => existsSync(mark) };
}

test('git store: a push rejected as the other machine pushed first after the fetch loses to that start, and one thread opens', async (t) => {
  const { bare, a, b } = await twoMachines(t);
  const away = `${bare}-away`;
  renameSync(bare, away);
  const first = reserved(reserve(a, GIT_TASK, 'caller-a', { inPlace: true }));
  renameSync(away, bare);
  const aClone = path.join(a.h, '.claude/ledger-data');
  const racing = beforeFirstPush(b, `"${REAL_GIT}" -C "${aClone}" push --quiet --no-verify "${bare}" HEAD:refs/heads/main`);
  const t3 = fakeT3();

  const lost = start(racing.side, 'caller-b', t3);
  assert.ok(racing.ran(), 'a pushed between the fetch and the push of b');
  assert.equal(lost.kind, 'starting', JSON.stringify(lost));
  assert.equal((lost as { start: Start }).start.id, first.id);
  assert.equal(remoteStart(bare)?.id, first.id);

  const won = start(a, 'caller-a', t3);
  assert.equal(won.kind, 'reserved');
  assert.equal(t3.calls.started.length, 1);
});

test('git store: a push that fails refuses a start on another machine and drops its reservation, and keeps one in place here', async (t) => {
  const { bare, a } = await twoMachines(t);
  renameSync(bare, `${bare}-away`);

  const refused = reserve(a, GIT_TASK, 'caller-a', { host: 'other-mini' });
  assert.equal(refused.kind, 'refused');
  assert.match((refused as { reason: string }).reason, /Could not reach/);
  assert.equal(storedStart(a, GIT_TASK), undefined);

  const elsewhere = reserve(a, GIT_TASK, 'caller-a', { inPlace: false });
  assert.equal(elsewhere.kind, 'refused', 'a start on this machine that is not in place is refused too');

  const kept = reserve(a, GIT_TASK, 'caller-a', { inPlace: true });
  assert.equal(kept.kind, 'reserved');
  assert.equal((kept as { pushed: boolean }).pushed, false);
  assert.deepEqual(storedStart(a, GIT_TASK), (kept as { start: Start }).start);
});

test('git store: a push that hangs is given up at the deadline', async (t) => {
  const { bare, a } = await twoMachines(t);
  const release = path.join(path.dirname(bare), 'release-push');
  remoteHook(bare, 'pre-receive', [holdUntil(release)]);
  const restore = limitStartSyncForTests(1500);
  const begun = Date.now();
  let refused: Reservation;
  try {
    refused = reserve(a, GIT_TASK, 'caller-a', { host: 'other-mini' });
  } finally {
    // Here, not in an after hook, which would run once the HOME the hook waits in is removed.
    writeFileSync(release, '');
    limitStartSyncForTests(restore);
  }
  const ms = Date.now() - begun;

  assert.equal(refused.kind, 'refused');
  assert.ok(ms < 6000, `the reservation took ${ms} ms`);
  assert.equal(storedStart(a, GIT_TASK), undefined);
});

const crashing = (): StartT3 & { calls: Calls } => fakeT3({ start: () => { throw new Error('crashed'); } });

const pull = (side: Side): void => within(side, ({ paths }) => syncLedgers(paths, () => {}, { quiet: true }));

test('git store: a refused push leaves a resumed launching block as it was', async (t) => {
  const { bare, a } = await twoMachines(t);
  const first = reserved(reserve(a, GIT_TASK, 'caller-a', { host: 'other-mini' }));
  launch(a, GIT_TASK, first, fakeT3({ start: () => ({ kind: 'unknown', message: 't3 timed out' }) }));
  const before = storedStart(a, GIT_TASK);
  assert.equal(before?.state, 'launching');
  renameSync(bare, `${bare}-away`);

  assert.equal(reserve(a, GIT_TASK, 'caller-a', { host: 'other-mini' }).kind, 'refused');
  assert.deepEqual(storedStart(a, GIT_TASK), before);
});

test('git store: a refused push puts a taken-over launched block back as it was', async (t) => {
  const { bare, a } = await twoMachines(t);
  const first = reserved(reserve(a, GIT_TASK, 'caller-a', { host: 'other-mini' }));
  launch(a, GIT_TASK, first, fakeT3());
  const before = storedStart(a, GIT_TASK);
  assert.equal(before?.thread, 'thread-1');
  a.clock.advance(EXPIRED);
  renameSync(bare, `${bare}-away`);

  assert.equal(reserve(a, GIT_TASK, 'caller-b', { host: 'other-mini' }).kind, 'refused');
  assert.deepEqual(storedStart(a, GIT_TASK), before);
});

test('git store: an offline start is kept in place only when the host asked for and the one reserved are both this machine', async (t) => {
  const { bare, a } = await twoMachines(t);
  const first = reserved(reserve(a, GIT_TASK, 'caller-a'));
  renameSync(bare, `${bare}-away`);
  assert.equal(reserve(a, GIT_TASK, 'caller-a', { host: 'mini-x', inPlace: true }).kind, 'refused');
  assert.deepEqual(storedStart(a, GIT_TASK), first);
});

test('git store: launching is pushed before t3 starts, so a clone that takes a crashed launch over finds its thread', async (t) => {
  const { bare, a, b } = await twoMachines(t);
  const first = reserved(reserve(a, GIT_TASK, 'caller-a'));
  assert.throws(() => launch(a, GIT_TASK, first, crashing()), /crashed/);
  assert.equal(remoteStart(bare)?.state, 'launching');
  assert.equal(remoteStart(bare)?.attempt, a.clock.now().toISOString());

  a.clock.advance(EXPIRED);
  pull(b);
  const taken = reserved(reserve(b, GIT_TASK, 'caller-b'));
  assert.deepEqual([taken.id, taken.state, taken.caller], [first.id, 'launching', 'caller-b']);
  const t3 = fakeT3({ find: () => ({ kind: 'found', threadId: 'thread-a' }) });
  assert.deepEqual(launch(b, GIT_TASK, taken, t3), { kind: 'launched', threadId: 'thread-a', existing: true });
  assert.deepEqual(t3.calls.started, []);
});

test('git store: a launch whose launching state cannot be pushed is refused on another machine, and goes on in place here', async (t) => {
  const { bare, a } = await twoMachines(t);
  const first = reserved(reserve(a, GIT_TASK, 'caller-a'));
  renameSync(bare, `${bare}-away`);
  const t3 = fakeT3();

  const refused = launch(a, GIT_TASK, first, t3);
  assert.equal(refused.kind, 'refused');
  assert.deepEqual(t3.calls.started, []);
  assert.deepEqual(storedStart(a, GIT_TASK), first);

  assert.equal(launch(a, GIT_TASK, first, t3, { inPlace: true }).kind, 'launched');
  assert.equal(t3.calls.started.length, 1);
});

test('git store: a stale clone that reserves over an expired launching start pushed meanwhile takes that start over', async (t) => {
  const { bare, a, b } = await twoMachines(t);
  const first = reserved(reserve(a, GIT_TASK, 'caller-a'));
  assert.throws(() => launch(a, GIT_TASK, first, crashing()));
  a.clock.advance(EXPIRED);

  const taken = reserved(reserve(b, GIT_TASK, 'caller-b'));
  assert.deepEqual([taken.id, taken.state, taken.since, taken.caller], [first.id, 'launching', first.since, 'caller-b']);
  assert.equal(remoteStart(bare)?.id, first.id);
  const t3 = fakeT3({ find: () => ({ kind: 'found', threadId: 'thread-a' }) });
  assert.deepEqual(launch(b, GIT_TASK, taken, t3), { kind: 'launched', threadId: 'thread-a', existing: true });
  assert.deepEqual(t3.calls.started, []);
});

test('git store: of two takeovers of one id, one kept offline in place, only the caller that pushed launches', async (t) => {
  const { bare, a, b } = await twoMachines(t);
  const first = reserved(reserve(a, GIT_TASK, 'caller-a'));
  assert.throws(() => launch(a, GIT_TASK, first, crashing()));
  a.clock.advance(EXPIRED);
  pull(b);
  const away = `${bare}-away`;
  renameSync(bare, away);
  const offline = reserve(b, GIT_TASK, 'caller-b', { inPlace: true });
  assert.deepEqual([offline.kind, (offline as { pushed?: boolean }).pushed], ['reserved', false]);
  renameSync(away, bare);
  const pushed = reserved(reserve(a, GIT_TASK, 'caller-c'));
  assert.equal(pushed.id, first.id);

  const t3 = fakeT3();
  assert.deepEqual(launch(b, GIT_TASK, (offline as { start: Start }).start, t3, { inPlace: true }), { kind: 'lost' });
  assert.deepEqual(t3.calls.started, []);
  assert.equal(launch(a, GIT_TASK, pushed, t3).kind, 'launched');
  assert.equal(t3.calls.started.length, 1);
});

/** `side` with a git whose every push is rejected, after the fetch and rebase before it. */
function rejectingPushes(side: Side): Side {
  const folder = path.join(side.h, 'push-rejected');
  mkdirSync(folder);
  const wrapper = path.join(folder, 'git');
  writeFileSync(wrapper, ['#!/bin/sh', 'case " $* " in *" push "*) echo "rejected by the test" >&2; exit 1 ;; esac', `exec "${REAL_GIT}" "$@"`, ''].join('\n'));
  chmodSync(wrapper, 0o755);
  return { ...side, env: { ...side.env, PATH: `${folder}${path.delimiter}${side.env.PATH ?? ''}` } };
}

test('git store: a launch whose reservation a merge turned into a takeover of an earlier start goes on with that start', async (t) => {
  const { bare, a, b } = await twoMachines(t);
  const first = reserved(reserve(a, GIT_TASK, 'caller-a'));
  assert.throws(() => launch(a, GIT_TASK, first, crashing()));
  a.clock.advance(EXPIRED);
  const away = `${bare}-away`;
  renameSync(bare, away);
  const offline = reserve(b, GIT_TASK, 'caller-b', { inPlace: true });
  assert.deepEqual([offline.kind, (offline as { pushed?: boolean }).pushed], ['reserved', false]);
  assert.notEqual((offline as { start: Start }).start.id, first.id, 'b had not seen the earlier start');
  renameSync(away, bare);

  const t3 = fakeT3({ find: () => ({ kind: 'found', threadId: 'thread-a' }) });
  assert.deepEqual(launch(b, GIT_TASK, (offline as { start: Start }).start, t3, { inPlace: true }), { kind: 'launched', threadId: 'thread-a', existing: true });
  assert.deepEqual(t3.calls.looked.map(({ id }) => id), [first.id]);
  assert.deepEqual(t3.calls.started, []);
  assert.deepEqual([storedStart(b, GIT_TASK)?.id, storedStart(b, GIT_TASK)?.thread], [first.id, 'thread-a']);
});

test('git store: a refused push after a merge took over an earlier start puts that start back as the remote has it', async (t) => {
  const { bare, a, b } = await twoMachines(t);
  const first = reserved(reserve(a, GIT_TASK, 'caller-a'));
  assert.throws(() => launch(a, GIT_TASK, first, crashing()));
  a.clock.advance(EXPIRED);

  const refused = reserve(rejectingPushes(b), GIT_TASK, 'caller-b', { host: 'other-mini' });
  assert.equal(refused.kind, 'refused');
  assert.equal(remoteStart(bare)?.caller, 'caller-a');
  assert.deepEqual(storedStart(b, GIT_TASK), remoteStart(bare));
});

// ------------------------------------------------------------------------------------------------- the launch log

/**
 * A T3 that keeps the threads it opens and finds them by their start marker, as t3 does, and counts its project adds;
 * `crash` makes its next start crash.
 */
type ModelT3 = StartT3 & { threads: { threadId: string; message: string }[]; starts: number; lookups: number; adds: number; crash?: 'before the thread' | 'after the thread' };

function modelT3(): ModelT3 {
  const t3: ModelT3 = {
    threads: [],
    starts: 0,
    lookups: 0,
    adds: 0,
    addProject: () => {
      t3.adds += 1;
      return { kind: 'added' };
    },
    startThread: (_project, message) => {
      t3.starts += 1;
      const crash = t3.crash;
      t3.crash = undefined;
      if (crash === 'before the thread') throw new Error('crashed');
      const threadId = `thread-${t3.threads.length + 1}`;
      t3.threads.push({ threadId, message });
      if (crash === 'after the thread') throw new Error('crashed');
      return { kind: 'started', threadId };
    },
    findStartThread: (_project, id) => {
      t3.lookups += 1;
      const found = t3.threads.find(({ message }) => startMarker(id).test(message));
      return found === undefined ? { kind: 'none' } : { kind: 'found', threadId: found.threadId };
    },
  };
  return t3;
}

function launchLog(side: Side, id: string): LaunchHistory {
  const read = withLaunchLog(side.h, id, (log) => log.read());
  assert.notEqual(read, 'busy');
  return (read as { value: LaunchHistory }).value;
}

/** Puts `start` in the task's ledger, as a rewrite of the store's history may. */
const putStart = (side: Side, task: StartTask, start: Start): void =>
  within(side, ({ store }) => void store.backlog.update(task.repo, task.slug, (text) => text.replace(/^- start: .*$/m, `- start: ${startText(start)}`)));

/** What a launch of the start `id` with PROJECT and MESSAGE logs with each attempt. */
const launched = (id: string): LaunchTarget => ({ root: PROJECT, messageSha256: messageSha256(`${MESSAGE} #start:${id}`) });

const crashAt = (side: Side, update: number): Side => interleaved(side, update, () => { throw new Error('crashed'); });

test('a launch logs its attempt, at the time the block names, and then its thread', (t) => {
  const { side, task } = fileSide(t);
  const first = reserved(reserve(side, task, 'caller-a'));
  assert.equal(launch(side, task, first, modelT3()).kind, 'launched');
  const attempt = side.clock.now().toISOString();
  assert.equal(storedStart(side, task)?.attempt, attempt);
  assert.deepEqual(launchLog(side, first.id), { attempts: [{ attempt, ...launched(first.id), thread: 'thread-1' }] });
});

test('a crash after the thread is logged, before launched is recorded: the next start records the logged thread, with no t3 call', (t) => {
  const { side, task } = fileSide(t);
  const first = reserved(reserve(side, task, 'caller-a'));
  const t3 = modelT3();
  assert.throws(() => launch(crashAt(side, 3), task, first, t3), /crashed/);
  assert.equal(storedStart(side, task)?.state, 'launching');

  assert.deepEqual(launch(side, task, first, t3), { kind: 'launched', threadId: 'thread-1', existing: true });
  assert.deepEqual([t3.starts, t3.lookups, t3.threads.length], [1, 0, 1]);
  assert.deepEqual([storedStart(side, task)?.state, storedStart(side, task)?.thread], ['launched', 'thread-1']);
});

test('a crash after t3 started the thread, before it is logged: the lookup finds it, and nothing launches', (t) => {
  const { side, task } = fileSide(t);
  const first = reserved(reserve(side, task, 'caller-a'));
  const t3 = modelT3();
  t3.crash = 'after the thread';
  assert.throws(() => launch(side, task, first, t3), /crashed/);
  assert.deepEqual(launchLog(side, first.id), { attempts: [{ attempt: side.clock.now().toISOString(), ...launched(first.id) }] });

  assert.deepEqual(launch(side, task, first, t3), { kind: 'launched', threadId: 'thread-1', existing: true });
  assert.deepEqual([t3.starts, t3.lookups, t3.threads.length], [1, 1, 1]);
});

test('a crash after launching is stored, before t3 starts: no relaunch for 2 minutes, then one', (t) => {
  const { side, task } = fileSide(t);
  const first = reserved(reserve(side, task, 'caller-a'));
  const t3 = modelT3();
  t3.crash = 'before the thread';
  assert.throws(() => launch(side, task, first, t3), /crashed/);

  side.clock.advance(MINUTE);
  assert.deepEqual(launch(side, task, first, t3), { kind: 'pending' });
  side.clock.advance(MINUTE + 1);
  assert.deepEqual(launch(side, task, first, t3), { kind: 'launched', threadId: 'thread-1', existing: false });
  assert.deepEqual([t3.starts, t3.lookups, t3.threads.length], [2, 2, 1]);
  assert.equal(launchLog(side, first.id).attempts.length, 2);
});

test('a crash after the attempt is logged, before the store holds launching: the log alone holds the launch back', (t) => {
  const { side, task } = fileSide(t);
  const first = reserved(reserve(side, task, 'caller-a'));
  withLaunchLog(side.h, first.id, (log) => log.recordAttempt(side.clock.now().toISOString()));
  assert.equal(storedStart(side, task)?.state, 'reserved');
  const t3 = modelT3();

  side.clock.advance(MINUTE);
  assert.deepEqual(launch(side, task, first, t3), { kind: 'pending' });
  assert.deepEqual([t3.starts, t3.lookups], [0, 1]);
  side.clock.advance(MINUTE + 1);
  assert.deepEqual(launch(side, task, first, t3), { kind: 'launched', threadId: 'thread-1', existing: false });
  assert.equal(storedStart(side, task)?.attempt, side.clock.now().toISOString());
  assert.deepEqual([t3.starts, t3.threads.length], [1, 1]);
});

test('a store that forgot a launch, as a rewrite of its history may: the log makes the next start look, and it finds the thread', (t) => {
  const { side, task } = fileSide(t);
  const first = reserved(reserve(side, task, 'caller-a'));
  const t3 = modelT3();
  t3.crash = 'after the thread';
  assert.throws(() => launch(side, task, first, t3), /crashed/);
  putStart(side, task, first);
  side.clock.advance(3 * MINUTE);

  assert.deepEqual(launch(side, task, first, t3), { kind: 'launched', threadId: 'thread-1', existing: true });
  assert.deepEqual([t3.starts, t3.threads.length], [1, 1]);
});

test('a store that forgot a launch whose thread was logged records that thread, with no t3 call', (t) => {
  const { side, task } = fileSide(t);
  const first = reserved(reserve(side, task, 'caller-a'));
  const t3 = modelT3();
  launch(side, task, first, t3);
  putStart(side, task, first);

  assert.deepEqual(launch(side, task, first, t3), { kind: 'launched', threadId: 'thread-1', existing: true });
  assert.deepEqual([t3.starts, t3.lookups], [1, 0]);
});

test('a path record alone is no attempt: the start launches at once', (t) => {
  const { side, task } = fileSide(t);
  const first = reserved(reserve(side, task, 'caller-a'));
  withLaunchLog(side.h, first.id, (log) => log.recordPath('mcp'));
  const t3 = modelT3();
  assert.deepEqual(launch(side, task, first, t3), { kind: 'launched', threadId: 'thread-1', existing: false });
  assert.equal(t3.lookups, 0);
});

test('a start whose id another process on this machine is launching is pending, with no t3 call', (t) => {
  const { side, task } = fileSide(t);
  const first = reserved(reserve(side, task, 'caller-a'));
  const lock = lockFile(path.join(localMailboxFolder(side.h), first.id));
  mkdirSync(path.dirname(lock), { recursive: true });
  writeFileSync(lock, JSON.stringify({ pid: process.ppid, since: new Date().toISOString(), host: hostname() }));
  const t3 = modelT3();
  assert.deepEqual(launch(side, task, first, t3), { kind: 'pending' });
  assert.deepEqual([t3.starts, t3.lookups, t3.adds], [0, 0, 0]);
  assert.equal(storedStart(side, task)?.state, 'reserved');
});

test('a start reserved with an id that is no mailbox id launches as before, with no log', (t) => {
  const { side, task } = fileSide(t);
  const first = reserved(reserve(side, task, 'caller-a'));
  const legacy: Start = { ...first, id: '-legacy0000A' };
  putStart(side, task, legacy);
  const t3 = modelT3();
  assert.deepEqual(launch(side, task, legacy, t3), { kind: 'launched', threadId: 'thread-1', existing: false });
  assert.equal(existsSync(localMailboxFolder(side.h)), false);
});

test('a new start id is a mailbox id, so its launches can be locked and logged', (t) => {
  const { side, task } = fileSide(t);
  for (let reservation = 0; reservation < 300; reservation += 1) {
    const { id } = reserved(reserve(side, task, `caller-${reservation}`));
    assert.match(id, /^[A-Za-z0-9][A-Za-z0-9_-]{11}$/);
    side.clock.advance(EXPIRED);
  }
});

test('git store: a refused push logs its attempt as dropped, so the next launch in place goes on at once', async (t) => {
  const { bare, a } = await twoMachines(t);
  const first = reserved(reserve(a, GIT_TASK, 'caller-a'));
  renameSync(bare, `${bare}-away`);
  const t3 = modelT3();

  assert.equal(launch(a, GIT_TASK, first, t3).kind, 'refused');
  const attempt = a.clock.now().toISOString();
  assert.deepEqual(launchLog(a, first.id), { attempts: [{ attempt, ...launched(first.id), dropped: true }] });

  assert.deepEqual(launch(a, GIT_TASK, first, t3, { inPlace: true }), { kind: 'launched', threadId: 'thread-1', existing: false });
  assert.deepEqual([t3.lookups, t3.starts, t3.threads.length], [0, 1, 1]);
});

test('git store: a crash after a refused push, before its attempt is logged as dropped: the next launch looks, and waits 2 minutes', async (t) => {
  const { bare, a } = await twoMachines(t);
  const first = reserved(reserve(a, GIT_TASK, 'caller-a'));
  // What the crash leaves: the attempt logged, and the block put back as the refused push found it.
  withLaunchLog(a.h, first.id, (log) => log.recordAttempt(a.clock.now().toISOString()));
  renameSync(bare, `${bare}-away`);
  const t3 = modelT3();

  assert.deepEqual(launch(a, GIT_TASK, first, t3, { inPlace: true }), { kind: 'pending' });
  assert.deepEqual([t3.lookups, t3.starts], [1, 0]);
  a.clock.advance(RELAUNCH_MS);
  assert.deepEqual(launch(a, GIT_TASK, first, t3, { inPlace: true }), { kind: 'launched', threadId: 'thread-1', existing: false });
  assert.deepEqual([t3.lookups, t3.starts, t3.threads.length], [2, 1, 1]);
});

test('git store: an attempt that a push found another attempt of the same start had overtaken is logged as dropped', async (t) => {
  const { a, b } = await twoMachines(t);
  const first = reserved(reserve(a, GIT_TASK, 'caller-a'));
  pull(b);
  assert.throws(() => launch(b, GIT_TASK, first, crashing()), /crashed/);
  const overtaking = b.clock.now().toISOString();
  a.clock.advance(1000);
  const t3 = modelT3();

  assert.deepEqual(launch(a, GIT_TASK, first, t3), { kind: 'pending' });
  assert.deepEqual(launchLog(a, first.id), { attempts: [{ attempt: a.clock.now().toISOString(), ...launched(first.id), dropped: true }] });
  assert.equal(storedStart(a, GIT_TASK)?.attempt, overtaking);
  assert.equal(t3.starts, 0);
});

test('git store: an attempt whose push found the start lost to another is logged as dropped', async (t) => {
  const { bare, a, b } = await twoMachines(t);
  const away = `${bare}-away`;
  renameSync(bare, away);
  const offline = reserved(reserve(a, GIT_TASK, 'caller-a', { inPlace: true }));
  renameSync(away, bare);
  const pushed = reserved(reserve(b, GIT_TASK, 'caller-b'));
  assert.throws(() => launch(b, GIT_TASK, pushed, crashing()), /crashed/);
  a.clock.advance(1000);
  const t3 = modelT3();

  assert.deepEqual(launch(a, GIT_TASK, offline, t3, { inPlace: true }), { kind: 'lost' });
  assert.deepEqual(launchLog(a, offline.id), { attempts: [{ attempt: a.clock.now().toISOString(), ...launched(offline.id), dropped: true }] });
  assert.equal(t3.starts, 0);
});

test('a launch logs its project and message, and a restart from another checkout looks where the attempt launched: no second thread', (t) => {
  const { side, task } = fileSide(t);
  const first = reserved(reserve(side, task, 'caller-a'));
  const threads: { project: string; message: string; threadId: string }[] = [];
  let crash = true;
  // A t3 whose lookup finds a thread only in the project it was started in, as t3 thread list --project does.
  const t3: StartT3 = {
    addProject: () => ({ kind: 'added' }),
    startThread: (project, message) => {
      threads.push({ project, message, threadId: `thread-${threads.length + 1}` });
      if (crash) {
        crash = false;
        throw new Error('crashed');
      }
      return { kind: 'started', threadId: `thread-${threads.length}` };
    },
    findStartThread: (project, id) => {
      const found = threads.find((thread) => thread.project === project && startMarker(id).test(thread.message));
      return found === undefined ? { kind: 'none' } : { kind: 'found', threadId: found.threadId };
    },
  };
  const launchIn = (project: string): Launch => within(side, (context) => launchStart(context, task, first, { project, message: MESSAGE, inPlace: false }, t3));

  assert.throws(() => launchIn('/repos/app-a'), /crashed/);
  assert.deepEqual(launchLog(side, first.id).attempts.map((attempt) => attempt.root), ['/repos/app-a']);
  side.clock.advance(RELAUNCH_MS + 1);

  assert.deepEqual(launchIn('/repos/app-b'), { kind: 'launched', threadId: 'thread-1', existing: true });
  assert.equal(threads.length, 1);
});

test('a restart with another project or message than its attempt logged, and no thread found, is unknown and launches nothing', (t) => {
  for (const changed of [{ project: 'other-project' }, { message: `${MESSAGE} now` }]) {
    const { side, task } = fileSide(t);
    const first = reserved(reserve(side, task, 'caller-a'));
    const t3 = modelT3();
    t3.crash = 'before the thread';
    assert.throws(() => launch(side, task, first, t3), /crashed/);
    side.clock.advance(RELAUNCH_MS + 1);

    const again = within(side, (context) => launchStart(context, task, first, { project: PROJECT, message: MESSAGE, inPlace: false, ...changed }, t3));

    assert.equal(again.kind, 'unknown', JSON.stringify(changed));
    assert.equal(t3.starts, 1, JSON.stringify(changed));
    assert.equal(storedStart(side, task)?.state, 'launching', 'it stays launching for a later start to resolve');
  }
});

// -------------------------------------------------------------------------------- a parent run's launch, git storage

test('git store: a parent run\'s launching state is pushed before its launch, so another machine that pulls sees it launching', async (t) => {
  const { bare, a } = await twoMachines(t);
  const mine = reserved(reserve(a, GIT_TASK, 'caller-a'));

  const marked = within(a, (context) => markLaunching(context, GIT_TASK, mine));

  assert.deepEqual(marked, { kind: 'launching' });
  assert.equal(remoteStart(bare)?.state, 'launching');
});

test('git store: a parent run\'s launching state that cannot be pushed launches nothing, and drops the start', async (t) => {
  const { bare, a } = await twoMachines(t);
  const mine = reserved(reserve(a, GIT_TASK, 'caller-a'));
  renameSync(bare, `${bare}-away`);

  const marked = within(a, (context) => markLaunching(context, GIT_TASK, mine));

  assert.equal(marked.kind, 'refused', JSON.stringify(marked));
  assert.equal(storedStart(a, GIT_TASK), undefined);
});

test('git store: a parent run\'s reservation that the merge turns into a takeover of an expired start that may have opened a thread is refused, and holds the task no longer', async (t) => {
  const { bare, a, b } = await twoMachines(t);
  const write = (side: Side, name: string, value: string): void =>
    within(side, ({ store }) => assert.ok(store.backlog.update(APP_KEY, 'fix-login', (text) => setLocationBullet(text, name, value) ?? assert.fail('no ## Location'))));
  write(a, 'parent', 'epic');
  pull(a);
  pull(b);
  const now = a.clock.now().getTime();
  const earlier: Start = { id: 'Old-1', state: 'launching', host: 'far-away', caller: 'caller-a', since: new Date(now - 20 * MINUTE).toISOString(), expires: new Date(now - MINUTE).toISOString() };
  write(a, 'start', startText(earlier));
  pull(a);

  const answer = within({ ...b, env: { ...b.env, T3CODE_THREAD_ID: 'thread-epic' } }, (context) => reserveLaunch(context, `fix-login@${APP_KEY}`, { host: 'mini-b', from: 'thread-epic@env-epic' }));

  assert.equal(answer.status, 'refused', JSON.stringify(answer));
  assert.match((answer as { reason: string }).reason, /Old-1/);
  const remote = remoteStart(bare);
  assert.equal(remote?.id, 'Old-1');
  assert.equal(remote !== undefined && holdsTask(remote, undefined, b.clock.now()), false, JSON.stringify(remote));
});

test('git store: a parent run\'s own live start that a merge moved on, as another machine recorded its thread, is that run\'s own: nothing launches, and the merged start stays', async (t) => {
  const { bare, a, b } = await twoMachines(t);
  within(a, ({ store }) => assert.ok(store.backlog.update(APP_KEY, 'fix-login', (text) => setLocationBullet(text, 'parent', 'epic') ?? assert.fail('no ## Location'))));
  pull(a);
  pull(b);
  const inParent: Side = { ...b, env: { ...b.env, T3CODE_THREAD_ID: 'thread-epic' } };
  const reserveOnB = () => within(inParent, (context) => reserveLaunch(context, `fix-login@${APP_KEY}`, { host: 'mini-a', from: 'thread-epic@env-epic' }));
  const first = reserveOnB();
  assert.equal(first.status, 'reserved', JSON.stringify(first));
  pull(a);
  assert.ok(within(a, (context) => recordStartThread(context, GIT_TASK, (first as { start: string }).start, 'thread-c1')));
  pull(a);

  const again = reserveOnB();

  assert.deepEqual(again, { status: 'starting', host: 'mini-a', own: true });
  for (const merged of [remoteStart(bare), storedStart(b, GIT_TASK)]) assert.deepEqual([merged?.state, merged?.thread], ['launched', 'thread-c1'], JSON.stringify(merged));
});

test('git store: a start on another machine from a clone that has not pulled a parent run\'s start of the child, as the hook makes one for a child that clone picked, loses that start\'s merge: it is starting, and the parent run\'s start stays', async (t) => {
  const { bare, a, b } = await twoMachines(t);
  within(a, ({ store }) => assert.ok(store.backlog.update(APP_KEY, 'fix-login', (text) => setLocationBullet(text, 'parent', 'epic') ?? assert.fail('no ## Location'))));
  pull(a);
  pull(b);
  const reserved = within({ ...a, env: { ...a.env, T3CODE_THREAD_ID: 'thread-epic' } }, (context) => reserveLaunch(context, `fix-login@${APP_KEY}`, { host: 'mini-a', from: 'thread-epic@env-epic' }));
  assert.equal(reserved.status, 'reserved', JSON.stringify(reserved));
  within(b, ({ store }) => store.hosts.write({ host: 'host-c', claims: [], repos: { [APP_KEY]: '/Users/c/repos/app' }, reposFolder: '/Users/c/repos', writtenAt: b.clock.now().toISOString() }));
  assert.equal(storedStart(b, GIT_TASK), undefined, 'b has not pulled the parent run\'s start, so its dispatch pick finds the child free');
  const t3 = { ...fakeT3(), sendMessage: () => assert.fail('a start on another machine sends no message') };

  const started = within({ ...b, env: { ...b.env, T3CODE_THREAD_ID: 'thread-b' } }, (context) => startTask(context, { name: `fix-login@${APP_KEY}` }, { on: 'host-c' }, t3));

  assert.deepEqual(started, { status: 'starting', slug: 'fix-login', repo: APP_KEY, host: 'mini-a' });
  assert.equal(remoteStart(bare)?.id, (reserved as { start: string }).start);
  assert.deepEqual(t3.calls.started, []);
});
