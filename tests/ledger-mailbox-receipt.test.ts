import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { Failure } from '../tools/ledger/failure.js';
import { receivedFolder, receiveMailboxMessage } from '../tools/ledger/mailbox-receipt.js';
import { REPO } from './helpers.js';
import { home, runInProcess } from './ledger-core-fixtures.js';

// LLP 0004, "Sends": the receiving prompt hook marks each #mailbox: id on this host, and drops a second delivery of it.

const MODULE = path.join(REPO, 'tools/ledger/mailbox-receipt.ts');

test('the received folder is ~/.claude/ledger-mailbox/received', () => {
  assert.equal(receivedFolder('/Users/me'), '/Users/me/.claude/ledger-mailbox/received');
});

test('the first receipt of an id is new and marks it; the next is seen', (t) => {
  const h = home(t);
  assert.equal(receiveMailboxMessage(h, 'send-0123abcd'), 'new');
  assert.ok(existsSync(path.join(receivedFolder(h), 'send-0123abcd')));
  assert.equal(receiveMailboxMessage(h, 'send-0123abcd'), 'seen');
  assert.equal(receiveMailboxMessage(h, 'send-other'), 'new');
});

test('a receipt makes the received folder, and the mailbox folder above it, when they are missing', (t) => {
  const h = home(t);
  assert.equal(existsSync(path.join(h, '.claude', 'ledger-mailbox')), false);
  assert.equal(receiveMailboxMessage(h, 'send-1'), 'new');
  assert.ok(existsSync(path.join(receivedFolder(h), 'send-1')));
});

test('an id marked by an earlier run on this host is seen', (t) => {
  const h = home(t);
  mkdirSync(receivedFolder(h), { recursive: true });
  writeFileSync(path.join(receivedFolder(h), 'send-1'), '');
  assert.equal(receiveMailboxMessage(h, 'send-1'), 'seen');
});

test('an id that could not name a mailbox record is refused, and nothing is written', (t) => {
  const h = home(t);
  for (const id of ['', '.hidden', '-option', '../up', 'a/b', 'two words']) {
    assert.throws(() => receiveMailboxMessage(h, id), Failure, id);
  }
  assert.equal(existsSync(path.join(h, '.claude', 'ledger-mailbox')), false);
});

test('of processes that receive the same id at once, exactly one finds it new', async (t) => {
  const h = home(t);
  const script = `import { receiveMailboxMessage } from ${JSON.stringify(MODULE)};
process.stdout.write('ready\\n');
process.stdin.once('data', () => process.stdout.write(receiveMailboxMessage(${JSON.stringify(h)}, 'send-race') + '\\n'));`;
  const children = Array.from({ length: 4 }, () => spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { stdio: ['pipe', 'pipe', 'inherit'] }));
  const outputs = children.map((child) => {
    let text = '';
    const ready = new Promise<void>((resolve) => child.stdout.on('data', (chunk: Buffer) => (text += chunk.toString()).includes('ready') && resolve()));
    const exited = new Promise<string>((resolve) => child.on('exit', () => resolve(text.replace('ready\n', '').trim())));
    return { child, ready, exited };
  });
  await Promise.all(outputs.map(({ ready }) => ready));
  for (const { child } of outputs) child.stdin.end('go\n');
  const answers = await Promise.all(outputs.map(({ exited }) => exited));
  assert.deepEqual([...answers].sort(), ['new', 'seen', 'seen', 'seen']);
});

test('ledger mailbox receive --json answers new, then seen, with exit 0', async (t) => {
  const h = home(t);
  const first = await runInProcess(h, h, 'mailbox', 'receive', 'send-0123abcd', '--json');
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(JSON.parse(first.stdout), { ok: true, id: 'send-0123abcd', receipt: 'new' });
  const again = await runInProcess(h, h, 'mailbox', 'receive', 'send-0123abcd', '--json');
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(JSON.parse(again.stdout), { ok: true, id: 'send-0123abcd', receipt: 'seen' });
});

test('ledger mailbox receive says in words whether the message is new or seen', async (t) => {
  const h = home(t);
  const first = await runInProcess(h, h, 'mailbox', 'receive', 'send-1');
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout, 'Mailbox message send-1 is new on this machine.\n');
  const again = await runInProcess(h, h, 'mailbox', 'receive', 'send-1');
  assert.equal(again.stdout, 'Mailbox message send-1 was seen before on this machine.\n');
});

test('ledger mailbox receive refuses an id that is no mailbox id, with exit 1', async (t) => {
  const h = home(t);
  const ran = await runInProcess(h, h, 'mailbox', 'receive', '../up', '--json');
  assert.equal(ran.status, 1);
  const answer: unknown = JSON.parse(ran.stdout);
  assert.ok(typeof answer === 'object' && answer !== null && 'ok' in answer && answer.ok === false && 'error' in answer, ran.stdout);
  assert.match(String(answer.error), /"\.\.\/up" is not a mailbox id/);
  assert.equal(existsSync(path.join(h, '.claude', 'ledger-mailbox')), false);
});

test('ledger mailbox receive --help names its exit codes', async (t) => {
  const h = home(t);
  const ran = await runInProcess(h, h, 'mailbox', 'receive', '--help');
  assert.match(ran.stdout, /exits 0/i);
  assert.match(ran.stdout, /exits 1/i);
});
