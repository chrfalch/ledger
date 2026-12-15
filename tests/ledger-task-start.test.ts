import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { isLiveStart } from '../tools/ledger/format.js';
import { settingsFile } from '../tools/ledger/settings.js';
import { arriveTask, startTask, type StartResult } from '../tools/ledger/start-task.js';
import { backlogTask, fakeRepository, fakeServer, fakeWorktreeTask, ledgerText, ok, putActive, THIS_HOST, worktreeOf } from './ledger-core-fixtures.js';
import { ENVIRONMENT, fakeT3, inside, jsonOf, ledgerOf, liveStart, MINUTE, NOW, recordCheckout, recordParentThread, seedStart, SESSION, world, type World } from './ledger-task-start-shared.js';

const IN_SESSION = { CLAUDE_CODE_SESSION_ID: SESSION };

const fixLogin = (w: World): void => void backlogTask(w.h, w.app, { slug: 'fix-login' }, { store: w.store });

/** startTask of `name`, as a session in `cwd` calls it, with `t3`. */
const start = (w: World, name: string, t3: ReturnType<typeof fakeT3>, { cwd = w.h, env = IN_SESSION }: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): StartResult =>
  inside(w, { cwd, env }, (context) => startTask(context, { name }, {}, t3));

function as<S extends StartResult['status']>(result: StartResult, status: S): Extract<StartResult, { status: S }> {
  assert.equal(result.status, status, JSON.stringify(result));
  return result as Extract<StartResult, { status: S }>;
}

// ------------------------------------------------------------------------------------------------------- A1 new task

test('task start --new from a folder in no repo files the task under the key --repo names, and opens its thread in this host’s checkout', (t) => {
  const w = world(t);
  recordCheckout(w, w.key, w.app);
  const t3 = fakeT3();

  const started = as(
    inside(w, { env: IN_SESSION }, (context) => startTask(context, { new: { slug: 'fix-login', repo: 'app', goal: 'Users cannot log in.' } }, {}, t3)),
    'started',
  );

  assert.deepEqual({ ...started, start: '' }, { status: 'started', slug: 'fix-login', repo: w.key, host: THIS_HOST, project: w.app, thread: 'thread-1', start: '' });
  assert.deepEqual(t3.calls.started.map(({ project, message }) => ({ project, message })), [{ project: w.app, message: `go fix-login@${w.key} #start:${started.start}` }]);
  const ledger = ledgerOf(w, 'fix-login');
  assert.equal(ledger.goal, 'Users cannot log in.');
  assert.ok(w.store.backlog.has(w.key, 'fix-login'), 'the new task is no backlog task of its key');
  assert.deepEqual([ledger.location.start?.id, ledger.location.start?.state, ledger.location.start?.thread], [started.start, 'launched', 'thread-1']);
});

test('task start --new refuses a slug the repo has, as task new does', async (t) => {
  const w = world(t);
  fixLogin(w);

  const ran = await w.runWith(w.h, { clock: w.clock, env: IN_SESSION }, 'task', 'start', '--new', '--slug', 'fix-login', '--goal', 'Again.', '--repo', 'app', '--json');

  assert.notEqual(ran.status, 0);
  assert.match(ran.stdout, /already exists/);
});

// ------------------------------------------------------------------------------------------------- A2 repo by name

test('task start --new asks which repo when --repo names several, and lists every known repo for one it names none of, writing nothing', async (t) => {
  const w = world(t);
  const other = fakeRepository(w.fake, w.h, path.join(w.h, 'repos/other-app'), 'https://github.com/other/app.git');
  recordCheckout(w, w.key, w.app);
  recordCheckout(w, 'github.com/other/app', other);
  const run = (repo: string): ReturnType<typeof w.run> =>
    w.runWith(w.h, { clock: w.clock, env: IN_SESSION }, 'task', 'start', '--new', '--slug', 'fix-login', '--goal', 'Users cannot log in.', '--repo', repo, '--json');

  const asks = jsonOf(await run('app'));
  assert.equal(asks.status, 'asks');
  assert.deepEqual(asks.options, ['github.com/other/app', w.key].sort());
  assert.match(String(asks.question), /app/);

  const none = jsonOf(await run('nowhere'));
  assert.equal(none.status, 'asks');
  assert.deepEqual(none.options, ['github.com/other/app', w.key].sort());
  assert.match(String(none.question), /nowhere/);

  assert.deepEqual([...w.store.backlog.repos()], [], 'a task was written');
});

test('task start --new without --repo asks which repo, listing every known repo whatever folder it runs in, and writes nothing', async (t) => {
  const w = world(t);
  const other = fakeRepository(w.fake, w.h, path.join(w.h, 'repos/other-app'), 'https://github.com/other/app.git');
  recordCheckout(w, w.key, w.app);
  recordCheckout(w, 'github.com/other/app', other);

  for (const cwd of [w.h, w.app]) {
    const asks = jsonOf(await w.runWith(cwd, { clock: w.clock, env: IN_SESSION }, 'task', 'start', '--new', '--slug', 'fix-login', '--goal', 'Users cannot log in.', '--json'));

    assert.deepEqual({ status: asks.status, options: asks.options }, { status: 'asks', options: ['github.com/other/app', w.key].sort() }, cwd);
    assert.match(String(asks.question), /fix-login/);
  }
  assert.deepEqual([...w.store.backlog.repos()], [], 'a task was written');
});

test('task start --new with a --repo that names nothing, and no repo the ledger knows, refuses and writes nothing', async (t) => {
  const w = world(t);

  const refused = jsonOf(await w.runWith(w.h, { clock: w.clock, env: IN_SESSION }, 'task', 'start', '--new', '--slug', 'fix-login', '--goal', 'Users cannot log in.', '--repo', 'nowhere', '--json'));

  assert.equal(refused.status, 'refused', JSON.stringify(refused));
  assert.deepEqual([...w.store.backlog.repos()], [], 'a task was written');
});

test('task start --new refuses a --repo written as a path, even of the checkout it runs in, and writes nothing', async (t) => {
  const w = world(t);
  recordCheckout(w, w.key, w.app);

  for (const repo of ['.', './', w.app, '~/app']) {
    const refused = jsonOf(await w.runWith(w.app, { clock: w.clock, env: IN_SESSION }, 'task', 'start', '--new', '--slug', 'fix-login', '--goal', 'Users cannot log in.', '--repo', repo, '--json'));

    assert.equal(refused.status, 'refused', repo);
  }
  assert.deepEqual([...w.store.backlog.repos()], [], 'a task was written');
});

