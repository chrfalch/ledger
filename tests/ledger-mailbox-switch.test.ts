// LLP 0004 "Rollout": with no "mailboxWriters" setting, the mailbox writers turn on once every host record names a
// ledger commit that contains the floor, the last change to the mailbox record formats.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { Console } from 'node:console';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { setLocationBullet } from '../tools/ledger/edit.js';
import type { Start } from '../tools/ledger/format.js';
import { gitStore } from '../tools/ledger/git-store.js';
import { parseHostRecord, type HostRecord } from '../tools/ledger/hosts.js';
import { parseResult, type MailboxTask } from '../tools/ledger/mailbox.js';
import { serveMailbox } from '../tools/ledger/mailbox-pickup.js';
import { reportRequests } from '../tools/ledger/mailbox-report.js';
import { noMailboxWriter } from '../tools/ledger/mailbox-store.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import { Collected, inRun } from '../tools/ledger/run-io.js';
import type { SendT3 } from '../tools/ledger/send-request.js';
import { requestStart } from '../tools/ledger/start-request.js';
import { putBack, reserveStart, type StartTask } from '../tools/ledger/start-reservation.js';
import type { LedgerStore } from '../tools/ledger/store.js';
import { allowRemoteForTests, syncLedgers } from '../tools/ledger/sync.js';
import type { Context } from '../tools/ledger/write.js';
import { REPO } from './helpers.js';
import { fakeClock, git, LEDGER_BIN, ledgerText, ok, type FakeClock } from './ledger-core-fixtures.js';
import { answerGh, APP_KEY, ledgerOkHere, machine, quietEnv, remote, remoteFiles, remoteText, runHere, setUpHere, type Machine } from './ledger-git-fixtures.js';
import { writeSettings } from './ledger-other-machines-shared.js';

const T0 = '2026-12-13T10:00:00.000Z';
const REAL_GIT = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();

type Side = { h: string; env: NodeJS.ProcessEnv; clock: FakeClock; open: () => LedgerStore; m: Machine };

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

const gitSide = (m: Machine, clock: FakeClock, env: NodeJS.ProcessEnv = {}): Side => ({
  h: m.h,
  env: { ...quietEnv(m), ...env },
  clock,
  open: () => gitStore(ledgerPaths(m.h), { backgroundSync: false }),
  m,
});

const sync = (side: Side): void => within(side, ({ paths }) => syncLedgers(paths, () => {}, { quiet: true }));

const gate = (side: Side) => within(side, (context) => noMailboxWriter(context));

const rollout = (...waitsFor: unknown[]) => ({ kind: 'off', cause: 'rollout', waitsFor });

// ------------------------------------------------------------------------------------------------- the checkout

/**
 * A stand-in ledger checkout, and its commits by their short ids: `floor` follows `old`, `after` follows `floor`, and
 * `aside` branches off `old`. Its origin holds them all; `deployedElsewhere` adds one there that only a fetch brings.
 */
type Checkout = { repo: string; origin: string; env: NodeJS.ProcessEnv; old: string; floor: string; after: string; aside: string; deployedElsewhere: () => string };

/** A ledger checkout the ancestry check runs in, in place of this one, with its own floor. */
function ledgerCheckout(h: string): Checkout {
  const repo = path.join(h, 'ledger-checkout');
  const origin = path.join(h, 'ledger-origin.git');
  mkdirSync(repo);
  git(h, repo, 'init', '--quiet', '-b', 'main');
  const commit = (folder: string, message: string): string => {
    git(h, folder, 'commit', '--quiet', '--allow-empty', '-m', message);
    return git(h, folder, 'rev-parse', '--short=7', 'HEAD');
  };
  const old = commit(repo, 'old');
  const floor = commit(repo, 'floor');
  const after = commit(repo, 'after');
  git(h, repo, 'checkout', '--quiet', '-b', 'aside', old);
  const aside = commit(repo, 'aside');
  git(h, h, 'init', '--quiet', '--bare', '-b', 'main', origin);
  git(h, repo, 'remote', 'add', 'origin', origin);
  git(h, repo, 'push', '--quiet', 'origin', 'main', 'aside');
  let deploys = 0;
  const deployedElsewhere = (): string => {
    const elsewhere = path.join(h, `ledger-elsewhere-${++deploys}`);
    git(h, h, 'clone', '--quiet', origin, elsewhere);
    const newer = commit(elsewhere, `deployed elsewhere ${deploys}`);
    git(h, elsewhere, 'push', '--quiet', 'origin', 'HEAD:main');
    return newer;
  };
  const env = { LEDGER_TEST_LEDGER_REPO: repo, LEDGER_TEST_MAILBOX_FLOOR: git(h, repo, 'rev-parse', floor) };
  return { repo, origin, env, old, floor, after, aside, deployedElsewhere };
}

