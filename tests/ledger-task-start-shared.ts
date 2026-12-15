import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { Console } from 'node:console';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { setLocationBullet } from '../tools/ledger/edit.js';
import { parseLedger, startText, type Ledger, type Start } from '../tools/ledger/format.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import { Collected, inRun } from '../tools/ledger/run-io.js';
import type { StartTaskT3 } from '../tools/ledger/start-task.js';
import type { LedgerStore } from '../tools/ledger/store.js';
import type { ThreadModel } from '../tools/ledger/t3-client.js';
import { addRepoToThisHost } from '../tools/ledger/this-host.js';
import type { Context } from '../tools/ledger/write.js';
import { commandEnv, fakeClock, ok, repoKeyOf, type FakeClock, type Ran } from './ledger-core-fixtures.js';
import { memorySetup, type MemoryWorld } from './memory-fixtures.js';
import { memoryStore } from './memory-store.js';

export const SESSION = 'session-1';
export const NOW = '2026-12-12T10:00:00.000Z';
export const MINUTE = 60_000;
export const ENVIRONMENT = 'env-here';

/** A HOME on a memory store with the fake git, a checkout of app, a clock that stands still, and T3 on this machine unless `t3` is false. */
export type World = MemoryWorld & { app: string; key: string; clock: FakeClock };

export function world(t: TestContext, { t3 = true } = {}): World {
  const w = memorySetup(t);
  const app = w.repos.addRepo(path.join(w.h, 'repos/app'));
  // As T3 Code keeps it, and as readT3Environment finds it under the HOME.
  if (t3) {
    mkdirSync(path.join(w.h, '.t3/userdata'), { recursive: true });
    writeFileSync(path.join(w.h, '.t3/userdata/environment-id'), `${ENVIRONMENT}\n`);
  }
  return { ...w, app, key: repoKeyOf(app), clock: fakeClock(NOW) };
}

type Inside = { cwd?: string; env?: NodeJS.ProcessEnv; store?: (opened: LedgerStore) => LedgerStore };

/** Runs `work` as a command of `w` does: in `cwd`, with `env` added, on a fresh open of its store, which `store` may wrap, by its clock. */
export function inside<T>(w: World, { cwd = w.h, env = {}, store: wrap = (opened) => opened }: Inside, work: (context: Context) => T): T {
  return inRun({ env: { ...commandEnv(w.h), ...env }, console: new Console(new Collected()), clock: w.clock }, () => {
    const store = wrap(memoryStore({ home: w.h, hostLabels: true }));
    try {
      return work({ paths: ledgerPaths(w.h), cwd, store });
    } finally {
      store.close?.();
    }
  });
}

/** Names `main` as this machine's checkout of the repo `key` in its host record. */
export const recordCheckout = (w: World, key: string, main: string): void => void inside(w, {}, ({ store }) => addRepoToThisHost(store, w.h, [], [key, main]));

/** The ledger of `slug` in the repo `key`, active first. */
export function ledgerOf(w: World, slug: string, key = w.key): Ledger {
  const stored = w.store.active.read(key, slug) ?? w.store.backlog.read(key, slug) ?? assert.fail(`no ledger ${slug} in ${key}`);
  return parseLedger(stored.text);
}

/** Records `thread` and `environment`, or none, on the backlog ledger of the parent `slug`, as its arrival does. */
export function recordParentThread(w: World, slug: string, thread: string, environment: string | undefined, key = w.key): void {
  const bullet = (name: string, value: string | undefined) => (text: string): string => setLocationBullet(text, name, value) ?? assert.fail(`${slug} has no ## Location`);
  assert.ok(w.store.backlog.update(key, slug, (text) => bullet('environment', environment)(bullet('thread', thread)(text))));
}

