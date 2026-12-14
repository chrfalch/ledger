import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { Console } from 'node:console';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileStore } from '../tools/ledger/file-store.js';
import { parseLedger, type Start } from '../tools/ledger/format.js';
import { gitStore } from '../tools/ledger/git-store.js';
import { messageJson, parseMessage, parseRequest, parseResult, requestJson, resultJson, sendRequestId, type MailboxMessage, type MailboxResult, type ResultState, type StartRequest } from '../tools/ledger/mailbox.js';
import { acknowledgeMessage, claim, messageOf, pushMessage, pushRequest, pushResult, requestsFor, resultOf } from '../tools/ledger/mailbox-store.js';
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

/** Host A, the requester, with the task fix-login, and host B, the target, on one remote; "mailboxWriters" is `writers`, true unless given. */
async function twoHosts(t: TestContext, { writers = true } = {}): Promise<{ bare: string; a: Side; b: Side }> {
  const bare = remote(t);
  const am = machine(t, bare);
  await setUpHere(am);
  writeSettings(am, { storage: 'git', host: 'host-a', mailboxWriters: writers });
  await ledgerOkHere(am, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
  await ledgerOkHere(am, 'store', 'sync');
  const bm = machine(t, bare);
  answerGh(bm.h, { visibility: 'PRIVATE', isEmpty: false });
  await setUpHere(bm);
  writeSettings(bm, { storage: 'git', host: 'host-b', mailboxWriters: writers });
  allowRemoteForTests(bare);
  const clock = fakeClock(T0);
  const sides = { bare, a: gitSide(am, clock), b: gitSide(bm, clock) };
  pull(sides.b);
  // Both machines run a ledger serve that takes requests (LLP 0004 "No mailbox"), as a start request needs.
  for (const [side, host] of [[sides.b, 'host-b'], [sides.a, 'host-a']] as const) {
    within(side, ({ store }) => store.hosts.write({ host, claims: [], repos: {}, mailbox: SERVING, writtenAt: T0 }));
    sync(side);
  }
  return sides;
}

const SERVING = { commit: 'a1b2c3d', since: T0 };

const sync = (side: Side): void => within(side, ({ paths }) => syncLedgers(paths, () => {}, { quiet: true }));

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

test('without the setting, the mailbox writers are off while a host record names no ledger commit: no request or result is pushed or claimed', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  for (const [side, host] of [[a, 'host-a'], [b, 'host-b']] as const) writeSettings(side, { storage: 'git', host });
  pull(b);
  assert.equal(readMailboxWriters(a.h), undefined);
  const off = { kind: 'off', cause: 'rollout', waitsFor: [{ host: 'host-a', why: 'no-commit' }, { host: 'host-b', why: 'no-commit' }] };

  assert.deepEqual(within(a, (context) => pushRequest(context, startRequest('st-1'))), off);
  assert.deepEqual(within(b, (context) => pushResult(context, launching('st-1', { state: 'launched', thread: 'thread-9' }), 'claim')), off);
  assert.deepEqual(within(b, (context) => claim(context, launching('st-1'))), off);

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
  assert.deepEqual(within(b, (context) => pushResult(context, result, 'claim-or-none')), { kind: 'pushed' });

  pull(a);
  assert.deepEqual(within(a, (context) => resultOf(context, 'host-b', 'st-1')), { kind: 'read', result, skipped: [] });
  assert.deepEqual(within(a, (context) => resultOf(context, 'host-b', 'st-2')), { kind: 'read', skipped: [] });
});

