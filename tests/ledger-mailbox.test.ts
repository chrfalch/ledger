import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { commitChanges, FORMAT, GITIGNORE, isAllowed } from '../tools/ledger/clone.js';
import { fileStore } from '../tools/ledger/file-store.js';
import { hostRecordJson, hostRecordToWrite, parseHostRecord, type HostRecord } from '../tools/ledger/hosts.js';
import {
  ackId,
  isClaim,
  isFinal,
  isMailboxId,
  mailboxOwner,
  MAX_SEND_ATTEMPTS,
  messageJson,
  messagePath,
  parseMessage,
  parseRequest,
  parseResult,
  requestPath,
  resultJson,
  resultPath,
  sendRequestId,
  type MailboxMessage,
  type MailboxResult,
  type ResultState,
} from '../tools/ledger/mailbox.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import { inRun } from '../tools/ledger/run-io.js';
import { prePushHook } from '../tools/ledger/secret-scan.js';
import { settingsFile } from '../tools/ledger/settings.js';
import { addRepoToThisHost, noteThisHost } from '../tools/ledger/this-host.js';
import { commandEnv, fakeClock, git, home } from './ledger-core-fixtures.js';

const T0 = '2026-12-12T10:00:00.000Z';
const T1 = '2026-12-12T10:10:00.000Z';
const APP_TASK = { repo: 'github.com/me/app', slug: 'fix-login' };
const PARENT = { repo: 'github.com/me/app', slug: 'parent' };
const CHILD = { repo: 'github.com/me/lib', slug: 'child' };

const isProblem = (parsed: object): boolean => 'problem' in parsed && typeof (parsed as { problem: unknown }).problem === 'string';

// --- Requests ---

const common = { version: 1, from: { host: 'mini-m4', thread: 'thread-1' }, to: 'studio', at: T0, deadline: T1 };
const startRoot = { ...common, kind: 'start', id: 'st-1a2b3c', repo: 'github.com/me/app', message: 'go fix-login@github.com/me/app #start:st-1a2b3c', root: '/Users/me/repos/app' };
const startClone = { ...common, kind: 'start', id: 'st-4d5e6f', repo: 'github.com/me/app', message: 'go fix-login', clone: { url: 'https://github.com/me/app.git', folder: '/Users/me/repos/app' } };
const send = { ...common, kind: 'send', id: sendRequestId(APP_TASK, 'thread-9', 'msg-1'), thread: 'thread-9', message: 'Yes, ship it.', task: APP_TASK, messageId: 'msg-1' };
const relayed = { ...send, task: PARENT, id: sendRequestId(PARENT, 'thread-9', 'msg-1'), relay: { parent: PARENT, child: CHILD } };
const move = { ...common, from: { host: 'mini-m4', thread: null }, kind: 'move', id: 'move-7a8b0000000000000000', task: APP_TASK, destination: 'mini-m4', operator: true };

const json = (value: unknown): string => JSON.stringify(value);

test('a request of each kind reads back as written', () => {
  for (const request of [startRoot, startClone, send, relayed, move]) assert.deepEqual(parseRequest(json(request)), request, request.id);
});

test('a request drops a field it does not know, as a host record does', () => {
  assert.deepEqual(parseRequest(json({ ...startRoot, note: 'from a newer ledger' })), startRoot);
  assert.deepEqual(parseRequest(json({ ...move, from: { ...move.from, pid: 7 } })), move);
});

