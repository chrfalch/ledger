import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fakeServer, git, ok, repoKeyOf, repository } from './ledger-core-fixtures.js';
import { answerGh, APP_KEY, ledgerOkHere, machine, remote, runHere, setUpHere, type Machine } from './ledger-git-fixtures.js';
import { checkoutAt, gone, LIB_KEY, LIB_URL, type Machines } from './ledger-cross-machine-go-shared.js';
import { memoryMachines, memorySetup } from './memory-fixtures.js';

// Each command that can miss a task pulls on its own, so each keeps one test on git storage where B lags A and must pull.

/** Machine b set up after a pushed the task `first`; then a pushed `later`, which b has not pulled. */
async function behind(t: TestContext): Promise<{ a: Machine; b: Machine }> {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  await ledgerOkHere(a, 'task', 'new', 'first', '--goal', 'First.');
  await ledgerOkHere(a, 'store', 'sync');
  const b = machine(t, bare);
  answerGh(b.h, { visibility: 'PRIVATE', isEmpty: false });
  await setUpHere(b);
  await ledgerOkHere(a, 'task', 'new', 'later', '--goal', 'Comes later.');
  return { a, b };
}

const backlogFiles = (m: Machine): string[] => git(m.h, m.clone, 'ls-files', '--', 'backlog').split('\n').filter(Boolean);