test('task start --new --design-refs writes the "- design refs:" line, as task new does', async (t) => {
  const w = world(t);
  recordCheckout(w, w.key, w.app);

  const result = jsonOf(await w.runWith(w.app, { clock: w.clock, env: IN_SESSION }, 'task', 'start', '--new', '--slug', 'fix-login', '--goal', 'Users cannot log in.', '--repo', 'app', '--design-refs', '3,12', '--json'));

  assert.equal(result.status, 'in-place', JSON.stringify(result));
  assert.deepEqual(ledgerOf(w, 'fix-login').location.designRefs, ['3', '12']);
});

test('task start --new refuses --design-refs that are no LLP numbers, as task new does, and writes nothing', async (t) => {
  const w = world(t);

  const ran = await w.runWith(w.app, { clock: w.clock, env: IN_SESSION }, 'task', 'start', '--new', '--slug', 'fix-login', '--goal', 'Users cannot log in.', '--repo', 'app', '--design-refs', '3,x', '--json');

  assert.notEqual(ran.status, 0);
  assert.match(ran.stdout + ran.stderr, /--design-refs takes LLP numbers/);
  assert.deepEqual([...w.store.backlog.repos()], [], 'a task was written');
});

test('task start --new from the worktree of a current task notes the new one in its Decisions, as task new does, and names that ledger', async (t) => {
  const w = world(t);
  fakeWorktreeTask(w.fake, w.h, w.app, { slug: 'epic' }, { store: w.store });

  const result = jsonOf(await w.runWith(worktreeOf(w.app, 'epic'), { clock: w.clock, env: IN_SESSION }, 'task', 'start', '--new', '--slug', 'fix-login', '--goal', 'Users cannot log in.', '--repo', 'app', '--json'));

  assert.equal(result.noted, w.store.active.location(w.key, 'epic'), JSON.stringify(result));
  assert.match(w.store.active.read(w.key, 'epic')?.text ?? '', /- New task fix-login: separate work, not part of this goal\./);
});

test('task start without --json says why it refused', async (t) => {
  const w = world(t);
  recordCheckout(w, w.key, w.app);

  const ran = await w.runWith(w.h, { clock: w.clock, env: IN_SESSION }, 'task', 'start', '--new', '--slug', 'fix-login', '--goal', 'Users cannot log in.', '--repo', './nowhere');

  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stdout, /refused.*nowhere/s);
});

// --------------------------------------------------------------------------------------------------------- A3 in place

test('task start of a backlog task from a session in its checkout that holds no task goes on in place: claimed, with its worktree, and the start arrived', async (t) => {
  const w = world(t);
  fixLogin(w);

  const result = jsonOf(await w.runWith(w.app, { clock: w.clock, env: IN_SESSION }, 'task', 'start', 'fix-login', '--json'));

  assert.equal(result.status, 'in-place', JSON.stringify(result));
  assert.equal(result.worktree, worktreeOf(w.app, 'fix-login'));
  const { location } = ledgerOf(w, 'fix-login');
  assert.ok(w.store.active.has(w.key, 'fix-login'), 'fix-login is not active');
  assert.equal(location.claim?.session, SESSION);
  assert.equal(location.start?.state, 'arrived');
  assert.equal(location.start?.id, result.start);
});

// ------------------------------------------------------------------------------------------------------ A4 not in place

test('a session in the checkout that holds another task opens a new thread', async (t) => {
  const w = world(t);
  fixLogin(w);
  fakeWorktreeTask(w.fake, w.h, w.app, { slug: 'other' }, { store: w.store });
  ok(await w.runWith(w.app, { clock: w.clock }, 'task', 'claim', 'other', '--session', SESSION));
  const t3 = fakeT3();

  const started = as(start(w, 'fix-login', t3, { cwd: w.app }), 'started');

  assert.equal(started.project, w.app);
  assert.equal(t3.calls.started.length, 1);
  assert.equal(ledgerOf(w, 'other').location.claim?.session, SESSION, 'the session lost its own task');
});

test('a thread recorded as a parent’s thread opens a new thread for a child, but goes on in place for that parent', async (t) => {
  const w = world(t);
  fixLogin(w);
  ok(await w.runWith(w.app, { clock: w.clock }, 'task', 'new', 'epic', '--goal', 'The parent.'));
  ok(await w.runWith(w.app, { clock: w.clock }, 'tree', 'add', 'epic', 'fix-login'));
  const inParentThread = { CLAUDE_CODE_SESSION_ID: 'session-epic', T3CODE_THREAD_ID: 'thread-epic' };
  ok(await w.runWith(w.app, { clock: w.clock, env: inParentThread }, 'tree', 'run', 'epic', '--json'));
  assert.equal(ledgerOf(w, 'epic').location.thread, 'thread-epic', 'the fixture expects tree run to record the parent’s thread');
  const t3 = fakeT3();

  as(start(w, 'fix-login', t3, { cwd: w.app, env: inParentThread }), 'started');
  const parent = as(start(w, 'epic', t3, { cwd: w.app, env: inParentThread }), 'in-place');

  assert.equal(parent.parent, true);
  assert.equal(t3.calls.started.length, 1);
});

test('a parent run’s start of a child is never in place', (t) => {
  const w = world(t);
  fixLogin(w);
  const t3 = fakeT3();
  const parentRun = { repoKey: w.key, slug: 'epic', thread: 'thread-epic', environment: 'env-epic' };

  as(inside(w, { cwd: w.app, env: IN_SESSION }, (context) => startTask(context, { name: 'fix-login' }, { parentRun }, t3)), 'started');

  assert.deepEqual(ledgerOf(w, 'fix-login').location.start?.parent, parentRun);
});

test('a session in another checkout of the same repo is not in place: the thread opens in the recorded checkout', (t) => {
  const w = world(t);
  fixLogin(w);
  const second = fakeRepository(w.fake, w.h, path.join(w.h, 'elsewhere/app'), w.fake.state.repos[w.app].remotes?.origin?.url);
  const t3 = fakeT3();

  const started = as(start(w, 'fix-login', t3, { cwd: second }), 'started');

  assert.equal(started.project, w.app);
});