/** One machine, host-a, with git storage, the given "mailboxWriters" setting, and the stand-in checkout. */
async function oneHost(t: TestContext, writers?: boolean): Promise<{ side: Side; checkout: Checkout }> {
  const bare = remote(t);
  const m = machine(t, bare);
  await setUpHere(m);
  writeSettings(m, { storage: 'git', host: 'host-a', ...(writers === undefined ? {} : { mailboxWriters: writers }) });
  allowRemoteForTests(bare);
  const checkout = ledgerCheckout(m.h);
  return { side: gitSide(m, fakeClock(T0), checkout.env), checkout };
}

/** Writes a host record for each host, with the ledger commit given, or none for undefined. */
function hostsAt(side: Side, commits: Record<string, string | undefined>): void {
  within(side, ({ store }) => {
    for (const [host, ledgerCommit] of Object.entries(commits)) {
      const record: HostRecord = { host, claims: [], repos: {}, ...(ledgerCommit === undefined ? {} : { ledgerCommit }), writtenAt: T0 };
      store.hosts.write(record);
    }
  });
}

// ------------------------------------------------------------------------------------------------------ the gate

test('with no setting, the writers are on once every host record names a commit that contains the floor', async (t) => {
  const { side, checkout } = await oneHost(t);
  hostsAt(side, { 'host-a': checkout.floor, 'host-b': checkout.after });

  assert.equal(gate(side), undefined);
});

test('with no setting, a host whose commit does not contain the floor keeps the writers off, and is named', async (t) => {
  const { side, checkout } = await oneHost(t);
  hostsAt(side, { 'host-a': checkout.after, 'host-b': checkout.old, 'host-c': checkout.aside });

  assert.deepEqual(gate(side), rollout({ host: 'host-b', why: 'lacks-floor', commit: checkout.old }, { host: 'host-c', why: 'lacks-floor', commit: checkout.aside }));
});

test('with no setting, a host record that names no ledger commit keeps the writers off', async (t) => {
  const { side, checkout } = await oneHost(t);
  hostsAt(side, { 'host-a': checkout.after, 'host-b': undefined });

  assert.deepEqual(gate(side), rollout({ host: 'host-b', why: 'no-commit' }));
});

test('with no setting, a commit this checkout does not know keeps the writers off', async (t) => {
  const { side, checkout } = await oneHost(t);
  hostsAt(side, { 'host-a': checkout.after, 'host-b': '0123abc' });

  assert.deepEqual(gate(side), rollout({ host: 'host-b', why: 'unknown', commit: '0123abc' }));
});

test("with no setting, this machine's own record counts too", async (t) => {
  const { side, checkout } = await oneHost(t);
  hostsAt(side, { 'host-a': checkout.old, 'host-b': checkout.after });

  assert.deepEqual(gate(side), rollout({ host: 'host-a', why: 'lacks-floor', commit: checkout.old }));
});

test('with no setting and no host record in the store, the writers are off', async (t) => {
  const { side } = await oneHost(t);

  assert.deepEqual(gate(side), rollout());
});

test('"mailboxWriters": true turns the writers on with an old host; false turns them off with every host ready', async (t) => {
  const forcedOn = await oneHost(t, true);
  hostsAt(forcedOn.side, { 'host-a': forcedOn.checkout.after, 'host-b': forcedOn.checkout.old });
  assert.equal(gate(forcedOn.side), undefined);

  const forcedOff = await oneHost(t, false);
  hostsAt(forcedOff.side, { 'host-a': forcedOff.checkout.after, 'host-b': forcedOff.checkout.after });
  assert.deepEqual(gate(forcedOff.side), { kind: 'off', cause: 'setting' });
});