test('a request that breaks a rule is a problem, not a throw', () => {
  const { root: _root, ...noTarget } = startRoot;
  const bad: [string, unknown][] = [
    ['no JSON', 'not json'],
    ['an array', [startRoot]],
    ['version 2', { ...startRoot, version: 2 }],
    ['no version', { ...startRoot, version: undefined }],
    ['an unknown kind', { ...startRoot, kind: 'stop' }],
    ['an id with a slash', { ...startRoot, id: 'a/b' }],
    ['an id of ..', { ...startRoot, id: '..' }],
    ['a hidden id', { ...startRoot, id: '.st' }],
    ['an id like an option', { ...startRoot, id: '-st' }],
    ['an empty id', { ...startRoot, id: '' }],
    ['a requester that is no host label', { ...startRoot, from: { host: 'Mini', thread: null } }],
    ['a requester host with a slash', { ...startRoot, from: { host: 'a/b', thread: null } }],
    ['no requesting thread field', { ...startRoot, from: { host: 'mini-m4' } }],
    ['an empty requesting thread', { ...startRoot, from: { host: 'mini-m4', thread: '' } }],
    ['a target that is no host label', { ...startRoot, to: '../studio' }],
    ['a time that is not ISO', { ...startRoot, at: 'yesterday' }],
    ['a deadline in another form', { ...startRoot, deadline: '2026-12-12T10:10:00Z' }],
    ['no deadline', { ...startRoot, deadline: undefined }],
    ['a start with neither root nor clone', noTarget],
    ['a start with both root and clone', { ...startRoot, clone: startClone.clone }],
    ['a start with a relative root', { ...startRoot, root: 'repos/app' }],
    ['a start with a relative clone folder', { ...startClone, clone: { ...startClone.clone, folder: 'repos/app' } }],
    ['a start with no clone url', { ...startClone, clone: { folder: '/Users/me/repos/app' } }],
    ['a start with no repo', { ...startRoot, repo: '' }],
    ['a start with no message', { ...startRoot, message: '' }],
    ['a send whose id is not its sendRequestId', { ...send, id: 'send-0000000000' }],
    ['a send with no task', { ...send, task: undefined }],
    ['a send with a task slug that leaves its folder', { ...send, task: { repo: 'github.com/me/app', slug: '..' } }],
    ['a send with no message id', { ...send, messageId: undefined }],
    ['a send with an empty message', { ...send, message: '' }],
    ['a relay with no child', { ...relayed, relay: { parent: PARENT } }],
    ['a move with no operator flag', { ...move, operator: 'yes' }],
    ['a move to no host', { ...move, destination: 'Studio' }],
  ];
  for (const [what, value] of bad) {
    const text = typeof value === 'string' ? value : json(value);
    assert.ok(isProblem(parseRequest(text)), what);
  }
});

test('the id of a send comes from the sending task, the target thread and the message id, so a retry rewrites the same request', () => {
  const id = sendRequestId(APP_TASK, 'thread-9', 'msg-1');
  const hex = createHash('sha256').update(['github.com/me/app', 'fix-login', 'thread-9', 'msg-1'].join('\n')).digest('hex');
  assert.equal(id, `send-${hex.slice(0, 20)}`);
  assert.equal(sendRequestId({ ...APP_TASK }, 'thread-9', 'msg-1'), id);
  const others = [sendRequestId(PARENT, 'thread-9', 'msg-1'), sendRequestId(APP_TASK, 'thread-8', 'msg-1'), sendRequestId(APP_TASK, 'thread-9', 'msg-2')];
  assert.equal(new Set([id, ...others]).size, 4);
});

// --- Results ---

const result = (fields: Record<string, unknown>): Record<string, unknown> => ({ version: 1, id: 'st-1a2b3c', kind: 'start', host: 'studio', at: T0, ...fields });

const VALID_RESULTS: Record<string, unknown>[] = [
  result({ state: 'launching' }),
  result({ state: 'launched', thread: 'thread-2', project: 'project-1' }),
  result({ state: 'denied', check: 'no live reservation' }),
  result({ state: 'missing-project' }),
  result({ state: 'failed', error: 'git clone failed' }),
  result({ state: 'expired' }),
  result({ state: 'unknown' }),
  result({ kind: 'send', id: send.id, state: 'sending', attempt: 1 }),
  result({ kind: 'send', id: send.id, state: 'sent', attempt: 2 }),
  result({ kind: 'send', id: send.id, state: 'failed', attempt: 3, error: 'No running T3 Code server uses it' }),
  result({ kind: 'move', id: 'move-0123456789abcdef7a8b', destination: 'mini-m4', operator: true, state: 'delivering' }),
  result({ kind: 'move', id: 'move-0123456789abcdef7a8b', destination: 'mini-m4', operator: true, state: 'moved' }),
  result({ kind: 'move', id: 'move-0123456789abcdef7a8b', destination: 'mini-m4', operator: true, state: 'unsynced' }),
  result({ kind: 'move', id: 'move-0123456789abcdef7a8b', destination: 'mini-m4', operator: true, state: 'refused', reason: 'the worktree has changes' }),
];