// ------------------------------------------------------------------------------------------------- project by root

test('a launch first gives the checkout a T3 project of its own, then starts the thread by that root', (t) => {
  const w = world(t);
  fixLogin(w);
  recordCheckout(w, w.key, w.app);
  const t3 = fakeT3();

  as(start(w, 'fix-login', t3), 'started');

  assert.deepEqual(t3.order, [`add ${w.app}`, `start ${w.app}`]);
});

test('a project add that fails launches nothing, drops the reservation and refuses with t3’s error', (t) => {
  const w = world(t);
  fixLogin(w);
  recordCheckout(w, w.key, w.app);
  const t3 = fakeT3({ add: () => ({ kind: 'failed', exitCode: 1, message: 'Workspace root does not exist.' }) });

  const refused = as(start(w, 'fix-login', t3), 'refused');

  assert.match(refused.reason, /Workspace root does not exist\./);
  assert.ok(refused.reason.includes(w.app), refused.reason);
  assert.deepEqual(t3.calls.started, []);
  assert.equal(ledgerOf(w, 'fix-login').location.start, undefined, 'the reservation stayed');
});

test('a takeover of a stale launch looks for its thread before any project add; with none, a failed add drops the block, and the start after it launches', (t) => {
  const w = world(t);
  fixLogin(w);
  seedStart(w, 'fix-login', STALE(w));
  const failing = fakeT3({ add: () => ({ kind: 'missing' }) });

  const refused = as(start(w, 'fix-login', failing), 'refused');

  assert.match(refused.reason, /t3 is not on the PATH/);
  assert.deepEqual(failing.order, [`look ${w.app}`, `add ${w.app}`]);
  assert.equal(ledgerOf(w, 'fix-login').location.start, undefined, 'the block stayed');

  const t3 = fakeT3();
  as(start(w, 'fix-login', t3), 'started');
  assert.deepEqual(t3.order, [`add ${w.app}`, `start ${w.app}`]);
});

test('a takeover of a stale launch whose thread the lookup finds adds no project, and records that thread', (t) => {
  const w = world(t);
  fixLogin(w);
  seedStart(w, 'fix-login', STALE(w));
  const t3 = fakeT3({ find: () => ({ kind: 'found', threadId: 'thread-9' }) });

  as(start(w, 'fix-login', t3), 'started');

  assert.deepEqual(t3.order, [`look ${w.app}`]);
  assert.equal(ledgerOf(w, 'fix-login').location.start?.thread, 'thread-9');
});

// --------------------------------------------------------------------------------------------- with no T3 on this machine

test('with no T3 here, a start from outside the checkout is refused, names the checkout to open a session in, and reserves nothing', async (t) => {
  const w = world(t, { t3: false });
  fixLogin(w);
  fakeWorktreeTask(w.fake, w.h, w.app, { slug: 'other' }, { store: w.store });
  ok(await w.runWith(w.app, { clock: w.clock }, 'task', 'claim', 'other', '--session', SESSION));
  const t3 = fakeT3();

  const outside = as(start(w, 'fix-login', t3), 'refused');

  assert.match(outside.reason, new RegExp(`session in ${w.app}`));
  assert.deepEqual(t3.calls, { started: [], looked: [], sent: [] });
  assert.equal(ledgerOf(w, 'fix-login').location.start, undefined);
});

test('with no T3 here, a session in the checkout that holds another task switches to the one it starts, as a clear point does', async (t) => {
  const w = world(t, { t3: false });
  fixLogin(w);
  fakeWorktreeTask(w.fake, w.h, w.app, { slug: 'other' }, { store: w.store });
  ok(await w.runWith(w.app, { clock: w.clock }, 'task', 'claim', 'other', '--session', SESSION));

  const result = jsonOf(await w.runWith(w.app, { clock: w.clock, env: IN_SESSION }, 'task', 'start', 'fix-login', '--json'));

  assert.deepEqual([result.status, result.worktree], ['in-place', worktreeOf(w.app, 'fix-login')], JSON.stringify(result));
  const { location } = ledgerOf(w, 'fix-login');
  assert.deepEqual([location.claim?.session, location.start?.state], [SESSION, 'arrived']);
});

// ----------------------------------------------------------------------------------------------- A5 starting, refused

test('another caller’s live start gives starting with its host, and changes nothing', async (t) => {
  const w = world(t);
  fixLogin(w);
  const theirs = liveStart(w);
  seedStart(w, 'fix-login', theirs);

  const result = jsonOf(await w.runWith(w.app, { clock: w.clock, env: IN_SESSION }, 'task', 'start', 'fix-login', '--json'));

  assert.deepEqual([result.status, result.host], ['starting', THIS_HOST]);
  assert.deepEqual(ledgerOf(w, 'fix-login').location.start, theirs);
});

test('a task active on another host is refused, and nothing is cloned or launched', (t) => {
  const w = world(t);
  const text = ledgerText({ slug: 'far', worktree: '/elsewhere/app/.claude/worktrees/far', branch: 'far', base: 'main @ 1234567' }).replace('- design refs: none', '- design refs: none\n- host: far-away');
  putActive(w.h, w.app, 'far', text, w.key, { store: w.store });
  const t3 = fakeT3();

  const refused = as(start(w, 'far', t3), 'refused');

  assert.match(refused.reason, /far-away/);
  assert.deepEqual(t3.calls, { started: [], looked: [], sent: [] });
});

// -------------------------------------------------------------------------------------------- A6 a stale launch

const STALE = (w: World, fields: Partial<Parameters<typeof liveStart>[1]> = {}) => {
  const ago = (minutes: number): string => new Date(w.clock.now().getTime() - minutes * MINUTE).toISOString();
  return liveStart(w, { id: 'Stale-1', state: 'launching', caller: 'thread-old', since: ago(20), expires: ago(10), attempt: ago(20), ...fields });
};

