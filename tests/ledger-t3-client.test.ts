import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { addProject, findStartThread, listThreads, sendMessage, startThread } from '../tools/ledger/t3-client.js';

function fakeT3(t: TestContext) {
  const folder = mkdtempSync(path.join(tmpdir(), 'ledger-t3-'));
  const bin = path.join(folder, 'fake-bin');
  const originalPath = process.env.PATH;
  t.after(() => {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    rmSync(folder, { recursive: true, force: true });
  });
  mkdirSync(bin);
  const write = (name: string, text: string) => writeFileSync(path.join(folder, name), text);
  const read = (name: string) => readFileSync(path.join(folder, name), 'utf8');
  write('calls', '');
  write('help', 'Usage: t3 thread start [--title <title>] [--json]');
  write('start', '{"threadId":"new-thread"}');
  const executable = path.join(bin, 't3');
  writeFileSync(executable, `#!/bin/sh
folder="\${0%/*}/.."
{
  printf '<%s>' "$@"
  printf '\n'
} >> "$folder/calls"
case "$2:$3" in
  start:--help)
    if [ -f "$folder/help-fails" ]; then rm "$folder/help-fails"; exit 5; fi
    cat "$folder/help"; exit ;;
esac
case "$2" in
  start|send)
    for arg do last="$arg"; done
    if [ "$last" = - ]; then cat > "$folder/message"; fi
    if [ -f "$folder/timeout" ]; then exec sleep 2; fi
    if [ -f "$folder/failure" ]; then
      cat "$folder/failure" >&2
      exit 7
    fi
    if [ "$2" = start ]; then cat "$folder/start"; fi ;;
  list) cat "$folder/list" ;;
  add)
    if [ -f "$folder/add-failure" ]; then
      cat "$folder/add-failure" >&2
      exit 1
    fi ;;
  show)
    if [ -f "$folder/show-$3-$5" ]; then
      cat "$folder/show-$3-$5"
    elif [ -f "$folder/show-$3" ]; then
      cat "$folder/show-$3"
    else
      printf 'show failed\nmore detail\n' >&2
      exit 9
    fi ;;
  *) exit 2 ;;
esac
`);
  chmodSync(executable, 0o755);
  process.env.PATH = `${bin}:${originalPath ?? ''}`;
  return { write, read, calls: () => read('calls').trimEnd().split('\n') };
}

test('start sends the message on stdin and omits unsupported options', (t) => {
  const fake = fakeT3(t);
  const message = 'First line\nSecond line\n';
  assert.deepEqual(startThread('/my project', message, { title: 'New title', idempotencyKey: 'K' }), {
    kind: 'started', threadId: 'new-thread',
  });
  assert.equal(fake.read('message'), message);
  assert.deepEqual(fake.calls(), ['<thread><start><--help>', '<thread><start><--json><--title><New title></my project><->']);
});

test('start gives the project id t3 prints with the thread, when it prints one', (t) => {
  const fake = fakeT3(t);
  fake.write('start', '{"threadId":"new-thread","projectId":"project-1","runId":"run-1"}');
  assert.deepEqual(startThread('project', 'message'), { kind: 'started', threadId: 'new-thread', projectId: 'project-1' });
});

test('project add counts a root with an active project as added, and gives any other failure as t3 said it', (t) => {
  const fake = fakeT3(t);
  assert.deepEqual(addProject('/repos/app'), { kind: 'added' });
  assert.equal(fake.calls().at(-1), '<project><add></repos/app>');

  fake.write('add-failure', 'An active project already exists for /repos/app.\n');
  assert.deepEqual(addProject('/repos/app'), { kind: 'added' });

  fake.write('add-failure', 'Warning: t3 is out of date.\nAn active project already exists for /repos/app.\n');
  assert.deepEqual(addProject('/repos/app'), { kind: 'added' }, 'on any line t3 writes');

  fake.write('add-failure', 'Workspace root does not exist.\n');
  assert.deepEqual(addProject('/repos/app'), { kind: 'failed', exitCode: 1, message: 'Workspace root does not exist.' });
});

