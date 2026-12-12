import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { LockWait, withLock } from '../tools/ledger/lock.js';

const deadPid = (): number => spawnSync(process.execPath, ['-e', '']).pid;

function target(t: TestContext): string {
  const folder = mkdtempSync(path.join(tmpdir(), 'ledger-lock-hosts-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return path.join(folder, 'record.json');
}

const leaveLock = (file: string, holder: Record<string, unknown>): void => writeFileSync(`${file}.lock`, JSON.stringify({ since: new Date().toISOString(), ...holder }));

test('a lock names the host that took it', (t) => {
  const file = target(t);
  const text = withLock(file, () => readFileSync(`${file}.lock`, 'utf8'));
  assert.equal((JSON.parse(text) as { host?: string }).host, hostname());
});

test('a lock another host took is waited for, never taken over by its pid', (t) => {
  const file = target(t);
  leaveLock(file, { pid: deadPid(), host: `${hostname()}-other` });
  assert.throws(() => withLock(file, () => 'ran', { waitMs: 200 }), LockWait);
});

test('a lock of a process gone on this host, or one that names no host, is taken over as before', (t) => {
  const file = target(t);
  leaveLock(file, { pid: deadPid(), host: hostname() });
  assert.equal(withLock(file, () => 'ran', { waitMs: 200 }), 'ran');
  leaveLock(file, { pid: deadPid() });
  assert.equal(withLock(file, () => 'ran', { waitMs: 200 }), 'ran');
});
