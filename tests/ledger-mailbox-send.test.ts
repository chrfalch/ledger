// LLP 0004 "Sends", "Trust", "Relayed answers" and "Lost messages": a send request, delivered at most once by the target's
// pickup or, on the same machine, by t3Client at once.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { Console } from 'node:console';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setLocationBullet } from '../tools/ledger/edit.js';
import { gitStore } from '../tools/ledger/git-store.js';
import { mailboxText, parseResult, requestJson, sendRequestId, type MailboxResult, type MailboxTask, type SendRequest } from '../tools/ledger/mailbox.js';
import { launchLogFile, messageSha256, withLaunchLog, type SendAttempt, type SendOutcome } from '../tools/ledger/mailbox-local.js';
import { pickUpSends } from '../tools/ledger/mailbox-pickup.js';
import { claim, pushRequest, pushResult } from '../tools/ledger/mailbox-store.js';
import { tidyMailbox } from '../tools/ledger/mailbox-tidy.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import { Collected, inRun } from '../tools/ledger/run-io.js';
import { deliverSend, requestSend, type DeliveredSend, type SendRequestInput, type SendT3 } from '../tools/ledger/send-request.js';
import type { LedgerStore } from '../tools/ledger/store.js';
import { allowRemoteForTests, syncLedgers } from '../tools/ledger/sync.js';
import * as t3Client from '../tools/ledger/t3-client.js';
import type { Context } from '../tools/ledger/write.js';
import { fakeClock, ledgerText, runInProcessWith, type FakeClock } from './ledger-core-fixtures.js';
import { answerGh, APP_KEY, machine, plainClone, pushFrom, quietEnv, remote, remoteFiles, remoteHead, remoteText, setUpHere, type Machine } from './ledger-git-fixtures.js';
import { writeSettings } from './ledger-other-machines-shared.js';

const T0 = '2026-12-13T10:00:00.000Z';
const MINUTE = 60_000;
const MODULE = path.resolve(import.meta.dirname, '../tools/ledger/mailbox-local.ts');
const REAL_GIT = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();

const PARENT: MailboxTask = { repo: APP_KEY, slug: 'parent-task' };
const CHILD: MailboxTask = { repo: APP_KEY, slug: 'child-task' };
/** The thread the child task's ledger records as its own. */
const CHILD_THREAD = 'thread-c';
/** The thread only the child task's `started by` records: its parent's, which has no ledger of its own that names it. */
const PARENT_THREAD = 'thread-p';
const MESSAGE = 'Use the staging key, not the production one.\n';

// ----------------------------------------------------------------------------------------------------------- sides

type Side = { h: string; host: string; env: NodeJS.ProcessEnv; clock: FakeClock; open: () => LedgerStore; m: Machine };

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

const gitSide = (m: Machine, host: string, clock: FakeClock): Side => ({ h: m.h, host, env: quietEnv(m), clock, open: () => gitStore(ledgerPaths(m.h), { backgroundSync: false }), m });

const sync = (side: Side): void => within(side, ({ paths }) => syncLedgers(paths, () => {}, { quiet: true }));

const SERVING = { commit: 'a1b2c3d', since: T0 };

/** `text` with each Location bullet of `bullets` set. */
const located = (text: string, bullets: Record<string, string>): string =>
  Object.entries(bullets).reduce((each, [name, value]) => setLocationBullet(each, name, value) ?? assert.fail('no ## Location'), text);

/**
 * Host A, which owns the active record of the parent task, and host B, the target, on one remote and one clock. The
 * child task names the parent and records its own thread, and the parent's in `started by`. Both hosts serve the mailbox
 * (LLP 0004 "No mailbox"); B's writers are on unless `targetWriters` is false.
 */
async function twoHosts(t: TestContext, { targetWriters = true } = {}): Promise<{ bare: string; a: Side; b: Side }> {
  const bare = remote(t);
  const am = machine(t, bare);
  await setUpHere(am);
  writeSettings(am, { storage: 'git', host: 'host-a', mailboxWriters: true });
  const bm = machine(t, bare);
  answerGh(bm.h, { visibility: 'PRIVATE', isEmpty: false });
  await setUpHere(bm);
  writeSettings(bm, { storage: 'git', host: 'host-b', mailboxWriters: targetWriters });
  allowRemoteForTests(bare);
  const clock = fakeClock(T0);
  const a = gitSide(am, 'host-a', clock);
  const b = gitSide(bm, 'host-b', clock);
  within(a, ({ store }) => {
    store.active.write(PARENT.repo, PARENT.slug, located(ledgerText({ slug: PARENT.slug, children: [`- ${CHILD.slug}`] }), { host: 'host-a' }));
    store.backlog.write(CHILD.repo, CHILD.slug, located(ledgerText({ slug: CHILD.slug, parent: PARENT.slug }), { thread: CHILD_THREAD, 'started by': `${PARENT_THREAD}@env-a` }));
    store.hosts.write({ host: 'host-a', claims: [], repos: {}, mailbox: SERVING, writtenAt: T0 });
  });
  sync(a);
  sync(b);
  within(b, ({ store }) => store.hosts.write({ host: 'host-b', claims: [], repos: {}, mailbox: SERVING, writtenAt: T0 }));
  sync(b);
  sync(a);
  return { bare, a, b };
}

const input = (fields: Partial<SendRequestInput> = {}): SendRequestInput => ({ to: 'host-b', thread: CHILD_THREAD, message: MESSAGE, task: PARENT, messageId: 'msg-1', ...fields });

/** A t3 that a test expects never to be called. */
const noT3: SendT3 = { deliverMessage: () => assert.fail('t3 thread send ran') };

/** A requests the send to B through t3Client's requestSend, and B pulls it. */
function requested(a: Side, b: Side, fields: Partial<SendRequestInput> = {}): SendRequest {
  const sent = within(a, (context) => requestSend(context, input(fields), { t3: noT3 }));
  assert.equal(sent.kind, 'requested', JSON.stringify(sent));
  sync(b);
  return (sent as { request: SendRequest }).request;
}

/** A request `side` pushes as it is given, past requestSend's own checks, as a forger or a broken requester would. */
function forged(side: Side, b: Side, fields: Partial<SendRequest> = {}): SendRequest {
  const now = side.clock.now().getTime();
  const [task, thread, messageId] = [fields.task ?? PARENT, fields.thread ?? CHILD_THREAD, fields.messageId ?? 'msg-forged'];
  const request: SendRequest = {
    version: 1,
    kind: 'send',
    id: sendRequestId(task, thread, messageId),
    from: { host: side.host, thread: null },
    to: 'host-b',
    at: new Date(now).toISOString(),
    deadline: new Date(now + 60 * MINUTE).toISOString(),
    thread,
    message: MESSAGE,
    task,
    messageId,
    ...fields,
  };
  const pushed = within(side, (context) => pushRequest(context, request));
  assert.equal(pushed.kind, 'pushed', JSON.stringify(pushed));
  sync(b);
  return request;
}

function resultOn(bare: string, id: string): MailboxResult | undefined {
  const file = `results/host-b/${id}.json`;
  if (!remoteFiles(bare).includes(file)) return undefined;
  const read = parseResult(remoteText(bare, file));
  assert.ok(!('problem' in read), JSON.stringify(read));
  return read;
}

function sendsOf(side: Side, id: string): SendAttempt[] {
  const read = withLaunchLog(side.h, id, (log) => log.read().sends ?? []);
  assert.notEqual(read, 'busy');
  return (read as { value: SendAttempt[] }).value;
}

const deliver = (side: Side, request: SendRequest, t3: SendT3) => within(side, (context) => deliverSend(context, request, { t3 }));

const pickUp = (side: Side, t3: SendT3) => within(side, (context) => pickUpSends(context, { t3 }));

// ------------------------------------------------------------------------------------------------------------ t3

/** A t3 that keeps each text it is asked to send and gives `outcomes` in turn, else sent; `during` runs inside the send. */
function fakeT3() {
  const sent: { thread: string; text: string }[] = [];
  const state = { outcomes: [] as t3Client.MessageDelivery[], during: undefined as (() => void) | undefined };
  const t3: SendT3 = {
    deliverMessage: (thread, text) => {
      sent.push({ thread, text });
      state.during?.();
      return state.outcomes.shift() ?? { kind: 'sent', delivery: 'queued' };
    },
  };
  return { t3, sent, state };
}

const REFUSED = 'No running T3 Code server uses /Users/me/.t3. Start T3 Code, then retry.';

