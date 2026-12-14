// LLP 0004 "Deadlines and reports": the requester reports each request's outcome once, to its requesting thread or as a
// note or a record, corrects a late claim once, records a late thread, and removes its own requests once they are done.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { Console } from 'node:console';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setLocationBullet } from '../tools/ledger/edit.js';
import { fail } from '../tools/ledger/failure.js';
import { parseLedger, startText, type Start } from '../tools/ledger/format.js';
import { gitStore } from '../tools/ledger/git-store.js';
import { mailboxText, messageJson, parseMessage, parseResult, requestJson, sendRequestId, type MailboxResult, type MailboxTask, type ReportMessage, type SendRequest, type StartRequest } from '../tools/ledger/mailbox.js';
import { launchLogFile, messageSha256, withLaunchLog, type LaunchLog, type LoggedRequest, type Reports } from '../tools/ledger/mailbox-local.js';
import { pickUpSends } from '../tools/ledger/mailbox-pickup.js';
import { receivedFolder, receiveMailboxMessage } from '../tools/ledger/mailbox-receipt.js';
import { reportRequests } from '../tools/ledger/mailbox-report.js';
import { republishRequests } from '../tools/ledger/mailbox-requester.js';
import { claim, pushResult } from '../tools/ledger/mailbox-store.js';
import { tidyMailbox } from '../tools/ledger/mailbox-tidy.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import { Collected, inRun } from '../tools/ledger/run-io.js';
import { deliverSend, requestSend, type SendRequestInput, type SendT3 } from '../tools/ledger/send-request.js';
import { requestStart } from '../tools/ledger/start-request.js';
import { putBack, reserveStart, type StartTask } from '../tools/ledger/start-reservation.js';
import type { LedgerStore } from '../tools/ledger/store.js';
import { allowRemoteForTests, syncLedgers } from '../tools/ledger/sync.js';
import type * as t3Client from '../tools/ledger/t3-client.js';
import type { Context } from '../tools/ledger/write.js';
import { fakeClock, git, ledgerText, runInProcessWith, type FakeClock } from './ledger-core-fixtures.js';
import { answerGh, APP_KEY, ledgerOkHere, machine, quietEnv, remote, remoteFiles, remoteText, setUpHere, type Machine } from './ledger-git-fixtures.js';
import { writeSettings } from './ledger-other-machines-shared.js';

const T0 = '2026-12-13T10:00:00.000Z';
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const GRACE = 3 * MINUTE;
const REAL_GIT = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
const SERVING = { commit: 'a1b2c3d', since: T0 };

/** The task a start reserves: in A's backlog, so A writes its notes and its start block. */
const TASK: StartTask = { repo: APP_KEY, slug: 'fix-login' };
/** An active task of A, whose ledger records the thread that requests: a report send passes "Trust" by it. */
const OWN: MailboxTask = { repo: APP_KEY, slug: 'parent-task' };
/** An active task of B, whose ledger A never writes. */
const OTHERS: MailboxTask = { repo: APP_KEY, slug: 'other-task' };
const REQUESTER_THREAD = 'thread-a';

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

const sync = (side: Side): void => within(side, ({ paths }) => syncLedgers(paths, () => {}, { quiet: true }));

const located = (text: string, bullets: Record<string, string>): string =>
  Object.entries(bullets).reduce((each, [name, value]) => setLocationBullet(each, name, value) ?? assert.fail('no ## Location'), text);

/**
 * Host A, the requester, with fix-login in its backlog and the active task parent-task, whose ledger records thread-a;
 * host B, the target, with the active task other-task. Both serve the mailbox, on one remote and one clock.
 */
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
  within(b, ({ store }) => {
    store.active.write(OTHERS.repo, OTHERS.slug, located(ledgerText({ slug: OTHERS.slug }), { host: 'host-b' }));
    store.hosts.write({ host: 'host-b', claims: [], repos: {}, mailbox: SERVING, writtenAt: T0 });
  });
  sync(b);
  sync(a);
  within(a, ({ store }) => {
    store.active.write(OWN.repo, OWN.slug, located(ledgerText({ slug: OWN.slug }), { host: 'host-a', thread: REQUESTER_THREAD }));
    store.hosts.write({ host: 'host-a', claims: [], repos: {}, mailbox: SERVING, writtenAt: T0 });
  });
  sync(a);
  sync(b);
  return { bare, a, b };
}

/**
 * `side` with a git that runs the shell text `then` for each call whose words hold ` <word> `; the call goes on unless
 * `then` exits.
 */
function wrapGit(side: Side, word: string, then: string): Side {
  const folder = path.join(side.h, `git-wrapper-${word}`);
  mkdirSync(folder, { recursive: true });
  const wrapper = path.join(folder, 'git');
  writeFileSync(wrapper, ['#!/bin/sh', `REAL_GIT="${REAL_GIT}"`, 'case " $* " in', `  *" ${word} "*) ${then} ;;`, 'esac', 'exec "$REAL_GIT" "$@"', ''].join('\n'));
  chmodSync(wrapper, 0o755);
  return { ...side, env: { ...side.env, PATH: `${folder}${path.delimiter}${side.env.PATH ?? ''}` } };
}

const HUNG_UP = 'echo "fatal: the remote end hung up unexpectedly" >&2; exit 128';

/**
 * `side`, whose store runs `before`, with the store itself, right ahead of its first update of a backlog record, and
 * `after` once that update is written; a throw from either fails that update, as its caller sees it.
 */
function hooked(side: Side, { before, after }: { before?: (store: LedgerStore) => void; after?: () => void }): Side {
  let fired = false;
  return {
    ...side,
    open: () => {
      const store = side.open();
      const update: LedgerStore['backlog']['update'] = (repo, slug, change) => {
        if (fired) return store.backlog.update(repo, slug, change);
        fired = true;
        before?.(store);
        const written = store.backlog.update(repo, slug, change);
        after?.();
        return written;
      };
      return { ...store, backlog: { ...store.backlog, update } };
    },
  };
}

const crash = (): never => {
  throw new Error('the process stopped here');
};

let writers = 0;

/** Another writer of the store changes it with `change`, run in its own clone, and pushes past the pre-push hook. */
function otherWriter(side: Side, change: (folder: string) => void): void {
  const other = path.join(side.h, `other-writer-${++writers}`);
  git(side.h, side.h, 'clone', '--quiet', side.m.bare, other);
  change(other);
  git(side.h, other, 'add', '-A', '-f');
  git(side.h, other, 'commit', '--quiet', '--no-verify', '-m', 'another writer');
  git(side.h, other, 'push', '--quiet', '--no-verify', 'origin', 'HEAD:main');
}

function logged<T>(side: Side, id: string, work: (log: LaunchLog) => T): T {
  const done = within(side, () => withLaunchLog(side.h, id, work));
  assert.notEqual(done, 'busy');
  return (done as { value: T }).value;
}

const reportsOf = (side: Side, id: string): Reports => logged(side, id, (log) => log.readReports());

const loggedRequest = (side: Side, id: string): LoggedRequest | undefined => logged(side, id, (log) => log.readRequest());

const has = (bare: string, file: string): boolean => remoteFiles(bare).includes(file);

const requestFile = (id: string): string => `requests/host-a/${id}.json`;

const ledgerOf = (side: Side, { repo, slug }: MailboxTask): string =>
  within(side, ({ store }) => (store.active.read(repo, slug) ?? store.backlog.read(repo, slug))?.text ?? assert.fail(`no ledger of ${slug}`));

const storedStart = (side: Side): Start | undefined => parseLedger(ledgerOf(side, TASK)).location.start;

const timesNoted = (side: Side, task: MailboxTask, note: string): number => ledgerOf(side, task).split('\n').filter((line) => line === note).length;

// ------------------------------------------------------------------------------------------------------- requests

/**
 * A reserves fix-login for B and requests its start there, from `thread`; the start's deadline is its expiry, 10
 * minutes on.
 */
