import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { type TestContext } from 'node:test';
import { fakeCheckoutAt, fakeCommit, fakeRepository, fakeWorktreeTask, git, home, LEDGER_BIN, readLedgerFile, repository, runInProcess, storeFolder, useFakeGit, worktreeTask, type Fields, type Ran } from './ledger-core-fixtures.js';
import { run } from '../tools/ledger/git.js';
import { shellWord } from '../tools/ledger/write.js';

type TaskFields = Omit<Fields, 'worktree' | 'branch' | 'base'>;

/**
 * A HOME with the repo ~/repos/app, whose untracked .claude/ folders git ignores, as a real repo's .gitignore does,
 * declared to the fake git of `t`. `addRepo` and `addTask` are repository() and worktreeTask() there, and `commit` is
 * commitIn(). realSetup() makes the same with real git.
 */
export function setup(t: TestContext) {
  const h = home(t);
  const fake = useFakeGit(t);
  const app = fakeRepository(fake, h, path.join(h, 'repos/app'));
  writeFileSync(path.join(app, '.git/info/exclude'), '.claude/\n');
  return {
    h,
    app,
    fake,
    addRepo: (main: string) => fakeRepository(fake, h, main),
    addTask: (fields: TaskFields, main = app) => fakeWorktreeTask(fake, h, main, fields),
    commit: (worktree: string, name = 'work.txt') => fakeCommit(fake, worktree, `add ${name}`),
    /** Declares the `git status --porcelain --ignored` lines of `worktree`, in git's order: changes, untracked, then ignored. */
    status: (worktree: string, ...lines: string[]) => {
      fakeCheckoutAt(fake, worktree).checkout.status = lines;
    },
    /** As `git checkout --detach` in `worktree`: HEAD stays at its commit, and no branch is checked out. */
    detach: (worktree: string) => {
      const { repo, checkout } = fakeCheckoutAt(fake, worktree);
      checkout.head = repo.refs?.[`refs/heads/${checkout.branch}`] ?? assert.fail(`no branch is checked out in ${worktree}`);
      delete checkout.branch;
    },
  };
}

/** setup() made by real git, for a test of what git itself does, or of a process that runs git. */
export function realSetup(t: TestContext) {
  const h = home(t);
  const app = repository(h, path.join(h, 'repos/app'));
  writeFileSync(path.join(app, '.git/info/exclude'), '.claude/\n');
  return {
    h,
    app,
    addRepo: (main: string) => repository(h, main),
    addTask: (fields: TaskFields, main = app) => worktreeTask(h, main, fields),
    commit: (worktree: string, name?: string) => commitIn(h, worktree, name),
  };
}

export const read = readLedgerFile;

export const worktreeOf = (main: string, slug: string): string => path.join(main, '.claude/worktrees', slug);

export const archiveFolder = (h: string, main: string): string => storeFolder(h, 'ledger-archive', main);

export const archiveList = (h: string, main: string): string[] => (existsSync(archiveFolder(h, main)) ? readdirSync(archiveFolder(h, main)).sort() : []);

export function today(): string {
  const date = new Date();
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((part) => String(part).padStart(2, '0')).join('-');
}

/** Replaces the `gh` on PATH with a shell script. */
export function stubGh(h: string, script: string): void {
  const file = path.join(h, 'stub-bin/gh');
  writeFileSync(file, `#!/bin/sh\n${script}\n`);
  chmodSync(file, 0o755);
}

export const noPr = (h: string): void => stubGh(h, "echo '[]'");

export function failed(ran: Ran, pattern: RegExp, status = 1): void {
  assert.equal(ran.status, status, `exit ${status} expected; stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  assert.match(ran.stderr, pattern);
}

/** A refusal only a person can lift exits 6, so an agent asks the operator rather than adding --force. */
export const needsOperator = (ran: Ran, pattern: RegExp): void => failed(ran, pattern, 6);

/** A commit on the worktree's branch, so it is one commit ahead of origin/main. */
function commitIn(h: string, worktree: string, name = 'work.txt'): string {
  writeFileSync(path.join(worktree, name), 'work\n');
  git(h, worktree, 'add', name);
  git(h, worktree, 'commit', '--quiet', '-m', `add ${name}`);
  return git(h, worktree, 'rev-parse', 'HEAD');
}

/** Locks or unlocks `worktree` of the repo at `main`, in the git the ledger runs: a locked worktree git refuses to remove. */
export function lockWorktree(main: string, worktree: string, locked = true): void {
  const ran = run(main, ['worktree', locked ? 'lock' : 'unlock', worktree]);
  assert.ok(ran.ok, ran.stderr);
}

/** A worktree with evidence whose first retire archives it and then fails, because git refuses to remove a locked worktree. */
export async function retiredOnceLocked(t: TestContext) {
  const { h, app, addTask } = setup(t);
  addTask({ slug: 'fix-login' });
  const worktree = worktreeOf(app, 'fix-login');
  const evidence = path.join(worktree, '.claude/evidence');
  mkdirSync(evidence, { recursive: true });
  writeFileSync(path.join(evidence, 'red.txt'), 'failing\n');
  lockWorktree(app, worktree);
  failed(await runInProcess(h, app, 'task', 'retire', 'fix-login'), new RegExp(`^Could not remove the worktree [^]*run ${retireCommand} again once git can remove the worktree\\.$`, 'm'));
  assert.ok(existsSync(worktree));
  lockWorktree(app, worktree, false);
  return { h, app, worktree, evidence };
}

export const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const retireCommand = `${escapeRegExp(shellWord(LEDGER_BIN))} task retire`;