const refusedByT3: t3Client.MessageDelivery = { kind: 'failed', error: REFUSED };

// ------------------------------------------------------------------------------------------------- exactly once

test('a send request is delivered once: its message and #mailbox: line, then sent with its delivery, and nothing on later deliveries', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const request = requested(a, b);
  const fake = fakeT3();

  assert.deepEqual(deliver(b, request, fake.t3), { kind: 'sent', delivery: 'queued', published: 'pushed' });

  assert.deepEqual(fake.sent, [{ thread: CHILD_THREAD, text: `${MESSAGE}\n#mailbox:${request.id}` }]);
  assert.deepEqual(resultOn(bare, request.id), { version: 1, id: request.id, kind: 'send', host: 'host-b', at: T0, state: 'sent', attempt: 1, delivery: 'queued' });
  const text = `${MESSAGE}\n#mailbox:${request.id}`;
  assert.deepEqual(sendsOf(b, request.id), [{ attempt: T0, number: 1, messageSha256: messageSha256(text), sending: true, outcome: { state: 'sent', delivery: 'queued' } }]);

  const again = deliver(b, request, fake.t3);
  assert.equal(again.kind, 'done', JSON.stringify(again));
  assert.equal(fake.sent.length, 1);
});

test('the text sent is the message byte for byte, then #mailbox:<id> as its last line', () => {
  for (const message of ['One line', 'Ends with a newline\n', 'Windows\r\nlines\r\n', '  ünïcode ✓ ']) {
    assert.equal(mailboxText({ message, id: 'send-0123456789abcdef0123' }), `${message}\n#mailbox:send-0123456789abcdef0123`);
  }
});

/** A t3 on the PATH that keeps the stdin of a send and prints its JSON. */
function t3OnPath(t: TestContext): { received: () => string } {
  const folder = mkdtempSync(path.join(tmpdir(), 'ledger-send-t3-'));
  const originalPath = process.env.PATH;
  t.after(() => {
    process.env.PATH = originalPath;
    rmSync(folder, { recursive: true, force: true });
  });
  const executable = path.join(folder, 't3');
  writeFileSync(executable, `#!/bin/sh\ncat > "\${0%/*}/received"\nprintf '{"delivery":"started"}'\n`);
  chmodSync(executable, 0o755);
  process.env.PATH = `${folder}:${originalPath ?? ''}`;
  return { received: () => readFileSync(path.join(folder, 'received'), 'utf8') };
}

test('t3 receives the request\'s message byte for byte, then the #mailbox: line', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const message = 'Line one\r\n  ünïcode ✓\n\n';
  const request = requested(a, b, { message });
  const fake = t3OnPath(t);

  assert.equal(deliver(b, request, t3Client).kind, 'sent');

  assert.equal(fake.received(), `${message}\n#mailbox:${request.id}`);
  assert.equal(resultOn(bare, request.id)?.delivery, 'started');
});

test('ledger mailbox pickup delivers a send request for this machine with its own t3, and prints what it wrote', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const request = requested(a, b);
  const fake = t3OnPath(t);

  const ran = await runInProcessWith(b.h, b.m.app, { clock: b.clock, env: b.env }, 'mailbox', 'pickup', '--json');

  assert.equal(ran.status, 0, ran.stderr);
  const { picked } = JSON.parse(ran.stdout) as { picked: { id: string; wrote?: string }[] };
  assert.deepEqual(picked.map(({ id, wrote }) => [id, wrote]), [[request.id, 'sent']]);
  assert.equal(fake.received(), mailboxText(request));
  assert.equal(resultOn(bare, request.id)?.state, 'sent');
});

// ------------------------------------------------------------------------------------------- a crash at each step

/**
 * The log and the store a crash leaves once B began an attempt of `request` now: with `claimed`, once its claim
 * landed; with `sending`, once `t3 thread send` was about to run; with `outcome`, once that outcome was logged.
 */
function crashedAfter(b: Side, request: SendRequest, { claimed = false, sending = false, outcome }: { claimed?: boolean; sending?: boolean; outcome?: SendOutcome }): void {
  const at = b.clock.now().toISOString();
  within(b, (context) => {
    const begun = withLaunchLog(b.h, request.id, (log) => log.recordSendAttempt(at, messageSha256(mailboxText(request))));
    assert.notEqual(begun, 'busy');
    const attempt = (begun as { value: number }).value;
    if (claimed) assert.equal(claim(context, { version: 1, id: request.id, kind: 'send', host: 'host-b', at, state: 'sending', attempt }).kind, 'claimed');
    assert.notEqual(withLaunchLog(b.h, request.id, (log) => {
      if (sending || outcome !== undefined) log.recordSending(at);
      if (outcome !== undefined) log.recordSendOutcome(at, outcome);
    }), 'busy');
  });
}

test('a crash after the attempt is logged and before its claim: the next delivery sends once, and is sent', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const request = requested(a, b);
  crashedAfter(b, request, {});
  const fake = fakeT3();

  assert.equal(deliver(b, request, fake.t3).kind, 'sent');
  assert.equal(deliver(b, request, fake.t3).kind, 'done');

  assert.equal(fake.sent.length, 1);
  assert.deepEqual([resultOn(bare, request.id)?.state, resultOn(bare, request.id)?.attempt], ['sent', 1]);
  assert.deepEqual(sendsOf(b, request.id).map(({ number, dropped, outcome }) => [number, dropped, outcome?.state]), [[1, true, undefined], [1, undefined, 'sent']]);
});

test('a crash after the claim landed and before sending: the next delivery takes the claim over and sends once, as attempt 1', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const request = requested(a, b);
  crashedAfter(b, request, { claimed: true });
  b.clock.advance(MINUTE);
  const fake = fakeT3();

  assert.equal(deliver(b, request, fake.t3).kind, 'sent');
  assert.equal(deliver(b, request, fake.t3).kind, 'done');

  assert.equal(fake.sent.length, 1);
  assert.deepEqual([resultOn(bare, request.id)?.state, resultOn(bare, request.id)?.attempt], ['sent', 1]);
  assert.deepEqual(sendsOf(b, request.id).map(({ number, dropped }) => [number, dropped]), [[1, true], [1, undefined]], 'the store and the log both count it as attempt 1');
});

test('a crash after sending is logged and before t3 ran: unknown, and nothing is sent', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const request = requested(a, b);
  crashedAfter(b, request, { claimed: true, sending: true });
  const fake = fakeT3();

  const delivered = deliver(b, request, fake.t3);

  assert.equal(delivered.kind, 'unknown', JSON.stringify(delivered));
  assert.deepEqual([resultOn(bare, request.id)?.state, resultOn(bare, request.id)?.attempt], ['unknown', 1]);
  assert.equal(sendsOf(b, request.id)[0]?.outcome?.state, 'unknown', 'the log keeps the outcome too');
  assert.equal(deliver(b, request, fake.t3).kind, 'done');
  assert.equal(fake.sent.length, 0);
});

test('a crash while the outcome was being logged, which cut its line short: unknown on restart, and nothing is sent', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const request = requested(a, b);
  crashedAfter(b, request, { claimed: true, sending: true });
  const [{ attempt }] = sendsOf(b, request.id);
  const outcome = JSON.stringify({ attempt, outcome: { state: 'sent', delivery: 'queued' }, at: b.clock.now().toISOString() });
  appendFileSync(launchLogFile(b.h, request.id), outcome.slice(0, outcome.length / 2));
  const fake = fakeT3();

  const delivered = deliver(b, request, fake.t3);

  assert.equal(delivered.kind, 'unknown', JSON.stringify(delivered));
  assert.equal(fake.sent.length, 0);
  assert.deepEqual([resultOn(bare, request.id)?.state, resultOn(bare, request.id)?.attempt], ['unknown', 1]);
  assert.deepEqual(sendsOf(b, request.id).map(({ outcome: logged }) => logged?.state), ['unknown'], 'the torn line is gone, and the log reads');
});

test('a crash after t3 returned and before its outcome is logged: unknown, and nothing is sent again', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const request = requested(a, b);
  const fake = fakeT3();
  fake.state.during = () => {
    throw new Error('crash');
  };
  assert.throws(() => deliver(b, request, fake.t3), /crash/);
  fake.state.during = undefined;
  assert.equal(resultOn(bare, request.id)?.state, 'sending');

  assert.equal(deliver(b, request, fake.t3).kind, 'unknown');
  assert.equal(deliver(b, request, fake.t3).kind, 'done');

  assert.equal(fake.sent.length, 1);
  assert.equal(resultOn(bare, request.id)?.state, 'unknown');
});

