// LLP 0004 "At most once per start id", "Trust" and "Deadlines and reports": the target's pickup of start requests.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { Console } from 'node:console';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setLocationBullet } from '../tools/ledger/edit.js';
import { parseLedger, startText, type Start } from '../tools/ledger/format.js';
import { replaceGitForTests, type GitRunner } from '../tools/ledger/git.js';
import { gitStore } from '../tools/ledger/git-store.js';
import { parseResult, requestJson, type MailboxResult, type StartRequest } from '../tools/ledger/mailbox.js';
import { launchLogFile, messageSha256, withLaunchLog, type LaunchHistory } from '../tools/ledger/mailbox-local.js';
import { pickUpStarts, type PickupT3 } from '../tools/ledger/mailbox-pickup.js';
import { claim, pushRequest } from '../tools/ledger/mailbox-store.js';
import { tidyMailbox } from '../tools/ledger/mailbox-tidy.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import { cloneUrl } from '../tools/ledger/repo-clone.js';
import { Collected, inRun } from '../tools/ledger/run-io.js';
import { requestStart } from '../tools/ledger/start-request.js';
import { dropStart, holdsTask, isAbsentStart, markArrived, putBack, reserveStart, type StartTask } from '../tools/ledger/start-reservation.js';
import { arriveTask, startTask, type ArriveResult, type StartTaskT3 } from '../tools/ledger/start-task.js';
import { startMarker } from '../tools/ledger/start-marker.js';
import type { LedgerStore } from '../tools/ledger/store.js';
import type { ThreadModel } from '../tools/ledger/t3-client.js';
import { allowRemoteForTests, syncLedgers } from '../tools/ledger/sync.js';
import type { Context } from '../tools/ledger/write.js';
import { fakeClock, git, ok, runInProcessWith, type FakeClock } from './ledger-core-fixtures.js';
import { answerGh, APP_KEY, ledgerOkHere, machine, plainClone, pushFrom, quietEnv, remote, remoteFiles, remoteText, setUpHere, type Machine } from './ledger-git-fixtures.js';
import { writeSettings } from './ledger-other-machines-shared.js';

const T0 = '2026-12-12T10:00:00.000Z';
const TASK: StartTask = { repo: APP_KEY, slug: 'fix-login' };
const MINUTE = 60_000;
const MODULE = path.resolve(import.meta.dirname, '../tools/ledger/mailbox-local.ts');

// ----------------------------------------------------------------------------------------------------------- sides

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

const gitSide = (m: Machine, clock: FakeClock): Side => ({ h: m.h, env: quietEnv(m), clock, open: () => gitStore(ledgerPaths(m.h), { backgroundSync: false }), m });

const pull = (side: Side): void => within(side, ({ paths }) => syncLedgers(paths, () => {}, { quiet: true }));

/**
 * Host A, the requester, with the task fix-login, and host B, the target, whose host record names its checkout of the
 * task's repo; both on one remote and one clock. B's writers are on unless `targetWriters` is false.
 */
async function twoHosts(t: TestContext, { targetWriters = true } = {}): Promise<{ bare: string; a: Side; b: Side }> {
  const bare = remote(t);
  const am = machine(t, bare);
  await setUpHere(am);
  writeSettings(am, { storage: 'git', host: 'host-a', mailboxWriters: true });
  await ledgerOkHere(am, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
  await ledgerOkHere(am, 'store', 'sync');
  const bm = machine(t, bare);
  answerGh(bm.h, { visibility: 'PRIVATE', isEmpty: false });
  await setUpHere(bm);
  writeSettings(bm, { storage: 'git', host: 'host-b', mailboxWriters: targetWriters });
  allowRemoteForTests(bare);
  const clock = fakeClock(T0);
  const a = gitSide(am, clock);
  const b = gitSide(bm, clock);
  pull(b);
  // Both run a ledger serve that takes requests (LLP 0004 "No mailbox"); B's record names its checkout of the repo.
  within(b, ({ store }) => store.hosts.write({ host: 'host-b', claims: [], repos: { [APP_KEY]: bm.app }, mailbox: SERVING, writtenAt: T0 }));
  sync(b);
  within(a, ({ store }) => store.hosts.write({ host: 'host-a', claims: [], repos: {}, mailbox: SERVING, writtenAt: T0 }));
  sync(a);
  return { bare, a, b };
}

const SERVING = { commit: 'a1b2c3d', since: T0 };

const sync = (side: Side): void => within(side, ({ paths }) => syncLedgers(paths, () => {}, { quiet: true }));

const startLine = (id: string, slug = TASK.slug): string => `go ${slug}@${APP_KEY} #start:${id}`;

function reserveFor(side: Side, { host = 'host-b', caller = 'caller-a' } = {}): Start {
  const reservation = within(side, (context) => reserveStart(context, TASK, { host, caller, inPlace: false }));
  assert.equal(reservation.kind, 'reserved', JSON.stringify(reservation));
  return (reservation as { start: Start }).start;
}

/** A reserves the task for B and requests its start there, as t3Client does; B pulls the request. */
function requested(a: Side, b: Side): Start {
  const start = reserveFor(a);
  const sent = within(a, (context) =>
    requestStart(context, { repo: TASK.repo, start, to: 'host-b', message: startLine(start.id), root: b.m.app, thread: 'thread-a', putBack: () => putBack(context, TASK, start, undefined) }),
  );
  assert.equal(sent.kind, 'requested', JSON.stringify(sent));
  pull(b);
  return start;
}

/** A request A pushes as it is given, past requestStart's own checks, as a forger or a broken requester would. */
function forged(a: Side, b: Side, id: string, fields: Partial<StartRequest> & { clone?: { url: string; folder: string } } = {}): void {
  const now = a.clock.now().getTime();
  const at = new Date(now).toISOString();
  const base = { version: 1, kind: 'start', id, from: { host: 'host-a', thread: 'thread-a' }, to: 'host-b', at, deadline: new Date(now + 10 * MINUTE).toISOString(), repo: APP_KEY, message: startLine(id) };
  const request = ('clone' in fields ? { ...base, ...fields } : { ...base, root: b.m.app, ...fields }) as StartRequest;
  const pushed = within(a, (context) => pushRequest(context, request));
  assert.equal(pushed.kind, 'pushed', JSON.stringify(pushed));
  pull(b);
}

const resultFile = (id: string): string => `results/host-b/${id}.json`;

function resultOn(bare: string, id: string): MailboxResult | undefined {
  if (!remoteFiles(bare).includes(resultFile(id))) return undefined;
  const read = parseResult(remoteText(bare, resultFile(id)));
  assert.ok(!('problem' in read), JSON.stringify(read));
  return read;
}

function launchLog(side: Side, id: string): LaunchHistory {
  const read = withLaunchLog(side.h, id, (log) => log.read());
  assert.notEqual(read, 'busy');
  return (read as { value: LaunchHistory }).value;
}

const storedStart = (side: Side): Start | undefined =>
  within(side, ({ store }) => parseLedger((store.active.read(TASK.repo, TASK.slug) ?? store.backlog.read(TASK.repo, TASK.slug))?.text ?? '').location.start);

// ------------------------------------------------------------------------------------------------------------ t3

type FakeThread = { threadId: string; root: string; message: string };

/** A t3 that keeps the threads it starts, finds a start's thread by its marker, and can be made to fail or to run `during` a call. */
function fakeT3() {
  const threads: FakeThread[] = [];
  /** The provider and model of each thread start, undefined for one with neither. */
  const models: (ThreadModel | undefined)[] = [];
  const added: string[] = [];
  const lookedIn: string[] = [];
  const state = {
    lookups: 0,
    /** Runs inside a thread start, once the thread exists; a throw from it is a crash before the thread id is logged. */
    duringStart: undefined as (() => void) | undefined,
    duringAdd: undefined as (() => void) | undefined,
    noThreadId: false,
    lookupFails: false,
    addFails: false,
    /** The project id t3 gives with each thread it starts, when it gives one. */
    projectId: undefined as string | undefined,
  };
  const t3: PickupT3 = {
    startThread: (root, message, opts) => {
      const threadId = `thread-${threads.length + 1}`;
      threads.push({ threadId, root, message });
      models.push(opts?.model);
      state.duringStart?.();
      if (state.noThreadId) return { kind: 'unknown', message: 't3 timed out' };
      return { kind: 'started', threadId, ...(state.projectId === undefined ? {} : { projectId: state.projectId }) };
    },
    findStartThread: (root, id) => {
      state.lookups += 1;
      lookedIn.push(root);
      if (state.lookupFails) return { kind: 'unknown', message: 't3 timed out' };
      const found = threads.find((thread) => thread.root === root && startMarker(id).test(thread.message));
      return found === undefined ? { kind: 'none' } : { kind: 'found', threadId: found.threadId };
    },
    addProject: (root) => {
      added.push(root);
      state.duringAdd?.();
      return state.addFails ? { kind: 'failed', exitCode: 1, message: 'Workspace root does not exist.' } : { kind: 'added' };
    },
  };
  return { t3, threads, models, added, state, lookedIn };
}

const pickUp = (side: Side, t3: PickupT3) => within(side, (context) => pickUpStarts(context, { t3 }));

// ------------------------------------------------------------------------------------------------- exactly once

test('a start request is launched once on the target: one thread, then launched with that thread, and later pickups launch nothing', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = requested(a, b);
  const fake = fakeT3();

  pickUp(b, fake.t3);

  assert.deepEqual(fake.threads, [{ threadId: 'thread-1', root: b.m.app, message: startLine(start.id) }]);
  assert.deepEqual(fake.added, [b.m.app], 'the project is added at the root first');
  assert.deepEqual(resultOn(bare, start.id), { version: 1, id: start.id, kind: 'start', host: 'host-b', at: T0, state: 'launched', thread: 'thread-1' });
  assert.deepEqual(launchLog(b, start.id).attempts, [{ attempt: T0, root: b.m.app, messageSha256: messageSha256(startLine(start.id)), thread: 'thread-1' }], 'each attempt logs the root and the message it launched');

  pickUp(b, fake.t3);
  pickUp(b, fake.t3);
  assert.equal(fake.threads.length, 1);
  assert.equal(fake.state.lookups, 0, 'a launched result is final, so no pickup looks again');
});