function startFrom(a: Side, thread: string | null): Start {
  const reservation = within(a, (context) => reserveStart(context, TASK, { host: 'host-b', caller: 'caller-a', inPlace: false }));
  assert.equal(reservation.kind, 'reserved', JSON.stringify(reservation));
  const { start } = reservation as { start: Start };
  const requested = within(a, (context) =>
    requestStart(context, { repo: TASK.repo, start, to: 'host-b', message: `go fix-login@${APP_KEY} #start:${start.id}`, root: '/Users/me/repos/app', thread, putBack: () => putBack(context, TASK, start, undefined) }),
  );
  assert.equal(requested.kind, 'requested', JSON.stringify(requested));
  return start;
}

const sendInput = (fields: Partial<SendRequestInput> = {}): SendRequestInput => ({ to: 'host-b', thread: 'thread-b', message: 'Use the staging key.', task: TASK, messageId: 'msg-1', ...fields });

/** A requests a send to B, from `thread` when one is given, as T3 names the thread a command runs in. */
function sendFrom(a: Side, thread: string | undefined, fields: Partial<SendRequestInput> = {}): SendRequest {
  const side = thread === undefined ? a : { ...a, env: { ...a.env, T3CODE_THREAD_ID: thread } };
  const sent = within(side, (context) => requestSend(context, sendInput(fields), { t3: noT3 }));
  assert.equal(sent.kind, 'requested', JSON.stringify(sent));
  return (sent as { request: SendRequest }).request;
}

/** B claims the send `id` and writes `sent` over its claim, as its pickup does for a send that went through. */
function sentOnB(b: Side, id: string): void {
  resultOnB(b, 'send', id, { state: 'sending', attempt: 1 });
  const sent = within(b, (context) => pushResult(context, { version: 1, id, kind: 'send', host: 'host-b', at: b.clock.now().toISOString(), state: 'sent', attempt: 1 }, 'claim'));
  assert.deepEqual(sent, { kind: 'pushed' });
}

/** B writes `result` for the request `id` of `kind`, over no result. */
function resultOnB(b: Side, kind: 'start' | 'send', id: string, fields: Partial<MailboxResult> & Pick<MailboxResult, 'state'>): void {
  const result: MailboxResult = { version: 1, id, kind, host: 'host-b', at: b.clock.now().toISOString(), ...fields };
  const written = within(b, (context) => (fields.state === 'launching' || fields.state === 'sending' ? claim(context, result) : pushResult(context, result, 'none')));
  assert.ok(written.kind === 'pushed' || written.kind === 'claimed', JSON.stringify(written));
}

const launchedOnB = (b: Side, id: string, thread: string): void => resultOnB(b, 'start', id, { state: 'launched', thread });

function resultOn(bare: string, host: string, id: string): MailboxResult | undefined {
  const file = `results/${host}/${id}.json`;
  if (!has(bare, file)) return undefined;
  const read = parseResult(remoteText(bare, file));
  assert.ok(!('problem' in read), JSON.stringify(read));
  return read;
}

// ------------------------------------------------------------------------------------------------------------ t3

const noT3: SendT3 = { deliverMessage: () => assert.fail('t3 thread send ran') };

/** A t3 that keeps each text it is asked to send, and gives `outcomes` in turn, else sent. */
function fakeT3() {
  const sent: { thread: string; text: string }[] = [];
  const outcomes: t3Client.MessageDelivery[] = [];
  const t3: SendT3 = {
    deliverMessage: (thread, text) => {
      sent.push({ thread, text });
      return outcomes.shift() ?? { kind: 'sent', delivery: 'queued' };
    },
  };
  return { t3, sent, outcomes };
}

const REFUSED: t3Client.MessageDelivery = { kind: 'failed', error: 'No running T3 Code server uses /Users/me/.t3. Start T3 Code, then retry.' };

const report = (side: Side, t3: SendT3 = noT3): string[] => within(side, (context) => reportRequests(context, side.clock.now(), { t3 }));

const at = (side: Side, time: number): void => side.clock.set(new Date(time).toISOString());

// ------------------------------------------------------------------------------------------------- one report each

test('a final result is reported once, to the requesting thread, by a send on this host whose last line is #mailbox:', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = startFrom(a, REQUESTER_THREAD);
  launchedOnB(b, start.id, 'thread-1');
  const fake = fakeT3();

  report(a, fake.t3);
  report(a, fake.t3);

  assert.equal(fake.sent.length, 1, JSON.stringify(fake.sent));
  const text = `Mailbox: the start request ${start.id} for fix-login@${APP_KEY} on host-b was launched in thread thread-1.`;
  const sendId = sendRequestId(TASK, REQUESTER_THREAD, `report-${start.id}`);
  assert.deepEqual(fake.sent[0], { thread: REQUESTER_THREAD, text: mailboxText({ message: text, id: sendId }) });
  assert.deepEqual(reportsOf(a, start.id), {
    report: { outcome: 'launched', thread: 'thread-1', final: true, text, task: TASK, send: sendId, at: T0, delivered: 'sent' },
    recorded: { thread: 'thread-1', written: true },
  });
  assert.equal(resultOn(bare, 'host-a', sendId)?.state, 'sent');
});

test('a report send is never reported itself, also past its own deadline', async (t) => {
  const { a, b } = await twoHosts(t);
  const start = startFrom(a, REQUESTER_THREAD);
  launchedOnB(b, start.id, 'thread-1');
  const fake = fakeT3();
  report(a, fake.t3);

  at(a, Date.parse(T0) + 2 * 60 * MINUTE);
  report(a, fake.t3);

  assert.equal(fake.sent.length, 1);
  assert.deepEqual(reportsOf(a, sendRequestId(TASK, REQUESTER_THREAD, `report-${start.id}`)), {});
});

test('a start with a claim and no final result is reported unknown at its deadline plus 3 minutes, not a moment before', async (t) => {
  const { a, b } = await twoHosts(t);
  const start = startFrom(a, null);
  resultOnB(b, 'start', start.id, { state: 'launching', attempt: 1 });

  at(a, Date.parse(start.expires) + GRACE - 1);
  report(a);
  assert.deepEqual(reportsOf(a, start.id), {});

  at(a, Date.parse(start.expires) + GRACE);
  report(a);
  const logged = reportsOf(a, start.id).report;
  assert.equal(logged?.outcome, 'unknown');
  assert.equal(logged?.final, false);
  assert.match(logged?.text ?? '', /is unknown: .*decide in T3 whether a thread was opened\.$/);
});

test('at the grace, a send with no result is reported expired, and a failed send with attempts left failed', async (t) => {
  const { a, b } = await twoHosts(t);
  const none = sendFrom(a, undefined, { messageId: 'msg-none' });
  const failed = sendFrom(a, undefined, { messageId: 'msg-failed' });
  const attempt = { attempt: 1, at: T0 };
  resultOnB(b, 'send', failed.id, { state: 'sending', ...attempt });
  assert.deepEqual(within(b, (context) => pushResult(context, { version: 1, id: failed.id, kind: 'send', host: 'host-b', state: 'failed', error: 'refused', ...attempt }, 'claim')), { kind: 'pushed' });

  at(a, Date.parse(none.deadline) + GRACE - 1);
  report(a);
  assert.deepEqual([reportsOf(a, none.id), reportsOf(a, failed.id)], [{}, {}]);

  at(a, Date.parse(none.deadline) + GRACE);
  report(a);
  assert.equal(reportsOf(a, none.id).report?.outcome, 'expired');
  assert.match(reportsOf(a, none.id).report?.text ?? '', /expired: host-b took no claim before its deadline\.$/);
  assert.equal(reportsOf(a, failed.id).report?.outcome, 'failed');
});

test('a crash after the report is logged and before it is delivered: the next run delivers it, and never twice', async (t) => {
  const { a, b } = await twoHosts(t);
  const start = startFrom(a, REQUESTER_THREAD);
  launchedOnB(b, start.id, 'thread-1');
  const text = 'Mailbox: the start request was launched.';
  const send = sendRequestId(TASK, REQUESTER_THREAD, `report-${start.id}`);
  logged(a, start.id, (log) => log.recordReport('report', { outcome: 'launched', thread: 'thread-1', final: true, text, task: TASK, send }));
  const fake = fakeT3();

  report(a, fake.t3);
  report(a, fake.t3);

  assert.deepEqual(fake.sent.map(({ text: sent }) => sent.split('\n')[0]), [text]);
  assert.equal(reportsOf(a, start.id).report?.delivered, 'sent');
});

