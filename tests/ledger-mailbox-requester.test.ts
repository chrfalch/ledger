// LLP 0004 "Requester offline" and "Deadlines and reports": this host's requests whose push may not have landed are
// pushed again, and done results, old launch logs and old receipts are removed.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { Console } from 'node:console';
import { appendFileSync, chmodSync, existsSync, lutimesSync, mkdirSync, readFileSync, renameSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { parseLedger, type Start } from '../tools/ledger/format.js';
import { gitStore } from '../tools/ledger/git-store.js';
import { requestJson, sendRequestId, type MailboxResult, type SendRequest, type StartRequest } from '../tools/ledger/mailbox.js';
import { launchLogFile, localMailboxFolder, messageSha256, withLaunchLog, type LaunchLog, type LoggedRequest } from '../tools/ledger/mailbox-local.js';
import { receivedFolder, receiveMailboxMessage } from '../tools/ledger/mailbox-receipt.js';
import { republishRequests } from '../tools/ledger/mailbox-requester.js';
import { claim, pushRequest, pushResult, removeRecord } from '../tools/ledger/mailbox-store.js';
import { tidyMailbox } from '../tools/ledger/mailbox-tidy.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import { Collected, inRun } from '../tools/ledger/run-io.js';
import { requestSend, type SendRequestInput, type SendT3 } from '../tools/ledger/send-request.js';
import { checkMcpLaunch, requestStart } from '../tools/ledger/start-request.js';
import { launchStart, putBack, reserveStart, type Launch, type StartT3, type StartTask } from '../tools/ledger/start-reservation.js';
import { startMarker } from '../tools/ledger/t3-client.js';
import type { LedgerStore } from '../tools/ledger/store.js';
import { allowRemoteForTests, syncLedgers } from '../tools/ledger/sync.js';
import type { Context } from '../tools/ledger/write.js';
import { fakeClock, git, type FakeClock } from './ledger-core-fixtures.js';
import { answerGh, APP_KEY, ledgerOkHere, machine, quietEnv, remote, remoteFiles, remoteHead, setUpHere, type Machine } from './ledger-git-fixtures.js';
import { writeSettings } from './ledger-other-machines-shared.js';

const T0 = '2026-12-12T10:00:00.000Z';
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** Past the day a result whose request is gone is kept, and so past every request's deadline. */
const AFTER_A_DAY = Date.parse(T0) + DAY + MINUTE;
const ROOT = '/Users/me/repos/app';
const TASK: StartTask = { repo: APP_KEY, slug: 'fix-login' };
const MODULE = path.resolve(import.meta.dirname, '../tools/ledger/mailbox-local.ts');
const REAL_GIT = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
const SERVING = { commit: 'a1b2c3d', since: T0 };
const SEND_OLD = sendRequestId(TASK, 'thread-9', 'msg-old');
const SEND_NEW = sendRequestId(TASK, 'thread-9', 'msg-new');

// ----------------------------------------------------------------------------------------------------------- sides

type Side = { h: string; env: NodeJS.ProcessEnv; clock: FakeClock; open: () => LedgerStore; m: Machine };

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

const gitSide = (m: Machine, clock: FakeClock): Side => ({ h: m.h, env: quietEnv(m), clock, open: () => gitStore(ledgerPaths(m.h), { backgroundSync: false }), m });

const clone = (side: Side): string => path.join(side.h, '.claude/ledger-data');

const sync = (side: Side): void => within(side, ({ paths }) => syncLedgers(paths, () => {}, { quiet: true }));

/** Host A, the requester, with the task fix-login, and host B, the target, on one remote; both serve the mailbox. */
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
  const sides = { bare, a: gitSide(am, clock), b: gitSide(bm, clock) };
  sync(sides.b);
  for (const [side, host] of [[sides.b, 'host-b'], [sides.a, 'host-a']] as const) {
    within(side, ({ store }) => store.hosts.write({ host, claims: [], repos: {}, mailbox: SERVING, writtenAt: T0 }));
    sync(side);
  }
  return sides;
}

/** `side` with a git that runs the shell text `onPush` for each push; a push goes on unless `onPush` exits. */
function wrapPushes(side: Side, onPush: string): Side {
  const folder = path.join(side.h, 'git-wrapper');
  mkdirSync(folder, { recursive: true });
  const wrapper = path.join(folder, 'git');
  writeFileSync(wrapper, ['#!/bin/sh', `REAL_GIT="${REAL_GIT}"`, 'case " $* " in', `  *" push "*) ${onPush} ;;`, 'esac', 'exec "$REAL_GIT" "$@"', ''].join('\n'));
  chmodSync(wrapper, 0o755);
  return { ...side, env: { ...side.env, PATH: `${folder}${path.delimiter}${side.env.PATH ?? ''}` } };
}

const HUNG_UP = 'echo "fatal: the remote end hung up unexpectedly" >&2; exit 128';

const has = (bare: string, file: string): boolean => remoteFiles(bare).includes(file);

const inClone = (side: Side, file: string): boolean => existsSync(path.join(clone(side), file));

/** The bytes of `file` on the remote's tip, with no trimming. */
const remoteBytes = (bare: string, file: string): string => spawnSync(REAL_GIT, ['-C', bare, 'show', `refs/heads/main:${file}`], { encoding: 'utf8' }).stdout;

/** Another process that holds the lock of `id` in the HOME `h` until `release` is called. */
async function heldElsewhere(h: string, id: string): Promise<{ release: () => Promise<void> }> {
  const script = `import { withLaunchLog } from ${JSON.stringify(MODULE)};
import { readFileSync } from 'node:fs';
withLaunchLog(${JSON.stringify(h)}, ${JSON.stringify(id)}, () => { process.stdout.write('held\\n'); readFileSync(0); });`;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { stdio: ['pipe', 'pipe', 'inherit'] });
  const exited = new Promise<void>((resolve) => child.on('exit', () => resolve()));
  await new Promise<void>((resolve, reject) => {
    child.stdout.on('data', (chunk: Buffer) => chunk.toString().includes('held') && resolve());
    child.on('exit', (code) => reject(new Error(`the holder exited ${code} before it held the lock`)));
  });
  return {
    release: async () => {
      child.stdin.end();
      await exited;
    },
  };
}

function logged<T>(side: Side, id: string, work: (log: LaunchLog) => T): T {
  const done = within(side, () => withLaunchLog(side.h, id, work));
  assert.notEqual(done, 'busy');
  return (done as { value: T }).value;
}

const loggedRequest = (side: Side, id: string): LoggedRequest | undefined => logged(side, id, (log) => log.readRequest());

// ------------------------------------------------------------------------------------------------------- requests

const reserveFor = (side: Side): Start => {
  const reservation = within(side, (context) => reserveStart(context, TASK, { host: 'host-b', caller: 'caller-a', inPlace: false }));
  assert.equal(reservation.kind, 'reserved', JSON.stringify(reservation));
  return (reservation as { start: Start }).start;
};

const startLine = (id: string): string => `go fix-login@${APP_KEY} #start:${id}`;

const request = (side: Side, start: Start) =>
  within(side, (context) =>
    requestStart(context, { repo: TASK.repo, start, to: 'host-b', message: startLine(start.id), root: ROOT, thread: 'thread-a', putBack: () => putBack(context, TASK, start, undefined) }),
  );

/** The request requestStart writes for `start` at T0. */
const requestOf = (start: Start): StartRequest => ({
  version: 1,
  kind: 'start',
  id: start.id,
  from: { host: 'host-a', thread: 'thread-a' },
  to: 'host-b',
  at: T0,
  deadline: start.expires,
  repo: APP_KEY,
  message: startLine(start.id),
  root: ROOT,
});

