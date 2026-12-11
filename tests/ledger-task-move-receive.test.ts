import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { parseLedger } from '../tools/ledger/format.js';
import { replaceGitForTests, type GitRunner } from '../tools/ledger/git.js';
import type { LedgerStore } from '../tools/ledger/store.js';
import { git, ok, runInProcessWith } from './ledger-core-fixtures.js';
import { failed, needsOperator } from './ledger-git-fixtures.js';
import { memoryStore } from './memory-store.js';
import type { MemoryMachine } from './memory-fixtures.js';
import { worktreeOf, shown, locationOf, repoOf, headOf, onAAndB, movedToB, movedToBWithGit } from './ledger-task-move-shared.js';

/** The memory store of `m`, which it shares with the machine whose HOME is `sharedWith`, noting each text it writes to the active record of `slug`, in order, in `written`. */
function notingWrites(m: MemoryMachine, sharedWith: string, slug: string): { store: LedgerStore; written: string[] } {
  const real = memoryStore({ home: m.h, sharedWith, hostLabels: true });
  const written: string[] = [];
  const update: LedgerStore['active']['update'] = (repo, name, change) =>
    real.active.update(repo, name, (text) => {
      const changed = change(text);
      if (name === slug && changed !== undefined) written.push(changed);
      return changed;
    });
  return { store: { ...real, active: { ...real.active, update } }, written };
}

