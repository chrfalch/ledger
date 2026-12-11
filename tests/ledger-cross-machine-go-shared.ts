import assert from 'node:assert/strict';
import { appendFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { type TestContext } from 'node:test';
import { git, ok, repository } from './ledger-core-fixtures.js';
import { answerGh, ledgerOkHere, machine, remote, runHere, setUpHere, type Machine } from './ledger-git-fixtures.js';

// Machine A writes the tasks and pushes them; machine B, whose checkout of the same repo sits at another path, works on them.

export const worktreeOf = (m: Machine, slug: string): string => path.join(m.app, '.claude/worktrees', slug);

export const output = ({ stdout, stderr }: { stdout: string; stderr: string }): string => `stdout:\n${stdout}\nstderr:\n${stderr}`;

/** The repo app of `m` with no remote, so its store key is the path of its checkout. */
export const withoutRemote = (m: Machine): void => {
  git(m.h, m.app, 'remote', 'remove', 'origin');
};

/** Writes the settings of `m`, which keep git storage. */
export const settingsOf = (m: Machine, settings: Record<string, string>): void =>
  writeFileSync(path.join(m.h, '.claude/ledger-settings.json'), JSON.stringify({ storage: 'git', ...settings }));

/** A repo of `m` at `main` with no remote. */
export function localRepo(m: Machine, main: string): string {
  repository(m.h, main);
  git(m.h, main, 'remote', 'remove', 'origin');
  return main;
}

/** Machine B, set up after A pushed; A's checkout is then removed, as B's disk does not hold it. */
export async function machineB(t: TestContext, a: Machine, prepare: (b: Machine) => void = () => {}): Promise<Machine> {
  await ledgerOkHere(a, 'store', 'sync');
  const b = machine(t, a.bare);
  prepare(b);
  answerGh(b.h, { visibility: 'PRIVATE', isEmpty: false });
  await setUpHere(b);
  rmSync(a.app, { recursive: true, force: true });
  return b;
}

export async function machineA(t: TestContext, prepare: (a: Machine) => void = () => {}): Promise<Machine> {
  const a = machine(t, remote(t));
  prepare(a);
  await setUpHere(a);
  return a;
}

/** A with a backlog task `slug` of app, and B synced after it. */
export async function backlogOnA(t: TestContext, slug = 'fix-login'): Promise<{ a: Machine; b: Machine }> {
  const a = await machineA(t);
  await ledgerOkHere(a, 'task', 'new', slug, '--goal', 'Users cannot log in.');
  const b = await machineB(t, a);
  return { a, b };
}

/** The checkout hub of `m`, whose origin is one address on every machine, so its key is the same on each. */
export function hubOf(m: Machine): string {
  const hub = repository(m.h, path.join(m.h, 'repos', 'hub'));
  git(m.h, hub, 'remote', 'set-url', 'origin', 'https://github.com/me/hub.git');
  return hub;
}

/**
 * A with a backlog parent `epic` of hub and its backlog child `kid` of app, so the child's parent line and the parent's
 * child line hold A's paths; B, with checkouts of both, synced after it.
 */
export async function crossRepoTreeOnA(t: TestContext, { hubOnB = true } = {}): Promise<{ a: Machine; b: Machine; hubA: string; hubB: string }> {
  const a = await machineA(t);
  const hubA = hubOf(a);
  ok(await runHere(a, ['task', 'new', 'epic', '--goal', 'The parent.'], { cwd: hubA }));
  await ledgerOkHere(a, 'task', 'new', 'kid', '--goal', 'The child.');
  await ledgerOkHere(a, 'tree', 'add', `epic@${hubA}`, 'kid');
  assert.match(await ledgerOkHere(a, 'show', 'kid'), new RegExp(`parent: epic @ ${hubA}`), 'the fixture expects A to store its path in the parent line');
  let hubB = '';
  const b = await machineB(t, a, (m) => {
    if (hubOnB) hubB = hubOf(m);
  });
  rmSync(hubA, { recursive: true, force: true });
  return { a, b, hubA, hubB };
}

// ------------------------------------------------------------------------------------ (b) a parent and child written on A

export const childLine = (parent: string, slug: string): string => parent.split('\n').find((line) => line.startsWith(`- ${slug}`)) ?? assert.fail(`no line for ${slug}:\n${parent}`);

// -------------------------------------------------------------------------------------------- (e) no checkout of the repo

/**
 * A with a backlog task lib-task of lib, whose origin is on GitHub, and B synced after it; A's checkout of lib is gone, its
 * bare origin `origin` stays. B's git sends https://github.com/me/lib.git to that origin, so no test reaches GitHub.
 */
export async function libOnA(t: TestContext, taskOptions: string[] = [], more: (a: Machine, lib: string) => Promise<void> = async () => {}): Promise<{ a: Machine; b: Machine; origin: string }> {
  const a = await machineA(t);
  const lib = repository(a.h, path.join(a.h, 'repos', 'lib'));
  const origin = path.join(a.h, 'remotes', 'lib.git');
  git(a.h, lib, 'remote', 'set-url', 'origin', 'https://github.com/me/lib.git');
  ok(await runHere(a, ['task', 'new', 'lib-task', '--goal', 'In lib.', ...taskOptions], { cwd: lib }));
  await more(a, lib);
  const b = await machineB(t, a);
  rmSync(lib, { recursive: true, force: true });
  appendFileSync(path.join(b.h, '.gitconfig'), `[url "${origin}"]\n\tinsteadOf = https://github.com/me/lib.git\n`);
  return { a, b, origin };
}

export const LIB_KEY = 'github.com/me/lib';

// ------------------------------------------------------------------------------------- (f) which repo a stored path names

/** The checkout of `m` at `main`, whose origin is `url`, so its key is the same on each machine. */
export function checkoutAt(m: Machine, main: string, url: string): string {
  repository(m.h, main);
  git(m.h, main, 'remote', 'set-url', 'origin', url);
  return main;
}

export const LIB_URL = 'https://github.com/me/lib.git';