// LLP 0007, "Thread launch": a launch through the mailbox picks its Claude account on the target, where its readings are.

const CLAUDE = { driver: 'claudeAgent', enabled: true };
const resetsIn = (hours: number): number => Math.round(Date.parse(T0) / 1000 + hours * 3600);

/** Gives B the pool tight and roomy, where roomy has more weekly quota per hour left, and both as Claude instances of its T3. */
function poolOn(b: Side): void {
  writeSettings(b.m, { storage: 'git', host: 'host-b', mailboxWriters: true, dispatch: { model: 'claude-opus-5-5', accounts: { pool: ['tight', 'roomy'], usageFile: '~/usage.json' } } });
  const window = (used: number, hours: number) => ({ used_percentage: used, resets_at: resetsIn(hours) });
  const accounts = { tight: { five_hour: window(10, 3), seven_day: window(80, 100) }, roomy: { five_hour: window(10, 3), seven_day: window(20, 100) } };
  writeFileSync(path.join(b.h, 'usage.json'), JSON.stringify({ writtenAt: T0, accounts }));
  mkdirSync(path.join(b.h, '.t3/userdata'), { recursive: true });
  writeFileSync(path.join(b.h, '.t3/userdata/settings.json'), JSON.stringify({ providerInstances: { tight: CLAUDE, roomy: CLAUDE } }));
}

test('with no pool on the target, a start request opens its thread with no provider, as before', async (t) => {
  const { a, b } = await twoHosts(t);
  requested(a, b);
  const fake = fakeT3();

  const picked = pickUp(b, fake.t3);

  assert.deepEqual(fake.models, [undefined]);
  assert.ok(Array.isArray(picked) && picked.length === 1, JSON.stringify(picked));
  assert.doesNotMatch(picked[0]?.text ?? '', /account/);
});

test('a start request opens its thread on the account the target picks from its pool, with dispatch.model, and the pickup names it', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  poolOn(b);
  const start = requested(a, b);
  const fake = fakeT3();

  const picked = pickUp(b, fake.t3);

  assert.deepEqual(fake.models, [{ provider: 'roomy', model: 'claude-opus-5-5' }]);
  assert.equal(resultOn(bare, start.id)?.state, 'launched');
  assert.ok(Array.isArray(picked) && picked.length === 1, JSON.stringify(picked));
  assert.match(picked[0]?.text ?? '', /: launched, thread thread-1, on account roomy \(most weekly quota per hour left\)$/);
});

test('a pickup that runs while another pickup of this process is launching the same start launches nothing more', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = requested(a, b);
  const fake = fakeT3();
  within(b, (context) => {
    fake.state.duringStart = () => {
      fake.state.duringStart = undefined;
      pickUpStarts(context, { t3: fake.t3 });
    };
    pickUpStarts(context, { t3: fake.t3 });
  });

  assert.equal(fake.threads.length, 1);
  assert.equal(resultOn(bare, start.id)?.state, 'launched');
});

/** Another process that holds the lock of `id` in the HOME `h` until `release` is called. */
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

test('a pickup skips a start whose lock another process holds, and the next pickup launches it once', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = requested(a, b);
  const fake = fakeT3();
  const holder = await heldElsewhere(b.h, start.id);
  try {
    pickUp(b, fake.t3);
  } finally {
    await holder.release();
  }
  assert.equal(fake.threads.length, 0);
  assert.equal(resultOn(bare, start.id), undefined);

  pickUp(b, fake.t3);
  assert.equal(fake.threads.length, 1);
  assert.equal(resultOn(bare, start.id)?.state, 'launched');
});

test('with the writers switch off, a pickup writes nothing and launches nothing', async (t) => {
  const { bare, a, b } = await twoHosts(t, { targetWriters: false });
  const start = requested(a, b);
  const fake = fakeT3();

  assert.deepEqual(pickUp(b, fake.t3), { kind: 'off', cause: 'setting' });

  assert.equal(fake.threads.length, 0);
  assert.deepEqual(fake.added, []);
  assert.equal(resultOn(bare, start.id), undefined);
  assert.deepEqual(launchLog(b, start.id), { attempts: [] });
});

// ----------------------------------------------------------------------------------------------------------- trust

/** Asserts B wrote `expected` for `id`, and neither launched nor logged anything for it. */
function refusedWith(bare: string, b: Side, fake: ReturnType<typeof fakeT3>, id: string, expected: Partial<MailboxResult>): void {
  const result = resultOn(bare, id);
  assert.ok(result !== undefined, `B wrote a result for ${id}`);
  for (const [key, value] of Object.entries(expected)) assert.deepEqual(result[key as keyof MailboxResult], value, key);
  assert.equal(fake.threads.length, 0);
  assert.deepEqual(launchLog(b, id), { attempts: [] });
}

test('a start for a repo key the target has no checkout of is missing-project', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = reserveFor(a);
  forged(a, b, start.id, { repo: 'github.com/me/elsewhere' });
  const fake = fakeT3();

  pickUp(b, fake.t3);

  refusedWith(bare, b, fake, start.id, { state: 'missing-project' });
  assert.deepEqual(fake.added, []);
});

// ----------------------------------------------------------------------------------------------------------- clone

/**
 * twoHosts with no checkout of app on B: B's record names none, and neither machine's checkout is there, so the task's
 * stored path names none either. `folder` is where B clones app: the folder of its label in B's repos folder, ~/repos.
 */
async function noCheckoutOnB(t: TestContext): Promise<{ bare: string; a: Side; b: Side; folder: string }> {
  const sides = await twoHosts(t);
  const { a, b } = sides;
  within(b, ({ store }) => store.hosts.write({ host: 'host-b', claims: [], repos: {}, mailbox: SERVING, writtenAt: T0 }));
  sync(b);
  for (const app of [a.m.app, b.m.app]) rmSync(app, { recursive: true, force: true });
  return { ...sides, folder: b.m.app };
}

const CLONE_URL = cloneUrl(APP_KEY);

/** A reserves the task for B and requests its start there with a clone into `folder`, as t3Client does; B pulls the request. */
function requestedClone(a: Side, b: Side, folder: string): Start {
  const start = reserveFor(a);
  const sent = within(a, (context) =>
    requestStart(context, { repo: TASK.repo, start, to: 'host-b', message: startLine(start.id), clone: { url: CLONE_URL, folder }, thread: 'thread-a', putBack: () => putBack(context, TASK, start, undefined) }),
  );
  assert.equal(sent.kind, 'requested', JSON.stringify(sent));
  pull(b);
  return start;
}

const recordOfB = (b: Side) => within(b, ({ store }) => store.hosts.read('host-b'));

test('a start that asks for a clone on a host with no checkout clones the repo into the folder, adds its project and launches there', async (t) => {
  const { bare, a, b, folder } = await noCheckoutOnB(t);
  const start = requestedClone(a, b, folder);
  const fake = fakeT3();

  pickUp(b, fake.t3);

  assert.ok(existsSync(path.join(folder, '.git')), 'the repo is cloned into the folder');
  assert.deepEqual(fake.added, [folder]);
  assert.deepEqual(fake.threads, [{ threadId: 'thread-1', root: folder, message: startLine(start.id) }]);
  assert.equal(resultOn(bare, start.id)?.state, 'launched');
  assert.equal(launchLog(b, start.id).attempts[0]?.root, folder, 'the attempt logs the folder as its root');
  assert.deepEqual(recordOfB(b)?.repos, {}, 'the pickup leaves the host record to arrive');
});