test('ledger go on B ends the move in the same record write that gives B\'s session the claim, so no record is left moved in and held by A\'s session', async (t) => {
  const slug = 'move-one-write';
  const { a, b } = await movedToB(t, slug);
  const { store, written } = notingWrites(b, a.h, slug);

  const ran = await runInProcessWith(b.h, b.app, { store }, 'go', slug, '--session', 'b-session');

  assert.equal(ran.status, 0, `stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  assert.ok(written.length > 0, 'go wrote no record');
  for (const text of written) {
    const { moved, claim } = parseLedger(text).location;
    assert.ok(moved !== undefined || claim?.session === 'b-session', `a write ended the move while ${claim?.session ?? 'no session'} held the claim:\n${text}`);
  }
});

test('ledger go on B refuses a moved task when B fails what it requires, exits 6, makes no worktree, and changes nothing', async (t) => {
  const slug = 'move-arrive-unmet';
  const { a, b } = await onAAndB(t, slug);
  ok(await a.run(a.app, 'task', 'requires', slug, 'xcode>=27.3'));
  ok(await a.run(a.app, 'task', 'move', slug, '--to', 'machine-b'));

  const message = needsOperator(await b.runWith(b.app, { env: { LEDGER_TEST_XCODE: '27.2' } }, 'go', slug, '--session', 'b-session'));

  assert.match(message, /needs xcode>=27\.3, has 27\.2/);
  assert.equal(existsSync(worktreeOf(b, slug)), false, 'a worktree was made');
  const { location } = parseLedger(await shown(b, slug));
  assert.equal(location.moved?.from, 'machine-a');
  assert.equal(location.claim?.session, 'a-session');

  const ran = await b.runWith(b.app, { env: { LEDGER_TEST_XCODE: '27.3' } }, 'go', slug, '--session', 'b-session');
  assert.equal(ran.status, 0, ran.stderr);
  assert.ok(existsSync(worktreeOf(b, slug)), 'no worktree on B');
});

test('ledger go on B with no session known ends the move and makes the worktree, and the claim of A\'s session stays', async (t) => {
  const slug = 'move-no-session';
  const { b, commit } = await movedToB(t, slug);

  const ran = await b.run(b.app, 'go', slug);

  assert.equal(ran.status, 0, `stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  assert.equal(headOf(worktreeOf(b, slug)), commit);
  const { location } = parseLedger(await shown(b, slug));
  assert.equal(location.moved, undefined);
  assert.equal(location.worktree, worktreeOf(b, slug));
  assert.equal(location.claim?.session, 'a-session');
});

/** Fails unless the record `shown` still says A moved its task to B and A's session holds it. */
function stillMoved(shownText: string): void {
  const { location } = parseLedger(shownText);
  assert.equal(location.moved?.from, 'machine-a');
  assert.equal(location.claim?.session, 'a-session');
}

test('ledger go on B removes the worktree it made on a branch B did not have when git fails after making it, and changes nothing', async (t) => {
  const slug = 'move-hook-new-branch';
  const { b } = await movedToBWithGit(t, slug);
  const branchBefore = git(b.h, b.app, 'branch', '--list', slug);
  const hook = path.join(b.app, '.git/hooks/post-checkout');
  mkdirSync(path.dirname(hook), { recursive: true });
  writeFileSync(hook, '#!/bin/sh\necho "post-checkout refused" >&2\nexit 1\n');
  chmodSync(hook, 0o755);

  const message = failed(await b.run(['go', slug, '--session', 'b-session']));

  assert.match(message, /post-checkout refused/, message);
  assert.equal(existsSync(worktreeOf(b, slug)), false, 'the worktree is left');
  assert.equal(git(b.h, b.app, 'branch', '--list', slug), branchBefore, 'the branch changed');
  stillMoved(ok(await b.run(['show', slug])));
});

/** `run`, while each git worktree add makes its worktree and then fails, as git does when a post-checkout hook fails. */
async function whileCheckoutHookFails<T>(m: MemoryMachine, run: () => Promise<T>): Promise<T> {
  const failing: GitRunner = (folder, args, env, timeout) => {
    const ran = m.fake.runner(folder, args, env, timeout);
    return args[0] === 'worktree' && args[1] === 'add' && ran.ok ? { ok: false, stdout: '', stderr: 'post-checkout refused' } : ran;
  };
  const previous = replaceGitForTests(failing);
  try {
    return await run();
  } finally {
    replaceGitForTests(previous);
  }
}

test('ledger go on B removes the worktree it made on a branch B had when git fails after making it, and changes nothing', async (t) => {
  const slug = 'move-hook-old-branch';
  const { b } = await movedToB(t, slug);
  const repo = repoOf(b);
  repo.refs = { ...repo.refs, [`refs/heads/${slug}`]: repo.refs?.['refs/remotes/origin/main'] ?? assert.fail('no origin/main') };
  const branchBefore = repo.refs[`refs/heads/${slug}`];

  const message = await whileCheckoutHookFails(b, async () => failed(await b.run(b.app, 'go', slug, '--session', 'b-session')));

  assert.match(message, /post-checkout refused/, message);
  assert.equal(existsSync(worktreeOf(b, slug)), false, 'the worktree is left');
  assert.equal(repo.worktrees?.some(({ path: at }) => at === worktreeOf(b, slug)), false, 'git still lists the worktree');
  assert.equal(repo.refs?.[`refs/heads/${slug}`], branchBefore, 'the branch changed');
  stillMoved(await shown(b, slug));
});

test('ledger go on B deletes the branch it made when git fails before it makes the worktree folder, and changes nothing', async (t) => {
  const slug = 'move-no-folder';
  const { b } = await movedToBWithGit(t, slug);
  // git lists a worktree at the task's path whose folder is gone, so git worktree add fails after it made the branch.
  git(b.h, b.app, 'worktree', 'add', '--quiet', '-b', `${slug}-other`, worktreeOf(b, slug));
  rmSync(worktreeOf(b, slug), { recursive: true, force: true });

  const message = failed(await b.run(['go', slug, '--session', 'b-session']));

  assert.match(message, /already registered worktree/, message);
  assert.equal(git(b.h, b.app, 'branch', '--list', slug), '', 'the branch git made is left');
  stillMoved(ok(await b.run(['show', slug])));
});

/** Declares a worktree of `slug`'s branch on B at `folder`, with the branch at origin/main, behind the pushed commit. */
function ownWorktree(b: MemoryMachine, slug: string, folder: string): void {
  const repo = repoOf(b);
  repo.refs = { ...repo.refs, [`refs/heads/${slug}`]: repo.refs?.['refs/remotes/origin/main'] ?? assert.fail('no origin/main') };
  repo.worktrees = [...(repo.worktrees ?? []), { path: folder, branch: slug }];
  mkdirSync(folder, { recursive: true });
}

test('ledger go on B takes up the worktree B has of the task branch at a path of its own, fast-forwarded, and names that path', async (t) => {
  const slug = 'move-own-path';
  const { b, commit } = await movedToB(t, slug);
  const own = path.join(b.h, 'elsewhere', slug);
  ownWorktree(b, slug, own);

  const ran = await b.run(b.app, 'go', slug, '--session', 'b-session');

  assert.equal(ran.status, 0, `stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  assert.equal(headOf(own), commit);
  assert.equal(existsSync(worktreeOf(b, slug)), false, 'a second worktree was made');
  const { location } = parseLedger(await shown(b, slug));
  assert.equal(location.worktree, own);
  assert.equal(location.moved, undefined);
  assert.equal(location.claim?.session, 'b-session');
});

test('ledger go on B refuses the worktree B has of the task branch when another task on B names it, and changes nothing', async (t) => {
  const slug = 'move-held-path';
  const { b } = await movedToB(t, slug);
  const held = path.join(b.h, 'elsewhere', slug);
  ownWorktree(b, slug, held);
  ok(await b.run(held, 'task', 'new', '--here', 'move-holder'));

  const ran = await b.run(b.app, 'go', slug, '--session', 'b-session');

  assert.notEqual(ran.status, 0, ran.stdout);
  assert.match(ran.stderr, /move-holder/);
  assert.equal(existsSync(worktreeOf(b, slug)), false, 'a worktree was made');
  const location = await locationOf(b, slug);
  assert.notEqual(location.moved, undefined);
  assert.equal(location.claim?.session, 'a-session');
  assert.equal((await locationOf(b, 'move-holder')).worktree, held);
});
