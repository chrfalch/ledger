import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { extractUsageRecord, HubMeterStore, normalizeSourceEvent } from '../meter/index.js';
import { openFixture } from './fixture.js';
import { startFixtureServer } from './server.js';

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-usage-'));
  const file = join(dir, 'meter-hub.sqlite');
  const store = openFixture(join(dir, 'fixture'));
  const { server, url } = await startFixtureServer(store, dir, 0, undefined, undefined, undefined, undefined, undefined, file);
  t.after(() => {
    server.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const get = (id = 'shared-layout') => fetch(url + '/api/spaces/canvas/items/' + id + '/usage');
  return { dir, file, store, get, url };
}

test('usage reads a snapshot without exposing descendant, attempt or worker identifiers', async t => {
  const { dir, file, get, url } = await fixture(t);
  const { run } = await import(new URL('../everywhere/client.mjs', import.meta.url).href);
  const read = () => run(url, 'canvas', ['usage', 'shared-layout']);
  assert.equal((await read()).status, 'no-data');
  assert.equal(await (await get()).json(), null);
  assert.deepEqual(readdirSync(dir), ['fixture']);
  const hub = HubMeterStore.open(file);
  const root = { installation: 'private-worker', taskId: 'shared-layout', runId: 'run', attemptId: 'private-a',
    sessionId: 'session', workflowVersion: 'v' };
  const child = { ...root, taskId: 'baseline', parentTaskId: root.taskId, attemptId: 'private-b' };
  const message = {
    attribution: root, provider: 'anthropic' as const, transcriptId: 'tx', messageId: 'm',
    observedAt: 100, model: 'claude-opus-5-5', usage: { input_tokens: 10, output_tokens: 5 },
  };
  try {
    hub.ingest({
      installation: root.installation, batchId: 'batch',
      usage: [
        extractUsageRecord(message),
        extractUsageRecord({ ...message, attribution: child, messageId: 'e', observationKind: 'estimated' }),
      ],
      events: [
        normalizeSourceEvent({ ...root, sourceEventId: '1', kind: 'attempt', attemptStatus: 'failed', at: 110 }),
        normalizeSourceEvent({ ...child, sourceEventId: '2', kind: 'attempt', attemptStatus: 'unresolved', at: 130 }),
      ],
    });
  } finally {
    hub.close();
  }
  const before = readFileSync(file);
  const response = await get();
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.doesNotMatch(body, /baseline|private-|includedTaskIds/);
  const { taskId, quota, task, tree } = JSON.parse(body);
  assert.equal(taskId, root.taskId);
  assert.equal(quota, 'unknown');
  assert.equal(task.observed.totalTokens, 15);
  assert.ok(task.observed.pricedSubtotalUsd > 0);
  assert.equal(task.failedAttempts, 1);
  assert.equal(task.estimated.totalTokens, 0);
  assert.equal(tree.estimated.totalTokens, 15);
  assert.equal(tree.includedTaskCount, 2);
  assert.equal(tree.unresolvedAttempts, 1);
  const portable = await read();
  assert.equal(portable.tree.estimated.totalTokens, 15);
  assert.equal(portable.task.observed.totalTokens, 15);
  assert.equal(portable.tree.unresolvedAttempts, 1);
  assert.equal(portable.task.failedAttempts, 1);
  assert.equal(portable.quota, 'unknown');
  assert.equal(portable.tree.costCoverage, tree.costCoverage);
  assert.doesNotMatch(JSON.stringify(portable), /baseline|private-|includedTaskIds/);
  assert.equal(tree.elapsedMs, 30);
  assert.equal(await (await get('keyboard')).json(), null);
  assert.deepEqual(readFileSync(file), before);
  assert.deepEqual(readdirSync(dir).sort(), ['fixture', 'meter-hub.sqlite']);
});

test('usage checks placement and kind before reading, rejects symlinks and masks store errors', async t => {
  const { dir, file, store, get } = await fixture(t);
  writeFileSync(file, 'invalid');
  store.apply({ action: 'remove-placement', operation: 'remove', itemId: 'keyboard', spaceId: 'canvas', revision: 2 });
  for (const id of ['keyboard', 'baseline', 'inbox', 'missing']) assert.equal((await get(id)).status, 404);
  const result = await get();
  assert.equal(result.status, 503);
  assert.deepEqual(await result.json(), { error: 'Usage unavailable' });
  rmSync(file);
  const target = join(dir, 'other.sqlite');
  HubMeterStore.open(target).close();
  symlinkSync(target, file);
  assert.equal((await get()).status, 503);
});