test('a start that asks for a clone into a folder that already holds a checkout of the repo launches there without a clone', async (t) => {
  const { bare, a, b, folder } = await noCheckoutOnB(t);
  git(b.h, b.h, 'clone', '--quiet', CLONE_URL, folder);
  writeFileSync(path.join(folder, 'kept.txt'), 'mine\n');
  const start = requestedClone(a, b, folder);
  const fake = fakeT3();

  pickUp(b, fake.t3);

  assert.ok(existsSync(path.join(folder, 'kept.txt')), 'the checkout is left as it was');
  assert.deepEqual(fake.threads.map(({ root }) => root), [folder]);
  assert.equal(resultOn(bare, start.id)?.state, 'launched');
});

test('a clone into a folder that is not the one the repo maps to in the repos folder is denied with the check folder', async (t) => {
  const { bare, a, b } = await noCheckoutOnB(t);
  const start = reserveFor(a);
  const other = path.join(b.h, 'repos', 'app-2');
  forged(a, b, start.id, { clone: { url: CLONE_URL, folder: other } });
  const fake = fakeT3();

  pickUp(b, fake.t3);

  refusedWith(bare, b, fake, start.id, { state: 'denied', check: 'folder' });
  assert.deepEqual(fake.added, []);
  assert.equal(existsSync(other), false);
});

test('a clone from another address than the one the repo key names is denied with the check url', async (t) => {
  const { bare, a, b, folder } = await noCheckoutOnB(t);
  const start = reserveFor(a);
  forged(a, b, start.id, { clone: { url: 'https://github.com/someone/else.git', folder } });
  const fake = fakeT3();

  pickUp(b, fake.t3);

  refusedWith(bare, b, fake, start.id, { state: 'denied', check: 'url' });
  assert.deepEqual(fake.added, []);
  assert.equal(existsSync(folder), false);
});

test('a clone asked of a host whose record names a checkout of the repo is denied with the check root', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = reserveFor(a);
  const folder = path.join(b.h, 'repos', 'app-2');
  forged(a, b, start.id, { clone: { url: CLONE_URL, folder } });
  const fake = fakeT3();

  pickUp(b, fake.t3);

  refusedWith(bare, b, fake, start.id, { state: 'denied', check: 'root' });
  assert.equal(existsSync(folder), false);
});

test('a clone into a folder that holds something else is missing-project, and the folder is left as it was', async (t) => {
  const { bare, a, b, folder } = await noCheckoutOnB(t);
  mkdirSync(folder);
  writeFileSync(path.join(folder, 'notes.txt'), 'not a checkout\n');
  const start = reserveFor(a);
  forged(a, b, start.id, { clone: { url: CLONE_URL, folder } });
  const fake = fakeT3();

  pickUp(b, fake.t3);

  refusedWith(bare, b, fake, start.id, { state: 'missing-project' });
  assert.deepEqual(fake.added, []);
  assert.ok(existsSync(path.join(folder, 'notes.txt')));
});

test('a clone that git fails is failed with git\'s error, before any attempt: no folder is left, no project added, nothing launched', async (t) => {
  const { bare, a, b, folder } = await noCheckoutOnB(t);
  appendFileSync(path.join(b.h, '.gitconfig'), `[url "${path.join(b.h, 'no-such-origin')}"]\n\tinsteadOf = ${CLONE_URL}\n`);
  const start = requestedClone(a, b, folder);
  const fake = fakeT3();

  pickUp(b, fake.t3);

  const result = resultOn(bare, start.id);
  assert.equal(result?.state, 'failed');
  // The last lines of git's own error, as ledger go gives them.
  assert.match(result?.error ?? '', /could not clone .* into .*: .*the repository exists/);
  assert.equal(existsSync(folder), false, 'the failed clone leaves no folder');
  assert.ok(existsSync(path.dirname(folder)), 'the repos folder, which the clone did not make, stays');
  assert.deepEqual(fake.added, []);
  assert.equal(fake.threads.length, 0);
  assert.deepEqual(launchLog(b, start.id), { attempts: [] });
});

test('dispatch settings that fail to parse leave a clone start for a later pickup, with nothing cloned, added or logged', async (t) => {
  const { bare, a, b, folder } = await noCheckoutOnB(t);
  const start = requestedClone(a, b, folder);
  writeSettings(b.m, { storage: 'git', host: 'host-b', mailboxWriters: true, dispatch: { accounts: { pool: 'tight' } } });
  const fake = fakeT3();

  const picked = pickUp(b, fake.t3);

  assert.ok(Array.isArray(picked) && picked.length === 1, JSON.stringify(picked));
  assert.match(picked[0]?.text ?? '', /dispatch\.accounts\.pool/);
  assert.equal(resultOn(bare, start.id), undefined);
  assert.equal(existsSync(folder), false, 'nothing is cloned');
  assert.deepEqual(fake.added, []);
  assert.equal(fake.threads.length, 0);
  assert.deepEqual(launchLog(b, start.id), { attempts: [] });
});

test('a crash after the claim of a clone start: the restart looks for its thread in the folder, and neither clones nor launches again', async (t) => {
  const { bare, a, b, folder } = await noCheckoutOnB(t);
  const start = requestedClone(a, b, folder);
  const fake = fakeT3();
  fake.state.duringStart = () => {
    throw new Error('crash');
  };
  pickUp(b, fake.t3);
  fake.state.duringStart = undefined;
  assert.equal(resultOn(bare, start.id)?.state, 'launching');
  // Gone, so a clone by the restart would show.
  rmSync(folder, { recursive: true, force: true });

  b.clock.advance(3 * MINUTE);
  pickUp(b, fake.t3);

  assert.deepEqual(fake.lookedIn, [folder]);
  assert.equal(fake.threads.length, 1);
  assert.equal(resultOn(bare, start.id)?.state, 'launched');
  assert.equal(existsSync(folder), false, 'the restart clones nothing');
});

test('a clone folder that resolves to the folder the repo maps to, but is not that very text, is denied with the check folder, and nothing is made', async (t) => {
  const { bare, a, b, folder } = await noCheckoutOnB(t);
  const reposFolder = path.dirname(folder);
  const untidy = [`${reposFolder}/../climbed/../${path.basename(reposFolder)}/app`, `${folder}/`, `${reposFolder}//app`];
  for (const [n, asked] of untidy.entries()) {
    const start = reserveFor(a, { caller: `caller-${n}` });
    forged(a, b, start.id, { clone: { url: CLONE_URL, folder: asked } });
    const fake = fakeT3();

    pickUp(b, fake.t3);

    refusedWith(bare, b, fake, start.id, { state: 'denied', check: 'folder' });
    assert.deepEqual(fake.added, [], asked);
    assert.equal(existsSync(folder), false, asked);
    assert.equal(existsSync(path.join(b.h, 'climbed')), false, asked);
    a.clock.advance(11 * MINUTE);
    pull(a);
  }
});

test('a clone start on a host whose reposFolder setting is invalid is missing-project, with the reason', async (t) => {
  const { bare, a, b, folder } = await noCheckoutOnB(t);
  writeSettings(b.m, { storage: 'git', host: 'host-b', mailboxWriters: true, reposFolder: 'relative/repos' });
  const start = requestedClone(a, b, folder);
  const fake = fakeT3();

  pickUp(b, fake.t3);

  refusedWith(bare, b, fake, start.id, { state: 'missing-project' });
  assert.match(resultOn(bare, start.id)?.reason ?? '', /reposFolder/);
  assert.deepEqual(fake.added, []);
});

test('a clone whose folder cannot be made, as a file stands where a parent folder should be, is failed, and nothing is launched', async (t) => {
  const { bare, a, b } = await noCheckoutOnB(t);
  const blocked = path.join(b.h, 'blocked');
  writeFileSync(blocked, 'a file, not a folder\n');
  writeSettings(b.m, { storage: 'git', host: 'host-b', mailboxWriters: true, reposFolder: path.join(blocked, 'repos') });
  const start = requestedClone(a, b, path.join(blocked, 'repos', 'app'));
  const fake = fakeT3();

  pickUp(b, fake.t3);

  const result = resultOn(bare, start.id);
  assert.equal(result?.state, 'failed', JSON.stringify(result));
  assert.match(result?.error ?? '', /ENOTDIR|not a directory/);
  assert.deepEqual(fake.added, []);
  assert.equal(fake.threads.length, 0);
  assert.deepEqual(launchLog(b, start.id), { attempts: [] });
});

test('a clone start of an old key of the repo clones from the address of its current key into the folder of its current key', async (t) => {
  const { bare, a, b, folder } = await noCheckoutOnB(t);
  const old = path.join(path.dirname(APP_KEY), 'old-app');
  // On B, whose store the pickup reads; the store sync of this fixture does not carry the alias map.
  within(b, ({ store }) => store.aliases.add(old, APP_KEY));
  const start = reserveFor(a);
  forged(a, b, start.id, { repo: old, clone: { url: CLONE_URL, folder } });
  const fake = fakeT3();

  pickUp(b, fake.t3);

  assert.equal(resultOn(bare, start.id)?.state, 'launched', JSON.stringify(resultOn(bare, start.id)));
  assert.deepEqual(fake.threads.map(({ root }) => root), [folder]);
  assert.ok(existsSync(path.join(folder, '.git')));
});