test('start passes a supported idempotency key and probes help only once', (t) => {
  const fake = fakeT3(t);
  fake.write('help', 'Usage: t3 thread start [--idempotency-key <key>]');
  fake.write('start', '{"id":"new-thread"}');
  const moduleUrl = new URL('../tools/ledger/t3-client.js', import.meta.url).href;
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { startThread, supportsIdempotencyKey } from ${JSON.stringify(moduleUrl)};
    for (const idempotencyKey of ['K', 'L']) {
      assert.deepEqual(startThread('project', 'message', { idempotencyKey }), { kind: 'started', threadId: 'new-thread' });
    }
    assert.equal(supportsIdempotencyKey(), true);
  `], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  assert.deepEqual(fake.calls(), [
    '<thread><start><--help>',
    '<thread><start><--json><--idempotency-key><K><project><->',
    '<thread><start><--json><--idempotency-key><L><project><->',
  ]);
});

test('start passes the provider and model of the thread', (t) => {
  const fake = fakeT3(t);
  assert.deepEqual(startThread('project', 'message', { model: { provider: 'claudeAgent', model: 'claude-opus-5-5' } }), { kind: 'started', threadId: 'new-thread' });
  assert.deepEqual(fake.calls(), ['<thread><start><--json><--provider><claudeAgent><--model><claude-opus-5-5><project><->']);
});

test('start times out with an unknown outcome', (t) => {
  const fake = fakeT3(t);
  fake.write('timeout', '');
  assert.equal(startThread('project', 'message', { timeoutMs: 100 }).kind, 'unknown');
});

test('start that exits non-zero has an unknown outcome, since the thread may exist', (t) => {
  const fake = fakeT3(t);
  fake.write('failure', 'start failed\nmore detail\n');
  assert.deepEqual(startThread('project', 'message'), { kind: 'unknown', message: 't3 exited 7: start failed' });
});

test('a failed help probe is not remembered as an unsupported key', (t) => {
  const fake = fakeT3(t);
  fake.write('help', 'Usage: t3 thread start [--idempotency-key <key>]');
  fake.write('help-fails', '');
  const moduleUrl = new URL('../tools/ledger/t3-client.js', import.meta.url).href;
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { supportsIdempotencyKey } from ${JSON.stringify(moduleUrl)};
    assert.equal(supportsIdempotencyKey(), false);
    assert.equal(supportsIdempotencyKey(), true);
  `], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
});

test('start has an unknown outcome when stdout cannot identify the thread', (t) => {
  const fake = fakeT3(t);
  for (const output of ['invalid JSON', '{"threadId":42}']) {
    fake.write('start', output);
    assert.equal(startThread('project', 'message').kind, 'unknown');
  }
});

test('start reports a missing t3 binary', (t) => {
  const folder = mkdtempSync(path.join(tmpdir(), 'ledger-no-t3-'));
  const originalPath = process.env.PATH;
  t.after(() => {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    rmSync(folder, { recursive: true, force: true });
  });
  process.env.PATH = folder;
  assert.deepEqual(startThread('project', 'message'), { kind: 'missing' });
});

const since = '2026-01-02T12:00:00Z';
const oldThread = { threadId: 'old', title: 'Old', createdAt: '2026-01-02T13:00:00+02:00' };
const newThread = { threadId: 'new', title: 'New', createdAt: '2026-01-02T11:30:00-01:00' };
const listed = (...threads: (typeof newThread)[]) => JSON.stringify(threads.map((thread) => ({
  ...thread, projectId: 'project', status: 'idle',
})));
const shown = (...texts: string[]) => JSON.stringify({ messages: texts.map((text) => ({ role: 'assistant', runId: 'run', text })) });

