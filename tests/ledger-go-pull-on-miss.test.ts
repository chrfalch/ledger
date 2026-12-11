import assert from 'node:assert/strict';
import { existsSync, mkdirSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fakeServer, git, ok, repoKeyOf } from './ledger-core-fixtures.js';
import { answerGh, ledgerOkHere, machine, remote, runHere, setUpHere, type Machine } from './ledger-git-fixtures.js';
import { checkoutAt, gone, LIB_KEY, LIB_URL, type Machines } from './ledger-cross-machine-go-shared.js';
import { memoryMachines, memorySetup } from './memory-fixtures.js';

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

test('ledger task claim of a task another machine started finds it', async (t) => {
  // One host label on both, as two machines with no "host" setting and one host name have.
  const { a, b } = memoryMachines(t, { a: 'one-host', b: 'one-host' });
  ok(await a.run(a.app, 'task', 'new', 'first', '--goal', 'First.'));
  ok(await a.run(a.app, 'task', 'new', 'later', '--goal', 'Comes later.'));
  ok(await a.run(a.app, 'go', 'later'));

  const ran = await b.run(b.app, 'task', 'claim', 'later', '--session', 's1', '--json');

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

test('ledger go of a slug that only an archive copy of another repo has starts the task another machine wrote', async (t) => {
  const { a, b } = memoryMachines(t);
  const lib = a.repos.addRepo(path.join(a.h, 'repos', 'lib'));
  ok(await a.run(lib, 'task', 'new', 'shared', '--goal', 'Done in lib.'));
  ok(await a.run(lib, 'task', 'retire', 'shared'));
  ok(await a.run(a.app, 'task', 'new', 'shared', '--goal', 'Now in app.'));

  const ran = await b.run(b.app, 'go', 'shared');

  assert.equal(ran.status, 0, `stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  assert.match(ok(await b.run(b.app, 'show', 'shared')), /Now in app\./);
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

/**
 * A wrote a backlog task `kid` of lib, which B has no checkout of, and a task `kid` of app; a clone of lib would succeed.
 * A's checkouts are then gone, as B's disk does not hold them.
 */
async function kidOfTwoRepos(t: TestContext): Promise<Machines> {
  const all = memoryMachines(t);
  const { a, fake } = all;
  const lib = checkoutAt(a, path.join(a.h, 'repos', 'lib'), LIB_URL);
  fakeServer(fake, LIB_URL);
  ok(await a.run(lib, 'task', 'new', 'kid', '--goal', 'In lib.'));
  ok(await a.run(a.app, 'task', 'new', 'kid', '--goal', 'In app.'));
  for (const checkout of [lib, a.app]) gone(fake, checkout);
  return all;
}

const output = ({ stdout, stderr }: { stdout: string; stderr: string }): string => `stdout:\n${stdout}\nstderr:\n${stderr}`;

// B's checkout of app is at another path than A's, which B's disk does not hold.
for (const [form, args, where] of [
  ['<slug>@<repo key>, as another machine relays it', (m: Machines) => ['go', `kid@${repoKeyOf(m.b.app)}`], 'app'],
  ['<slug>@<repo key> from outside any checkout', (m: Machines) => ['go', `kid@${repoKeyOf(m.b.app)}`], 'home'],
  ['<slug>@<path of A\'s checkout>', (m: Machines) => ['go', `kid@${m.a.app}`], 'app'],
  ['<slug> --repo <path of B\'s checkout>', (m: Machines) => ['go', 'kid', '--repo', m.b.app], 'app'],
] as const) {
  test(`ledger go ${form} starts the task of that repo, and clones no other repo whose live task has the slug`, async (t) => {
    const machines = await kidOfTwoRepos(t);
    const { a, b } = machines;
    assert.notEqual(a.app, b.app);

    const ran = await b.run(where === 'app' ? b.app : b.h, ...args(machines));

    assert.equal(ran.status, 0, output(ran));
    assert.ok(existsSync(path.join(b.app, '.claude/worktrees/kid')), `kid did not start in B's app:\n${output(ran)}`);
    assert.match(ok(await b.run(b.app, 'show', 'kid')), /In app\./);
    assert.equal(existsSync(path.join(b.h, 'repos', 'me', 'lib')), false, 'lib was cloned');
  });
}

test('ledger go <slug>@<key> does not take a folder of that name here, and starts the task another machine wrote in the repo of that key', async (t) => {
  const { a, b, fake } = memoryMachines(t);
  const lib = checkoutAt(a, path.join(a.h, 'repos', 'lib'), `https://${LIB_KEY}.git`);
  fakeServer(fake, `https://${LIB_KEY}.git`);
  ok(await a.run(lib, 'task', 'new', 'kid', '--goal', 'In lib.'));
  gone(fake, lib);
  mkdirSync(path.join(b.h, path.dirname(LIB_KEY)), { recursive: true });
  symlinkSync(b.app, path.join(b.h, LIB_KEY));

  const ran = await b.run(b.h, 'go', `kid@${LIB_KEY}`);

  assert.equal(ran.status, 0, output(ran));
  assert.ok(existsSync(path.join(b.h, 'repos/me/lib/.claude/worktrees/kid')), `kid did not start in B's clone of lib:\n${output(ran)}`);
  assert.equal(existsSync(path.join(b.app, '.claude/worktrees/kid')), false, 'started in the checkout the folder of that name holds');
});