test('a clone start of a repo with no remote is missing-project, and nothing is cloned', async (t) => {
  const { bare, a, b, folder } = await noCheckoutOnB(t);
  // A task whose checkout is the folder of its key is one of a repo with no remote (hadNoRemote).
  within(a, ({ store }) => assert.ok(store.backlog.update(TASK.repo, TASK.slug, (text) => setLocationBullet(text, 'main', APP_KEY) ?? assert.fail('no ## Location'))));
  sync(a);
  const start = reserveFor(a);
  forged(a, b, start.id, { clone: { url: CLONE_URL, folder } });
  const fake = fakeT3();

  pickUp(b, fake.t3);

  refusedWith(bare, b, fake, start.id, { state: 'missing-project' });
  assert.match(resultOn(bare, start.id)?.reason ?? '', /no remote/);
  assert.equal(existsSync(folder), false);
});

/** Git as spawnGit runs it, with `before` run first for each clone. */
const gitWith = (before: () => void): GitRunner => (folder, args, env, timeout) => {
  if (args[0] === 'clone') before();
  const ran = spawnSync('git', ['-C', folder, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout, env });
  return { ok: ran.status === 0, status: ran.status, stdout: ran.stdout ?? '', stderr: ran.stderr ?? '' };
};

test('a clone slow enough to leave less than 2 minutes before the deadline is expired: no claim and no thread', async (t) => {
  const { bare, a, b, folder } = await noCheckoutOnB(t);
  const start = requestedClone(a, b, folder);
  const fake = fakeT3();
  replaceGitForTests(gitWith(() => b.clock.advance(8.5 * MINUTE)));
  try {
    pickUp(b, fake.t3);
  } finally {
    replaceGitForTests(undefined);
  }

  assert.equal(resultOn(bare, start.id)?.state, 'expired');
  assert.equal(fake.threads.length, 0);
  assert.deepEqual(launchLog(b, start.id), { attempts: [] }, 'no attempt, so no claim');
});

// ------------------------------------------------------------------------------------------- a recorded checkout

const REAL_GIT = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();

/** `side` with a git that runs the shell text `once` before its first fetch, as of the request on the remote's tip. */
function onFirstFetch(side: Side, once: string): Side {
  const folder = path.join(side.h, 'git-wrapper');
  mkdirSync(folder, { recursive: true });
  const wrapper = path.join(folder, 'git');
  const ran = path.join(folder, 'ran');
  writeFileSync(wrapper, ['#!/bin/sh', 'case " $* " in', `  *" fetch "*) [ -e "${ran}" ] || { ${once}; : > "${ran}"; } ;;`, 'esac', `exec "${REAL_GIT}" "$@"`, ''].join('\n'));
  chmodSync(wrapper, 0o755);
  return { ...side, env: { ...side.env, PATH: `${folder}${path.delimiter}${side.env.PATH ?? ''}` } };
}

test('a clone request that names the recorded checkout never clones, also when the checkout is gone by the time it would', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  // So only B's record names a checkout of app.
  rmSync(a.m.app, { recursive: true, force: true });
  const start = reserveFor(a);
  forged(a, b, start.id, { clone: { url: bare, folder: b.m.app } });
  const fake = fakeT3();

  // Trust passes on the checkout; it is gone by the fetch that reads the request on the remote's tip, before any clone.
  pickUp(onFirstFetch(b, `rm -rf "${b.m.app}"`), fake.t3);

  assert.equal(existsSync(b.m.app), false, 'nothing is cloned from the address of the request');
  assert.equal(fake.threads.length, 0);
  // The fake t3 adds any project; the check after it finds no checkout, and the address the request names.
  assert.deepEqual(fake.added, [b.m.app]);
  const result = resultOn(bare, start.id);
  assert.deepEqual([result?.state, result?.check], ['denied', 'url'], JSON.stringify(result));
});

for (const [how, place] of [
  ['a root through a symbolic link', (b: Side) => ({ root: path.join(b.h, 'linked-repos', 'app') })],
  ['a root with a slash at its end', (b: Side) => ({ root: `${b.m.app}/` })],
  ['a clone into the checkout through a symbolic link', (b: Side) => ({ clone: { url: CLONE_URL, folder: path.join(b.h, 'linked-repos', 'app') } })],
] as const) {
  test(`a start that names the recorded checkout by ${how} launches in the checkout's own text`, async (t) => {
    const { bare, a, b } = await twoHosts(t);
    symlinkSync(path.dirname(b.m.app), path.join(b.h, 'linked-repos'));
    const start = reserveFor(a);
    forged(a, b, start.id, place(b));
    const fake = fakeT3();

    pickUp(b, fake.t3);

    assert.equal(resultOn(bare, start.id)?.state, 'launched', JSON.stringify(resultOn(bare, start.id)));
    assert.deepEqual([fake.added, fake.threads.map(({ root }) => root)], [[b.m.app], [b.m.app]]);
    assert.equal(launchLog(b, start.id).attempts[0]?.root, b.m.app);
  });
}

// --------------------------------------------------------------------------------------------- arrive in a clone

const SESSION_B = 'session-b';

/** `ledger task arrive fix-login@<key> --start <id>` on B, in a thread whose cwd is `cwd`, with the store as last pulled. */
const arriveOnB = (b: Side, cwd: string, id: string): ArriveResult =>
  inRun({ env: { ...b.env, CLAUDE_CODE_SESSION_ID: SESSION_B, T3CODE_THREAD_ID: 'thread-1' }, console: new Console(new Collected()), clock: b.clock }, () => {
    const store = b.open();
    try {
      return arriveTask({ paths: ledgerPaths(b.h), cwd, store }, `${TASK.slug}@${APP_KEY}`, { start: id }, { pull: () => {}, pause: () => {} });
    } finally {
      store.close?.();
    }
  });

test('arrive in the folder a clone start reserved carries the task on there, and names the folder in the host record', async (t) => {
  const { a, b, folder } = await noCheckoutOnB(t);
  const start = requestedClone(a, b, folder);
  pickUp(b, fakeT3().t3);

  const arrived = arriveOnB(b, folder, start.id);

  assert.equal(arrived.status, 'arrived', JSON.stringify(arrived));
  assert.equal(recordOfB(b)?.repos[APP_KEY], folder);
});

test('arrive in another checkout of the repo than the folder its clone start reserved is refused, and names that folder', async (t) => {
  const { a, b, folder } = await noCheckoutOnB(t);
  const other = path.join(b.h, 'elsewhere', 'app');
  git(b.h, b.h, 'clone', '--quiet', CLONE_URL, other);
  const start = requestedClone(a, b, folder);
  pickUp(b, fakeT3().t3);

  const refused = arriveOnB(b, other, start.id);

  assert.equal(refused.status, 'refused', JSON.stringify(refused));
  assert.ok('reason' in refused && refused.reason.includes(folder), JSON.stringify(refused));
  assert.deepEqual(recordOfB(b)?.repos, {});
});

test('arrive after a clone start on a host whose reposFolder setting has gone bad refuses with the reason, and does not throw', async (t) => {
  const { a, b, folder } = await noCheckoutOnB(t);
  const start = requestedClone(a, b, folder);
  pickUp(b, fakeT3().t3);
  writeSettings(b.m, { storage: 'git', host: 'host-b', mailboxWriters: true, reposFolder: 'relative/repos' });

  const refused = arriveOnB(b, folder, start.id);

  assert.equal(refused.status, 'refused', JSON.stringify(refused));
  assert.ok('reason' in refused && /reposFolder/.test(refused.reason), JSON.stringify(refused));
  assert.deepEqual(recordOfB(b)?.repos, {});
});

test('a second request of the start id, in another host\'s folder and naming another folder, does not change the folder arrive takes', async (t) => {
  const { a, b, folder } = await noCheckoutOnB(t);
  const start = requestedClone(a, b, folder);
  pickUp(b, fakeT3().t3);
  const other = path.join(b.h, 'elsewhere', 'app');
  git(b.h, b.h, 'clone', '--quiet', CLONE_URL, other);
  // In a folder that sorts before host-a's, as a forger would put it, with no hook to stop the push.
  const forger = plainClone(a.m, 'forger');
  const forgedRequest: StartRequest = { version: 1, kind: 'start', id: start.id, from: { host: 'aaa-host', thread: null }, to: 'host-b', at: T0, deadline: start.expires, repo: APP_KEY, message: startLine(start.id), clone: { url: CLONE_URL, folder: other } };
  mkdirSync(path.join(forger, 'requests', 'aaa-host'), { recursive: true });
  writeFileSync(path.join(forger, 'requests', 'aaa-host', `${start.id}.json`), requestJson(forgedRequest));
  pushFrom(a.m, forger, 'a forged request');
  pull(b);

  const refused = arriveOnB(b, other, start.id);
  assert.equal(refused.status, 'refused', JSON.stringify(refused));
  const arrived = arriveOnB(b, folder, start.id);
  assert.equal(arrived.status, 'arrived', JSON.stringify(arrived));
});

