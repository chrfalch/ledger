import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { type TestContext } from 'node:test';
import { fileStore } from '../tools/ledger/file-store.js';
import { parseLedger, type Location } from '../tools/ledger/format.js';
import { commitOf } from '../tools/ledger/git.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import type { LedgerStore } from '../tools/ledger/store.js';
import type { FakeGit, FakeRepo, FakeServer } from './fixtures/fake-git.js';
import { fakeServer, git, ok, repoKeyOf, type Ran } from './ledger-core-fixtures.js';
import { answerGh, hookContextHere, ledgerOkHere, machine, quietEnv, remote, runHere, setUpHere, type Machine } from './ledger-git-fixtures.js';
import { memoryMachines, type MemoryMachine } from './memory-fixtures.js';
import { memoryStore } from './memory-store.js';

// A and B share one memory store and the fake git, whose origin of app is one server, so a branch A pushes is the one B
// fetches. A test of what git itself does runs real git on the app instead, with the store in memory or, for a test of
// git storage, on git; each of those pushes its task branch to the one app origin of this file, so each uses a slug of
// its own.

export const worktreeOf = (m: { app: string }, slug: string): string => path.join(m.app, '.claude/worktrees', slug);

export const settingsOf = (m: { h: string }, settings: Record<string, string>): void => writeFileSync(path.join(m.h, '.claude/ledger-settings.json'), JSON.stringify(settings));

/** A T3 Code home whose environment id is `environment`, and the variables a command adds when it runs in thread `thread` there. */
export function inT3(m: { h: string }, thread: string, environment: string): NodeJS.ProcessEnv {
  const t3 = path.join(m.h, 't3');
  mkdirSync(path.join(t3, 'userdata'), { recursive: true });
  writeFileSync(path.join(t3, 'userdata/environment-id'), `${environment}\n`);
  return { T3CODE_HOME: t3, T3CODE_THREAD_ID: thread };
}

export type MovePick = { ok: boolean; pick: { host: string } | null; reason?: string; task?: { slug: string; key: string }; movedTo?: string };

/** A host record of `host` with nothing in it, and `xcode` as its Xcode list when given. */
export const hostRecord = (host: string, xcode?: string[]) => ({ host, claims: [], repos: {}, writtenAt: new Date().toISOString(), ...(xcode === undefined ? {} : { xcode }) });

// ------------------------------------------------------------------------------------------------ on the memory store

export const shown = async (m: MemoryMachine, slug: string): Promise<string> => ok(await m.run(m.app, 'show', slug));

export const locationOf = async (m: MemoryMachine, slug: string): Promise<Location> => parseLedger(await shown(m, slug)).location;

export const movePick = async (m: MemoryMachine, slug: string): Promise<MovePick> => JSON.parse(ok(await m.run(m.app, 'dispatch', 'pick', slug, '--move', '--json'))) as MovePick;

/** The fake repo of the checkout app of `m`. */
export const repoOf = (m: MemoryMachine): FakeRepo => m.fake.state.repos[m.app];

/** The server that is the origin of app on both machines. */
export function originOf(m: MemoryMachine): FakeServer {
  const url = repoOf(m).remotes?.origin?.url ?? assert.fail(`${m.app} has no origin`);
  return m.fake.state.servers?.[url] ?? assert.fail(`no server at ${url}`);
}

/** The commit the app origin has for `branch`; '' when it has no such branch. */
export const remoteCommit = (m: MemoryMachine, branch: string): string => originOf(m).branches[branch] ?? '';

/** The commit `folder` has checked out, as git gives it. */
export const headOf = (folder: string): string | undefined => commitOf(folder, 'HEAD');

let commits = 0;

