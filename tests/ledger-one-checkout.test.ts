import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { checkoutForGo } from '../tools/ledger/repo-clone.js';
import { arriveTask, startTask, type ArriveResult, type StartResult } from '../tools/ledger/start-task.js';
import { backlogTask, fakeRepository, fakeServer, fakeWorktreeTask, ledgerText, ok, THIS_HOST, worktreeOf, type Ran } from './ledger-core-fixtures.js';
import { fakeT3, inside, liveStart, recordCheckout, seedStart, SESSION, world, type World } from './ledger-task-start-shared.js';

const IN_SESSION = { CLAUDE_CODE_SESSION_ID: SESSION };
const IN_THREAD = { CLAUDE_CODE_SESSION_ID: SESSION, T3CODE_THREAD_ID: 'thread-arrived' };
const LIB_KEY = 'github.com/me/lib';

/** A second main checkout of app, with the origin of the first, so the same repo key. */
const secondCheckout = (w: World, folder = 'elsewhere/app'): string => fakeRepository(w.fake, w.h, path.join(w.h, folder), w.fake.state.repos[w.app].remotes?.origin?.url);

const recorded = (w: World): Record<string, string> | undefined => w.store.hosts.read(THIS_HOST)?.repos;

const sessionStart = (w: World, cwd: string): Promise<Ran> =>
  w.runWith(cwd, { clock: w.clock, env: { LEDGER_TEST_NO_HOST_RECORD: '' }, input: JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', cwd, session_id: 'this-session' }) }, 'hook', 'session-start');

const fixLogin = (w: World, main = w.app): void => void backlogTask(w.h, main, { slug: 'fix-login' }, { store: w.store });

const arrive = (w: World, cwd: string): ArriveResult =>
  inside(w, { cwd, env: IN_THREAD }, (context) => arriveTask(context, `fix-login@${w.key}`, { start: 'Live-1' }, { pause: (ms) => w.clock.advance(ms) }));

function as<R extends { status: string }, S extends R['status']>(result: R, status: S): Extract<R, { status: S }> {
  assert.equal(result.status, status, JSON.stringify(result));
  return result as Extract<R, { status: S }>;
}

// ------------------------------------------------------------------------------------- one checkout per repo key

test('a session that starts in a second checkout of a repo keeps the checkout the record names', async (t) => {
  const w = world(t);
  const second = secondCheckout(w);
  recordCheckout(w, w.key, w.app);

  ok(await sessionStart(w, second));

  assert.equal(recorded(w)?.[w.key], w.app);
});

test('an active task whose main is a second checkout keeps the checkout the record names', async (t) => {
  const w = world(t);
  const second = secondCheckout(w);
  recordCheckout(w, w.key, w.app);
  fakeWorktreeTask(w.fake, w.h, second, { slug: 'fix-login' }, { store: w.store });

  ok(await sessionStart(w, w.h));

  assert.equal(recorded(w)?.[w.key], w.app);
});

test('on a fresh machine the session’s checkout is the first value, and an active task fills a key with none', async (t) => {
  const w = world(t);
  const lib = fakeRepository(w.fake, w.h, path.join(w.h, 'repos/lib'), `https://${LIB_KEY}.git`);
  fakeWorktreeTask(w.fake, w.h, lib, { slug: 'lib-task' }, { store: w.store });
  const second = secondCheckout(w);

  ok(await sessionStart(w, second));

  assert.deepEqual(recorded(w), { [w.key]: second, [LIB_KEY]: lib });
});

test('a stored checkout that is gone, or that is now another repo, is replaced by the first value', async (t) => {
  const w = world(t);
  const second = secondCheckout(w);
  recordCheckout(w, w.key, path.join(w.h, 'gone/app'));
  ok(await sessionStart(w, second));
  assert.equal(recorded(w)?.[w.key], second);

  const other = fakeRepository(w.fake, w.h, path.join(w.h, 'repos/other'), 'https://github.com/me/other.git');
  recordCheckout(w, w.key, other);
  ok(await sessionStart(w, second));
  assert.equal(recorded(w)?.[w.key], second);
});

test('a session start keeps the checkout of a repo it does not touch, and drops one whose folder is gone', async (t) => {
  const w = world(t);
  const lib = fakeRepository(w.fake, w.h, path.join(w.h, 'repos/lib'), `https://${LIB_KEY}.git`);
  recordCheckout(w, LIB_KEY, lib);
  recordCheckout(w, 'github.com/me/gone', path.join(w.h, 'repos/gone'));

  ok(await sessionStart(w, w.app));

  assert.deepEqual(recorded(w), { [w.key]: w.app, [LIB_KEY]: lib });
});

// ---------------------------------------------------------------------------------------------- one checkout order

test('ledger go --repo starts a task in the checkout the record names, not in the one its ledger names', async (t) => {
  const w = world(t);
  const second = secondCheckout(w);
  fixLogin(w, second);
  recordCheckout(w, w.key, w.app);

  ok(await w.runWith(w.h, { clock: w.clock, env: { CLAUDE_CODE_SESSION_ID: '', T3CODE_THREAD_ID: '' } }, 'go', 'fix-login', '--repo', w.key));

  assert.equal(w.store.active.read(w.key, 'fix-login') === undefined, false, 'fix-login is not active');
  assert.match(w.store.active.read(w.key, 'fix-login')?.text ?? '', new RegExp(`- worktree: ${worktreeOf(w.app, 'fix-login')}`));
});

const AT_TERMINAL = { CLAUDE_CODE_SESSION_ID: '', T3CODE_THREAD_ID: '' };

const worktreeLine = (w: World): string => /- worktree: (.*)/.exec(w.store.active.read(w.key, 'fix-login')?.text ?? '')?.[1] ?? assert.fail('fix-login is not active');

test('ledger go <slug>@<second checkout> starts the task in the checkout the record names', async (t) => {
  const w = world(t);
  const second = secondCheckout(w);
  fixLogin(w, second);
  recordCheckout(w, w.key, w.app);

  ok(await w.runWith(w.h, { clock: w.clock, env: AT_TERMINAL }, 'go', `fix-login@${second}`));

  assert.equal(worktreeLine(w), worktreeOf(w.app, 'fix-login'));
});

test('a bare ledger go from a terminal in a second checkout starts the task in the checkout the record names', async (t) => {
  const w = world(t);
  const second = secondCheckout(w);
  fixLogin(w, second);
  recordCheckout(w, w.key, w.app);

  ok(await w.runWith(second, { clock: w.clock, env: AT_TERMINAL }, 'go', 'fix-login'));

  assert.equal(worktreeLine(w), worktreeOf(w.app, 'fix-login'));
});

test('with no checkout in the record, a bare ledger go starts the task in the checkout it runs in', async (t) => {
  const w = world(t);
  const second = secondCheckout(w);
  fixLogin(w);

  ok(await w.runWith(second, { clock: w.clock, env: AT_TERMINAL }, 'go', 'fix-login'));

  assert.equal(worktreeLine(w), worktreeOf(second, 'fix-login'));
});

test('task start opens its thread in the checkout the record names, not in the one its ledger names or the session’s', (t) => {
  const w = world(t);
  const second = secondCheckout(w);
  fixLogin(w, second);
  recordCheckout(w, w.key, w.app);
  const t3 = fakeT3();

  const started = as<StartResult, 'started'>(inside(w, { cwd: second, env: IN_SESSION }, (context) => startTask(context, { name: 'fix-login' }, {}, t3)), 'started');

  assert.equal(started.project, w.app);
});

test('task arrive carries a task on in the checkout the record names, and refuses a session in the one its ledger names', (t) => {
  const w = world(t);
  const second = secondCheckout(w);
  fixLogin(w, second);
  seedStart(w, 'fix-login', liveStart(w));
  recordCheckout(w, w.key, w.app);

  const refused = as(arrive(w, second), 'refused');
  assert.match(refused.reason, new RegExp(`outside ${w.app}`));

  const arrived = as(arrive(w, w.app), 'arrived');
  assert.equal(arrived.worktree, worktreeOf(w.app, 'fix-login'));
});

test('dispatch pick from a second checkout picks this machine with the setup of the project at the checkout the record names', async (t) => {
  const w = world(t);
  const second = secondCheckout(w);
  fixLogin(w, second);
  recordCheckout(w, w.key, w.app);
  const pickIn = async (...args: string[]): Promise<Record<string, unknown>> => {
    const { pick } = JSON.parse(ok(await w.runWith(second, { clock: w.clock, env: IN_SESSION }, 'dispatch', 'pick', ...args, '--json'))) as { pick: Record<string, unknown> };
    return pick;
  };

  for (const pick of [await pickIn('fix-login'), await pickIn('--quick')]) {
    assert.equal(pick.here, true, JSON.stringify(pick));
    assert.deepEqual(pick.setup, { repoKey: w.key, repoKeys: [w.key.toLowerCase()], workspaceRoot: w.app, clone: false, title: path.basename(w.key) });
  }
});

test('the pick and the start name the same checkout when the host record has the key of the repo in another case', async (t) => {
  const w = world(t);
  const lib = fakeRepository(w.fake, w.h, path.join(w.h, 'repos/lib'), `https://${LIB_KEY}.git`);
  const second = fakeRepository(w.fake, w.h, path.join(w.h, 'elsewhere/lib'), `https://${LIB_KEY}.git`);
  w.store.backlog.write(LIB_KEY, 'lib-task', ledgerText({ slug: 'lib-task', main: second, branch: 'lib-task' }));
  const caseOff = 'GitHub.com/Me/Lib';
  recordCheckout(w, caseOff, lib);
  assert.equal(recorded(w)?.[caseOff], lib);

  const { pick } = JSON.parse(ok(await w.runWith(second, { clock: w.clock, env: IN_SESSION }, 'dispatch', 'pick', 'lib-task', '--json'))) as { pick: { setup?: { workspaceRoot: string } } };
  const started = as<StartResult, 'started'>(inside(w, { env: IN_SESSION }, (context) => startTask(context, { name: 'lib-task' }, {}, fakeT3())), 'started');

  assert.deepEqual({ pick: pick.setup?.workspaceRoot, start: started.project }, { pick: lib, start: lib });
});

// --------------------------------------------------------------------------------------------------- who writes it

test('task arrive in a clone the start made names the clone in the record', (t) => {
  const w = world(t);
  fixLogin(w);
  seedStart(w, 'fix-login', liveStart(w));
  const clone = secondCheckout(w, 'repos/me/app');
  // As on a machine with no checkout of app: the ledger names another machine's.
  delete w.fake.state.repos[w.app];
  rmSync(w.app, { recursive: true });

  as(arrive(w, clone), 'arrived');

  assert.equal(recorded(w)?.[w.key], clone);
});

test('a clone by ledger go names the clone in the record for a key with no checkout, and never replaces one', (t) => {
  const w = world(t);
  fakeServer(w.fake, `https://${LIB_KEY}.git`);
  const lib = { keys: [LIB_KEY], noRemote: false };
  const clone = path.join(w.h, 'repos/me/lib');

  inside(w, {}, ({ store }) => checkoutForGo(store, w.h, 'lib-task', lib));
  assert.equal(recorded(w)?.[LIB_KEY], clone);

  const mine = fakeRepository(w.fake, w.h, path.join(w.h, 'work/lib'), `https://${LIB_KEY}.git`);
  recordCheckout(w, LIB_KEY, mine);
  rmSync(clone, { recursive: true });
  delete w.fake.state.repos[clone];

  inside(w, {}, ({ store }) => checkoutForGo(store, w.h, 'lib-task', lib));
  assert.ok(w.fake.state.repos[clone] !== undefined, 'lib was not cloned');
  assert.equal(recorded(w)?.[LIB_KEY], mine);
});

// -------------------------------------------------------------------------------------------- ledger hosts checkout

test('ledger hosts checkout shows and sets this machine’s checkout of a repo given by key or by name, and --json gives it', async (t) => {
  const w = world(t);
  const second = secondCheckout(w);
  fixLogin(w);
  recordCheckout(w, w.key, w.app);
  const json = async (...args: string[]): Promise<unknown> => JSON.parse(ok(await w.runWith(w.h, { clock: w.clock }, 'hosts', 'checkout', ...args, '--json')));

  assert.deepEqual(await json(w.key), { ok: true, repo: w.key, checkout: w.app });
  assert.deepEqual(await json('app', second), { ok: true, repo: w.key, checkout: second, changed: true });
  assert.equal(recorded(w)?.[w.key], second);
  assert.deepEqual(await json('APP'), { ok: true, repo: w.key, checkout: second });
  assert.deepEqual(await json(w.key, second), { ok: true, repo: w.key, checkout: second, changed: false });

  ok(await sessionStart(w, w.app));
  assert.equal(recorded(w)?.[w.key], second, 'a session start moved the checkout the operator set');
});

test('ledger hosts checkout says what it did, in words', async (t) => {
  const w = world(t);
  const second = secondCheckout(w);
  fixLogin(w);
  const words = async (...args: string[]): Promise<string> => ok(await w.runWith(w.h, { clock: w.clock }, 'hosts', 'checkout', ...args));

  assert.equal(await words('app'), `This machine has no known checkout of ${w.key}. Set one with ledger hosts checkout ${w.key} <path>.\n`);
  assert.equal(await words('app', second), `This machine's checkout of ${w.key} is ${second} now.\n`);
  assert.equal(await words('app'), `This machine's checkout of ${w.key} is ${second}.\n`);
  assert.equal(await words('app', second), `This machine's checkout of ${w.key} is already ${second}, so nothing changed.\n`);
});

test('ledger hosts checkout refuses a folder that is no main checkout of the repo, and a name that names no repo, and changes nothing', async (t) => {
  const w = world(t);
  fixLogin(w);
  recordCheckout(w, w.key, w.app);
  const other = fakeRepository(w.fake, w.h, path.join(w.h, 'repos/other'), 'https://github.com/me/other.git');
  const plain = path.join(w.h, 'plain');
  mkdirSync(plain);
  const run = (...args: string[]): Promise<Ran> => w.runWith(w.h, { clock: w.clock }, 'hosts', 'checkout', ...args);

  for (const folder of [other, path.join(w.app, 'src'), worktreeOf(w.app, 'nothing'), plain]) {
    const ran = await run('app', folder);
    assert.equal(ran.status, 1, `${folder}: ${ran.stdout}${ran.stderr}`);
    assert.match(ran.stderr, /is no main checkout of/);
  }
  const unknown = await run('nothing-here', w.app);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /names no repo/);
  assert.equal(recorded(w)?.[w.key], w.app);
});
