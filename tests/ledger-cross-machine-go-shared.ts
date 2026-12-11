import assert from 'node:assert/strict';
import { appendFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { type TestContext } from 'node:test';
import type { LedgerStore } from '../tools/ledger/store.js';
import type { FakeGit } from './fixtures/fake-git.js';
import { fakeRepository, fakeServer, git, ok, repository, type Ran } from './ledger-core-fixtures.js';
import { machine, remote, runHere, type Machine } from './ledger-git-fixtures.js';
import { memoryMachines, type MemoryMachine } from './memory-fixtures.js';
import { memoryStore } from './memory-store.js';

// Machine A writes the tasks; machine B, whose checkout of the same repo sits at another path, works on them. Both are on
// one memory store, with the fake git, unless a test checks what real git does.

export type Machines = { a: MemoryMachine; b: MemoryMachine; fake: FakeGit };

export const worktreeOf = (m: { app: string }, slug: string): string => path.join(m.app, '.claude/worktrees', slug);

export const output = ({ stdout, stderr }: { stdout: string; stderr: string }): string => `stdout:\n${stdout}\nstderr:\n${stderr}`;

/** Writes the settings of `m`. */
export const settingsOf = (m: { h: string }, settings: Record<string, string>): void => writeFileSync(path.join(m.h, '.claude/ledger-settings.json'), JSON.stringify(settings));

/** A checkout of `m` at `main` whose origin is `url`, so its key is the same on each machine. */
export const checkoutAt = (m: { fake: FakeGit; h: string }, main: string, url: string): string => fakeRepository(m.fake, m.h, main, url);

/** The checkout hub of `m`, whose origin is one address on every machine. */
export const hubOf = (m: { fake: FakeGit; h: string }): string => checkoutAt(m, path.join(m.h, 'repos', 'hub'), 'https://github.com/me/hub.git');

/** The checkout `main` with no remote, so its key is the path of the checkout. */
export function withoutRemote(fake: FakeGit, main: string): string {
  const repo = fake.state.repos[main];
  delete repo.remotes;
  delete repo.originHead;
  delete repo.refs?.['refs/remotes/origin/main'];
  return main;
}

/** A checkout of `m` at `main` with no remote. */
export const localRepo = (m: MemoryMachine, main: string): string => withoutRemote(m.fake, fakeRepository(m.fake, m.h, main));

/**
 * Whether `text` names a path in A's home. The locations of the memory store, and the key of app, whose origin the
 * fixture keeps in A's home, do not count: on disk they are in the store and on the remote, not on A.
 */
export const namesHomeOf = (a: MemoryMachine, text: string): boolean => text.replace(/memory:\S+/g, '').replaceAll(path.join(a.h, 'remotes/app'), '').includes(a.h);

/** Removes the checkout `main`, from the fake and the disk, as B's disk does not hold a checkout of A's. */
export function gone(fake: FakeGit, main: string): void {
  delete fake.state.repos[main];
  rmSync(main, { recursive: true, force: true });
}

/** A run of `m` with the environment `env` added. */
export const runIn = (m: MemoryMachine, cwd: string, env: NodeJS.ProcessEnv, ...args: string[]): Promise<Ran> => m.runWith(cwd, { env }, ...args);

/** A session start of `m` in `cwd`, which writes its host record, as after `m` worked there. */
export async function workedIn(m: MemoryMachine, cwd: string, env: NodeJS.ProcessEnv = {}): Promise<void> {
  ok(await m.runWith(cwd, { env, input: JSON.stringify({ hook_event_name: 'SessionStart', cwd }) }, 'hook', 'session-start'));
}

/**
 * Machines A and B, the host settings of each unless given, after `onA` wrote A's tasks; A's checkout of app is then
 * gone. `onB` changes B before A writes, as B is set up before it syncs.
 */
export async function machines(t: TestContext, onA: (a: MemoryMachine, fake: FakeGit) => Promise<void>, onB: (b: MemoryMachine) => void = () => {}): Promise<Machines> {
  const all = memoryMachines(t);
  onB(all.b);
  await onA(all.a, all.fake);
  gone(all.fake, all.a.app);
  return all;
}

/** A with a backlog task `slug` of app, and B. */
export const backlogOnA = (t: TestContext, slug = 'fix-login'): Promise<Machines> =>
  machines(t, async (a) => void ok(await a.run(a.app, 'task', 'new', slug, '--goal', 'Users cannot log in.')));

/**
 * A with a backlog parent `epic` of hub and its backlog child `kid` of app, so the child's parent line and the parent's
 * child line hold A's paths; B, with checkouts of both unless `hubOnB` is false. A's checkout of hub is gone too.
 */
export async function crossRepoTreeOnA(t: TestContext, { hubOnB = true } = {}): Promise<Machines & { hubA: string; hubB: string }> {
  let hubA = '';
  let hubB = '';
  const all = await machines(
    t,
    async (a) => {
      hubA = hubOf(a);
      ok(await a.run(hubA, 'task', 'new', 'epic', '--goal', 'The parent.'));
      ok(await a.run(a.app, 'task', 'new', 'kid', '--goal', 'The child.'));
      ok(await a.run(a.app, 'tree', 'add', `epic@${hubA}`, 'kid'));
      assert.match(ok(await a.run(a.app, 'show', 'kid')), new RegExp(`parent: epic @ ${hubA}`), 'the fixture expects A to store its path in the parent line');
    },
    (b) => {
      if (hubOnB) hubB = hubOf(b);
    },
  );
  gone(all.fake, hubA);
  return { ...all, hubA, hubB };
}

// ------------------------------------------------------------------------------------------------ (b) a parent and child

export const childLine = (parent: string, slug: string): string => parent.split('\n').find((line) => line.startsWith(`- ${slug}`)) ?? assert.fail(`no line for ${slug}:\n${parent}`);

// -------------------------------------------------------------------------------------------- (e) no checkout of the repo

export const LIB_KEY = 'github.com/me/lib';

export const LIB_URL = 'https://github.com/me/lib.git';

/**
 * A with a backlog task lib-task of lib, whose origin is on GitHub, and B; A's checkout of lib is gone, and a clone of
 * LIB_URL gets lib as it was, so no test reaches GitHub.
 */
export async function libOnA(t: TestContext, taskOptions: string[] = [], more: (a: MemoryMachine, lib: string) => Promise<void> = async () => {}): Promise<Machines> {
  let lib = '';
  const all = await machines(t, async (a, fake) => {
    lib = checkoutAt(a, path.join(a.h, 'repos', 'lib'), LIB_URL);
    fakeServer(fake, LIB_URL);
    ok(await a.run(lib, 'task', 'new', 'lib-task', '--goal', 'In lib.', ...taskOptions));
    await more(a, lib);
  });
  gone(all.fake, lib);
  return all;
}

/** A machine with real git on one memory store with the machine `with`, or on one of its own. */
type OnGit = Machine & { store: () => LedgerStore };

/**
 * libOnA with real git, for a test of what git does as ledger go clones: A and B share a memory store, A's checkout of
 * lib is gone, and B's git sends LIB_URL to A's bare origin of lib, `origin`.
 */
export async function libOnAWithGit(t: TestContext): Promise<{ a: OnGit; b: OnGit; origin: string }> {
  const onStore = (m: Machine, sharedWith?: string): OnGit => ({ ...m, store: () => memoryStore({ home: m.h, sharedWith, hostLabels: true }) });
  const a = onStore(machine(t, remote(t)));
  const lib = repository(a.h, path.join(a.h, 'repos', 'lib'));
  const origin = path.join(a.h, 'remotes', 'lib.git');
  git(a.h, lib, 'remote', 'set-url', 'origin', LIB_URL);
  ok(await runHere(a, ['task', 'new', 'lib-task', '--goal', 'In lib.'], { cwd: lib, store: a.store() }));
  const b = onStore(machine(t, a.bare), a.h);
  rmSync(lib, { recursive: true, force: true });
  appendFileSync(path.join(b.h, '.gitconfig'), `[url "${origin}"]\n\tinsteadOf = ${LIB_URL}\n`);
  return { a, b, origin };
}