const startRequest = (id: string, extra: Partial<StartRequest> = {}): StartRequest =>
  ({
    version: 1,
    kind: 'start',
    id,
    from: { host: 'host-a', thread: 'thread-a' },
    to: 'host-b',
    at: T0,
    deadline: new Date(Date.parse(T0) + 10 * MINUTE).toISOString(),
    repo: APP_KEY,
    message: `go fix-login@${APP_KEY} #start:${id}`,
    root: ROOT,
    ...extra,
  }) as StartRequest;

const requestFile = (id: string, host = 'host-a'): string => `requests/${host}/${id}.json`;

const republish = (side: Side): string[] => within(side, (context) => republishRequests(context));

/** The log a requester that stopped right after it logged the try, before its push ran, leaves behind. */
const stoppedBeforePush = (side: Side, written: StartRequest): void =>
  logged(side, written.id, (log) => {
    log.recordPath('mailbox');
    log.recordRequest(written);
    log.recordRequestPushTried();
  });

test('a start request logs its text before the push, and that it landed', async (t) => {
  const { a } = await twoHosts(t);
  const start = reserveFor(a);

  assert.equal(request(a, start).kind, 'requested');

  assert.deepEqual(loggedRequest(a, start.id), { text: requestJson(requestOf(start)), request: requestOf(start), push: 'landed' });
});

test('a start request whose push is surely refused logs it refused', async (t) => {
  const { bare, a } = await twoHosts(t);
  const start = reserveFor(a);
  renameSync(bare, `${bare}-away`);

  assert.equal(request(a, start).kind, 'refused');

  assert.equal(loggedRequest(a, start.id)?.push, 'refused');
  renameSync(`${bare}-away`, bare);
});

test('a start request whose push failed in doubt is pushed again unchanged by republish, logged landed, and a second republish does nothing', async (t) => {
  const { bare, a } = await twoHosts(t);
  const start = reserveFor(a);
  assert.equal(request(wrapPushes(a, HUNG_UP), start).kind, 'unknown');
  assert.equal(has(bare, requestFile(start.id)), false);
  assert.equal(loggedRequest(a, start.id)?.push, undefined, 'a push in doubt logs no outcome');
  a.clock.advance(MINUTE);

  const done = republish(a);

  assert.equal(done.length, 1, JSON.stringify(done));
  assert.match(done[0], new RegExp(start.id));
  assert.equal(remoteBytes(bare, requestFile(start.id)), requestJson(requestOf(start)), 'the request is pushed byte for byte as it was first written');
  assert.equal(loggedRequest(a, start.id)?.push, 'landed');
  const head = remoteHead(bare);

  assert.deepEqual(republish(a), []);
  assert.equal(remoteHead(bare), head);
});

test('a retry of a start request whose push failed in doubt pushes the request it logged, not a new one', async (t) => {
  const { bare, a } = await twoHosts(t);
  const start = reserveFor(a);
  assert.equal(request(wrapPushes(a, HUNG_UP), start).kind, 'unknown');
  a.clock.advance(MINUTE);

  const retry = request(a, start);

  assert.equal(retry.kind, 'requested', JSON.stringify(retry));
  assert.equal(remoteBytes(bare, requestFile(start.id)), requestJson(requestOf(start)));
  assert.equal(loggedRequest(a, start.id)?.push, 'landed');
});

test('a request whose push landed though its reply was lost counts as landed on republish, and is not pushed twice', async (t) => {
  const { bare, a } = await twoHosts(t);
  const start = reserveFor(a);
  assert.equal(request(wrapPushes(a, `"$REAL_GIT" "$@"; mv "${bare}" "${bare}-away"; exit 1`), start).kind, 'unknown');
  renameSync(`${bare}-away`, bare);
  const head = remoteHead(bare);

  assert.equal(republish(a).length, 1);

  assert.equal(remoteHead(bare), head);
  assert.equal(loggedRequest(a, start.id)?.push, 'landed');
});

test('a refused request is never pushed again: its reservation was put back', async (t) => {
  const { bare, a } = await twoHosts(t);
  const start = reserveFor(a);
  renameSync(bare, `${bare}-away`);
  assert.equal(request(a, start).kind, 'refused');
  renameSync(`${bare}-away`, bare);

  assert.deepEqual(republish(a), []);

  assert.equal(has(bare, requestFile(start.id)), false);
});

test('a request past its deadline is not pushed again', async (t) => {
  const { bare, a } = await twoHosts(t);
  const start = reserveFor(a);
  assert.equal(request(wrapPushes(a, HUNG_UP), start).kind, 'unknown');
  a.clock.set(new Date(Date.parse(start.expires) + 1).toISOString());

  assert.deepEqual(republish(a), []);

  assert.equal(has(bare, requestFile(start.id)), false);
  assert.equal(loggedRequest(a, start.id)?.push, undefined);
});

test('a log whose request names another host, or that goes by MCP, is never pushed from', async (t) => {
  const { bare, a } = await twoHosts(t);
  stoppedBeforePush(a, startRequest('st-other', { from: { host: 'host-b', thread: null }, to: 'host-a' }));
  assert.equal(within(a, () => checkMcpLaunch(a.h, 'st-mcp')), 'go');
  assert.throws(() => logged(a, 'st-mcp', (log) => log.recordRequest(startRequest('st-mcp'))), /mailbox/, 'an MCP id logs no request');

  assert.deepEqual(republish(a), []);

  assert.deepEqual(remoteFiles(bare).filter((file) => file.startsWith('requests/')), []);
});

test('a requester that stopped between logging the try and the push has its request pushed by republish', async (t) => {
  const { bare, a } = await twoHosts(t);
  const written = startRequest('st-crash');
  stoppedBeforePush(a, written);

  assert.equal(republish(a).length, 1);

  assert.equal(remoteBytes(bare, requestFile('st-crash')), requestJson(written));
  assert.equal(loggedRequest(a, 'st-crash')?.push, 'landed');
});

test('republish skips an id whose lock another process holds, and takes it later', async (t) => {
  const { bare, a } = await twoHosts(t);
  stoppedBeforePush(a, startRequest('st-busy'));
  const holder = await heldElsewhere(a.h, 'st-busy');
  try {
    assert.deepEqual(republish(a), []);
  } finally {
    await holder.release();
  }
  assert.equal(has(bare, requestFile('st-busy')), false);

  assert.equal(republish(a).length, 1);
  assert.ok(has(bare, requestFile('st-busy')));
});

test('republish pushes nothing while the writers are off', async (t) => {
  const { bare, a } = await twoHosts(t);
  stoppedBeforePush(a, startRequest('st-off'));
  writeSettings(a.m, { storage: 'git', host: 'host-a' });

  assert.deepEqual(republish(a), []);

  assert.equal(has(bare, requestFile('st-off')), false);
});

