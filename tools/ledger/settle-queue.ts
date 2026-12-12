import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * The T3 Code threads that retires and abandons left to settle, which the ledger-t3 hooks drain: the CLI cannot reach
 * T3's MCP server, and a hook that read the retire's output would miss a retire run in a pipeline. One file an entry, so a
 * drain that takes an entry by renaming it can never take part of one, nor a line written after its read. The hooks keep
 * a copy of this layout.
 */
export const settleQueueFolder = (home: string): string => path.join(home, '.claude', 'ledger-t3-settle');

/** A thread to settle, on the T3 environment `environment` when the ledger records one. `nonce` names the entry in the hooks' log. */
export type SettleEntry = { thread: string; environment?: string; nonce: string };

/**
 * Adds one entry for `thread`. It is written under a dot name, which a drain passes over, and renamed in whole. Its name
 * starts with the time, so a drain takes entries in the order they came.
 */
export function queueSettle(home: string, thread: string, environment: string | undefined): void {
  const entry: SettleEntry = { thread, ...(environment === undefined ? {} : { environment }), nonce: randomUUID() };
  const folder = settleQueueFolder(home);
  const name = `${Date.now()}-${entry.nonce}.json`;
  mkdirSync(folder, { recursive: true });
  writeFileSync(path.join(folder, `.${name}.tmp`), `${JSON.stringify(entry)}\n`);
  renameSync(path.join(folder, `.${name}.tmp`), path.join(folder, name));
}

/** The log the ledger-t3 hooks write, and the most lines they keep of it. */
const t3Log = (home: string): string => path.join(home, '.claude', 'ledger-t3.log');
const T3_LOG_LINES = 1000;

/** Appends `line` to ~/.claude/ledger-t3.log as the hooks do, after its ISO time and a tab; a log that cannot be written loses the line. */
export function traceT3(home: string, line: string, now = new Date()): void {
  const file = t3Log(home);
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    appendFileSync(file, `${now.toISOString()}\t${line}\n`);
    const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
    if (lines.length > T3_LOG_LINES) writeFileSync(file, `${lines.slice(-T3_LOG_LINES).join('\n')}\n`);
  } catch {}
}
