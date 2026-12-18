import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { normalizeSourceEvent } from './extract.js';
import { importClaude } from './claude.js';
import { createInProcessTransport, HubMeterStore, LocalMeterJournal } from './store.js';

const scope = { sessionId: 's1', taskId: 't1', installation: 'w1', runId: 'r1', attemptId: 'a1', workflowVersion: 'v1' };
const marker = 'SECRET-PROMPT';
const assistant = { type: 'assistant', sessionId: 's1', timestamp: '2026-12-01T00:00:00Z',
  message: { role: 'assistant', id: 'msg_1', model: 'claude-opus-5-5-20261101', stop_reason: 'end_turn',
    content: marker, usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 3, private: marker } } };
function paths(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'meter-in-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { file: join(dir, 'session.jsonl'), db: join(dir, 'usage.sqlite') };
}

test('explicit file import strips text, labels bad input and survives disk replay without revealing private lines', t => {
  const { file, db } = paths(t);
  writeFileSync(file, [JSON.stringify({ type: 'user', prompt: marker }), marker,
    JSON.stringify({ ...assistant, sessionId: 'other' }), JSON.stringify(assistant),
    JSON.stringify({ ...assistant, message: { ...assistant.message, id: 'msg_2', usage: {} } })].join('\r\n'));
  for (const action of ['inserted', 'duplicate']) {
    const cmd = spawnSync(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('claude.ts', import.meta.url)),
      file, db, JSON.stringify(scope)], { encoding: 'utf8' });
    assert.equal(cmd.status, 2, cmd.stderr);
    const counts = JSON.parse(cmd.stdout);
    assert.equal(counts[action], 2);
    assert.equal(counts.missing, 1);
    assert.equal(counts.malformed, 1);
    assert.equal(counts.mismatched, 1);
    assert.equal(counts.skipped, 1);
    assert.ok(!(cmd.stdout + cmd.stderr).includes(marker));
  }
  assert.ok(!readFileSync(db).includes(marker));
});

test('partial uploads stay incomplete until final usage, reject changed attribution and ignore stale replay', async t => {
  const { file } = paths(t);
  const journal = LocalMeterJournal.memory(scope.installation);
  const hub = HubMeterStore.memory();
  t.after(() => { journal.close(); hub.close(); });
  const transport = createInProcessTransport(hub);
  assert.equal(hub.report(scope.taskId).coverage.status, 'unavailable');
  const partial = JSON.stringify({ ...assistant, message: { ...assistant.message, stop_reason: null } });
  writeFileSync(file, partial);
  assert.equal((await importClaude(file, journal, scope)).partial, 1);
  await journal.uploadPending(transport);
  assert.ok(hub.report(scope.taskId).coverage.labels.includes('unfinished-stream'));
  assert.equal(hub.report(scope.taskId).coverage.status, 'partial');
  writeFileSync(file, [partial, JSON.stringify(assistant), partial].join('\n'));
  await assert.rejects(importClaude(file, journal, { ...scope, taskId: 'other' }), /attribution/);
  assert.equal((await importClaude(file, journal, scope)).updated, 1);
  await journal.uploadPending(transport);
  const report = hub.report(scope.taskId);
  assert.equal(report.observed.totalTokens, 15);
  assert.equal(report.coverage.status, 'complete');
  assert.equal(journal.pending().usage.length, 0);
  journal.recordEvent(normalizeSourceEvent({ ...scope, runId: 'r2', kind: 'attempt', sourceEventId: 'ev',
    at: 1, attemptStatus: 'completed' }));
  await journal.uploadPending(transport);
  assert.ok(hub.report(scope.taskId).coverage.labels.includes('unmetered-attempt'));
  assert.equal(hub.report(scope.taskId).coverage.status, 'partial');
});