test('a crash after the outcome is logged and before its result is pushed: the result is pushed from the log, with no send', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const request = requested(a, b);
  crashedAfter(b, request, { claimed: true, outcome: { state: 'sent', delivery: 'answered' } });
  const fake = fakeT3();

  assert.deepEqual(deliver(b, request, fake.t3), { kind: 'sent', delivery: 'answered', published: 'pushed' });

  assert.equal(fake.sent.length, 0);
  assert.deepEqual([resultOn(bare, request.id)?.state, resultOn(bare, request.id)?.attempt, resultOn(bare, request.id)?.delivery], ['sent', 1, 'answered']);
});

/** Rewrites B's copy of the child's ledger with no thread, so that no ledger on B records CHILD_THREAD any more. */
function forgetThread(b: Side): void {
  within(b, ({ store }) => store.backlog.write(CHILD.repo, CHILD.slug, ledgerText({ slug: CHILD.slug, parent: PARENT.slug })));
}

test('a sent outcome in the log with no result on the remote is pushed from the log, never denied, once no ledger records its thread', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const request = requested(a, b);
  crashedAfter(b, request, { outcome: { state: 'sent', delivery: 'queued' } });
  assert.equal(resultOn(bare, request.id), undefined);
  forgetThread(b);
  const fake = fakeT3();

  assert.deepEqual(deliver(b, request, fake.t3), { kind: 'sent', delivery: 'queued', published: 'pushed' });

  assert.equal(fake.sent.length, 0);
  assert.deepEqual([resultOn(bare, request.id)?.state, resultOn(bare, request.id)?.attempt], ['sent', 1]);
  const neverTried = requested(a, b, { messageId: 'msg-2' });
  assert.equal(deliver(b, neverTried, fake.t3).kind, 'denied', 'Trust now refuses a send to that thread that was never tried');
});

test('a result on the remote with no attempt in the log, as after a lost log, is never denied, once no ledger records its thread', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const request = requested(a, b);
  const fake = fakeT3();
  assert.equal(deliver(b, request, fake.t3).kind, 'sent');
  rmSync(launchLogFile(b.h, request.id));
  forgetThread(b);

  const delivered = deliver(b, request, fake.t3);

  assert.deepEqual([delivered.kind, (delivered as { result?: MailboxResult }).result?.state], ['done', 'sent'], JSON.stringify(delivered));
  assert.equal(fake.sent.length, 1);
  assert.equal(resultOn(bare, request.id)?.state, 'sent');
});

test('a failed outcome in the log is pushed first, with no send; the attempt after it comes on the next delivery', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const request = requested(a, b);
  crashedAfter(b, request, { claimed: true, outcome: { state: 'failed', error: REFUSED } });
  const fake = fakeT3();

  assert.deepEqual(deliver(b, request, fake.t3), { kind: 'failed', attempt: 1, error: REFUSED, published: 'pushed' });
  assert.equal(fake.sent.length, 0);

  assert.equal(deliver(b, request, fake.t3).kind, 'sent');
  assert.equal(fake.sent.length, 1);
  assert.deepEqual([resultOn(bare, request.id)?.state, resultOn(bare, request.id)?.attempt], ['sent', 2]);
});

/** `side` with a git that runs the shell text of the first case whose pattern matches its arguments, then the real git. */
function wrapGit(side: Side, ...cases: [string, string][]): Side {
  const folder = path.join(side.h, 'git-wrapper');
  mkdirSync(folder, { recursive: true });
  const wrapper = path.join(folder, 'git');
  writeFileSync(wrapper, ['#!/bin/sh', `REAL_GIT="${REAL_GIT}"`, 'case " $* " in', ...cases.map(([pattern, run]) => `  ${pattern}) ${run} ;;`), 'esac', 'exec "$REAL_GIT" "$@"', ''].join('\n'));
  chmodSync(wrapper, 0o755);
  return { ...side, env: { ...side.env, PATH: `${folder}${path.delimiter}${side.env.PATH ?? ''}` } };
}

/** `side` with a git whose first push lands and reports a lost connection, and whose read of the remote right after fails. */
function claimLandsInDoubt(side: Side): Side {
  const [pushed, read] = [path.join(side.h, 'pushed-once'), path.join(side.h, 'read-once')];
  return wrapGit(
    side,
    ['*" push "*', `[ -e "${pushed}" ] || { "$REAL_GIT" "$@"; touch "${pushed}"; echo "connection reset" >&2; exit 1; }`],
    ['*" rev-parse --verify --quiet refs/remotes/origin/"*', `[ ! -e "${pushed}" ] || [ -e "${read}" ] || { touch "${read}"; echo "fatal: broken by the test" >&2; exit 128; }`],
  );
}

test('a claim push in doubt that landed sends nothing; the next delivery takes that claim over, as the log shows t3 never ran, and sends once', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const request = requested(a, b);
  const fake = fakeT3();

  const doubted = deliver(claimLandsInDoubt(b), request, fake.t3);

  assert.equal(doubted.kind, 'not-delivered', JSON.stringify(doubted));
  assert.equal(fake.sent.length, 0);
  assert.deepEqual([resultOn(bare, request.id)?.state, resultOn(bare, request.id)?.attempt], ['sending', 1], 'the claim landed');
  assert.deepEqual(sendsOf(b, request.id).map(({ number, dropped }) => [number, dropped]), [[1, true]]);

  b.clock.advance(MINUTE);
  assert.equal(deliver(b, request, fake.t3).kind, 'sent');
  assert.equal(deliver(b, request, fake.t3).kind, 'done');

  assert.equal(fake.sent.length, 1);
  assert.deepEqual([resultOn(bare, request.id)?.state, resultOn(bare, request.id)?.attempt], ['sent', 1]);
  assert.deepEqual(sendsOf(b, request.id).map(({ number, dropped }) => [number, dropped]), [[1, true], [1, undefined]]);
});

test('a claim push in doubt that did not land sends nothing; the next delivery claims anew and sends once', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const request = requested(a, b);
  const fake = fakeT3();

  const doubted = deliver(wrapGit(b, ['*" push "*', 'echo "connection reset" >&2; exit 1']), request, fake.t3);

  assert.equal(doubted.kind, 'not-delivered', JSON.stringify(doubted));
  assert.equal(resultOn(bare, request.id), undefined);
  assert.equal(deliver(b, request, fake.t3).kind, 'sent');
  assert.equal(fake.sent.length, 1);
  assert.deepEqual([resultOn(bare, request.id)?.state, resultOn(bare, request.id)?.attempt], ['sent', 1]);
});

test('a claim in doubt after a failed attempt is taken over as the next attempt, so the store and the log count alike', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const request = requested(a, b);
  const fake = fakeT3();
  fake.state.outcomes.push(refusedByT3);
  assert.equal(deliver(b, request, fake.t3).kind, 'failed');
  b.clock.advance(MINUTE);

  assert.equal(deliver(claimLandsInDoubt(b), request, fake.t3).kind, 'not-delivered');
  assert.deepEqual([resultOn(bare, request.id)?.state, resultOn(bare, request.id)?.attempt], ['sending', 2]);
  b.clock.advance(MINUTE);
  assert.equal(deliver(b, request, fake.t3).kind, 'sent');

  assert.equal(fake.sent.length, 2);
  assert.deepEqual([resultOn(bare, request.id)?.state, resultOn(bare, request.id)?.attempt], ['sent', 2]);
  assert.deepEqual(sendsOf(b, request.id).map(({ number, dropped }) => [number, dropped]), [[1, undefined], [2, true], [2, undefined]]);
});

test('a claim in doubt with less than 2 minutes left becomes failed, as nothing was sent under it, and nothing is sent', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const request = requested(a, b);
  const fake = fakeT3();
  assert.equal(deliver(claimLandsInDoubt(b), request, fake.t3).kind, 'not-delivered');
  b.clock.advance(59 * MINUTE);

  const late = deliver(b, request, fake.t3);

  assert.equal(late.kind, 'failed', JSON.stringify(late));
  assert.equal(fake.sent.length, 0);
  const result = resultOn(bare, request.id);
  assert.deepEqual([result?.state, result?.attempt], ['failed', 1]);
  assert.match(result?.error ?? '', /in doubt/);
});

// ------------------------------------------------------------------------------------------------------- attempts

