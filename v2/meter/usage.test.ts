import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { extractUsageRecord, HubMeterStore, LocalMeterJournal, normalizeSourceEvent } from './index.js';

function run(file: string) {
  return spawnSync(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./usage.ts', import.meta.url)), file, 'root'],
    { encoding: 'utf8' });
}

test('offline CLI separates task and tree, overlapping work, estimates and cost gaps', t => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'hub.sqlite');
  const hub = HubMeterStore.open(file);
  const root = { installation: 'worker', taskId: 'root', runId: 'r', attemptId: 'a', sessionId: 's', workflowVersion: 'v' };
  const child = { ...root, taskId: 'child', parentTaskId: 'root', attemptId: 'b' };
  const message = {
    attribution: root, provider: 'anthropic' as const, transcriptId: 'tx', messageId: 'm',
    observedAt: 100, model: 'claude-opus-5-5',
    usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 },
  };
  try {
    hub.ingest({
      installation: 'worker', batchId: 'batch',
      usage: [
        extractUsageRecord(message),
        extractUsageRecord({ ...message, messageId: 'e', observationKind: 'estimated' }),
        extractUsageRecord({ ...message, attribution: child, messageId: 'u', model: 'unknown' }),
        extractUsageRecord({ ...message, attribution: child, messageId: 'n', usage: null, observedAt: 200 }),
      ],
      events: [
        normalizeSourceEvent({ ...root, sourceEventId: '1', kind: 'attempt', attemptStatus: 'failed',
          at: 130, startedAt: 100, endedAt: 130 }),
        normalizeSourceEvent({ ...child, sourceEventId: '2', kind: 'session', at: 150, startedAt: 120, endedAt: 150 }),
      ],
    });
  } finally {
    hub.close();
  }
  const before = readFileSync(file);
  const result = run(file);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readFileSync(file), before);
  assert.deepEqual(readdirSync(dir), ['hub.sqlite']);
  const { task, tree, quota } = JSON.parse(result.stdout);
  assert.equal(quota, 'unknown');
  assert.deepEqual(task.observed.usage, { input: 10, output: 5, cacheRead: 3, cacheWrite5m: 2, cacheWrite1h: 0 });
  assert.equal(task.costCoverage, 'complete');
  assert.equal(tree.observed.totalTokens, 40);
  assert.equal(tree.estimated.totalTokens, 20);
  assert.equal(tree.elapsedMs, 100);
  assert.equal(tree.activeDurationMs, 50);
  assert.deepEqual(tree.failedAttempts, ['a']);
  assert.equal(tree.costCoverage, 'partial');
  assert.equal(tree.missingUsageCount, 1);
  assert.deepEqual(tree.unpricedModels, ['unknown']);
  assert.equal(tree.observed.pricedSubtotalUsd, task.observed.pricedSubtotalUsd);
});

test('CLI refuses missing files and worker journals', t => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'worker.sqlite');
  assert.equal(run(file).status, 1);
  assert.deepEqual(readdirSync(dir), []);
  LocalMeterJournal.open(file, 'worker').close();
  assert.equal(run(file).status, 1);
});