/** A commit, on the commit `parent` of the repo `repo`, that adds `file`; gives its hash. */
export function addCommit(repo: FakeRepo, parent: string, file: string): string {
  const sha = createHash('sha1').update(`${commits++} ${file} ${parent}`).digest('hex');
  const before = repo.commits?.[parent] ?? assert.fail(`no commit ${parent}`);
  repo.commits = { ...repo.commits, [sha]: { subject: `Add ${file}`, date: '2026-11-02', parent, files: [...(before.files ?? []), file] } };
  return sha;
}

/** Commits `file` on the branch the worktree of `slug` on `m` has checked out; gives the commit. */
export function commitWork(m: MemoryMachine, slug: string, file = 'fix.txt'): string {
  const repo = repoOf(m);
  const { branch } = repo.worktrees?.find(({ path: at }) => at === worktreeOf(m, slug)) ?? assert.fail(`no worktree of ${slug} on ${m.host}`);
  assert.ok(branch !== undefined, `the worktree of ${slug} has no branch`);
  const ref = `refs/heads/${branch}`;
  const sha = addCommit(repo, repo.refs?.[ref] ?? assert.fail(`no branch ${branch}`), file);
  repo.refs = { ...repo.refs, [ref]: sha };
  return sha;
}

/** Writes the host record of `m`, as a session start there does. */
const hostRecordOf = async (m: MemoryMachine): Promise<void> => void ok(await m.runWith(m.app, { input: JSON.stringify({ hook_event_name: 'SessionStart', cwd: m.app }) }, 'hook', 'session-start'));

export type OnMemory = { a: MemoryMachine; b: MemoryMachine; fake: FakeGit; key: string; commit: string };

/** Machines machine-a and machine-b on one memory store, with one origin server of app. */
function twoHosts(t: TestContext) {
  const all = memoryMachines(t, { a: 'machine-a', b: 'machine-b' });
  fakeServer(all.fake, repoOf(all.a).remotes?.origin?.url ?? assert.fail('app has no origin'));
  return all;
}

/** Machine A, which knows machine B by its host record, with `slug` started for session a-session and one commit on its branch. */
export async function startedOnA(t: TestContext, slug: string): Promise<OnMemory> {
  const { a, b, fake } = twoHosts(t);
  a.store.hosts.write(hostRecord('machine-b'));
  ok(await a.run(a.app, 'task', 'new', slug, '--goal', 'Users cannot log in.'));
  ok(await a.run(a.app, 'go', slug, '--session', 'a-session'));
  return { a, b, fake, key: repoKeyOf(a.app), commit: commitWork(a, slug) };
}

/** Machines A and B, each knowing the other by its host record; A started `slug` in T3 thread thread-a for session a-session and committed on its branch. */
export async function onAAndB(t: TestContext, slug: string): Promise<OnMemory> {
  const { a, b, fake } = twoHosts(t);
  await hostRecordOf(a);
  ok(await a.run(a.app, 'task', 'new', slug, '--goal', 'Users cannot log in.'));
  ok(await a.runWith(a.app, { env: inT3(a, 'thread-a', 'env-a') }, 'go', slug, '--session', 'a-session'));
  const commit = commitWork(a, slug);
  await hostRecordOf(b);
  return { a, b, fake, key: repoKeyOf(a.app), commit };
}

/** As onAAndB, and then A moved `slug` to B. */
export async function movedToB(t: TestContext, slug: string): Promise<OnMemory> {
  const machines = await onAAndB(t, slug);
  ok(await machines.a.run(machines.a.app, 'task', 'move', slug, '--to', 'machine-b'));
  return machines;
}

// ---------------------------------------------------------------------------------------------------- with real git

/** The commit the app origin has for `branch`; '' when it has no such branch. */
export const remoteCommitWithGit = (m: Machine, branch: string): string => git(m.h, m.app, 'ls-remote', 'origin', `refs/heads/${branch}`).split('\t')[0] ?? '';

