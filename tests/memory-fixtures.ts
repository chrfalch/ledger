import { copyFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { openStore } from '../tools/ledger/open-store.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import type { Storage } from '../tools/ledger/settings.js';
import type { LedgerStore } from '../tools/ledger/store.js';
import type { FakeGit } from './fixtures/fake-git.js';
import { REPO, snapshot } from './helpers.js';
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

/**
 * A row of a store matrix: a "storage" setting, or the memory store, which takes the place of git storage where a test
 * checks ledger logic rather than the clone.
 */
export type MatrixStorage = Storage | 'memory';

/** The store of the HOME `h` in `storage`, as a command opens it; each memory store of `h` reads what another wrote. */
export const matrixStore = (h: string, storage: MatrixStorage): LedgerStore =>
  storage === 'memory' ? memoryStore({ home: h, hostLabels: true }) : openStore(ledgerPaths(h), storage, { backgroundSync: false });

/** The store to give an in-process run in `storage`: a memory store of `h`, or none, so that it opens the one its settings name. */
export const runStore = (h: string, storage: MatrixStorage): LedgerStore | undefined => (storage === 'memory' ? matrixStore(h, storage) : undefined);

/** What `store` holds, by its own reads: for a test that a command wrote nothing, as snapshot() is for files. */
export function storeSnapshot(store: LedgerStore): Record<string, unknown> {
  const ledgers = (place: 'backlog' | 'active' | 'archive'): unknown[][] =>
    store[place].repos().flatMap((repo) => store[place].list(repo).map(({ name, text, mtimeMs }) => [repo, name, text, mtimeMs]));
  const evidence = (repo: string, name: string): [string, string | undefined][] =>
    store.archive.evidenceFiles(repo, name).map((file) => [file, store.archive.readEvidence(repo, name, file)?.toString('base64')]);
  return {
    backlog: ledgers('backlog'),
    active: ledgers('active'),
    archive: ledgers('archive'),
    evidence: store.archive.repos().flatMap((repo) => store.archive.list(repo).map(({ name }) => [repo, name, evidence(repo, name)])),
    aliases: [...store.aliases.read()],
    labels: [...store.labels.read()],
    hosts: store.hosts.list(),
    fleet: store.fleet.read(),
    meter: store.meter.logs().map(({ repo, slug }) => [repo, slug, store.meter.read(repo, slug)]),
  };
}

/** snapshot() of the HOME `h`, and in the memory store what it holds. */
export const matrixSnapshot = (h: string, storage: MatrixStorage): Record<string, unknown> =>
  storage === 'memory' ? { files: snapshot(h), store: storeSnapshot(matrixStore(h, storage)) } : { files: snapshot(h) };