test('unknown providers and unmatched workflow attempts cannot establish complete coverage', t => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'hub.sqlite');
  const hub = HubMeterStore.open(file);
  const attribution = { installation: 'worker', taskId: 'root', runId: 'r', attemptId: 'a', sessionId: 's', workflowVersion: 'v1' };
  const message = { attribution, provider: 'anthropic', transcriptId: 'tx', messageId: 'm', observedAt: 10,
    model: 'claude-opus-5-5', usage: { input_tokens: 7, output_tokens: 3 } };
  const unknown = extractUsageRecord({ ...message, provider: 'other' });
  assert.equal(unknown.usageStatus, 'missing');
  assert.equal(unknown.costStatus, 'missing-usage');
  for (const provider of ['google', 'openai']) {
    assert.equal(extractUsageRecord({ ...message, provider, usage: { unrelated: 42 } }).usageStatus, 'missing');
  }
  try {
    hub.ingest({ installation: 'worker', batchId: 'one', usage: [unknown], events: [] });
    const unsupported = hub.report('root');
    assert.equal(unsupported.coverage.status, 'unavailable');
    assert.ok(unsupported.coverage.labels.includes('unsupported-provider'));
    assert.equal(unsupported.observed.totalTokens, 0);
    hub.ingest({ installation: 'worker', batchId: 'two', usage: [extractUsageRecord(message)],
      events: [normalizeSourceEvent({ ...attribution, sourceEventId: 'ev', kind: 'attempt',
        workflowVersion: 'v2', attemptStatus: 'completed', at: 11 })] });
  } finally { hub.close(); }
  const result = run(file);
  assert.equal(result.status, 0, result.stderr);
  const { task } = JSON.parse(result.stdout);
  assert.equal(task.observed.totalTokens, 10);
  assert.equal(task.missingUsageCount, 1);
  assert.equal(task.costCoverage, 'partial');
  assert.ok(task.labels.includes('unsupported-provider'));
  assert.ok(task.labels.includes('unmetered-attempt'));
});

test('attempt status and final usage stay scoped to installation and run on replay', t => {
  const dir = mkdtempSync(join(tmpdir(), 'attempt-scope-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const hub = HubMeterStore.open(join(dir, 'hub.sqlite'));
  try {
    for (const [installation, runId] of [['one', 'first'], ['one', 'second'], ['two', 'second']]) {
      const attribution = { installation, taskId: 'task', runId, attemptId: 'a', sessionId: 's', workflowVersion: 'v' };
      const batch = { installation, batchId: runId,
        usage: installation === 'two' ? [] : [extractUsageRecord({ attribution, provider: 'anthropic',
          transcriptId: 'tx', messageId: runId, observedAt: 10, model: 'claude-opus-5-5',
          usage: { input_tokens: 10, output_tokens: 5 } })],
        events: [normalizeSourceEvent({ ...attribution, sourceEventId: installation + '-event-' + runId,
          kind: 'attempt', attemptStatus: 'failed', at: 11 })] };
      hub.ingest(batch);
      hub.ingest(batch);
    }
    const { coverage } = hub.report('task');
    assert.deepEqual(coverage.failedAttempts, ['a', 'a', 'a']);
    assert.ok(coverage.labels.includes('unmetered-attempt'));
    assert.equal(coverage.status, 'partial');
  } finally { hub.close(); }
});

test('legacy event coverage stays unknown on read and upgrade, new event origins cannot change', t => {
  const dir = mkdtempSync(join(tmpdir(), 'legacy-meter-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'hub.sqlite');
  const attribution = { installation: 'one', taskId: 'task', runId: 'r', attemptId: 'a', sessionId: 's', workflowVersion: 'v' };
  const event = normalizeSourceEvent({ ...attribution, sourceEventId: 'old', kind: 'attempt', attemptStatus: 'completed', at: 11 });
  const hub = HubMeterStore.open(file);
  try {
    hub.ingest({ installation: 'one', batchId: 'before', events: [event],
      usage: [extractUsageRecord({ attribution, provider: 'anthropic', transcriptId: 'tx', messageId: 'm',
        observedAt: 10, model: 'claude-opus-5-5', usage: { input_tokens: 10, output_tokens: 5 } })] });
  } finally { hub.close(); }
  const db = new DatabaseSync(file);
  try { db.exec('ALTER TABLE meter_events DROP COLUMN installation'); } finally { db.close(); }
  assert.ok(HubMeterStore.readReports(file, 'task').task.coverage.labels.includes('unmetered-attempt'));
  const reopened = HubMeterStore.open(file);
  try {
    const batch = { installation: 'one', batchId: 'after', events: [event, {...event, sourceEventId: 'new'}], usage: [] };
    reopened.ingest(batch);
    assert.throws(() => reopened.ingest({...batch, installation: 'two'}), /installation mismatch/);
    assert.ok(reopened.report('task').coverage.labels.includes('unmetered-attempt'));
  } finally { reopened.close(); }
});