test('a result of each state reads back as written, and drops a field it does not know', () => {
  for (const each of VALID_RESULTS) assert.deepEqual(parseResult(json(each)), each, String(each.state));
  assert.deepEqual(parseResult(json({ ...VALID_RESULTS[1], extra: true })), VALID_RESULTS[1]);
});

test('a result that breaks a rule is a problem: launched needs a thread, denied a check, failed an error, and a state belongs to its kind', () => {
  const bad: [string, Record<string, unknown>][] = [
    ['launched without a thread', result({ state: 'launched' })],
    ['denied without a check', result({ state: 'denied' })],
    ['failed without an error', result({ state: 'failed' })],
    ['an unknown state', result({ state: 'done' })],
    ['an attempt of 0', result({ kind: 'send', state: 'sending', attempt: 0 })],
    ['an attempt that is no whole number', result({ kind: 'send', state: 'sending', attempt: 1.5 })],
    ['a launch claim on a send', result({ kind: 'send', state: 'launching' })],
    ['a sent move', result({ kind: 'move', state: 'sent' })],
    ['a moved start', result({ state: 'moved' })],
    ['a missing project on a send', result({ kind: 'send', state: 'missing-project' })],
    ['a host that is no host label', result({ state: 'expired', host: 'Studio' })],
    ['an id that leaves its folder', result({ state: 'expired', id: '../x' })],
    ['version 2', result({ state: 'expired', version: 2 })],
    ['no time', result({ state: 'expired', at: undefined })],
    ['an empty error', result({ state: 'failed', error: '' })],
  ];
  for (const [what, value] of bad) assert.ok(isProblem(parseResult(json(value))), what);
  assert.ok(isProblem(parseResult('{')), 'no JSON');
});

test('a claim is no final result; a failed send is final only after its last attempt', () => {
  const claims: ResultState[] = ['launching', 'sending', 'delivering'];
  for (const state of claims) assert.equal(isClaim(state), true, state);
  for (const state of ['launched', 'sent', 'denied', 'missing-project', 'failed', 'expired', 'unknown', 'moved', 'unsynced', 'refused'] as const) assert.equal(isClaim(state), false, state);
  const read = (fields: Record<string, unknown>): MailboxResult => {
    const parsed = parseResult(json(result(fields)));
    assert.ok(!('problem' in parsed), JSON.stringify(parsed));
    return parsed;
  };
  assert.equal(MAX_SEND_ATTEMPTS, 3);
  assert.equal(isFinal(read({ state: 'launching' })), false);
  assert.equal(isFinal(read({ kind: 'move', id: 'move-0123456789abcdef7a8b', destination: 'mini-m4', operator: true, state: 'delivering' })), false);
  assert.equal(isFinal(read({ state: 'launched', thread: 'thread-2' })), true);
  assert.equal(isFinal(read({ state: 'unknown' })), true);
  assert.equal(isFinal(read({ state: 'failed', error: 'project add failed' })), true, 'a failed start');
  assert.equal(isFinal(read({ kind: 'send', state: 'failed', error: 'refused', attempt: 2 })), false);
  assert.equal(isFinal(read({ kind: 'send', state: 'failed', error: 'refused' })), false, 'a failed send with no attempt count');
  assert.equal(isFinal(read({ kind: 'send', state: 'failed', error: 'refused', attempt: 3 })), true);
  assert.equal(isFinal(read({ kind: 'send', state: 'failed', error: 'refused', attempt: 4 })), true);
});