type GitWord = 'merge-base' | 'rev-parse' | 'fetch';

/**
 * `side` with a git that notes each merge-base, rev-parse and fetch it runs in the stand-in checkout, and fails one with
 * exit 2 while `fail` has made it fail.
 */
function countedGit(side: Side, checkout: Checkout): { side: Side; calls: (word: GitWord) => number; fail: (word: GitWord) => void; heal: (word: GitWord) => void } {
  const folder = path.join(side.h, 'counting-git');
  mkdirSync(folder);
  const calls = path.join(folder, 'calls');
  const failing = (word: GitWord): string => path.join(folder, `fail-${word}`);
  const script = [
    '#!/bin/sh',
    `case " $* " in *"${checkout.repo}"*)`,
    '  for word in merge-base rev-parse fetch; do',
    `    case " $* " in *" $word "*) echo "$word" >> "${calls}"; [ -e "${folder}/fail-$word" ] && exit 2 ;; esac`,
    '  done ;;',
    'esac',
    `exec "${REAL_GIT}" "$@"`,
    '',
  ];
  writeFileSync(path.join(folder, 'git'), script.join('\n'));
  chmodSync(path.join(folder, 'git'), 0o755);
  const counted = { ...side, env: { ...side.env, PATH: `${folder}${path.delimiter}${side.env.PATH ?? ''}` } };
  return {
    side: counted,
    calls: (word) => (existsSync(calls) ? readFileSync(calls, 'utf8').split('\n').filter((line) => line === word).length : 0),
    fail: (word) => writeFileSync(failing(word), ''),
    heal: (word) => rmSync(failing(word)),
  };
}

test('git is asked once in a process for each commit it answers for, however often the gate runs', async (t) => {
  const { side, checkout } = await oneHost(t);
  hostsAt(side, { 'host-a': checkout.floor, 'host-b': checkout.after, 'host-c': checkout.old });
  const counted = countedGit(side, checkout);

  for (let run = 0; run < 3; run++) assert.equal(gate(counted.side)?.kind, 'off');

  assert.equal(counted.calls('merge-base'), 3, 'one call for each of the three commits');
});

test('a check git cannot answer keeps the writers off with its own reason, and is asked again on the next run', async (t) => {
  const { side, checkout } = await oneHost(t);
  hostsAt(side, { 'host-a': checkout.floor, 'host-b': checkout.after });
  const counted = countedGit(side, checkout);
  counted.fail('merge-base');

  const unchecked = rollout({ host: 'host-a', why: 'unchecked', commit: checkout.floor }, { host: 'host-b', why: 'unchecked', commit: checkout.after });
  assert.deepEqual(gate(counted.side), unchecked);
  assert.deepEqual(gate(counted.side), unchecked);
  assert.equal(counted.calls('merge-base'), 4, 'a failed check is never kept');

  counted.heal('merge-base');
  assert.equal(gate(counted.side), undefined);
  assert.equal(gate(counted.side), undefined);
  assert.equal(counted.calls('merge-base'), 6, 'an answer is kept');
});

test('a branch whose hex name a host names as its commit counts for nothing: only a commit whose id starts with it does', async (t) => {
  const { side, checkout } = await oneHost(t);
  git(side.h, checkout.repo, 'branch', '0123abc', checkout.after);
  hostsAt(side, { 'host-a': checkout.after, 'host-b': '0123abc' });

  assert.deepEqual(gate(side), rollout({ host: 'host-b', why: 'unknown', commit: '0123abc' }));
});

test('a commit git cannot look up, as when rev-parse fails, is unchecked, not unknown, and nothing is fetched for it', async (t) => {
  const { side, checkout } = await oneHost(t);
  hostsAt(side, { 'host-a': checkout.after });
  const counted = countedGit(side, checkout);
  counted.fail('rev-parse');

  assert.deepEqual(gate(counted.side), rollout({ host: 'host-a', why: 'unchecked', commit: checkout.after }));
  assert.equal(counted.calls('fetch'), 0);
});