test('an ordinary send whose message id starts with report- is reported as any other', async (t) => {
  const { a, b } = await twoHosts(t);
  const send = sendFrom(a, undefined, { messageId: 'report-weekly' });
  sentOnB(b, send.id);

  report(a);

  assert.equal(reportsOf(a, send.id).report?.outcome, 'sent');
  assert.equal(reportsOf(a, send.id).report?.delivered, 'note');
});

test("a report run fetches the remote once, and reads every result from that tip, the report sends' too", async (t) => {
  const { a, b } = await twoHosts(t);
  const start = startFrom(a, REQUESTER_THREAD);
  launchedOnB(b, start.id, 'thread-1');
  sendFrom(a, undefined, { messageId: 'msg-1' });
  sendFrom(a, undefined, { messageId: 'msg-2' });
  const fake = fakeT3();
  fake.outcomes.push(REFUSED);
  report(a, fake.t3);
  assert.equal(reportsOf(a, start.id).report?.delivered, undefined, 'the report send waits for its next attempt');
  const fetches = path.join(a.h, 'fetches');

  report(wrapGit(a, 'fetch', `echo fetch >> '${fetches}'`), fake.t3);

  assert.equal(readFileSync(fetches, 'utf8'), 'fetch\n');
});

test('an id whose launch log another run holds is left to that run, and reported once after', async (t) => {
  const { a, b } = await twoHosts(t);
  const held = sendFrom(a, undefined, { messageId: 'msg-held' });
  const free = sendFrom(a, undefined, { messageId: 'msg-free' });
  sentOnB(b, held.id);
  sentOnB(b, free.id);
  const notes = (send: SendRequest): number => ledgerOf(a, TASK).split('\n').filter((line) => line.startsWith(`Mailbox report: the send request ${send.id} `)).length;

  const lines = logged(a, held.id, () => report(a));

  assert.deepEqual(reportsOf(a, held.id), {});
  assert.ok(lines.every((line) => !line.includes(held.id)), JSON.stringify(lines));
  assert.equal(reportsOf(a, free.id).report?.delivered, 'note');
  report(a);
  assert.equal(reportsOf(a, held.id).report?.delivered, 'note');
  assert.deepEqual([notes(held), notes(free)], [1, 1]);
});

test('the lines a run gave for an id stay when a later step of that id throws, with a line for the throw', async (t) => {
  const { a, b } = await twoHosts(t);
  const start = startFrom(a, REQUESTER_THREAD);
  launchedOnB(b, start.id, 'thread-1');
  const fake = fakeT3();

  // The first write of a backlog record in the run is the thread's, on the start block.
  const lines = report(hooked(a, { before: crash }), fake.t3);

  assert.deepEqual(
    lines.filter((line) => line.includes(start.id)),
    [`sent the report of the start request ${start.id} to thread ${REQUESTER_THREAD}`, `could not report on the request ${start.id}: the process stopped here`],
  );
});

// ------------------------------------------------------------------------------------------------------ correction

test('after an expired report, a claim that lands late gets one correction, unknown, and nothing follows it', async (t) => {
  const { a, b } = await twoHosts(t);
  const start = startFrom(a, REQUESTER_THREAD);
  const fake = fakeT3();
  at(a, Date.parse(start.expires) + GRACE);
  report(a, fake.t3);
  assert.equal(reportsOf(a, start.id).report?.outcome, 'expired');

  resultOnB(b, 'start', start.id, { state: 'launching', attempt: 1 });
  report(a, fake.t3);
  report(a, fake.t3);

  assert.equal(fake.sent.length, 2, JSON.stringify(fake.sent));
  assert.match(fake.sent[1].text, /corrects the earlier report that it expired.*unknown/);
  assert.deepEqual(reportsOf(a, start.id).correction?.outcome, 'unknown');

  within(b, (context) => pushResult(context, { version: 1, id: start.id, kind: 'start', host: 'host-b', at: T0, state: 'launched', thread: 'thread-1' }, 'claim'));
  report(a, fake.t3);
  assert.equal(fake.sent.length, 2, 'never a third report');
});

test('no correction follows a report that was not expired, nor the target\'s own expired result', async (t) => {
  const { a, b } = await twoHosts(t);
  const start = startFrom(a, null);
  resultOnB(b, 'start', start.id, { state: 'launching', attempt: 1 });
  at(a, Date.parse(start.expires) + GRACE);
  report(a);
  within(b, (context) => pushResult(context, { version: 1, id: start.id, kind: 'start', host: 'host-b', at: T0, state: 'launched', thread: 'thread-1' }, 'claim'));
  report(a);
  assert.equal(reportsOf(a, start.id).correction, undefined);

  const send = sendFrom(a, undefined);
  at(a, Date.parse(send.deadline) + GRACE);
  report(a);
  assert.equal(reportsOf(a, send.id).report?.outcome, 'expired');
  resultOnB(b, 'send', send.id, { state: 'expired', reason: 'it came too late' });
  report(a);
  assert.equal(reportsOf(a, send.id).correction, undefined);
});

test('a correction is delivered only once its report was', async (t) => {
  const { a, b } = await twoHosts(t);
  const start = startFrom(a, REQUESTER_THREAD);
  const fake = fakeT3();
  fake.outcomes.push(REFUSED);
  at(a, Date.parse(start.expires) + GRACE);
  report(a, fake.t3);
  resultOnB(b, 'start', start.id, { state: 'launching', attempt: 1 });

  report(a, fake.t3);

  assert.equal(reportsOf(a, start.id).correction?.outcome, 'unknown');
  assert.equal(reportsOf(a, start.id).correction?.delivered, undefined, 'the correction waits for its report');
  assert.equal(fake.sent.length, 1);
  within(a, (context) => pickUpSends(context, { t3: fake.t3 }));
  report(a, fake.t3);
  const sent = fake.sent.map(({ text }) => text.split('\n')[0]);
  assert.equal(sent.length, 3, JSON.stringify(sent));
  assert.ok(sent.slice(0, 2).every((text) => / expired: /.test(text)), JSON.stringify(sent));
  assert.match(sent[2], /corrects the earlier report that it expired/);
  const { report: delivered, correction } = reportsOf(a, start.id);
  assert.deepEqual([delivered?.delivered, correction?.delivered], ['sent', 'sent']);
});

// -------------------------------------------------------------------------------------------- a late thread recorded

test('a start reported unknown that later launches gets its thread on the start block', async (t) => {
  const { a, b } = await twoHosts(t);
  const start = startFrom(a, null);
  resultOnB(b, 'start', start.id, { state: 'launching', attempt: 1 });
  at(a, Date.parse(start.expires) + GRACE);
  report(a);

  within(b, (context) => pushResult(context, { version: 1, id: start.id, kind: 'start', host: 'host-b', at: T0, state: 'launched', thread: 'thread-7' }, 'claim'));
  report(a);

  assert.deepEqual(storedStart(a), { ...start, state: 'launched', thread: 'thread-7' });
  assert.deepEqual(reportsOf(a, start.id).recorded, { thread: 'thread-7', written: true });
});

test('a late thread is not recorded once the operator took the start over with a new start id', async (t) => {
  const { a, b } = await twoHosts(t);
  const start = startFrom(a, null);
  resultOnB(b, 'start', start.id, { state: 'launching', attempt: 1 });
  at(a, Date.parse(start.expires) + GRACE);
  report(a);
  const takenOver: Start = { ...start, id: 'st-taken-over', caller: 'operator' };
  within(a, ({ store }) => store.backlog.update(TASK.repo, TASK.slug, (text) => setLocationBullet(text, 'start', startText(takenOver))));

  within(b, (context) => pushResult(context, { version: 1, id: start.id, kind: 'start', host: 'host-b', at: T0, state: 'launched', thread: 'thread-7' }, 'claim'));
  report(a);

  assert.deepEqual(storedStart(a), takenOver);
  assert.deepEqual(reportsOf(a, start.id).recorded, { thread: 'thread-7', written: false });
});