test('an operator start takes a stale launching start over and, when the thread lookup finds none, launches it again under its id', (t) => {
  const w = world(t);
  fixLogin(w);
  seedStart(w, 'fix-login', STALE(w));
  const t3 = fakeT3();

  const started = as(start(w, 'fix-login', t3), 'started');

  assert.equal(started.start, 'Stale-1');
  assert.equal(t3.calls.looked.length, 1);
  assert.deepEqual(t3.calls.started.map(({ message }) => message), [`go fix-login@${w.key} #start:Stale-1`]);
  assert.equal(ledgerOf(w, 'fix-login').location.start?.thread, 'thread-1');
});

test('a thread the lookup finds that never arrived gets a fresh start message, and no second thread opens', (t) => {
  const w = world(t);
  fixLogin(w);
  seedStart(w, 'fix-login', STALE(w));
  const t3 = fakeT3({ find: () => ({ kind: 'found', threadId: 'thread-9' }) });

  const started = as(start(w, 'fix-login', t3), 'started');

  assert.equal(started.thread, 'thread-9');
  assert.deepEqual(t3.calls.started, []);
  assert.deepEqual(t3.calls.sent, [{ thread: 'thread-9', message: `go fix-login@${w.key} #start:Stale-1` }]);
});

test('an expired launched start whose thread never arrived gets a fresh start message in that thread', (t) => {
  const w = world(t);
  fixLogin(w);
  seedStart(w, 'fix-login', STALE(w, { state: 'launched', thread: 'thread-7' }));
  const t3 = fakeT3();

  const started = as(start(w, 'fix-login', t3), 'started');

  assert.equal(started.thread, 'thread-7');
  assert.deepEqual([t3.calls.started, t3.calls.looked], [[], []]);
  assert.deepEqual(t3.calls.sent, [{ thread: 'thread-7', message: `go fix-login@${w.key} #start:Stale-1` }]);
});

test('an in-place start that takes over a stale launching start whose thread the lookup finds sends that thread the start, and does not go on here', (t) => {
  const w = world(t);
  fixLogin(w);
  seedStart(w, 'fix-login', STALE(w));
  const t3 = fakeT3({ find: () => ({ kind: 'found', threadId: 'thread-9' }) });

  const started = as(start(w, 'fix-login', t3, { cwd: w.app }), 'started');

  assert.deepEqual([started.thread, started.start], ['thread-9', 'Stale-1']);
  assert.deepEqual(t3.calls.looked.map(({ project, id }) => ({ project, id })), [{ project: w.app, id: 'Stale-1' }]);
  assert.deepEqual([t3.calls.started, t3.calls.sent], [[], [{ thread: 'thread-9', message: `go fix-login@${w.key} #start:Stale-1` }]]);
  assert.equal(w.store.active.has(w.key, 'fix-login'), false, 'the start went on here as well');
});

test('an in-place start that takes over a stale launched start sends its recorded thread the start, with no lookup', (t) => {
  const w = world(t);
  fixLogin(w);
  seedStart(w, 'fix-login', STALE(w, { state: 'launched', thread: 'thread-7' }));
  const t3 = fakeT3();

  const started = as(start(w, 'fix-login', t3, { cwd: w.app }), 'started');

  assert.equal(started.thread, 'thread-7');
  assert.deepEqual([t3.calls.looked, t3.calls.sent], [[], [{ thread: 'thread-7', message: `go fix-login@${w.key} #start:Stale-1` }]]);
  assert.equal(w.store.active.has(w.key, 'fix-login'), false, 'the start went on here as well');
});

test('an in-place start that takes over a stale launching start whose thread the lookup does not find goes on in place', (t) => {
  const w = world(t);
  fixLogin(w);
  seedStart(w, 'fix-login', STALE(w));
  const t3 = fakeT3();

  const result = as(start(w, 'fix-login', t3, { cwd: w.app }), 'in-place');

  assert.equal(result.start, 'Stale-1');
  assert.equal(t3.calls.looked.length, 1);
  assert.deepEqual([t3.calls.started, t3.calls.sent], [[], []]);
});

test('an in-place start whose lookup of a stale launching start fails is refused, and leaves the block as it was', (t) => {
  const w = world(t);
  fixLogin(w);
  const stale = STALE(w);
  seedStart(w, 'fix-login', stale);
  const t3 = fakeT3({ find: () => ({ kind: 'failed', exitCode: 1, message: 'the T3 server is down' }) });

  const refused = as(start(w, 'fix-login', t3, { cwd: w.app }), 'refused');

  assert.match(refused.reason, /the T3 server is down/);
  assert.deepEqual(ledgerOf(w, 'fix-login').location.start, stale);
  assert.equal(w.store.active.has(w.key, 'fix-login'), false);
});

test('a found thread that cannot be sent its start again is refused, and leaves its block expired with its id and thread, so no start waits on it', (t) => {
  const w = world(t);
  fixLogin(w);
  seedStart(w, 'fix-login', STALE(w));
  const t3 = fakeT3({ find: () => ({ kind: 'found', threadId: 'thread-9' }), send: () => ({ kind: 'failed', exitCode: 1, message: 'no such thread' }) });

  as(start(w, 'fix-login', t3), 'refused');

  const block = ledgerOf(w, 'fix-login').location.start ?? assert.fail('no start block');
  assert.deepEqual([block.id, block.thread], ['Stale-1', 'thread-9']);
  assert.equal(isLiveStart(block, w.clock.now()), false, `the block is live until ${block.expires}`);
});

test('a launch whose T3 outcome is unknown says so, and that the start stays launching', (t) => {
  const w = world(t);
  fixLogin(w);
  const t3 = { ...fakeT3(), startThread: () => ({ kind: 'unknown', message: 't3 timed out after 30 s' }) as const };

  const refused = as(start(w, 'fix-login', t3), 'refused');

  assert.match(refused.reason, /t3 timed out after 30 s/);
  assert.match(refused.reason, /unknown/);
  assert.match(refused.reason, /launching/);
  assert.equal(ledgerOf(w, 'fix-login').location.start?.state, 'launching');
});

const OPUS = { provider: 'claudeAgent', model: 'claude-opus-5-5' };

test('a start with a provider and model opens its thread with them', (t) => {
  const w = world(t);
  fixLogin(w);
  const t3 = fakeT3();

  as(inside(w, { env: IN_SESSION }, (context) => startTask(context, { name: 'fix-login' }, { model: OPUS }, t3)), 'started');

  assert.deepEqual(t3.calls.started.map(({ model }) => model), [OPUS]);
});