test('failed, failed, failed: three sends, then failed with attempt 3, and no fourth send', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const request = requested(a, b);
  const fake = fakeT3();
  fake.state.outcomes.push(refusedByT3, refusedByT3, refusedByT3);

  for (const attempt of [1, 2, 3]) {
    const picked = pickUp(b, fake.t3);
    assert.ok(Array.isArray(picked) && picked.length === 1 && 'wrote' in picked[0] && picked[0].wrote === 'failed', JSON.stringify(picked));
    assert.deepEqual([resultOn(bare, request.id)?.state, resultOn(bare, request.id)?.attempt], ['failed', attempt]);
    b.clock.advance(MINUTE);
  }
  assert.deepEqual(pickUp(b, fake.t3), [], 'a failed send after its last attempt is final');
  assert.equal(deliver(b, request, fake.t3).kind, 'done');

  assert.equal(fake.sent.length, 3);
  assert.equal(resultOn(bare, request.id)?.error, REFUSED);
});

test('an unknown send is never sent again', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const request = requested(a, b);
  const fake = fakeT3();
  fake.state.outcomes.push({ kind: 'unknown', reason: 't3 timed out' });

  assert.deepEqual(deliver(b, request, fake.t3), { kind: 'unknown', reason: 't3 timed out', published: 'pushed' });
  b.clock.advance(5 * MINUTE);
  pickUp(b, fake.t3);
  deliver(b, request, fake.t3);

  assert.equal(fake.sent.length, 1);
  assert.deepEqual([resultOn(bare, request.id)?.state, resultOn(bare, request.id)?.reason], ['unknown', 't3 timed out']);
});

test('a failed send with less than 2 minutes left gets no new attempt and stays failed', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const request = requested(a, b);
  const fake = fakeT3();
  fake.state.outcomes.push(refusedByT3);
  assert.equal(deliver(b, request, fake.t3).kind, 'failed');
  const failed = resultOn(bare, request.id);
  b.clock.advance(58.5 * MINUTE);

  assert.equal(deliver(b, request, fake.t3).kind, 'done');
  assert.deepEqual(pickUp(b, fake.t3), []);

  assert.equal(fake.sent.length, 1);
  assert.deepEqual(resultOn(bare, request.id), failed);
});

test('a request with no claim and less than 2 minutes left, or past its deadline, is expired: no claim, no send, no attempt', async (t) => {
  for (const late of [58.5 * MINUTE, 61 * MINUTE]) {
    const { bare, a, b } = await twoHosts(t);
    const request = requested(a, b);
    b.clock.advance(late);
    const fake = fakeT3();

    const delivered = deliver(b, request, fake.t3);

    assert.equal(delivered.kind, 'expired', JSON.stringify(delivered));
    assert.equal(fake.sent.length, 0);
    assert.equal(resultOn(bare, request.id)?.state, 'expired');
    assert.deepEqual(sendsOf(b, request.id), []);
  }
});

test('a thread that waits on one question takes the send as its answer: sent, answered, and never sent again', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const request = requested(a, b);
  const fake = fakeT3();
  fake.state.outcomes.push({ kind: 'sent', delivery: 'answered' });

  assert.deepEqual(deliver(b, request, fake.t3), { kind: 'sent', delivery: 'answered', published: 'pushed' });
  pickUp(b, fake.t3);
  deliver(b, request, fake.t3);

  assert.equal(fake.sent.length, 1);
  assert.deepEqual([resultOn(bare, request.id)?.state, resultOn(bare, request.id)?.delivery], ['sent', 'answered']);
});

// ------------------------------------------------------------------------------- checked again before each retry

/** B's first attempt of a send that A requests, which t3 refuses with a named error, so that a retry may follow it. */
function refusedOnce(a: Side, b: Side, fields: Partial<SendRequestInput> = {}): { request: SendRequest; fake: ReturnType<typeof fakeT3> } {
  const request = requested(a, b, fields);
  const fake = fakeT3();
  fake.state.outcomes.push(refusedByT3);
  assert.equal(deliver(b, request, fake.t3).kind, 'failed');
  return { request, fake };
}

/** Asserts that B made no new attempt of `request`, for a reason that matches `why`, and left its failed attempt 1 on the remote. */
function notRetried(bare: string, b: Side, { request, fake }: ReturnType<typeof refusedOnce>, delivered: DeliveredSend, why: RegExp): void {
  assert.equal(delivered.kind, 'not-delivered', JSON.stringify(delivered));
  assert.match((delivered as { reason: string }).reason, why);
  assert.equal(fake.sent.length, 1, 'only the first attempt was sent');
  assert.equal(sendsOf(b, request.id).length, 1, 'no second attempt is logged');
  assert.deepEqual([resultOn(bare, request.id)?.state, resultOn(bare, request.id)?.attempt], ['failed', 1]);
}

test('a retry after a named refusal sends nothing once no ledger records its thread any more', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const first = refusedOnce(a, b);
  forgetThread(b);

  notRetried(bare, b, first, deliver(b, first.request, first.fake.t3), /check thread/);
});

test('a retry of a relayed answer after a named refusal sends nothing once the parent\'s record moved to another host', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const first = refusedOnce(a, b, { relay: { parent: PARENT, child: CHILD } });
  within(a, ({ store }) => store.active.write(PARENT.repo, PARENT.slug, located(ledgerText({ slug: PARENT.slug, children: [`- ${CHILD.slug}`] }), { host: 'host-c' })));
  sync(a);
  sync(b);

  notRetried(bare, b, first, deliver(b, first.request, first.fake.t3), /check relay.*host-c/);
});

test('a retry after a named refusal sends nothing when the text to send is not the text its first attempt logged', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const first = refusedOnce(a, b);
  const changed: SendRequest = { ...first.request, message: 'Another text under the same id.' };

  notRetried(bare, b, first, deliver(b, changed, first.fake.t3), /text/);
});

// ------------------------------------------------------------------- the same machine: t3Client and serve together

const relayed = (fields: Partial<SendRequestInput> = {}): SendRequestInput => input({ relay: { parent: PARENT, child: CHILD }, ...fields });

/** Gives `side` the parent's record, so that a relayed answer that `side` writes comes from the parent's own host. */
function ownsParent(side: Side): void {
  within(side, ({ store }) => store.active.write(PARENT.repo, PARENT.slug, located(ledgerText({ slug: PARENT.slug, children: [`- ${CHILD.slug}`] }), { host: side.host })));
  sync(side);
}

test('requestSend to this host delivers at once, with no mailbox field, and a pickup after it sends nothing more', async (t) => {
  const { bare, b } = await twoHosts(t);
  ownsParent(b);
  within(b, ({ store }) => store.hosts.write({ host: 'host-b', claims: [], repos: {}, writtenAt: T0 }));
  sync(b);
  const fake = fakeT3();

  const sent = within(b, (context) => requestSend(context, relayed(), { t3: fake.t3 }));

  assert.equal(sent.kind, 'here', JSON.stringify(sent));
  assert.deepEqual((sent as { outcome: unknown }).outcome, { kind: 'sent', delivery: 'queued', published: 'pushed' });
  const id = sendRequestId(PARENT, CHILD_THREAD, 'msg-1');
  assert.ok(remoteFiles(bare).includes(`requests/host-b/${id}.json`), 'the request is in its own host\'s folder');
  const result = resultOn(bare, id);
  assert.equal(result?.state, 'sent');

  assert.deepEqual(pickUp(b, fake.t3), []);
  assert.equal(fake.sent.length, 1);
  assert.deepEqual(resultOn(bare, id), result);
});

test('requestSend to this host runs Trust before it sends: a thread no ledger records, or a relay not from the parent\'s host, is denied', async (t) => {
  const { bare, b } = await twoHosts(t);
  const fake = fakeT3();
  const cases: [SendRequestInput, string][] = [
    [input({ thread: 'thread-unknown' }), 'thread'],
    [relayed({ messageId: 'msg-2' }), 'relay'],
  ];
  for (const [fields, check] of cases) {
    const sent = within(b, (context) => requestSend(context, fields, { t3: fake.t3 }));

    assert.equal(sent.kind, 'here', JSON.stringify(sent));
    const outcome = (sent as { outcome: { kind: string; check?: string } }).outcome;
    assert.deepEqual([outcome.kind, outcome.check], ['denied', check], JSON.stringify(outcome));
    deniedWith(bare, b, fake, sendRequestId(fields.task, fields.thread, fields.messageId), check);
  }
});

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

