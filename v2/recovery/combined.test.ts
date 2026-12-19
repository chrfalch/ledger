import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { confirm, store, worker } from './checkpoint.js';
import { stageCombined } from './combined.js';

test('uncheckpointed changes in any additional store withhold acknowledgement', t => {
  const root = mkdtempSync(join(tmpdir(), 'ledger-combined-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const hub = join(root, 'hub'), remote = join(root, 'remote');
  worker(remote);
  const { staged } = stageCombined(hub, join(remote, 'enrollment'));
  const receipt = store(remote, join(hub, 'packet'), staged.digest);
  for (const file of ['planning.sqlite', 'usage.sqlite', 'evidence.sqlite', 'replica.sqlite']) {
    const path = join(hub, file);
    const bytes = readFileSync(path);
    writeFileSync(path, 'drift');
    assert.throws(() => confirm(hub, receipt), /Hub changed/);
    writeFileSync(path, bytes);
    writeFileSync(path + '-wal', 'pending');
    assert.throws(() => confirm(hub, receipt), /Unsettled/);
    rmSync(path + '-wal');
  }
  confirm(hub, receipt);
});
