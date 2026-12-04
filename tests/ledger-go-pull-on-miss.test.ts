import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { git, ok, repository } from './ledger-core-fixtures.js';
import { answerGh, ledgerOkHere, machine, remote, runHere, setUpHere, type Machine } from './ledger-git-fixtures.js';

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
  const { a, b } = await behind(t);
  await ledgerOkHere(a, 'store', 'sync');

  const ran = await runHere(b, ['go', 'nowhere']);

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
  const m = machine(t, remote(t));

  const ran = await runHere(m, ['go', 'nowhere']);

  assert.equal(ran.status, 2, ran.stderr);
  assert.equal(ran.stdout, '');
  assert.match(ran.stderr, /No backlog task nowhere for the repo at /);
  assert.equal(existsSync(m.clone), false, 'local storage made a clone');
});
