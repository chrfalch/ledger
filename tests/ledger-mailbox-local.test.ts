import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs, { appendFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { Failure } from '../tools/ledger/failure.js';
import { launchLogFile, localMailboxFolder, messageSha256, sendSummary, withLaunchLog, type LaunchHistory, type LaunchLog, type SendSummary } from '../tools/ledger/mailbox-local.js';

const T1 = '2026-12-12T10:00:00.000Z';
const T2 = '2026-12-12T10:03:00.000Z';
const MODULE = path.resolve(import.meta.dirname, '../tools/ledger/mailbox-local.ts');

function home(t: TestContext): string {
  const folder = mkdtempSync(path.join(tmpdir(), 'ledger-mailbox-local-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
}

function logged<T>(h: string, id: string, work: (log: LaunchLog) => T): T {
  const result = withLaunchLog(h, id, work);
  assert.notEqual(result, 'busy');
  return (result as { value: T }).value;
}

const lines = (h: string, id: string): Record<string, unknown>[] =>
  readFileSync(launchLogFile(h, id), 'utf8').split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as Record<string, unknown>);

/**
 * Another process that holds the lock of `id` until `release` is called, or, with `forMs`, until that long passed: a
 * withLaunchLog that waits blocks this process, so no timer here could release it.
 */
async function heldElsewhere(h: string, id: string, { forMs }: { forMs?: number } = {}): Promise<{ release: () => Promise<void> }> {
  const hold = forMs === undefined ? 'readFileSync(0)' : `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${forMs})`;
  const script = `import { withLaunchLog } from ${JSON.stringify(MODULE)};
import { readFileSync } from 'node:fs';
withLaunchLog(${JSON.stringify(h)}, ${JSON.stringify(id)}, () => { process.stdout.write('held\\n'); ${hold}; });`;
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

test('the local mailbox folder is ~/.claude/ledger-mailbox', () => {
  assert.equal(localMailboxFolder('/Users/me'), '/Users/me/.claude/ledger-mailbox');
  assert.equal(path.dirname(launchLogFile('/Users/me', 'R-1')), '/Users/me/.claude/ledger-mailbox');
});

test('a lock another process holds keeps the same id out, and no other id', async (t) => {
  const h = home(t);
  const holder = await heldElsewhere(h, 'R-1');
  try {
    assert.equal(withLaunchLog(h, 'R-1', () => 'ran'), 'busy');
    assert.deepEqual(withLaunchLog(h, 'R-2', () => 'ran'), { value: 'ran' });
  } finally {
    await holder.release();
  }
  assert.deepEqual(withLaunchLog(h, 'R-1', () => 'ran'), { value: 'ran' });
});

test('a wait for a lock another process holds past it gives busy, and the work never runs', async (t) => {
  const h = home(t);
  const holder = await heldElsewhere(h, 'R-1');
  let ran = false;
  try {
    const began = Date.now();
    assert.equal(withLaunchLog(h, 'R-1', () => (ran = true), { waitMs: 300 }), 'busy');
    assert.ok(Date.now() - began >= 300, 'it waited out waitMs');
  } finally {
    await holder.release();
  }
  assert.equal(ran, false);
});

test('a wait for a lock another process releases within it runs the work and gives its value', async (t) => {
  const h = home(t);
  const holder = await heldElsewhere(h, 'R-1', { forMs: 500 });
  try {
    assert.equal(withLaunchLog(h, 'R-1', () => 'ran'), 'busy', 'the holder still holds the lock as the wait begins');
    assert.deepEqual(withLaunchLog(h, 'R-1', () => 'ran', { waitMs: 10_000 }), { value: 'ran' });
  } finally {
    await holder.release();
  }
});

test('a launch nested in one that holds the id in this process goes on', (t) => {
  const h = home(t);
  assert.deepEqual(
    withLaunchLog(h, 'R-1', () => withLaunchLog(h, 'R-1', () => 'inner')),
    { value: { value: 'inner' } },
  );
  assert.deepEqual(withLaunchLog(h, 'R-1', () => 'after'), { value: 'after' }, 'the outer release lets go of the lock');
});

test('an id that is not a mailbox id is refused, and nothing is written', (t) => {
  const h = home(t);
  for (const id of ['', '../escape', '.hidden', '-option', '_under', 'a/b', 'a b', '..']) {
    assert.throws(() => withLaunchLog(h, id, () => 'ran'), Failure, id);
  }
  assert.equal(existsSync(localMailboxFolder(h)), false);
  assert.equal(existsSync(path.join(h, 'escape.lock')), false);
});

test('the log reads back its path record, its attempts in order and the thread of each', (t) => {
  const h = home(t);
  logged(h, 'R-1', (log) => {
    log.recordPath('mailbox');
    log.recordAttempt(T1);
    log.recordThread(T1, 'thread-1');
    log.recordAttempt(T2);
  });
  assert.deepEqual(logged(h, 'R-1', (log) => log.read()), { path: 'mailbox', attempts: [{ attempt: T1, thread: 'thread-1' }, { attempt: T2 }] });
  const written = lines(h, 'R-1');
  assert.deepEqual(written.map(({ at, ...entry }) => entry), [{ path: 'mailbox' }, { attempt: T1 }, { attempt: T1, thread: 'thread-1' }, { attempt: T2 }]);
  assert.ok(written.every(({ at }) => typeof at === 'string' && Number.isFinite(Date.parse(at))), 'each entry says when it was written');
  assert.deepEqual(logged(h, 'R-2', (log) => log.read()), { attempts: [] }, 'an id never logged has an empty log');
});

test('a torn last line is a write cut short by a crash: it is ignored, and the next entry replaces it', (t) => {
  const h = home(t);
  logged(h, 'R-1', (log) => log.recordAttempt(T1));
  appendFileSync(launchLogFile(h, 'R-1'), '{"attempt":"2026-12-12T10:0');
  assert.deepEqual(logged(h, 'R-1', (log) => log.read()), { attempts: [{ attempt: T1 }] });

  logged(h, 'R-1', (log) => log.recordThread(T1, 'thread-1'));
  assert.deepEqual(logged(h, 'R-1', (log) => log.read()), { attempts: [{ attempt: T1, thread: 'thread-1' }] });
  assert.equal(lines(h, 'R-1').length, 2);
});

test('a torn line in the middle of the log is an error', (t) => {
  const h = home(t);
  logged(h, 'R-1', (log) => log.recordAttempt(T1));
  appendFileSync(launchLogFile(h, 'R-1'), `{"attempt":"2026-12\n${JSON.stringify({ attempt: T2, at: T2 })}\n`);
  assert.throws(() => withLaunchLog(h, 'R-1', (log) => log.read()), (error: unknown) => error instanceof Failure && /line 2/i.test(error.message));
  assert.throws(() => withLaunchLog(h, 'R-1', (log) => log.recordAttempt(T2)), Failure, 'nothing is appended to a log that cannot be read');
});

test('a line that is no log entry is an error', (t) => {
  const h = home(t);
  logged(h, 'R-1', () => undefined);
  writeFileSync(launchLogFile(h, 'R-1'), `${JSON.stringify({ attempt: 'yesterday', at: T1 })}\n${JSON.stringify({ attempt: T2, at: T2 })}\n`);
  assert.throws(() => withLaunchLog(h, 'R-1', (log) => log.read()), Failure);
});

test('the path record is written once: the same path again changes nothing, another is refused', (t) => {
  const h = home(t);
  logged(h, 'R-1', (log) => log.recordPath('mcp'));
  logged(h, 'R-1', (log) => log.recordPath('mcp'));
  assert.throws(() => withLaunchLog(h, 'R-1', (log) => log.recordPath('mailbox')), Failure);
  assert.equal(lines(h, 'R-1').length, 1);
  assert.deepEqual(logged(h, 'R-1', (log) => log.read()), { path: 'mcp', attempts: [] }, 'a path record alone is no attempt');
});

test('a thread is logged only for an attempt the log holds, and once', (t) => {
  const h = home(t);
  assert.throws(() => withLaunchLog(h, 'R-1', (log) => log.recordThread(T1, 'thread-1')), Failure);
  logged(h, 'R-1', (log) => log.recordAttempt(T1));
  logged(h, 'R-1', (log) => log.recordThread(T1, 'thread-1'));
  assert.throws(() => withLaunchLog(h, 'R-1', (log) => log.recordThread(T1, 'thread-2')), Failure);
  assert.deepEqual(logged(h, 'R-1', (log) => log.read()), { attempts: [{ attempt: T1, thread: 'thread-1' }] });
});

test('the logs and locks of ids sit side by side in the folder, and a lock is gone once released', (t) => {
  const h = home(t);
  logged(h, 'R-1', (log) => log.recordAttempt(T1));
  logged(h, 'R-1.log', (log) => log.recordAttempt(T2));
  assert.deepEqual(logged(h, 'R-1', (log) => log.read()), { attempts: [{ attempt: T1 }] });
  assert.deepEqual(readdirSync(localMailboxFolder(h)).sort(), [path.basename(launchLogFile(h, 'R-1')), path.basename(launchLogFile(h, 'R-1.log'))].sort());
});

test('an attempt known not launched is logged as dropped, and reads back so', (t) => {
  const h = home(t);
  logged(h, 'R-1', (log) => {
    log.recordAttempt(T1);
    log.recordDropped(T1);
    log.recordAttempt(T2);
  });
  assert.deepEqual(logged(h, 'R-1', (log) => log.read()), { attempts: [{ attempt: T1, dropped: true }, { attempt: T2 }] });
  assert.deepEqual(lines(h, 'R-1').map(({ at, ...entry }) => entry)[1], { attempt: T1, dropped: true });
});

test('a dropped attempt has no thread, and a dropped entry needs its attempt and comes once', (t) => {
  const h = home(t);
  assert.throws(() => withLaunchLog(h, 'R-1', (log) => log.recordDropped(T1)), Failure, 'no such attempt');
  logged(h, 'R-1', (log) => {
    log.recordAttempt(T1);
    log.recordDropped(T1);
  });
  assert.throws(() => withLaunchLog(h, 'R-1', (log) => log.recordThread(T1, 'thread-1')), Failure, 'a thread for a dropped attempt');
  assert.throws(() => withLaunchLog(h, 'R-1', (log) => log.recordDropped(T1)), Failure, 'dropped twice');
  logged(h, 'R-1', (log) => {
    log.recordAttempt(T2);
    log.recordThread(T2, 'thread-2');
  });
  assert.throws(() => withLaunchLog(h, 'R-1', (log) => log.recordDropped(T2)), Failure, 'dropped after its thread');
  assert.deepEqual(logged(h, 'R-1', (log) => log.read()), { attempts: [{ attempt: T1, dropped: true }, { attempt: T2, thread: 'thread-2' }] });
});

test('a log whose dropped entry names no attempt, or one with a thread, cannot be read', (t) => {
  const h = home(t);
  logged(h, 'R-1', () => undefined);
  const entries = (...entries: Record<string, unknown>[]): string => entries.map((entry) => `${JSON.stringify({ ...entry, at: T1 })}\n`).join('');
  writeFileSync(launchLogFile(h, 'R-1'), entries({ attempt: T1, dropped: true }));
  assert.throws(() => withLaunchLog(h, 'R-1', (log) => log.read()), Failure);
  writeFileSync(launchLogFile(h, 'R-1'), entries({ attempt: T1 }, { attempt: T1, thread: 'thread-1' }, { attempt: T1, dropped: true }));
  assert.throws(() => withLaunchLog(h, 'R-1', (log) => log.read()), Failure);
  writeFileSync(launchLogFile(h, 'R-1'), entries({ attempt: T1 }, { attempt: T1, dropped: true }, { attempt: T1, thread: 'thread-1' }));
  assert.throws(() => withLaunchLog(h, 'R-1', (log) => log.read()), Failure);
  writeFileSync(launchLogFile(h, 'R-1'), entries({ attempt: T1 }, { attempt: T1, dropped: false }));
  assert.throws(() => withLaunchLog(h, 'R-1', (log) => log.read()), Failure, 'dropped is only ever true');
});

test('the log refuses a write once its lock is released', (t) => {
  const h = home(t);
  const kept = logged(h, 'R-1', (log) => log);
  assert.throws(() => kept.recordAttempt(T1), Failure);
  assert.deepEqual(logged(h, 'R-1', (log) => log.read()), { attempts: [] });
});

test('a work that returns a promise is refused, as it would run on once the lock is released', async (t) => {
  const h = home(t);
  let late: (() => void) | undefined;
  assert.throws(() => withLaunchLog(h, 'R-1', async (log) => {
    late = () => log.recordAttempt(T1);
  }), Failure);
  assert.throws(() => late?.(), Failure, 'its log takes no write once the lock is released');
  assert.deepEqual(withLaunchLog(h, 'R-1', () => 'ran'), { value: 'ran' }, 'the lock is released');
});

test('a log that cannot be read says to check for the thread before it is removed', (t) => {
  const h = home(t);
  logged(h, 'R-1', () => undefined);
  writeFileSync(launchLogFile(h, 'R-1'), 'not json\n');
  assert.throws(() => withLaunchLog(h, 'R-1', (log) => log.read()), (error: unknown) => error instanceof Failure && /t3 thread list/.test(error.message) && /#start:R-1/.test(error.message));
});

test('a tried push of a request reads back, also in a later take of the lock', (t) => {
  const h = home(t);
  logged(h, 'R-1', (log) => {
    log.recordPath('mailbox');
    log.recordRequestPushTried();
    log.recordRequestPushTried();
    assert.deepEqual(log.read(), { path: 'mailbox', requestPushTried: true, attempts: [] });
  });

  assert.deepEqual(logged(h, 'R-1', (log) => log.read()), { path: 'mailbox', requestPushTried: true, attempts: [] });
  assert.deepEqual(lines(h, 'R-1').map(({ at: _at, ...entry }) => entry), [{ path: 'mailbox' }, { requestPush: 'tried' }, { requestPush: 'tried' }]);
});

test('a tried push of a request is refused for an id that does not go by the mailbox', (t) => {
  const h = home(t);
  assert.throws(() => logged(h, 'R-1', (log) => log.recordRequestPushTried()), (error) => error instanceof Failure && /goes by the mailbox/.test(error.message));
  assert.throws(
    () =>
      logged(h, 'R-2', (log) => {
        log.recordPath('mcp');
        log.recordRequestPushTried();
      }),
    (error) => error instanceof Failure && /goes by the mailbox/.test(error.message),
  );
  assert.deepEqual(logged(h, 'R-2', (log) => log.read()), { path: 'mcp', attempts: [] });
  assert.equal(existsSync(launchLogFile(h, 'R-1')), false);
});

// ------------------------------------------------------------------------------------------------------------ sends

const SEND_ID = 'send-0123456789abcdef0123';
const SHA = messageSha256(`Yes, ship it.\n#mailbox:${SEND_ID}`);
const [S1, S2, S3, S4, S5] = ['2026-12-12T11:00:00.000Z', '2026-12-12T11:01:00.000Z', '2026-12-12T11:02:00.000Z', '2026-12-12T11:03:00.000Z', '2026-12-12T11:04:00.000Z'];
const REFUSED_BY_T3 = 'No running T3 Code server uses it';

const sendLog = (h: string): LaunchHistory => logged(h, SEND_ID, (log) => log.read());

/** Logs attempts that each reached t3 and failed, from `begins`, and gives their numbers. */
const failedAttempts = (log: LaunchLog, ...begins: string[]): number[] =>
  begins.map((attempt) => {
    const number = log.recordSendAttempt(attempt, SHA);
    log.recordSending(attempt);
    log.recordSendOutcome(attempt, { state: 'failed', error: REFUSED_BY_T3 });
    return number;
  });

test('a send log reads back each attempt with its number and text hash, its sending mark and its outcome', (t) => {
  const h = home(t);
  logged(h, SEND_ID, (log) => {
    log.recordPath('mailbox');
    assert.deepEqual(failedAttempts(log, S1), [1]);
    assert.equal(log.recordSendAttempt(S2, SHA), 2);
    log.recordDropped(S2);
    assert.equal(log.recordSendAttempt(S3, SHA), 2, 'a dropped attempt does not use up its number');
    log.recordSending(S3);
    log.recordSendOutcome(S3, { state: 'sent', delivery: 'answered' });
  });

  assert.deepEqual(sendLog(h), {
    path: 'mailbox',
    attempts: [],
    sends: [
      { attempt: S1, number: 1, messageSha256: SHA, sending: true, outcome: { state: 'failed', error: REFUSED_BY_T3 } },
      { attempt: S2, number: 2, messageSha256: SHA, dropped: true },
      { attempt: S3, number: 2, messageSha256: SHA, sending: true, outcome: { state: 'sent', delivery: 'answered' } },
    ],
  });
  assert.deepEqual(lines(h, SEND_ID).map(({ at: _at, ...entry }) => entry), [
    { path: 'mailbox' },
    { attempt: S1, number: 1, messageSha256: SHA },
    { attempt: S1, sending: true },
    { attempt: S1, outcome: { state: 'failed', error: REFUSED_BY_T3 } },
    { attempt: S2, number: 2, messageSha256: SHA },
    { attempt: S2, dropped: true },
    { attempt: S3, number: 2, messageSha256: SHA },
    { attempt: S3, sending: true },
    { attempt: S3, outcome: { state: 'sent', delivery: 'answered' } },
  ]);
});

test('a sent outcome needs no delivery, and an unknown one reads back with its reason', (t) => {
  for (const outcome of [{ state: 'sent' }, { state: 'unknown', reason: 'the T3 Code server could not be reached' }] as const) {
    const h = home(t);
    logged(h, SEND_ID, (log) => {
      log.recordSendAttempt(S1, SHA);
      log.recordSending(S1);
      log.recordSendOutcome(S1, outcome);
    });
    assert.deepEqual(sendLog(h).sends, [{ attempt: S1, number: 1, messageSha256: SHA, sending: true, outcome }], outcome.state);
  }
});

/** Asserts that `write` is refused, with `reason` in its message, and that the log is as it was. */
function refused(h: string, write: (log: LaunchLog) => void, reason: RegExp): void {
  const text = (): string | undefined => (existsSync(launchLogFile(h, SEND_ID)) ? readFileSync(launchLogFile(h, SEND_ID), 'utf8') : undefined);
  const before = text();
  assert.throws(() => logged(h, SEND_ID, write), (error: unknown) => error instanceof Failure && reason.test(error.message), String(reason));
  assert.equal(text(), before, 'nothing was written');
}

test('an attempt holds one outcome, only once it is sending, and is dropped only before it is sending', (t) => {
  const h = home(t);
  refused(h, (log) => log.recordSending(S1), /no send attempt of/);
  refused(h, (log) => log.recordSendOutcome(S1, { state: 'sent' }), /no send attempt of/);
  logged(h, SEND_ID, (log) => log.recordSendAttempt(S1, SHA));
  refused(h, (log) => log.recordSendOutcome(S1, { state: 'failed', error: REFUSED_BY_T3 }), /never reached t3/);
  logged(h, SEND_ID, (log) => log.recordSending(S1));
  refused(h, (log) => log.recordSending(S1), /sending already/);
  refused(h, (log) => log.recordDropped(S1), /reached t3/);
  logged(h, SEND_ID, (log) => log.recordSendOutcome(S1, { state: 'failed', error: REFUSED_BY_T3 }));
  refused(h, (log) => log.recordSendOutcome(S1, { state: 'failed', error: REFUSED_BY_T3 }), /outcome failed already/);
  refused(h, (log) => log.recordSendOutcome(S1, { state: 'sent' }), /outcome failed already/);
  refused(h, (log) => log.recordSending(S1), /outcome failed already/);

  logged(h, SEND_ID, (log) => {
    log.recordSendAttempt(S2, SHA);
    log.recordDropped(S2);
  });
  refused(h, (log) => log.recordSending(S2), /was dropped/);
  refused(h, (log) => log.recordDropped(S2), /was dropped/);
  refused(h, (log) => log.recordSendAttempt(S2, SHA), /logged already/);
});

test('no attempt follows one that was sent, may have been delivered, or is not resolved; one follows a failed or dropped attempt', (t) => {
  const blocked: [string, (log: LaunchLog) => void, RegExp][] = [
    ['begun', () => undefined, /not resolved/],
    ['sending, as after a crash in t3 thread send', (log) => log.recordSending(S1), /may have been delivered/],
    ['sent', (log) => (log.recordSending(S1), log.recordSendOutcome(S1, { state: 'sent' })), /was sent/],
    ['unknown', (log) => (log.recordSending(S1), log.recordSendOutcome(S1, { state: 'unknown', reason: 'no reply' })), /may have been delivered/],
  ];
  for (const [what, after, reason] of blocked) {
    const h = home(t);
    logged(h, SEND_ID, (log) => {
      log.recordSendAttempt(S1, SHA);
      after(log);
    });
    refused(h, (log) => log.recordSendAttempt(S2, SHA), reason);
    assert.equal(sendLog(h).sends?.length, 1, what);
  }

  const h = home(t);
  logged(h, SEND_ID, (log) => {
    failedAttempts(log, S1);
    log.recordSendAttempt(S2, SHA);
    log.recordDropped(S2);
    assert.equal(log.recordSendAttempt(S3, SHA), 2);
  });
});

test('a send reaches t3 at most 3 times: dropped attempts do not count, and a 4th attempt is refused', (t) => {
  const h = home(t);
  logged(h, SEND_ID, (log) => {
    assert.deepEqual(failedAttempts(log, S1), [1]);
    log.recordSendAttempt(S2, SHA);
    log.recordDropped(S2);
    assert.deepEqual(failedAttempts(log, S3, S4), [2, 3]);
  });
  refused(h, (log) => log.recordSendAttempt(S5, SHA), /all 3 attempts/);
  assert.deepEqual(sendLog(h).sends?.map(({ number }) => number), [1, 2, 2, 3]);
});

test('a log holds a start or a send, never both', (t) => {
  const start = home(t);
  logged(start, SEND_ID, (log) => log.recordAttempt(T1, { root: '/Users/me/repos/app', messageSha256: SHA }));
  refused(start, (log) => log.recordSendAttempt(S1, SHA), /of a start/);
  refused(start, (log) => log.recordSending(T1), /of a start/);
  refused(start, (log) => log.recordSendOutcome(T1, { state: 'sent' }), /of a start/);

  const send = home(t);
  logged(send, SEND_ID, (log) => log.recordSendAttempt(S1, SHA));
  refused(send, (log) => log.recordAttempt(T1), /of a send/);
  refused(send, (log) => log.recordThread(S1, 'thread-1'), /of a send/);
  logged(send, SEND_ID, (log) => log.recordDropped(S1));
  assert.deepEqual(sendLog(send), { attempts: [], sends: [{ attempt: S1, number: 1, messageSha256: SHA, dropped: true }] });
});

test('a send log that breaks a rule, or holds an entry of no known shape, cannot be read', (t) => {
  const h = home(t);
  logged(h, SEND_ID, () => undefined);
  const entries = (...entries: Record<string, unknown>[]): string => entries.map((entry) => `${JSON.stringify({ ...entry, at: S1 })}\n`).join('');
  const begun = { attempt: S1, number: 1, messageSha256: SHA };
  const sending = { attempt: S1, sending: true };
  const bad: [string, string][] = [
    ['an attempt of number 2 first', entries({ ...begun, number: 2 })],
    ['an attempt of number 4', entries({ ...begun, number: 4 })],
    ['an attempt with no text hash', entries({ attempt: S1, number: 1 })],
    ['an attempt with a root', entries({ ...begun, root: '/Users/me/repos/app' })],
    ['sending that is not true', entries(begun, { attempt: S1, sending: 'yes' })],
    ['sending with a text hash', entries(begun, { ...sending, messageSha256: SHA })],
    ['sending and an outcome in one entry', entries(begun, { ...sending, outcome: { state: 'sent' } })],
    ['an outcome of no known state', entries(begun, sending, { attempt: S1, outcome: { state: 'delivered' } })],
    ['a delivery on a failed outcome', entries(begun, sending, { attempt: S1, outcome: { state: 'failed', error: 'x', delivery: 'answered' } })],
    ['a failed outcome with no error', entries(begun, sending, { attempt: S1, outcome: { state: 'failed' } })],
    ['an unknown outcome with no reason', entries(begun, sending, { attempt: S1, outcome: { state: 'unknown' } })],
    ['an outcome with a field it does not know', entries(begun, sending, { attempt: S1, outcome: { state: 'sent', thread: 'thread-1' } })],
    ['a thread for a send attempt', entries(begun, { attempt: S1, thread: 'thread-1' })],
    ['an outcome with no sending', entries(begun, { attempt: S1, outcome: { state: 'sent' } })],
  ];
  for (const [what, text] of bad) {
    writeFileSync(launchLogFile(h, SEND_ID), text);
    assert.throws(() => withLaunchLog(h, SEND_ID, (log) => log.read()), Failure, what);
  }
});

test('a send entry that the log could not read back is refused, so it never stops the id', (t) => {
  const h = home(t);
  refused(h, (log) => log.recordSendAttempt(S1, 'not a hash'), /not a log entry/);
  logged(h, SEND_ID, (log) => (log.recordSendAttempt(S1, SHA), log.recordSending(S1)));
  refused(h, (log) => log.recordSendOutcome(S1, { state: 'failed', error: '' }), /not a log entry/);
  refused(h, (log) => log.recordSendOutcome(S1, { state: 'sent', delivery: 'two words' }), /not a log entry/);
  assert.equal(sendSummary(sendLog(h)).last, 'sending');
});

test('a torn last line of a send log is ignored, and the next entry replaces it', (t) => {
  const h = home(t);
  logged(h, SEND_ID, (log) => log.recordSendAttempt(S1, SHA));
  appendFileSync(launchLogFile(h, SEND_ID), '{"attempt":"2026-12-12T11:00:00.000Z","send');
  assert.deepEqual(sendLog(h).sends, [{ attempt: S1, number: 1, messageSha256: SHA }]);
  logged(h, SEND_ID, (log) => log.recordSending(S1));
  assert.equal(lines(h, SEND_ID).length, 2);
});

test('the summary of a send log gives the attempts that reached t3 and the state of the last attempt', (t) => {
  const steps: [SendSummary, (log: LaunchLog) => void][] = [
    [{ reached: 0, last: 'none' }, () => undefined],
    [{ reached: 0, last: 'begun' }, (log) => log.recordSendAttempt(S1, SHA)],
    [{ reached: 0, last: 'dropped' }, (log) => log.recordDropped(S1)],
    [{ reached: 1, last: 'sending' }, (log) => (log.recordSendAttempt(S2, SHA), log.recordSending(S2))],
    [{ reached: 1, last: 'failed' }, (log) => log.recordSendOutcome(S2, { state: 'failed', error: REFUSED_BY_T3 })],
    [{ reached: 2, last: 'sent' }, (log) => (log.recordSendAttempt(S3, SHA), log.recordSending(S3), log.recordSendOutcome(S3, { state: 'sent' }))],
  ];
  const h = home(t);
  for (const [summary, step] of steps) assert.deepEqual(logged(h, SEND_ID, (log) => (step(log), sendSummary(log.read()))), summary, summary.last);

  const other = home(t);
  logged(other, SEND_ID, (log) => (log.recordSendAttempt(S1, SHA), log.recordSending(S1), log.recordSendOutcome(S1, { state: 'unknown', reason: 'no reply' })));
  assert.deepEqual(sendSummary(sendLog(other)), { reached: 1, last: 'unknown' });
  assert.deepEqual(sendSummary({ attempts: [{ attempt: T1 }] }), { reached: 0, last: 'none' }, 'a start log has no send attempts');
});

test('each send entry is on disk before its write returns', (t) => {
  const h = home(t);
  const file = launchLogFile(h, SEND_ID);
  const synced: string[] = [];
  const fsync = fs.fsyncSync;
  t.mock.method(fs, 'fsyncSync', (descriptor: number) => {
    fsync(descriptor);
    if (existsSync(file)) synced.push(readFileSync(file, 'utf8'));
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const lastSynced = (): Record<string, unknown> => {
    const { at: _at, ...entry } = JSON.parse((synced.at(-1) ?? '{}').trimEnd().split('\n').at(-1) ?? '{}') as Record<string, unknown>;
    return entry;
  };

  logged(h, SEND_ID, (log) => {
    log.recordSendAttempt(S1, SHA);
    assert.deepEqual(lastSynced(), { attempt: S1, number: 1, messageSha256: SHA });
    log.recordSending(S1);
    assert.deepEqual(lastSynced(), { attempt: S1, sending: true }, 'sending is flushed before t3 thread send may run');
    log.recordSendOutcome(S1, { state: 'unknown', reason: 'no reply' });
    assert.deepEqual(lastSynced(), { attempt: S1, outcome: { state: 'unknown', reason: 'no reply' } });
  });
});
