import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { Console } from 'node:console';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileStore } from '../tools/ledger/file-store.js';
import { parseLedger, type Start } from '../tools/ledger/format.js';
import { gitStore } from '../tools/ledger/git-store.js';
import { parseRequest, parseResult, requestJson, resultJson, type MailboxResult, type StartRequest } from '../tools/ledger/mailbox.js';
import { claim, pushRequest, pushResult, requestsFor, resultOf } from '../tools/ledger/mailbox-store.js';
import { withLaunchLog, type LaunchHistory } from '../tools/ledger/mailbox-local.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import { Collected, inRun } from '../tools/ledger/run-io.js';
import { readMailboxWriters } from '../tools/ledger/settings.js';
import { sqliteStore } from '../tools/ledger/sqlite-store.js';
import { checkMcpLaunch, requestStart } from '../tools/ledger/start-request.js';
import { putBack, reserveStart, type StartTask } from '../tools/ledger/start-reservation.js';
import * as t3Client from '../tools/ledger/t3-client.js';
import type { LedgerStore } from '../tools/ledger/store.js';
import { allowRemoteForTests, syncLedgers } from '../tools/ledger/sync.js';
import type { Context } from '../tools/ledger/write.js';
import { fakeClock, git, home, ledgerText, noSqlite, type FakeClock } from './ledger-core-fixtures.js';
import { answerGh, APP_KEY, gitRan, ledgerOkHere, machine, quietEnv, remote, remoteFiles, remoteText, setUpHere, type Machine } from './ledger-git-fixtures.js';
import { writeSettings } from './ledger-other-machines-shared.js';

const T0 = '2026-12-12T10:00:00.000Z';
const T1 = '2026-12-12T10:10:00.000Z';
const ROOT = '/Users/me/repos/app';
const TASK: StartTask = { repo: APP_KEY, slug: 'fix-login' };

// ----------------------------------------------------------------------------------------------------------- sides

/** Where ledger code runs: a HOME, the store it opens there, the environment and the clock of the run. */
type Side = { h: string; env: NodeJS.ProcessEnv; clock: FakeClock; open: () => LedgerStore; m?: Machine };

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