test('a thread is logged as not written when the start block moved on between its check and the write', async (t) => {
  const { a, b } = await twoHosts(t);
  const start = startFrom(a, REQUESTER_THREAD);
  launchedOnB(b, start.id, 'thread-1');
  const takenOver: Start = { ...start, id: 'st-taken-over', caller: 'operator' };
  const takeOver = (store: LedgerStore): void => void store.backlog.update(TASK.repo, TASK.slug, (text) => setLocationBullet(text, 'start', startText(takenOver)));

  const lines = report(hooked(a, { before: takeOver }), fakeT3().t3);

  assert.deepEqual(storedStart(a), takenOver);
  assert.deepEqual(reportsOf(a, start.id).recorded, { thread: 'thread-1', written: false }, JSON.stringify(lines));
});

// ------------------------------------------------------------------------------------------------- not delivered

test('a report send refused on all 3 attempts becomes a note on the sending task, a task of this host', async (t) => {
  const { a, b } = await twoHosts(t);
  const send = sendFrom(a, REQUESTER_THREAD, { task: OWN });
  resultOnB(b, 'send', send.id, { state: 'sending', attempt: 1 });
  assert.deepEqual(within(b, (context) => pushResult(context, { version: 1, id: send.id, kind: 'send', host: 'host-b', at: T0, state: 'sent', attempt: 1 }, 'claim')), { kind: 'pushed' });
  const fake = fakeT3();
  fake.outcomes.push(REFUSED, REFUSED, REFUSED);

  report(a, fake.t3);
  within(a, (context) => pickUpSends(context, { t3: fake.t3 }));
  within(a, (context) => pickUpSends(context, { t3: fake.t3 }));
  assert.equal(fake.sent.length, 3);
  assert.equal(reportsOf(a, send.id).report?.delivered, undefined);
  report(a, fake.t3);

  assert.equal(reportsOf(a, send.id).report?.delivered, 'note');
  assert.match(ledgerOf(a, OWN), new RegExp(`Mailbox report: the send request ${send.id} of parent-task@\\S+ to thread thread-b on host-b was sent\\.`));
  assert.equal(fake.sent.length, 3);
});

test("a report on a task another host owns is a record in this host's messages folder, which reads back as written", async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const send = sendFrom(a, undefined, { task: OTHERS });
  resultOnB(b, 'send', send.id, { state: 'sending', attempt: 1 });
  within(b, (context) => pushResult(context, { version: 1, id: send.id, kind: 'send', host: 'host-b', at: T0, state: 'sent', attempt: 1 }, 'claim'));
  const before = ledgerOf(a, OTHERS);

  report(a);

  const file = `messages/host-a/report-${send.id}.json`;
  const expected: ReportMessage = {
    version: 1,
    id: `report-${send.id}`,
    kind: 'report',
    task: OTHERS,
    request: send.id,
    outcome: 'sent',
    text: `Mailbox: the send request ${send.id} of other-task@${APP_KEY} to thread thread-b on host-b was sent.`,
    at: T0,
  };
  assert.deepEqual(parseMessage(remoteText(bare, file)), expected);
  assert.deepEqual(parseMessage(messageJson(expected)), expected);
  assert.equal(reportsOf(a, send.id).report?.delivered, 'record');
  assert.equal(ledgerOf(a, OTHERS), before, 'no note in a ledger another host owns');
});

test('a report message that breaks a rule is a problem', () => {
  const report: ReportMessage = { version: 1, id: 'report-st-1', kind: 'report', request: 'st-1', outcome: 'expired', text: 'Mailbox: it expired.', at: T0 };
  assert.deepEqual(parseMessage(JSON.stringify(report)), report, 'a report with no task, for a start no task holds');
  for (const [what, value] of [
    ['no request', { ...report, request: undefined }],
    ['an unknown outcome', { ...report, outcome: 'maybe' }],
    ['no text', { ...report, text: ' ' }],
    ['no time', { ...report, at: 'today' }],
  ] as const) {
    assert.ok('problem' in parseMessage(JSON.stringify(value)), what);
  }
});

/** The note a report of `send`, sent by B, leaves in the ledger of fix-login. */
const sentNote = (send: SendRequest): string => `Mailbox report: the send request ${send.id} of fix-login@${APP_KEY} to thread thread-b on host-b was sent.`;

test('a crash right after the note was written: the next run finds the note, and writes it no second time', async (t) => {
  const { a, b } = await twoHosts(t);
  const send = sendFrom(a, undefined);
  sentOnB(b, send.id);
  const log = launchLogFile(a.h, send.id);

  // The request's log takes no entry once the note is written, as the process stopped right after the write.
  let lines: string[];
  try {
    lines = report(hooked(a, { after: () => chmodSync(log, 0o444) }));
  } finally {
    chmodSync(log, 0o644);
  }

  assert.ok(lines.some((line) => line.startsWith(`could not report on the request ${send.id}: `)), JSON.stringify(lines));
  assert.equal(timesNoted(a, TASK, sentNote(send)), 1);
  assert.equal(reportsOf(a, send.id).report?.delivered, undefined);
  report(a);
  assert.equal(timesNoted(a, TASK, sentNote(send)), 1);
  assert.equal(reportsOf(a, send.id).report?.delivered, 'note');
});

test('a crash after the note was logged as begun and before it was written: the next run writes it once', async (t) => {
  const { a, b } = await twoHosts(t);
  const send = sendFrom(a, undefined);
  sentOnB(b, send.id);
  const log = launchLogFile(a.h, send.id);

  // The process stops as the write begins: the note is not written, and the request's log takes no entry after.
  try {
    report(
      hooked(a, {
        before: () => {
          chmodSync(log, 0o444);
          crash();
        },
      }),
    );
  } finally {
    chmodSync(log, 0o644);
  }

  assert.deepEqual(reportsOf(a, send.id).report?.begun, { by: 'note', note: sentNote(send) }, 'the note is logged, with its exact text, before it is written');
  assert.equal(timesNoted(a, TASK, sentNote(send)), 0);
  report(a);
  assert.equal(timesNoted(a, TASK, sentNote(send)), 1);
  assert.equal(reportsOf(a, send.id).report?.delivered, 'note');
});

test('a crash once the report send went through: the next run reads that send by the task logged with the report, though the start block was replaced since', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = startFrom(a, REQUESTER_THREAD);
  launchedOnB(b, start.id, 'thread-1');
  const log = launchLogFile(a.h, start.id);
  // The request's own log takes no entry after t3 sent the report, as the process stopped right after it.
  const stopping: SendT3 = {
    deliverMessage: () => {
      chmodSync(log, 0o444);
      return { kind: 'sent', delivery: 'queued' };
    },
  };
  let lines: string[];
  try {
    lines = report(a, stopping);
  } finally {
    chmodSync(log, 0o644);
  }
  assert.equal(reportsOf(a, start.id).report?.delivered, undefined, JSON.stringify(lines));
  const takenOver: Start = { ...start, id: 'st-taken-over', caller: 'operator' };
  within(a, ({ store }) => store.backlog.update(TASK.repo, TASK.slug, (text) => setLocationBullet(text, 'start', startText(takenOver))));
  const fake = fakeT3();

  report(a, fake.t3);

  assert.equal(reportsOf(a, start.id).report?.delivered, 'sent');
  assert.equal(fake.sent.length, 0, 'no second send');
  assert.equal(has(bare, `messages/host-a/report-${start.id}.json`), false, 'no fallback record');
  assert.doesNotMatch(ledgerOf(a, TASK), /Mailbox report/, 'no fallback note');
});