test('a start with a provider and model sends a recovered thread its start with nothing more', (t) => {
  const w = world(t);
  fixLogin(w);
  seedStart(w, 'fix-login', STALE(w, { state: 'launched', thread: 'thread-7' }));
  const t3 = fakeT3();

  as(inside(w, { env: IN_SESSION }, (context) => startTask(context, { name: 'fix-login' }, { model: OPUS }, t3)), 'started');

  assert.deepEqual([t3.calls.started, t3.calls.sent], [[], [{ thread: 'thread-7', message: `go fix-login@${w.key} #start:Stale-1` }]]);
});

test('task start takes --provider and --model together only', async (t) => {
  const w = world(t, { t3: false });
  fixLogin(w);

  const both = jsonOf(await w.runWith(w.h, { clock: w.clock, env: IN_SESSION }, 'task', 'start', 'fix-login', '--provider', 'claudeAgent', '--model', 'claude-opus-5-5', '--json'));
  const alone = await w.runWith(w.h, { clock: w.clock, env: IN_SESSION }, 'task', 'start', 'fix-login', '--provider', 'claudeAgent', '--json');

  assert.equal(both.status, 'refused', JSON.stringify(both));
  assert.equal(alone.status, 2, alone.stdout);
  assert.match(alone.stdout + alone.stderr, /--provider and --model/);
});

// LLP 0007, "Thread launch": with a pool of Claude accounts, a thread a start opens runs on the account picked here.

const CLAUDE = { driver: 'claudeAgent', enabled: true };
const ROOMY = { provider: 'roomy', model: 'claude-opus-5-5' };
const PICKED = { instanceId: 'roomy', reason: 'most weekly quota per hour left' };
const resetsIn = (hours: number): number => Math.round(Date.parse(NOW) / 1000 + hours * 3600);
/** `roomy` has more weekly quota per hour left than `tight`. */
const USAGE = {
  writtenAt: NOW,
  accounts: {
    tight: { five_hour: { used_percentage: 10, resets_at: resetsIn(3) }, seven_day: { used_percentage: 80, resets_at: resetsIn(100) } },
    roomy: { five_hour: { used_percentage: 10, resets_at: resetsIn(3) }, seven_day: { used_percentage: 20, resets_at: resetsIn(100) } },
  },
};

/** Gives `w` the pool tight and roomy, their usage, and the T3 provider instances `instances` of this machine. */
function pooled(w: World, instances: Record<string, typeof CLAUDE> = { tight: CLAUDE, roomy: CLAUDE }): void {
  writeFileSync(settingsFile(w.h), JSON.stringify({ dispatch: { model: 'claude-opus-5-5', accounts: { pool: ['tight', 'roomy'], usageFile: '~/usage.json' } } }));
  writeFileSync(path.join(w.h, 'usage.json'), JSON.stringify(USAGE));
  writeFileSync(path.join(w.h, '.t3/userdata/settings.json'), JSON.stringify({ providerInstances: instances }));
}

test('with no pool, a start opens its thread with no provider and names no account, as before', (t) => {
  const w = world(t);
  fixLogin(w);
  const t3 = fakeT3();

  const started = as(start(w, 'fix-login', t3), 'started');

  assert.deepEqual(t3.calls.started.map(({ model }) => model), [undefined]);
  assert.equal(Object.hasOwn(started, 'account'), false, JSON.stringify(started));
});

test('with a pool, a start opens its thread on the account picked here, with dispatch.model, and names the account and why', (t) => {
  const w = world(t);
  fixLogin(w);
  pooled(w);
  const t3 = fakeT3();

  const started = as(start(w, 'fix-login', t3), 'started');

  assert.deepEqual(t3.calls.started.map(({ model }) => model), [ROOMY]);
  assert.deepEqual(started.account, PICKED);
});

test('a provider and model the caller gives win over the pool', (t) => {
  const w = world(t);
  fixLogin(w);
  pooled(w);
  const t3 = fakeT3();

  const started = as(inside(w, { env: IN_SESSION }, (context) => startTask(context, { name: 'fix-login' }, { model: OPUS }, t3)), 'started');

  assert.deepEqual(t3.calls.started.map(({ model }) => model), [OPUS]);
  assert.equal(Object.hasOwn(started, 'account'), false, JSON.stringify(started));
});

test('a pool that this machine leaves with one Claude instance opens the thread as before, and the start says why the pool is not used', (t) => {
  const w = world(t);
  fixLogin(w);
  pooled(w, { roomy: CLAUDE });
  const t3 = fakeT3();

  const started = as(start(w, 'fix-login', t3), 'started');

  assert.deepEqual(t3.calls.started.map(({ model }) => model), [undefined]);
  assert.deepEqual(started.account, { reason: 'pool not used: skipped tight (no T3 instance here)' });
});

test('a start that goes on in place picks no account', (t) => {
  const w = world(t);
  fixLogin(w);
  recordCheckout(w, w.key, w.app);
  pooled(w);
  const t3 = fakeT3();

  const result = start(w, 'fix-login', t3, { cwd: w.app });

  assert.equal(result.status, 'in-place', JSON.stringify(result));
  assert.equal(Object.hasOwn(result, 'account'), false, JSON.stringify(result));
});

const startWithDefault = (w: World, t3: ReturnType<typeof fakeT3>): StartResult =>
  inside(w, { env: IN_SESSION }, (context) => startTask(context, { name: 'fix-login' }, { defaultModel: OPUS }, t3));

test('a default provider and model are what the thread opens with when there is no pool, and no account is named', (t) => {
  const w = world(t);
  fixLogin(w);
  const t3 = fakeT3();

  const started = as(startWithDefault(w, t3), 'started');

  assert.deepEqual(t3.calls.started.map(({ model }) => model), [OPUS]);
  assert.equal(Object.hasOwn(started, 'account'), false, JSON.stringify(started));
});

test('a default provider and model give way to the account the pool picks', (t) => {
  const w = world(t);
  fixLogin(w);
  pooled(w);
  const t3 = fakeT3();

  const started = as(startWithDefault(w, t3), 'started');

  assert.deepEqual(t3.calls.started.map(({ model }) => model), [ROOMY]);
  assert.deepEqual(started.account, PICKED);
});

