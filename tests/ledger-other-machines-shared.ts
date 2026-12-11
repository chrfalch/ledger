import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { type TestContext } from 'node:test';
import { ledgerText, ok, readLedgerFile, writeLedgerFile, type Fields } from './ledger-core-fixtures.js';
import { answerGh, APP, gitRan, ledgerOkHere, machine, remote, runHere, URL, type Machine } from './ledger-git-fixtures.js';
import { memoryMachines } from './memory-fixtures.js';

/** The .gitignore that `ledger store sync init` wrote before active records existed. */
export const GITIGNORE_BEFORE_ACTIVE = [
  '# Written by ledger store sync init. Only the ledgers and these setup files are pushed.',
  '*',
  '!/.ledger-data',
  '!/.gitignore',
  '!/backlog/',
  '!/backlog/*/',
  '!/backlog/*/*.md',
  '!/archive/',
  '!/archive/*/',
  '!/archive/*/*.md',
  '',
].join('\n');

export type Listed = { slug: string; status: string; place?: string; host?: string };

export const SLUG = 'fix-login';

/** The clone path of the active record of the task `slug` of the repo app. */
export const recordOf = (slug = SLUG): string => `active/${APP}/${slug}.json`;

export const writeSettings = (m: Machine, fields: object): void => writeFileSync(path.join(m.h, '.claude/ledger-settings.json'), JSON.stringify(fields));

/** `ledger store sync init`, then git storage on a machine named `host`. */
export async function setUpAs(m: Machine, host: string): Promise<void> {
  ok(await runHere(m, ['store', 'sync', 'init', URL]));
  writeSettings(m, { storage: 'git', host });
}

/** A backlog task that `ledger go` started: the file of its active record in the clone. */
export async function startTask(m: Machine, slug = SLUG): Promise<string> {
  await ledgerOkHere(m, 'task', 'new', slug, '--goal', 'Users cannot log in.');
  await ledgerOkHere(m, 'go', slug);
  const record = path.join(m.clone, recordOf(slug));
  assert.ok(existsSync(record), `ledger go made no active record at ${record}`);
  return record;
}

/** Changes the ledger of the record `file` by hand, as Markdown, and keeps it a record. */
export const editRecord = (file: string, change: (markdown: string) => string): void => writeLedgerFile(file, change(readLedgerFile(file)));

export const headText = (m: Machine, file: string): string => gitRan(m.h, m.clone, 'show', `HEAD:${file}`).stdout;

export const inHead = (m: Machine, file: string): boolean => gitRan(m.h, m.clone, 'cat-file', '-e', `HEAD:${file}`).status === 0;

export const listed = async (m: Machine, ...args: string[]): Promise<Listed[]> => (JSON.parse(await ledgerOkHere(m, 'list', ...args, '--json')) as { tasks: Listed[] }).tasks;

export const linesWith = (text: string, needle: string): string[] => text.split('\n').filter((line) => line.includes(needle));

/** The task's worktree of a machine. */
export const worktreeOf = (m: Machine, slug = SLUG): string => path.join(m.app, '.claude/worktrees', slug);

/** Machine A, named host-a, with a started task it pushed; machine B, named host-b, synced after it. `shown` is the ledger as A prints it. */
export async function twoMachines(t: TestContext) {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpAs(a, 'host-a');
  const record = await startTask(a);
  await ledgerOkHere(a, 'store', 'sync');
  const b = machine(t, bare);
  answerGh(b.h, { visibility: 'PRIVATE', isEmpty: false });
  await setUpAs(b, 'host-b');
  await ledgerOkHere(b, 'store', 'sync');
  return { bare, a, b, record, shown: await ledgerOkHere(a, 'show', SLUG) };
}

/** twoMachines on one memory store and the fake git, for a test of what B may do with A's task rather than of git storage. */
export async function twoMachinesInMemory(t: TestContext) {
  const { a, b } = memoryMachines(t);
  ok(await a.run(a.app, 'task', 'new', SLUG, '--goal', 'Users cannot log in.'));
  ok(await a.run(a.app, 'go', SLUG));
  return { a, b };
}

/** Edits the record of A's task by hand on A, then pushes it, and pulls it to B. */
export async function changeOnA({ a, b, record }: Awaited<ReturnType<typeof twoMachines>>, change: (markdown: string) => string): Promise<void> {
  editRecord(record, change);
  await ledgerOkHere(a, 'store', 'sync');
  await ledgerOkHere(b, 'store', 'sync');
}

/** Writes a backlog ledger as Markdown from before task records, which the store still reads, to the clone of `m`. */
export function writeBacklogMarkdown(m: Machine, slug: string, fields: Omit<Fields, 'slug'>): void {
  const file = path.join(m.clone, 'backlog', APP, `${slug}.md`);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, ledgerText({ slug, ...fields }));
}

// ----------------------------------------------------------------------------------------------------------- repo keys

export const writeAliases = (m: Machine, aliases: Record<string, string>): void => writeFileSync(path.join(m.h, '.claude/ledger-aliases-git.json'), JSON.stringify(aliases));

/** Puts a git first on PATH that runs `script` for a call whose arguments match the shell pattern `pattern`, and the real git for any other. */
export function stubGit(m: Machine, pattern: string, script: string): void {
  const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  writeFileSync(path.join(m.h, 'stub-bin/git'), `#!/bin/sh\ncase "$*" in ${pattern}) ${script} ;; esac\nexec ${JSON.stringify(realGit)} "$@"\n`, { mode: 0o755 });
}

export const unstubGit = (m: Machine): void => rmSync(path.join(m.h, 'stub-bin/git'), { force: true });
