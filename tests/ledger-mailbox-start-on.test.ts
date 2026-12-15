// LLP 0004 "Each machine starts its own threads": `ledger task start --on <host>` between two machines that both serve
// the mailbox writes a start request for the other machine, whose ledger serve opens the thread there.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { Console } from 'node:console';
import { appendFileSync, chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setLocationBullet } from '../tools/ledger/edit.js';
import { gitStore } from '../tools/ledger/git-store.js';
import { parseLedger, startText, type Start } from '../tools/ledger/format.js';
import { parseRequest } from '../tools/ledger/mailbox.js';
import { launchLogFile, withLaunchLog } from '../tools/ledger/mailbox-local.js';
import { pickUpStarts, type PickupT3 } from '../tools/ledger/mailbox-pickup.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import { cloneFolder, cloneUrl } from '../tools/ledger/repo-clone.js';
import { Collected, inRun } from '../tools/ledger/run-io.js';
import { reserveStart } from '../tools/ledger/start-reservation.js';
import { arriveTask, startTask, type StartResult } from '../tools/ledger/start-task.js';
import { startMarker } from '../tools/ledger/start-marker.js';
import type { LedgerStore } from '../tools/ledger/store.js';
import { allowRemoteForTests, syncLedgers } from '../tools/ledger/sync.js';
import type { Context } from '../tools/ledger/write.js';
import { fakeClock, ledgerText, type FakeClock } from './ledger-core-fixtures.js';
import { answerGh, APP_KEY, ledgerOkHere, machine, quietEnv, remote, remoteFiles, remoteText, setUpHere, type Machine } from './ledger-git-fixtures.js';
import { writeSettings } from './ledger-other-machines-shared.js';
import { fakeT3 as fakeStartT3, heldElsewhere } from './ledger-task-start-shared.js';

const T0 = '2026-12-12T10:00:00.000Z';
const SERVING = { commit: 'a1b2c3d', since: T0 };
const B_REPOS = '/Users/b/repos';
/** The caller on A: a session in a T3 thread, whose thread the outcome is reported to. */
const ON_A = { CLAUDE_CODE_SESSION_ID: 'session-a', T3CODE_THREAD_ID: 'thread-a' };

type Side = { h: string; env: NodeJS.ProcessEnv; clock: FakeClock; open: () => LedgerStore; m: Machine };

function within<T>(side: Side, work: (context: Context) => T, { env = {}, cwd = side.h }: { env?: NodeJS.ProcessEnv; cwd?: string } = {}): T {
  return inRun({ env: { ...side.env, ...env }, console: new Console(new Collected()), clock: side.clock }, () => {
    const store = side.open();
    try {
      return work({ paths: ledgerPaths(side.h), cwd, store });
    } finally {
      store.close?.();
    }
  });
}

const gitSide = (m: Machine, clock: FakeClock): Side => ({ h: m.h, env: quietEnv(m), clock, open: () => gitStore(ledgerPaths(m.h), { backgroundSync: false }), m });

const sync = (side: Side): void => within(side, ({ paths }) => syncLedgers(paths, () => {}, { quiet: true }));

