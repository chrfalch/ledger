import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { replaceGitForTests } from '../tools/ledger/git.js';
import { recordStartThread } from '../tools/ledger/start-reservation.js';
import { arriveTask, type ArriveResult } from '../tools/ledger/start-task.js';
import type { LedgerStore } from '../tools/ledger/store.js';
import { backlogTask, fakeCommit, fakeRepository, fakeWorktreeTask, ok, worktreeOf } from './ledger-core-fixtures.js';
import { ENVIRONMENT, inside, jsonOf, ledgerOf, liveStart, MINUTE, NOW, recordCheckout, seedStart, SESSION, world, type World } from './ledger-task-start-shared.js';

const IN_THREAD = { CLAUDE_CODE_SESSION_ID: SESSION, T3CODE_THREAD_ID: 'thread-arrived' };
const parentOf = (w: World, repoKey = w.key) => ({ repoKey, slug: 'epic', thread: 'thread-epic', environment: 'env-epic' });

function as<S extends ArriveResult['status']>(result: ArriveResult, status: S): Extract<ArriveResult, { status: S }> {
  assert.equal(result.status, status, JSON.stringify(result));
  return result as Extract<ArriveResult, { status: S }>;
}

/** A backlog task fix-login of app with a live start Live-1 of this host. */
function reservedTask(w: World, fields: Parameters<typeof liveStart>[1] = {}): void {
  backlogTask(w.h, w.app, { slug: 'fix-login' }, { store: w.store });
  seedStart(w, 'fix-login', liveStart(w, fields));
}

const arrive = (w: World, id: string, { cwd = w.app, pause }: { cwd?: string; pause?: (ms: number) => void } = {}): ArriveResult =>
  inside(w, { cwd, env: IN_THREAD }, (context) => arriveTask(context, `fix-login@${w.key}`, { start: id }, { pause: pause ?? ((ms) => w.clock.advance(ms)) }));

// -------------------------------------------------------------------------------------------------- A8 arrive --start

test('arrive --start makes the worktree, claims the task, writes started by from the reservation and marks the start arrived with this thread', async (t) => {
  const w = world(t);
  reservedTask(w, { state: 'launched', thread: 'thread-arrived', parent: parentOf(w) });

  const result = jsonOf(await w.runWith(w.app, { clock: w.clock, env: IN_THREAD }, 'task', 'arrive', `fix-login@${w.key}`, '--start', 'Live-1', '--json'));

  assert.deepEqual([result.status, result.worktree], ['arrived', worktreeOf(w.app, 'fix-login')]);
  const { location } = ledgerOf(w, 'fix-login');
  assert.ok(w.store.active.has(w.key, 'fix-login'), 'fix-login is not active');
  assert.equal(location.claim?.session, SESSION);
  assert.equal(location.startedBy, 'thread-epic@env-epic');
  assert.deepEqual([location.start?.state, location.start?.thread], ['arrived', 'thread-arrived']);
});

test('arrive --start keeps a started by the task has, and records the arriving thread on a start that has none', (t) => {
  const w = world(t);
  reservedTask(w, { parent: parentOf(w, 'github.com/me/other') });
  assert.ok(w.store.backlog.update(w.key, 'fix-login', (text) => text.replace('- design refs: none', '- design refs: none\n- started by: thread-first@env-first')));

  as(arrive(w, 'Live-1'), 'arrived');

  const { location } = ledgerOf(w, 'fix-login');
  assert.equal(location.startedBy, 'thread-first@env-first');
  assert.equal(location.start?.thread, 'thread-arrived');
});

// LLP 0004 "Parent signal": the new form waits for STARTED_BY_FLOOR, which a test sets with LEDGER_TEST_STARTED_BY_FLOOR.

const LEDGER_CHECKOUT = 'ledger';

/**
 * A stand-in ledger checkout with the commits `old` and then `floor`, which LEDGER_TEST_STARTED_BY_FLOOR makes the floor,
 * and the host records of `ledgerCommits`, each naming its ledger commit.
 */