test('a pickup of a send whose lock another process holds sends nothing, and delivery takes it later', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const request = requested(a, b);
  const fake = fakeT3();
  const holder = await heldElsewhere(b.h, request.id);
  try {
    assert.deepEqual(pickUp(b, fake.t3), []);
    assert.deepEqual(deliver(b, request, fake.t3), { kind: 'busy' });
  } finally {
    await holder.release();
  }
  assert.equal(fake.sent.length, 0);
  assert.equal(resultOn(bare, request.id), undefined);

  pickUp(b, fake.t3);
  assert.equal(fake.sent.length, 1);
});

/** A t3, in the folder `bin`, that keeps the stdin of each send in a file of its own and takes a moment, as a real send does. */
function slowT3(t: TestContext): { bin: string; sendsOf: (id: string) => number } {
  const bin = mkdtempSync(path.join(tmpdir(), 'ledger-race-t3-'));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  const calls = path.join(bin, 'calls');
  mkdirSync(calls);
  writeFileSync(path.join(bin, 't3'), `#!/bin/sh\ncat > "$(mktemp "\${0%/*}/calls/send.XXXXXX")"\nsleep 0.3\nprintf '{"delivery":"started"}'\n`);
  chmodSync(path.join(bin, 't3'), 0o755);
  return { bin, sendsOf: (id) => readdirSync(calls).filter((name) => readFileSync(path.join(calls, name), 'utf8').endsWith(`#mailbox:${id}`)).length };
}

type Raced = { code: number | null; printed: string; errors: string };

/**
 * A process on the machine of `side`, with the t3 in `bin` first on its PATH, that waits until its stdin closes, then
 * runs the send pickup, or t3Client's requestSend of `fields`, and prints what that gave.
 */
async function racer(side: Side, bare: string, bin: string, role: 'pickup' | 'request', fields: SendRequestInput): Promise<{ go: () => void; done: Promise<Raced> }> {
  const module = (name: string): string => JSON.stringify(path.resolve(import.meta.dirname, `../tools/ledger/${name}.ts`));
  const script = `import { readFileSync } from 'node:fs';
import { Console } from 'node:console';
import { gitStore } from ${module('git-store')};
import { pickUpSends } from ${module('mailbox-pickup')};
import { ledgerPaths } from ${module('paths')};
import { Collected, inRun } from ${module('run-io')};
import { allowRemoteForTests } from ${module('sync')};
import * as t3Client from ${module('t3-client')};
const { h, bare, role, fields, now } = JSON.parse(process.env.RACER);
allowRemoteForTests(bare);
process.stdout.write('ready\\n');
readFileSync(0);
const clock = { now: () => new Date(now), today: () => now.slice(0, 10) };
const gave = inRun({ env: process.env, console: new Console(new Collected()), clock }, () => {
  const paths = ledgerPaths(h);
  const store = gitStore(paths, { backgroundSync: false });
  try {
    const context = { paths, cwd: h, store };
    return role === 'pickup' ? pickUpSends(context, { t3: t3Client }) : t3Client.requestSend(context, fields, { t3: t3Client });
  } finally {
    store.close?.();
  }
});
process.stdout.write(JSON.stringify(gave) + '\\n');`;
  const env = { ...side.env, PATH: `${bin}:${side.env.PATH ?? ''}`, RACER: JSON.stringify({ h: side.h, bare, role, fields, now: side.clock.now().toISOString() }) };
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const raced: Raced = { code: null, printed: '', errors: '' };
  child.stderr.on('data', (chunk: Buffer) => (raced.errors += chunk.toString()));
  const done = new Promise<Raced>((resolve) => child.on('exit', (code) => resolve({ ...raced, code })));
  await new Promise<void>((resolve, reject) => {
    child.stdout.on('data', (chunk: Buffer) => {
      raced.printed += chunk.toString();
      if (raced.printed.includes('ready\n')) resolve();
    });
    child.on('exit', (code) => reject(new Error(`the ${role} process exited ${code} before it was ready: ${raced.errors}`)));
  });
  return { go: () => child.stdin.end(), done };
}

test('requestSend on this machine and a pickup of the same send, in two processes released together, send it exactly once in every round', async (t) => {
  const { bare, b } = await twoHosts(t);
  const t3 = slowT3(t);
  // requestSend takes the request's lock first when both start at once, so later rounds let the pickup start earlier.
  for (const [round, pickupLeadMs] of [0, 0, 0, 250, 500].entries()) {
    const messageId = `race-${round}`;
    // Already on the remote, so that the pickup may take it as early as requestSend.
    const request = forged(b, b, { messageId });
    const [requester, pickup] = await Promise.all([racer(b, bare, t3.bin, 'request', input({ messageId })), racer(b, bare, t3.bin, 'pickup', input({ messageId }))]);

    pickup.go();
    if (pickupLeadMs > 0) await delay(pickupLeadMs);
    requester.go();
    const ran = await Promise.all([requester.done, pickup.done]);

    for (const { code, errors } of ran) assert.equal(code, 0, errors);
    assert.equal(t3.sendsOf(request.id), 1, `round ${round}: ${ran.map(({ printed }) => printed.replace('ready\n', '').trim()).join(' | ')}`);
  }
});

test('requestSend\'s delivery that crashes after sending leaves the pickup unknown, and nothing is sent again', async (t) => {
  const { bare, b } = await twoHosts(t);
  ownsParent(b);
  const fake = fakeT3();
  fake.state.during = () => {
    throw new Error('crash');
  };
  assert.throws(() => within(b, (context) => requestSend(context, relayed(), { t3: fake.t3 })), /crash/);
  fake.state.during = undefined;
  const id = sendRequestId(PARENT, CHILD_THREAD, 'msg-1');

  const picked = pickUp(b, fake.t3);

  assert.ok(Array.isArray(picked) && picked.length === 1 && 'wrote' in picked[0] && picked[0].wrote === 'unknown', JSON.stringify(picked));
  assert.equal(fake.sent.length, 1);
  assert.equal(resultOn(bare, id)?.state, 'unknown');
});

// ----------------------------------------------------------------------------------------------------------- trust

/** Asserts B wrote `denied` by `check` for `id`, and neither sent nor logged anything for it. */
function deniedWith(bare: string, b: Side, fake: ReturnType<typeof fakeT3>, id: string, check: string): void {
  const result = resultOn(bare, id);
  assert.deepEqual([result?.state, result?.check], ['denied', check], JSON.stringify(result));
  assert.equal(fake.sent.length, 0);
  assert.deepEqual(sendsOf(b, id), []);
}

test('a send to a thread that no ledger on this host records is denied by the check thread', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const request = requested(a, b, { thread: 'thread-unknown' });
  const fake = fakeT3();

  const picked = pickUp(b, fake.t3);

  assert.ok(Array.isArray(picked) && picked.length === 1 && 'wrote' in picked[0] && picked[0].wrote === 'denied', JSON.stringify(picked));
  deniedWith(bare, b, fake, request.id, 'thread');
});

test('a send to a task\'s thread, or to the parent\'s thread its started by names, is delivered', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const toChild = requested(a, b);
  const toParent = requested(a, b, { thread: PARENT_THREAD, task: CHILD, messageId: 'wake-1' });
  const fake = fakeT3();

  pickUp(b, fake.t3);

  assert.deepEqual(fake.sent.map(({ thread }) => thread).sort(), [CHILD_THREAD, PARENT_THREAD].sort());
  assert.equal(resultOn(bare, toChild.id)?.state, 'sent');
  assert.equal(resultOn(bare, toParent.id)?.state, 'sent');
});

// LLP 0004 "Parent signal": a task vouches for its parent's thread only by its parent signal.

/** A writes the backlog task `slug` of APP_KEY with `startedBy`, and `parent` as its parent line when given. */
function startedTask(a: Side, slug: string, startedBy: string, parent?: string): MailboxTask {
  within(a, ({ store }) => store.backlog.write(APP_KEY, slug, located(ledgerText({ slug, ...(parent === undefined ? {} : { parent }) }), { 'started by': startedBy })));
  sync(a);
  return { repo: APP_KEY, slug };
}

test('a send to a thread that only the started by of a task with no parent line names is denied by the check thread', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const orphan = startedTask(a, 'orphan', 'thread-orphan@env-a');
  const request = requested(a, b, { thread: 'thread-orphan', task: orphan, messageId: 'wake-1' });
  const fake = fakeT3();

  pickUp(b, fake.t3);

  deniedWith(bare, b, fake, request.id, 'thread');
});

