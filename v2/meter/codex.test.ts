import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { importCodex } from './codex.js';
import { createInProcessTransport, HubMeterStore, LocalMeterJournal } from './store.js';

const scope = { sessionId: 's1', taskId: 't1', installation: 'w1', runId: 'r1', attemptId: 'a1', workflowVersion: 'v1' };
const timestamp = '2026-12-01T00:00:00Z';
const marker = 'SECRET-PROMPT';
const header = { type: 'session_meta', timestamp, payload: { id: 's1', cwd: marker } };
const empty = { type: 'event_msg', timestamp, payload: { type: 'token_count', info: null } };
function sample(input = 10, output = 3, cached = 7) {
  return { type: 'event_msg', timestamp, payload: { type: 'token_count', info: {
    last_token_usage: { input_tokens: 9999 }, total_token_usage: { input_tokens: input, cached_input_tokens: cached,
      output_tokens: output, reasoning_output_tokens: 2, total_tokens: input + output, private: marker },
  } } };
}
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'codex-meter-'));
  const journal = LocalMeterJournal.memory(scope.installation);
  t.after(() => { journal.close(); rmSync(dir, { recursive: true }); });
  const file = join(dir, 'session.jsonl');
  const write = (...rows: unknown[]) => writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\r\n'));
  return { journal, file, write, db: join(dir, 'usage.sqlite') };
}

test('cumulative session survives replay and upload, counting cached input and reasoning once', async t => {
  const { journal, file, write } = fixture(t);
  const hub = HubMeterStore.memory();
  t.after(() => hub.close());
  const transport = createInProcessTransport(hub);
  write(header, empty);
  assert.equal((await importCodex(file, journal, scope)).missing, 1);
  assert.equal(journal.pending().usage[0].usageStatus, 'missing');
  write(header, empty, sample(), sample());
  const counts = await importCodex(file, journal, scope);
  assert.equal(counts.updated, 1);
  assert.equal(counts.repeated, 1);
  const [record] = journal.pending().usage;
  assert.deepEqual(record.usage, { input: 3, output: 3, cacheRead: 7, cacheWrite5m: 0, cacheWrite1h: 0 });
  assert.equal(record.costStatus, 'unpriced');
  assert.equal(record.isFinal, false);
  await journal.uploadPending(transport);
  write(header, sample(), sample(30, 8, 21));
  assert.equal((await importCodex(file, journal, scope)).updated, 1);
  await journal.uploadPending(transport);
  assert.equal(hub.report('t1').observed.totalTokens, 38);
  write(header, sample());
  assert.equal((await importCodex(file, journal, scope)).duplicate, 1);
  assert.equal(journal.pending().usage.length, 0);
  await assert.rejects(importCodex(file, journal, { ...scope, attemptId: 'other' }), /attribution/);
});

test('mixed sessions, invalid totals, counter resets and symlinks cannot contribute usage', async t => {
  const { journal, file, write } = fixture(t);
  const other = { ...header, payload: { id: 's2' } };
  for (const rows of [[other, sample()], [sample()], [header, sample(), other], [header, sample(), sample(9)],
    [header, sample(10, 2, 11)], [header, sample(-1)], [header, sample(1.5)], [header, sample(12, 1)]]) {
    write(...rows);
    const counts = await importCodex(file, journal, scope);
    assert.ok(counts.malformed || counts.mismatched);
  }
  assert.equal(journal.pending().usage.length, 0);
  symlinkSync(file, file + '.link');
  await assert.rejects(importCodex(file + '.link', journal, scope));
});

test('explicit CLI keeps private content and malformed lines out of output and disk', t => {
  const { file, db, write } = fixture(t);
  const run = () => spawnSync(process.execPath, ['--import', 'tsx', join(import.meta.dirname, 'codex.ts'),
    file, db, JSON.stringify(scope)], { encoding: 'utf8' });
  write(header, { type: 'response_item', payload: marker }, sample());
  for (const key of ['inserted', 'duplicate']) {
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout)[key], 1);
    assert.ok(!(result.stdout + result.stderr).includes(marker));
  }
  writeFileSync(file, marker);
  const invalid = run();
  assert.equal(invalid.status, 2);
  assert.ok(!(invalid.stdout + invalid.stderr).includes(marker));
  assert.ok(!readFileSync(db).includes(marker));
});

const packet = { type: 'token_count', sessionId: 's1', timestamp: Date.parse(timestamp),
  total_token_usage: { input_tokens: 10, output_tokens: 3, cached_input_tokens: 7, total_tokens: 13 } };

function ingest(db: string, input: string, attribution = scope) {
  return spawnSync(process.execPath, ['--import', 'tsx', join(import.meta.dirname, 'codex.ts'),
    '--snapshot', db, JSON.stringify(attribution)], { encoding: 'utf8', input });
}

test('metadata-only input pins one task and shares its cumulative identity with rollout import', async t => {
  const { db, write, file } = fixture(t);
  const run = (data: object, expected: string) => {
    const result = ingest(db, JSON.stringify(data));
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { status: expected });
  };
  run(packet, 'inserted');
  run(packet, 'duplicate');
  assert.equal(ingest(db, JSON.stringify({ ...packet, total_token_usage: {
    ...packet.total_token_usage, input_tokens: 18, output_tokens: 1, total_tokens: 19 } })).status, 1);
  assert.equal(ingest(db, JSON.stringify(packet), { ...scope, taskId: 'other' }).status, 1);
  const hub = HubMeterStore.memory();
  t.after(() => hub.close());
  const transport = createInProcessTransport(hub);
  async function drain() {
    const local = LocalMeterJournal.open(db, scope.installation);
    try {
      write(header, sample());
      assert.equal((await importCodex(file, local, scope)).duplicate, 1);
      await local.uploadPending(transport);
    } finally { local.close(); }
  }
  await drain();
  assert.equal(hub.report('t1').observed.totalTokens, 13);
  run({ ...packet, timestamp: packet.timestamp + 1,
    total_token_usage: { ...packet.total_token_usage, input_tokens: 18, total_tokens: 21 } }, 'updated');
  await drain();
  assert.equal(hub.report('t1').observed.totalTokens, 21);
  assert.equal(hub.report('other').observed.totalTokens, 0);
  assert.notEqual(hub.report('t1').coverage.status, 'complete');
});

test('reject mixed, oversized and malformed input before opening the journal', t => {
  const { db } = fixture(t);
  const raw = JSON.stringify(packet);
  for (const input of [raw + '\n' + raw, marker, ' '.repeat(8192) + raw,
    JSON.stringify({ ...packet, sessionId: 'other' }), JSON.stringify({ ...packet, text: marker }),
    JSON.stringify({ ...packet, total_token_usage: { ...packet.total_token_usage, private: marker } }),
    JSON.stringify({ ...packet, total_token_usage: { ...packet.total_token_usage, total_tokens: 3 } })]) {
    const result = ingest(db, input);
    assert.equal(result.status, 1);
    assert.ok(!(result.stdout + result.stderr).includes(marker));
  }
  assert.throws(() => readFileSync(db), { code: 'ENOENT' });
});