test('a report send that failed once and is not tried again by its deadline plus 3 minutes goes to the note, and is then removed', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const send = sendFrom(a, REQUESTER_THREAD, { task: OWN });
  sentOnB(b, send.id);
  const fake = fakeT3();
  fake.outcomes.push(REFUSED);
  report(a, fake.t3);
  // No pickup tries the report send again before its deadline, an hour after it was written.
  const deadline = Date.parse(T0) + 60 * MINUTE;

  at(a, deadline + GRACE - 1);
  report(a, fake.t3);
  assert.equal(reportsOf(a, send.id).report?.delivered, undefined);
  at(a, deadline + GRACE);
  report(a, fake.t3);

  assert.equal(reportsOf(a, send.id).report?.delivered, 'note');
  assert.match(ledgerOf(a, OWN), new RegExp(`Mailbox report: the send request ${send.id} `));
  report(a, fake.t3);
  assert.equal(has(bare, reportSendFile(OWN, REQUESTER_THREAD, send.id)), false, 'the report send is removed once its report is a note');
  assert.equal(fake.sent.length, 1);
});

test('a note the ledger refuses is kept as a record instead, with a line that says why', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const send = sendFrom(a, undefined);
  sentOnB(b, send.id);

  const lines = report(hooked(a, { before: () => fail('Did not write fix-login: its record would not read back the same.') }));

  assert.ok(lines.some((line) => /^could not note .* fix-login.*would not read back the same/.test(line)), JSON.stringify(lines));
  assert.equal(reportsOf(a, send.id).report?.delivered, 'record');
  assert.ok(has(bare, `messages/host-a/report-${send.id}.json`));
  assert.doesNotMatch(ledgerOf(a, TASK), /Mailbox report/);
});

test('a note that cannot be written for any reason, such as a folder this host may not write, is kept as a record instead, with a line', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const send = sendFrom(a, undefined);
  sentOnB(b, send.id);
  const folder = path.dirname(within(a, ({ store }) => store.backlog.location(TASK.repo, TASK.slug)));

  let lines: string[];
  chmodSync(folder, 0o555);
  try {
    lines = report(a);
  } finally {
    chmodSync(folder, 0o755);
  }

  assert.ok(lines.some((line) => /^could not note .* fix-login, so it is kept as a record: .*EACCES/.test(line)), JSON.stringify(lines));
  assert.equal(reportsOf(a, send.id).report?.delivered, 'record');
  assert.ok(has(bare, `messages/host-a/report-${send.id}.json`));
  assert.doesNotMatch(ledgerOf(a, TASK), /Mailbox report/);
});

test('a report whose task cannot even be looked up, as its folder cannot be read, is kept as a record instead', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const send = sendFrom(a, undefined);
  sentOnB(b, send.id);
  const folder = path.dirname(within(a, ({ store }) => store.backlog.location(TASK.repo, TASK.slug)));

  let lines: string[];
  chmodSync(folder, 0o000);
  try {
    lines = report(a);
  } finally {
    chmodSync(folder, 0o755);
  }

  assert.ok(lines.some((line) => line.startsWith('kept the report of')), JSON.stringify(lines));
  assert.equal(reportsOf(a, send.id).report?.delivered, 'record');
  assert.ok(has(bare, `messages/host-a/report-${send.id}.json`));
});

/** How long after the send it reports a report send is written, so that its deadline is its own, never that send's. */
const REPORTED_LATER = 10 * MINUTE;

/** The deadline of the report send of `send`, as its own launch log holds it, after `send`'s own deadline. */
function reportSendDeadline(side: Side, send: SendRequest): number {
  const logged = loggedRequest(side, sendRequestId(OWN, REQUESTER_THREAD, `report-${send.id}`)) ?? assert.fail('the report send is not logged');
  const deadline = Date.parse(logged.request.deadline);
  assert.equal(deadline, Date.parse(send.deadline) + REPORTED_LATER);
  return deadline;
}

/** The notes in OWN's ledger that report `id`. */
const notesOf = (side: Side, id: string): number => ledgerOf(side, OWN).split('\n').filter((line) => line.includes(`Mailbox report: the send request ${id} `)).length;

test('a report send whose push stays in doubt goes to the note once its deadline plus 3 minutes has passed', async (t) => {
  const { a, b } = await twoHosts(t);
  const send = sendFrom(a, REQUESTER_THREAD, { task: OWN });
  sentOnB(b, send.id);
  at(a, Date.parse(T0) + REPORTED_LATER);
  // Every push hangs up, so the report send may be on the remote, or not; fetches go through.
  const inDoubt = wrapGit(a, 'push', HUNG_UP);
  const fake = fakeT3();
  const first = report(inDoubt, fake.t3);
  assert.ok(first.some((line) => line.includes('may be on the remote, or not')), JSON.stringify(first));
  const deadline = reportSendDeadline(a, send);

  at(a, deadline + GRACE - 1);
  report(inDoubt, fake.t3);
  assert.equal(reportsOf(a, send.id).report?.delivered, undefined);
  assert.equal(notesOf(a, send.id), 0);
  at(a, deadline + GRACE);
  report(inDoubt, fake.t3);
  report(inDoubt, fake.t3);

  assert.equal(reportsOf(a, send.id).report?.delivered, 'note');
  assert.equal(notesOf(a, send.id), 1);
  assert.equal(fake.sent.length, 0);
});

test('a report send whose request throws on every try goes to the note once its deadline plus 3 minutes has passed', async (t) => {
  const { a, b } = await twoHosts(t);
  const send = sendFrom(a, REQUESTER_THREAD, { task: OWN });
  sentOnB(b, send.id);
  const fake = fakeT3();
  at(a, Date.parse(T0) + REPORTED_LATER);
  report(wrapGit(a, 'push', HUNG_UP), fake.t3);
  const deadline = reportSendDeadline(a, send);
  // The report send's log takes no entry, so each try of its request throws.
  const reportSendLog = launchLogFile(a.h, sendRequestId(OWN, REQUESTER_THREAD, `report-${send.id}`));

  chmodSync(reportSendLog, 0o444);
  try {
    at(a, deadline + GRACE - 1);
    const waiting = report(a, fake.t3);
    assert.ok(waiting.some((line) => line.includes('may be on the remote, or not')), JSON.stringify(waiting));
    assert.equal(reportsOf(a, send.id).report?.delivered, undefined);
    assert.equal(notesOf(a, send.id), 0);
    at(a, deadline + GRACE);
    report(a, fake.t3);
    report(a, fake.t3);
  } finally {
    chmodSync(reportSendLog, 0o644);
  }

  assert.equal(reportsOf(a, send.id).report?.delivered, 'note');
  assert.equal(notesOf(a, send.id), 1);
  assert.equal(fake.sent.length, 0);
});

test('a send that took the log of a report send left with only its mark carries no report: the report goes another way, and that send is reported as any other', async (t) => {
  const { a, b } = await twoHosts(t);
  const start = startFrom(a, REQUESTER_THREAD);
  launchedOnB(b, start.id, 'thread-1');
  const send = sendRequestId(TASK, REQUESTER_THREAD, `report-${start.id}`);
  // A run stopped right after it marked the log of its report send, before it wrote that send's request.
  logged(a, start.id, (log) => log.recordReport('report', { outcome: 'launched', thread: 'thread-1', final: true, text: 'Mailbox: the start request was launched.', task: TASK, send }));
  logged(a, send, (log) => log.recordReportSend({ kind: 'report', of: start.id }));
  const fake = fakeT3();
  const ordinary = within(a, (context) => requestSend(context, { to: 'host-a', thread: REQUESTER_THREAD, message: 'Lunch is at noon.', task: TASK, messageId: `report-${start.id}` }, { t3: fake.t3 }));
  assert.equal(ordinary.kind, 'here', JSON.stringify(ordinary));

  report(a, fake.t3);
  report(a, fake.t3);

  assert.equal(reportsOf(a, start.id).report?.delivered, 'note');
  assert.equal(timesNoted(a, TASK, 'Mailbox report: the start request was launched.'), 1);
  assert.deepEqual(fake.sent.map(({ text }) => text.split('\n')[0]), ['Lunch is at noon.']);
  assert.equal(reportsOf(a, send).report?.outcome, 'sent', 'the send that took the log is reported as any other');
});