// --- Messages ---

const wake = { version: 1, id: 'wake-1', kind: 'wake', task: CHILD, parent: PARENT, revision: 'abc1234def' };
const question = { ...wake, id: 'question-1', kind: 'question' };
const ack = { version: 1, id: 'ack-1', kind: 'ack', task: PARENT, parent: PARENT, of: 'wake-1' };

test('a message of each kind reads back as written; an ack names the message it acknowledges in place of a revision', () => {
  for (const message of [wake, question, ack, { ...ack, revision: 'abc1234def' }]) assert.deepEqual(parseMessage(json(message)), message, message.id);
  assert.deepEqual(parseMessage(json({ ...wake, extra: 1 })), wake);
});

test('a message that breaks a rule is a problem', () => {
  const { revision: _revision, ...noRevision } = wake;
  const bad: [string, unknown][] = [
    ['a wake with no revision', noRevision],
    ['a question with an empty revision', { ...question, revision: '' }],
    ['an ack with no message it acknowledges', { ...ack, of: undefined }],
    ['an ack of an unsafe id', { ...ack, of: '../wake-1' }],
    ['an unknown kind', { ...wake, kind: 'ping' }],
    ['no parent', { ...wake, parent: undefined }],
    ['a sender with no slug', { ...wake, task: { repo: 'github.com/me/lib' } }],
    ['a sender repo with ..', { ...wake, task: { repo: 'github.com/../lib', slug: 'child' } }],
    ['an unsafe id', { ...wake, id: 'a b' }],
    ['version 0', { ...wake, version: 0 }],
  ];
  for (const [what, value] of bad) assert.ok(isProblem(parseMessage(json(value))), what);
  assert.ok(isProblem(parseMessage('null')), 'null');
});

test('a sent result keeps how the thread took the send, and no other state names a delivery', () => {
  const sent = result({ kind: 'send', id: send.id, state: 'sent', attempt: 1, delivery: 'answered' });
  assert.deepEqual(parseResult(json(sent)), sent);
  assert.deepEqual(parseResult(resultJson(parseResult(json(sent)) as MailboxResult)), sent, 'resultJson writes it');
  const bad: [string, Record<string, unknown>][] = [
    ['a delivery on a failed send', result({ kind: 'send', id: send.id, state: 'failed', attempt: 1, error: 'refused', delivery: 'answered' })],
    ['a delivery on a sending claim', result({ kind: 'send', id: send.id, state: 'sending', attempt: 1, delivery: 'answered' })],
    ['a delivery on an unknown send', result({ kind: 'send', id: send.id, state: 'unknown', delivery: 'answered' })],
    ['a delivery on a launched start', result({ state: 'launched', thread: 'thread-2', delivery: 'answered' })],
    ['an empty delivery', { ...sent, delivery: '' }],
    ['a delivery of two words', { ...sent, delivery: 'answered twice' }],
    ['a delivery that is no string', { ...sent, delivery: true }],
  ];
  for (const [what, value] of bad) assert.ok(isProblem(parseResult(json(value))), what);
});

test('a message is written as text that parses back to it, and a broken one is not written', () => {
  for (const message of [wake, question, ack]) assert.deepEqual(parseMessage(messageJson(message as MailboxMessage)), message, message.id);
  assert.throws(() => messageJson({ ...wake, revision: '' } as MailboxMessage), /No message "wake-1" was written/);
});

test('the acknowledgement of a message has an id of its own that comes from the id it acknowledges', () => {
  assert.equal(ackId('wake-1'), 'ack-wake-1');
  assert.notEqual(ackId('wake-1'), ackId('wake-2'));
  for (const id of ['wake-1', 'Q.1_a', 'send-0123456789abcdef0123']) assert.ok(isMailboxId(ackId(id)), id);
});

// --- Paths ---

