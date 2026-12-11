import { copyFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { TestContext } from 'node:test';
import type { LedgerStore } from '../tools/ledger/store.js';
import type { FakeGit } from './fixtures/fake-git.js';
import { REPO } from './helpers.js';
import { fakeRepository, home, repoFixtures, runInProcessWith, useFakeGit, type InProcessOptions, type Ran, type RepoFixtures } from './ledger-core-fixtures.js';
import { memoryStore } from './memory-store.js';

/** A HOME whose ledgers are kept in a memory store, with the host labels of its settings and the ledger template, and whose git is the fake of its test. */
export type MemoryWorld = {
  h: string;
  /** For the test to seed and read. Each run opens the same memory anew, as each command opens its store. */
  store: LedgerStore;
  fake: FakeGit;
  /** fakeRepository() and fakeWorktreeTask() under `h`, each active record written to `store`. */
  repos: RepoFixtures;
  /** The ledger command line, run in this process in `cwd`. */
  run(cwd: string, ...args: string[]): Promise<Ran>;
  /** `run` with the clock, environment, stdin and terminals of `options`. */
  runWith(cwd: string, options: Omit<InProcessOptions, 'store'>, ...args: string[]): Promise<Ran>;
};

function memoryWorld(t: TestContext, h: string, sharedWith?: string): MemoryWorld {
  // As `ledger deploy` installs it: task new and go write each new ledger from it.
  copyFileSync(path.join(REPO, 'ledger.template.md'), path.join(h, '.claude/ledger.template.md'));
  const open = (): LedgerStore => memoryStore({ home: h, sharedWith, hostLabels: true });
  const store = open();
  const runWith: MemoryWorld['runWith'] = (cwd, options, ...args) => runInProcessWith(h, cwd, { ...options, store: open() }, ...args);
  return { h, store, fake: useFakeGit(t), repos: repoFixtures(t, h, { store }), run: (cwd, ...args) => runWith(cwd, {}, ...args), runWith };
}

/** A fresh HOME on a memory store of its own; its host is the label of this machine's host name, as for every fixture. */
export const memorySetup = (t: TestContext): MemoryWorld => memoryWorld(t, home(t));

/** A machine of memoryMachines: its "host" setting, and its main checkout of the repo app. */
export type MemoryMachine = MemoryWorld & { host: string; app: string };

/**
 * Two HOMEs on one memory store, as two machines on one store: `a` and `b`, with the "host" settings host-a and host-b
 * unless given. Each has a fake repo app under its HOME, with one origin, so one repo key.
 */
export function memoryMachines(t: TestContext, hosts: { a?: string; b?: string } = {}): { a: MemoryMachine; b: MemoryMachine; fake: FakeGit } {
  const first = home(t);
  const origin = path.join(first, 'remotes/app.git');
  const machine = (h: string, host: string, sharedWith?: string): MemoryMachine => {
    // Before the store opens, as it reads the host labels then.
    writeFileSync(path.join(h, '.claude/ledger-settings.json'), JSON.stringify({ host }));
    const world = memoryWorld(t, h, sharedWith);
    return { ...world, host, app: fakeRepository(world.fake, h, path.join(h, 'repos/app'), origin) };
  };
  const a = machine(first, hosts.a ?? 'host-a');
  const b = machine(home(t), hosts.b ?? 'host-b', first);
  return { a, b, fake: a.fake };
}