test('arrive with no request for its start takes any checkout of the repo it runs in, as before', async (t) => {
  const { a, b } = await noCheckoutOnB(t);
  const other = path.join(b.h, 'elsewhere', 'app');
  git(b.h, b.h, 'clone', '--quiet', CLONE_URL, other);
  const start = reserveFor(a);
  pull(b);

  const arrived = arriveOnB(b, other, start.id);

  assert.equal(arrived.status, 'arrived', JSON.stringify(arrived));
  assert.equal(recordOfB(b)?.repos[APP_KEY], other);
});

test('a start whose root is not the target\'s checkout of the repo is denied with the check root', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = reserveFor(a);
  forged(a, b, start.id, { root: a.m.app });
  const fake = fakeT3();

  pickUp(b, fake.t3);

  refusedWith(bare, b, fake, start.id, { state: 'denied', check: 'root' });
});

test('a start whose id no reservation in the store holds is denied', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  forged(a, b, 'st-none');
  const fake = fakeT3();

  pickUp(b, fake.t3);

  refusedWith(bare, b, fake, 'st-none', { state: 'denied', check: 'reservation' });
});

test('a start whose id is not the id of the task\'s reservation is denied', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  reserveFor(a);
  forged(a, b, 'st-other');
  const fake = fakeT3();

  pickUp(b, fake.t3);

  refusedWith(bare, b, fake, 'st-other', { state: 'denied', check: 'reservation' });
});

test('a start whose reservation is for another host is denied', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = reserveFor(a, { host: 'host-c' });
  forged(a, b, start.id);
  const fake = fakeT3();

  pickUp(b, fake.t3);

  refusedWith(bare, b, fake, start.id, { state: 'denied', check: 'reservation' });
});

test('a start whose message is not the start line of its reservation is denied', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const messages = [(id: string) => `${startLine(id)} and more`, (id: string) => startLine(id, 'other-task'), (id: string) => `/ledger:go fix-login #start:${id}`];
  for (const [n, message] of messages.entries()) {
    const start = reserveFor(a, { caller: `caller-${n}` });
    forged(a, b, start.id, { message: message(start.id) });
    const fake = fakeT3();

    pickUp(b, fake.t3);

    refusedWith(bare, b, fake, start.id, { state: 'denied', check: 'message' });
    // So the next caller's reservation replaces this one, which a denied result releases once it expires.
    a.clock.advance(11 * MINUTE);
    pull(a);
  }
});

test('an expired result of the target releases the reservation at once: another caller reserves the task with a new id', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = requested(a, b);
  a.clock.advance(8.5 * MINUTE);
  pickUp(b, fakeT3().t3);
  assert.equal(resultOn(bare, start.id)?.state, 'expired');
  pull(a);

  const reservation = within(a, (context) => reserveStart(context, TASK, { host: 'host-b', caller: 'caller-b', inPlace: false }));

  assert.equal(reservation.kind, 'reserved', JSON.stringify(reservation));
  assert.notEqual((reservation as { start: Start }).start.id, start.id);
});

test('a claim of the target holds a reservation past its expiry: another caller finds it starting', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = requested(a, b);
  const fake = fakeT3();
  fake.state.noThreadId = true;
  pickUp(b, fake.t3);
  assert.equal(resultOn(bare, start.id)?.state, 'launching');
  pull(a);
  a.clock.advance(11 * MINUTE);

  const reservation = within(a, (context) => reserveStart(context, TASK, { host: 'host-b', caller: 'caller-b', inPlace: false }));

  assert.equal(reservation.kind, 'starting', JSON.stringify(reservation));
  assert.equal(storedStart(a)?.id, start.id);
});

test('a reservation is absent only when reserved, expired by time or by an expired result, and with no other result', () => {
  const now = new Date(Date.parse(T0) + 5 * MINUTE);
  const live: Start = { id: 'st-1', state: 'reserved', host: 'host-b', caller: 'caller-a', since: T0, expires: new Date(Date.parse(T0) + 10 * MINUTE).toISOString() };
  const late: Start = { ...live, expires: new Date(Date.parse(T0) + 4 * MINUTE).toISOString() };
  const result = (state: MailboxResult['state']): MailboxResult => ({ version: 1, id: 'st-1', kind: 'start', host: 'host-b', at: T0, state, ...(state === 'denied' ? { check: 'root' } : {}) });

  assert.equal(isAbsentStart(live, undefined, now), false);
  assert.equal(isAbsentStart(late, undefined, now), true);
  assert.equal(isAbsentStart(live, result('expired'), now), true, 'an expired result releases it before its expiry');
  assert.equal(isAbsentStart(late, result('launching'), now), false, 'a claim keeps it');
  assert.equal(isAbsentStart(late, result('denied'), now), false);
  assert.equal(isAbsentStart({ ...late, state: 'launching' }, undefined, now), false, 'only a reserved block is ever absent');

  assert.equal(holdsTask(live, undefined, now), true);
  assert.equal(holdsTask(late, undefined, now), false);
  assert.equal(holdsTask(live, result('expired'), now), false);
  assert.equal(holdsTask(late, result('launching'), now), true, 'a claim holds a block past its expiry');
  assert.equal(holdsTask(late, result('denied'), now), false, 'a denied start may start again once its reservation expires');
  assert.equal(holdsTask(live, result('denied'), now), true, 'but not before');
  assert.equal(holdsTask({ ...live, state: 'arrived' }, undefined, now), false);
});

// -------------------------------------------------------------------------------------------------------- deadline

test('a start with less than 2 minutes to its deadline is expired: no claim, no project, no thread', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = requested(a, b);
  b.clock.advance(8.5 * MINUTE);
  const fake = fakeT3();

  pickUp(b, fake.t3);

  refusedWith(bare, b, fake, start.id, { state: 'expired', at: new Date(Date.parse(T0) + 8.5 * MINUTE).toISOString() });
  assert.deepEqual(fake.added, []);
});

test('a start first seen past its deadline, which its reservation expired with, is expired rather than denied', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = requested(a, b);
  b.clock.advance(11 * MINUTE);
  const fake = fakeT3();

  pickUp(b, fake.t3);

  refusedWith(bare, b, fake, start.id, { state: 'expired' });
  assert.deepEqual(fake.added, []);
});

test('the deadline is checked again after a slow project add', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = requested(a, b);
  const fake = fakeT3();
  fake.state.duringAdd = () => b.clock.advance(9 * MINUTE);

  pickUp(b, fake.t3);

  refusedWith(bare, b, fake, start.id, { state: 'expired' });
  assert.deepEqual(fake.added, [b.m.app]);
});

test('a project add that fails gives failed, with its error, and launches nothing', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = requested(a, b);
  const fake = fakeT3();
  fake.state.addFails = true;

  pickUp(b, fake.t3);

  refusedWith(bare, b, fake, start.id, { state: 'failed', error: 'Workspace root does not exist.' });
});

// ------------------------------------------------------------------------------------------------------ claim lost