test('a commit this checkout lacks, deployed elsewhere, is fetched once and then counts', async (t) => {
  const { side, checkout } = await oneHost(t);
  const newer = checkout.deployedElsewhere();
  hostsAt(side, { 'host-a': checkout.after, 'host-b': newer });
  const counted = countedGit(side, checkout);

  assert.equal(gate(counted.side), undefined);
  assert.equal(gate(counted.side), undefined);

  assert.equal(counted.calls('fetch'), 1);
});

test('a commit no fetch brings stays unknown: it is fetched for once in a process, and each other unknown commit once too', async (t) => {
  const { side, checkout } = await oneHost(t);
  hostsAt(side, { 'host-a': checkout.after, 'host-b': '0123abc' });
  const counted = countedGit(side, checkout);

  assert.deepEqual(gate(counted.side), rollout({ host: 'host-b', why: 'unknown', commit: '0123abc' }));
  assert.deepEqual(gate(counted.side), rollout({ host: 'host-b', why: 'unknown', commit: '0123abc' }));
  assert.equal(counted.calls('fetch'), 1, 'not again for the same commit');

  hostsAt(side, { 'host-b': '0456def' });
  assert.deepEqual(gate(counted.side), rollout({ host: 'host-b', why: 'unknown', commit: '0456def' }));
  assert.equal(counted.calls('fetch'), 2, 'once for a new unknown commit');
});

test('a fetch that fails leaves a commit unknown, and the writers off', async (t) => {
  const { side, checkout } = await oneHost(t);
  const newer = checkout.deployedElsewhere();
  hostsAt(side, { 'host-a': checkout.after, 'host-b': newer });
  const counted = countedGit(side, checkout);
  counted.fail('fetch');

  assert.deepEqual(gate(counted.side), rollout({ host: 'host-b', why: 'unknown', commit: newer }));
  assert.equal(counted.calls('fetch'), 1);
});

test('in this ledger checkout, the floor is a commit that HEAD contains and d134c1e, the launch log change, does not', async (t) => {
  // A shallow checkout may lack either commit, and the gate would fetch from the real remote for it.
  if (git(REPO, REPO, 'rev-parse', '--is-shallow-repository') === 'true') return t.skip('this ledger checkout is shallow, so it may lack the floor or d134c1e');
  const bare = remote(t);
  const m = machine(t, bare);
  await setUpHere(m);
  writeSettings(m, { storage: 'git', host: 'host-a' });
  const side = gitSide(m, fakeClock(T0));
  const head = git(m.h, REPO, 'rev-parse', '--short=7', 'HEAD');

  hostsAt(side, { 'host-a': head, 'host-b': '92abf18' });
  assert.equal(gate(side), undefined);

  hostsAt(side, { 'host-b': 'd134c1e' });
  assert.deepEqual(gate(side), rollout({ host: 'host-b', why: 'lacks-floor', commit: 'd134c1e' }));
});

// --------------------------------------------------------------------------------------------------- the commands

const noneOf = (stdout: string): string => (JSON.parse(stdout) as { none: string }).none;

test('ledger mailbox pickup names the host the mailbox waits for, and why', async (t) => {
  const { side, checkout } = await oneHost(t);
  hostsAt(side, { 'host-a': checkout.after, 'host-b': checkout.old });

  const ran = await runHere(side.m, ['mailbox', 'pickup', '--json'], { env: side.env });

  assert.equal(noneOf(ok(ran)), `No request was picked up: the mailbox waits for host-b, whose ledger commit ${checkout.old} does not contain ${checkout.floor}.`);
});

test('ledger mailbox report names each host the mailbox waits for, and why', async (t) => {
  const { side, checkout } = await oneHost(t);
  hostsAt(side, { 'host-a': undefined, 'host-b': checkout.old, 'host-c': '0123abc', 'host-d': checkout.after });

  const ran = await runHere(side.m, ['mailbox', 'report', '--json'], { env: side.env });

  assert.equal(
    noneOf(ok(ran)),
    'No request was reported on: the mailbox waits for host-a, whose host record names no ledger commit, ' +
      `and for host-b, whose ledger commit ${checkout.old} does not contain ${checkout.floor}, ` +
      "and for host-c, whose ledger commit 0123abc is unknown to this machine's ledger checkout.",
  );
});