test('a send to a thread that only a new-form started by names, naming a parent of another slug, is denied by the check thread', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const stray = startedTask(a, 'stray', `${APP_KEY}/umbrella thread-stray@env-a`, PARENT.slug);
  const request = requested(a, b, { thread: 'thread-stray', task: stray, messageId: 'wake-1' });
  const fake = fakeT3();

  pickUp(b, fake.t3);

  deniedWith(bare, b, fake, request.id, 'thread');
});

test('a send to a thread that only a new-form started by names, naming the parent\'s slug in another repo this host knows, is denied by the check thread', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const elsewhere = 'github.com/me/elsewhere';
  within(a, ({ store }) => store.backlog.write(elsewhere, PARENT.slug, ledgerText({ slug: PARENT.slug })));
  const stray = startedTask(a, 'stray', `${elsewhere}/${PARENT.slug} thread-stray@env-a`, PARENT.slug);
  const request = requested(a, b, { thread: 'thread-stray', task: stray, messageId: 'wake-1' });
  const fake = fakeT3();

  pickUp(b, fake.t3);

  deniedWith(bare, b, fake, request.id, 'thread');
});

test('a send to the parent\'s thread that a new-form started by names is delivered', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const child = startedTask(a, 'signalled', `${APP_KEY}/${PARENT.slug} thread-new@env-a`, PARENT.slug);
  const request = requested(a, b, { thread: 'thread-new', task: child, messageId: 'wake-1' });
  const fake = fakeT3();

  pickUp(b, fake.t3);

  assert.deepEqual(fake.sent.map(({ thread }) => thread), ['thread-new']);
  assert.equal(resultOn(bare, request.id)?.state, 'sent');
});

test('a new-form started by whose parent line names a main that is itself a repo key this host knows counts only when it names that key', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  // A repo with no remote has its main checkout's path as its key.
  const plain = '/work/plain';
  within(a, ({ store }) => store.backlog.write(plain, 'plain-parent', ledgerText({ slug: 'plain-parent' })));
  const stray = startedTask(a, 'stray', `${APP_KEY}/plain-parent thread-stray@env-a`, `plain-parent @ ${plain}`);
  const child = startedTask(a, 'signalled', `${plain}/plain-parent thread-plain@env-a`, `plain-parent @ ${plain}`);
  const fake = fakeT3();

  const toStray = requested(a, b, { thread: 'thread-stray', task: stray, messageId: 'wake-1' });
  pickUp(b, fake.t3);
  deniedWith(bare, b, fake, toStray.id, 'thread');

  const toChild = requested(a, b, { thread: 'thread-plain', task: child, messageId: 'wake-2' });
  pickUp(b, fake.t3);
  assert.deepEqual(fake.sent.map(({ thread }) => thread), ['thread-plain']);
  assert.equal(resultOn(bare, toChild.id)?.state, 'sent');
});

test('a relayed answer from the host that owns the parent\'s record, naming the parent and its child, is delivered', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const request = requested(a, b, { relay: { parent: PARENT, child: CHILD } });
  const fake = fakeT3();

  pickUp(b, fake.t3);

  assert.equal(fake.sent.length, 1);
  assert.equal(resultOn(bare, request.id)?.state, 'sent');
});

test('a relayed answer that is not in the folder of the host that owns the parent\'s record is denied by the check relay', async (t) => {
  const { bare, b } = await twoHosts(t);
  const request = forged(b, b, { relay: { parent: PARENT, child: CHILD } });
  const fake = fakeT3();

  pickUp(b, fake.t3);

  deniedWith(bare, b, fake, request.id, 'relay');
});

test('a relayed answer that does not name the parent and its child is denied by the check relay', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const stranger: MailboxTask = { repo: APP_KEY, slug: 'stranger' };
  within(a, ({ store }) => store.backlog.write(APP_KEY, stranger.slug, ledgerText({ slug: stranger.slug })));
  sync(a);
  const relays = [
    { parent: PARENT, child: stranger },
    { parent: CHILD, child: PARENT },
    { parent: PARENT, child: { repo: APP_KEY, slug: 'no-such-task' } },
    { parent: { repo: 'github.com/me/elsewhere', slug: PARENT.slug }, child: CHILD },
  ];
  const fake = fakeT3();
  for (const [n, relay] of relays.entries()) {
    const request = requested(a, b, { relay, messageId: `msg-${n}` });

    pickUp(b, fake.t3);

    deniedWith(bare, b, fake, request.id, 'relay');
  }
});

test('a relayed answer whose parent is a task of the parent\'s slug in another repo is denied by the check relay', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const namesake: MailboxTask = { repo: 'github.com/me/elsewhere', slug: PARENT.slug };
  within(a, ({ store }) => store.active.write(namesake.repo, namesake.slug, located(ledgerText({ slug: namesake.slug }), { host: 'host-a' })));
  sync(a);
  const request = requested(a, b, { relay: { parent: namesake, child: CHILD } });
  const fake = fakeT3();

  pickUp(b, fake.t3);

  deniedWith(bare, b, fake, request.id, 'relay');
});

test('a relayed answer to a child whose parent line names a main counts only for the parent at that main', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const parent: MailboxTask = { repo: 'github.com/me/elsewhere', slug: 'far-parent' };
  const namesake: MailboxTask = { repo: 'github.com/me/third', slug: parent.slug };
  const child: MailboxTask = { repo: APP_KEY, slug: 'far-child' };
  within(a, ({ store }) => {
    store.active.write(parent.repo, parent.slug, located(ledgerText({ slug: parent.slug, main: '/work/elsewhere', children: [`- ${child.slug}`] }), { host: 'host-a' }));
    store.active.write(namesake.repo, namesake.slug, located(ledgerText({ slug: namesake.slug, main: '/work/third' }), { host: 'host-a' }));
    store.backlog.write(child.repo, child.slug, located(ledgerText({ slug: child.slug, parent: `${parent.slug} @ /work/elsewhere` }), { thread: 'thread-far' }));
  });
  sync(a);
  const fake = fakeT3();

  const fromNamesake = requested(a, b, { thread: 'thread-far', task: namesake, relay: { parent: namesake, child } });
  pickUp(b, fake.t3);
  deniedWith(bare, b, fake, fromNamesake.id, 'relay');

  const fromParent = requested(a, b, { thread: 'thread-far', task: parent, relay: { parent, child } });
  pickUp(b, fake.t3);
  assert.deepEqual(fake.sent.map(({ thread }) => thread), ['thread-far']);
  assert.equal(resultOn(bare, fromParent.id)?.state, 'sent');
});

test('a relayed answer to a thread other than the child\'s is denied by the check relay', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const request = requested(a, b, { thread: PARENT_THREAD, relay: { parent: PARENT, child: CHILD } });
  const fake = fakeT3();

  pickUp(b, fake.t3);

  deniedWith(bare, b, fake, request.id, 'relay');
});

test('a send to a thread that only an archived task\'s started by names is delivered', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const retired: MailboxTask = { repo: APP_KEY, slug: 'retired-child' };
  within(a, ({ store }) => store.archive.write(APP_KEY, `2026-12-01-${retired.slug}`, located(ledgerText({ slug: retired.slug, parent: PARENT.slug }), { 'started by': 'thread-old@env-a' })));
  sync(a);
  const request = requested(a, b, { thread: 'thread-old', task: retired, messageId: 'wake-1' });
  const fake = fakeT3();

  pickUp(b, fake.t3);

  assert.deepEqual(fake.sent.map(({ thread }) => thread), ['thread-old']);
  assert.equal(resultOn(bare, request.id)?.state, 'sent');
});

test('a sending claim with no attempt in the log, as a forger could push it, leads to no send', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const request = requested(a, b);
  assert.equal(within(b, (context) => claim(context, { version: 1, id: request.id, kind: 'send', host: 'host-b', at: T0, state: 'sending', attempt: 1 })).kind, 'claimed');
  const fake = fakeT3();

  pickUp(b, fake.t3);
  deliver(b, request, fake.t3);

  assert.equal(fake.sent.length, 0);
  assert.equal(resultOn(bare, request.id)?.state, 'unknown');
});