function startedByFloor(w: World, ledgerCommits: (commits: { old: string; floor: string }) => Record<string, string>): NodeJS.ProcessEnv {
  const checkout = w.repos.addRepo(path.join(w.h, LEDGER_CHECKOUT));
  const old = fakeCommit(w.fake, checkout, 'old');
  const floor = fakeCommit(w.fake, checkout, 'floor');
  for (const [host, ledgerCommit] of Object.entries(ledgerCommits({ old, floor }))) {
    w.store.hosts.write({ ...(w.store.hosts.read(host) ?? { host, claims: [], repos: {}, writtenAt: NOW }), ledgerCommit });
  }
  return { LEDGER_TEST_LEDGER_REPO: checkout, LEDGER_TEST_STARTED_BY_FLOOR: floor };
}

/**
 * arrive with `env` added. The floor check reads git's exit status, which the fake git leaves out, so in the stand-in
 * ledger checkout an answer gets the status real git gives it: 0, else 1.
 */
function arriveWith(w: World, env: NodeJS.ProcessEnv): ArriveResult {
  const checkout = path.join(w.h, LEDGER_CHECKOUT);
  const previous = replaceGitForTests((folder, args, ...rest) => {
    const answer = w.fake.runner(folder, args, ...rest);
    return folder === checkout ? { ...answer, status: answer.ok ? 0 : 1 } : answer;
  });
  try {
    return inside(w, { cwd: w.app, env: { ...IN_THREAD, ...env } }, (context) => arriveTask(context, `fix-login@${w.key}`, { start: 'Live-1' }, { pause: (ms) => w.clock.advance(ms) }));
  } finally {
    replaceGitForTests(previous);
  }
}

test('arrive --start writes started by in the new form, with the parent of the reservation, once every host record contains the floor', (t) => {
  const w = world(t);
  reservedTask(w, { parent: parentOf(w) });
  const env = startedByFloor(w, ({ floor }) => ({ [w.store.host ?? assert.fail('no host')]: floor, 'host-b': floor }));

  as(arriveWith(w, env), 'arrived');

  assert.equal(ledgerOf(w, 'fix-login').location.startedBy, `${w.key}/epic thread-epic@env-epic`);
});

test('arrive --start writes started by in the old form while a host record lacks the floor', (t) => {
  const w = world(t);
  reservedTask(w, { parent: parentOf(w) });
  const env = startedByFloor(w, ({ old, floor }) => ({ [w.store.host ?? assert.fail('no host')]: floor, 'host-b': old }));

  as(arriveWith(w, env), 'arrived');

  assert.equal(ledgerOf(w, 'fix-login').location.startedBy, 'thread-epic@env-epic');
});

test('arrive --start writes started by in the old form while no floor is set', (t) => {
  const w = world(t);
  reservedTask(w, { parent: parentOf(w) });
  const { LEDGER_TEST_LEDGER_REPO } = startedByFloor(w, ({ floor }) => ({ [w.store.host ?? assert.fail('no host')]: floor }));

  as(arriveWith(w, { LEDGER_TEST_LEDGER_REPO }), 'arrived');

  assert.equal(ledgerOf(w, 'fix-login').location.startedBy, 'thread-epic@env-epic');
});

test('arrive --start of a reservation with no parent writes no started by (R3)', (t) => {
  const w = world(t);
  reservedTask(w);
  const env = startedByFloor(w, ({ floor }) => ({ [w.store.host ?? assert.fail('no host')]: floor }));

  as(arriveWith(w, env), 'arrived');

  assert.equal(ledgerOf(w, 'fix-login').location.startedBy, undefined);
});