test('list reads the thread array for the requested project', (t) => {
  const fake = fakeT3(t);
  fake.write('list', listed(oldThread, newThread));
  assert.deepEqual(listThreads('project'), { kind: 'ok', threads: [oldThread, newThread] });
  assert.deepEqual(fake.calls(), ['<thread><list><--project><project><--json>']);
});

test('find scans all returned messages but skips threads older than since', (t) => {
  const fake = fakeT3(t);
  fake.write('list', listed(oldThread, newThread));
  fake.write('show-old', shown('#start:ab'));
  fake.write('show-new', shown('Started (#start:ab).', 'Later message'));
  assert.deepEqual(findStartThread('project', 'ab', since), { kind: 'found', threadId: 'new' });
  assert.deepEqual(fake.calls(), ['<thread><list><--project><project><--json>', '<thread><show><new><--messages><10000><--json>']);
});

test('find ignores marker prefixes and includes threads created at since', (t) => {
  const fake = fakeT3(t);
  fake.write('list', listed({ ...newThread, createdAt: since }));
  fake.write('show-new', shown('#start:abc', '#start:ab_more', '#start:ab-next', 'x#start:ab', 'foo-#start:ab'));
  assert.deepEqual(findStartThread('project', 'ab', since), { kind: 'none' });
  assert.deepEqual(fake.calls(), ['<thread><list><--project><project><--json>', '<thread><show><new><--messages><10000><--json>']);
});

test('find refuses a bad start id or since', (t) => {
  fakeT3(t);
  assert.throws(() => findStartThread('project', 'a b', since));
  assert.throws(() => findStartThread('project', 'ab', 'not a date'));
});

test('find returns a show failure', (t) => {
  const fake = fakeT3(t);
  fake.write('list', listed(newThread));
  assert.deepEqual(findStartThread('project', 'ab', since), { kind: 'failed', exitCode: 9, message: 'show failed' });
});

test('send reads its message from stdin and reports success or failure', (t) => {
  const fake = fakeT3(t);
  const message = 'Follow-up\n';
  assert.deepEqual(sendMessage('new-thread', message), { kind: 'sent' });
  assert.equal(fake.read('message'), message);
  assert.deepEqual(fake.calls(), ['<thread><send><new-thread><->']);
  fake.write('failure', 'send failed\nmore detail\n');
  assert.deepEqual(sendMessage('new-thread', message), { kind: 'failed', exitCode: 7, message: 'send failed' });
});

test('find shows 100 messages more than a thread counted, as messages may land between the list and the show', (t) => {
  const fake = fakeT3(t);
  fake.write('list', JSON.stringify([{ ...newThread, threadId: 'long', itemCount: 120 }]));
  const grown = Array.from({ length: 120 }, (_, at) => `message ${at + 31}`);
  fake.write('show-long-120', shown(...grown));
  fake.write('show-long-220', shown('#start:ab', ...Array.from({ length: 29 }, (_, at) => `message ${at + 2}`), ...grown));
  assert.deepEqual(findStartThread('project', 'ab', since), { kind: 'found', threadId: 'long' });
  assert.deepEqual(fake.calls().at(-1), '<thread><show><long><--messages><220><--json>');
});

test('find allows 5 minutes of clock difference before since', (t) => {
  const fake = fakeT3(t);
  const at = (minutes: number): string => new Date(Date.parse(since) - minutes * 60_000).toISOString();
  fake.write('list', listed({ ...oldThread, createdAt: at(6) }, { ...newThread, createdAt: at(4) }));
  fake.write('show-old', shown('#start:ab'));
  fake.write('show-new', shown('#start:ab'));
  assert.deepEqual(findStartThread('project', 'ab', since), { kind: 'found', threadId: 'new' });
  assert.ok(!fake.calls().some((call) => call.includes('<old>')), 'a thread 6 minutes older is not shown');
});