test('a write into the mailbox folder of another host is refused, and writes nothing', async (t) => {
  const { a } = await twoHosts(t);

  assert.throws(() => within(a, (context) => pushRequest(context, startRequest('st-1', { from: { host: 'host-b', thread: null } }))), /host-b/);
  assert.throws(() => within(a, (context) => pushResult(context, launching('st-1', { state: 'launched', thread: 'thread-9' }), 'claim')), /host-b/);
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

  assert.deepEqual(within(b, (context) => pushResult(context, launched, 'claim')), { kind: 'pushed' });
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
  assert.deepEqual(within(b, (context) => pushResult(context, launched, 'claim')), { kind: 'pushed' });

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

test('a start request that asks for a clone writes the clone as given, and no root', async (t) => {
  const { bare, a } = await twoHosts(t);
  const start = reserveFor(a);
  const clone = { url: 'https://github.com/me/app.git', folder: '/Users/b/repos/app' };

  const requested = within(a, (context) =>
    requestStart(context, { repo: TASK.repo, start, to: 'host-b', message: startLine(start.id), clone, thread: 'thread-a', putBack: () => putBack(context, TASK, start, undefined) }),
  );

  assert.equal(requested.kind, 'requested', JSON.stringify(requested));
  const onRemote = parseRequest(remoteText(bare, requestFile(start.id)));
  assert.ok(!('problem' in onRemote) && onRemote.kind === 'start', JSON.stringify(onRemote));
  assert.deepEqual('clone' in onRemote ? onRemote.clone : onRemote, clone);
  assert.equal('root' in onRemote, false);
});

test('a start request that names both a root and a clone, or neither, fails and pushes nothing', async (t) => {
  const { bare, a } = await twoHosts(t);
  const start = reserveFor(a);
  const common = { repo: TASK.repo, start, to: 'host-b', message: startLine(start.id), thread: 'thread-a' };
  const clone = { url: 'https://github.com/me/app.git', folder: '/Users/b/repos/app' };
  const places = [{ root: ROOT, clone }, {}] as unknown as ({ root: string } | { clone: typeof clone })[];

  for (const place of places) {
    assert.throws(() => within(a, (context) => requestStart(context, { ...common, ...place, putBack: () => putBack(context, TASK, start, undefined) })), /either a root or a clone/, JSON.stringify(place));
  }
  assert.equal(has(bare, requestFile(start.id)), false);
  assert.deepEqual(launchLog(a, start.id), { attempts: [] });
});

test('a request folder that is a symbolic link refuses the start before any push is logged: the reservation is put back', async (t) => {
  const { bare, a } = await twoHosts(t);
  const start = reserveFor(a);
  const elsewhere = path.join(a.h, 'elsewhere');
  mkdirSync(elsewhere);
  mkdirSync(path.join(clone(a), 'requests'));
  symlinkSync(elsewhere, path.join(clone(a), 'requests/host-a'));

  const refused = request(a, start);

  assert.equal(refused.kind, 'refused', JSON.stringify(refused));
  assert.match((refused as { reason: string }).reason, /symbolic link/);
  assert.equal(launchLog(a, start.id).requestPushTried, undefined, 'no push was tried, so none can have landed');
  assert.equal(storedStart(a), undefined, 'the reservation is put back');
  assert.equal(existsSync(path.join(elsewhere, `${start.id}.json`)), false);
  assert.equal(has(bare, requestFile(start.id)), false);
});

test('a start request is refused, and its reservation put back, while this machine or the target has no mailbox field', async (t) => {
  for (const host of ['host-a', 'host-b']) {
    const { bare, a } = await twoHosts(t);
    within(a, ({ store }) => store.hosts.write({ host, claims: [], repos: {}, writtenAt: T0 }));
    const start = reserveFor(a);

    const refused = request(a, start);

    assert.equal(refused.kind, 'refused', host);
    assert.match((refused as { reason: string }).reason, new RegExp(`${host} has no mailbox`), host);
    assert.equal(storedStart(a), undefined, host);
    assert.equal(has(bare, requestFile(start.id)), false, host);
  }
});

// ------------------------------------------------------------------------------------- results and what they replace

const expiredResult = (id: string): MailboxResult => ({ version: 1, id, kind: 'start', host: 'host-b', at: T1, state: 'expired' });

test('a result is written only over the state it expects: over none, over this host\'s claim, or either', async (t) => {
  const { bare, b } = await twoHosts(t);
  const launched = launching('st-1', { state: 'launched', thread: 'thread-9' });

  assert.deepEqual(within(b, (context) => pushResult(context, launched, 'claim')), { kind: 'taken' }, 'no claim to replace');
  assert.equal(has(bare, 'results/host-b/st-1.json'), false);

  assert.deepEqual(within(b, (context) => claim(context, launching('st-1'))), { kind: 'claimed' });
  assert.deepEqual(within(b, (context) => pushResult(context, expiredResult('st-1'), 'none')), { kind: 'taken', result: launching('st-1') });
  assert.deepEqual(parseResult(remoteText(bare, 'results/host-b/st-1.json')), launching('st-1'));

  assert.deepEqual(within(b, (context) => pushResult(context, launched, 'claim')), { kind: 'pushed' });
  assert.deepEqual(within(b, (context) => pushResult(context, launched, 'claim')), { kind: 'pushed' }, 'the same result again has landed');
  assert.deepEqual(within(b, (context) => pushResult(context, launching('st-1', { state: 'unknown' }), 'claim-or-none')), { kind: 'taken', result: launched });
  assert.deepEqual(parseResult(remoteText(bare, 'results/host-b/st-1.json')), launched);

  assert.deepEqual(within(b, (context) => pushResult(context, expiredResult('st-2'), 'none')), { kind: 'pushed' });
});

test('a push whose reply is lost has landed only when the tip still holds the record: a later change there is taken', async (t) => {
  const { bare, b } = await twoHosts(t);
  const theirResult = launching('st-1', { state: 'launched', thread: 'thread-x', at: T1 });
  const theirs = resultJson(theirResult);
  const other = path.join(b.h, 'other-writer');
  git(b.h, b.h, 'clone', '--quiet', bare, other);
  const text = path.join(b.h, 'their-result.json');
  writeFileSync(text, theirs);
  const mark = path.join(b.h, 'pushed-once');
  // The claim lands, another writer replaces it at once, and the claim's push reports a failure.
  const after = [
    `"$REAL_GIT" -C "${other}" fetch --quiet "${bare}" main`,
    `"$REAL_GIT" -C "${other}" reset --quiet --hard FETCH_HEAD`,
    `mkdir -p "${other}/results/host-b"`,
    `cp "${text}" "${other}/results/host-b/st-1.json"`,
    `"$REAL_GIT" -C "${other}" add -A -f`,
    `"$REAL_GIT" -C "${other}" -c user.name=test -c user.email=test@example.com commit --quiet --no-verify -m theirs`,
    `"$REAL_GIT" -C "${other}" push --quiet --no-verify "${bare}" HEAD:refs/heads/main`,
  ].join(' && ');
  const lost = wrapPushes(b, `[ -e "${mark}" ] || { touch "${mark}"; "$REAL_GIT" "$@" || exit 1; ${after}; exit 1; }`);

  const claimed = within(lost, (context) => claim(context, launching('st-1')));

  assert.equal(claimed.kind, 'taken', JSON.stringify(claimed));
  assert.deepEqual(parseResult(remoteText(bare, 'results/host-b/st-1.json')), theirResult);
});

test('a remote tip that git cannot read after a failed push is unknown, never a remote that moved or a push not made', async (t) => {
  const { b } = await twoHosts(t);
  const mark = path.join(b.h, 'pushed-once');
  const broken = wrapGit(
    b,
    ['*" push "*', `touch "${mark}"; echo "connection reset" >&2; exit 1`],
    ['*" rev-parse --verify --quiet refs/remotes/origin/"*', `[ ! -e "${mark}" ] || { echo "fatal: broken by the test" >&2; exit 128; }`],
  );

  const claimed = within(broken, (context) => claim(context, launching('st-1')));

  assert.equal(claimed.kind, 'unknown', JSON.stringify(claimed));
});

test('a tracking ref whose commit git cannot read, after a failed push, is unknown, never a remote with no branch', async (t) => {
  const { b } = await twoHosts(t);
  const mark = path.join(b.h, 'pushed-once');
  const ref = path.join(clone(b), '.git/refs/remotes/origin/main');
  const broken = wrapGit(
    b,
    ['*" push "*', `touch "${mark}"; echo "connection reset" >&2; exit 1`],
    ['*" fetch "*', `[ ! -e "${mark}" ] || { "$REAL_GIT" "$@"; echo 1234567890123456789012345678901234567890 > "${ref}"; exit 0; }`],
  );

  const claimed = within(broken, (context) => claim(context, launching('st-1')));

  assert.equal(claimed.kind, 'unknown', JSON.stringify(claimed));
});

test('an ordinary sync whose read of the tracking ref fails stops with what git said, never as a remote with no branch', async (t) => {
  const { b } = await twoHosts(t);
  const broken = wrapGit(b, ['*" rev-parse --verify --quiet refs/remotes/origin/"*', 'echo "fatal: broken by the test" >&2; exit 128']);

  assert.throws(() => sync(broken), /broken by the test/);
});

/** Shell text that has the plain clone `other` push `file` as the record at `at` in it, on top of the remote's tip. */
function otherWritesOnTip(bare: string, other: string, file: string, at: string): string {
  return [
    `"$REAL_GIT" -C "${other}" fetch --quiet "${bare}" main`,
    `"$REAL_GIT" -C "${other}" reset --quiet --hard FETCH_HEAD`,
    `mkdir -p "${path.dirname(path.join(other, at))}"`,
    `cp "${file}" "${path.join(other, at)}"`,
    `"$REAL_GIT" -C "${other}" add -A -f`,
    `"$REAL_GIT" -C "${other}" -c user.name=test -c user.email=test@example.com commit --quiet --no-verify -m theirs`,
    `"$REAL_GIT" -C "${other}" push --quiet --no-verify "${bare}" HEAD:refs/heads/main`,
  ].join(' && ');
}

test('the copy of a claim kept in the clone never replaces a later result that a pull brought in first', async (t) => {
  const { bare, b } = await twoHosts(t);
  const other = path.join(b.h, 'other-writer');
  git(b.h, b.h, 'clone', '--quiet', bare, other);
  const launched = launching('st-1', { state: 'launched', thread: 'thread-9' });
  const text = path.join(b.h, 'launched.json');
  writeFileSync(text, resultJson(launched));
  const mark = path.join(b.h, 'pushed-once');
  // The claim lands; its launched result is published, and a pull brings that into the clone, before the claim is kept there.
  const published = `${otherWritesOnTip(bare, other, text, 'results/host-b/st-1.json')} && "$REAL_GIT" -C "${clone(b)}" pull --quiet --ff-only "${bare}" main`;
  const racing = wrapPushes(b, `[ -e "${mark}" ] || { touch "${mark}"; "$REAL_GIT" "$@" || exit 1; ${published}; exit 0; }`);

  assert.equal(within(racing, (context) => claim(context, launching('st-1'))).kind, 'claimed');

  assert.deepEqual(parseResult(readFileSync(path.join(clone(b), 'results/host-b/st-1.json'), 'utf8')), launched);
  assert.deepEqual(parseResult(remoteText(bare, 'results/host-b/st-1.json')), launched);
});

test('a push whose reply is lost, with the remote branch gone before the push is checked, is unknown', async (t) => {
  const { bare, b } = await twoHosts(t);
  const mark = path.join(b.h, 'pushed-once');
  const lost = wrapPushes(b, `[ -e "${mark}" ] || { touch "${mark}"; "$REAL_GIT" "$@" || exit 1; "$REAL_GIT" --git-dir="${bare}" update-ref -d refs/heads/main; exit 1; }`);

  const claimed = within(lost, (context) => claim(context, launching('st-1')));

  assert.equal(claimed.kind, 'unknown', JSON.stringify(claimed));
});

test('the copy kept in the clone never overwrites a later result in its working tree that is not committed yet', async (t) => {
  const { b } = await twoHosts(t);
  const later = resultJson(launching('st-1', { state: 'launched', thread: 'thread-9' }));
  const file = path.join(clone(b), 'results/host-b/st-1.json');
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, later);

  assert.equal(within(b, (context) => claim(context, launching('st-1'))).kind, 'claimed');

  assert.equal(readFileSync(file, 'utf8'), later);
});

test('a result push that landed, then finds the record changed and is refused when it pushes again, is unknown, never not pushed', async (t) => {
  const { bare, b } = await twoHosts(t);
  assert.equal(within(b, (context) => claim(context, launching('st-1'))).kind, 'claimed');
  const other = path.join(b.h, 'other-writer');
  git(b.h, b.h, 'clone', '--quiet', bare, other);
  const text = path.join(b.h, 'their-claim.json');
  writeFileSync(text, resultJson(launching('st-1', { at: T1 })));
  const [once, twice] = [path.join(b.h, 'pushed-once'), path.join(b.h, 'pushed-twice')];
  // The first push lands, a claim replaces it at once and its reply is lost; the remote refuses the second.
  const replaced = otherWritesOnTip(bare, other, text, 'results/host-b/st-1.json');
  const refused = `echo " ! [rejected]        main -> main (fetch first)" >&2; exit 1`;
  const wrapped = wrapPushes(b, `if [ ! -e "${once}" ]; then touch "${once}"; "$REAL_GIT" "$@" || exit 1; ${replaced}; exit 1; elif [ ! -e "${twice}" ]; then touch "${twice}"; ${refused}; fi`);

  const pushed = within(wrapped, (context) => pushResult(context, launching('st-1', { state: 'launched', thread: 'thread-9' }), 'claim'));

  assert.equal(pushed.kind, 'unknown', JSON.stringify(pushed));
  assert.ok(existsSync(twice), 'the second push was tried');
});

test('a request folder that is a symbolic link, once a push of the request was logged, is unknown: the reservation is kept', async (t) => {
  const { a } = await twoHosts(t);
  const start = reserveFor(a);
  assert.equal(request(wrapPushes(a, 'echo "connection reset" >&2; exit 1'), start).kind, 'unknown');
  const elsewhere = path.join(a.h, 'elsewhere');
  mkdirSync(elsewhere);
  mkdirSync(path.join(clone(a), 'requests'), { recursive: true });
  symlinkSync(elsewhere, path.join(clone(a), 'requests/host-a'));

  const retry = request(a, start);

  assert.equal(retry.kind, 'unknown', JSON.stringify(retry));
  assert.match((retry as { reason: string }).reason, /symbolic link/);
  assert.deepEqual(storedStart(a), start);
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

  assert.deepEqual(request(a, start), { kind: 'off', cause: 'setting' });

  assert.deepEqual(launchLog(a, start.id), { attempts: [] });
  assert.equal(has(bare, requestFile(start.id)), false);
});

// ------------------------------------------------------------------------------------------------------------ sends

const SEND_ID = sendRequestId(TASK, 'thread-9', 'msg-1');
const SEND_FILE = `results/host-b/${SEND_ID}.json`;
const REFUSED_BY_T3 = 'No running T3 Code server uses it';

const sendResult = (state: ResultState, extra: Partial<MailboxResult> = {}): MailboxResult => ({ version: 1, id: SEND_ID, kind: 'send', host: 'host-b', at: T0, state, ...extra });
const sending = (attempt: number, extra: Partial<MailboxResult> = {}): MailboxResult => sendResult('sending', { attempt, ...extra });
const failedSend = (attempt: number, extra: Partial<MailboxResult> = {}): MailboxResult => sendResult('failed', { attempt, error: REFUSED_BY_T3, ...extra });

const tipOf = (side: Side, bare: string): string => git(side.h, bare, 'rev-parse', 'refs/heads/main');

/** Has a plain clone in the HOME of `side` push `text` as `file` onto the remote's tip, as another writer would, and gives the new tip. */
function putOnRemote(side: Side, bare: string, file: string, text: string): string {
  const other = path.join(side.h, 'tip-writer');
  if (!existsSync(other)) git(side.h, side.h, 'clone', '--quiet', bare, other);
  git(side.h, other, 'fetch', '--quiet', 'origin');
  git(side.h, other, 'reset', '--quiet', '--hard', 'origin/main');
  mkdirSync(path.dirname(path.join(other, file)), { recursive: true });
  writeFileSync(path.join(other, file), text);
  git(side.h, other, 'add', '-A', '-f');
  git(side.h, other, 'commit', '--quiet', '--no-verify', '-m', `another writer writes ${file}`);
  git(side.h, other, 'push', '--quiet', '--no-verify', bare, 'HEAD:refs/heads/main');
  return tipOf(side, bare);
}

test('each next attempt of a send re-claims this host\'s own failed result of the attempt before, up to the 3rd', async (t) => {
  const { bare, b } = await twoHosts(t);

  for (const attempt of [1, 2, 3]) {
    assert.deepEqual(within(b, (context) => claim(context, sending(attempt))), { kind: 'claimed' }, `the claim of attempt ${attempt}`);
    assert.deepEqual(parseResult(remoteText(bare, SEND_FILE)), sending(attempt));
    assert.deepEqual(within(b, (context) => pushResult(context, failedSend(attempt), 'claim')), { kind: 'pushed' }, `the failure of attempt ${attempt}`);
  }

  assert.deepEqual(parseResult(remoteText(bare, SEND_FILE)), failedSend(3));
  assert.throws(() => within(b, (context) => claim(context, sending(4))), /at most 3/);
  assert.deepEqual(within(b, (context) => resultOf(context, 'host-b', SEND_ID)), { kind: 'read', result: failedSend(3), skipped: [] }, 'each record is kept in the clone');
  assert.equal(git(b.h, clone(b), 'rev-parse', 'HEAD'), tipOf(b, bare));
  assert.equal(git(b.h, clone(b), 'status', '--porcelain'), '');
});

test('a send claim takes no other result on the tip, and pushes nothing', async (t) => {
  const { bare, b } = await twoHosts(t);
  const cases: [string, MailboxResult, MailboxResult][] = [
    ['a first claim over a failed result', failedSend(1), sending(1)],
    ['a failed result of another host', failedSend(1, { host: 'host-c' }), sending(2)],
    ['a failed result two attempts before', failedSend(1), sending(3)],
    ['a failed result of the same attempt', failedSend(2), sending(2)],
    ['a failed result with no attempt count', sendResult('failed', { error: REFUSED_BY_T3 }), sending(2)],
    ['a sent result', sendResult('sent', { attempt: 1 }), sending(2)],
    ['an unknown result', sendResult('unknown', { attempt: 1, reason: 'no reply' }), sending(2)],
    ['a denied result', sendResult('denied', { check: 'the thread is not the task\'s' }), sending(1)],
    ['an expired result', sendResult('expired'), sending(1)],
    ['this host\'s claim of the attempt before, at the same time', sending(1), sending(2)],
    ['this host\'s claim of the same attempt at another time', sending(2, { at: '2026-12-12T09:00:00.000Z' }), sending(2)],
    ['the claim of another host', sending(1, { host: 'host-c' }), sending(1)],
  ];
  for (const [what, there, claimed] of cases) {
    const tip = putOnRemote(b, bare, SEND_FILE, resultJson(there));

    assert.deepEqual(within(b, (context) => claim(context, claimed)), { kind: 'taken', result: there }, what);

    assert.equal(tipOf(b, bare), tip, what);
  }
});

test('a later attempt\'s claim finds no failed result to re-claim on a tip that holds none, and pushes nothing', async (t) => {
  const { bare, b } = await twoHosts(t);
  const tip = tipOf(b, bare);

  assert.deepEqual(within(b, (context) => claim(context, sending(2))), { kind: 'released' });

  assert.equal(tipOf(b, bare), tip);
  assert.equal(has(bare, SEND_FILE), false);
});

test('a send claim names its attempt', async (t) => {
  const { b } = await twoHosts(t);
  assert.throws(() => within(b, (context) => claim(context, sendResult('sending'))), /attempt/);
});

test('a send outcome replaces only this host\'s own sending claim of the same attempt', async (t) => {
  const { bare, b } = await twoHosts(t);
  const outcomes = [sendResult('sent', { attempt: 1, delivery: 'answered' }), failedSend(1), sendResult('unknown', { attempt: 1, reason: 'no reply' })];
  for (const outcome of outcomes) {
    for (const [what, there] of [
      ['the claim of another attempt', sending(2)],
      ['the claim of another host', sending(1, { host: 'host-c' })],
      ['this host\'s own failed result of the same attempt', failedSend(1, { at: T1 })],
    ] as const) {
      const tip = putOnRemote(b, bare, SEND_FILE, resultJson(there));
      assert.deepEqual(within(b, (context) => pushResult(context, outcome, 'claim')), { kind: 'taken', result: there }, `${outcome.state} over ${what}`);
      assert.equal(tipOf(b, bare), tip);
    }

    putOnRemote(b, bare, SEND_FILE, resultJson(sending(1)));
    assert.deepEqual(within(b, (context) => pushResult(context, outcome, 'claim')), { kind: 'pushed' }, outcome.state);
    assert.deepEqual(parseResult(remoteText(bare, SEND_FILE)), outcome);
  }
});

test('a send outcome goes over no result only where it may, and names its attempt', async (t) => {
  const { bare, b } = await twoHosts(t);
  const other = sendRequestId(TASK, 'thread-9', 'msg-2');
  const sent = sendResult('sent', { id: other, attempt: 1 });

  assert.deepEqual(within(b, (context) => pushResult(context, sent, 'claim')), { kind: 'taken' });
  assert.deepEqual(within(b, (context) => pushResult(context, sent, 'claim-or-none')), { kind: 'pushed' }, 'the log proves the attempt');
  assert.deepEqual(parseResult(remoteText(bare, `results/host-b/${other}.json`)), sent);

  for (const state of ['sent', 'unknown'] as const) {
    assert.throws(() => within(b, (context) => pushResult(context, sendResult(state, { reason: 'no reply' }), 'claim-or-none')), /attempt/, state);
  }
  assert.throws(() => within(b, (context) => pushResult(context, failedSend(4), 'claim')), /at most 3/);
});

// --------------------------------------------------------------------------------------------------------- messages

const WAKE: MailboxMessage = { version: 1, id: 'wake-1', kind: 'wake', task: { repo: APP_KEY, slug: 'child' }, parent: { repo: APP_KEY, slug: 'fix-login' }, revision: 'abc1234def' };
const ACK: MailboxMessage = { version: 1, id: 'ack-wake-1', kind: 'ack', task: WAKE.task, parent: WAKE.parent, of: 'wake-1' };

test('a message lands in this host\'s folder under messages/, and is kept in the clone', async (t) => {
  const { bare, a } = await twoHosts(t);

  assert.deepEqual(within(a, (context) => pushMessage(context, WAKE)), { kind: 'pushed', message: WAKE });

  assert.deepEqual(parseMessage(remoteText(bare, 'messages/host-a/wake-1.json')), WAKE);
  assert.deepEqual(within(a, (context) => messageOf(context, 'host-a', 'wake-1')), { kind: 'read', message: WAKE, skipped: [] });
  assert.deepEqual(within(a, (context) => messageOf(context, 'host-a', 'wake-2')), { kind: 'read', skipped: [] });
});

test('the first message written for an id is kept: a second write with other text pushes nothing and gives the first', async (t) => {
  const { bare, a } = await twoHosts(t);
  const other: MailboxMessage = { ...WAKE, revision: 'fff0000aaa' };
  within(a, (context) => pushMessage(context, WAKE));
  const tip = tipOf(a, bare);

  assert.deepEqual(within(a, (context) => pushMessage(context, other)), { kind: 'pushed', message: WAKE }, 'as the clone holds it');
  assert.equal(tipOf(a, bare), tip);

  const onlyRemote: MailboxMessage = { ...WAKE, id: 'wake-2' };
  const remoteTip = putOnRemote(a, bare, 'messages/host-a/wake-2.json', messageJson(onlyRemote));
  assert.deepEqual(within(a, (context) => pushMessage(context, { ...other, id: 'wake-2' })), { kind: 'pushed', message: onlyRemote }, 'as only the remote holds it');
  assert.equal(tipOf(a, bare), remoteTip);
  assert.deepEqual(parseMessage(remoteText(bare, 'messages/host-a/wake-2.json')), onlyRemote);
});

test('an acknowledgement is written once, in this host\'s folder, however often it is written', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  within(a, (context) => pushMessage(context, WAKE));
  pull(b);

  assert.deepEqual(within(b, (context) => acknowledgeMessage(context, WAKE)), { kind: 'pushed', message: ACK });
  const tip = tipOf(b, bare);
  assert.deepEqual(within(b, (context) => acknowledgeMessage(context, WAKE)), { kind: 'pushed', message: ACK });

  assert.equal(tipOf(b, bare), tip, 'the second write pushes nothing');
  assert.deepEqual(remoteFiles(bare).filter((file) => file.startsWith('messages/')), ['messages/host-a/wake-1.json', 'messages/host-b/ack-wake-1.json']);
  pull(a);
  assert.deepEqual(within(a, (context) => messageOf(context, 'host-b', 'ack-wake-1')), { kind: 'read', message: ACK, skipped: [] });
});