test('arrive --start writes no started by from a parent link it cannot read, whatever the floor', (t) => {
  for (const floorMet of [false, true]) {
    const w = world(t);
    reservedTask(w, { parent: { ...parentOf(w), environment: 'env-epic@X' } });
    const env = startedByFloor(w, ({ floor }) => ({ [w.store.host ?? assert.fail('no host')]: floor }));

    as(arriveWith(w, floorMet ? env : {}), 'arrived');

    assert.equal(ledgerOf(w, 'fix-login').location.startedBy, undefined, `floor met: ${floorMet}`);
  }
});

test('arrive --start refuses a start id the task does not hold, after waiting 30 s for it to appear', (t) => {
  const w = world(t);
  reservedTask(w);
  let waited = 0;

  const refused = as(arrive(w, 'Other-9', { pause: (ms) => ((waited += ms), w.clock.advance(ms)) }), 'refused');

  assert.match(refused.reason, /Other-9/);
  assert.ok(waited >= 30_000 && waited <= 31_000, `waited ${waited} ms`);
  assert.equal(ledgerOf(w, 'fix-login').location.start?.state, 'reserved');
  assert.equal(w.store.active.has(w.key, 'fix-login'), false);
});

test('arrive --start waits for a start that appears in the store within 30 s', (t) => {
  const w = world(t);
  backlogTask(w.h, w.app, { slug: 'fix-login' }, { store: w.store });
  let pauses = 0;
  const pause = (ms: number): void => {
    w.clock.advance(ms);
    if (++pauses === 3) seedStart(w, 'fix-login', liveStart(w, { id: 'Late-1' }));
  };

  as(arrive(w, 'Late-1', { pause }), 'arrived');

  assert.equal(pauses, 3);
});

test('arrive --start refuses an expired start, and one reserved for another host', (t) => {
  const w = world(t);
  reservedTask(w, { expires: new Date(w.clock.now().getTime() - MINUTE).toISOString() });

  assert.match(as(arrive(w, 'Live-1'), 'refused').reason, /expired/);

  seedStart(w, 'fix-login', liveStart(w, { id: 'Far-1', host: 'far-away' }));
  assert.match(as(arrive(w, 'Far-1'), 'refused').reason, /far-away/);
  assert.equal(w.store.active.has(w.key, 'fix-login'), false);
});

test('arrive --start refuses a launched thread outside the task’s checkout', (t) => {
  const w = world(t);
  reservedTask(w);

  const refused = as(arrive(w, 'Live-1', { cwd: w.h }), 'refused');

  assert.match(refused.reason, new RegExp(w.app));
  assert.equal(ledgerOf(w, 'fix-login').location.start?.state, 'reserved');
  assert.equal(existsSync(worktreeOf(w.app, 'fix-login')), false);
});

// ---------------------------------------------------------------------------------------------------- A9 a parent

test('arrive --start of a parent makes no worktree and claims nothing, but records this thread and environment as the parent’s', async (t) => {
  const w = world(t);
  backlogTask(w.h, w.app, { slug: 'fix-login' }, { store: w.store });
  ok(await w.runWith(w.app, { clock: w.clock }, 'task', 'new', 'epic', '--goal', 'The parent.'));
  ok(await w.runWith(w.app, { clock: w.clock }, 'tree', 'add', 'epic', 'fix-login'));
  seedStart(w, 'epic', liveStart(w, { id: 'Epic-1' }));

  const result = as(inside(w, { cwd: w.app, env: IN_THREAD }, (context) => arriveTask(context, `epic@${w.key}`, { start: 'Epic-1' }, {})), 'arrived');

  assert.deepEqual([result.parent, result.worktree], [true, undefined]);
  const { location } = ledgerOf(w, 'epic');
  assert.deepEqual([location.thread, location.environment, location.claim, location.start?.state], ['thread-arrived', ENVIRONMENT, undefined, 'arrived']);
  assert.equal(w.store.active.has(w.key, 'epic'), false, 'the parent was promoted');
  assert.equal(w.store.active.has(w.key, 'fix-login'), false, 'a child was started');
});

