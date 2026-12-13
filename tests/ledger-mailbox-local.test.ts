import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { Failure } from '../tools/ledger/failure.js';
import { launchLogFile, localMailboxFolder, withLaunchLog, type LaunchLog } from '../tools/ledger/mailbox-local.js';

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

/** Another process that holds the lock of `id` until `release` is called. */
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
