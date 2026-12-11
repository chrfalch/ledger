import assert from 'node:assert/strict';
import { spawn as spawnAsync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { git, LEDGER_BIN, shortLimits, type Ran } from './ledger-core-fixtures.js';
import { gitRan, hookFile, quietEnv, until, type Machine } from './ledger-git-fixtures.js';

/** A sync conflict is the operator's to resolve: the message tells an agent to ask them, and keeps the git steps. */
export const ASKS_THE_OPERATOR = /An agent does not run these git steps: it asks the operator to run them in a terminal\./;

/** The pre-push hook is the tool's own, in the clone's own hooks folder, which the clone's core.hooksPath names. */
export function assertOwnHook(m: Machine): void {
  assert.match(readFileSync(hookFile(m), 'utf8'), /^#!\/usr\/bin\/env bash\n# Written by ledger/);
  assert.equal(lstatSync(hookFile(m)).mode & 0o777, 0o755);
  assert.equal(gitRan(m.h, m.clone, 'config', '--local', '--get-all', 'core.hooksPath').stdout, `${path.join(m.clone, '.git/hooks')}\n`);
}

/** The time limit of a hook in the tests of a pull or git that hangs; ledger in use gives a hook 5 s. */
export const HOOK_MS = 2000;

/** The pull's share of HOOK_MS, as ledger in use keeps 1 s of its 5 s for after the pull. */
export const PULL_MS = HOOK_MS * 0.8;

/** The environment of a command in the tests of a busy lock, which gives up its wait for a lock sooner than the 5 s of ledger in use. */
export const shortLockWait = (m: Machine): NodeJS.ProcessEnv => ({ ...quietEnv(m), ...shortLimits({ lockWaitMs: 500 }) });

/** Elapsed milliseconds of `work`. */
export function timed<T>(work: () => T): [T, number] {
  const start = Date.now();
  const result = work();
  return [result, Date.now() - start];
}

/** A ledger command started without waiting for it, so a test can run another one while it works. */
export function started(m: Machine, args: string[], env = quietEnv(m)): Promise<Ran> {
  return new Promise((resolve, reject) => {
    const child = spawnAsync(LEDGER_BIN, args, { cwd: m.app, env });
    let [stdout, stderr] = ['', ''];
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

/** A hook of the bare remote, such as pre-receive, as a shell script. */
export function remoteHook(bare: string, name: string, lines: string[]): void {
  const file = path.join(bare, 'hooks', name);
  writeFileSync(file, ['#!/bin/sh', ...lines, ''].join('\n'));
  chmodSync(file, 0o755);
}

/** A second bare repository that a push must never reach. */
export function elsewhere(m: Machine): string {
  const evil = path.join(m.h, 'elsewhere.git');
  git(m.h, m.h, 'init', '--quiet', '--bare', '-b', 'main', evil);
  return evil;
}

// ------------------------------------------------------------------------------------------------------- locks and status

/**
 * A process that takes the lock of `<target>-<round>` once per round, each round at the same moment as the others. Once
 * started, it adds a byte to `<target>.ready`, and its first round starts at the time `<target>.start` names. It prints
 * how often it found another process inside the lock with it, or its lock moved or taken while it held it.
 */
export const LOCK_CONTENDER = `
import { register } from 'tsx/esm/api';
register();
const { appendFileSync, mkdirSync, readFileSync, rmdirSync } = await import('node:fs');
const { withLock } = await import(process.env.LOCK_MODULE);
const { sleep } = await import(process.env.WAIT_MODULE);
const [target, rounds, roundMs] = [process.env.TARGET, Number(process.env.ROUNDS), Number(process.env.ROUND_MS)];
appendFileSync(target + '.ready', '.');
const startTime = () => {
  try {
    return Number(readFileSync(target + '.start', 'utf8'));
  } catch {
    return undefined;
  }
};
let start;
for (const giveUp = Date.now() + 90000; (start = startTime()) === undefined; sleep(5)) if (Date.now() > giveUp) throw new Error('no start time');
const holder = (lock) => {
  try {
    return JSON.parse(readFileSync(lock, 'utf8')).pid;
  } catch {
    return undefined;
  }
};
let wrong = 0;
for (let round = 0; round < rounds; round++) {
  while (Date.now() < start + round * roundMs) sleep(1);
  const name = target + '-' + round;
  withLock(name, () => {
    try {
      mkdirSync(name + '.inside');
    } catch {
      wrong++;
      return;
    }
    for (let ms = 0; ms < 20; ms++) {
      if (holder(name + '.lock') !== process.pid) wrong++;
      sleep(1);
    }
    rmdirSync(name + '.inside');
  }, { waitMs: 20000 });
}
process.stdout.write(String(wrong));
`;

/** Once each of the `count` contenders on `target` is ready, starts their first round a moment later, all at once. */
export async function startContenders(target: string, count: number): Promise<void> {
  await until(() => existsSync(`${target}.ready`) && readFileSync(`${target}.ready`, 'utf8').length === count, 'every contender is ready', 60_000);
  // Renamed into place, so no contender reads half a time.
  writeFileSync(`${target}.start-next`, String(Date.now() + 200));
  renameSync(`${target}.start-next`, `${target}.start`);
}

export const holderOf = (pid: number, ageMs: number): string => JSON.stringify({ pid, since: new Date(Date.now() - ageMs).toISOString() });
