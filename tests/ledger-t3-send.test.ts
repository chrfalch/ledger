// LLP 0004 "Sends": a `t3 thread send` is `failed` only on an error that proves T3 delivered nothing, else `unknown`.
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { deliverMessage } from '../tools/ledger/t3-client.js';

const THREAD = 'thread-9';
const TEXT = 'Use the staging key.\n#mailbox:send-0123456789abcdef0123';

/** A t3 on the PATH that keeps its arguments and stdin, then prints `stdout` and `stderr` and exits with `status`, or stops as asked. */
function fakeT3(t: TestContext) {
  const folder = mkdtempSync(path.join(tmpdir(), 'ledger-t3-send-'));
  const bin = path.join(folder, 'fake-bin');
  const originalPath = process.env.PATH;
  t.after(() => {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    rmSync(folder, { recursive: true, force: true });
  });
  mkdirSync(bin);
  const executable = path.join(bin, 't3');
  writeFileSync(executable, `#!/bin/sh
folder="\${0%/*}/.."
printf '<%s>' "$@" >> "$folder/calls"
cat > "$folder/message"
if [ -f "$folder/sleep" ]; then exec sleep 2; fi
if [ -f "$folder/signal" ]; then kill -TERM $$; fi
if [ -f "$folder/stdout" ]; then cat "$folder/stdout"; fi
if [ -f "$folder/stderr" ]; then cat "$folder/stderr" >&2; fi
exit "$(cat "$folder/status" 2>/dev/null || echo 0)"
`);
  chmodSync(executable, 0o755);
  process.env.PATH = `${bin}:${originalPath ?? ''}`;
  const write = (name: string, text: string) => writeFileSync(path.join(folder, name), text);
  const read = (name: string) => readFileSync(path.join(folder, name), 'utf8');
  return {
    executable,
    read,
    /** t3 exits `status` with `stderr`. */
    exits: (status: number, stderr: string) => {
      write('status', String(status));
      write('stderr', stderr);
    },
    prints: (stdout: string) => write('stdout', stdout),
    sleeps: () => write('sleep', ''),
    signals: () => write('signal', ''),
  };
}

const sendResult = (delivery: unknown): string => JSON.stringify({ threadId: THREAD, messageId: 'message-1', runId: 'run-1', status: 'running', delivery });

test('a send runs t3 thread send with --json and the text on stdin, byte for byte', (t) => {
  const fake = fakeT3(t);
  fake.prints(sendResult('queued'));
  const text = 'First line\r\nSecond line, ünïcode ✓\n\n#mailbox:send-0123456789abcdef0123';

  deliverMessage(THREAD, text);

  assert.equal(fake.read('calls'), `<thread><send><--json><${THREAD}><->`);
  assert.equal(fake.read('message'), text);
});

test('a send that exits 0 is sent, with the delivery its JSON names', (t) => {
  const fake = fakeT3(t);
  for (const delivery of ['started', 'queued', 'steered', 'restarted']) {
    fake.prints(sendResult(delivery));
    assert.deepEqual(deliverMessage(THREAD, TEXT), { kind: 'sent', delivery });
  }
  // A thread that waits on exactly one question takes the send as its answer (apps/server/src/cli/thread.ts:1183 in pingdotgg/t3code).
  fake.prints(JSON.stringify({ threadId: THREAD, requestId: 'request-1', delivery: 'answered' }));
  assert.deepEqual(deliverMessage(THREAD, TEXT), { kind: 'sent', delivery: 'answered' });
});

test('a send that exits 0 with stdout that names no delivery is still sent, with no delivery', (t) => {
  const fake = fakeT3(t);
  for (const stdout of ['', 'Sent.', '{"threadId":"thread-9"}', sendResult(42), sendResult('two words'), '[]']) {
    fake.prints(stdout);
    assert.deepEqual(deliverMessage(THREAD, TEXT), { kind: 'sent' }, JSON.stringify(stdout));
  }
});

/** The whole stderr, but for its trailing newline, with which t3 exits 1 before it called t3_thread_send, or after the server refused it before any dispatch. */
const REFUSALS = [
  'No running T3 Code server uses /Users/me/.t3. Start T3 Code, then retry.',
  `'${THREAD}' is not a thread id.`,
  'The message is empty.',
  `Thread ${THREAD} is waiting on 2 questions. Answer them in T3 Code.`,
  `Thread ${THREAD} is waiting on 12 questions. Answer them in T3 Code.`,
  'This T3 Code server has no t3_thread_send tool. Update T3 Code, then retry.',
  'This T3 Code server has no t3_pending_request tool. Update T3 Code, then retry.',
  'The server refused the arguments: Expected string, got null at ["threadId"]',
  'The thread was not found.',
  'The thread was not found. Did you mean `mcp:6f1c2b`?',
  'The thread was not found. Thread ids belong to one environment: for a thread on a linked one, find it with `t3_environment_links` and pass its `environmentId` to a tool that takes one.',
  'The thread was not found. Did you mean `mcp:6f1c2b`? Thread ids belong to one environment: for a thread on a linked one, find it with `t3_environment_links` and pass its `environmentId` to a tool that takes one.',
  `Thread ${THREAD} was not found.`,
  `Thread ${THREAD} was not found. Thread ids belong to one environment: for a thread on a linked one, find it with \`t3_environment_links\` and pass its \`environmentId\` to a tool that takes one.`,
  'This tool changes the environment, and this MCP client was approved for read-only access.',
  'This credential cannot control threads.',
  'This MCP credential does not grant orchestration capabilities.',
];