test('a failed attempt on the remote that this machine\'s log does not count leads to no send and no attempt', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const request = requested(a, b);
  const failed: MailboxResult = { version: 1, id: request.id, kind: 'send', host: 'host-b', at: T0, state: 'failed', attempt: 1, error: REFUSED };
  assert.equal(within(b, (context) => pushResult(context, failed, 'none')).kind, 'pushed');
  const fake = fakeT3();

  const delivered = deliver(b, request, fake.t3);

  assert.equal(delivered.kind, 'not-delivered', JSON.stringify(delivered));
  assert.match((delivered as { reason: string }).reason, /failed attempt 1, but 0 attempts/);
  assert.equal(fake.sent.length, 0);
  assert.deepEqual(sendsOf(b, request.id), []);
  assert.deepEqual(resultOn(bare, request.id), failed);
});

// ------------------------------------------------------------------------------------------------ the requester

test('requestSend to another host writes the request and sends nothing here', async (t) => {
  const { bare, a } = await twoHosts(t);
  const sent = within({ ...a, env: { ...a.env, T3CODE_THREAD_ID: 'thread-a' } }, (context) => requestSend(context, relayed(), { t3: noT3 }));

  assert.equal(sent.kind, 'requested', JSON.stringify(sent));
  const request = (sent as { request: SendRequest }).request;
  const id = sendRequestId(PARENT, CHILD_THREAD, 'msg-1');
  assert.deepEqual(request, {
    version: 1,
    kind: 'send',
    id,
    from: { host: 'host-a', thread: 'thread-a' },
    to: 'host-b',
    at: T0,
    deadline: new Date(Date.parse(T0) + 60 * MINUTE).toISOString(),
    thread: CHILD_THREAD,
    message: MESSAGE,
    task: PARENT,
    messageId: 'msg-1',
    relay: { parent: PARENT, child: CHILD },
  });
  assert.ok(remoteFiles(bare).includes(`requests/host-a/${id}.json`));
  assert.equal(resultOn(bare, id), undefined);
  assert.deepEqual(sendsOf(a, id), [], 'the requester logs no send attempt');
});

test('requestSend to another host is refused, and writes nothing, when this host has no mailbox field', async (t) => {
  const { bare, a } = await twoHosts(t);
  within(a, ({ store }) => store.hosts.write({ host: 'host-a', claims: [], repos: {}, writtenAt: T0 }));
  sync(a);

  const sent = within(a, (context) => requestSend(context, input(), { t3: noT3 }));

  assert.equal(sent.kind, 'refused', JSON.stringify(sent));
  assert.match((sent as { reason: string }).reason, /host-a has no mailbox/);
  assert.ok(!remoteFiles(bare).some((file) => file.startsWith('requests/')));
});

test('requestSend to a target with no mailbox field is refused, and writes nothing', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  within(b, ({ store }) => store.hosts.write({ host: 'host-b', claims: [], repos: {}, writtenAt: T0 }));
  sync(b);
  sync(a);

  const sent = within(a, (context) => requestSend(context, input(), { t3: noT3 }));

  assert.equal(sent.kind, 'refused', JSON.stringify(sent));
  assert.match((sent as { reason: string }).reason, /host-b has no mailbox/);
  assert.ok(!remoteFiles(bare).some((file) => file.startsWith('requests/')));
});

test('a retry of the same message reuses its request and rewrites nothing', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const first = requested(a, b);
  const tip = remoteHead(bare);
  a.clock.advance(MINUTE);

  const retry = within(a, (context) => requestSend(context, input({ message: 'Another text for the same message id.' }), { t3: noT3 }));

  assert.deepEqual(retry, { kind: 'requested', request: first });
  assert.equal(remoteHead(bare), tip, 'nothing was pushed');
});

test('a retry of a message this host delivered at once sends nothing more and gives the outcome its log holds', async (t) => {
  const { bare, b } = await twoHosts(t);
  ownsParent(b);
  const fake = fakeT3();
  const first = within(b, (context) => requestSend(context, relayed(), { t3: fake.t3 }));
  const tip = remoteHead(bare);

  const retry = within(b, (context) => requestSend(context, relayed(), { t3: fake.t3 }));

  assert.deepEqual(retry, { kind: 'tried', request: (first as { request: SendRequest }).request, outcome: { state: 'sent', delivery: 'queued' } });
  assert.equal(fake.sent.length, 1);
  assert.equal(remoteHead(bare), tip);
});

test('a retry of a message whose attempt at once failed makes no attempt: another is serve\'s, and the retry gives the failed outcome', async (t) => {
  const { bare, b } = await twoHosts(t);
  const fake = fakeT3();
  fake.state.outcomes.push(refusedByT3);
  const first = within(b, (context) => requestSend(context, input(), { t3: fake.t3 }));
  assert.equal(first.kind === 'here' ? first.outcome.kind : first.kind, 'failed', JSON.stringify(first));
  const { request } = first as { request: SendRequest };

  const retry = within(b, (context) => requestSend(context, input(), { t3: fake.t3 }));

  assert.deepEqual(retry, { kind: 'tried', request, outcome: { state: 'failed', error: REFUSED } });
  assert.equal(fake.sent.length, 1);
  assert.equal(sendsOf(b, request.id).length, 1);
  assert.deepEqual([resultOn(bare, request.id)?.state, resultOn(bare, request.id)?.attempt], ['failed', 1]);
});

test('requestSend delivers no request at its own path that names another host as its writer', async (t) => {
  const { b } = await twoHosts(t);
  const id = sendRequestId(PARENT, CHILD_THREAD, 'msg-1');
  const planted: SendRequest = {
    version: 1,
    kind: 'send',
    id,
    from: { host: 'host-a', thread: null },
    to: 'host-b',
    at: T0,
    deadline: new Date(Date.parse(T0) + 60 * MINUTE).toISOString(),
    thread: CHILD_THREAD,
    message: 'A text that host-b never wrote.',
    task: PARENT,
    messageId: 'msg-1',
  };
  const other = plainClone(b.m);
  mkdirSync(path.join(other, 'requests', 'host-b'), { recursive: true });
  writeFileSync(path.join(other, 'requests', 'host-b', `${id}.json`), requestJson(planted));
  pushFrom(b.m, other, 'Plant a request of host-a in the folder of host-b');
  const fake = fakeT3();

  const sent = within(b, (context) => requestSend(context, input(), { t3: fake.t3 }));

  assert.equal(sent.kind, 'refused', JSON.stringify(sent));
  assert.match((sent as { reason: string }).reason, /names host-a/);
  assert.equal(fake.sent.length, 0);
  assert.deepEqual(sendsOf(b, id), []);
});

// ------------------------------------------------------------------------------------------------ writers switch

test('with the writers switch off, requestSend, deliverSend and the send pickup write nothing and send nothing', async (t) => {
  const { bare, a, b } = await twoHosts(t, { targetWriters: false });
  const request = forged(a, b);
  const fake = fakeT3();
  const tip = remoteHead(bare);

  assert.deepEqual(within(b, (context) => requestSend(context, relayed(), { t3: fake.t3 })), { kind: 'off', cause: 'setting' });
  assert.deepEqual(deliver(b, request, fake.t3), { kind: 'off', cause: 'setting' });
  assert.deepEqual(pickUp(b, fake.t3), { kind: 'off', cause: 'setting' });

  assert.equal(fake.sent.length, 0);
  assert.equal(remoteHead(bare), tip);
  assert.equal(existsSync(launchLogFile(b.h, request.id)), false, 'nothing is logged');
  assert.equal(existsSync(launchLogFile(b.h, sendRequestId(PARENT, CHILD_THREAD, 'msg-1'))), false);
});

// -------------------------------------------------------------------------------------------------------- tidying

test('a send tidied days after its request is gone keeps its log, so a retry of the same message is not delivered again', async (t) => {
  const { bare, b } = await twoHosts(t);
  const fake = fakeT3();
  const fields = input({ to: 'host-b' });
  assert.equal(within(b, (context) => requestSend(context, fields, { t3: fake.t3 })).kind, 'here');
  const id = sendRequestId(fields.task, fields.thread, fields.messageId);
  // As the requester's own removal of its request, a later step, will make it.
  const other = plainClone(b.m);
  rmSync(path.join(other, `requests/host-b/${id}.json`));
  pushFrom(b.m, other, 'the requester removes its request');
  sync(b);
  b.clock.advance(8 * 24 * 60 * MINUTE);

  within(b, (context) => tidyMailbox(context, b.clock.now()));

  assert.equal(resultOn(bare, id), undefined, 'the result is removed with its request gone');
  assert.ok(existsSync(launchLogFile(b.h, id)), 'the log of a send that reached t3 is kept');
  const again = within(b, (context) => requestSend(context, fields, { t3: fake.t3 }));
  assert.notEqual(again.kind, 'here', JSON.stringify(again));
  assert.equal(fake.sent.length, 1);
});