test('a claim lost to another result on the remote launches nothing, and its attempt is logged as dropped', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = requested(a, b);
  const other = path.join(b.h, 'other-writer');
  git(b.h, b.h, 'clone', '--quiet', bare, other);
  const theirs: MailboxResult = { version: 1, id: start.id, kind: 'start', host: 'host-b', at: T0, state: 'denied', check: 'reservation' };
  const file = path.join(other, resultFile(start.id));
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(theirs, null, 2)}\n`);
  git(b.h, other, 'add', '-A', '-f');
  git(b.h, other, 'commit', '--quiet', '--no-verify', '-m', 'another writer');
  git(b.h, other, 'push', '--quiet', '--no-verify', bare, 'HEAD:refs/heads/main');
  const fake = fakeT3();

  pickUp(b, fake.t3);

  assert.equal(fake.threads.length, 0);
  assert.deepEqual(resultOn(bare, start.id), theirs);
  assert.deepEqual(launchLog(b, start.id).attempts, [{ attempt: T0, root: b.m.app, messageSha256: messageSha256(startLine(start.id)), dropped: true }]);
});

// ------------------------------------------------------------------------------------------- a crash at each step

/**
 * The state a crash leaves once B logged an attempt now, at the project root `root`, B's checkout by default, and with
 * `claimed`, once its claim landed.
 */
function crashedAfter(b: Side, id: string, { claimed, thread, root = b.m.app, message = startLine(id), projectId }: { claimed: boolean; thread?: string; root?: string; message?: string; projectId?: string }): void {
  const at = b.clock.now().toISOString();
  assert.notEqual(withLaunchLog(b.h, id, (log) => {
    log.recordAttempt(at, { root, messageSha256: messageSha256(message) });
    if (thread !== undefined) log.recordThread(at, thread, projectId);
  }), 'busy');
  if (claimed) assert.equal(within(b, (context) => claim(context, { version: 1, id, kind: 'start', host: 'host-b', at, state: 'launching' })).kind, 'claimed');
}

test('a crash after the attempt is logged and before the claim: no launch before 2 minutes, then one, with a claim, and launched', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = requested(a, b);
  crashedAfter(b, start.id, { claimed: false });
  const fake = fakeT3();

  pickUp(b, fake.t3);
  assert.equal(fake.threads.length, 0, 'the logged attempt holds a launch back for 2 minutes');
  assert.equal(fake.state.lookups, 1, 'a logged attempt is never launched again without the lookup');
  assert.equal(resultOn(bare, start.id), undefined);

  b.clock.advance(2 * MINUTE);
  pickUp(b, fake.t3);
  pickUp(b, fake.t3);

  assert.equal(fake.threads.length, 1);
  assert.equal(resultOn(bare, start.id)?.state, 'launched');
});

test('a crash after the claim and before the thread start: no launch before 2 minutes, then one relaunch on the same claim', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = requested(a, b);
  crashedAfter(b, start.id, { claimed: true });
  const fake = fakeT3();

  pickUp(b, fake.t3);
  assert.equal(fake.threads.length, 0, 'under 2 minutes since the attempt, nothing launches');
  assert.equal(resultOn(bare, start.id)?.state, 'launching');

  b.clock.advance(2 * MINUTE);
  pickUp(b, fake.t3);
  pickUp(b, fake.t3);

  assert.equal(fake.threads.length, 1);
  assert.deepEqual(resultOn(bare, start.id), { version: 1, id: start.id, kind: 'start', host: 'host-b', at: new Date(Date.parse(T0) + 2 * MINUTE).toISOString(), state: 'launched', thread: 'thread-1' });
  assert.equal(launchLog(b, start.id).attempts.length, 2);
});

for (const claimed of [false, true]) {
  test(`a relaunch after a crash ${claimed ? 'after' : 'before'} the claim first adds the project of its root, while no thread of it is known`, async (t) => {
    const { a, b } = await twoHosts(t);
    const start = requested(a, b);
    crashedAfter(b, start.id, { claimed });
    const fake = fakeT3();
    const threadsAtAdd: number[] = [];
    fake.state.duringAdd = () => void threadsAtAdd.push(fake.threads.length);

    b.clock.advance(2 * MINUTE);
    pickUp(b, fake.t3);

    assert.deepEqual({ added: fake.added, threadsAtAdd, threads: fake.threads.length }, { added: [b.m.app], threadsAtAdd: [0], threads: 1 });
  });
}

test('a relaunch whose project add fails gives unknown, as its earlier attempt may have opened a thread, and launches nothing', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = requested(a, b);
  crashedAfter(b, start.id, { claimed: true });
  const fake = fakeT3();
  fake.state.addFails = true;

  b.clock.advance(2 * MINUTE);
  pickUp(b, fake.t3);

  const result = resultOn(bare, start.id);
  assert.equal(result?.state, 'unknown');
  assert.match(result?.reason ?? '', /Workspace root does not exist/);
  assert.equal(fake.threads.length, 0);
});

test('a crash after the thread start and before its thread is logged: the lookup finds the thread, and nothing launches again', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = requested(a, b);
  const fake = fakeT3();
  fake.state.duringStart = () => {
    throw new Error('crash');
  };
  // A throw is reported for its request alone, as any error is, and leaves the state a crash there leaves.
  const crashed = pickUp(b, fake.t3);
  assert.ok(Array.isArray(crashed) && crashed.some(({ text }) => /crash/.test(text)), JSON.stringify(crashed));
  fake.state.duringStart = undefined;
  assert.equal(resultOn(bare, start.id)?.state, 'launching');

  pickUp(b, fake.t3);
  b.clock.advance(5 * MINUTE);
  pickUp(b, fake.t3);

  assert.equal(fake.threads.length, 1);
  assert.equal(resultOn(bare, start.id)?.thread, 'thread-1');
  assert.equal(resultOn(bare, start.id)?.state, 'launched');
});

test('a crash after the thread is logged and before launched: the logged thread gets launched, with no lookup and no launch', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = requested(a, b);
  crashedAfter(b, start.id, { claimed: true, thread: 'thread-9' });
  const fake = fakeT3();

  pickUp(b, fake.t3);

  assert.equal(fake.threads.length, 0);
  assert.equal(fake.state.lookups, 0);
  assert.equal(resultOn(bare, start.id)?.state, 'launched');
  assert.equal(resultOn(bare, start.id)?.thread, 'thread-9');
});

// ----------------------------------------------------------------------------------------------- step 7, restart

test('a launch with no thread id back stays launching, and the next pickup that finds its thread writes launched with no launch', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = requested(a, b);
  const fake = fakeT3();
  fake.state.noThreadId = true;
  pickUp(b, fake.t3);
  assert.equal(resultOn(bare, start.id)?.state, 'launching');
  fake.state.noThreadId = false;

  pickUp(b, fake.t3);

  assert.equal(fake.threads.length, 1);
  assert.equal(resultOn(bare, start.id)?.state, 'launched');
  assert.equal(resultOn(bare, start.id)?.thread, 'thread-1');
});

test('a restart with no thread found and too little time left before the deadline writes unknown, and launches nothing', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = requested(a, b);
  crashedAfter(b, start.id, { claimed: true });
  b.clock.advance(8.5 * MINUTE);
  const fake = fakeT3();

  pickUp(b, fake.t3);

  assert.equal(fake.threads.length, 0);
  assert.equal(resultOn(bare, start.id)?.state, 'unknown');
  pickUp(b, fake.t3);
  assert.equal(fake.state.lookups, 1, 'unknown is final on the target');
});

test('a restart whose lookup fails writes unknown, and launches nothing', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = requested(a, b);
  crashedAfter(b, start.id, { claimed: true });
  b.clock.advance(3 * MINUTE);
  const fake = fakeT3();
  fake.state.lookupFails = true;

  pickUp(b, fake.t3);

  assert.equal(fake.threads.length, 0);
  assert.equal(resultOn(bare, start.id)?.state, 'unknown');
});

// ------------------------------------------------------------------------------------ claims and logs it can trust

/** A claim of host-b on the remote and in B's clone, at `at`, with nothing in B's launch log, as a forger could push it. */
const forgedClaim = (b: Side, id: string, at = T0): void =>
  assert.equal(within(b, (context) => claim(context, { version: 1, id, kind: 'start', host: 'host-b', at, state: 'launching' })).kind, 'claimed');

test('a claim with no attempt in the launch log is never launched: with no thread found it is unknown', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = requested(a, b);
  forgedClaim(b, start.id);
  b.clock.advance(3 * MINUTE);
  const fake = fakeT3();

  pickUp(b, fake.t3);

  assert.equal(fake.threads.length, 0);
  assert.equal(fake.state.lookups, 1, 'it still gets the lookup');
  assert.equal(resultOn(bare, start.id)?.state, 'unknown');
});

test('a claim with no attempt in the launch log whose thread the lookup finds is launched with that thread', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = requested(a, b);
  forgedClaim(b, start.id);
  const fake = fakeT3();
  fake.threads.push({ threadId: 'thread-7', root: b.m.app, message: startLine(start.id) });

  pickUp(b, fake.t3);

  assert.equal(fake.threads.length, 1);
  assert.deepEqual([resultOn(bare, start.id)?.state, resultOn(bare, start.id)?.thread], ['launched', 'thread-7']);
});

test('a relaunch whose reservation is gone launches nothing and is unknown', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = requested(a, b);
  crashedAfter(b, start.id, { claimed: true });
  within(a, (context) => dropStart(context, TASK, { id: start.id, caller: 'caller-a' }));
  sync(a);
  pull(b);
  assert.equal(storedStart(b), undefined);
  b.clock.advance(3 * MINUTE);
  const fake = fakeT3();

  pickUp(b, fake.t3);

  assert.equal(fake.threads.length, 0);
  assert.equal(resultOn(bare, start.id)?.state, 'unknown');
});

test('an attempt in the log with no claim seen, no thread found and too little time left is unknown, never expired, as its claim may have landed', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = requested(a, b);
  crashedAfter(b, start.id, { claimed: false });
  b.clock.advance(8.5 * MINUTE);
  const fake = fakeT3();

  pickUp(b, fake.t3);

  assert.equal(fake.threads.length, 0);
  assert.equal(resultOn(bare, start.id)?.state, 'unknown');
});

test('a thread in the log is launched before any check: an arrived block seen before the next pull gives launched, never denied', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = requested(a, b);
  // The thread was logged, but the launched result never landed, and B's clone holds no claim.
  crashedAfter(b, start.id, { claimed: false, thread: 'thread-9' });
  within(a, (context) => markArrived(context, TASK, start.id, 'thread-9'));
  sync(a);
  pull(b);
  assert.equal(storedStart(b)?.state, 'arrived');
  const fake = fakeT3();

  pickUp(b, fake.t3);

  assert.equal(fake.threads.length, 0);
  assert.deepEqual([resultOn(bare, start.id)?.state, resultOn(bare, start.id)?.thread], ['launched', 'thread-9']);
});

test('a request first seen past its deadline is still message-checked: a message that is not its start line is denied', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = reserveFor(a);
  forged(a, b, start.id, { message: `${startLine(start.id)} and more` });
  b.clock.advance(11 * MINUTE);
  const fake = fakeT3();

  pickUp(b, fake.t3);

  refusedWith(bare, b, fake, start.id, { state: 'denied', check: 'message' });
});

test('an error on one request, such as a launch log it cannot read, is reported, and the other requests are still picked up', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  forged(a, b, 'aa-unreadable');
  const start = requested(a, b);
  const log = launchLogFile(b.h, 'aa-unreadable');
  mkdirSync(path.dirname(log), { recursive: true });
  writeFileSync(log, '');
  chmodSync(log, 0o000);
  const fake = fakeT3();

  const picked = pickUp(b, fake.t3);

  assert.ok(Array.isArray(picked), JSON.stringify(picked));
  assert.ok(picked.some(({ id, text }) => id === 'aa-unreadable' && /EACCES|permission/i.test(text)), JSON.stringify(picked));
  assert.equal(resultOn(bare, 'aa-unreadable'), undefined);
  assert.equal(resultOn(bare, start.id)?.state, 'launched');
});

// --------------------------------------------------------------------------------------------------- startTask

test('startTask applies the absent rule too: the expired result of the target releases another caller\'s reservation at once', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = requested(a, b);
  b.clock.advance(8.5 * MINUTE);
  pickUp(b, fakeT3().t3);
  assert.equal(resultOn(bare, start.id)?.state, 'expired');
  pull(a);
  // T3 on host-a, as T3 Code keeps its environment there, so the start opens a thread on host-a.
  mkdirSync(path.join(a.h, '.t3', 'userdata'), { recursive: true });
  writeFileSync(path.join(a.h, '.t3', 'userdata', 'environment-id'), 'env-a\n');
  const started: string[] = [];
  const t3: StartTaskT3 = {
    startThread: (_project, message) => {
      started.push(message);
      return { kind: 'started', threadId: 'thread-a1' };
    },
    findStartThread: () => ({ kind: 'none' }),
    sendMessage: () => ({ kind: 'sent' }),
    addProject: () => ({ kind: 'added' }),
  };

  const result = within(a, (context) => startTask(context, { name: `fix-login@${APP_KEY}` }, { session: 'session-other' }, t3));

  assert.equal(result.status, 'started', JSON.stringify(result));
  assert.equal(started.length, 1);
  assert.notEqual(storedStart(a)?.id, start.id);
});

test('ledger list shows a start that the target\'s expired result released as expired, also in its --json', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = requested(a, b);
  b.clock.advance(8.5 * MINUTE);
  pickUp(b, fakeT3().t3);
  assert.equal(resultOn(bare, start.id)?.state, 'expired');
  pull(a);
  const run = { clock: a.clock, env: quietEnv(a.m) };

  const listed = JSON.parse(ok(await runInProcessWith(a.h, a.m.app, run, 'list', '--json'))) as { tasks: { slug: string; startExpired?: boolean }[] };

  assert.equal(listed.tasks.find(({ slug }) => slug === TASK.slug)?.startExpired, true);
  assert.match(ok(await runInProcessWith(a.h, a.m.app, run, 'list')), /fix-login.*start expired/);
});

// ------------------------------------------------------ restarts, stale clones and what the remote's tip holds

/** A plain clone of the remote in B's HOME pushes `result` as B's result, as a stale clone of B never sees. */
function otherWrites(b: Side, bare: string, result: MailboxResult): void {
  const other = path.join(b.h, `other-writer-${result.at.replace(/\W/g, '')}`);
  git(b.h, b.h, 'clone', '--quiet', bare, other);
  const file = path.join(other, resultFile(result.id));
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(result, null, 2)}\n`);
  git(b.h, other, 'add', '-A', '-f');
  git(b.h, other, 'commit', '--quiet', '--no-verify', '-m', 'another writer');
  git(b.h, other, 'push', '--quiet', '--no-verify', bare, 'HEAD:refs/heads/main');
}