test('each record has its path in its writer host folder, and an unsafe host or id has none', () => {
  assert.equal(requestPath('mini-m4', 'st-1a2b3c'), 'requests/mini-m4/st-1a2b3c.json');
  assert.equal(resultPath('studio', 'st-1a2b3c'), 'results/studio/st-1a2b3c.json');
  assert.equal(messagePath('mini-m4', 'wake-1'), 'messages/mini-m4/wake-1.json');
  for (const [host, id] of [['Mini', 'x'], ['a/b', 'x'], ['', 'x'], ['mini-m4', '..'], ['mini-m4', 'a/b'], ['mini-m4', '.x'], ['mini-m4', '']]) {
    assert.throws(() => requestPath(host, id), `${host} ${id}`);
    assert.throws(() => resultPath(host, id), `${host} ${id}`);
    assert.throws(() => messagePath(host, id), `${host} ${id}`);
  }
});

test('mailboxOwner names the folder and the host of a record path, and nothing for any other path', () => {
  assert.deepEqual(mailboxOwner('requests/mini-m4/st-1.json'), { folder: 'requests', host: 'mini-m4' });
  assert.deepEqual(mailboxOwner('results/studio/send-abc.json'), { folder: 'results', host: 'studio' });
  assert.deepEqual(mailboxOwner('messages/mini-m4/wake-1.json'), { folder: 'messages', host: 'mini-m4' });
  for (const file of REFUSED) assert.equal(mailboxOwner(file), undefined, file);
  assert.equal(mailboxOwner('hosts/mini-m4.json'), undefined);
});

// --- Allowlist ---

const ALLOWED_MAILBOX = ['requests/mini-m4/st-1a2b3c.json', 'results/studio/send-0123456789abcdef0123.json', 'messages/mini-m4/wake-1.json', 'requests/a1/A.b_c-1.json'];
const REFUSED = [
  'requests/st-1.json',
  'requests/mini-m4/sub/st-1.json',
  'requests/mini-m4/st-1.md',
  'requests/mini-m4/st-1.json.tmp',
  'requests/mini-m4/st-1',
  'requests/Mini/st-1.json',
  'requests/mini m4/st-1.json',
  'requests/mini-m4/.st-1.json',
  'requests/mini-m4/..json',
  'requests/mini-m4/.json',
  'requests/mini-m4/-st.json',
  'results/../st-1.json',
  'messages/mini-m4/a b.json',
  'mailbox/mini-m4/st-1.json',
  'requests/mini-m4/st\n1.json',
];

test('git storage allowlists the records of the mailbox, at exactly their depth, in the .gitignore, the commit check and the pre-push hook', () => {
  for (const folder of ['requests', 'results', 'messages']) {
    for (const line of [`!/${folder}/`, `!/${folder}/*/`, `!/${folder}/*/*.json`]) assert.ok(GITIGNORE.split('\n').includes(line), line);
  }
  for (const file of ALLOWED_MAILBOX) assert.equal(isAllowed(file), true, file);
  for (const file of REFUSED) assert.equal(isAllowed(file), false, file);

  const script = prePushHook();
  const start = script.indexOf('ledger_path=');
  const end = script.indexOf('\n}\n', script.indexOf('is_ledger() {')) + 3;
  const isLedger = (file: string): boolean => spawnSync('bash', ['-c', `${script.slice(start, end)}\nis_ledger "$1"`, 'is_ledger', file]).status === 0;
  for (const file of ALLOWED_MAILBOX) assert.equal(isLedger(file), true, file);
  for (const file of REFUSED) assert.equal(isLedger(file), false, file);
});

test('the pre-push hook is written for the host labels of this machine, so a hook of another label differs and is written again', () => {
  const own = prePushHook({ host: 'host-a', ownHosts: new Set(['host-a']) });
  assert.notEqual(own, prePushHook({ host: 'host-b', ownHosts: new Set(['host-b']) }));
  assert.notEqual(own, prePushHook({ host: 'host-a', ownHosts: new Set(['host-a', 'old-a']) }));
  assert.notEqual(own, prePushHook());
  assert.equal(own, prePushHook({ host: 'host-a', ownHosts: new Set(['host-a']) }));
  assert.throws(() => prePushHook({ host: "a'b", ownHosts: new Set() }));
});

