import assert from 'node:assert/strict';
import { chmodSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { goStart } from '../tools/ledger/start-task.js';
import { backlogTask, fakeCheckoutAt, fakeCommit, fakeRepository, fakeServer, fakeWorktreeTask, ledgerText, ok, worktreeOf } from './ledger-core-fixtures.js';
import { fakeT3, inside, jsonOf, ledgerOf, SESSION, world, type World } from './ledger-task-start-shared.js';

const LIB_KEY = 'github.com/me/lib';
const libClone = (w: World): string => path.join(w.h, 'repos/me/lib');

const IN_SESSION = { CLAUDE_CODE_SESSION_ID: SESSION };

const fixLogin = (w: World): void => void backlogTask(w.h, w.app, { slug: 'fix-login' }, { store: w.store });

/** Gives the backlog ledger fix-login the started by line `value`. */
function startedBy(w: World, value: string): void {
  assert.ok(w.store.backlog.update(w.key, 'fix-login', (text) => text.replace('- design refs: none', `- design refs: none\n- started by: ${value}`)));
}

test('ledger go with a session from outside the checkout opens a thread, and gives no main', (t) => {
  const w = world(t);
  fixLogin(w);
  const t3 = fakeT3();

  const result = inside(w, { env: IN_SESSION }, (context) => goStart(context, 'fix-login', { main: w.app, key: w.key }, {}, t3));

  assert.equal('main' in result, false, JSON.stringify(result));
  assert.deepEqual([result.status, 'thread' in result && result.thread], ['started', 'thread-1']);
  assert.equal(t3.calls.started.length, 1);
  assert.equal(w.store.active.has(w.key, 'fix-login'), false);
});

test('ledger go with a session in the checkout goes on in place through a reservation that ends arrived', async (t) => {
  const w = world(t);
  fixLogin(w);

  const result = jsonOf(await w.runWith(w.app, { clock: w.clock, env: IN_SESSION }, 'go', 'fix-login', '--json'));

  assert.deepEqual([result.status, result.worktree, result.promoted, result.main], ['in-place', worktreeOf(w.app, 'fix-login'), true, w.app]);
  const { location } = ledgerOf(w, 'fix-login');
  assert.deepEqual([location.claim?.session, location.start?.state, location.start?.id], [SESSION, 'arrived', result.start]);
});

test('ledger go --from writes started by only when the task has none', async (t) => {
  const w = world(t);
  fixLogin(w);

  ok(await w.runWith(w.app, { clock: w.clock, env: IN_SESSION }, 'go', 'fix-login', '--from', 'thread-p@env-p'));

  assert.equal(ledgerOf(w, 'fix-login').location.startedBy, 'thread-p@env-p');
});

test('ledger go keeps a started by the task has, with --from or without, in place or resumed', async (t) => {
  const w = world(t);
  fixLogin(w);
  startedBy(w, 'thread-first@env-first');

  ok(await w.runWith(w.app, { clock: w.clock, env: IN_SESSION }, 'go', 'fix-login', '--from', 'thread-p@env-p'));
  assert.equal(ledgerOf(w, 'fix-login').location.startedBy, 'thread-first@env-first');

  ok(await w.runWith(w.app, { clock: w.clock, env: IN_SESSION }, 'go', 'fix-login'));
  assert.equal(ledgerOf(w, 'fix-login').location.startedBy, 'thread-first@env-first');
});

test('ledger go with no session and no thread still starts in this process, claiming nothing and reserving nothing', async (t) => {
  const w = world(t);
  fakeWorktreeTask(w.fake, w.h, w.app, { slug: 'other' }, { store: w.store });
  fixLogin(w);

  const result = jsonOf(await w.runWith(w.h, { clock: w.clock }, 'go', `fix-login@${w.key}`, '--json'));

  assert.deepEqual([result.status, result.worktree], [undefined, worktreeOf(w.app, 'fix-login')]);
  const { location } = ledgerOf(w, 'fix-login');
  assert.deepEqual([location.claim, location.start], [undefined, undefined]);
});

// ------------------------------------------------------------------------------------------- review: through goStart

const go = (w: World, cwd: string, ...args: string[]) => w.runWith(cwd, { clock: w.clock, env: IN_SESSION }, 'go', ...args);

/** lib-task, a backlog task of lib, which this machine has no checkout of; a clone of lib gets it as it was. */
function libTask(w: World): void {
  fakeServer(w.fake, `https://${LIB_KEY}.git`);
  w.store.backlog.create(LIB_KEY, 'lib-task', ledgerText({ slug: 'lib-task' }));
}

test('ledger go with a session, for a backlog parent of a repo it has no checkout of and no child left to start, clones it and fails as a go with no caller does', async (t) => {
  const runs: { status: number | null; stderr: string }[] = [];
  for (const env of [{}, IN_SESSION]) {
    const w = world(t);
    fakeServer(w.fake, `https://${LIB_KEY}.git`);
    w.store.backlog.create(LIB_KEY, 'lib-epic', ledgerText({ slug: 'lib-epic', children: ['- lib-task (started 2026-11-01)'] }));
    const ran = await w.runWith(w.app, { clock: w.clock, env }, 'go', 'lib-epic');
    assert.ok(w.fake.state.repos[libClone(w)] !== undefined, 'lib was not cloned');
    runs.push({ status: ran.status, stderr: ran.stderr.replaceAll(w.h, '<home>') });
  }

  const [asBefore, withSession] = runs;
  assert.deepEqual(withSession, asBefore);
  assert.equal(asBefore?.status, 1);
  assert.match(asBefore?.stderr ?? '', /No child task of lib-epic is left in the backlog/);
});

for (const [how, name] of [
  ['by slug', 'lib-task'],
  ['as <slug>@<key>', `lib-task@${LIB_KEY}`],
] as const) {
  test(`ledger go ${how} with a session and no T3 here is refused before it clones the repo of the task`, async (t) => {
    const w = world(t, { t3: false });
    libTask(w);

    const ran = await go(w, w.app, name);

    assert.equal(ran.status, 1, ran.stdout);
    assert.match(ran.stderr, /No T3 runs on this machine/);
    assert.equal(w.fake.state.repos[libClone(w)], undefined, 'lib was cloned for a refused start');
  });
}

test('ledger go with a session whose start asks a question exits 6 with it', async (t) => {
  const w = world(t);
  const main = fakeRepository(w.fake, w.h, path.join(w.h, 'repos/gh-app'), 'https://github.com/me/app.git');
  w.store.backlog.create('github.com/me/app', 'fix-login', ledgerText({ slug: 'fix-login', main }));
  // A key that differs only in case is another repo, so the key names two.
  w.store.backlog.create('github.com/me/App', 'other', ledgerText({ slug: 'other' }));

  const ran = await go(w, main, 'fix-login', '--json');

  assert.equal(ran.status, 6, ran.stdout);
  const answer = JSON.parse(ran.stdout) as { needsOperator?: boolean; error?: string };
  assert.equal(answer.needsOperator, true);
  assert.match(answer.error ?? '', /github\.com\/me\/App/);
});

test('ledger go with a session whose start is refused exits 1 with the reason', async (t) => {
  const w = world(t, { t3: false });
  fixLogin(w);

  const ran = await go(w, w.h, `fix-login@${w.key}`, '--json');

  assert.equal(ran.status, 1, ran.stdout);
  assert.match((JSON.parse(ran.stdout) as { error: string }).error, new RegExp(`No T3 runs on this machine.*${w.app}`));
});

test('ledger go with a session in the checkout that holds another task and no T3 here switches to the task, as on main', async (t) => {
  const w = world(t, { t3: false });
  fixLogin(w);
  fakeWorktreeTask(w.fake, w.h, w.app, { slug: 'other' }, { store: w.store });
  ok(await w.runWith(w.app, { clock: w.clock }, 'task', 'claim', 'other', '--session', SESSION));

  const ran = await w.runWith(w.app, { clock: w.clock }, 'go', 'fix-login', '--session', SESSION, '--json');

  const result = jsonOf(ran);
  assert.deepEqual([result.status, result.worktree, result.main], ['in-place', worktreeOf(w.app, 'fix-login'), w.app], JSON.stringify(result));
  assert.equal(ledgerOf(w, 'fix-login').location.claim?.session, SESSION);
});

test('ledger go with a session whose install fails in place exits 5 and leaves no live start', async (t) => {
  const w = world(t);
  const npm = path.join(w.h, 'stub-bin', 'npm');
  writeFileSync(npm, '#!/bin/sh\necho "npm broke" >&2\nexit 1\n');
  chmodSync(npm, 0o755);
  writeFileSync(path.join(w.app, 'package-lock.json'), '{}\n');
  const sha = fakeCommit(w.fake, w.app, 'lockfile', ['package-lock.json']);
  const { repo } = fakeCheckoutAt(w.fake, w.app);
  (repo.remotes?.origin ?? assert.fail('no origin')).branches.main = sha;
  repo.refs = { ...repo.refs, 'refs/remotes/origin/main': sha };
  fixLogin(w);

  const ran = await go(w, w.app, 'fix-login');

  assert.equal(ran.status, 5, ran.stderr);
  assert.equal(ledgerOf(w, 'fix-login').location.start, undefined);
});

test('ledger go with a session of a task another session holds live exits 3 with the claim, and --take-over takes it over through goTask', async (t) => {
  const w = world(t);
  fakeWorktreeTask(w.fake, w.h, w.app, { slug: 'fix-login' }, { store: w.store });
  ok(await w.runWith(w.app, { clock: w.clock }, 'task', 'claim', 'fix-login', '--session', 'session-other'));

  const held = await go(w, w.app, 'fix-login', '--json');
  assert.equal(held.status, 3, held.stdout);
  assert.equal((JSON.parse(held.stdout) as { held?: { session: string } }).held?.session, 'session-other');

  const taken = jsonOf(await go(w, w.app, 'fix-login', '--take-over', '--json'));
  assert.deepEqual([taken.status, (taken.tookOverFrom as { session: string }).session], [undefined, 'session-other']);
  const { location } = ledgerOf(w, 'fix-login');
  assert.deepEqual([location.claim?.session, location.start], [SESSION, undefined]);
});

test('ledger go with a session of a parent starts its first ready child through startTask, in place, and gives the chain', async (t) => {
  const w = world(t);
  fixLogin(w);
  ok(await w.runWith(w.app, { clock: w.clock }, 'task', 'new', 'epic', '--goal', 'The parent.'));
  ok(await w.runWith(w.app, { clock: w.clock }, 'tree', 'add', 'epic', 'fix-login'));

  const result = jsonOf(await go(w, w.app, 'epic', '--json'));

  assert.deepEqual([result.status, (result.chain as { slug: string }[]).map(({ slug }) => slug)], ['in-place', ['epic', 'fix-login']]);
  assert.equal(ledgerOf(w, 'fix-login').location.start?.state, 'arrived');
  assert.equal(ledgerOf(w, 'epic').location.start, undefined);
});