test('a record begun whose push did not land, as at a crash, is pushed by the next run once, with the time it was begun', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const send = sendFrom(a, undefined, { task: OTHERS });
  sentOnB(b, send.id);
  const file = `messages/host-a/report-${send.id}.json`;

  const first = report(wrapGit(a, 'push', HUNG_UP));

  assert.deepEqual(reportsOf(a, send.id).report?.begun, { by: 'record', at: T0 }, JSON.stringify(first));
  assert.equal(has(bare, file), false);
  a.clock.advance(MINUTE);
  report(a);
  assert.equal(reportsOf(a, send.id).report?.delivered, 'record');
  const kept = parseMessage(remoteText(bare, file));
  assert.ok(!('problem' in kept) && kept.kind === 'report', JSON.stringify(kept));
  assert.equal(kept.at, T0);
});

test('a crash on the record path after its push landed: the next run logs it delivered, and writes it no second time', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const send = sendFrom(a, undefined, { task: OTHERS });
  sentOnB(b, send.id);
  const file = `messages/host-a/report-${send.id}.json`;
  const log = launchLogFile(a.h, send.id);

  // The request's log takes no entry once the record is pushed, as the process stopped right after the push.
  let lines: string[];
  try {
    lines = report(wrapGit(a, 'push', `chmod 444 '${log}'`));
  } finally {
    chmodSync(log, 0o644);
  }
  assert.ok(has(bare, file), JSON.stringify(lines));
  assert.equal(reportsOf(a, send.id).report?.delivered, undefined);
  const written = remoteText(bare, file);

  report(a);

  assert.equal(reportsOf(a, send.id).report?.delivered, 'record');
  assert.equal(remoteText(bare, file), written);
});

// ------------------------------------------------------------------------------------------------------- removal

test('a send whose final result was reported is removed from the remote once the report is delivered, and never pushed again', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const send = sendFrom(a, undefined);
  resultOnB(b, 'send', send.id, { state: 'sending', attempt: 1 });
  within(b, (context) => pushResult(context, { version: 1, id: send.id, kind: 'send', host: 'host-b', at: T0, state: 'sent', attempt: 1 }, 'claim'));

  report(a);

  assert.equal(reportsOf(a, send.id).report?.delivered, 'note');
  assert.match(ledgerOf(a, TASK), /Mailbox report: the send request .* was sent\./);
  assert.equal(has(bare, requestFile(send.id)), false);
  assert.equal(loggedRequest(a, send.id)?.removal, 'done');

  a.clock.advance(MINUTE);
  assert.equal(within(a, (context) => requestSend(context, sendInput(), { t3: noT3 })).kind, 'requested');
  assert.deepEqual(within(a, (context) => republishRequests(context)), []);
  assert.equal(has(bare, requestFile(send.id)), false);
});

test('a request reported at the grace is removed only once its report is more than a day old', async (t) => {
  const { bare, a } = await twoHosts(t);
  const send = sendFrom(a, undefined);
  const reported = Date.parse(send.deadline) + GRACE;
  at(a, reported);
  report(a);
  assert.equal(reportsOf(a, send.id).report?.delivered, 'note');

  at(a, reported + DAY);
  report(a);
  assert.ok(has(bare, requestFile(send.id)));

  at(a, reported + DAY + 1);
  report(a);
  assert.equal(has(bare, requestFile(send.id)), false);
});

test("a start's request stays while its block needs the result, and is removed once the block no longer holds its id", async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = startFrom(a, null);
  resultOnB(b, 'start', start.id, { state: 'launching', attempt: 1 });
  at(a, Date.parse(start.expires) + GRACE);
  report(a);
  assert.equal(reportsOf(a, start.id).report?.delivered, 'note');

  at(a, Date.parse(T0) + 2 * DAY);
  report(a);
  assert.ok(has(bare, requestFile(start.id)), 'a claim holds the reserved block, so the target must keep its result');

  const takenOver: Start = { ...start, id: 'st-taken-over', caller: 'operator' };
  within(a, ({ store }) => store.backlog.update(TASK.repo, TASK.slug, (text) => setLocationBullet(text, 'start', startText(takenOver))));
  report(a);
  assert.equal(has(bare, requestFile(start.id)), false);

  const retried = within(a, (context) =>
    requestStart(context, { repo: TASK.repo, start, to: 'host-b', message: `go fix-login@${APP_KEY} #start:${start.id}`, root: '/Users/me/repos/app', thread: null, putBack: () => {} }),
  );
  assert.equal(retried.kind, 'requested');
  assert.equal(has(bare, requestFile(start.id)), false);
});

test('a removal begun and not landed waits, after a restart, for the correction a late claim needs, and is made once that is a day old', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const send = sendFrom(a, undefined);
  const reported = Date.parse(send.deadline) + GRACE;
  at(a, reported);
  report(a);
  at(a, reported + DAY + 1);
  report(wrapGit(a, 'push', HUNG_UP));
  assert.equal(loggedRequest(a, send.id)?.removal, 'begun');
  assert.ok(has(bare, requestFile(send.id)));
  resultOnB(b, 'send', send.id, { state: 'sending', attempt: 1 });

  report(a);

  const { correction } = reportsOf(a, send.id);
  assert.equal(correction?.outcome, 'unknown');
  assert.equal(correction?.delivered, 'note');
  assert.ok(has(bare, requestFile(send.id)), 'the removal waits while the correction is new');
  assert.deepEqual(within(a, (context) => republishRequests(context)), [], 'a request whose removal began is never pushed again');
  at(a, reported + 2 * DAY + 2);
  report(a);
  assert.equal(has(bare, requestFile(send.id)), false);
});

test("a start's removal begun and not landed waits, after a restart, while a late claim makes its start block need the result", async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = startFrom(a, null);
  const reported = Date.parse(start.expires) + GRACE;
  at(a, reported);
  report(a);
  at(a, reported + DAY + 1);
  report(wrapGit(a, 'push', HUNG_UP));
  assert.equal(loggedRequest(a, start.id)?.removal, 'begun');
  resultOnB(b, 'start', start.id, { state: 'launching', attempt: 1 });
  report(a);
  assert.equal(reportsOf(a, start.id).correction?.delivered, 'note');

  at(a, reported + 2 * DAY + 2);
  report(a);

  assert.ok(has(bare, requestFile(start.id)), 'a claim holds the reserved block, so the target must keep its result');
  within(b, (context) => pushResult(context, { version: 1, id: start.id, kind: 'start', host: 'host-b', at: T0, state: 'launched', thread: 'thread-7' }, 'claim'));
  report(a);
  assert.equal(storedStart(a)?.thread, 'thread-7');
  assert.equal(has(bare, requestFile(start.id)), false);
});

test('a removal whose tip holds a result the run did not read waits for the next run, which corrects the report first', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const send = sendFrom(a, REQUESTER_THREAD, { task: OWN });
  const reported = Date.parse(send.deadline) + GRACE;
  at(a, reported);
  // A run stopped right after it logged the expired report; the next one, a day later, delivers it.
  logged(a, send.id, (log) => log.recordReport('report', { outcome: 'expired', final: false, text: 'Mailbox: the send request expired.', task: OWN, send: sendRequestId(OWN, REQUESTER_THREAD, `report-${send.id}`) }));
  at(a, reported + DAY + 1);
  // B's claim lands as the report is sent: after the run read the remote, before it removes the request.
  const claimed: SendT3 = {
    deliverMessage: () => {
      resultOnB(b, 'send', send.id, { state: 'sending', attempt: 1 });
      return { kind: 'sent', delivery: 'queued' };
    },
  };

  const lines = report(a, claimed);

  assert.equal(reportsOf(a, send.id).report?.delivered, 'sent');
  assert.ok(has(bare, requestFile(send.id)), JSON.stringify(lines));
  assert.ok(lines.some((line) => line.startsWith(`left ${requestFile(send.id)} for the next run`)), JSON.stringify(lines));
  report(a, fakeT3().t3);
  assert.equal(reportsOf(a, send.id).correction?.delivered, 'sent');
  assert.ok(has(bare, requestFile(send.id)), 'the removal waits while the correction is new');
});

test('a request the remote holds in another text is kept, with one line, and left alone after', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const send = sendFrom(a, undefined);
  sentOnB(b, send.id);
  otherWriter(a, (folder) => {
    const file = path.join(folder, requestFile(send.id));
    writeFileSync(file, `${JSON.stringify(JSON.parse(readFileSync(file, 'utf8')))}\n`);
  });

  const first = report(a);
  const second = report(a);

  const about = (lines: string[]): string[] => lines.filter((line) => line.includes(requestFile(send.id)));
  assert.equal(about(first).length, 1, JSON.stringify(first));
  assert.match(about(first)[0], /^kept /);
  assert.deepEqual(about(second), []);
  assert.ok(has(bare, requestFile(send.id)));
});