/** Gives the task the start block `start` on A, and pushes it. */
function seedBlock(a: Side, start: Start): void {
  within(a, ({ store }) => assert.ok(store.backlog.update(TASK.repo, TASK.slug, (text) => setLocationBullet(text, 'start', startText(start)) ?? assert.fail('no ## Location'))));
  sync(a);
}

/** A requests the start of `start`, whatever state its block is in. */
function requestOf(a: Side, b: Side, start: Start): void {
  const sent = within(a, (context) =>
    requestStart(context, { repo: TASK.repo, start, to: 'host-b', message: startLine(start.id), root: b.m.app, thread: 'thread-a', putBack: () => putBack(context, TASK, start, undefined) }),
  );
  assert.equal(sent.kind, 'requested', JSON.stringify(sent));
  pull(b);
}

test('a restart looks for the thread in the root its attempt logged, and under another root now it launches nothing and is unknown', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = requested(a, b);
  crashedAfter(b, start.id, { claimed: true, root: a.m.app });
  b.clock.advance(3 * MINUTE);
  const fake = fakeT3();

  pickUp(b, fake.t3);

  assert.deepEqual(fake.lookedIn, [a.m.app]);
  assert.equal(fake.threads.length, 0);
  assert.equal(resultOn(bare, start.id)?.state, 'unknown');
});

test('a reservation that launched already, with a thread, is never launched fresh: it gets launched with that thread', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = reserveFor(a);
  seedBlock(a, { ...start, state: 'launched', attempt: start.since, thread: 'thread-5' });
  requestOf(a, b, start);
  const fake = fakeT3();

  pickUp(b, fake.t3);

  assert.equal(fake.threads.length, 0);
  assert.deepEqual([resultOn(bare, start.id)?.state, resultOn(bare, start.id)?.thread], ['launched', 'thread-5']);
});

test('a reservation left launching, with no thread, gets only the lookup: with no thread found it is unknown', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = reserveFor(a);
  seedBlock(a, { ...start, state: 'launching', attempt: start.since });
  requestOf(a, b, start);
  b.clock.advance(3 * MINUTE);
  const fake = fakeT3();

  pickUp(b, fake.t3);

  assert.equal(fake.threads.length, 0);
  assert.equal(fake.state.lookups, 1);
  assert.equal(resultOn(bare, start.id)?.state, 'unknown');
});

test('an overdue pickup on a stale clone never writes expired over a claim the remote holds', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = requested(a, b);
  const theirs: MailboxResult = { version: 1, id: start.id, kind: 'start', host: 'host-b', at: T0, state: 'launching' };
  otherWrites(b, bare, theirs);
  b.clock.advance(8.5 * MINUTE);
  const fake = fakeT3();

  pickUp(b, fake.t3);

  assert.deepEqual(resultOn(bare, start.id), theirs);
  assert.equal(fake.threads.length, 0);
});

test('a relaunch reads the result on the remote first, and stops at a claim of another attempt there', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = requested(a, b);
  crashedAfter(b, start.id, { claimed: true });
  const theirs: MailboxResult = { version: 1, id: start.id, kind: 'start', host: 'host-b', at: new Date(Date.parse(T0) + MINUTE).toISOString(), state: 'launching' };
  otherWrites(b, bare, theirs);
  b.clock.advance(3 * MINUTE);
  const fake = fakeT3();

  pickUp(b, fake.t3);

  assert.equal(fake.threads.length, 0);
  assert.deepEqual(resultOn(bare, start.id), theirs);
});

test('a request whose deadline is later than its reservation\'s expiry is denied', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = reserveFor(a);
  forged(a, b, start.id, { deadline: new Date(Date.parse(start.expires) + MINUTE).toISOString() });
  const fake = fakeT3();

  pickUp(b, fake.t3);

  refusedWith(bare, b, fake, start.id, { state: 'denied', check: 'deadline' });
});

test('the reservation is read again right before the claim: one dropped during the project add launches nothing', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = requested(a, b);
  const fake = fakeT3();
  fake.state.duringAdd = () => {
    within(a, (context) => dropStart(context, TASK, { id: start.id, caller: 'caller-a' }));
    sync(a);
    pull(b);
  };

  pickUp(b, fake.t3);

  refusedWith(bare, b, fake, start.id, { state: 'denied', check: 'reservation' });
});

test('the project id t3 gives with the thread goes on the launched result', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = requested(a, b);
  const fake = fakeT3();
  fake.state.projectId = 'project-1';

  pickUp(b, fake.t3);

  assert.deepEqual([resultOn(bare, start.id)?.thread, resultOn(bare, start.id)?.project], ['thread-1', 'project-1']);
  assert.equal(launchLog(b, start.id).attempts[0]?.projectId, 'project-1', 'the log keeps the project id with the thread');
});