/** Gives the live or backlog ledger of `slug` the start block `start`. */
export function seedStart(w: World, slug: string, start: Start, key = w.key): void {
  const write = (text: string): string => setLocationBullet(text, 'start', startText(start)) ?? assert.fail(`${slug} has no ## Location`);
  if (w.store.active.has(key, slug)) assert.ok(w.store.active.update(key, slug, write));
  else assert.ok(w.store.backlog.update(key, slug, write));
}

/** A start block of `w`'s clock: reserved now by `caller`, live for 10 minutes. */
export const liveStart = (w: World, fields: Partial<Start> = {}): Start => {
  const now = w.clock.now().getTime();
  return { id: 'Live-1', state: 'reserved', host: w.store.host ?? assert.fail('no host'), caller: 'thread-other', since: new Date(now).toISOString(), expires: new Date(now + 10 * MINUTE).toISOString(), ...fields };
};

/** The JSON a `--json` run printed, after its exit 0. */
export const jsonOf = (ran: Ran): Record<string, unknown> => JSON.parse(ok(ran)) as Record<string, unknown>;

type FindAnswer = ReturnType<StartTaskT3['findStartThread']>;
type SendAnswer = ReturnType<StartTaskT3['sendMessage']>;
type AddAnswer = ReturnType<StartTaskT3['addProject']>;
export type T3Calls = {
  started: { project: string; message: string; key?: string; model?: ThreadModel }[];
  looked: { project: string; id: string; since: string }[];
  sent: { thread: string; message: string }[];
};

/**
 * A t3 that notes each call: every start opens thread-<n>, the lookup finds what `find` gives, by default none, a send
 * gives what `send` gives, by default sent, and a project add gives what `add` gives, by default added. `order` holds
 * each lookup, add and start, as `look <project>`, `add <root>` and `start <project>`, in the order they ran.
 */
export function fakeT3({ find, send, add }: { find?: () => FindAnswer; send?: () => SendAnswer; add?: () => AddAnswer } = {}): StartTaskT3 & { calls: T3Calls; order: string[] } {
  const calls: T3Calls = { started: [], looked: [], sent: [] };
  const order: string[] = [];
  return {
    calls,
    order,
    addProject: (root) => {
      order.push(`add ${root}`);
      return add?.() ?? { kind: 'added' };
    },
    startThread: (project, message, opts = {}) => {
      order.push(`start ${project}`);
      calls.started.push({ project, message, ...(opts.idempotencyKey === undefined ? {} : { key: opts.idempotencyKey }), ...(opts.model === undefined ? {} : { model: opts.model }) });
      return { kind: 'started', threadId: `thread-${calls.started.length}` };
    },
    findStartThread: (project, id, since) => {
      order.push(`look ${project}`);
      calls.looked.push({ project, id, since });
      return find?.() ?? { kind: 'none' };
    },
    sendMessage: (thread, message) => {
      calls.sent.push({ thread, message });
      return send?.() ?? { kind: 'sent' };
    },
  };
}

const LAUNCH_LOG_MODULE = path.resolve(import.meta.dirname, '../tools/ledger/mailbox-local.ts');

/** Another process that holds the lock of `id` in the HOME `h` until `release` is called. */
export async function heldElsewhere(h: string, id: string): Promise<{ release: () => Promise<void> }> {
  const script = `import { withLaunchLog } from ${JSON.stringify(LAUNCH_LOG_MODULE)};
import { readFileSync } from 'node:fs';
withLaunchLog(${JSON.stringify(h)}, ${JSON.stringify(id)}, () => { process.stdout.write('held\\n'); readFileSync(0); });`;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { stdio: ['pipe', 'pipe', 'inherit'] });
  const exited = new Promise<void>((resolve) => child.on('exit', () => resolve()));
  await new Promise<void>((resolve, reject) => {
    child.stdout.on('data', (chunk: Buffer) => chunk.toString().includes('held') && resolve());
    child.on('exit', (code) => reject(new Error(`the holder exited ${code} before it held the lock`)));
  });
  return {
    release: async () => {
      child.stdin.end();
      await exited;
    },
  };
}