test('ledger mailbox pickup says when a commit could not be checked against the floor', async (t) => {
  const { side, checkout } = await oneHost(t);
  hostsAt(side, { 'host-a': checkout.after });
  const counted = countedGit(side, checkout);
  counted.fail('merge-base');

  const ran = await runHere(side.m, ['mailbox', 'pickup', '--json'], { env: counted.side.env });

  assert.equal(
    noneOf(ok(ran)),
    `No request was picked up: the mailbox waits for host-a, whose ledger commit ${checkout.after} could not be checked against ${checkout.floor} in this machine's ledger checkout.`,
  );
});

test('ledger mailbox pickup with no host record in the store says the mailbox waits for one', async (t) => {
  const { side } = await oneHost(t);

  const ran = await runHere(side.m, ['mailbox', 'pickup', '--json'], { env: side.env });

  assert.equal(noneOf(ok(ran)), 'No request was picked up: the mailbox waits for a host record, and the store has none.');
});

// ------------------------------------------------------------------------------------------- ledger serve, end to end

const TASK: StartTask = { repo: APP_KEY, slug: 'fix-login' };
/** An active task of A whose ledger records the requesting thread, so a report send to it passes "Trust". */
const OWN: MailboxTask = { repo: APP_KEY, slug: 'parent-task' };
const REQUESTER_THREAD = 'thread-a';

/** A t3 on the PATH of `m` that adds projects, lists no thread, and starts one for each message, which it notes in $HOME/t3-starts. */
function t3OnPath(m: Machine): () => string[] {
  const starts = path.join(m.h, 't3-starts');
  const script = [
    '#!/bin/sh',
    'case "$1 $2" in',
    '  "thread start")',
    '    case " $* " in *" --help "*) exit 0 ;; esac',
    `    cat >> "${starts}"; echo >> "${starts}"`,
    `    printf '{"threadId":"thread-%s"}\\n' "$(grep -c . "${starts}")" ;;`,
    '  "project add") ;;',
    `  "thread list") echo '[]' ;;`,
    '  *) echo "t3: unexpected $*" >&2; exit 2 ;;',
    'esac',
    '',
  ];
  writeFileSync(path.join(m.h, 'stub-bin', 't3'), script.join('\n'));
  chmodSync(path.join(m.h, 'stub-bin', 't3'), 0o755);
  return () => (existsSync(starts) ? readFileSync(starts, 'utf8').split('\n').filter((line) => line !== '') : []);
}

/** Starts bin/ledger serve for `m` with `env`, and gives the process once it says where it listens. */
async function serving(t: TestContext, m: Machine, env: NodeJS.ProcessEnv) {
  const child = spawn(LEDGER_BIN, ['serve', '--port', '0'], { cwd: m.h, env, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGKILL');
    await once(child, 'exit');
  });
  let [stdout, stderr] = ['', ''];
  child.stderr?.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
  await new Promise<void>((resolve, reject) => {
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
      if (/http:\/\/127\.0\.0\.1:\d+/.test(stdout)) resolve();
    });
    child.on('exit', (code) => reject(new Error(`ledger serve exited ${code}: ${stderr}`)));
  });
  // On macOS a watch starts on another thread after watch() returns, and a change before then is not reported.
  await delay(300);
  return { child, output: () => `${stdout}${stderr}` };
}