// --- Commits put back another host's mailbox ---

/** A clone with a commit that holds records in the mailbox folders of host-a and host-b, and no remote. */
function mailboxClone(t: TestContext): { h: string; clone: string } {
  const h = home(t);
  const clone = path.join(h, '.claude/ledger-data');
  git(h, h, 'init', '--quiet', '-b', 'main', clone);
  writeFileSync(path.join(clone, '.ledger-data'), `${JSON.stringify({ format: FORMAT })}\n`);
  writeFileSync(path.join(clone, '.gitignore'), GITIGNORE);
  for (const file of ['requests/host-b/r1.json', 'results/host-b/r9.json', 'messages/host-b/m1.json', 'requests/host-a/r2.json']) write(clone, file, '{"seed":true}\n');
  git(h, clone, 'add', '-A', '-f');
  git(h, clone, '-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '--quiet', '-m', 'seed');
  return { h, clone };
}

function write(clone: string, file: string, text: string): void {
  mkdirSync(path.dirname(path.join(clone, file)), { recursive: true });
  writeFileSync(path.join(clone, file), text);
}

const committedFiles = (h: string, clone: string): string[] => git(h, clone, 'show', '--name-only', '--format=', 'HEAD').split('\n').filter(Boolean).sort();

test('a commit puts back a change in the mailbox folder of another host, also one this command wrote, says so, and commits the rest', (t) => {
  const { h, clone } = mailboxClone(t);
  write(clone, 'requests/host-b/r1.json', '{"edited":true}\n');
  write(clone, 'requests/host-b/r3.json', '{"new":true}\n');
  rmSync(path.join(clone, 'messages/host-b/m1.json'));
  write(clone, 'results/host-b/r9.json', '{"edited":true}\n');
  write(clone, 'requests/host-a/r2.json', '{"mine":true}\n');
  write(clone, 'results/host-a/r4.json', '{"mine":true}\n');
  const warnings: string[] = [];

  const made = inRun({ env: commandEnv(h), console, clock: fakeClock(T0) }, () =>
    commitChanges(clone, { host: 'host-a', own: new Set(['results/host-b/r9.json']), warn: (text) => warnings.push(text) }),
  );

  assert.equal(made, true);
  assert.deepEqual(committedFiles(h, clone), ['requests/host-a/r2.json', 'results/host-a/r4.json']);
  assert.equal(readFileSync(path.join(clone, 'requests/host-b/r1.json'), 'utf8'), '{"seed":true}\n');
  assert.equal(readFileSync(path.join(clone, 'results/host-b/r9.json'), 'utf8'), '{"seed":true}\n');
  assert.equal(existsSync(path.join(clone, 'requests/host-b/r3.json')), false);
  assert.equal(readFileSync(path.join(clone, 'messages/host-b/m1.json'), 'utf8'), '{"seed":true}\n');
  assert.equal(git(h, clone, 'status', '--porcelain'), '');
  for (const file of ['requests/host-b/r1.json', 'requests/host-b/r3.json', 'messages/host-b/m1.json', 'results/host-b/r9.json']) {
    const said = warnings.filter((warning) => warning.includes(file));
    assert.equal(said.length, 1, `${file}: ${warnings.join('\n')}`);
    assert.match(said[0], /^put back .*host-b/);
  }
  assert.equal(warnings.length, 4, warnings.join('\n'));
});

test('a commit takes the mailbox folder of an earlier label of this machine, and without a host label puts back every mailbox change', (t) => {
  const { h, clone } = mailboxClone(t);
  const run = <T>(work: () => T): T => inRun({ env: commandEnv(h), console, clock: fakeClock(T0) }, work);
  write(clone, 'requests/old-a/r5.json', '{"mine":true}\n');
  assert.equal(run(() => commitChanges(clone, { host: 'host-a', ownHosts: new Set(['old-a']), warn: () => {} })), true);
  assert.deepEqual(committedFiles(h, clone), ['requests/old-a/r5.json']);

  write(clone, 'requests/host-a/r6.json', '{"mine":true}\n');
  const warnings: string[] = [];
  assert.equal(run(() => commitChanges(clone, { ownHosts: new Set(['host-a']), warn: (text) => warnings.push(text) })), false);
  assert.equal(existsSync(path.join(clone, 'requests/host-a/r6.json')), false);
  assert.equal(warnings.length, 1, warnings.join('\n'));
});

// --- The host record's mailbox ---

const COMMIT = '5b5ad16';
const MAILBOX = { commit: COMMIT, since: T0 };
const hostRecord = (fields: Partial<HostRecord> = {}): HostRecord => ({ host: 'mini-m4', claims: [], repos: {}, writtenAt: T0, ...fields });

test('a host record keeps a mailbox of a ledger commit and a time, after its ledger commit, and drops any other', () => {
  const read = parseHostRecord(hostRecordJson(hostRecord({ ledgerCommit: COMMIT, mailbox: MAILBOX })));
  assert.deepEqual(read, hostRecord({ ledgerCommit: COMMIT, mailbox: MAILBOX }));
  assert.deepEqual(Object.keys(read ?? {}), ['host', 'claims', 'repos', 'ledgerCommit', 'mailbox', 'writtenAt']);
  assert.deepEqual(Object.keys(read?.mailbox ?? {}), ['commit', 'since']);
  assert.equal(hostRecordToWrite(hostRecord({ mailbox: MAILBOX })), hostRecordJson(hostRecord({ mailbox: MAILBOX })));
  const bad: unknown[] = [
    { commit: 'not-hex', since: T0 },
    { commit: COMMIT, since: 'today' },
    { commit: COMMIT },
    { since: T0 },
    'yes',
    [COMMIT, T0],
    null,
  ];
  for (const mailbox of bad) {
    assert.deepEqual(parseHostRecord(JSON.stringify({ ...hostRecord(), mailbox })), hostRecord(), JSON.stringify(mailbox));
    assert.throws(() => hostRecordToWrite(hostRecord({ mailbox: mailbox as HostRecord['mailbox'] })), JSON.stringify(mailbox));
  }
  assert.deepEqual(parseHostRecord(JSON.stringify({ ...hostRecord(), mailbox: { ...MAILBOX, extra: 1 } }))?.mailbox, MAILBOX);
});

test('the session start keeps the mailbox of the stored record of this machine when it writes the record again', (t) => {
  const writers: [string, (h: string) => boolean][] = [
    ['noteThisHost', (h) => noteThisHost(fileStore(ledgerPaths(h)), h, [])],
    ['addRepoToThisHost', (h) => addRepoToThisHost(fileStore(ledgerPaths(h)), h, [], ['github.com/me/app', '/repos/app'])],
  ];
  for (const [what, writeAgain] of writers) {
    for (const mailbox of [MAILBOX, undefined]) {
      const h = home(t);
      writeFileSync(settingsFile(h), JSON.stringify({ host: 'mini-m4' }));
      fileStore(ledgerPaths(h)).hosts.write(hostRecord({ mailbox, writtenAt: '2026-11-01T10:00:00.000Z' }));
      const wrote = inRun({ env: { ...commandEnv(h), LEDGER_TEST_FREE_BYTES: '412000000000' }, console, clock: fakeClock(T1) }, () => writeAgain(h));
      assert.equal(wrote, true, what);
      const stored = fileStore(ledgerPaths(h)).hosts.read('mini-m4');
      assert.equal(stored?.writtenAt, T1, what);
      assert.deepEqual(stored?.mailbox, mailbox, what);
    }
  }
});