test('a thread recovered from the log is launched with the project id logged with it', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = requested(a, b);
  crashedAfter(b, start.id, { claimed: true, thread: 'thread-4', projectId: 'project-4' });

  pickUp(b, fakeT3().t3);

  assert.deepEqual([resultOn(bare, start.id)?.thread, resultOn(bare, start.id)?.project], ['thread-4', 'project-4']);
});

test('a restart checks the deadline before the 2-minute wait, so a late attempt ends unknown rather than waiting it out', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = requested(a, b);
  b.clock.advance(8 * MINUTE);
  crashedAfter(b, start.id, { claimed: true });
  b.clock.advance(0.5 * MINUTE);
  const fake = fakeT3();

  pickUp(b, fake.t3);

  assert.equal(fake.threads.length, 0);
  assert.equal(resultOn(bare, start.id)?.state, 'unknown');
});

test('a claim checks the reservation on the tip it is built on: one withdrawn and pushed after B read it, with no pull on B, launches nothing', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = requested(a, b);
  const fake = fakeT3();
  fake.state.duringAdd = () => {
    within(a, (context) => dropStart(context, TASK, { id: start.id, caller: 'caller-a' }));
    sync(a);
  };

  pickUp(b, fake.t3);

  assert.equal(fake.threads.length, 0);
  assert.deepEqual([resultOn(bare, start.id)?.state, resultOn(bare, start.id)?.check], ['denied', 'reservation']);
  assert.deepEqual(launchLog(b, start.id).attempts.map(({ dropped }) => dropped), [true], 'the attempt is dropped, as no claim of it landed');
});

test('a restart whose block launched with a thread meanwhile is launched with that thread, though the lookup finds none yet', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = requested(a, b);
  crashedAfter(b, start.id, { claimed: true });
  within(a, ({ store }) => assert.ok(store.backlog.update(TASK.repo, TASK.slug, (text) => setLocationBullet(text, 'start', startText({ ...start, state: 'launched', attempt: start.since, thread: 'thread-7' })) ?? assert.fail('no ## Location'))));
  sync(a);
  pull(b);
  b.clock.advance(3 * MINUTE);
  const fake = fakeT3();

  pickUp(b, fake.t3);

  assert.equal(fake.state.lookups, 1);
  assert.equal(fake.threads.length, 0);
  assert.deepEqual([resultOn(bare, start.id)?.state, resultOn(bare, start.id)?.thread], ['launched', 'thread-7']);
});

test('a restart whose request has another message than its attempt logged launches nothing and is unknown', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = requested(a, b);
  crashedAfter(b, start.id, { claimed: true, message: `${startLine(start.id)} again` });
  b.clock.advance(3 * MINUTE);
  const fake = fakeT3();

  pickUp(b, fake.t3);

  assert.deepEqual(fake.lookedIn, [b.m.app], 'the lookup is where the attempt launched');
  assert.equal(fake.threads.length, 0);
  assert.equal(resultOn(bare, start.id)?.state, 'unknown');
});

test('a relaunch on this host\'s own claim reads the reservation on the remote first: one withdrawn there, with no pull on B, launches nothing', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = requested(a, b);
  crashedAfter(b, start.id, { claimed: true });
  within(a, (context) => dropStart(context, TASK, { id: start.id, caller: 'caller-a' }));
  sync(a);
  b.clock.advance(3 * MINUTE);
  const fake = fakeT3();

  pickUp(b, fake.t3);

  assert.equal(fake.threads.length, 0);
  assert.equal(resultOn(bare, start.id)?.state, 'unknown');
  assert.equal(launchLog(b, start.id).attempts.length, 1, 'no attempt is logged for a launch that never began');
});

test('a restart whose block arrived with its thread is launched with that thread, though the lookup finds none', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = requested(a, b);
  crashedAfter(b, start.id, { claimed: true });
  within(a, (context) => markArrived(context, TASK, start.id, 'thread-8'));
  sync(a);
  pull(b);
  const fake = fakeT3();

  pickUp(b, fake.t3);

  assert.equal(fake.state.lookups, 1);
  assert.equal(fake.threads.length, 0);
  assert.deepEqual([resultOn(bare, start.id)?.state, resultOn(bare, start.id)?.thread], ['launched', 'thread-8']);
});

// ---------------------------------------------------------------------------------------------- the request it serves

const DAY = 24 * 60 * MINUTE;

let removers = 0;

/** The requester removes `file` on the remote, as its own removal of its request, a later step, will make it; the target does not pull it. */
function removedOnRemote(a: Side, bare: string, file: string): void {
  const other = path.join(a.h, `remover-${++removers}`);
  git(a.h, a.h, 'clone', '--quiet', bare, other);
  git(a.h, other, 'rm', '--quiet', file);
  git(a.h, other, 'commit', '--quiet', '--no-verify', '-m', 'the requester removes its request');
  git(a.h, other, 'push', '--quiet', '--no-verify', 'origin', 'HEAD:main');
}

const checkoutOn = (b: Side, root: string): void => within(b, ({ store }) => store.hosts.write({ host: 'host-b', claims: [], repos: { [APP_KEY]: root }, mailbox: SERVING, writtenAt: T0 }));

test('a denied start whose request is gone, tidied a day later while the clone still holds the request, is not launched once it would pass', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  checkoutOn(b, '/Users/me/elsewhere/app');
  sync(b);
  const start = requested(a, b);
  const fake = fakeT3();
  pickUp(b, fake.t3);
  assert.deepEqual([resultOn(bare, start.id)?.state, resultOn(bare, start.id)?.check], ['denied', 'root']);
  const file = `requests/host-a/${start.id}.json`;
  removedOnRemote(a, bare, file);
  b.clock.advance(DAY + MINUTE);
  within(b, (context) => tidyMailbox(context, b.clock.now()));
  assert.equal(resultOn(bare, start.id), undefined, 'the denied result is tidied a day after its request went');
  checkoutOn(b, b.m.app);
  assert.ok(existsSync(path.join(b.h, '.claude/ledger-data', file)), 'the clone, not pulled since, still holds the request');

  const picked = pickUp(b, fake.t3);

  assert.deepEqual(fake.threads, [], JSON.stringify(picked));
  assert.deepEqual(fake.added, [], 'no project is added for it');
  assert.equal(resultOn(bare, start.id), undefined, 'nothing answers a request the remote no longer holds');
  assert.deepEqual(launchLog(b, start.id).attempts, [], 'no attempt is made');
});

// ---------------------------------------------------------------------------------------------- a withdrawn request

test('a start whose request the remote no longer holds gets no project, no launch and no result', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = requested(a, b);
  removedOnRemote(a, bare, `requests/host-a/${start.id}.json`);
  const fake = fakeT3();

  const picked = pickUp(b, fake.t3);

  assert.deepEqual(fake.added, [], JSON.stringify(picked));
  assert.deepEqual(fake.threads, []);
  assert.equal(resultOn(bare, start.id), undefined);
  assert.deepEqual(launchLog(b, start.id).attempts, []);
});

test('a refusal of a start whose request the remote no longer holds is not written', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  checkoutOn(b, '/Users/me/elsewhere/app');
  sync(b);
  const start = requested(a, b);
  removedOnRemote(a, bare, `requests/host-a/${start.id}.json`);

  const picked = pickUp(b, fakeT3().t3);

  assert.equal(resultOn(bare, start.id), undefined, JSON.stringify(picked));
});

test('a start whose request is withdrawn while its project is added gets no failed result, and no launch', async (t) => {
  for (const addFails of [true, false]) {
    await t.test(addFails ? 'the add fails' : 'the add works', async (t) => {
      const { bare, a, b } = await twoHosts(t);
      const start = requested(a, b);
      const fake = fakeT3();
      fake.state.addFails = addFails;
      fake.state.duringAdd = () => removedOnRemote(a, bare, `requests/host-a/${start.id}.json`);

      const picked = pickUp(b, fake.t3);

      assert.deepEqual(fake.added, [b.m.app], JSON.stringify(picked));
      assert.deepEqual(fake.threads, []);
      assert.equal(resultOn(bare, start.id), undefined);
      assert.deepEqual(launchLog(b, start.id).attempts.map(({ dropped }) => dropped), addFails ? [] : [true], 'a claim on a tip without its request is dropped');
    });
  }
});

test('a launched result from the log is not written over no result once the request is gone from the remote, so a stale clone cannot bring it back', async (t) => {
  const { bare, a, b } = await twoHosts(t);
  const start = requested(a, b);
  const fake = fakeT3();
  assert.notEqual(
    withLaunchLog(b.h, start.id, (log) => {
      log.recordAttempt(T0, { root: b.m.app, messageSha256: messageSha256(startLine(start.id)) });
      log.recordThread(T0, 'thread-9');
    }),
    'busy',
  );
  const other = plainClone(a.m, 'remover');
  rmSync(path.join(other, `requests/host-a/${start.id}.json`));
  pushFrom(a.m, other, 'the requester removes its request');

  const picked = pickUp(b, fake.t3);

  assert.equal(resultOn(bare, start.id), undefined, JSON.stringify(picked));
  assert.equal(fake.threads.length, 0);
});
