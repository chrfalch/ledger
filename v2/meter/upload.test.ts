import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { extractUsageRecord, HubMeterStore, LocalMeterJournal, normalizeSourceEvent } from './index.js';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const attribution = { installation: 'worker', taskId: 'root', runId: 'r', attemptId: 'a', sessionId: 's', workflowVersion: 'v' };
const message = {
  attribution, provider: 'anthropic' as const, transcriptId: 'tx', messageId: 'm',
  observedAt: 100, model: 'claude-opus-5-5', usage: { input_tokens: 10, output_tokens: 5 },
};

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'upload-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const outbox = join(dir, 'worker.sqlite');
  const hub = join(dir, "hub's store.sqlite");
  function run(args: string[], drop = false) {
    return spawnSync(process.execPath, ['--import', 'tsx', 'v2/meter/upload.ts', ...args], {
      cwd: repo, encoding: 'utf8',
      env: { ...process.env, PATH: dir + ':' + process.env.PATH, DROP: drop ? '1' : '0' },
    });
  }
  return { dir, outbox, hub, run };
}

test('local drain uses existing journal, clears partial batch gaps and preserves failed and missing coverage', t => {
  const { dir, outbox, hub, run } = fixture(t);
  const args = ['local', outbox, 'worker', hub];
  assert.equal(run(args).status, 1);
  assert.deepEqual(readdirSync(dir), []);
  const journal = LocalMeterJournal.open(outbox, 'worker');
  try {
    for (let i = 0; i < 255; i++) journal.recordUsage(extractUsageRecord({ ...message, messageId: String(i) }));
    journal.recordUsage(extractUsageRecord({ ...message, usage: null }));
    journal.recordEvent(normalizeSourceEvent({ ...attribution, sourceEventId: '1', kind: 'attempt',
      attemptStatus: 'failed', at: 130, startedAt: 100, endedAt: 130 }));
  } finally {
    journal.close();
  }
  assert.equal(run(['local', outbox, 'other', hub]).status, 1);
  assert.equal(run(['local', outbox, 'worker', ':memory:']).status, 1);
  assert.deepEqual(JSON.parse(run(args).stdout), { uploadedUsage: 256, uploadedEvents: 1, batches: 2 });
  assert.deepEqual(JSON.parse(run(args).stdout), { uploadedUsage: 0, uploadedEvents: 0, batches: 0 });
  const { coverage, observed } = HubMeterStore.readReports(hub, 'root').task;
  assert.equal(observed.totalTokens, 255 * 15);
  assert.equal(coverage.missingUsageCount, 1);
  assert.deepEqual(coverage.failedAttempts, ['a']);
  assert.deepEqual(coverage.unuploadedOfflineGaps, []);
});

test('SSH command via local shim commits then loses reply, replay acknowledges once', t => {
  const { dir, outbox, hub, run } = fixture(t);
  writeFileSync(join(dir, 'ssh'), `#!/bin/sh
set -eu
for command in "$@"; do :; done
test "$*" = "-T -o BatchMode=yes -o StrictHostKeyChecking=yes -o ForwardAgent=no -o ClearAllForwardings=yes fake $command"
if [ "$DROP" = 1 ]; then
  sh -c "$command" >/dev/null
  exit 255
fi
exec sh -c "$command"
`, { mode: 0o700 });
  const args = ['ssh', outbox, 'worker', 'fake', repo, hub, process.execPath];
  const journal = LocalMeterJournal.open(outbox, 'worker');
  try {
    journal.recordUsage(extractUsageRecord(message));
    assert.equal(run(args, true).status, 1);
    assert.equal(HubMeterStore.readReports(hub, 'root').task.observed.totalTokens, 15);
    assert.equal(journal.pending().usage.length, 1);
    assert.deepEqual(JSON.parse(run(args).stdout), { uploadedUsage: 1, uploadedEvents: 0, batches: 1 });
    assert.equal(journal.pending().usage.length, 0);
    assert.equal(HubMeterStore.readReports(hub, 'root').task.observed.totalTokens, 15);
  } finally {
    journal.close();
  }
});
