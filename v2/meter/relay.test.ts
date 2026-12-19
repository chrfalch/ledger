import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { decodeAttempt } from './decode.js';
import { exchange, receive } from './relay.js';
import { HubMeterStore, LocalMeterJournal } from './store.js';
import { readUsage } from './usage-report.js';

const scope = { installation: 'worker', task: 'child', parent: 'root', run: 'run' };
const keys = () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { key: privateKey, id: publicKey.export({ format: 'der', type: 'spki' }).toString('base64') };
};
const attempt = {
  installation: 'worker', taskId: 'child', parentTaskId: 'root', runId: 'run', attemptId: 'a',
  sessionId: 's', workflowVersion: 'v', startedAt: 100, endedAt: 200, status: 'completed',
  provider: 'openai', model: 'codex-session', delegateRole: 'worker',
  messages: [{ id: 'codex-cumulative', usage: { input_tokens: 12, output_tokens: 5 }, final: true }],
};

test('an authenticated replay after losing the receipt counts a Codex child once under its Claude parent', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-'));
  const file = join(dir, 'hub.db'), local = join(dir, 'worker.db');
  let hub = HubMeterStore.open(file);
  let journal = LocalMeterJournal.open(local, scope.installation);
  t.after(() => { hub.close(); journal.close(); rmSync(dir, { recursive: true }); });
  const worker = keys(), host = keys();
  const packet = decodeAttempt(attempt);
  journal.recordAttempt(packet.event, packet.rows);
  const accept = (message: string) => receive(hub, scope, host.key, worker.id, message);
  const send = (transfer: (message: string) => string) => exchange(journal, scope, worker.key, host.id, transfer);
  await assert.rejects(send(m => accept(m.replace('child', 'other'))), /signature/);
  await assert.rejects(send(m => receive(hub, scope, host.key, keys().id, m)), /signature/);
  for (const change of [{ task: 'other' }, { parent: null }, { run: 'other' }, { installation: 'other' }])
    await assert.rejects(send(m => receive(hub, { ...scope, ...change }, host.key, worker.id, m)));
  assert.equal(readUsage(file, 'root').tree.attempts, 0);
  let first = '';
  await assert.rejects(send(m => { first = accept(m); throw Error('lost'); }), /lost/);
  journal.close(); hub.close();
  journal = LocalMeterJournal.open(local, scope.installation);
  hub = HubMeterStore.open(file);
  await assert.rejects(send(() => first.replace('receipt', 'forged')), /signature/);
  assert.equal(journal.pending().events.length, 1);
  const result = await send(accept);
  assert.equal(result.pendingUsage + result.pendingEvents, 0);
  const parent = decodeAttempt({ ...attempt, taskId: 'root', parentTaskId: undefined, attemptId: 'b',
    sessionId: 'parent', delegateRole: 'orchestrator', provider: 'anthropic', model: 'claude-sonnet-4-6',
    messages: [{ id: 'msg', usage: { input_tokens: 2, output_tokens: 3, cache_read_input_tokens: 4 }, final: true }] });
  journal.recordAttempt(parent.event, parent.rows);
  const root = { ...scope, task: 'root', parent: null };
  await assert.rejects(exchange(journal, root, worker.key, host.id, () => first), /Mismatched/);
  await exchange(journal, root, worker.key, host.id, m => receive(hub, root, host.key, worker.id, m));
  const report = readUsage(file, 'root');
  assert.equal(report.tree.attempts, 2);
  assert.equal(report.task.observed.totalTokens, 9);
  assert.equal(report.tree.observed.totalTokens, 26);
  assert.equal(report.tree.activeDurationMs, 100);
});