test('a report record is removed once it is over 30 days old', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const first = sendFrom(a, undefined, { task: OTHERS, messageId: 'msg-1' });
  resultOnB(b, 'send', first.id, { state: 'sending', attempt: 1 });
  within(b, (context) => pushResult(context, { version: 1, id: first.id, kind: 'send', host: 'host-b', at: T0, state: 'sent', attempt: 1 }, 'claim'));
  report(a);
  const record = `messages/host-a/report-${first.id}.json`;
  assert.ok(has(bare, record));
  const tidy = (time: number): string[] => within(a, (context) => tidyMailbox(context, new Date(time)));

  tidy(Date.parse(T0) + 30 * DAY);
  assert.ok(has(bare, record), 'kept for 30 days');
  tidy(Date.parse(T0) + 30 * DAY + 1);
  assert.equal(has(bare, record), false);
});

test('a report record is kept 30 days from when it was written, though its report is older', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const send = sendFrom(a, undefined, { task: OTHERS });
  sentOnB(b, send.id);
  // A run stopped right after it logged the report; the next one comes 31 days later.
  logged(a, send.id, (log) => log.recordReport('report', { outcome: 'sent', final: true, text: 'Mailbox: the send request was sent.', task: OTHERS }));
  const written = Date.parse(T0) + 31 * DAY;
  at(a, written);

  const ran = await runInProcessWith(a.h, a.m.app, { clock: a.clock, env: a.env }, 'mailbox', 'report');

  assert.equal(ran.status, 0, ran.stderr);
  const file = `messages/host-a/report-${send.id}.json`;
  assert.ok(has(bare, file), ran.stdout);
  const kept = parseMessage(remoteText(bare, file));
  assert.ok(!('problem' in kept) && kept.kind === 'report', JSON.stringify(kept));
  assert.equal(kept.at, new Date(written).toISOString());
});

test('a fresh report record of a task that is no longer active is kept by the run that wrote it', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const send = sendFrom(a, undefined, { task: OTHERS });
  sentOnB(b, send.id);
  sync(b);
  within(b, ({ store }) => store.active.remove(OTHERS.repo, OTHERS.slug, store.active.read(OTHERS.repo, OTHERS.slug)?.text ?? ''));
  sync(b);
  sync(a);

  const ran = await runInProcessWith(a.h, a.m.app, { clock: a.clock, env: a.env }, 'mailbox', 'report');

  assert.equal(ran.status, 0, ran.stderr);
  assert.ok(has(bare, `messages/host-a/report-${send.id}.json`), ran.stdout);
});

test('with the writers off, a report run writes nothing', async (t) => {
  const { bare, a } = await twoHosts(t);
  const send = sendFrom(a, undefined);
  at(a, Date.parse(send.deadline) + GRACE);
  writeSettings(a.m, { storage: 'git', host: 'host-a' });

  assert.deepEqual(report(a), []);

  assert.deepEqual(reportsOf(a, send.id), {});
  assert.ok(has(bare, requestFile(send.id)));
  assert.doesNotMatch(ledgerOf(a, TASK), /Mailbox report/);
});

// ------------------------------------------------------------------------------------------------------------ CLI

test('ledger mailbox report runs republish, the reports and tidy, and prints their lines; with --json as {ok, lines}', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const send = sendFrom(a, undefined);
  resultOnB(b, 'send', send.id, { state: 'sending', attempt: 1 });
  within(b, (context) => pushResult(context, { version: 1, id: send.id, kind: 'send', host: 'host-b', at: T0, state: 'sent', attempt: 1 }, 'claim'));

  const ran = await runInProcessWith(a.h, a.m.app, { clock: a.clock, env: a.env }, 'mailbox', 'report', '--json');

  assert.equal(ran.status, 0, ran.stderr);
  const { ok, lines } = JSON.parse(ran.stdout) as { ok: boolean; lines: string[] };
  assert.equal(ok, true);
  assert.ok(lines.some((line) => line.includes(send.id) && /note/.test(line)), JSON.stringify(lines));
  assert.ok(lines.some((line) => line.includes(`removed ${requestFile(send.id)}`)), JSON.stringify(lines));
  assert.equal(has(bare, requestFile(send.id)), false);

  const again = await runInProcessWith(a.h, a.m.app, { clock: a.clock, env: a.env }, 'mailbox', 'report');
  assert.equal(again.status, 0, again.stderr);
  assert.equal(again.stdout, '');
});

test('ledger mailbox report says why it did nothing while the writers are off, or with a store that is not git', async (t) => {
  const { a } = await twoHosts(t);
  writeSettings(a.m, { storage: 'git', host: 'host-a', mailboxWriters: false });

  const off = await runInProcessWith(a.h, a.m.app, { clock: a.clock, env: a.env }, 'mailbox', 'report', '--json');

  assert.equal(off.status, 0, off.stderr);
  assert.deepEqual(JSON.parse(off.stdout), { ok: true, lines: [], none: 'No request was reported on: "mailboxWriters" is off.' });
  writeSettings(a.m, { storage: 'file', host: 'host-a', mailboxWriters: true });
  const file = await runInProcessWith(a.h, a.m.app, { clock: a.clock, env: a.env }, 'mailbox', 'report');
  assert.equal(file.status, 0, file.stderr);
  assert.equal(file.stdout, 'No request was reported on: only git storage has a mailbox.\n');
});

// ------------------------------------------------------------------------------- requests, results and launch logs

/** The start request requestStart writes for `start` now. */
const startRequestOf = (a: Side, start: Start): StartRequest => ({
  version: 1,
  kind: 'start',
  id: start.id,
  from: { host: 'host-a', thread: null },
  to: 'host-b',
  at: a.clock.now().toISOString(),
  deadline: start.expires,
  repo: APP_KEY,
  message: `go fix-login@${APP_KEY} #start:${start.id}`,
  root: '/Users/me/repos/app',
});

test('a request logged with no push tried is replaced by a new one, so a crash before the try pins no old deadline', async (t) => {
  const { bare, a } = await twoHosts(t);
  const reservation = within(a, (context) => reserveStart(context, TASK, { host: 'host-b', caller: 'caller-a', inPlace: false }));
  const { start } = reservation as { start: Start };
  logged(a, start.id, (log) => {
    log.recordPath('mailbox');
    log.recordRequest({ ...startRequestOf(a, start), at: '2026-12-13T09:00:00.000Z', deadline: '2026-12-13T09:10:00.000Z' });
  });
  a.clock.advance(MINUTE);

  const requested = within(a, (context) =>
    requestStart(context, { repo: TASK.repo, start, to: 'host-b', message: `go fix-login@${APP_KEY} #start:${start.id}`, root: '/Users/me/repos/app', thread: null, putBack: () => {} }),
  );

  assert.equal(requested.kind, 'requested', JSON.stringify(requested));
  assert.deepEqual(JSON.parse(remoteText(bare, requestFile(start.id))), startRequestOf(a, start));
});

test('a request logged as landed and gone from the remote is never pushed again: a retry is requested as logged, and republish skips it', async (t) => {
  const { bare, a } = await twoHosts(t);
  const send = sendFrom(a, undefined);
  otherWriter(a, (folder) => rmSync(path.join(folder, requestFile(send.id))));
  a.clock.advance(MINUTE);

  const retry = within(a, (context) => requestSend(context, sendInput(), { t3: noT3 }));

  assert.ok(retry.kind === 'requested', JSON.stringify(retry));
  assert.deepEqual(retry.request, send);
  assert.deepEqual(within(a, (context) => republishRequests(context)), []);
  assert.equal(has(bare, requestFile(send.id)), false);
});

