import { spawn } from 'node:child_process';
import { copyFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { type TestContext } from 'node:test';
import { fileStore } from '../tools/ledger/file-store.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import { sqliteStore } from '../tools/ledger/sqlite-store.js';
import type { LedgerStore } from '../tools/ledger/store.js';
import { REPO } from './helpers.js';
import { commandEnv, home, LEDGER_BIN, repoKeyOf, repository, type Ran } from './ledger-core-fixtures.js';

export type Storage = 'file' | 'sqlite';

/** Enough processes and rounds that, without atomic writes, at least one round loses a write. */
export const PROCESSES = 8;

export const ROUNDS = 3;

export function setup(t: TestContext, storage: Storage) {
  const h = home(t);
  copyFileSync(path.join(REPO, 'ledger.template.md'), path.join(h, '.claude/ledger.template.md'));
  if (storage === 'sqlite') writeFileSync(path.join(h, '.claude/ledger-settings.json'), JSON.stringify({ storage: 'sqlite' }));
  const app = repository(h, path.join(h, 'repos', 'app'));
  writeFileSync(path.join(app, '.git/info/exclude'), '.claude/\n');
  /** Runs `look` on a store opened for it alone, so the test never holds the database open while a command runs. */
  const inStore = <T>(look: (store: LedgerStore) => T): T => {
    const store = storage === 'sqlite' ? sqliteStore({ home: h }) : fileStore(ledgerPaths(h));
    try {
      return look(store);
    } finally {
      store.close?.();
    }
  };
  return { h, app, key: repoKeyOf(app), inStore };
}

/**
 * `ledger` as a child process that runs alongside the others the caller starts. Each command pauses between a read and
 * the write that depends on it, so commands started together overlap there on every run, not only on a slow machine.
 */
export const ledgerAsync = (h: string, cwd: string, ...args: string[]): Promise<Ran> => ledgerAsyncWith(h, cwd, {}, ...args);

/** ledgerAsync with `env` added to the environment of the command. */
export function ledgerAsyncWith(h: string, cwd: string, env: NodeJS.ProcessEnv, ...args: string[]): Promise<Ran> {
  return new Promise((resolve, reject) => {
    const child = spawn(LEDGER_BIN, args, { cwd, env: { ...commandEnv(h), LEDGER_TEST_DELAY_MS: '300', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

export const together = (count: number, run: (index: number) => Promise<Ran>): Promise<Ran[]> => Promise.all(Array.from({ length: count }, (_, index) => run(index)));

export const shown = (runs: Ran[]): string => runs.map(({ status, stderr }, index) => `run ${index}: exit ${status} ${stderr.trim()}`).join('\n');