async function until(check: () => boolean, what: string, output: () => string): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (!check()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}; serve printed:\n${output()}`);
    await delay(50);
  }
}

const remoteRecord = (bare: string, host: string): HostRecord | undefined =>
  remoteFiles(bare).includes(`hosts/${host}.json`) ? parseHostRecord(remoteText(bare, `hosts/${host}.json`)) : undefined;

/** `env` with a git whose every push fails, as with no network. */
function withFailingPush(h: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const folder = path.join(h, 'failing-push');
  mkdirSync(folder, { recursive: true });
  const script = ['#!/bin/sh', `case " $* " in *" push "*) echo "fatal: unable to access the remote: Could not resolve host" >&2; exit 128 ;; esac`, `exec "${REAL_GIT}" "$@"`, ''];
  writeFileSync(path.join(folder, 'git'), script.join('\n'));
  chmodSync(path.join(folder, 'git'), 0o755);
  return { ...env, PATH: `${folder}${path.delimiter}${env.PATH ?? ''}` };
}

test("serve's mailbox field, written or removed while a push fails, is pushed on the next try, though the clone holds the change already", async (t) => {
  const { side, checkout } = await oneHost(t);
  const { bare } = side.m;
  const served = { ...side, env: { ...side.env, LEDGER_TEST_COMMIT: checkout.after } };
  hostsAt(served, { 'host-a': checkout.after });
  sync(served);
  const offline = withFailingPush(side.h, served.env);

  within(served, (context) => {
    const mailbox = serveMailbox(context) ?? assert.fail('git storage has a mailbox');
    const tryOffline = (work: () => void): void => inRun({ env: offline, console: new Console(new Collected()), clock: served.clock }, work);

    assert.throws(() => tryOffline(() => mailbox.open()), /unable to access/);
    assert.equal(remoteRecord(bare, 'host-a')?.mailbox, undefined, 'the write did not land');
    mailbox.open();
    assert.deepEqual(remoteRecord(bare, 'host-a')?.mailbox, { commit: checkout.after, since: T0 });

    assert.throws(() => tryOffline(() => mailbox.close()), /unable to access/);
    assert.notEqual(remoteRecord(bare, 'host-a')?.mailbox, undefined, 'the removal did not land');
    mailbox.close();
    assert.equal(remoteRecord(bare, 'host-a')?.mailbox, undefined);
  });
});

/**
 * Waits until `pid`, a ledger serve, has run no mailbox command for 1.5 s, longer than its debounce of a store change,
 * so a change made next starts a pickup rather than meeting one that still runs. With `pickupFirst`, it waits for one
 * to run first. A pgrep that fails or is missing fails the wait, as it cannot tell.
 */
async function idle(pid: number, output: () => string, { pickupFirst = false } = {}): Promise<void> {
  const deadline = Date.now() + 30_000;
  let [seen, quietSince] = [!pickupFirst, Date.now()];
  while (!seen || Date.now() - quietSince < 1_500) {
    assert.ok(Date.now() < deadline, `serve never ${seen ? 'went idle' : 'ran a pickup'}; it printed:\n${output()}`);
    const { status, error } = spawnSync('pgrep', ['-f', '-P', String(pid), 'mailbox (pickup|report)']);
    assert.ok(status === 0 || status === 1, `pgrep could not tell whether serve runs a mailbox command: ${error?.message ?? `exit ${status}`}`);
    if (status === 0) [seen, quietSince] = [true, Date.now()];
    await delay(50);
  }
}

test('a ledger serve that starts while a host keeps the mailbox off opens it after the pull that clears it, and launches a start once, which A reports once', { timeout: 180_000 }, async (t) => {
  const bare = remote(t);
  const am = machine(t, bare);
  await setUpHere(am);
  writeSettings(am, { storage: 'git', host: 'host-a' });
  await ledgerOkHere(am, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
  await ledgerOkHere(am, 'store', 'sync');
  const bm = machine(t, bare);
  answerGh(bm.h, { visibility: 'PRIVATE', isEmpty: false });
  await setUpHere(bm);
  writeSettings(bm, { storage: 'git', host: 'host-b' });
  allowRemoteForTests(bare);
  const checkout = ledgerCheckout(am.h);
  // Real time, as the serve process runs on it and judges each deadline by it.
  const clock = fakeClock(new Date().toISOString());
  const [a, b] = [gitSide(am, clock, checkout.env), gitSide(bm, clock, checkout.env)];
  const record = (host: string, ledgerCommit: string, fields: Partial<HostRecord> = {}): HostRecord => ({ host, claims: [], repos: {}, ledgerCommit, writtenAt: clock.now().toISOString(), ...fields });
  // B's record is from before its deploy; A runs a ledger from before the floor.
  sync(b);
  within(b, ({ store }) => store.hosts.write(record('host-b', checkout.old, { repos: { [APP_KEY]: bm.app } })));
  sync(b);
  sync(a);
  within(a, ({ store }) => {
    const own = setLocationBullet(setLocationBullet(ledgerText({ slug: OWN.slug }), 'host', 'host-a') ?? '', 'thread', REQUESTER_THREAD);
    store.active.write(OWN.repo, OWN.slug, own ?? assert.fail('no ## Location'));
    store.hosts.write(record('host-a', checkout.old));
  });
  sync(a);
  const starts = t3OnPath(bm);

  const served = await serving(t, bm, { ...b.env, LEDGER_TEST_COMMIT: checkout.after });

  const started = remoteRecord(bare, 'host-b');
  assert.equal(started?.ledgerCommit, checkout.after, 'serve writes the commit it runs from as it starts');
  assert.deepEqual(started?.repos, { [APP_KEY]: bm.app }, 'and keeps the rest of the record');
  assert.equal(started?.mailbox, undefined, 'host-a keeps the mailbox off');

  // A is deployed and its serve takes requests too, as a requester's must; only B's serve runs here.
  within(a, ({ store }) => store.hosts.write(record('host-a', checkout.floor, { mailbox: { commit: checkout.floor, since: clock.now().toISOString() } })));
  sync(a);
  await ledgerOkHere(bm, 'store', 'pull');
  await until(() => remoteRecord(bare, 'host-b')?.mailbox !== undefined, 'the mailbox field', served.output);
  assert.equal(remoteRecord(bare, 'host-b')?.mailbox?.commit, checkout.after);
  await idle(served.child.pid ?? assert.fail('no pid'), served.output);

  sync(a);
  const reservation = within(a, (context) => reserveStart(context, TASK, { host: 'host-b', caller: 'caller-a', inPlace: false }));
  assert.equal(reservation.kind, 'reserved', JSON.stringify(reservation));
  const { start } = reservation as { start: Start };
  const requested = within(a, (context) =>
    requestStart(context, { repo: TASK.repo, start, to: 'host-b', message: `go fix-login@${APP_KEY} #start:${start.id}`, root: bm.app, thread: REQUESTER_THREAD, putBack: () => putBack(context, TASK, start, undefined) }),
  );
  assert.equal(requested.kind, 'requested', JSON.stringify(requested));

  await ledgerOkHere(bm, 'store', 'pull');
  const resultFile = `results/host-b/${start.id}.json`;
  const launched = (): boolean => {
    if (!remoteFiles(bare).includes(resultFile)) return false;
    const read = parseResult(remoteText(bare, resultFile));
    return !('problem' in read) && read.state === 'launched' && read.thread === 'thread-1';
  };
  await until(launched, 'the launched result', served.output);
  // A change from A, which B's next pull brings, so serve picks up again after the launch.
  within(a, ({ store }) => store.hosts.write(record('host-a', checkout.floor, { mailbox: { commit: checkout.floor, since: clock.now().toISOString() }, writtenAt: new Date().toISOString() })));
  sync(a);
  await ledgerOkHere(bm, 'store', 'pull');
  await idle(served.child.pid ?? assert.fail('no pid'), served.output, { pickupFirst: true });
  assert.equal(starts().length, 1, `one thread start: ${JSON.stringify(starts())}`);
  assert.match(starts()[0], new RegExp(`#start:${start.id}$`));

  served.child.kill('SIGTERM');
  const [code] = (await once(served.child, 'exit')) as [number | null];
  assert.equal(code, 0, served.output());

  sync(a);
  const sent: { thread: string; text: string }[] = [];
  const t3: SendT3 = {
    deliverMessage: (thread, text) => {
      sent.push({ thread, text });
      return { kind: 'sent', delivery: 'queued' };
    },
  };
  for (let run = 0; run < 2; run++) within(a, (context) => reportRequests(context, a.clock.now(), { t3 }));

  assert.equal(sent.length, 1, JSON.stringify(sent));
  assert.equal(sent[0].thread, REQUESTER_THREAD);
  assert.match(sent[0].text, new RegExp(`the start request ${start.id} for fix-login@.* on host-b was launched in thread thread-1\\.`));
});