test('a send attempt whose claim push ended in doubt keeps its log through a tidy, as the claim may be on the remote', async (t) => {
  const { b, a } = await twoHosts(t);
  const send = sendFrom(a, undefined, { thread: 'thread-z', task: OWN });
  sync(b);
  within(b, ({ store }) => store.backlog.write(APP_KEY, 'records-thread', located(ledgerText({ slug: 'records-thread' }), { thread: 'thread-z' })));
  const fake = fakeT3();

  const delivered = within(wrapGit(b, 'push', HUNG_UP), (context) => deliverSend(context, send, { t3: fake.t3 }));

  assert.equal(delivered.kind, 'not-delivered', JSON.stringify(delivered));
  assert.equal(fake.sent.length, 0);
  const lines = within(b, (context) => tidyMailbox(context, new Date(Date.parse(T0) + 8 * DAY)));
  assert.ok(existsSync(launchLogFile(b.h, send.id)), JSON.stringify(lines));
});

test('a send outcome over no result is not pushed once its request is gone, so a stale clone cannot bring the result back', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const send = sendFrom(a, undefined, { thread: 'thread-z', task: OWN });
  sync(b);
  const attempt = T0;
  logged(b, send.id, (log) => {
    log.recordSendAttempt(attempt, messageSha256(mailboxText(send)));
    log.recordSending(attempt);
    log.recordSendOutcome(attempt, { state: 'sent' });
  });
  assert.equal(has(bare, `results/host-b/${send.id}.json`), false);
  otherWriter(a, (folder) => rmSync(path.join(folder, requestFile(send.id))));

  within(b, (context) => deliverSend(context, send, { t3: noT3 }));

  assert.equal(has(bare, `results/host-b/${send.id}.json`), false);
});

test('tidy gives a line when the clone cannot take a removal that landed on the remote', async (t) => {
  const { bare, b } = await twoHosts(t);
  launchedOnB(b, 'st-gone', 'thread-1');

  const lines = within(wrapGit(b, 'commit', 'exit 1'), (context) => tidyMailbox(context, new Date(Date.parse(T0) + DAY + MINUTE)));

  assert.equal(has(bare, 'results/host-b/st-gone.json'), false);
  assert.ok(lines.some((line) => /removed results\/host-b\/st-gone\.json/.test(line)), JSON.stringify(lines));
  assert.ok(lines.some((line) => /clone still holds results\/host-b\/st-gone\.json/.test(line)), JSON.stringify(lines));
});

test('an error removing one receipt gives a line for it, and the other receipts are removed all the same', { skip: process.platform !== 'darwin' && 'chflags is macOS only' }, async (t) => {
  const { b } = await twoHosts(t);
  const ids = ['send-00000000000000000001', 'send-00000000000000000002', 'send-00000000000000000003'];
  const old = new Date(Date.parse(T0) - 10 * DAY);
  for (const id of ids) {
    receiveMailboxMessage(b.h, id);
    utimesSync(path.join(receivedFolder(b.h), id), old, old);
  }
  const stuck = path.join(receivedFolder(b.h), ids[1]);
  spawnSync('chflags', ['uchg', stuck]);
  let lines: string[];
  try {
    lines = within(b, (context) => tidyMailbox(context, new Date(T0)));
    assert.ok(existsSync(stuck));
  } finally {
    // The test's folders are removed after it, which an immutable file would stop.
    spawnSync('chflags', ['nouchg', stuck]);
  }

  assert.ok(lines.includes(`removed the receipt of ${ids[0]}`), JSON.stringify(lines));
  assert.ok(lines.includes(`removed the receipt of ${ids[2]}`), JSON.stringify(lines));
  assert.ok(lines.some((line) => line.startsWith(`could not remove the receipt of ${ids[1]}: `)), JSON.stringify(lines));
});

// ------------------------------------------------------------------------------- recorded threads and report sends

test('a launched report records its thread on the start block, and its request is then removed', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = startFrom(a, null);
  launchedOnB(b, start.id, 'thread-1');

  report(a);

  assert.deepEqual(storedStart(a), { ...start, state: 'launched', thread: 'thread-1' });
  assert.deepEqual(reportsOf(a, start.id).recorded, { thread: 'thread-1', written: true });
  assert.equal(has(bare, requestFile(start.id)), false);
});

test('a late thread is not recorded on a task whose record another host owns: a line says so, and that record is left as it is', async (t) => {
  const { a, b } = await twoHosts(t);
  const start = startFrom(a, null);
  resultOnB(b, 'start', start.id, { state: 'launching', attempt: 1 });
  at(a, Date.parse(start.expires) + GRACE);
  report(a);
  sync(b);
  within(b, ({ store }) => store.active.write(TASK.repo, TASK.slug, located(ledgerText({ slug: TASK.slug }), { host: 'host-b', start: startText(start) })));
  sync(b);
  sync(a);
  within(b, (context) => pushResult(context, { version: 1, id: start.id, kind: 'start', host: 'host-b', at: T0, state: 'launched', thread: 'thread-7' }, 'claim'));

  const lines = report(a);

  assert.ok(lines.some((line) => /fix-login belongs to host-b, so the thread is not recorded there/.test(line)), JSON.stringify(lines));
  assert.deepEqual(reportsOf(a, start.id).recorded, { thread: 'thread-7', written: false });
  assert.deepEqual(parseLedger(within(a, ({ store }) => store.active.read(TASK.repo, TASK.slug)?.text ?? '')).location.start, start);
});

/** The file of the request of the send that delivers the report of `id`, of `task`, to `thread`. */
const reportSendFile = (task: MailboxTask, thread: string, id: string): string => requestFile(sendRequestId(task, thread, `report-${id}`));

test('a report send is removed from the remote once its result is final and its report delivered, and never pushed again', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = startFrom(a, REQUESTER_THREAD);
  launchedOnB(b, start.id, 'thread-1');
  const fake = fakeT3();
  const file = reportSendFile(TASK, REQUESTER_THREAD, start.id);

  report(a, fake.t3);
  assert.ok(has(bare, file), 'the report send is on the remote');
  report(a, fake.t3);

  assert.equal(has(bare, file), false);
  const sendId = sendRequestId(TASK, REQUESTER_THREAD, `report-${start.id}`);
  assert.equal(loggedRequest(a, sendId)?.removal, 'done');
  assert.deepEqual(within(a, (context) => republishRequests(context)), []);
  report(a, fake.t3);
  assert.equal(has(bare, file), false);
  assert.equal(fake.sent.length, 1);
});

test('a report send that ended unsent is removed once its report is a note', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const send = sendFrom(a, REQUESTER_THREAD, { task: OWN });
  resultOnB(b, 'send', send.id, { state: 'sending', attempt: 1 });
  within(b, (context) => pushResult(context, { version: 1, id: send.id, kind: 'send', host: 'host-b', at: T0, state: 'sent', attempt: 1 }, 'claim'));
  const fake = fakeT3();
  fake.outcomes.push(REFUSED, REFUSED, REFUSED);
  report(a, fake.t3);
  within(a, (context) => pickUpSends(context, { t3: fake.t3 }));
  within(a, (context) => pickUpSends(context, { t3: fake.t3 }));
  report(a, fake.t3);
  assert.equal(reportsOf(a, send.id).report?.delivered, 'note');

  report(a, fake.t3);

  assert.equal(has(bare, reportSendFile(OWN, REQUESTER_THREAD, send.id)), false);
});

test('a send attempt begun before a crash is dropped in doubt on restart, so tidy keeps its log', async (t) => {
  const { a, b } = await twoHosts(t);
  const send = sendFrom(a, undefined, { thread: 'thread-z', task: OWN });
  logged(b, send.id, (log) => log.recordSendAttempt(T0, messageSha256(mailboxText(send))));
  // With less than 2 minutes left, the restart drops the attempt and takes no new one.
  at(b, Date.parse(send.deadline) - MINUTE);

  const delivered = within(b, (context) => deliverSend(context, send, { t3: noT3 }));

  assert.equal(delivered.kind, 'expired', JSON.stringify(delivered));
  const lines = within(b, (context) => tidyMailbox(context, new Date(Date.parse(T0) + 8 * DAY)));
  assert.ok(existsSync(launchLogFile(b.h, send.id)), JSON.stringify(lines));
});