// ---------------------------------------------------------------------------------------------- the request it serves

/** The requester removes `file` on the remote, as its own removal of its request, a later step, will make it. */
function removedOnRemote(a: Side, file: string): void {
  const other = plainClone(a.m, `remover-${path.basename(file, '.json')}`);
  rmSync(path.join(other, file));
  pushFrom(a.m, other, 'the requester removes its request');
}

/**
 * Another writer pushes `request` again, byte for byte, in its requester's folder, as a stale clone of the requester
 * could: the requester itself never pushes again a request it logged as landed (LLP 0004 "Deadlines and reports").
 */
function putBackOnRemote(side: Side, request: SendRequest): void {
  const file = `requests/${request.from.host}/${request.id}.json`;
  const other = plainClone(side.m, `restorer-${request.id}-${side.clock.now().getTime()}`);
  mkdirSync(path.dirname(path.join(other, file)), { recursive: true });
  writeFileSync(path.join(other, file), requestJson(request));
  pushFrom(side.m, other, 'another writer pushes the request again');
}

const inClone = (side: Side, file: string): boolean => existsSync(path.join(side.h, '.claude/ledger-data', file));

const DAY = 24 * 60 * MINUTE;

/** B's ledger of the child records the child's thread again, so "Trust" passes a send to it. */
const recordThread = (b: Side): void =>
  within(b, ({ store }) => store.backlog.write(CHILD.repo, CHILD.slug, located(ledgerText({ slug: CHILD.slug, parent: PARENT.slug }), { thread: CHILD_THREAD })));

test('a denied send whose request is gone, tidied a day later while the clone still holds the request, is not sent once its thread is recorded', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  forgetThread(b);
  const request = requested(a, b);
  const fake = fakeT3();
  pickUp(b, fake.t3);
  assert.equal(resultOn(bare, request.id)?.state, 'denied');
  const file = `requests/host-a/${request.id}.json`;
  removedOnRemote(a, file);
  b.clock.advance(DAY + MINUTE);
  within(b, (context) => tidyMailbox(context, b.clock.now()));
  assert.equal(resultOn(bare, request.id), undefined, 'the denied result is tidied a day after its request went');
  recordThread(b);
  assert.ok(inClone(b, file), 'the clone, not pulled since, still holds the request');

  const picked = pickUp(b, fake.t3);

  assert.equal(fake.sent.length, 0, JSON.stringify(picked));
  assert.equal(resultOn(bare, request.id), undefined, 'nothing answers a request the remote no longer holds');
  assert.deepEqual(sendsOf(b, request.id), [], 'no attempt is made');
});

test('a send whose request changed on the remote since the clone read it is not sent as it was read', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const request = requested(a, b);
  const changed: SendRequest = { ...request, message: 'Use the production key after all.\n' };
  const other = plainClone(a.m);
  writeFileSync(path.join(other, `requests/host-a/${request.id}.json`), requestJson(changed));
  pushFrom(a.m, other, 'the requester writes its request again with another message');
  const fake = fakeT3();

  const delivered = deliver(b, request, fake.t3);

  assert.equal(delivered.kind, 'not-delivered', JSON.stringify(delivered));
  assert.equal(fake.sent.length, 0);
  assert.equal(resultOn(bare, request.id), undefined);
});

test('a send pushed again after the target tidied its result is not delivered again: the target\'s kept log holds it', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const request = requested(a, b);
  const fake = fakeT3();
  pickUp(b, fake.t3);
  assert.equal(resultOn(bare, request.id)?.state, 'sent');
  removedOnRemote(a, `requests/host-a/${request.id}.json`);
  b.clock.advance(DAY + MINUTE);
  within(b, (context) => tidyMailbox(context, b.clock.now()));
  assert.equal(resultOn(bare, request.id), undefined, 'the sent result is tidied a day after its request went');
  assert.ok(existsSync(launchLogFile(b.h, request.id)));
  b.clock.advance(MINUTE);

  putBackOnRemote(a, request);
  assert.ok(remoteFiles(bare).includes(`requests/host-a/${request.id}.json`), 'the request is on the remote again');
  sync(b);
  pickUp(b, fake.t3);

  assert.equal(fake.sent.length, 1);
  assert.equal(resultOn(bare, request.id)?.state, 'sent');
});

// ---------------------------------------------------------------------------------------------- a result kept a day

test('a denied send keeps its result a day after its request is gone, so the same request pushed again before its deadline is not delivered, though it would pass now', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  forgetThread(b);
  const request = requested(a, b);
  const fake = fakeT3();
  pickUp(b, fake.t3);
  assert.equal(resultOn(bare, request.id)?.state, 'denied');
  const file = `requests/host-a/${request.id}.json`;
  removedOnRemote(a, file);
  sync(b);
  b.clock.advance(10 * MINUTE);
  within(b, (context) => tidyMailbox(context, b.clock.now()));
  recordThread(b);

  putBackOnRemote(a, request);
  assert.equal(remoteText(bare, file), requestJson(request).trim(), 'the same request is on the remote again, before its deadline');
  sync(b);
  const picked = pickUp(b, fake.t3);

  assert.deepEqual(fake.sent, [], JSON.stringify(picked));
  assert.equal(resultOn(bare, request.id)?.state, 'denied');
});

test('a denied send tidied a day after its request went is past its deadline when the same request is pushed again: it expires, and is never delivered', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  forgetThread(b);
  const request = requested(a, b);
  const fake = fakeT3();
  pickUp(b, fake.t3);
  removedOnRemote(a, `requests/host-a/${request.id}.json`);
  sync(b);
  b.clock.advance(DAY + MINUTE);
  within(b, (context) => tidyMailbox(context, b.clock.now()));
  assert.equal(resultOn(bare, request.id), undefined, 'the denied result is tidied a day after its request went');
  recordThread(b);

  putBackOnRemote(a, request);
  sync(b);
  const picked = pickUp(b, fake.t3);

  assert.deepEqual(fake.sent, [], JSON.stringify(picked));
  assert.equal(resultOn(bare, request.id)?.state, 'expired');
});

// ---------------------------------------------------------------------------------------- a send to this host, again

test('a send this host made to itself, delivered and its result tidied, is never delivered again when its message id is sent again', async (t) => {
  const { bare, b } = await twoHosts(t);
  const fake = fakeT3();
  const fields = input({ to: 'host-b' });
  const first = within(b, (context) => requestSend(context, fields, { t3: fake.t3 }));
  assert.ok(first.kind === 'here', JSON.stringify(first));
  assert.equal(fake.sent.length, 1);
  const id = sendRequestId(fields.task, fields.thread, fields.messageId);
  removedOnRemote(b, `requests/host-b/${id}.json`);
  sync(b);
  b.clock.advance(DAY + MINUTE);
  within(b, (context) => tidyMailbox(context, b.clock.now()));
  assert.equal(resultOn(bare, id), undefined, 'the result is tidied a day after its request went');
  putBackOnRemote(b, first.request);

  for (const message of [MESSAGE, 'The same message id, in other words.\n']) {
    const again = within(b, (context) => requestSend(context, { ...fields, message }, { t3: fake.t3 }));
    assert.equal(again.kind, 'tried', JSON.stringify(again));
    sync(b);
    pickUp(b, fake.t3);
    b.clock.advance(MINUTE);
    pickUp(b, fake.t3);
  }

  assert.equal(fake.sent.length, 1);
  assert.equal(resultOn(bare, id)?.state, 'sent');
});

// ---------------------------------------------------------------------------------------------- a withdrawn request

test('a send that Trust refuses, or that is too late, gets no result once the remote no longer holds its request', async (t) => {
  for (const why of ['refused', 'too late']) {
    await t.test(why, async (t) => {
      const { bare, a, b } = await twoHosts(t);
      if (why === 'refused') forgetThread(b);
      const request = requested(a, b);
      removedOnRemote(a, `requests/host-a/${request.id}.json`);
      if (why === 'too late') b.clock.advance(59 * MINUTE);
      const fake = fakeT3();

      const picked = pickUp(b, fake.t3);

      assert.equal(resultOn(bare, request.id), undefined, JSON.stringify(picked));
      assert.equal(fake.sent.length, 0);
    });
  }
});