test('a default provider and model are what the thread opens with when this machine leaves the pool unused, and the start says why', (t) => {
  const w = world(t);
  fixLogin(w);
  pooled(w, { roomy: CLAUDE });
  const t3 = fakeT3();

  const started = as(startWithDefault(w, t3), 'started');

  assert.deepEqual(t3.calls.started.map(({ model }) => model), [OPUS]);
  assert.deepEqual(started.account, { reason: 'pool not used: skipped tight (no T3 instance here)' });
});

test('task start takes --default-provider with --model only, and never beside --provider', async (t) => {
  const w = world(t, { t3: false });
  fixLogin(w);
  const run = (...args: string[]) => w.runWith(w.h, { clock: w.clock, env: IN_SESSION }, 'task', 'start', 'fix-login', ...args, '--json');

  const both = jsonOf(await run('--default-provider', 'claudeAgent', '--model', 'claude-opus-5-5'));
  const alone = await run('--default-provider', 'claudeAgent');
  const beside = await run('--default-provider', 'claudeAgent', '--provider', 'claudeAgent', '--model', 'claude-opus-5-5');

  assert.equal(both.status, 'refused', JSON.stringify(both));
  for (const ran of [alone, beside]) assert.equal(ran.status, 2, ran.stdout);
  assert.match(alone.stdout + alone.stderr, /--default-provider/);
  assert.match(beside.stdout + beside.stderr, /--default-provider/);
});

/** A `t3` first on PATH that adds projects and starts thread-1, noting the arguments of each thread start. */
function t3OnPath(t: TestContext, w: World): () => string[] {
  const bin = path.join(w.h, 't3-bin');
  const starts = path.join(w.h, 't3-starts');
  mkdirSync(bin);
  const script = ['#!/bin/sh', 'case "$1 $2" in', '  "thread start")', '    case " $* " in *" --help "*) exit 0 ;; esac', `    echo "$*" >> "${starts}"; cat > /dev/null`, `    echo '{"threadId":"thread-1"}' ;;`, '  "project add") ;;', '  *) echo "t3: unexpected $*" >&2; exit 2 ;;', 'esac', ''];
  writeFileSync(path.join(bin, 't3'), script.join('\n'), { mode: 0o755 });
  const before = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${before ?? ''}`;
  t.after(() => {
    process.env.PATH = before;
  });
  return () => (existsSync(starts) ? readFileSync(starts, 'utf8').split('\n').filter((line) => line !== '') : []);
}

test('ledger task start with a pool runs t3 thread start with the picked account and dispatch.model, and prints the account', async (t) => {
  const w = world(t);
  fixLogin(w);
  pooled(w);
  const starts = t3OnPath(t, w);

  backlogTask(w.h, w.app, { slug: 'fix-logout' }, { store: w.store });

  const json = jsonOf(await w.runWith(w.h, { clock: w.clock, env: IN_SESSION }, 'task', 'start', 'fix-login', '--json'));
  const text = ok(await w.runWith(w.h, { clock: w.clock, env: IN_SESSION }, 'task', 'start', 'fix-logout'));

  assert.equal(json.status, 'started', JSON.stringify(json));
  assert.deepEqual(json.account, PICKED);
  assert.match(starts()[0] ?? '', /^thread start --json --provider roomy --model claude-opus-5-5 /);
  assert.match(text, /^account +roomy \(most weekly quota per hour left\)$/m);
});

test('with no pool, ledger task start --default-provider runs t3 thread start with exactly the arguments --provider gives', async (t) => {
  const w = world(t);
  fixLogin(w);
  backlogTask(w.h, w.app, { slug: 'fix-logout' }, { store: w.store });
  const starts = t3OnPath(t, w);
  const run = (slug: string, flag: string) => w.runWith(w.h, { clock: w.clock, env: IN_SESSION }, 'task', 'start', slug, flag, 'claudeAgent', '--model', 'claude-opus-5-5', '--json');

  const byDefault = jsonOf(await run('fix-login', '--default-provider'));
  const explicit = jsonOf(await run('fix-logout', '--provider'));

  assert.equal(byDefault.status, 'started', JSON.stringify(byDefault));
  assert.equal(explicit.status, 'started', JSON.stringify(explicit));
  assert.equal(Object.hasOwn(byDefault, 'account'), false, JSON.stringify(byDefault));
  const [first = '', second = ''] = starts();
  assert.match(first, /^thread start --json --provider claudeAgent --model claude-opus-5-5 /);
  assert.equal(first.replace(/--idempotency-key \S+/, ''), second.replace(/--idempotency-key \S+/, ''));
});

test('ledger task start --provider wins over the pool', async (t) => {
  const w = world(t);
  fixLogin(w);
  pooled(w);
  const starts = t3OnPath(t, w);

  const json = jsonOf(await w.runWith(w.h, { clock: w.clock, env: IN_SESSION }, 'task', 'start', 'fix-login', '--provider', 'claudeAgent', '--model', 'claude-opus-5-5', '--json'));

  assert.equal(json.status, 'started', JSON.stringify(json));
  assert.equal(Object.hasOwn(json, 'account'), false, JSON.stringify(json));
  assert.match(starts()[0] ?? '', /^thread start --json --provider claudeAgent --model claude-opus-5-5 /);
});

// ------------------------------------------------------------------------------------------------- A7 a missing clone

test('a task of a repo this machine has no checkout of is cloned before its thread opens there', (t) => {
  const w = world(t);
  const LIB_KEY = 'github.com/me/lib';
  fakeServer(w.fake, `https://${LIB_KEY}.git`);
  w.store.backlog.create(LIB_KEY, 'lib-task', ledgerText({ slug: 'lib-task' }));
  const t3 = fakeT3();

  const started = as(start(w, `lib-task@${LIB_KEY}`, t3), 'started');

  const clone = path.join(w.h, 'repos/me/lib');
  assert.equal(started.project, clone);
  assert.ok(w.fake.state.repos[clone] !== undefined, 'lib was not cloned');
  assert.equal(w.store.hosts.read(THIS_HOST)?.repos[LIB_KEY], clone);
  assert.deepEqual(t3.calls.started.map(({ project }) => project), [clone]);
});

