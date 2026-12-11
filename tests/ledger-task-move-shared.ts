import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { type TestContext } from 'node:test';
import { fileStore } from '../tools/ledger/file-store.js';
import { parseLedger, type Location } from '../tools/ledger/format.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import { git } from './ledger-core-fixtures.js';
import { answerGh, hookContextHere, ledgerOkHere, machine, quietEnv, remote, runHere, setUpHere, type Machine } from './ledger-git-fixtures.js';

// Every test pushes its task branch to the one app origin of this file, so each uses a slug of its own.

export const worktreeOf = (m: Machine, slug: string): string => path.join(m.app, '.claude/worktrees', slug);

export const settingsOf = (m: Machine, settings: Record<string, string>): void => writeFileSync(path.join(m.h, '.claude/ledger-settings.json'), JSON.stringify(settings));

export const shown = async (m: Machine, slug: string): Promise<string> => ledgerOkHere(m, 'show', slug);

export const locationOf = async (m: Machine, slug: string): Promise<Location> => parseLedger(await shown(m, slug)).location;

/** The commit the app origin has for `branch`; '' when it has no such branch. */
export const remoteCommit = (m: Machine, branch: string): string => git(m.h, m.app, 'ls-remote', 'origin', `refs/heads/${branch}`).split('\t')[0] ?? '';

/** A T3 Code home whose environment id is `environment`, and the variables of a command that runs in thread `thread` there. */
export function inT3(m: Machine, thread: string, environment: string): NodeJS.ProcessEnv {
  const t3 = path.join(m.h, 't3');
  mkdirSync(path.join(t3, 'userdata'), { recursive: true });
  writeFileSync(path.join(t3, 'userdata/environment-id'), `${environment}\n`);
  return { ...quietEnv(m), T3CODE_HOME: t3, T3CODE_THREAD_ID: thread };
}

/** Commits `file` in the worktree of `slug` on `m`; gives the commit. */
export function commitWork(m: Machine, slug: string, file = 'fix.txt'): string {
  const worktree = worktreeOf(m, slug);
  writeFileSync(path.join(worktree, file), 'fixed\n');
  git(m.h, worktree, 'add', file);
  git(m.h, worktree, 'commit', '--quiet', '-m', `Add ${file}`);
  return git(m.h, worktree, 'rev-parse', 'HEAD');
}

/** Machine A, on file storage, which knows machine B by its host record, with `slug` started for session a-session and one commit on its branch. */
export async function startedOnA(t: TestContext, slug: string): Promise<{ a: Machine; commit: string }> {
  const a = machine(t, remote(t));
  settingsOf(a, { host: 'machine-a' });
  fileStore(ledgerPaths(a.h)).hosts.write({ host: 'machine-b', claims: [], repos: {}, writtenAt: new Date().toISOString() });
  await ledgerOkHere(a, 'task', 'new', slug, '--goal', 'Users cannot log in.');
  await ledgerOkHere(a, 'go', slug, '--session', 'a-session');
  return { a, commit: commitWork(a, slug) };
}

export type MovePick = { ok: boolean; pick: { host: string } | null; reason?: string; task?: { slug: string; key: string }; movedTo?: string };

export const movePick = async (m: Machine, slug: string): Promise<MovePick> => JSON.parse(await ledgerOkHere(m, 'dispatch', 'pick', slug, '--move', '--json')) as MovePick;

// ---------------------------------------------------------------------------------------------------- from A to B

/** Writes the host record of `m`, as a session start there does. */
const hostRecordOf = async (m: Machine): Promise<string> => hookContextHere(m, m.app, { ...quietEnv(m), LEDGER_TEST_NO_HOST_RECORD: '' });

/**
 * Machines A and B on git storage, each knowing the other by its host record; A started `slug` in T3 thread thread-a for
 * session a-session and committed on its branch; both synced since.
 */
export async function onAAndB(t: TestContext, slug: string): Promise<{ a: Machine; b: Machine; commit: string }> {
  const a = machine(t, remote(t));
  await setUpHere(a);
  settingsOf(a, { storage: 'git', host: 'machine-a' });
  await hostRecordOf(a);
  await ledgerOkHere(a, 'task', 'new', slug, '--goal', 'Users cannot log in.');
  assert.equal((await runHere(a, ['go', slug, '--session', 'a-session'], { env: inT3(a, 'thread-a', 'env-a') })).status, 0);
  const commit = commitWork(a, slug);
  await ledgerOkHere(a, 'store', 'sync');
  const b = machine(t, a.bare);
  answerGh(b.h, { visibility: 'PRIVATE', isEmpty: false });
  await setUpHere(b);
  settingsOf(b, { storage: 'git', host: 'machine-b' });
  await hostRecordOf(b);
  await ledgerOkHere(b, 'store', 'sync');
  await ledgerOkHere(a, 'store', 'sync');
  return { a, b, commit };
}

/** As onAAndB, and then A moved `slug` to B; both synced since. */
export async function movedToB(t: TestContext, slug: string): Promise<{ a: Machine; b: Machine; commit: string }> {
  const machines = await onAAndB(t, slug);
  const { a, b } = machines;
  await ledgerOkHere(a, 'task', 'move', slug, '--to', 'machine-b');
  await ledgerOkHere(a, 'store', 'sync');
  await ledgerOkHere(b, 'store', 'sync');
  return machines;
}