/** Commits `file` in the worktree of `slug` on `m` with real git; gives the commit. */
export function commitWorkWithGit(m: Machine, slug: string, file = 'fix.txt'): string {
  const worktree = worktreeOf(m, slug);
  writeFileSync(path.join(worktree, file), 'fixed\n');
  git(m.h, worktree, 'add', file);
  git(m.h, worktree, 'commit', '--quiet', '-m', `Add ${file}`);
  return git(m.h, worktree, 'rev-parse', 'HEAD');
}

/** Machine A with real git, on file storage, which knows machine B by its host record, with `slug` started for session a-session and one commit on its branch. */
export async function startedOnAWithGit(t: TestContext, slug: string): Promise<{ a: Machine; commit: string }> {
  const a = machine(t, remote(t));
  settingsOf(a, { host: 'machine-a' });
  fileStore(ledgerPaths(a.h)).hosts.write(hostRecord('machine-b'));
  await ledgerOkHere(a, 'task', 'new', slug, '--goal', 'Users cannot log in.');
  await ledgerOkHere(a, 'go', slug, '--session', 'a-session');
  return { a, commit: commitWorkWithGit(a, slug) };
}

/** A machine with real git on the app, whose store is one memory store with A's. */
export type WithGit = Machine & { store: () => LedgerStore; run: (args: string[], env?: NodeJS.ProcessEnv) => Promise<Ran> };

/** As movedToB, with real git on the app of each machine: A pushes the task branch to the one app origin, and B fetches it from there. */
export async function movedToBWithGit(t: TestContext, slug: string): Promise<{ a: WithGit; b: WithGit; commit: string }> {
  const withGit = (m: Machine, host: string, sharedWith?: string): WithGit => {
    settingsOf(m, { host });
    const store = (): LedgerStore => memoryStore({ home: m.h, sharedWith, hostLabels: true });
    return { ...m, store, run: (args, env = {}) => runHere(m, args, { store: store(), env: { ...quietEnv(m), ...env } }) };
  };
  const a = withGit(machine(t, remote(t)), 'machine-a');
  const b = withGit(machine(t, a.bare), 'machine-b', a.h);
  a.store().hosts.write(hostRecord('machine-b'));
  ok(await a.run(['task', 'new', slug, '--goal', 'Users cannot log in.']));
  ok(await a.run(['go', slug, '--session', 'a-session']));
  const commit = commitWorkWithGit(a, slug);
  ok(await a.run(['task', 'move', slug, '--to', 'machine-b']));
  return { a, b, commit };
}

/**
 * Machines A and B on git storage, each knowing the other by its host record; A started `slug` in T3 thread thread-a for
 * session a-session and committed on its branch; both synced since. For a test of how git storage carries a move.
 */
export async function onAAndBOnGitStorage(t: TestContext, slug: string): Promise<{ a: Machine; b: Machine; commit: string }> {
  const hostRecordWithGit = (m: Machine): Promise<string> => hookContextHere(m, m.app, { ...quietEnv(m), LEDGER_TEST_NO_HOST_RECORD: '' });
  const a = machine(t, remote(t));
  await setUpHere(a);
  settingsOf(a, { storage: 'git', host: 'machine-a' });
  await hostRecordWithGit(a);
  await ledgerOkHere(a, 'task', 'new', slug, '--goal', 'Users cannot log in.');
  assert.equal((await runHere(a, ['go', slug, '--session', 'a-session'], { env: { ...quietEnv(a), ...inT3(a, 'thread-a', 'env-a') } })).status, 0);
  const commit = commitWorkWithGit(a, slug);
  await ledgerOkHere(a, 'store', 'sync');
  const b = machine(t, a.bare);
  answerGh(b.h, { visibility: 'PRIVATE', isEmpty: false });
  await setUpHere(b);
  settingsOf(b, { storage: 'git', host: 'machine-b' });
  await hostRecordWithGit(b);
  await ledgerOkHere(b, 'store', 'sync');
  await ledgerOkHere(a, 'store', 'sync');
  return { a, b, commit };
}