/** Host A, with the task fix-login, and host B, whose record names its checkout of app; both serve the mailbox, on one remote. */
async function twoHosts(t: TestContext): Promise<{ bare: string; a: Side; b: Side }> {
  const bare = remote(t);
  const am = machine(t, bare);
  await setUpHere(am);
  writeSettings(am, { storage: 'git', host: 'host-a', mailboxWriters: true });
  await ledgerOkHere(am, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
  await ledgerOkHere(am, 'store', 'sync');
  const bm = machine(t, bare);
  answerGh(bm.h, { visibility: 'PRIVATE', isEmpty: false });
  await setUpHere(bm);
  writeSettings(bm, { storage: 'git', host: 'host-b', mailboxWriters: true });
  allowRemoteForTests(bare);
  const clock = fakeClock(T0);
  const a = gitSide(am, clock);
  const b = gitSide(bm, clock);
  sync(b);
  within(b, ({ store }) => store.hosts.write({ host: 'host-b', claims: [], repos: { [APP_KEY]: bm.app }, reposFolder: B_REPOS, mailbox: SERVING, writtenAt: T0 }));
  sync(b);
  within(a, ({ store }) => store.hosts.write({ host: 'host-a', claims: [], repos: {}, mailbox: SERVING, writtenAt: T0 }));
  sync(a);
  return { bare, a, b };
}

const startOnB = (a: Side, env: NodeJS.ProcessEnv = ON_A): StartResult => within(a, (context) => startTask(context, { name: `fix-login@${APP_KEY}` }, { on: 'host-b' }, fakeStartT3()), { env });

type HostRead = LedgerStore['hosts']['read'];

/**
 * `side`, whose store runs `after` with that store once its first update of a backlog record, the reservation, is
 * written, and reads host records with `readHost` from then on.
 */
function afterReserving(side: Side, { after, readHost }: { after?: (store: LedgerStore) => void; readHost?: (read: HostRead, host: string) => ReturnType<HostRead> }): Side {
  return {
    ...side,
    open: () => {
      const store = side.open();
      let reserved = false;
      const update: LedgerStore['backlog']['update'] = (repo, slug, change) => {
        const written = store.backlog.update(repo, slug, change);
        if (!reserved) {
          reserved = true;
          after?.(store);
        }
        return written;
      };
      const read: HostRead = (host) => (reserved && readHost !== undefined ? readHost((each) => store.hosts.read(each), host) : store.hosts.read(host));
      return { ...store, backlog: { ...store.backlog, update }, hosts: { ...store.hosts, read } };
    },
  };
}

const REAL_GIT = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();

/** `side` with a git whose every push after the first, the reservation's, fails in doubt, as a hang-up does. */
function hangsUpAfterFirstPush(side: Side): Side {
  const folder = path.join(side.h, 'git-wrapper');
  mkdirSync(folder, { recursive: true });
  const wrapper = path.join(folder, 'git');
  const count = path.join(folder, 'pushes');
  const hangUp = `n=$(cat "${count}" 2>/dev/null || echo 0); echo $((n + 1)) > "${count}"; if [ "$n" -ge 1 ]; then echo "fatal: the remote end hung up unexpectedly" >&2; exit 128; fi`;
  writeFileSync(wrapper, ['#!/bin/sh', `REAL_GIT="${REAL_GIT}"`, 'case " $* " in', `  *" push "*) ${hangUp} ;;`, 'esac', 'exec "$REAL_GIT" "$@"', ''].join('\n'));
  chmodSync(wrapper, 0o755);
  return { ...side, env: { ...side.env, PATH: `${folder}${path.delimiter}${side.env.PATH ?? ''}` } };
}

/** Gives fix-login on `side` the start block `start`, and syncs it. */
function seedStart(side: Side, start: Start): void {
  within(side, ({ store }) => assert.ok(store.backlog.update(APP_KEY, 'fix-login', (text) => setLocationBullet(text, 'start', startText(start)) ?? assert.fail('fix-login has no ## Location'))));
  sync(side);
}

/** A start block of fix-login that ran out a minute before T0, after a launch on `host` that may have opened a thread. */
const expiredLaunch = (id: string, host: string): Start => ({
  id,
  state: 'launching',
  host,
  caller: 'thread-old',
  since: '2026-12-12T09:49:00.000Z',
  expires: '2026-12-12T09:59:00.000Z',
  attempt: '2026-12-12T09:49:00.000Z',
});

function requested(result: StartResult): Extract<StartResult, { status: 'requested' }> {
  assert.equal(result.status, 'requested', JSON.stringify(result));
  return result as Extract<StartResult, { status: 'requested' }>;
}

const startOf = (side: Side): Start | undefined =>
  within(side, ({ store }) => parseLedger((store.active.read(APP_KEY, 'fix-login') ?? store.backlog.read(APP_KEY, 'fix-login'))?.text ?? '').location.start);

const requestOn = (bare: string, id: string) => {
  const file = `requests/host-a/${id}.json`;
  assert.ok(remoteFiles(bare).includes(file), `no ${file} on the remote`);
  return parseRequest(remoteText(bare, file));
};

/** A t3 for B's pickup that keeps each thread it starts and finds a start's thread by its marker. */
function pickupT3() {
  const threads: { threadId: string; root: string; message: string }[] = [];
  const t3: PickupT3 = {
    startThread: (root, message) => {
      threads.push({ threadId: `thread-${threads.length + 1}`, root, message });
      return { kind: 'started', threadId: `thread-${threads.length}` };
    },
    findStartThread: (root, id) => {
      const found = threads.find((thread) => thread.root === root && startMarker(id).test(thread.message));
      return found === undefined ? { kind: 'none' } : { kind: 'found', threadId: found.threadId };
    },
    addProject: () => ({ kind: 'added' }),
  };
  return { t3, threads };
}

test('task start --on a machine with a mailbox writes a start request for it in this host’s folder, with its checkout as the root', async (t) => {
  const { bare, a, b } = await twoHosts(t);

  const result = requested(startOnB(a));

  assert.deepEqual(result, { status: 'requested', slug: 'fix-login', repo: APP_KEY, host: 'host-b', start: result.start });
  const line = `go fix-login@${APP_KEY} #start:${result.start}`;
  assert.deepEqual(requestOn(bare, result.start), { version: 1, kind: 'start', id: result.start, from: { host: 'host-a', thread: 'thread-a' }, to: 'host-b', at: T0, deadline: startOf(a)?.expires, repo: APP_KEY, message: line, root: b.m.app });
  assert.deepEqual([startOf(a)?.id, startOf(a)?.state, startOf(a)?.host], [result.start, 'reserved', 'host-b']);
});

test('task start --on a machine with a mailbox, while this machine writes no mailbox records, relays the start line over MCP and writes no request', async (t) => {
  const { bare, a } = await twoHosts(t);
  writeSettings(a.m, { storage: 'git', host: 'host-a', mailboxWriters: false });

  const relay = startOnB(a);

  assert.equal(relay.status, 'relay', JSON.stringify(relay));
  assert.deepEqual(remoteFiles(bare).filter((file) => file.startsWith('requests/')), []);
});

test('task start --on a machine with a mailbox, with a runtime mode, writes no request and relays the start line over MCP', async (t) => {
  const { bare, a, b } = await twoHosts(t);

  const relay = within(a, (context) => startTask(context, { name: `fix-login@${APP_KEY}` }, { on: 'host-b', runtimeMode: 'full-access' }, fakeStartT3()), { env: ON_A });

  const id = String(startOf(a)?.id);
  assert.deepEqual(relay, { status: 'relay', slug: 'fix-login', repo: APP_KEY, host: 'host-b', start: id, expires: startOf(a)?.expires, line: `go fix-login@${APP_KEY} #start:${id}`, root: b.m.app });
  assert.deepEqual(remoteFiles(bare).filter((file) => file.startsWith('requests/')), []);
});

test('task start --on a machine with a mailbox and no checkout of the repo asks it to clone the repo into its repos folder', async (t) => {
  const { bare, a } = await twoHosts(t);
  // A repo with a remote, as another machine can clone only that; APP_KEY is the path of a folder on this machine.
  const web = 'github.com/me/web';
  within(a, ({ store }) => assert.ok(store.backlog.create(web, 'fix-web', ledgerText({ slug: 'fix-web', main: '/Users/a/repos/web', branch: 'fix-web' }))));
  sync(a);

  const result = requested(within(a, (context) => startTask(context, { name: `fix-web@${web}` }, { on: 'host-b' }, fakeStartT3()), { env: ON_A }));

  const request = requestOn(bare, result.start);
  assert.ok(!('problem' in request) && request.kind === 'start' && 'clone' in request, JSON.stringify(request));
  assert.deepEqual(request.clone, { url: cloneUrl(web), folder: cloneFolder(B_REPOS, web) });
  assert.ok(request.clone.folder.startsWith(`${B_REPOS}/`), request.clone.folder);
});

test('R1: task start --on host-b on host-a opens one thread on host-b whose first message is the start line, and its arrival there claims the task, with no other step', async (t) => {
  const { a, b } = await twoHosts(t);

  const result = requested(startOnB(a));
  sync(b);
  const pickup = pickupT3();
  within(b, (context) => pickUpStarts(context, { t3: pickup.t3 }));

  assert.deepEqual(pickup.threads, [{ threadId: 'thread-1', root: b.m.app, message: `go fix-login@${APP_KEY} #start:${result.start}` }]);
  const arrived = within(b, (context) => arriveTask(context, `fix-login@${APP_KEY}`, { start: result.start }, { pull: () => {}, pause: () => {} }), {
    env: { CLAUDE_CODE_SESSION_ID: 'session-b', T3CODE_THREAD_ID: 'thread-1' },
    cwd: b.m.app,
  });
  assert.equal(arrived.status, 'arrived', JSON.stringify(arrived));
  const active = within(b, ({ store }) => store.active.read(APP_KEY, 'fix-login'));
  assert.ok(active !== undefined, 'fix-login is not active on host-b');
  const ledger = parseLedger(active.text);
  assert.deepEqual([ledger.location.claim?.session, ledger.location.start?.state], ['session-b', 'arrived']);
});

test('task start --on whose request is refused, as the target lost its mailbox since the plan, puts the reservation back', async (t) => {
  const { bare, a } = await twoHosts(t);
  const lost = afterReserving(a, { readHost: (read, host) => (host === 'host-b' ? { ...(read(host) ?? assert.fail('no record of host-b')), mailbox: undefined } : read(host)) });

  const result = startOnB(lost);

  assert.equal(result.status, 'refused', JSON.stringify(result));
  assert.match((result as { reason: string }).reason, /host-b has no mailbox/);
  assert.equal(startOf(a), undefined);
  assert.deepEqual(remoteFiles(bare).filter((file) => file.startsWith('requests/')), []);
});

test('task start --on whose request push fails in doubt keeps the reservation, as the request may be on the remote', async (t) => {
  const { a } = await twoHosts(t);

  const result = startOnB(hangsUpAfterFirstPush(a));

  assert.equal(result.status, 'refused', JSON.stringify(result));
  assert.match((result as { reason: string }).reason, /may have been pushed, or not/);
  assert.deepEqual([startOf(a)?.state, startOf(a)?.host], ['reserved', 'host-b']);
});

test('task start --on whose start id another process on this machine holds gives starting, and keeps the reservation', async (t) => {
  const { a } = await twoHosts(t);
  const reservation = within(a, (context) => reserveStart(context, { repo: APP_KEY, slug: 'fix-login' }, { host: 'host-b', caller: 'thread-a', inPlace: false }));
  assert.equal(reservation.kind, 'reserved', JSON.stringify(reservation));
  const { id } = (reservation as { start: Start }).start;
  const holder = await heldElsewhere(a.h, id);

  let result: StartResult;
  try {
    result = startOnB(a);
  } finally {
    await holder.release();
  }

  assert.deepEqual(result, { status: 'starting', slug: 'fix-login', repo: APP_KEY, host: 'host-b' });
  assert.equal(startOf(a)?.id, id);
});

test('task start --on outside a T3 thread, while the writers went off between the plan and the request, leaves nothing reserved', async (t) => {
  const { a } = await twoHosts(t);
  const off = afterReserving(a, { after: () => writeSettings(a.m, { storage: 'git', host: 'host-a', mailboxWriters: false }) });

  const result = startOnB(off, { CLAUDE_CODE_SESSION_ID: 'session-a' });

  assert.equal(result.status, 'refused', JSON.stringify(result));
  assert.match((result as { reason: string }).reason, /T3 thread/);
  assert.equal(startOf(a), undefined);
});

test('task start --on another machine of a task whose expired start may have opened a thread on this one leaves that start as it was', async (t) => {
  const { a } = await twoHosts(t);
  const expired = expiredLaunch('Here-1', 'host-a');
  seedStart(a, expired);

  const result = startOnB(a);

  assert.deepEqual(startOf(a), expired);
  assert.equal(result.status, 'refused', JSON.stringify(result));
  assert.match((result as { reason: string }).reason, /may have opened a thread on host-a/);
});

test('task start --on whose request cannot be written for an old start id it took over puts that start back as it was', async (t) => {
  const { bare, a } = await twoHosts(t);
  const expired = expiredLaunch('_Old-1', 'host-b');
  seedStart(a, expired);

  assert.throws(() => startOnB(a), /from before start ids named mailbox records/);

  assert.deepEqual(startOf(a), expired);
  assert.deepEqual(remoteFiles(bare).filter((file) => file.startsWith('requests/')), []);
});

/** Puts a line in the launch log of the start `store` holds for fix-login that its reader refuses, so each later read of it throws. */
function breakLaunchLog(side: Side, store: LedgerStore): void {
  const { id } = parseLedger(store.backlog.read(APP_KEY, 'fix-login')?.text ?? '').location.start ?? assert.fail('nothing reserved');
  const file = launchLogFile(side.h, id);
  mkdirSync(path.dirname(file), { recursive: true });
  appendFileSync(file, 'not a log entry\n');
}

test('task start --on whose request throws, while its launch log cannot tell whether a push was tried, keeps the reservation and is refused in doubt', async (t) => {
  const { bare, a } = await twoHosts(t);

  const result = startOnB(afterReserving(a, { after: (store) => breakLaunchLog(a, store) }));

  assert.equal(result.status, 'refused', JSON.stringify(result));
  assert.match((result as { reason: string }).reason, /may have been pushed, or not: Line 1 of the launch log .* cannot be read/);
  assert.deepEqual([startOf(a)?.state, startOf(a)?.host, startOf(a)?.caller], ['reserved', 'host-b', 'thread-a']);
  assert.deepEqual(remoteFiles(bare).filter((file) => file.startsWith('requests/')), []);
});

test('task start --on whose writers went off once its request push was logged as tried keeps the reservation, as ledger serve pushes that request yet', async (t) => {
  const { a } = await twoHosts(t);
  const offAtTheTry = afterReserving(a, {
    readHost: (read, host) => {
      if (host === 'host-b') writeSettings(a.m, { storage: 'git', host: 'host-a', mailboxWriters: false });
      return read(host);
    },
  });

  const result = startOnB(offAtTheTry, { CLAUDE_CODE_SESSION_ID: 'session-a' });

  assert.equal(result.status, 'refused', JSON.stringify(result));
  assert.match((result as { reason: string }).reason, /may have been pushed, or not/);
  assert.deepEqual([startOf(a)?.state, startOf(a)?.host, startOf(a)?.caller], ['reserved', 'host-b', 'session-a']);
});

test('a start --on whose takeover is of an id this machine relayed over MCP puts that start back, as no mailbox looks for its thread there', async (t) => {
  const { bare, a } = await twoHosts(t);
  const expired = expiredLaunch('There-1', 'host-b');
  seedStart(a, expired);
  withLaunchLog(a.h, 'There-1', (log) => {
    log.recordPath('mcp');
    log.recordAttempt(expired.since);
  });

  const result = startOnB(a);

  assert.equal(result.status, 'refused', JSON.stringify(result));
  assert.match((result as { reason: string }).reason, /a launch over MCP could open a second one/);
  assert.deepEqual(startOf(a), expired);
  assert.deepEqual(remoteFiles(bare).filter((file) => file.startsWith('requests/')), []);
});

test('a start --on that resumes its caller\'s reservation of an id this machine relayed over MCP gives starting, as that relay may be out, and writes no request', async (t) => {
  const { bare, a } = await twoHosts(t);
  const relayed: Start = { id: 'Relayed-1', state: 'reserved', host: 'host-b', caller: 'thread-a', since: T0, expires: '2026-12-12T10:10:00.000Z' };
  seedStart(a, relayed);
  withLaunchLog(a.h, 'Relayed-1', (log) => {
    log.recordPath('mcp');
    log.recordAttempt(T0);
  });

  assert.deepEqual(startOnB(a), { status: 'starting', slug: 'fix-login', repo: APP_KEY, host: 'host-b' });

  assert.deepEqual(startOf(a), relayed);
  assert.deepEqual(remoteFiles(bare).filter((file) => file.startsWith('requests/')), []);
});
