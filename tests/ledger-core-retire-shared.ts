import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { type TestContext } from 'node:test';
import { git, home, LEDGER_BIN, runInProcess, readLedgerFile, repository, storeFolder, worktreeTask, type Ran } from './ledger-core-fixtures.js';
import { shellWord } from '../tools/ledger/write.js';

/** A HOME with the repo ~/repos/app, whose untracked .claude/ folders git ignores, as a real repo's .gitignore does. */
export function setup(t: TestContext) {
  const h = home(t);
  const app = repository(h, path.join(h, 'repos/app'));
  writeFileSync(path.join(app, '.git/info/exclude'), '.claude/\n');
  return { h, app };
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
export function commitIn(h: string, worktree: string, name = 'work.txt'): string {
  writeFileSync(path.join(worktree, name), 'work\n');
  git(h, worktree, 'add', name);
  git(h, worktree, 'commit', '--quiet', '-m', `add ${name}`);
  return git(h, worktree, 'rev-parse', 'HEAD');
}

/** A worktree with evidence whose first retire archives it and then fails, because git refuses to remove a locked worktree. */
export async function retiredOnceLocked(t: TestContext) {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  const worktree = worktreeOf(app, 'fix-login');
  const evidence = path.join(worktree, '.claude/evidence');
  mkdirSync(evidence, { recursive: true });
  writeFileSync(path.join(evidence, 'red.txt'), 'failing\n');
  git(h, app, 'worktree', 'lock', worktree);
  failed(await runInProcess(h, app, 'task', 'retire', 'fix-login'), new RegExp(`^Could not remove the worktree [^]*run ${retireCommand} again once git can remove the worktree\\.$`, 'm'));
  assert.ok(existsSync(worktree));
  git(h, app, 'worktree', 'unlock', worktree);
  return { h, app, worktree, evidence };
}

export const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const retireCommand = `${escapeRegExp(shellWord(LEDGER_BIN))} task retire`;