// ------------------------------------------------------------------------------------------- review: refusals up front

test('a task another session holds live is refused before any reservation, in place or not, with how to take it over', async (t) => {
  const w = world(t);
  fakeWorktreeTask(w.fake, w.h, w.app, { slug: 'fix-login' }, { store: w.store });
  ok(await w.runWith(w.app, { clock: w.clock }, 'task', 'claim', 'fix-login', '--session', 'session-other'));
  const t3 = fakeT3();

  for (const cwd of [w.h, w.app]) {
    const refused = as(start(w, 'fix-login', t3, { cwd }), 'refused');
    assert.match(refused.reason, /session-other/);
    assert.match(refused.reason, /ledger task claim fix-login --take-over/);
  }
  assert.deepEqual(t3.calls, { started: [], looked: [], sent: [] });
  assert.equal(ledgerOf(w, 'fix-login').location.start, undefined);
});

test('task start --new that is refused for no T3 here writes no task', (t) => {
  const w = world(t, { t3: false });
  recordCheckout(w, w.key, w.app);

  const refused = as(inside(w, { env: IN_SESSION }, (context) => startTask(context, { new: { slug: 'n1', repo: 'app', goal: 'G.' } }, {}, fakeT3())), 'refused');

  assert.match(refused.reason, new RegExp(`session in ${w.app}`));
  assert.equal(w.store.backlog.has(w.key, 'n1'), false, 'the refused start left its task behind');
});

test('a task of a repo with no checkout here is not cloned for a start refused for no T3, or one another start holds', (t) => {
  const w = world(t, { t3: false });
  const LIB_KEY = 'github.com/me/lib';
  fakeServer(w.fake, `https://${LIB_KEY}.git`);
  w.store.backlog.create(LIB_KEY, 'lib-task', ledgerText({ slug: 'lib-task' }));
  const clone = path.join(w.h, 'repos/me/lib');

  as(start(w, `lib-task@${LIB_KEY}`, fakeT3()), 'refused');
  assert.equal(w.fake.state.repos[clone], undefined, 'lib was cloned for a refusal');

  seedStart(w, 'lib-task', liveStart(w), LIB_KEY);
  as(start(w, `lib-task@${LIB_KEY}`, fakeT3()), 'starting');
  assert.equal(w.fake.state.repos[clone], undefined, 'lib was cloned for a start another one holds');
});

test('a bare slug of tasks in several repos asks which, by <slug>@<key>', (t) => {
  const w = world(t);
  fixLogin(w);
  w.store.backlog.create('github.com/other/app', 'fix-login', ledgerText({ slug: 'fix-login' }));

  const asks = as(start(w, 'fix-login', fakeT3()), 'asks');

  assert.deepEqual(asks.options, [`fix-login@${w.key}`, 'fix-login@github.com/other/app'].sort());
});

// ------------------------------------------------------------------------------------------- review: launches again

test('a second start by the same caller while its thread may still be arriving gives that thread and sends nothing', (t) => {
  const w = world(t);
  fixLogin(w);
  const t3 = fakeT3();

  const first = as(start(w, 'fix-login', t3), 'started');
  w.clock.advance(MINUTE);
  const second = as(start(w, 'fix-login', t3), 'started');

  assert.deepEqual([second.thread, second.start], [first.thread, first.start]);
  assert.deepEqual([t3.calls.started.length, t3.calls.sent], [1, []]);
});

test('a start by the same caller of its launched start more than 2 minutes old sends the start to that thread again', (t) => {
  const w = world(t);
  fixLogin(w);
  const t3 = fakeT3();

  const first = as(start(w, 'fix-login', t3), 'started');
  w.clock.advance(3 * MINUTE);
  as(start(w, 'fix-login', t3), 'started');

  assert.deepEqual(t3.calls.sent, [{ thread: first.thread, message: `go fix-login@${w.key} #start:${first.start}` }]);
  assert.equal(t3.calls.started.length, 1);
});

test('a launch of the same caller begun less than 2 minutes ago, whose thread is not found yet, gives starting', (t) => {
  const w = world(t);
  fixLogin(w);
  seedStart(w, 'fix-login', liveStart(w, { state: 'launching', caller: SESSION, attempt: new Date(w.clock.now().getTime() - MINUTE).toISOString() }));
  const t3 = fakeT3();

  const starting = as(start(w, 'fix-login', t3), 'starting');

  assert.equal(starting.host, THIS_HOST);
  assert.deepEqual([t3.calls.looked.length, t3.calls.started.length], [1, 0]);
});