/** Host A, the requester, with the task fix-login, and host B, the target, on one remote; the writers are on unless `writers` is false. */
async function twoHosts(t: TestContext, { writers = true } = {}): Promise<{ bare: string; a: Side; b: Side }> {
  const bare = remote(t);
  const am = machine(t, bare);
  await setUpHere(am);
  writeSettings(am, { storage: 'git', host: 'host-a', ...(writers ? { mailboxWriters: true } : {}) });
  await ledgerOkHere(am, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
  await ledgerOkHere(am, 'store', 'sync');
  const bm = machine(t, bare);
  answerGh(bm.h, { visibility: 'PRIVATE', isEmpty: false });
  await setUpHere(bm);
  writeSettings(bm, { storage: 'git', host: 'host-b', ...(writers ? { mailboxWriters: true } : {}) });
  allowRemoteForTests(bare);
  const clock = fakeClock(T0);
  const sides = { bare, a: gitSide(am, clock), b: gitSide(bm, clock) };
  pull(sides.b);
  return sides;
}

const pull = (side: Side): void => within(side, ({ paths }) => syncLedgers(paths, () => {}, { quiet: true }));

const startRequest = (id: string, extra: Partial<StartRequest> = {}): StartRequest => ({
  version: 1,
  kind: 'start',
  id,
  from: { host: 'host-a', thread: 'thread-a' },
  to: 'host-b',
  at: T0,
  deadline: T1,
  repo: APP_KEY,
  message: `go fix-login@${APP_KEY} #start:${id}`,
  root: ROOT,
  ...extra,
} as StartRequest);

const launching = (id: string, extra: Partial<MailboxResult> = {}): MailboxResult => ({ version: 1, id, kind: 'start', host: 'host-b', at: T0, state: 'launching', attempt: 1, ...extra });

const has = (bare: string, file: string): boolean => remoteFiles(bare).includes(file);

const REAL_GIT = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();

/**
 * `side` with a git that, for each `[pattern, onMatch]` of `cases`, runs the shell text `onMatch` for a call whose
 * arguments match the case pattern `pattern`; the call goes on unless `onMatch` exits. `$REAL_GIT` is git itself.
 */
function wrapGit(side: Side, ...cases: [string, string][]): Side {
  const folder = path.join(side.h, 'git-wrapper');
  mkdirSync(folder, { recursive: true });
  const wrapper = path.join(folder, 'git');
  const branches = cases.map(([pattern, onMatch]) => `  ${pattern}) ${onMatch} ;;`);
  writeFileSync(wrapper, ['#!/bin/sh', `REAL_GIT="${REAL_GIT}"`, 'case " $* " in', ...branches, 'esac', 'exec "$REAL_GIT" "$@"', ''].join('\n'));
  chmodSync(wrapper, 0o755);
  return { ...side, env: { ...side.env, PATH: `${folder}${path.delimiter}${side.env.PATH ?? ''}` } };
}

/** `side` with a git that runs the shell text `onPush` for each push; a push goes on unless `onPush` exits. */
const wrapPushes = (side: Side, onPush: string): Side => wrapGit(side, ['*" push "*', onPush]);

/**
 * `side` with a git that first pushes `other`, a plain clone with a commit ready, as another writer would, right before
 * the first push of `side`; `ran` tells whether it did.
 */
function otherPushesFirst(side: Side, bare: string, other: string): { side: Side; ran: () => boolean } {
  const mark = path.join(side.h, 'pushed-first');
  const first = `"$REAL_GIT" -C "${other}" push --quiet --no-verify "${bare}" HEAD:refs/heads/main`;
  return { side: wrapPushes(side, `[ -e "${mark}" ] || { touch "${mark}"; ${first}; }`), ran: () => existsSync(mark) };
}

/** A plain clone of `bare` in the HOME of `side` holding one more commit, which writes `file` as `text`. */
function otherWriter(side: Side, bare: string, file: string, text: string): string {
  const other = path.join(side.h, 'other-writer');
  git(side.h, side.h, 'clone', '--quiet', bare, other);
  mkdirSync(path.dirname(path.join(other, file)), { recursive: true });
  writeFileSync(path.join(other, file), text);
  git(side.h, other, 'add', '-A', '-f');
  git(side.h, other, 'commit', '--quiet', '--no-verify', '-m', `another writer writes ${file}`);
  return other;
}

const commitCount = (side: Side): number => Number(git(side.h, clone(side), 'rev-list', '--count', 'HEAD'));

// --------------------------------------------------------------------------------------------------------- records

test('a request and a result are written as text that parses back to them', () => {
  const request = startRequest('st-1');
  assert.deepEqual(parseRequest(requestJson(request)), request);
  const result = launching('st-1', { state: 'launched', thread: 'thread-9', project: 'project-1' });
  assert.deepEqual(parseResult(resultJson(result)), result);
  assert.throws(() => requestJson({ ...request, root: 'not/absolute' }), /root/);
  assert.throws(() => resultJson({ ...result, state: 'sent' }), /start result is never sent/);
});

// ----------------------------------------------------------------------------------------------------- the switch

test('the mailbox writers are off by default: no request or result is pushed or claimed', async (t) => {
  const { bare, a, b } = await twoHosts(t, { writers: false });
  assert.equal(readMailboxWriters(a.h), false);

  assert.deepEqual(within(a, (context) => pushRequest(context, startRequest('st-1'))), { kind: 'off' });
  assert.deepEqual(within(b, (context) => pushResult(context, launching('st-1', { state: 'launched', thread: 'thread-9' }))), { kind: 'off' });
  assert.deepEqual(within(b, (context) => claim(context, launching('st-1'))), { kind: 'off' });

  for (const side of [a, b]) for (const folder of ['requests', 'results']) assert.equal(existsSync(path.join(clone(side), folder)), false, folder);
  assert.deepEqual(remoteFiles(bare).filter((file) => /^(requests|results)\//.test(file)), []);
});

test('the switch is "mailboxWriters" in the settings file: true turns the writers on, and any value but true or false fails', (t) => {
  const h = home(t);
  writeSettings({ h }, { mailboxWriters: true });
  assert.equal(readMailboxWriters(h), true);
  writeSettings({ h }, { mailboxWriters: false });
  assert.equal(readMailboxWriters(h), false);
  writeSettings({ h }, { mailboxWriters: 'yes' });
  assert.throws(() => readMailboxWriters(h), /"mailboxWriters".*true or false/);
});

// ------------------------------------------------------------------------------------------------ writes and reads

test('a request host-a writes and pushes is, once host-b pulls, a request for host-b; host-b\'s result comes back to host-a', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const request = startRequest('st-1');

  assert.deepEqual(within(a, (context) => pushRequest(context, request)), { kind: 'pushed', request });
  assert.ok(has(bare, 'requests/host-a/st-1.json'));

  pull(b);
  assert.deepEqual(within(b, (context) => requestsFor(context, 'host-b')), { kind: 'read', requests: [request], skipped: [] });
  assert.deepEqual(within(b, (context) => requestsFor(context, 'host-c')), { kind: 'read', requests: [], skipped: [] });

  const result = launching('st-1', { state: 'launched', thread: 'thread-9' });
  assert.deepEqual(within(b, (context) => pushResult(context, result)), { kind: 'pushed' });

  pull(a);
  assert.deepEqual(within(a, (context) => resultOf(context, 'host-b', 'st-1')), { kind: 'read', result, skipped: [] });
  assert.deepEqual(within(a, (context) => resultOf(context, 'host-b', 'st-2')), { kind: 'read', skipped: [] });
});

test('a write into the mailbox folder of another host is refused, and writes nothing', async (t) => {
  const { a } = await twoHosts(t);

  assert.throws(() => within(a, (context) => pushRequest(context, startRequest('st-1', { from: { host: 'host-b', thread: null } }))), /host-b/);
  assert.throws(() => within(a, (context) => pushResult(context, launching('st-1', { state: 'launched', thread: 'thread-9' }))), /host-b/);
  assert.throws(() => within(a, (context) => claim(context, launching('st-1'))), /host-b/);

  for (const folder of ['requests', 'results']) assert.equal(existsSync(path.join(clone(a), folder)), false, folder);
});

test('unreadable, foreign-version and misplaced records are skipped and reported, never thrown on', async (t) => {
  const { b } = await twoHosts(t);
  const good = startRequest('st-good');
  const put = (file: string, text: string): void => {
    mkdirSync(path.dirname(path.join(clone(b), file)), { recursive: true });
    writeFileSync(path.join(clone(b), file), text);
  };
  put('requests/host-a/st-good.json', requestJson(good));
  put('requests/host-a/st-broken.json', '{ not json');
  put('requests/host-a/st-v2.json', JSON.stringify({ ...startRequest('st-v2'), version: 2 }));
  put('requests/host-a/st-elsewhere.json', requestJson(startRequest('st-other')));
  put('requests/host-c/st-forged.json', requestJson(startRequest('st-forged')));
  put('results/host-b/st-v2.json', JSON.stringify({ ...launching('st-v2'), version: 2 }));
  put('requests/host-a/notes.txt', 'not a record\n');
  put('requests/stray.json', requestJson(startRequest('st-stray')));

  const read = within(b, (context) => requestsFor(context, 'host-b'));
  assert.equal(read.kind, 'read');
  assert.deepEqual(read.requests, [good]);
  assert.deepEqual(read.skipped?.map(({ file }) => file).sort(), [
    'requests/host-a/notes.txt',
    'requests/host-a/st-broken.json',
    'requests/host-a/st-elsewhere.json',
    'requests/host-a/st-v2.json',
    'requests/host-c/st-forged.json',
    'requests/stray.json',
  ]);
  for (const { problem } of read.skipped ?? []) assert.ok(problem.length > 0);

  const result = within(b, (context) => resultOf(context, 'host-b', 'st-v2'));
  assert.equal(result.kind, 'read');
  assert.equal(result.result, undefined);
  assert.deepEqual(result.skipped?.map(({ file, problem }) => [file, /version 1/.test(problem)]), [['results/host-b/st-v2.json', true]]);
});

// ---------------------------------------------------------------------------------------------------------- claims

test('a claim lands fast-forward on a remote that has not moved', async (t) => {
  const { bare, b } = await twoHosts(t);

  assert.deepEqual(within(b, (context) => claim(context, launching('st-1'))), { kind: 'claimed' });

  assert.deepEqual(parseResult(remoteText(bare, 'results/host-b/st-1.json')), launching('st-1'));
});

test('a claim whose push the remote rejects, as it moved with an unrelated commit, is made again on the new tip and lands', async (t) => {
  const { bare, b } = await twoHosts(t);
  const other = otherWriter(b, bare, 'requests/host-c/st-9.json', requestJson(startRequest('st-9', { from: { host: 'host-c', thread: null } })));
  const racing = otherPushesFirst(b, bare, other);

  assert.deepEqual(within(racing.side, (context) => claim(context, launching('st-1'))), { kind: 'claimed' });

  assert.ok(racing.ran(), 'the other writer pushed before the claim');
  assert.ok(has(bare, 'requests/host-c/st-9.json'));
  assert.deepEqual(parseResult(remoteText(bare, 'results/host-b/st-1.json')), launching('st-1'));
});

test('a claim fails when another writer changed the same result on the remote, and leaves nothing to push', async (t) => {
  const { bare, b } = await twoHosts(t);
  const theirs = launching('st-1', { at: '2026-12-12T10:01:00.000Z' });
  const other = otherWriter(b, bare, 'results/host-b/st-1.json', resultJson(theirs));
  const racing = otherPushesFirst(b, bare, other);
  const commits = commitCount(b);

  assert.deepEqual(within(racing.side, (context) => claim(context, launching('st-1'))), { kind: 'taken', result: theirs });

  assert.ok(racing.ran());
  assert.equal(commitCount(b), commits, 'the claim commit is still in the clone');
  pull(b);
  assert.deepEqual(parseResult(remoteText(bare, 'results/host-b/st-1.json')), theirs);
  assert.deepEqual(within(b, (context) => resultOf(context, 'host-b', 'st-1')), { kind: 'read', result: theirs, skipped: [] });
});

test('a claim whose push the remote rejects, as this host\'s own claim is on the new tip already, counts as landed', async (t) => {
  const { bare, b } = await twoHosts(t);
  const other = otherWriter(b, bare, 'results/host-b/st-1.json', resultJson(launching('st-1')));
  const racing = otherPushesFirst(b, bare, other);

  assert.deepEqual(within(racing.side, (context) => claim(context, launching('st-1'))), { kind: 'claimed' });

  assert.ok(racing.ran());
  assert.equal(git(b.h, bare, 'rev-parse', 'refs/heads/main'), git(b.h, other, 'rev-parse', 'HEAD'), 'the tip is the other writer\'s commit, with no second claim on it');
});

test('a failed claim leaves a commit not pushed yet and a pending write as they were, and nothing of the claim', async (t) => {
  const { bare, b } = await twoHosts(t);
  within(b, ({ store }) => void store.backlog.update(TASK.repo, TASK.slug, (text) => text.replace('Users cannot log in.', 'Users cannot sign in.')));
  const record = path.join(clone(b), `backlog/${encodeURIComponent(TASK.repo)}/fix-login.json`);
  writeFileSync(record, readFileSync(record, 'utf8').replace('Users cannot sign in.', 'Users cannot sign in at all.'));
  const head = git(b.h, clone(b), 'rev-parse', 'HEAD');
  assert.notEqual(head, git(b.h, bare, 'rev-parse', 'refs/heads/main'), 'the task write is pushed already');
  const status = git(b.h, clone(b), 'status', '--porcelain', '--untracked-files=all');
  const theirs = launching('st-1', { at: '2026-12-12T10:01:00.000Z' });
  const racing = otherPushesFirst(b, bare, otherWriter(b, bare, 'results/host-b/st-1.json', resultJson(theirs)));

  assert.deepEqual(within(racing.side, (context) => claim(context, launching('st-1'))), { kind: 'taken', result: theirs });

  assert.equal(git(b.h, clone(b), 'rev-parse', 'HEAD'), head);
  assert.equal(git(b.h, clone(b), 'status', '--porcelain', '--untracked-files=all'), status);
  assert.equal(existsSync(path.join(clone(b), 'results/host-b/st-1.json')), false);
  pull(b);
  assert.match(remoteText(bare, `backlog/${encodeURIComponent(TASK.repo)}/fix-login.json`), /Users cannot sign in at all\./);
  assert.deepEqual(parseResult(remoteText(bare, 'results/host-b/st-1.json')), theirs);
});

test('a claim holds no clone lock while its push runs, so a session write meanwhile does not wait for it', async (t) => {
  const { bare, b } = await twoHosts(t);
  const lock = `${clone(b)}.lock`;
  const seen = path.join(b.h, 'lock-during-push');
  const slow = wrapPushes(b, `if [ -e "${lock}" ]; then echo held >> "${seen}"; else echo free >> "${seen}"; fi; sleep 1`);

  assert.deepEqual(within(slow, (context) => claim(context, launching('st-1'))), { kind: 'claimed' });

  assert.equal(readFileSync(seen, 'utf8'), 'free\n');
  assert.deepEqual(parseResult(remoteText(bare, 'results/host-b/st-1.json')), launching('st-1'));
  assert.deepEqual(within(b, (context) => resultOf(context, 'host-b', 'st-1')), { kind: 'read', result: launching('st-1'), skipped: [] }, 'the clone is brought up to date');
});

test('a claim that landed is in the clone, so the launched result written after it is pushed with no conflict, though the sync after the claim failed', async (t) => {
  const { bare, b } = await twoHosts(t);
  const lost = wrapPushes(b, `"$REAL_GIT" "$@"; landed=$?; mv "${bare}" "${bare}-away"; exit $landed`);
  assert.deepEqual(within(lost, (context) => claim(context, launching('st-1'))), { kind: 'claimed' });
  renameSync(`${bare}-away`, bare);
  assert.deepEqual(parseResult(remoteText(bare, 'results/host-b/st-1.json')), launching('st-1'));

  const launched = launching('st-1', { state: 'launched', thread: 'thread-9' });

  assert.deepEqual(within(b, (context) => pushResult(context, launched)), { kind: 'pushed' });
  assert.deepEqual(parseResult(remoteText(bare, 'results/host-b/st-1.json')), launched);
  pull(b);
});

test('a claim that landed but could not be kept in the clone is followed by a launched result with no conflict, and a later sync is clean', async (t) => {
  const { bare, b } = await twoHosts(t);
  // The push lands, then the remote is gone, so the sync after it fails; and the claim cannot be committed here.
  const lost = wrapGit(
    b,
    ['*" push "*', `"$REAL_GIT" "$@"; landed=$?; mv "${bare}" "${bare}-away"; exit $landed`],
    ['*" ls-tree "*" HEAD "*"results/host-b/st-1.json"*', 'echo "broken by the test" >&2; exit 128'],
  );
  assert.deepEqual(within(lost, (context) => claim(context, launching('st-1'))), { kind: 'claimed' });
  renameSync(`${bare}-away`, bare);
  assert.equal(gitRan(b.h, clone(b), 'cat-file', '-e', 'HEAD:results/host-b/st-1.json').status === 0, false, 'the claim is kept in the clone');

  const launched = launching('st-1', { state: 'launched', thread: 'thread-9' });
  assert.deepEqual(within(b, (context) => pushResult(context, launched)), { kind: 'pushed' });

  pull(b);
  assert.deepEqual(parseResult(remoteText(bare, 'results/host-b/st-1.json')), launched);
  assert.equal(git(b.h, clone(b), 'rev-parse', 'HEAD'), git(b.h, bare, 'rev-parse', 'refs/heads/main'));
  assert.equal(git(b.h, clone(b), 'status', '--porcelain'), '');
});

test('a claim takes no result that is on the remote already, but this host\'s own claim as it pushes it', async (t) => {
  for (const [what, there] of [
    ['a final result', launching('st-1', { state: 'launched', thread: 'thread-0' })],
    ['another claim of this host', launching('st-1', { at: '2026-12-12T09:00:00.000Z' })],
  ] as const) {
    await t.test(what, async (t) => {
      const { bare, b } = await twoHosts(t);
      const other = otherWriter(b, bare, 'results/host-b/st-1.json', resultJson(there));
      git(b.h, other, 'push', '--quiet', '--no-verify', bare, 'HEAD:refs/heads/main');
      const tip = git(b.h, bare, 'rev-parse', 'refs/heads/main');

      assert.deepEqual(within(b, (context) => claim(context, launching('st-1'))), { kind: 'taken', result: there });

      assert.equal(git(b.h, bare, 'rev-parse', 'refs/heads/main'), tip);
    });
  }
});

test('a claim on a remote with no branch is not pushed', async (t) => {
  const { bare, b } = await twoHosts(t);
  git(b.h, bare, 'update-ref', '-d', 'refs/heads/main');

  const claimed = within(b, (context) => claim(context, launching('st-1')));

  assert.equal(claimed.kind, 'not-pushed');
  assert.equal(existsSync(path.join(clone(b), 'results/host-b/st-1.json')), false);
});

test('a claim whose git fails when it reads the result on the tip is not pushed, and does not throw', async (t) => {
  const { bare, b } = await twoHosts(t);
  const failing = wrapGit(b, ['*" ls-tree "*"results/host-b/st-1.json"*', 'echo "broken by the test" >&2; exit 128']);

  const claimed = within(failing, (context) => claim(context, launching('st-1')));

  assert.equal(claimed.kind, 'not-pushed');
  assert.equal(has(bare, 'results/host-b/st-1.json'), false);
});

test('a claim fails when the remote cannot be reached, and writes nothing', async (t) => {
  const { bare, b } = await twoHosts(t);
  const commits = commitCount(b);
  renameSync(bare, `${bare}-away`);

  const claimed = within(b, (context) => claim(context, launching('st-1')));

  assert.equal(claimed.kind, 'not-pushed');
  assert.match(claimed.reason ?? '', /Could not reach/);
  assert.equal(existsSync(path.join(clone(b), 'results/host-b/st-1.json')), false);
  assert.equal(commitCount(b), commits);
});

test('a claim is only of a claim state', async (t) => {
  const { b } = await twoHosts(t);
  assert.throws(() => within(b, (context) => claim(context, launching('st-1', { state: 'launched', thread: 'thread-9' }))), /launched/);
});

// --------------------------------------------------------------------------------------------- the start request

const reserveFor = (side: Side, host = 'host-b'): Start => {
  const reservation = within(side, (context) => reserveStart(context, TASK, { host, caller: 'caller-a', inPlace: false }));
  assert.equal(reservation.kind, 'reserved', JSON.stringify(reservation));
  return (reservation as { start: Start }).start;
};

const startLine = (id: string): string => `go fix-login@${APP_KEY} #start:${id}`;

const request = (side: Side, start: Start) =>
  within(side, (context) =>
    requestStart(context, { repo: TASK.repo, start, to: 'host-b', message: startLine(start.id), root: ROOT, thread: 'thread-a', putBack: () => putBack(context, TASK, start, undefined) }),
  );

function launchLog(side: Side, id: string): LaunchHistory {
  const read = withLaunchLog(side.h, id, (log) => log.read());
  assert.notEqual(read, 'busy');
  return (read as { value: LaunchHistory }).value;
}

const storedStart = (side: Side): Start | undefined =>
  within(side, ({ store }) => parseLedger((store.active.read(TASK.repo, TASK.slug) ?? store.backlog.read(TASK.repo, TASK.slug))?.text ?? '').location.start);

const requestFile = (id: string): string => `requests/host-a/${id}.json`;

test('t3Client is the entry point of a start request and of the MCP check', () => {
  assert.equal(t3Client.requestStart, requestStart);
  assert.equal(t3Client.checkMcpLaunch, checkMcpLaunch);
});

test('a start request records the mailbox path, then writes the request and pushes it, and host-b lists it', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = reserveFor(a);

  const requested = request(a, start);

  const expected: StartRequest = {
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
  };
  assert.deepEqual(requested, { kind: 'requested', request: expected });
  assert.deepEqual(launchLog(a, start.id), { path: 'mailbox', requestPushTried: true, attempts: [] });
  assert.deepEqual(parseRequest(remoteText(bare, requestFile(start.id))), expected);
  pull(b);
  assert.deepEqual(within(b, (context) => requestsFor(context, 'host-b')), { kind: 'read', requests: [expected], skipped: [] });
});

test('a crash after the path record leaves no request, and a retry writes it', async (t) => {
  const { bare, a } = await twoHosts(t);
  const start = reserveFor(a);
  const elsewhere = path.join(a.h, 'elsewhere');
  mkdirSync(elsewhere);
  mkdirSync(path.join(clone(a), 'requests'));
  symlinkSync(elsewhere, path.join(clone(a), 'requests/host-a'));

  assert.throws(() => request(a, start), /symbolic link/);

  assert.deepEqual(launchLog(a, start.id), { path: 'mailbox', requestPushTried: true, attempts: [] });
  assert.equal(existsSync(path.join(elsewhere, `${start.id}.json`)), false);
  assert.equal(has(bare, requestFile(start.id)), false);

  rmSync(path.join(clone(a), 'requests/host-a'));
  assert.equal(request(a, start).kind, 'requested');
  assert.ok(has(bare, requestFile(start.id)));
});

test('an id logged as going by MCP gets no request, and its reservation stays as it is', async (t) => {
  const { bare, a } = await twoHosts(t);
  const start = reserveFor(a);
  assert.equal(checkMcpLaunch(a.h, start.id), 'go');

  const refused = request(a, start);

  assert.equal(refused.kind, 'refused');
  assert.match(refused.reason ?? '', /MCP/);
  assert.equal(existsSync(path.join(clone(a), requestFile(start.id))), false);
  assert.equal(has(bare, requestFile(start.id)), false);
  assert.deepEqual(storedStart(a), start);
  assert.deepEqual(launchLog(a, start.id), { path: 'mcp', attempts: [] });
});

test('the MCP check refuses an id logged as going by the mailbox, and records MCP for any other', async (t) => {
  const { a } = await twoHosts(t);
  const start = reserveFor(a);
  assert.equal(request(a, start).kind, 'requested');

  assert.equal(checkMcpLaunch(a.h, start.id), 'mailbox');
  assert.deepEqual(launchLog(a, start.id), { path: 'mailbox', requestPushTried: true, attempts: [] });

  assert.equal(checkMcpLaunch(a.h, 'st-fresh'), 'go');
  assert.equal(checkMcpLaunch(a.h, 'st-fresh'), 'go');
  assert.deepEqual(launchLog(a, 'st-fresh'), { path: 'mcp', attempts: [] });
});

test('a start request whose push fails is refused: the request is removed here and the reservation put back', async (t) => {
  const { bare, a } = await twoHosts(t);
  const start = reserveFor(a);
  renameSync(bare, `${bare}-away`);

  const refused = request(a, start);

  assert.equal(refused.kind, 'refused');
  assert.match(refused.reason ?? '', /Could not reach/);
  assert.equal(existsSync(path.join(clone(a), requestFile(start.id))), false);
  assert.equal(storedStart(a), undefined, 'the fresh reservation is dropped');
  assert.deepEqual(launchLog(a, start.id), { path: 'mailbox', requestPushTried: true, attempts: [] });

  renameSync(`${bare}-away`, bare);
  pull(a);
  assert.equal(has(bare, requestFile(start.id)), false);
});

test('a start request whose push the remote rejects, and is seen unchanged after, is refused and put back', async (t) => {
  const { bare, a } = await twoHosts(t);
  const start = reserveFor(a);
  const rejecting = wrapPushes(a, 'echo " ! [rejected]        HEAD -> main (non-fast-forward)" >&2; exit 1');

  const refused = request(rejecting, start);

  assert.equal(refused.kind, 'refused');
  assert.equal(existsSync(path.join(clone(a), requestFile(start.id))), false);
  assert.equal(storedStart(a), undefined, 'the fresh reservation is dropped');
  assert.equal(has(bare, requestFile(start.id)), false);
});

test('a start request whose push fails with no refusal in git\'s words is unknown, though the remote is seen unchanged', async (t) => {
  const { bare, a } = await twoHosts(t);
  const start = reserveFor(a);
  const hungUp = wrapPushes(a, 'echo "fatal: the remote end hung up unexpectedly" >&2; exit 128');

  const unknown = request(hungUp, start);

  assert.equal(unknown.kind, 'unknown');
  assert.deepEqual(storedStart(a), start);
  assert.equal(has(bare, requestFile(start.id)), false);
});

test('a start request whose push may have landed is unknown: the request and the reservation are kept', async (t) => {
  const { bare, a } = await twoHosts(t);
  const start = reserveFor(a);
  const lost = wrapPushes(a, `"$REAL_GIT" "$@"; mv "${bare}" "${bare}-away"; exit 1`);

  const unknown = request(lost, start);

  assert.equal(unknown.kind, 'unknown');
  assert.match(unknown.reason ?? '', /may be on the remote/);
  assert.equal(existsSync(path.join(clone(a), requestFile(start.id))), false, 'a request the remote may lack is in the clone');
  assert.deepEqual(storedStart(a), start);
  renameSync(`${bare}-away`, bare);
  assert.ok(has(bare, requestFile(start.id)), 'the push did not land, so the test proves nothing');
});

test('a start request that is refused leaves nothing another sync could push meanwhile', async (t) => {
  const { bare, a } = await twoHosts(t);
  const start = reserveFor(a);
  // gh is asked again, and while it runs another sync commits everything the clone holds and pushes it; then gh fails.
  git(a.h, clone(a), 'config', '--unset-all', 'ledger.checkedPrivate');
  const otherSync = [
    `"${REAL_GIT}" -C "${clone(a)}" add -A -f`,
    `"${REAL_GIT}" -C "${clone(a)}" -c user.name=test -c user.email=test@example.com commit --quiet --no-verify -m "another sync" || true`,
    `"${REAL_GIT}" -C "${clone(a)}" push --quiet --no-verify "${bare}" HEAD:refs/heads/main`,
  ];
  writeFileSync(path.join(a.h, 'stub-bin/gh'), ['#!/bin/sh', ...otherSync, 'echo "gh: not logged in" >&2', 'exit 4', ''].join('\n'));

  const refused = request(a, start);

  assert.equal(refused.kind, 'refused');
  assert.equal(has(bare, requestFile(start.id)), false);
  assert.equal(gitRan(a.h, clone(a), 'cat-file', '-e', `HEAD:${requestFile(start.id)}`).status === 0, false);
  assert.equal(existsSync(path.join(clone(a), requestFile(start.id))), false);
  assert.equal(storedStart(a), undefined, 'the fresh reservation is dropped');
});

test('a retry after an unknown push is never refused while offline, as the request may be on the remote', async (t) => {
  const { bare, a } = await twoHosts(t);
  const start = reserveFor(a);
  assert.equal(request(wrapPushes(a, `"$REAL_GIT" "$@"; mv "${bare}" "${bare}-away"; exit 1`), start).kind, 'unknown');

  const retry = request(a, start);

  assert.equal(retry.kind, 'unknown');
  assert.deepEqual(storedStart(a), start);
  renameSync(`${bare}-away`, bare);
  assert.ok(has(bare, requestFile(start.id)));
});

test('a retry of a start request rewrites the same request file', async (t) => {
  const { bare, a } = await twoHosts(t);
  const start = reserveFor(a);
  assert.equal(request(a, start).kind, 'requested');
  a.clock.advance(60_000);

  const again = request(a, start);

  assert.equal(again.kind, 'requested');
  assert.equal(again.request?.at, T0, 'the retry keeps the request as it was written first');
  assert.deepEqual(remoteFiles(bare).filter((file) => file.startsWith('requests/')), [requestFile(start.id)]);
  assert.deepEqual(parseRequest(remoteText(bare, requestFile(start.id))), again.request);
});

test('the start request is behind the writers switch: off, it records no path and writes nothing', async (t) => {
  const { bare, a } = await twoHosts(t, { writers: false });
  const start = reserveFor(a);

  assert.deepEqual(request(a, start), { kind: 'off' });

  assert.deepEqual(launchLog(a, start.id), { attempts: [] });
  assert.equal(has(bare, requestFile(start.id)), false);
});

// -------------------------------------------------------------------------------------------- stores without git

function storeSide(t: TestContext, storage: 'file' | 'sqlite'): Side {
  const h = home(t);
  writeSettings({ h }, { storage, host: 'host-a', mailboxWriters: true });
  const open = (): LedgerStore => (storage === 'file' ? fileStore(ledgerPaths(h)) : sqliteStore(ledgerPaths(h)));
  const side: Side = { h, env: { ...process.env, HOME: h }, clock: fakeClock(T0), open };
  within(side, ({ store }) => void store.backlog.create(TASK.repo, TASK.slug, ledgerText({ slug: TASK.slug })));
  return side;
}

function noMailbox(side: Side): void {
  const unsupported = { kind: 'unsupported' };
  const start = reserveFor(side, 'host-b');
  assert.deepEqual(within(side, (context) => pushRequest(context, startRequest('st-1'))), unsupported);
  assert.deepEqual(within(side, (context) => pushResult(context, launching('st-1', { host: 'host-a', state: 'launched', thread: 'thread-9' }))), unsupported);
  assert.deepEqual(within(side, (context) => requestsFor(context, 'host-a')), unsupported);
  assert.deepEqual(within(side, (context) => resultOf(context, 'host-b', 'st-1')), unsupported);
  assert.deepEqual(within(side, (context) => claim(context, launching('st-1', { host: 'host-a' }))), unsupported);
  assert.deepEqual(request(side, start), unsupported);
  assert.deepEqual(launchLog(side, start.id), { attempts: [] });
  assert.equal(readFileSync(path.join(side.h, '.claude/ledger-settings.json'), 'utf8').includes('mailboxWriters'), true);
}

test('a file store has no mailbox: every mailbox function reports unsupported', (t) => noMailbox(storeSide(t, 'file')));

test('a SQLite store has no mailbox: every mailbox function reports unsupported', { skip: noSqlite }, (t) => noMailbox(storeSide(t, 'sqlite')));