test('the send and message writers are behind the writers switch too', async (t) => {
  const { bare, a, b } = await twoHosts(t, { writers: false });
  const off = { kind: 'off', cause: 'setting' };

  assert.deepEqual(within(b, (context) => claim(context, sending(1))), off);
  assert.deepEqual(within(b, (context) => claim(context, sending(2))), off);
  assert.deepEqual(within(b, (context) => pushResult(context, sendResult('sent', { attempt: 1 }), 'claim')), off);
  assert.deepEqual(within(a, (context) => pushMessage(context, WAKE)), off);
  assert.deepEqual(within(b, (context) => acknowledgeMessage(context, WAKE)), off);

  for (const side of [a, b]) for (const folder of ['results', 'messages']) assert.equal(existsSync(path.join(clone(side), folder)), false, folder);
  assert.deepEqual(remoteFiles(bare).filter((file) => /^(results|messages)\//.test(file)), []);
});

test('a file store has no messages: the message writers and reader report unsupported', (t) => {
  const side = storeSide(t, 'file');
  const unsupported = { kind: 'unsupported' };
  assert.deepEqual(within(side, (context) => pushMessage(context, WAKE)), unsupported);
  assert.deepEqual(within(side, (context) => acknowledgeMessage(context, WAKE)), unsupported);
  assert.deepEqual(within(side, (context) => messageOf(context, 'host-a', 'wake-1')), unsupported);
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
  assert.deepEqual(within(side, (context) => pushResult(context, launching('st-1', { host: 'host-a', state: 'launched', thread: 'thread-9' }), 'claim')), unsupported);
  assert.deepEqual(within(side, (context) => requestsFor(context, 'host-a')), unsupported);
  assert.deepEqual(within(side, (context) => resultOf(context, 'host-b', 'st-1')), unsupported);
  assert.deepEqual(within(side, (context) => claim(context, launching('st-1', { host: 'host-a' }))), unsupported);
  assert.deepEqual(request(side, start), unsupported);
  assert.deepEqual(launchLog(side, start.id), { attempts: [] });
  assert.equal(readFileSync(path.join(side.h, '.claude/ledger-settings.json'), 'utf8').includes('mailboxWriters'), true);
}

test('a file store has no mailbox: every mailbox function reports unsupported', (t) => noMailbox(storeSide(t, 'file')));

test('a SQLite store has no mailbox: every mailbox function reports unsupported', { skip: noSqlite }, (t) => noMailbox(storeSide(t, 'sqlite')));
