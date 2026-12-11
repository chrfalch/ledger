import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import { currentBranch } from '../tools/ledger/git.js';
import { parseLedger } from '../tools/ledger/format.js';
import { ok } from './ledger-core-fixtures.js';
import { failed } from './ledger-git-fixtures.js';
import type { MemoryMachine } from './memory-fixtures.js';
import { worktreeOf, shown, locationOf, remoteCommit, inT3, commitWork, hostRecord, repoOf, headOf, movePick, movedToB, type OnMemory } from './ledger-task-move-shared.js';

// ------------------------------------------------------------------------------------------- back from B to A

/** As movedToB, then go on B, a commit there, and a move back to A. Gives B's commit. */
async function backOnA(t: TestContext, slug: string): Promise<OnMemory> {
  const machines = await movedToB(t, slug);
  const { b } = machines;
  ok(await b.run(b.app, 'go', slug, '--session', 'b-session'));
  const commit = commitWork(b, slug, 'more.txt');
  ok(await b.run(b.app, 'task', 'move', slug, '--to', 'machine-a'));
  return { ...machines, commit };
}

test('a task moved from A to B and back to A takes up its old worktree on A, fast-forwarded to the commit B pushed', async (t) => {
  const slug = 'move-round-trip';
  const { a, commit } = await backOnA(t, slug);

  const ran = await a.runWith(a.app, { env: inT3(a, 'thread-a2', 'env-a') }, 'go', slug, '--session', 'a2-session');

  assert.equal(ran.status, 0, `stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  const worktree = worktreeOf(a, slug);
  assert.equal(headOf(worktree), commit);
  assert.equal(currentBranch(worktree), slug);
  const { location } = parseLedger(await shown(a, slug));
  assert.equal(location.host, 'machine-a');
  assert.equal(location.worktree, worktree);
  assert.equal(location.thread, 'thread-a2');
  assert.equal(location.moved, undefined);
  assert.equal(location.claim?.session, 'a2-session');
});

/** The worktree of `slug` on `m`, as the fake git keeps it. */
const worktreeIn = (m: MemoryMachine, slug: string) => repoOf(m).worktrees?.find(({ path: at }) => at === worktreeOf(m, slug)) ?? assert.fail(`no worktree of ${slug}`);

for (const [kind, spoil, pattern] of [
  ['uncommitted files', (a: MemoryMachine, slug: string) => void (worktreeIn(a, slug).status = [' M fix.txt']), /worktree \S+ has uncommitted or untracked files/],
  ['commits B never had', (a: MemoryMachine, slug: string) => void commitWork(a, slug, 'only-a.txt'), /branch \S+ in \S+ has commits that origin\/\S+ lacks/],
] as const) {
  test(`a task moved back to A refuses its old worktree on A with ${kind}, and changes nothing`, async (t) => {
    const slug = `move-back-${kind.split(' ')[0]}`;
    const { a } = await backOnA(t, slug);
    spoil(a, slug);
    const head = headOf(worktreeOf(a, slug));

    const message = failed(await a.run(a.app, 'go', slug, '--session', 'a2-session'));

    assert.match(message, pattern);
    assert.equal(headOf(worktreeOf(a, slug)), head, 'the worktree moved');
    const { location } = parseLedger(await shown(a, slug));
    assert.equal(location.moved?.from, 'machine-b');
    assert.equal(location.claim?.session, 'b-session');
  });
}

test('before ledger go on A, a task moved back to A refuses claim and park there and says to run ledger go, though its old worktree on A is there', async (t) => {
  const slug = 'move-back-hint';
  const { a } = await backOnA(t, slug);
  assert.ok(existsSync(worktreeOf(a, slug)), 'the old worktree on A is gone');

  for (const args of [['task', 'claim', slug, '--session', 'a2-session'], ['task', 'park', slug, '--reason', 'Waits for design.']]) {
    const message = failed(await a.run(a.app, ...args));

    assert.match(message, new RegExp(`${slug} was moved here from machine-b`), message);
    assert.match(message, new RegExp(`ledger go ${slug}\\b`), message);
  }
  assert.equal((await locationOf(a, slug)).claim?.session, 'b-session');
});

// ------------------------------------------------------------------------------------------ undo a stuck move

test('ledger task move on B, before ledger go there, hands a task moved to B on to a third machine, and pushes nothing', async (t) => {
  const slug = 'move-on-again';
  const { b, commit } = await movedToB(t, slug);
  b.store.hosts.write(hostRecord('machine-c'));

  const ran = await b.run(b.app, 'task', 'move', slug, '--to', 'machine-c', '--json');

  assert.equal(ran.status, 0, ran.stderr);
  const text = await shown(b, slug);
  const { location } = parseLedger(text);
  assert.equal(location.host, 'machine-c', text);
  assert.equal(location.moved?.from, 'machine-b', text);
  assert.equal(location.moved?.commit, commit, text);
  assert.equal(location.branch, slug, text);
  assert.equal(existsSync(worktreeOf(b, slug)), false, 'a worktree was made on B');
  assert.equal(remoteCommit(b, slug), commit, 'the branch on origin changed');
});

test('ledger task move on B, before ledger go there, hands a task moved to B back to A, where ledger go takes up its old worktree', async (t) => {
  const slug = 'move-undo';
  const { a, b, commit } = await movedToB(t, slug);

  ok(await b.run(b.app, 'task', 'move', slug, '--to', 'machine-a'));
  const ran = await a.run(a.app, 'go', slug, '--session', 'a2-session');

  assert.equal(ran.status, 0, `stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  assert.equal(headOf(worktreeOf(a, slug)), commit);
  const { location } = parseLedger(await shown(a, slug));
  assert.equal(location.host, 'machine-a');
  assert.equal(location.moved, undefined);
  assert.equal(location.claim?.session, 'a2-session');
});

test('on B, before ledger go there, dispatch pick --move gives a task moved to B as one to move on, which ledger task move then hands back to A', async (t) => {
  const slug = 'move-pick-here';
  const { b, commit } = await movedToB(t, slug);

  const picked = await movePick(b, slug);

  assert.notEqual(picked.pick, null, JSON.stringify(picked));
  assert.equal(picked.task?.slug, slug);
  assert.equal(picked.movedTo, undefined, 'the pick names B, this machine, as the machine a move handed the task to');
  const ran = await b.run(b.app, 'task', 'move', slug, '--to', 'machine-a', '--json');
  assert.equal(ran.status, 0, ran.stderr);
  const result = JSON.parse(ran.stdout) as { unsynced?: string };
  assert.equal(result.unsynced, undefined, ran.stdout);
  assert.equal((await locationOf(b, slug)).host, 'machine-a');
  assert.equal(remoteCommit(b, slug), commit, 'the branch on origin changed');
});