test('a send that exits 1 with a named error that proves no delivery is failed, with that error', (t) => {
  const fake = fakeT3(t);
  for (const line of REFUSALS) {
    fake.exits(1, `${line}\n`);
    assert.deepEqual(deliverMessage(THREAD, TEXT), { kind: 'failed', error: line }, line);
  }
  for (const stderr of ['The message is empty.', 'The message is empty.\n\n', 'The message is empty.\r\n']) {
    fake.exits(1, stderr);
    assert.deepEqual(deliverMessage(THREAD, TEXT), { kind: 'failed', error: 'The message is empty.' }, `trailing newlines do not count: ${JSON.stringify(stderr)}`);
  }
});

test('a send that may have been delivered is unknown: any other error, exit status, no error text, a signal or a timeout', (t) => {
  const fake = fakeT3(t);
  const uncertain: [number, string][] = [
    [1, 'Could not reach the T3 Code server at http://127.0.0.1:3773. fetch failed'],
    [1, 'Could not reach the T3 Code server at http://127.0.0.1:3773.'],
    [1, 'The server refused the request: Internal error'],
    [1, 'The server sent an unexpected t3_thread_send result. Update the t3 CLI to match the server.'],
    [1, `Thread ${THREAD} was not found in project project-1.`],
    [1, `Unable to send to thread ${THREAD}: the provider stopped`],
    [1, 'The operation could not be completed.'],
    [1, 'The tool call failed.'],
    [1, `Thread ${THREAD} is waiting for an answer. Open it in T3 Code to respond.`],
    // T3 takes a send to a thread that waits on one question as its answer, and refuses it only from two on.
    [1, `Thread ${THREAD} is waiting on 1 questions. Answer them in T3 Code.`],
    [1, `Thread ${THREAD} is waiting on 0 questions. Answer them in T3 Code.`],
    [1, 'The message is empty. Really.'],
    [1, ' The message is empty.'],
    [1, "'thread-8' is not a thread id."],
    [1, 'Thread thread-8 is waiting on 2 questions. Answer them in T3 Code.'],
    [1, 'Thread thread-8 was not found.'],
    [1, 'The thread was not found. Did you mean `mcp:6f1c2b`? And more.'],
    [1, 'Warning: t3 is out of date.\nThe message is empty.'],
    [1, 'The message is empty.\nmore detail'],
    [1, 'The server refused the arguments: Expected string\n  at ["threadId"]'],
    [1, ''],
    [2, 'The message is empty.'],
    [7, 'No running T3 Code server uses /Users/me/.t3. Start T3 Code, then retry.'],
  ];
  for (const [status, stderr] of uncertain) {
    fake.exits(status, `${stderr}\n`);
    assert.equal(deliverMessage(THREAD, TEXT).kind, 'unknown', `${status}: ${stderr}`);
  }
  assert.match(JSON.stringify(deliverMessage(THREAD, TEXT)), /t3 exited 7: No running T3 Code server/, 'the reason says what t3 said');
  fake.exits(1, 'The message is empty.\nmore detail\n');
  assert.deepEqual(deliverMessage(THREAD, TEXT), { kind: 'unknown', reason: 't3 exited 1: The message is empty.\nmore detail' }, 'the reason has all t3 said');
});

test('a send that t3 stops on a signal, or that times out, is unknown', (t) => {
  const fake = fakeT3(t);
  fake.signals();
  assert.deepEqual(deliverMessage(THREAD, TEXT), { kind: 'unknown', reason: 't3 stopped (SIGTERM)' });

  const slow = fakeT3(t);
  slow.sleeps();
  assert.deepEqual(deliverMessage(THREAD, TEXT, { timeoutMs: 100 }), { kind: 'unknown', reason: 't3 timed out' });
});

test('a send whose t3 cannot be run at all is failed: none on the PATH, or one that is not executable', (t) => {
  const folder = mkdtempSync(path.join(tmpdir(), 'ledger-no-t3-'));
  const originalPath = process.env.PATH;
  t.after(() => {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    rmSync(folder, { recursive: true, force: true });
  });
  process.env.PATH = folder;
  assert.deepEqual(deliverMessage(THREAD, TEXT), { kind: 'failed', error: 't3 is not on the PATH of this machine' });

  const fake = fakeT3(t);
  chmodSync(fake.executable, 0o644);
  process.env.PATH = path.dirname(fake.executable);
  const denied = deliverMessage(THREAD, TEXT);
  assert.equal(denied.kind, 'failed', JSON.stringify(denied));
  assert.match((denied as { error: string }).error, /^t3 cannot be run: .*EACCES/);
});