// --------------------------------------------------------------------------------------------------- A10 --resume

test('arrive --resume of an active task this session holds gives its worktree', async (t) => {
  const w = world(t);
  fakeWorktreeTask(w.fake, w.h, w.app, { slug: 'fix-login' }, { store: w.store });
  ok(await w.runWith(w.app, { clock: w.clock }, 'task', 'claim', 'fix-login', '--session', SESSION));

  const result = jsonOf(await w.runWith(w.app, { clock: w.clock, env: IN_THREAD }, 'task', 'arrive', `fix-login@${w.key}`, '--resume', '--json'));

  assert.deepEqual([result.status, result.worktree], ['arrived', worktreeOf(w.app, 'fix-login')]);
  assert.equal(ledgerOf(w, 'fix-login').location.claim?.session, SESSION);
});

test('arrive --resume of a task handed over by a clear point takes the claim over from that session', async (t) => {
  const w = world(t);
  fakeWorktreeTask(w.fake, w.h, w.app, { slug: 'fix-login' }, { store: w.store });
  ok(await w.runWith(w.app, { clock: w.clock }, 'task', 'claim', 'fix-login', '--session', 'session-before'));

  const result = jsonOf(await w.runWith(w.app, { clock: w.clock, env: IN_THREAD }, 'task', 'arrive', `fix-login@${w.key}`, '--resume', '--from', 'session-before', '--json'));

  assert.equal(result.status, 'arrived');
  assert.equal(ledgerOf(w, 'fix-login').location.claim?.session, SESSION);
});

test('arrive --resume refuses a task whose claim another session left to expire, and a backlog task', async (t) => {
  const w = world(t);
  fakeWorktreeTask(w.fake, w.h, w.app, { slug: 'fix-login' }, { store: w.store });
  ok(await w.runWith(w.app, { clock: w.clock }, 'task', 'claim', 'fix-login', '--session', 'session-other'));
  w.clock.advance(24 * 60 * MINUTE);
  backlogTask(w.h, w.app, { slug: 'later' }, { store: w.store });

  for (const slug of ['fix-login', 'later']) {
    const result = jsonOf(await w.runWith(w.app, { clock: w.clock, env: IN_THREAD }, 'task', 'arrive', `${slug}@${w.key}`, '--resume', '--json'));
    assert.equal(result.status, 'refused', `${slug}: ${JSON.stringify(result)}`);
  }
  assert.equal(ledgerOf(w, 'fix-login').location.claim?.session, 'session-other');
});

test('arrive --resume of a task another session holds live exits 3 with its claim, as ledger task claim does, and claims nothing', async (t) => {
  const w = world(t);
  fakeWorktreeTask(w.fake, w.h, w.app, { slug: 'fix-login' }, { store: w.store });
  ok(await w.runWith(w.app, { clock: w.clock }, 'task', 'claim', 'fix-login', '--session', 'session-other'));

  const ran = await w.runWith(w.app, { clock: w.clock, env: IN_THREAD }, 'task', 'arrive', `fix-login@${w.key}`, '--resume', '--json');

  assert.equal(ran.status, 3, ran.stdout);
  const answer = JSON.parse(ran.stdout) as { ok: boolean; held?: { session: string } };
  assert.deepEqual([answer.ok, answer.held?.session], [false, 'session-other']);
  assert.equal(ledgerOf(w, 'fix-login').location.claim?.session, 'session-other');
});

test('arrive --resume of a bare slug finds its active task in the store, whatever folder it runs in', async (t) => {
  const w = world(t);
  fakeWorktreeTask(w.fake, w.h, w.app, { slug: 'fix-login' }, { store: w.store });
  ok(await w.runWith(w.app, { clock: w.clock }, 'task', 'claim', 'fix-login', '--session', SESSION));

  const result = jsonOf(await w.runWith(w.h, { clock: w.clock, env: IN_THREAD }, 'task', 'arrive', 'fix-login', '--resume', '--json'));

  assert.deepEqual([result.status, result.repo, result.worktree], ['arrived', w.key, worktreeOf(w.app, 'fix-login')]);
});