test('ledger go of a backlog task another machine pushed after the session started pulls it and starts it, and makes no new task', async (t) => {
  const { a, b } = await behind(t);
  await ledgerOkHere(a, 'store', 'sync');

  const ran = await runHere(b, ['go', 'later']);

  assert.equal(ran.status, 0, `stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  assert.ok(existsSync(path.join(b.app, '.claude/worktrees/later')), 'no worktree for later');
  assert.match(await ledgerOkHere(b, 'show', 'later'), /Comes later\./);
  assert.deepEqual(
    backlogFiles(b).map((file) => path.basename(file)),
    ['first.json'],
    'a backlog task was made or left behind',
  );
});

test('ledger task claim of a task another machine pushed after the session started pulls it and finds it', async (t) => {
  const { a, b } = await behind(t);
  await ledgerOkHere(a, 'go', 'later');
  await ledgerOkHere(a, 'store', 'sync');

  const ran = await runHere(b, ['task', 'claim', 'later', '--session', 's1', '--json']);

  assert.doesNotMatch(`${ran.stdout}${ran.stderr}`, /No task ledger has the slug/);
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal((JSON.parse(ran.stdout) as { slug?: string }).slug, 'later');
});

test('ledger go of a slug no machine has still exits 2 with the not-found text, and prints nothing on stdout', async (t) => {
  const { a, b } = memoryMachines(t);
  ok(await a.run(a.app, 'task', 'new', 'first', '--goal', 'First.'));

  const ran = await b.run(b.app, 'go', 'nowhere');

  assert.equal(ran.status, 2, ran.stderr);
  assert.equal(ran.stdout, '');
  assert.match(ran.stderr, /No backlog task nowhere for the repo at /);
});

test('ledger go of a slug that only an archive copy of another repo has pulls and starts the task another machine pushed', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  const lib = repository(a.h, path.join(a.h, 'repos', 'lib'));
  ok(await runHere(a, ['task', 'new', 'shared', '--goal', 'Done in lib.'], { cwd: lib }));
  ok(await runHere(a, ['task', 'retire', 'shared'], { cwd: lib }));
  await ledgerOkHere(a, 'store', 'sync');
  const b = machine(t, bare);
  answerGh(b.h, { visibility: 'PRIVATE', isEmpty: false });
  await setUpHere(b);
  await ledgerOkHere(a, 'task', 'new', 'shared', '--goal', 'Now in app.');
  await ledgerOkHere(a, 'store', 'sync');

  const ran = await runHere(b, ['go', 'shared']);

  assert.equal(ran.status, 0, `stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  assert.match(await ledgerOkHere(b, 'show', 'shared'), /Now in app\./);
});

test('ledger go and ledger task claim of a task this machine has pull nothing', async (t) => {
  const { a, b } = await behind(t);
  await ledgerOkHere(a, 'task', 'park', 'first', '--reason', 'Waits for A.');
  await ledgerOkHere(a, 'store', 'sync');
  const fetched = git(b.h, b.clone, 'rev-parse', 'refs/remotes/origin/main');

  await ledgerOkHere(b, 'go', 'first');
  await ledgerOkHere(b, 'task', 'claim', 'first', '--session', 's1', '--json');

  assert.equal(git(b.h, b.clone, 'rev-parse', 'refs/remotes/origin/main'), fetched, 'b fetched the store');
  assert.doesNotMatch(await ledgerOkHere(b, 'show', 'first'), /Waits for A\./);
});

// A behaviour guard: local storage has nothing to pull, and the second look must not change the not-found answer.
test('ledger go of a missing slug in local storage still exits 2 with the not-found text', async (t) => {
  const m = memorySetup(t);
  const app = m.repos.addRepo(path.join(m.h, 'repos', 'app'));

  const ran = await m.run(app, 'go', 'nowhere');

  assert.equal(ran.status, 2, ran.stderr);
  assert.equal(ran.stdout, '');
  assert.match(ran.stderr, /No backlog task nowhere for the repo at /);
  assert.equal(existsSync(path.join(m.h, '.claude/ledger-data')), false, 'local storage made a clone');
});

const output = ({ stdout, stderr }: { stdout: string; stderr: string }): string => `stdout:\n${stdout}\nstderr:\n${stderr}`;

/**
 * A pushed a backlog task `kid` of lib, which B has no checkout of, then B was set up; then A pushed a task `kid` of app,
 * which B has not pulled. B's git sends lib's address to A's origin of it, so a clone of lib would succeed. A's checkouts
 * are then removed, as B's disk does not hold them.
 */
async function kidOfTwoRepos(t: TestContext): Promise<{ a: Machine; b: Machine }> {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  const lib = repository(a.h, path.join(a.h, 'repos', 'lib'));
  git(a.h, lib, 'remote', 'set-url', 'origin', 'https://github.com/me/lib.git');
  ok(await runHere(a, ['task', 'new', 'kid', '--goal', 'In lib.'], { cwd: lib }));
  await ledgerOkHere(a, 'store', 'sync');
  const b = machine(t, bare);
  answerGh(b.h, { visibility: 'PRIVATE', isEmpty: false });
  await setUpHere(b);
  appendFileSync(path.join(b.h, '.gitconfig'), `[url "${path.join(a.h, 'remotes', 'lib.git')}"]\n\tinsteadOf = https://github.com/me/lib.git\n`);
  await ledgerOkHere(a, 'task', 'new', 'kid', '--goal', 'In app.');
  await ledgerOkHere(a, 'store', 'sync');
  for (const checkout of [lib, a.app]) rmSync(checkout, { recursive: true, force: true });
  return { a, b };
}

// B's checkout of app is at another path than A's, which B's disk does not hold.
for (const [form, args] of [
  ['<slug>@<repo key>, as another machine relays it', () => ['go', `kid@${APP_KEY}`]],
  ['<slug> --repo <path of B\'s checkout>', (b: Machine) => ['go', 'kid', '--repo', b.app]],
] as const) {
  test(`ledger go ${form} pulls the task of that repo and starts it, and clones no other repo whose live task has the slug`, async (t) => {
    const { a, b } = await kidOfTwoRepos(t);
    assert.notEqual(a.app, b.app);

    const ran = await runHere(b, args(b));

    assert.equal(ran.status, 0, output(ran));
    assert.ok(existsSync(path.join(b.app, '.claude/worktrees/kid')), `kid did not start in B's app:\n${output(ran)}`);
    assert.match(await ledgerOkHere(b, 'show', 'kid'), /In app\./);
    assert.equal(existsSync(path.join(b.h, 'repos', 'me', 'lib')), false, 'lib was cloned');
  });
}

/** kidOfTwoRepos on one memory store with the fake git, where B sees A's tasks with no pull. */
async function kidOfTwoReposInMemory(t: TestContext): Promise<Machines> {
  const all = memoryMachines(t);
  const { a, fake } = all;
  const lib = checkoutAt(a, path.join(a.h, 'repos', 'lib'), LIB_URL);
  fakeServer(fake, LIB_URL);
  ok(await a.run(lib, 'task', 'new', 'kid', '--goal', 'In lib.'));
  ok(await a.run(a.app, 'task', 'new', 'kid', '--goal', 'In app.'));
  for (const checkout of [lib, a.app]) gone(fake, checkout);
  return all;
}

for (const [form, args, where] of [
  ['<slug>@<repo key> from outside any checkout', (m: Machines) => ['go', `kid@${repoKeyOf(m.b.app)}`], 'home'],
  ['<slug>@<path of A\'s checkout>', (m: Machines) => ['go', `kid@${m.a.app}`], 'app'],
] as const) {
  test(`ledger go ${form} starts the task of that repo, and clones no other repo whose live task has the slug`, async (t) => {
    const machines = await kidOfTwoReposInMemory(t);
    const { a, b } = machines;
    assert.notEqual(a.app, b.app);

    const ran = await b.run(where === 'app' ? b.app : b.h, ...args(machines));

    assert.equal(ran.status, 0, output(ran));
    assert.ok(existsSync(path.join(b.app, '.claude/worktrees/kid')), `kid did not start in B's app:\n${output(ran)}`);
    assert.match(ok(await b.run(b.app, 'show', 'kid')), /In app\./);
    assert.equal(existsSync(path.join(b.h, 'repos', 'me', 'lib')), false, 'lib was cloned');
  });
}

test('ledger go <slug>@<key> pulls before it takes a folder of that name here, and starts the task another machine pushed in the repo of that key', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  const lib = repository(a.h, path.join(a.h, 'repos', 'lib'));
  git(a.h, lib, 'remote', 'set-url', 'origin', `https://${LIB_KEY}.git`);
  const b = machine(t, bare);
  answerGh(b.h, { visibility: 'PRIVATE', isEmpty: false });
  await setUpHere(b);
  appendFileSync(path.join(b.h, '.gitconfig'), `[url "${path.join(a.h, 'remotes', 'lib.git')}"]\n\tinsteadOf = https://${LIB_KEY}.git\n`);
  ok(await runHere(a, ['task', 'new', 'kid', '--goal', 'In lib.'], { cwd: lib }));
  await ledgerOkHere(a, 'store', 'sync');
  rmSync(lib, { recursive: true, force: true });
  mkdirSync(path.join(b.h, path.dirname(LIB_KEY)), { recursive: true });
  symlinkSync(b.app, path.join(b.h, LIB_KEY));

  const ran = await runHere(b, ['go', `kid@${LIB_KEY}`], { cwd: b.h });

  assert.equal(ran.status, 0, output(ran));
  assert.ok(existsSync(path.join(b.h, 'repos/me/lib/.claude/worktrees/kid')), `kid did not start in B's clone of lib:\n${output(ran)}`);
  assert.equal(existsSync(path.join(b.app, '.claude/worktrees/kid')), false, 'started in the checkout the folder of that name holds');
});