test('a log from before requests were logged is still read, and a torn request line is ignored', async (t) => {
  const { a } = await twoHosts(t);
  const file = launchLogFile(a.h, 'st-old');
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ path: 'mailbox', at: T0 })}\n${JSON.stringify({ requestPush: 'tried', at: T0 })}\n`);
  appendFileSync(file, JSON.stringify({ request: requestJson(startRequest('st-old')), at: T0 }).slice(0, 40));

  assert.deepEqual(logged(a, 'st-old', (log) => [log.read(), log.readRequest()]), [{ path: 'mailbox', requestPushTried: true, attempts: [] }, undefined]);
  assert.deepEqual(republish(a), []);
});

test('an id logs one request: another text is refused while a push of the first may be out', async (t) => {
  const { a } = await twoHosts(t);
  stoppedBeforePush(a, startRequest('st-1'));

  logged(a, 'st-1', (log) => log.recordRequest(startRequest('st-1')));
  assert.throws(() => logged(a, 'st-1', (log) => log.recordRequest(startRequest('st-1', { at: '2026-12-12T10:01:00.000Z' }))), /request/);
  assert.throws(() => logged(a, 'st-1', (log) => log.recordRequest(startRequest('st-2'))), /st-2/);
});

// ---------------------------------------------------------------------------------------------------------- tidying

const launched = (id: string, host = 'host-b'): MailboxResult => ({ version: 1, id, kind: 'start', host, at: T0, state: 'launched', thread: 'thread-1' });

const launching = (id: string): MailboxResult => ({ version: 1, id, kind: 'start', host: 'host-b', at: T0, state: 'launching', attempt: 1 });

const resultFile = (id: string, host = 'host-b'): string => `results/${host}/${id}.json`;

const tidy = (side: Side, now: number | string): string[] => within(side, (context) => tidyMailbox(context, new Date(now)));

function pushedResult(side: Side, result: MailboxResult): void {
  assert.deepEqual(within(side, (context) => pushResult(context, result, 'none')), { kind: 'pushed' });
}

function pushedRequest(side: Side, written: StartRequest): void {
  assert.equal(within(side, (context) => pushRequest(context, written)).kind, 'pushed');
}

const committed = (side: Side, file: string): boolean => git(side.h, clone(side), 'ls-files', '--', file) !== '';

test('a final result whose request is gone is removed on the remote and in the clone', async (t) => {
  const { bare, b } = await twoHosts(t);
  pushedResult(b, launched('st-1'));
  assert.ok(inClone(b, resultFile('st-1')));

  const done = tidy(b, AFTER_A_DAY);

  assert.equal(done.length, 1, JSON.stringify(done));
  assert.match(done[0], /st-1/);
  assert.equal(has(bare, resultFile('st-1')), false);
  assert.equal(inClone(b, resultFile('st-1')), false);
  assert.equal(committed(b, resultFile('st-1')), false);
  sync(b);
  assert.equal(has(bare, resultFile('st-1')), false, 'a later sync does not put it back');
});

test('a final result whose request is gone stays a day after it was written, as the same request may yet be pushed again before its deadline', async (t) => {
  const { bare, b } = await twoHosts(t);
  pushedResult(b, { version: 1, id: 'st-day', kind: 'start', host: 'host-b', at: T0, state: 'denied', check: 'reservation', reason: 'no task holds the start' });

  assert.deepEqual(tidy(b, Date.parse(T0) + DAY), []);
  assert.ok(has(bare, resultFile('st-day')));

  assert.equal(tidy(b, Date.parse(T0) + DAY + 1).length, 1);
  assert.equal(has(bare, resultFile('st-day')), false);
});

test('a final result whose request is still there stays', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  pushedRequest(a, startRequest('st-2'));
  sync(b);
  pushedResult(b, launched('st-2'));

  assert.deepEqual(tidy(b, AFTER_A_DAY), []);

  assert.ok(has(bare, resultFile('st-2')));
  assert.ok(inClone(b, resultFile('st-2')));
});

test('a result whose request is on the remote but not yet in the clone stays', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  pushedResult(b, launched('st-3'));
  pushedRequest(a, startRequest('st-3'));

  assert.deepEqual(tidy(b, AFTER_A_DAY), []);

  assert.ok(has(bare, resultFile('st-3')));
  assert.ok(inClone(b, resultFile('st-3')));
});

test('a claim whose request is gone stays for 7 days, then is removed', async (t) => {
  const { bare, b } = await twoHosts(t);
  assert.deepEqual(within(b, (context) => claim(context, launching('st-4'))), { kind: 'claimed' });

  assert.deepEqual(tidy(b, Date.parse(T0) + 7 * DAY), []);
  assert.ok(has(bare, resultFile('st-4')));

  assert.equal(tidy(b, Date.parse(T0) + 7 * DAY + MINUTE).length, 1);
  assert.equal(has(bare, resultFile('st-4')), false);
  assert.equal(inClone(b, resultFile('st-4')), false);
});

test('a result that changed on the remote since the clone read it is not removed', async (t) => {
  const { bare, b } = await twoHosts(t);
  pushedResult(b, launched('st-5'));
  const changed = `${JSON.stringify({ ...launched('st-5'), thread: 'thread-2' }, null, 2)}\n`;
  const other = path.join(b.h, 'other-writer');
  git(b.h, b.h, 'clone', '--quiet', bare, other);
  writeFileSync(path.join(other, resultFile('st-5')), changed);
  git(b.h, other, 'commit', '--quiet', '--no-verify', '-am', 'another write of the result');
  git(b.h, other, 'push', '--quiet', '--no-verify', 'origin', 'HEAD:main');

  tidy(b, AFTER_A_DAY);

  assert.equal(remoteBytes(bare, resultFile('st-5')), changed);
  assert.ok(inClone(b, resultFile('st-5')));
});

test("another host's result is never touched", async (t) => {
  const { bare, a, b } = await twoHosts(t);
  pushedResult(a, launched('st-6', 'host-a'));
  sync(b);

  assert.deepEqual(tidy(b, AFTER_A_DAY), []);

  assert.ok(has(bare, resultFile('st-6', 'host-a')));
  assert.ok(inClone(b, resultFile('st-6', 'host-a')));
});

test('with the writers off, nothing is removed: no result, launch log or receipt', async (t) => {
  const { bare, b } = await twoHosts(t);
  pushedResult(b, launched('st-7'));
  within(b, () => checkMcpLaunch(b.h, 'old-1'));
  receiveMailboxMessage(b.h, SEND_OLD);
  const now = Date.parse(T0) + 8 * DAY;
  utimesSync(path.join(receivedFolder(b.h), SEND_OLD), new Date(now - 3 * DAY), new Date(now - 3 * DAY));
  writeSettings(b.m, { storage: 'git', host: 'host-b' });

  assert.deepEqual(tidy(b, now), []);

  assert.ok(has(bare, resultFile('st-7')));
  assert.ok(inClone(b, resultFile('st-7')));
  assert.ok(existsSync(launchLogFile(b.h, 'old-1')));
  assert.ok(existsSync(path.join(receivedFolder(b.h), SEND_OLD)));
});

test('a launch log over 7 days old is removed only when nothing in it can have reached t3 or the remote; every other is kept', async (t) => {
  const { b } = await twoHosts(t);
  const at = (minutes: number): string => new Date(Date.parse(T0) + minutes * MINUTE).toISOString();
  within(b, () => checkMcpLaunch(b.h, 'path-only'));
  logged(b, 'all-dropped', (log) => {
    log.recordAttempt(at(0), { root: ROOT, messageSha256: messageSha256('go') });
    log.recordDropped(at(0));
  });
  logged(b, 'attempted', (log) => log.recordAttempt(at(0), { root: ROOT, messageSha256: messageSha256('go') }));
  const sendId = sendRequestId(TASK, 'thread-9', 'msg-sent');
  logged(b, sendId, (log) => {
    log.recordSendAttempt(at(0), messageSha256('hello'));
    log.recordSending(at(0));
  });
  stoppedBeforePush(b, startRequest('pushed', { from: { host: 'host-b', thread: null }, to: 'host-a' }));
  b.clock.advance(DAY);
  within(b, () => checkMcpLaunch(b.h, 'newer'));
  const now = Date.parse(T0) + 7 * DAY + MINUTE;

  const done = tidy(b, now);

  const kept = ['path-only', 'all-dropped', 'attempted', sendId, 'pushed', 'newer'].filter((id) => existsSync(launchLogFile(b.h, id)));
  assert.deepEqual(kept, ['attempted', sendId, 'pushed', 'newer']);
  assert.deepEqual(done.filter((line) => /launch log/.test(line)).length, 2, JSON.stringify(done));
});

test("a target's launch log is kept when its result is removed, as the attempt may have reached t3", async (t) => {
  const { bare, b } = await twoHosts(t);
  logged(b, 'st-t', (log) => {
    log.recordAttempt(T0, { root: ROOT, messageSha256: messageSha256('go') });
    log.recordThread(T0, 'thread-1');
  });
  pushedResult(b, launched('st-t'));

  tidy(b, Date.parse(T0) + 8 * DAY);

  assert.equal(has(bare, resultFile('st-t')), false);
  assert.ok(existsSync(launchLogFile(b.h, 'st-t')));
});

test('tidy never removes a launch log whose lock this process holds', async (t) => {
  const { b } = await twoHosts(t);
  within(b, () => checkMcpLaunch(b.h, 'held-here'));

  logged(b, 'held-here', () => tidy(b, Date.parse(T0) + 8 * DAY));

  assert.ok(existsSync(launchLogFile(b.h, 'held-here')));
});

test('a launch log whose lock another process holds is never removed', async (t) => {
  const { b } = await twoHosts(t);
  within(b, () => checkMcpLaunch(b.h, 'old-3'));
  const now = Date.parse(T0) + 8 * DAY;
  const holder = await heldElsewhere(b.h, 'old-3');
  try {
    tidy(b, now);
    assert.ok(existsSync(launchLogFile(b.h, 'old-3')));
  } finally {
    await holder.release();
  }

  tidy(b, now);
  assert.equal(existsSync(launchLogFile(b.h, 'old-3')), false);
});

test('a receipt marked over 2 days ago is removed, a newer one stays', async (t) => {
  const { b } = await twoHosts(t);
  const now = Date.parse(T0) + DAY;
  receiveMailboxMessage(b.h, SEND_OLD);
  receiveMailboxMessage(b.h, SEND_NEW);
  const mark = (id: string, at: number): void => utimesSync(path.join(receivedFolder(b.h), id), new Date(at), new Date(at));
  mark(SEND_OLD, now - 2 * DAY - MINUTE);
  mark(SEND_NEW, now - 2 * DAY + MINUTE);

  tidy(b, now);

  assert.equal(existsSync(path.join(receivedFolder(b.h), SEND_OLD)), false);
  assert.ok(existsSync(path.join(receivedFolder(b.h), SEND_NEW)));
});

test('a received folder that is a link is left alone', async (t) => {
  const { b } = await twoHosts(t);
  const elsewhere = path.join(b.h, 'elsewhere');
  mkdirSync(elsewhere);
  const old = path.join(elsewhere, SEND_OLD);
  writeFileSync(old, '');
  utimesSync(old, new Date(Date.parse(T0) - 10 * DAY), new Date(Date.parse(T0) - 10 * DAY));
  mkdirSync(localMailboxFolder(b.h), { recursive: true });
  symlinkSync(elsewhere, receivedFolder(b.h));

  tidy(b, T0);

  assert.ok(existsSync(old));
});

// ------------------------------------------------------------------------------------------- review round: requests

const sendInput = (fields: Partial<SendRequestInput> = {}): SendRequestInput => ({ to: 'host-b', thread: 'thread-9', message: 'Hello there', task: TASK, messageId: 'msg-1', ...fields });

const noT3: SendT3 = { deliverMessage: () => assert.fail('t3 thread send ran') };

const send = (side: Side, fields: Partial<SendRequestInput> = {}) => within(side, (context) => requestSend(context, sendInput(fields), { t3: noT3 }));

/** Writes `lines` as the launch log of `id`, as an earlier ledger or a hand edit may have left it. */
function writeLog(side: Side, id: string, lines: object[]): void {
  const file = launchLogFile(side.h, id);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, lines.map((line) => `${JSON.stringify(line)}\n`).join(''));
}

test('a send refused for certain twice in a row is refused both times', async (t) => {
  const { bare, a } = await twoHosts(t);
  renameSync(bare, `${bare}-away`);

  assert.equal(send(a).kind, 'refused');
  a.clock.advance(MINUTE);
  const again = send(a);

  assert.equal(again.kind, 'refused', JSON.stringify(again));
  renameSync(`${bare}-away`, bare);
});

test('a new request logged after a refusal is not pushed by republish before its own push was tried', async (t) => {
  const { bare, a } = await twoHosts(t);
  renameSync(bare, `${bare}-away`);
  assert.equal(send(a).kind, 'refused');
  renameSync(`${bare}-away`, bare);
  const id = sendRequestId(TASK, 'thread-9', 'msg-1');
  const later: SendRequest = { ...(loggedRequest(a, id)?.request as SendRequest), at: '2026-12-12T10:05:00.000Z', deadline: '2026-12-12T11:05:00.000Z' };
  logged(a, id, (log) => log.recordRequest(later));

  assert.deepEqual(republish(a), []);

  assert.equal(has(bare, requestFile(id)), false);
});

test('a log from before requests were logged gets the text the remote holds once its push lands, not the retry\'s', async (t) => {
  const { bare, a } = await twoHosts(t);
  const start = reserveFor(a);
  pushedRequest(a, requestOf(start));
  writeLog(a, start.id, [{ path: 'mailbox', at: T0 }, { requestPush: 'tried', at: T0 }]);
  a.clock.advance(MINUTE);

  assert.equal(request(a, start).kind, 'requested');

  assert.equal(loggedRequest(a, start.id)?.text, remoteBytes(bare, requestFile(start.id)));
  assert.equal(loggedRequest(a, start.id)?.push, 'landed');
});

test('a log from before requests were logged, whose retry is in doubt, logs no request, so republish pushes nothing', async (t) => {
  const { bare, a } = await twoHosts(t);
  const start = reserveFor(a);
  writeLog(a, start.id, [{ path: 'mailbox', at: T0 }, { requestPush: 'tried', at: T0 }]);

  assert.equal(request(wrapPushes(a, HUNG_UP), start).kind, 'unknown');

  assert.equal(loggedRequest(a, start.id), undefined);
  assert.deepEqual(republish(a), []);
  assert.equal(has(bare, requestFile(start.id)), false);
});

test('republish pushes a logged request byte for byte, also one not written as requestJson writes it', async (t) => {
  const { bare, a } = await twoHosts(t);
  const written = startRequest('st-loose');
  writeLog(a, written.id, [{ path: 'mailbox', at: T0 }, { request: JSON.stringify(written), at: T0 }, { requestPush: 'tried', at: T0 }]);

  const done = republish(a);

  assert.equal(done.length, 1, JSON.stringify(done));
  assert.match(done[0], /pushed .*st-loose.* again/);
  assert.equal(remoteBytes(bare, requestFile('st-loose')), JSON.stringify(written));
  assert.deepEqual(loggedRequest(a, 'st-loose'), { text: JSON.stringify(written), request: written, push: 'landed' });
});

test('a launch log that cannot be read gives republish and tidy a line naming its id', async (t) => {
  const { a } = await twoHosts(t);
  const file = launchLogFile(a.h, 'st-broken');
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, 'not an entry\n');

  assert.deepEqual(republish(a).filter((line) => /st-broken/.test(line)).length, 1);
  assert.deepEqual(tidy(a, Date.parse(T0) + 8 * DAY).filter((line) => /st-broken/.test(line)).length, 1);
  assert.ok(existsSync(file));
});

test('a send request whose push failed in doubt is pushed again by republish', async (t) => {
  const { bare, a } = await twoHosts(t);
  assert.equal(within(wrapPushes(a, HUNG_UP), (context) => requestSend(context, sendInput(), { t3: noT3 })).kind, 'unknown');
  const id = sendRequestId(TASK, 'thread-9', 'msg-1');

  assert.equal(republish(a).length, 1);

  assert.equal(remoteBytes(bare, requestFile(id)), loggedRequest(a, id)?.text);
  assert.equal(loggedRequest(a, id)?.push, 'landed');
});

test('republish gives a line for a request it could not push, and leaves it for the next call', async (t) => {
  const { bare, a } = await twoHosts(t);
  stoppedBeforePush(a, startRequest('st-away'));
  renameSync(bare, `${bare}-away`);

  const done = republish(a);

  renameSync(`${bare}-away`, bare);
  assert.equal(done.length, 1);
  assert.match(done[0], /could not push .*st-away/);
  assert.equal(loggedRequest(a, 'st-away')?.push, undefined);
});

// ---------------------------------------------------------------------------------------------- review round: tidy

let writers = 0;

/** Another writer of the store changes it with `change`, run in its own clone, and pushes past the pre-push hook. */
function otherWriter(side: Side, bare: string, change: (folder: string) => void): void {
  const other = path.join(side.h, `other-writer-${++writers}`);
  git(side.h, side.h, 'clone', '--quiet', bare, other);
  change(other);
  git(side.h, other, 'add', '-A', '-f');
  git(side.h, other, 'commit', '--quiet', '--no-verify', '-m', 'another writer');
  git(side.h, other, 'push', '--quiet', '--no-verify', 'origin', 'HEAD:main');
}

const MESSAGE = `go fix-login@${APP_KEY}`;

test('a local start that crashed after t3 started its thread keeps its log through a tidy, so a takeover launched from elsewhere finds the thread', async (t) => {
  const { a } = await twoHosts(t);
  const reserveHere = (caller: string): Start => {
    const reservation = within(a, (context) => reserveStart(context, TASK, { host: 'host-a', caller, inPlace: false }));
    assert.equal(reservation.kind, 'reserved', JSON.stringify(reservation));
    return (reservation as { start: Start }).start;
  };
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
  const launchIn = (start: Start, project: string): Launch => within(a, (context) => launchStart(context, TASK, start, { project, message: MESSAGE, inPlace: false }, t3));
  const first = reserveHere('caller-a');
  assert.throws(() => launchIn(first, '/repos/app-a'), /crashed/);
  a.clock.advance(8 * DAY);

  tidy(a, a.clock.now().getTime());

  assert.ok(existsSync(launchLogFile(a.h, first.id)));
  const taken = reserveHere('caller-b');
  assert.equal(taken.id, first.id);
  assert.deepEqual(launchIn(taken, '/repos/app-b'), { kind: 'launched', threadId: 'thread-1', existing: true });
  assert.equal(threads.length, 1);
});

test('a request the clone still holds, but the remote no longer does, does not keep its result', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  pushedRequest(a, startRequest('st-stale'));
  sync(b);
  pushedResult(b, launched('st-stale'));
  otherWriter(b, bare, (other) => git(b.h, other, 'rm', '--quiet', requestFile('st-stale')));

  assert.equal(tidy(b, AFTER_A_DAY).length, 1);

  assert.equal(has(bare, resultFile('st-stale')), false);
});

test('a failed send with attempts left is removed once its request is gone, as its target can no longer try it again', async (t) => {
  const { bare, b } = await twoHosts(t);
  const id = sendRequestId(TASK, 'thread-9', 'msg-failed');
  pushedResult(b, { version: 1, id, kind: 'send', host: 'host-b', at: T0, state: 'failed', attempt: 1, error: 'No running T3 Code server uses it' });

  assert.equal(tidy(b, AFTER_A_DAY).length, 1);

  assert.equal(has(bare, resultFile(id)), false);
});

test('a result whose clone text differs from HEAD is removed on the remote but stays in the clone', async (t) => {
  const { bare, b } = await twoHosts(t);
  pushedResult(b, launched('st-dirty'));
  const file = path.join(clone(b), resultFile('st-dirty'));
  const remoteText = remoteBytes(bare, resultFile('st-dirty'));
  const laterText = `${JSON.stringify({ ...launched('st-dirty'), thread: 'thread-2' }, null, 2)}\n`;
  writeFileSync(file, laterText);
  git(b.h, clone(b), 'commit', '--quiet', '--no-verify', '-am', 'a later write of the result here');
  writeFileSync(file, remoteText);

  tidy(b, AFTER_A_DAY);

  assert.equal(has(bare, resultFile('st-dirty')), false);
  assert.ok(existsSync(file));
  assert.equal(readFileSync(file, 'utf8'), remoteText, 'the working tree keeps its text');
  assert.equal(`${git(b.h, clone(b), 'show', `HEAD:${resultFile('st-dirty')}`)}\n`, laterText, 'HEAD keeps the later write');
});

test('tidy runs each part on its own: a broken log, a linked receipt folder and a done result each give their line', async (t) => {
  const { bare, b } = await twoHosts(t);
  pushedResult(b, launched('st-parts'));
  const broken = launchLogFile(b.h, 'st-broken');
  mkdirSync(path.dirname(broken), { recursive: true });
  writeFileSync(broken, 'not an entry\n');
  within(b, () => checkMcpLaunch(b.h, 'old-1'));
  const elsewhere = path.join(b.h, 'elsewhere');
  mkdirSync(elsewhere);
  symlinkSync(elsewhere, receivedFolder(b.h));

  const done = tidy(b, Date.parse(T0) + 8 * DAY);

  assert.equal(has(bare, resultFile('st-parts')), false);
  assert.equal(existsSync(launchLogFile(b.h, 'old-1')), false);
  for (const expected of [/st-parts/, /st-broken/, /old-1/, /received/]) assert.ok(done.some((line) => expected.test(line)), `${expected}: ${JSON.stringify(done)}`);
});

test('a receipt that is itself a link is never removed', async (t) => {
  const { b } = await twoHosts(t);
  receiveMailboxMessage(b.h, SEND_NEW);
  const target = path.join(b.h, 'elsewhere-receipt');
  writeFileSync(target, '');
  const link = path.join(receivedFolder(b.h), SEND_OLD);
  symlinkSync(target, link);
  const old = new Date(Date.parse(T0) - 10 * DAY);
  utimesSync(target, old, old);
  lutimesSync(link, old, old);

  tidy(b, T0);

  assert.ok(existsSync(link));
  assert.ok(existsSync(target));
});

// ------------------------------------------------------------------------------------------- the removal's outcomes

/** Removes the result `id` of B as tidy would, with the text the clone holds. */
const removeResult = (side: Side, id: string) =>
  within(side, (context) => removeRecord(context, { file: resultFile(id), text: readFileSync(path.join(clone(side), resultFile(id)), 'utf8') }));

test('a removal that cannot reach the remote is not pushed, and the record stays', async (t) => {
  const { bare, b } = await twoHosts(t);
  pushedResult(b, launched('st-r1'));
  renameSync(bare, `${bare}-away`);

  const removed = removeResult(b, 'st-r1');

  renameSync(`${bare}-away`, bare);
  assert.equal(removed.kind, 'not-pushed', JSON.stringify(removed));
  assert.ok(has(bare, resultFile('st-r1')));
  assert.ok(inClone(b, resultFile('st-r1')));
});

test('a removal whose push fails with no refusal in git\'s words is unknown', async (t) => {
  const { bare, b } = await twoHosts(t);
  pushedResult(b, launched('st-r2'));

  const removed = removeResult(wrapPushes(b, HUNG_UP), 'st-r2');

  assert.equal(removed.kind, 'unknown', JSON.stringify(removed));
  assert.ok(inClone(b, resultFile('st-r2')));
});

test('a removal whose push reply is lost, and that the remote holds, is removed', async (t) => {
  const { bare, b } = await twoHosts(t);
  pushedResult(b, launched('st-r3'));

  const removed = removeResult(wrapPushes(b, '"$REAL_GIT" "$@"; exit 1'), 'st-r3');

  assert.deepEqual(removed, { kind: 'removed' });
  assert.equal(has(bare, resultFile('st-r3')), false);
  assert.equal(inClone(b, resultFile('st-r3')), false);
});

test('a removal whose reply is lost and whose record another writer wrote again since is unknown, never kept', async (t) => {
  const { bare, b } = await twoHosts(t);
  pushedResult(b, launched('st-r4'));
  const other = path.join(b.h, 'recreator');
  git(b.h, b.h, 'clone', '--quiet', bare, other);
  const again = path.join(b.h, 'again.json');
  writeFileSync(again, `${JSON.stringify({ ...launched('st-r4'), thread: 'thread-2' }, null, 2)}\n`);
  const recreate = [
    `"$REAL_GIT" -C "${other}" fetch --quiet origin`,
    `"$REAL_GIT" -C "${other}" reset --quiet --hard origin/main`,
    `mkdir -p "${path.join(other, 'results/host-b')}"`,
    `cp "${again}" "${path.join(other, resultFile('st-r4'))}"`,
    `"$REAL_GIT" -C "${other}" add -A -f`,
    `"$REAL_GIT" -C "${other}" -c user.name=test -c user.email=test@example.com commit --quiet --no-verify -m recreate`,
    `"$REAL_GIT" -C "${other}" push --quiet --no-verify origin HEAD:main`,
  ].join('; ');

  const removed = removeResult(wrapPushes(b, `"$REAL_GIT" "$@"; ${recreate}; exit 1`), 'st-r4');

  assert.equal(removed.kind, 'unknown', JSON.stringify(removed));
  assert.equal(remoteBytes(bare, resultFile('st-r4')), readFileSync(again, 'utf8'), 'the test recreated the record');
});

// ---------------------------------------------------------------------------------------- the request a claim serves

test('a claim is pushed only onto a tip that holds the request it serves', async (t) => {
  const cases: [string, ((served: StartRequest) => string) | undefined, string][] = [
    ['the request as it was read', (served) => requestJson(served), 'claimed'],
    ['the same request in other bytes', (served) => JSON.stringify(served), 'claimed'],
    ['another request for its id', (served) => requestJson({ ...served, at: '2026-12-12T10:01:00.000Z' }), 'withdrawn'],
    ['no request', undefined, 'withdrawn'],
  ];
  for (const [what, onTip, expected] of cases) {
    await t.test(what, async (t) => {
      const { bare, a, b } = await twoHosts(t);
      const served = startRequest('st-served');
      pushedRequest(a, served);
      sync(b);
      if (onTip?.(served) !== requestJson(served)) {
        otherWriter(a, bare, (other) => {
          const file = path.join(other, requestFile(served.id));
          if (onTip === undefined) git(a.h, other, 'rm', '--quiet', requestFile(served.id));
          else writeFileSync(file, onTip(served));
        });
      }

      const claimed = within(b, (context) => claim(context, launching(served.id), { request: served }));

      assert.equal(claimed.kind, expected, JSON.stringify(claimed));
      assert.equal(has(bare, resultFile(served.id)), expected === 'claimed');
    });
  }
});

// ------------------------------------------------------------------------------ the text logged as landed

/** The entries of the launch log of `id`, each without its time. */
const entries = (side: Side, id: string): object[] =>
  readFileSync(launchLogFile(side.h, id), 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => {
      const { at: _at, ...entry } = JSON.parse(line) as { at: string };
      return entry;
    });

test('republish of a request the remote holds in another text logs that text as landed, in place of its own, and says so', async (t) => {
  const written = startRequest('st-other-text');
  const theirs = startRequest('st-other-text', { at: '2026-12-12T10:01:00.000Z' });
  const { bare, a } = await twoHosts(t);
  stoppedBeforePush(a, written);
  otherWriter(a, bare, (other) => {
    mkdirSync(path.join(other, 'requests/host-a'), { recursive: true });
    writeFileSync(path.join(other, requestFile(written.id)), requestJson(theirs));
  });

  const done = republish(a);

  assert.equal(remoteBytes(bare, requestFile(written.id)), requestJson(theirs));
  assert.deepEqual(loggedRequest(a, written.id), { text: requestJson(theirs), request: theirs, push: 'landed' });
  assert.deepEqual(entries(a, written.id), [{ path: 'mailbox' }, { request: requestJson(written) }, { requestPush: 'tried' }, { request: requestJson(theirs), requestPush: 'landed' }]);
  assert.equal(done.length, 1, JSON.stringify(done));
  assert.match(done[0], /st-other-text.*another text/);
});

/** Lands `earlier` for its id, so the clone holds it, then removes it on the remote, which the clone has not pulled since. */
function landedThenRemoved(side: Side, bare: string, earlier: StartRequest): void {
  pushedRequest(side, earlier);
  otherWriter(side, bare, (other) => git(side.h, other, 'rm', '--quiet', requestFile(earlier.id)));
  assert.equal(readFileSync(path.join(clone(side), requestFile(earlier.id)), 'utf8'), requestJson(earlier), 'the clone still holds the earlier request');
  assert.equal(has(bare, requestFile(earlier.id)), false);
}

test('republish pushes the logged text, never the one the clone holds from an earlier landing the remote no longer holds', async (t) => {
  const { bare, a } = await twoHosts(t);
  const written = startRequest('st-clone-text');
  stoppedBeforePush(a, written);
  landedThenRemoved(a, bare, startRequest('st-clone-text', { at: '2026-12-12T09:59:00.000Z' }));

  const done = republish(a);

  assert.equal(remoteBytes(bare, requestFile(written.id)), requestJson(written));
  assert.deepEqual(loggedRequest(a, written.id), { text: requestJson(written), request: written, push: 'landed' });
  assert.equal(done.length, 1, JSON.stringify(done));
  assert.match(done[0], /pushed .*st-clone-text.* again/);
});

test('a retry of a start request in doubt pushes the text it logged, never the one the clone holds from an earlier landing', async (t) => {
  const { bare, a } = await twoHosts(t);
  const start = reserveFor(a);
  assert.equal(request(wrapPushes(a, HUNG_UP), start).kind, 'unknown');
  landedThenRemoved(a, bare, { ...requestOf(start), at: '2026-12-12T09:59:00.000Z' });
  a.clock.advance(MINUTE);

  const retry = request(a, start);

  assert.deepEqual(retry, { kind: 'requested', request: requestOf(start) });
  assert.equal(remoteBytes(bare, requestFile(start.id)), requestJson(requestOf(start)));
  assert.deepEqual(loggedRequest(a, start.id), { text: requestJson(requestOf(start)), request: requestOf(start), push: 'landed' });
});

test('a retry of a start request in doubt, while the remote holds another text for its id, logs the remote\'s text as landed', async (t) => {
  const { bare, a } = await twoHosts(t);
  const start = reserveFor(a);
  assert.equal(request(wrapPushes(a, HUNG_UP), start).kind, 'unknown');
  const theirs = { ...requestOf(start), at: '2026-12-12T10:01:00.000Z' };
  otherWriter(a, bare, (other) => {
    mkdirSync(path.join(other, 'requests/host-a'), { recursive: true });
    writeFileSync(path.join(other, requestFile(start.id)), requestJson(theirs));
  });
  a.clock.advance(MINUTE);

  const retry = request(a, start);

  assert.ok(retry.kind === 'requested', JSON.stringify(retry));
  assert.deepEqual(retry.request, theirs);
  assert.match(retry.note ?? '', new RegExp(`${start.id} in another text than the one logged`), 'the caller is told');
  assert.deepEqual(loggedRequest(a, start.id), { text: requestJson(theirs), request: theirs, push: 'landed' });
});

test('a log from before requests were logged gets the remote\'s text byte for byte, also one not written as requestJson writes it', async (t) => {
  const { bare, a } = await twoHosts(t);
  const start = reserveFor(a);
  const compact = JSON.stringify(requestOf(start));
  otherWriter(a, bare, (other) => {
    mkdirSync(path.join(other, 'requests/host-a'), { recursive: true });
    writeFileSync(path.join(other, requestFile(start.id)), compact);
  });
  writeLog(a, start.id, [{ path: 'mailbox', at: T0 }, { requestPush: 'tried', at: T0 }]);
  a.clock.advance(MINUTE);

  assert.equal(request(a, start).kind, 'requested');

  assert.equal(remoteBytes(bare, requestFile(start.id)), compact);
  assert.deepEqual(loggedRequest(a, start.id), { text: compact, request: requestOf(start), push: 'landed' });
});

test('publishing a request logs it once, then its try, then how the push ended, in that order', async (t) => {
  const { bare, a } = await twoHosts(t);
  const landed = reserveFor(a);
  assert.equal(request(a, landed).kind, 'requested');
  assert.deepEqual(entries(a, landed.id), [{ path: 'mailbox' }, { request: requestJson(requestOf(landed)) }, { requestPush: 'tried' }, { requestPush: 'landed' }]);

  const send = sendRequestId(TASK, 'thread-9', 'msg-1');
  renameSync(bare, `${bare}-away`);
  assert.equal(within(a, (context) => requestSend(context, sendInput(), { t3: noT3 })).kind, 'refused');
  renameSync(`${bare}-away`, bare);
  const [first, second, ...rest] = entries(a, send);
  assert.deepEqual([first, Object.keys(second), ...rest], [{ path: 'mailbox' }, ['request'], { requestPush: 'tried' }, { requestPush: 'refused' }]);
});

// ---------------------------------------------------------------------------------------- republish's lock and lines

test('republish never pushes from a log whose lock this process holds', async (t) => {
  const { bare, a } = await twoHosts(t);
  stoppedBeforePush(a, startRequest('st-held'));

  assert.deepEqual(logged(a, 'st-held', () => republish(a)), []);

  assert.equal(has(bare, requestFile('st-held')), false);
  assert.equal(republish(a).length, 1);
  assert.ok(has(bare, requestFile('st-held')));
});

test('republish says a request the remote held already is on the remote, not that it pushed it again', async (t) => {
  const { bare, a } = await twoHosts(t);
  const start = reserveFor(a);
  assert.equal(request(wrapPushes(a, `"$REAL_GIT" "$@"; mv "${bare}" "${bare}-away"; exit 1`), start).kind, 'unknown');
  renameSync(`${bare}-away`, bare);

  const done = republish(a);

  assert.equal(done.length, 1, JSON.stringify(done));
  assert.doesNotMatch(done[0], /pushed .* again/);
  assert.match(done[0], new RegExp(`${start.id}.*already`));
});

test('a crash between logging the request and logging its try leaves nothing for republish to push', async (t) => {
  const { bare, a } = await twoHosts(t);
  logged(a, 'st-untried', (log) => {
    log.recordPath('mailbox');
    log.recordRequest(startRequest('st-untried'));
  });

  assert.deepEqual(republish(a), []);

  assert.equal(has(bare, requestFile('st-untried')), false);
});

test('an error on one id, such as a log it may not read, gives republish and tidy one line naming it, and each goes on', async (t) => {
  const { bare, a } = await twoHosts(t);
  stoppedBeforePush(a, startRequest('st-locked'));
  stoppedBeforePush(a, startRequest('st-free'));
  within(a, () => checkMcpLaunch(a.h, 'old-free'));
  receiveMailboxMessage(a.h, SEND_OLD);
  const now = Date.parse(T0) + 8 * DAY;
  utimesSync(path.join(receivedFolder(a.h), SEND_OLD), new Date(now - 3 * DAY), new Date(now - 3 * DAY));
  const locked = launchLogFile(a.h, 'st-locked');
  chmodSync(locked, 0o000);

  const pushed = republish(a);

  assert.equal(pushed.filter((line) => /st-locked/.test(line)).length, 1, JSON.stringify(pushed));
  assert.ok(has(bare, requestFile('st-free')), JSON.stringify(pushed));

  const tidied = tidy(a, now);

  assert.equal(tidied.filter((line) => /st-locked/.test(line)).length, 1, JSON.stringify(tidied));
  assert.equal(existsSync(launchLogFile(a.h, 'old-free')), false);
  assert.equal(existsSync(path.join(receivedFolder(a.h), SEND_OLD)), false);
  assert.ok(existsSync(locked));
});

// ------------------------------------------------------------------------------------------ launch logs and removals

test('a launch log whose only request push was refused is removed after 7 idle days; one with a later try in doubt is kept', async (t) => {
  const { bare, a } = await twoHosts(t);
  const refused = reserveFor(a);
  renameSync(bare, `${bare}-away`);
  assert.equal(request(a, refused).kind, 'refused');
  const retried = within(a, (context) => requestSend(context, sendInput(), { t3: noT3 }));
  assert.equal(retried.kind, 'refused');
  renameSync(`${bare}-away`, bare);
  const send = sendRequestId(TASK, 'thread-9', 'msg-1');
  assert.equal(within(wrapPushes(a, HUNG_UP), (context) => requestSend(context, sendInput(), { t3: noT3 })).kind, 'unknown');

  tidy(a, Date.parse(T0) + 7 * DAY);
  assert.ok(existsSync(launchLogFile(a.h, refused.id)), 'kept until 7 days have passed');

  const done = tidy(a, Date.parse(T0) + 7 * DAY + 1);

  assert.equal(existsSync(launchLogFile(a.h, refused.id)), false, JSON.stringify(done));
  assert.ok(done.some((line) => line.includes(refused.id)), JSON.stringify(done));
  assert.ok(existsSync(launchLogFile(a.h, send)), 'a try after the refusal may have landed');
});

test('a launch log with no intact entry ages from when its file was written, not at once', async (t) => {
  const { a } = await twoHosts(t);
  const file = launchLogFile(a.h, 'st-torn');
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ path: 'mcp', at: T0 }).slice(0, 10));
  utimesSync(file, new Date(T0), new Date(T0));

  tidy(a, Date.parse(T0) + DAY);
  assert.ok(existsSync(file));

  tidy(a, Date.parse(T0) + 7 * DAY + MINUTE);
  assert.equal(existsSync(file), false);
});

test('a launch log is kept exactly 7 days after its newest entry, and removed right after', async (t) => {
  const { b } = await twoHosts(t);
  within(b, () => checkMcpLaunch(b.h, 'edge'));

  assert.deepEqual(tidy(b, Date.parse(T0) + 7 * DAY), []);
  assert.ok(existsSync(launchLogFile(b.h, 'edge')));

  assert.equal(tidy(b, Date.parse(T0) + 7 * DAY + 1).length, 1);
  assert.equal(existsSync(launchLogFile(b.h, 'edge')), false);
});

test('tidy gives a line for a removal in doubt and for one surely not pushed, and the result stays', async (t) => {
  const { bare, b } = await twoHosts(t);
  pushedResult(b, launched('st-doubt'));

  const inDoubt = tidy(wrapPushes(b, HUNG_UP), AFTER_A_DAY);
  const refused = tidy(wrapPushes(b, 'echo " ! [rejected]        HEAD -> main (non-fast-forward)" >&2; exit 1'), AFTER_A_DAY);

  assert.equal(inDoubt.length, 1, JSON.stringify(inDoubt));
  assert.match(inDoubt[0], /st-doubt.*may be removed, or not/);
  assert.equal(refused.length, 1, JSON.stringify(refused));
  assert.match(refused[0], /could not remove .*st-doubt/);
  assert.ok(has(bare, resultFile('st-doubt')));
});

test('a removal of a record in another host\'s folder is refused, and the record stays', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  pushedResult(a, launched('st-theirs', 'host-a'));
  sync(b);
  const text = readFileSync(path.join(clone(b), resultFile('st-theirs', 'host-a')), 'utf8');

  assert.throws(() => within(b, (context) => removeRecord(context, { file: resultFile('st-theirs', 'host-a'), text })), /host-a/);

  assert.ok(has(bare, resultFile('st-theirs', 'host-a')));
});

// ---------------------------------------------------------------------------------------------- a push that landed

/**
 * `side` with a git whose first push lands, after which another writer runs the shell text `change` in its own clone of
 * the remote's tip and pushes that; then the first push reports a failure, as one whose reply was lost.
 */
function changedAfterLanding(side: Side, bare: string, change: string): Side {
  const other = path.join(side.h, `after-landing-${++writers}`);
  git(side.h, side.h, 'clone', '--quiet', bare, other);
  const mark = path.join(side.h, `landed-${writers}`);
  const theirs = [
    `cd "${other}"`,
    '"$REAL_GIT" fetch --quiet origin',
    '"$REAL_GIT" reset --quiet --hard origin/main',
    change,
    '"$REAL_GIT" add -A -f',
    '"$REAL_GIT" -c user.name=test -c user.email=test@example.com commit --quiet --no-verify -m "another writer"',
    '"$REAL_GIT" push --quiet --no-verify origin HEAD:main',
  ].join(' && ');
  return wrapPushes(side, `[ -e "${mark}" ] || { touch "${mark}"; "$REAL_GIT" "$@" || exit 1; (${theirs}) >&2; exit 1; }`);
}

const storedStart = (side: Side): Start | undefined =>
  within(side, ({ store }) => parseLedger((store.active.read(TASK.repo, TASK.slug) ?? store.backlog.read(TASK.repo, TASK.slug))?.text ?? '').location.start);

test('a request push that landed, then finds a request of another writer in its place, is unknown, never refused: the reservation is kept', async (t) => {
  const { bare, a } = await twoHosts(t);
  const start = reserveFor(a);
  const forged = path.join(a.h, 'forged.json');
  writeFileSync(forged, requestJson({ ...requestOf(start), from: { host: 'host-b', thread: null } }));
  const replaced = changedAfterLanding(a, bare, `mkdir -p requests/host-a && cp "${forged}" "${requestFile(start.id)}"`);

  const requested = request(replaced, start);

  assert.equal(remoteBytes(bare, requestFile(start.id)), readFileSync(forged, 'utf8'), 'another writer replaced the request that landed');
  assert.equal(requested.kind, 'unknown', JSON.stringify(requested));
  assert.equal(loggedRequest(a, start.id)?.push, undefined, 'no refusal is logged');
  assert.deepEqual(storedStart(a), start, 'the reservation is kept');
});

test('a claim that landed, then finds its request and its claim gone, is unknown, never withdrawn', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const served = startRequest('st-landed');
  pushedRequest(a, served);
  sync(b);
  const gone = changedAfterLanding(b, bare, `"$REAL_GIT" rm --quiet "${requestFile(served.id)}" "${resultFile(served.id)}"`);

  const claimed = within(gone, (context) => claim(context, launching(served.id), { request: served }));

  assert.equal(has(bare, resultFile(served.id)), false, 'another writer removed the claim that landed');
  assert.equal(claimed.kind, 'unknown', JSON.stringify(claimed));
});

// ---------------------------------------------------------------------------------------------- tidy's read errors

/** What `work` gives while `folder` has the mode `mode`, which is put back after. */
function withMode<T>(folder: string, mode: number, work: () => T): T {
  const before = statSync(folder).mode & 0o7777;
  chmodSync(folder, mode);
  try {
    return work();
  } finally {
    chmodSync(folder, before);
  }
}

test('an unreadable result in this host\'s folder gives tidy a line naming it, and the other results are tidied all the same', async (t) => {
  const { bare, b } = await twoHosts(t);
  pushedResult(b, launched('st-ok'));
  writeFileSync(path.join(clone(b), resultFile('st-unreadable')), 'not a result\n');

  const done = tidy(b, AFTER_A_DAY);

  assert.equal(done.filter((line) => line.includes(resultFile('st-unreadable'))).length, 1, JSON.stringify(done));
  assert.equal(has(bare, resultFile('st-ok')), false);
});

test('a results folder that cannot be listed gives tidy a line, never a quiet nothing', async (t) => {
  const { bare, b } = await twoHosts(t);
  pushedResult(b, launched('st-hidden'));

  const done = withMode(path.join(clone(b), 'results/host-b'), 0o000, () => tidy(b, AFTER_A_DAY));

  assert.equal(done.filter((line) => line.includes('results')).length, 1, JSON.stringify(done));
  assert.ok(has(bare, resultFile('st-hidden')));
});

test('a launch log folder that cannot be listed gives tidy and republish a line each, and nothing is removed', async (t) => {
  const { a } = await twoHosts(t);
  within(a, () => checkMcpLaunch(a.h, 'old-1'));

  const [tidied, republished] = withMode(localMailboxFolder(a.h), 0o000, () => [tidy(a, Date.parse(T0) + 8 * DAY), republish(a)]);

  assert.equal(tidied.filter((line) => line.includes('launch logs')).length, 1, JSON.stringify(tidied));
  assert.equal(republished.length, 1, JSON.stringify(republished));
  assert.ok(existsSync(launchLogFile(a.h, 'old-1')));
});

// ---------------------------------------------------------------------------------------------- the caller's note

/** Another writer puts the request logged for `id` on the remote in another text, as a push of it from elsewhere may have. */
function anotherTextOnRemote(side: Side, bare: string, id: string): void {
  const logged = loggedRequest(side, id)?.request ?? assert.fail(`no request of ${id} is logged`);
  otherWriter(side, bare, (other) => {
    mkdirSync(path.join(other, 'requests/host-a'), { recursive: true });
    writeFileSync(path.join(other, requestFile(id)), requestJson({ ...logged, at: '2026-12-12T10:01:00.000Z' }));
  });
}

const SEND_ID = sendRequestId(TASK, 'thread-9', 'msg-1');

test('a send retried while the remote holds another text for its id is requested with a note that says so', async (t) => {
  const { bare, a } = await twoHosts(t);
  assert.equal(within(wrapPushes(a, HUNG_UP), (context) => requestSend(context, sendInput(), { t3: noT3 })).kind, 'unknown');
  anotherTextOnRemote(a, bare, SEND_ID);

  const retry = send(a);

  assert.ok(retry.kind === 'requested', JSON.stringify(retry));
  assert.match(retry.note ?? '', /another text than the one logged/);
});

test('a send to this host, retried while the remote holds another text for its id, is delivered with a note that says so', async (t) => {
  const { bare, a } = await twoHosts(t);
  assert.equal(within(wrapPushes(a, HUNG_UP), (context) => requestSend(context, sendInput({ to: 'host-a' }), { t3: noT3 })).kind, 'unknown');
  anotherTextOnRemote(a, bare, SEND_ID);

  const retry = send(a, { to: 'host-a' });

  assert.ok(retry.kind === 'here', JSON.stringify(retry));
  assert.match(retry.note ?? '', /another text than the one logged/);
});

test('a send to this host it tried before, retried while the remote holds another text for its id, is tried with a note that says so', async (t) => {
  const { bare, a } = await twoHosts(t);
  const written: SendRequest = {
    version: 1,
    kind: 'send',
    id: SEND_ID,
    from: { host: 'host-a', thread: null },
    to: 'host-a',
    at: T0,
    deadline: new Date(Date.parse(T0) + 60 * MINUTE).toISOString(),
    thread: 'thread-9',
    message: 'Hello there',
    task: TASK,
    messageId: 'msg-1',
  };
  logged(a, SEND_ID, (log) => {
    log.recordPath('mailbox');
    log.recordRequest(written);
    log.recordRequestPushTried();
    log.recordSendAttempt(T0, messageSha256('Hello there'));
    log.recordDropped(T0);
  });
  anotherTextOnRemote(a, bare, SEND_ID);

  const retry = send(a, { to: 'host-a' });

  assert.ok(retry.kind === 'tried', JSON.stringify(retry));
  assert.match(retry.note ?? '', /another text than the one logged/);
});