const OTHER_KEY = 'github.com/other/app';

/** fix-login active in app and in a second repo, other-app; `holder` claims the one of other-app. */
async function inTwoRepos(w: World, holder?: string): Promise<string> {
  const other = fakeRepository(w.fake, w.h, path.join(w.h, 'repos/other-app'), `https://${OTHER_KEY}.git`);
  recordCheckout(w, w.key, w.app);
  recordCheckout(w, OTHER_KEY, other);
  fakeWorktreeTask(w.fake, w.h, w.app, { slug: 'fix-login' }, { store: w.store });
  fakeWorktreeTask(w.fake, w.h, other, { slug: 'fix-login' }, { store: w.store });
  if (holder !== undefined) ok(await w.runWith(other, { clock: w.clock }, 'task', 'claim', 'fix-login', '--session', holder));
  return other;
}

test('arrive --resume of a bare slug active in two repos resumes the one this session holds', async (t) => {
  const w = world(t);
  const other = await inTwoRepos(w, SESSION);

  const result = jsonOf(await w.runWith(w.h, { clock: w.clock, env: IN_THREAD }, 'task', 'arrive', 'fix-login', '--resume', '--json'));

  assert.deepEqual([result.status, result.repo, result.worktree], ['arrived', OTHER_KEY, worktreeOf(other, 'fix-login')]);
});