test('an in-place start whose arrival fails drops its reservation and keeps the failure', async (t) => {
  const w = world(t);
  ok(await w.runWith(w.app, { clock: w.clock }, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.', '--requires', 'xcode>=99'));

  assert.throws(() => start(w, 'fix-login', fakeT3(), { cwd: w.app, env: { ...IN_SESSION, LEDGER_TEST_XCODE: '27.2' } }), /cannot start on this machine/);

  assert.equal(ledgerOf(w, 'fix-login').location.start, undefined);
});

// ------------------------------------------------------------------------------------------- review 2: a parent's thread

const CONTROLLER = { CLAUDE_CODE_SESSION_ID: 'session-controller', T3CODE_THREAD_ID: 'thread-controller' };

/** fix-login, and the parent epic of it, both in the backlog. */
async function epicOf(w: World): Promise<void> {
  fixLogin(w);
  ok(await w.runWith(w.app, { clock: w.clock }, 'task', 'new', 'epic', '--goal', 'The parent.'));
  ok(await w.runWith(w.app, { clock: w.clock }, 'tree', 'add', 'epic', 'fix-login'));
}

test('a parent whose start arrived is started again from a controller by one message to its thread, never a second thread', async (t) => {
  const w = world(t);
  await epicOf(w);
  const t3 = fakeT3();

  const first = as(start(w, 'epic', t3, { env: CONTROLLER }), 'started');
  const arrived = inside(w, { cwd: w.app, env: { CLAUDE_CODE_SESSION_ID: 'session-epic', T3CODE_THREAD_ID: first.thread } }, (context) => arriveTask(context, `epic@${w.key}`, { start: first.start }, {}));
  assert.equal(arrived.status, 'arrived', JSON.stringify(arrived));
  const second = as(start(w, 'epic', t3, { env: CONTROLLER }), 'started');
  const third = as(start(w, 'epic', t3, { env: CONTROLLER }), 'started');

  assert.deepEqual([second.thread, third.thread, third.start], [first.thread, first.thread, second.start]);
  assert.notEqual(second.start, first.start);
  assert.equal(t3.calls.started.length, 1);
  assert.deepEqual(t3.calls.sent, [{ thread: first.thread, message: `go epic@${w.key} #start:${second.start}` }]);
  const block = ledgerOf(w, 'epic').location.start;
  assert.deepEqual([block?.id, block?.state, block?.thread], [second.start, 'launched', first.thread]);
});

test('a parent with a thread on this machine is not started in place from another thread in its checkout: its thread gets the start', async (t) => {
  const w = world(t);
  await epicOf(w);
  recordParentThread(w, 'epic', 'thread-epic', ENVIRONMENT);
  const t3 = fakeT3();

  const started = as(start(w, 'epic', t3, { cwd: w.app, env: { CLAUDE_CODE_SESSION_ID: 'session-x', T3CODE_THREAD_ID: 'thread-x' } }), 'started');

  assert.equal(started.thread, 'thread-epic');
  assert.deepEqual([t3.calls.started.length, t3.calls.sent.length], [0, 1]);
  assert.equal(ledgerOf(w, 'epic').location.thread, 'thread-epic');
});

test('a parent whose thread runs in another T3 environment is refused, and nothing is written', async (t) => {
  const w = world(t);
  await epicOf(w);
  recordParentThread(w, 'epic', 'thread-epic', 'env-far');
  const t3 = fakeT3();

  const refused = as(start(w, 'epic', t3, { env: CONTROLLER }), 'refused');

  assert.match(refused.reason, /env-far/);
  assert.deepEqual(t3.calls, { started: [], looked: [], sent: [] });
  assert.equal(ledgerOf(w, 'epic').location.start, undefined);
});

test('a start of a parent whose message to its thread fails is refused, and drops its reservation', async (t) => {
  const w = world(t);
  await epicOf(w);
  recordParentThread(w, 'epic', 'thread-epic', ENVIRONMENT);
  const t3 = fakeT3({ send: () => ({ kind: 'failed', exitCode: 1, message: 'no thread thread-epic' }) });

  const refused = as(start(w, 'epic', t3, { env: CONTROLLER }), 'refused');

  assert.match(refused.reason, /no thread thread-epic/);
  assert.equal(t3.calls.started.length, 0);
  assert.equal(ledgerOf(w, 'epic').location.start, undefined);
});

// ------------------------------------------------------------------------------------- review 2: another host's thread

test('an expired start that may have opened a thread on another host is refused before any write or clone', (t) => {
  const w = world(t);
  const LIB_KEY = 'github.com/me/lib';
  fakeServer(w.fake, `https://${LIB_KEY}.git`);
  w.store.backlog.create(LIB_KEY, 'lib-task', ledgerText({ slug: 'lib-task' }));
  const theirs = STALE(w, { host: 'far-away' });
  seedStart(w, 'lib-task', theirs, LIB_KEY);
  const t3 = fakeT3();

  const refused = as(start(w, `lib-task@${LIB_KEY}`, t3), 'refused');

  assert.match(refused.reason, /far-away/);
  assert.deepEqual(ledgerOf(w, 'lib-task', LIB_KEY).location.start, theirs);
  assert.equal(w.fake.state.repos[path.join(w.h, 'repos/me/lib')], undefined, 'lib was cloned');
  assert.deepEqual(t3.calls, { started: [], looked: [], sent: [] });
});

// ------------------------------------------------------------------------------------------- review 3: a parent's thread

test('a parent whose thread names no environment is refused from another thread, naming that thread, and nothing is written', async (t) => {
  const w = world(t);
  await epicOf(w);
  recordParentThread(w, 'epic', 'thread-epic', undefined);
  const t3 = fakeT3();

  const refused = as(start(w, 'epic', t3, { env: CONTROLLER }), 'refused');

  assert.match(refused.reason, /thread-epic/);
  assert.deepEqual(t3.calls, { started: [], looked: [], sent: [] });
  assert.equal(ledgerOf(w, 'epic').location.start, undefined);
});

test('a parent with a thread here whose expired launch from before has no thread messages its thread, and launches nothing', async (t) => {
  const w = world(t);
  await epicOf(w);
  recordParentThread(w, 'epic', 'thread-epic', ENVIRONMENT);
  seedStart(w, 'epic', STALE(w));
  const t3 = fakeT3();

  const started = as(start(w, 'epic', t3, { env: CONTROLLER }), 'started');

  assert.equal(started.thread, 'thread-epic');
  assert.deepEqual([t3.calls.started, t3.calls.looked], [[], []]);
  assert.deepEqual(t3.calls.sent, [{ thread: 'thread-epic', message: `go epic@${w.key} #start:Stale-1` }]);
  assert.deepEqual([ledgerOf(w, 'epic').location.start?.state, ledgerOf(w, 'epic').location.start?.thread], ['launched', 'thread-epic']);
});

test('a parent with a thread here, of a repo this machine has no checkout of, is refused and not cloned', (t) => {
  const w = world(t);
  const LIB_KEY = 'github.com/me/lib';
  fakeServer(w.fake, `https://${LIB_KEY}.git`);
  w.store.backlog.create(LIB_KEY, 'lib-task', ledgerText({ slug: 'lib-task' }));
  w.store.backlog.create(LIB_KEY, 'lib-epic', ledgerText({ slug: 'lib-epic', children: ['- lib-task'] }));
  recordParentThread(w, 'lib-epic', 'thread-epic', ENVIRONMENT, LIB_KEY);
  const t3 = fakeT3();

  const refused = as(start(w, `lib-epic@${LIB_KEY}`, t3, { env: CONTROLLER }), 'refused');

  assert.match(refused.reason, new RegExp(LIB_KEY));
  assert.equal(w.fake.state.repos[path.join(w.h, 'repos/me/lib')], undefined, 'lib was cloned');
  assert.deepEqual(t3.calls, { started: [], looked: [], sent: [] });
  assert.equal(ledgerOf(w, 'lib-epic', LIB_KEY).location.start, undefined);
});
