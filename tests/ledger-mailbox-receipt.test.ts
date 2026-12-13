import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { Failure } from '../tools/ledger/failure.js';
import { localMailboxFolder } from '../tools/ledger/mailbox-local.js';
import { receivedFolder, receiveMailboxMessage } from '../tools/ledger/mailbox-receipt.js';
import { SEND_ID, sendRequestId } from '../tools/ledger/mailbox.js';
import { REPO } from './helpers.js';
import { home, runInProcess } from './ledger-core-fixtures.js';

// LLP 0004, "Sends": the receiving prompt hook marks each #mailbox: id on this host, and drops a second delivery of it.

const MODULE = path.join(REPO, 'tools/ledger/mailbox-receipt.ts');
const ID = 'send-0123456789abcdef0123';
const OTHER = 'send-fedcba9876543210fedc';
/** Ids a person could type, or the store could hold, that no send ever has: none of them may become a receipt. */
const NOT_SEND_IDS = ['', '.hidden', '-option', '../up', 'a/b', 'two words', 'example', 'send-1', 'R-1', `${ID}0`, ID.slice(0, -1), ID.toUpperCase(), `start-${ID.slice(5)}`];

test('a send id is send- and 20 lowercase hex digits, as sendRequestId makes it', () => {
  const id = sendRequestId({ repo: 'github.com/me/repo', slug: 'kid' }, 'T-1', 'M-1');
  assert.match(id, new RegExp(`^${SEND_ID}$`));
  assert.match(ID, new RegExp(`^${SEND_ID}$`));
});

test('the received folder is ~/.claude/ledger-mailbox/received', () => {
  assert.equal(receivedFolder('/Users/me'), '/Users/me/.claude/ledger-mailbox/received');
});

test('the first receipt of an id is new and marks it; the next is seen', (t) => {
  const h = home(t);
  assert.equal(receiveMailboxMessage(h, ID), 'new');
  assert.ok(existsSync(path.join(receivedFolder(h), ID)));
  assert.equal(receiveMailboxMessage(h, ID), 'seen');
  assert.equal(receiveMailboxMessage(h, OTHER), 'new');
});

test('a receipt makes the received folder, and the mailbox folder above it, when they are missing', (t) => {
  const h = home(t);
  assert.equal(existsSync(path.join(h, '.claude', 'ledger-mailbox')), false);
  assert.equal(receiveMailboxMessage(h, ID), 'new');
  assert.ok(existsSync(path.join(receivedFolder(h), ID)));
});

test('an id marked by an earlier run on this host is seen', (t) => {
  const h = home(t);
  mkdirSync(receivedFolder(h), { recursive: true });
  writeFileSync(path.join(receivedFolder(h), ID), '');
  assert.equal(receiveMailboxMessage(h, ID), 'seen');
});

test('an id that is no send id is refused, and nothing is written', (t) => {
  const h = home(t);
  for (const id of NOT_SEND_IDS) {
    assert.throws(() => receiveMailboxMessage(h, id), Failure, id);
  }
  assert.equal(existsSync(path.join(h, '.claude', 'ledger-mailbox')), false);
});

/** A folder outside HOME, which a link in the mailbox folder would lead the receipt into. */
const elsewhere = (t: TestContext): string => {
  const folder = mkdtempSync(path.join(tmpdir(), 'ledger-receipt-elsewhere-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
};

test('a receipt follows no link at ~/.claude/ledger-mailbox, and writes nothing where it leads', (t) => {
  const h = home(t);
  const target = elsewhere(t);
  mkdirSync(path.join(h, '.claude'), { recursive: true });
  symlinkSync(target, localMailboxFolder(h));
  assert.throws(() => receiveMailboxMessage(h, ID), Failure);
  assert.deepEqual(readdirSync(target), []);
});

test('a receipt follows no link at ~/.claude/ledger-mailbox/received, and writes nothing where it leads', (t) => {
  const h = home(t);
  const target = elsewhere(t);
  mkdirSync(localMailboxFolder(h), { recursive: true });
  symlinkSync(target, receivedFolder(h));
  assert.throws(() => receiveMailboxMessage(h, ID), Failure);
  assert.deepEqual(readdirSync(target), []);
});

test('a receipt refuses a received path that is a file, not a folder', (t) => {
  const h = home(t);
  mkdirSync(localMailboxFolder(h), { recursive: true });
  writeFileSync(receivedFolder(h), '');
  assert.throws(() => receiveMailboxMessage(h, ID));
});

test('of processes that receive the same id at once, exactly one finds it new', async (t) => {
  const h = home(t);
  const script = `import { receiveMailboxMessage } from ${JSON.stringify(MODULE)};
process.stdout.write('ready\\n');
process.stdin.once('data', () => process.stdout.write(receiveMailboxMessage(${JSON.stringify(h)}, ${JSON.stringify(ID)}) + '\\n'));`;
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
  const first = await runInProcess(h, h, 'mailbox', 'receive', ID, '--json');
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(JSON.parse(first.stdout), { ok: true, id: ID, receipt: 'new' });
  const again = await runInProcess(h, h, 'mailbox', 'receive', ID, '--json');
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(JSON.parse(again.stdout), { ok: true, id: ID, receipt: 'seen' });
});

test('ledger mailbox receive says in words whether the message is new or seen', async (t) => {
  const h = home(t);
  const first = await runInProcess(h, h, 'mailbox', 'receive', ID);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout, `Mailbox message ${ID} is new on this machine.\n`);
  const again = await runInProcess(h, h, 'mailbox', 'receive', ID);
  assert.equal(again.stdout, `Mailbox message ${ID} was seen before on this machine.\n`);
});

for (const id of ['../up', 'example', 'send-1']) {
  test(`ledger mailbox receive refuses ${JSON.stringify(id)}, which is no send id, with exit 1`, async (t) => {
    const h = home(t);
    const ran = await runInProcess(h, h, 'mailbox', 'receive', id, '--json');
    assert.equal(ran.status, 1);
    const answer: unknown = JSON.parse(ran.stdout);
    assert.ok(typeof answer === 'object' && answer !== null && 'ok' in answer && answer.ok === false && 'error' in answer, ran.stdout);
    assert.equal(answer.error, `"${id}" is not the id of a mailbox send, so it names no receipt.`);
    assert.equal(existsSync(path.join(h, '.claude', 'ledger-mailbox')), false);
  });
}

test('ledger mailbox receive --help names its exit codes', async (t) => {
  const h = home(t);
  const ran = await runInProcess(h, h, 'mailbox', 'receive', '--help');
  assert.match(ran.stdout, /exits 0/i);
  assert.match(ran.stdout, /exits 1/i);
});