test('arrive --resume of a bare slug active in two repos, neither held by this session, refuses and names both', async (t) => {
  const w = world(t);
  await inTwoRepos(w, 'session-other');

  const result = jsonOf(await w.runWith(w.h, { clock: w.clock, env: IN_THREAD }, 'task', 'arrive', 'fix-login', '--resume', '--json'));

  assert.equal(result.status, 'refused', JSON.stringify(result));
  for (const key of [w.key, OTHER_KEY]) assert.match(String(result.reason), new RegExp(key.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')));
});

test('arrive --resume of a bare slug that no active task has refuses, so that the caller starts it', async (t) => {
  const w = world(t);
  backlogTask(w.h, w.app, { slug: 'later' }, { store: w.store });

  const result = jsonOf(await w.runWith(w.h, { clock: w.clock, env: IN_THREAD }, 'task', 'arrive', 'later', '--resume', '--json'));

  assert.equal(result.status, 'refused', JSON.stringify(result));
});

test('arrive --start of a bare slug fails: a start names the key of its repo', async (t) => {
  const w = world(t);
  reservedTask(w);

  const ran = await w.runWith(w.app, { clock: w.clock, env: IN_THREAD }, 'task', 'arrive', 'fix-login', '--start', 'Live-1', '--json');

  assert.equal(ran.status, 2, ran.stdout);
});

test('task arrive is not in the help of task', async (t) => {
  const w = world(t);

  const help = await w.run(w.h, 'task', '--help');

  assert.match(help.stdout, /\bstart\b/);
  assert.doesNotMatch(help.stdout, /\barrive\b/);
});

// ------------------------------------------------------------------------------------------------------- review

test('arrive --start with no session is refused, and the start stays as it was', async (t) => {
  const w = world(t);
  reservedTask(w);

  const ran = await w.runWith(w.app, { clock: w.clock, env: { T3CODE_THREAD_ID: 'thread-arrived' } }, 'task', 'arrive', `fix-login@${w.key}`, '--start', 'Live-1', '--json');

  assert.equal(ran.status, 2, ran.stdout);
  assert.match(ran.stdout, /session/);
  assert.equal(ledgerOf(w, 'fix-login').location.start?.state, 'reserved');
});

test('arrive --start whose start is taken over while it arrives gives the worktree it made, with a warning', (t) => {
  const w = world(t);
  reservedTask(w);
  const takenOverOnCreate = (store: LedgerStore): LedgerStore => ({
    ...store,
    active: {
      ...store.active,
      create: (repo, slug, text) => {
        const made = store.active.create(repo, slug, text);
        if (made) seedStart(w, slug, liveStart(w, { id: 'Other-2' }));
        return made;
      },
    },
  });

  const arrived = as(inside(w, { cwd: w.app, env: IN_THREAD, store: takenOverOnCreate }, (context) => arriveTask(context, `fix-login@${w.key}`, { start: 'Live-1' }, {})), 'arrived');

  assert.equal(arrived.worktree, worktreeOf(w.app, 'fix-login'));
  assert.match(arrived.warning ?? '', /Live-1.*Other-2/);
  const { location } = ledgerOf(w, 'fix-login');
  assert.deepEqual([location.start?.id, location.start?.state, location.claim?.session], ['Other-2', 'reserved', SESSION]);
});

test('arrive --start arrives though the launch of its start records this thread on the backlog ledger while it makes the worktree', (t) => {
  const w = world(t);
  reservedTask(w, { state: 'launching' });
  let recorded = false;
  const recordedOnCreate = (store: LedgerStore): LedgerStore => ({
    ...store,
    active: {
      ...store.active,
      create: (repo, slug, text) => {
        if (!recorded) recorded = inside(w, { cwd: w.app }, (context) => recordStartThread(context, { repo: w.key, slug }, 'Live-1', 'thread-arrived'));
        return store.active.create(repo, slug, text);
      },
    },
  });

  as(inside(w, { cwd: w.app, env: IN_THREAD, store: recordedOnCreate }, (context) => arriveTask(context, `fix-login@${w.key}`, { start: 'Live-1' }, {})), 'arrived');

  assert.ok(recorded);
  assert.equal(w.store.backlog.read(w.key, 'fix-login'), undefined);
  const { location } = ledgerOf(w, 'fix-login');
  assert.deepEqual([location.start?.id, location.start?.state, location.start?.thread, location.claim?.session], ['Live-1', 'arrived', 'thread-arrived', SESSION]);
});

/**
 * Arrives in `env` on the launching start Live-1 of fix-login, while the launch of that start records `thread` on the
 * backlog ledger just before the active record is written, and, with `otherLine`, another command changes its goal then.
 */
function arriveWhileRecorded(w: World, env: NodeJS.ProcessEnv, thread: string, { otherLine = false } = {}): ArriveResult {
  reservedTask(w, { state: 'launching' });
  let changed = false;
  const changedOnCreate = (store: LedgerStore): LedgerStore => ({
    ...store,
    active: {
      ...store.active,
      create: (repo, slug, text) => {
        if (!changed) {
          changed = true;
          assert.ok(inside(w, { cwd: w.app }, (context) => recordStartThread(context, { repo: w.key, slug }, 'Live-1', thread)));
          if (otherLine) assert.ok(w.store.backlog.update(w.key, slug, (ledger) => ledger.replace('Goal of fix-login.', 'Another goal of fix-login.')));
        }
        return store.active.create(repo, slug, text);
      },
    },
  });
  return inside(w, { cwd: w.app, env, store: changedOnCreate }, (context) => arriveTask(context, `fix-login@${w.key}`, { start: 'Live-1' }, {}));
}

/** That the arrival started nothing: no active record or worktree is left, and the backlog ledger keeps Live-1 with `thread`. */
function assertNothingStarted(w: World, thread: string): void {
  assert.equal(w.store.active.has(w.key, 'fix-login'), false);
  assert.equal(existsSync(worktreeOf(w.app, 'fix-login')), false);
  const { location } = ledgerOf(w, 'fix-login');
  assert.deepEqual([location.start?.id, location.start?.state, location.start?.thread], ['Live-1', 'launched', thread]);
}

const CHANGED = /Another command changed the backlog ledger/;

test('arrive --start starts nothing when the launch of its start records another thread while it makes the worktree', (t) => {
  const w = world(t);

  assert.throws(() => arriveWhileRecorded(w, IN_THREAD, 'thread-other'), CHANGED);

  assertNothingStarted(w, 'thread-other');
});

test('arrive --start starts nothing when the launch of its start records this thread and another line of the backlog ledger changes while it makes the worktree', (t) => {
  const w = world(t);

  assert.throws(() => arriveWhileRecorded(w, IN_THREAD, 'thread-arrived', { otherLine: true }), CHANGED);

  assertNothingStarted(w, 'thread-arrived');
  assert.match(w.store.backlog.read(w.key, 'fix-login')?.text ?? '', /Another goal of fix-login\./);
});

test('arrive --start in no T3 thread starts nothing when the launch of its start records a thread while it makes the worktree', (t) => {
  const w = world(t);

  assert.throws(() => arriveWhileRecorded(w, { CLAUDE_CODE_SESSION_ID: SESSION }, 'thread-arrived'), CHANGED);

  assertNothingStarted(w, 'thread-arrived');
});

test('arrive --start keeps a started by line it cannot read', (t) => {
  const w = world(t);
  reservedTask(w, { parent: parentOf(w) });
  assert.ok(w.store.backlog.update(w.key, 'fix-login', (text) => text.replace('- design refs: none', '- design refs: none\n- started by: not a thread')));

  as(arrive(w, 'Live-1'), 'arrived');

  assert.equal(ledgerOf(w, 'fix-login').location.startedBy, 'not a thread');
});

test('arrive --start pulls with the time left of its 30 s, and waits no longer in all', (t) => {
  const w = world(t);
  reservedTask(w);
  const began = w.clock.now().getTime();
  const left = (): number => began + 30_000 - w.clock.now().getTime();
  const given: { pull: number; left: number }[] = [];
  // A slow pull, which takes 1.5 s unless its deadline comes first.
  const pull = (ms: number): void => {
    given.push({ pull: ms, left: left() });
    w.clock.advance(Math.min(1_500, ms));
  };

  as(inside(w, { cwd: w.app, env: IN_THREAD }, (context) => arriveTask(context, `fix-login@${w.key}`, { start: 'Other-9' }, { pause: (ms) => w.clock.advance(ms), pull })), 'refused');

  assert.ok(given.length > 0, 'no pull ran');
  for (const { pull: ms, left: then } of given) assert.ok(ms <= then, `a pull got ${ms} ms with ${then} ms left`);
  assert.equal(w.clock.now().getTime() - began, 30_000);
});

test('arrive --resume --from of a task nobody holds claims it for this session', async (t) => {
  const w = world(t);
  fakeWorktreeTask(w.fake, w.h, w.app, { slug: 'fix-login' }, { store: w.store });

  const result = jsonOf(await w.runWith(w.app, { clock: w.clock, env: IN_THREAD }, 'task', 'arrive', `fix-login@${w.key}`, '--resume', '--from', 'session-before', '--json'));

  assert.deepEqual([result.status, result.worktree], ['arrived', worktreeOf(w.app, 'fix-login')]);
  assert.equal(ledgerOf(w, 'fix-login').location.claim?.session, SESSION);
});

test('arrive --start pulls before it first waits', (t) => {
  const w = world(t);
  backlogTask(w.h, w.app, { slug: 'fix-login' }, { store: w.store });
  const done: string[] = [];
  const pull = (): void => {
    if (!done.includes('pull')) seedStart(w, 'fix-login', liveStart(w, { id: 'Late-1' }));
    done.push('pull');
  };
  const pause = (ms: number): void => {
    done.push('pause');
    w.clock.advance(ms);
  };

  as(inside(w, { cwd: w.app, env: IN_THREAD }, (context) => arriveTask(context, `fix-login@${w.key}`, { start: 'Late-1' }, { pause, pull })), 'arrived');

  assert.deepEqual(done, ['pull']);
});
