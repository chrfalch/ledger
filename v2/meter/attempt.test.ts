import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { decodeAttempt, ingestAttempt } from './attempt.js';
import { evaluateCostBudget, evaluateTokenBudget } from './budget.js';
import { HubMeterStore, LocalMeterJournal } from './store.js';
import { readUsage } from './usage-report.js';

const usage = { input_tokens: 13, input_tokens_details: { cached_tokens: 8 }, output_tokens: 7, total_tokens: 20 };
const message = { id: 'codex-cumulative', usage, final: true };
const input = {
  installation: 'worker', taskId: 'child', parentTaskId: 'root', runId: 'r', attemptId: 'a',
  sessionId: 's', workflowVersion: 'w', startedAt: 100, endedAt: 200, status: 'completed',
  provider: 'openai', model: 'gpt-6.3-astra', messages: [message],
};
function files(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'meter-attempt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return [join(dir, 'outbox.db'), join(dir, 'hub.db')];
}

test('CLI advances an existing Codex snapshot, even on retry, without double counting', t => {
  const [outbox, hub] = files(t);
  const { installation, taskId, parentTaskId, runId, attemptId, sessionId, workflowVersion } = input;
  const scope = { installation, taskId, parentTaskId, runId, attemptId, sessionId, workflowVersion };
  const earlier = { type: 'token_count', sessionId, timestamp: 150,
    total_token_usage: { input_tokens: 9, cached_input_tokens: 8, output_tokens: 2, total_tokens: 11 } };
  const snapshot = spawnSync(process.execPath, ['--import','tsx','v2/meter/codex.ts','--snapshot',outbox,JSON.stringify(scope)],
    { encoding: 'utf8', input: JSON.stringify(earlier) });
  assert.equal(snapshot.status, 0, snapshot.stderr);
  for (let i = 0; i < 2; i++) {
    const run = spawnSync(process.execPath, ['--import','tsx','v2/meter/attempt.ts',outbox,hub],
      { encoding: 'utf8', input: JSON.stringify(input) });
    assert.equal(run.status, 0, run.stderr);
    const { task, tree } = JSON.parse(run.stdout);
    assert.equal(task.observed.totalTokens, 0);
    assert.equal(tree.observed.totalTokens, 20);
    assert.equal(tree.observed.usage.cacheRead, 8);
    assert.equal(tree.attempts, 1);
    assert.deepEqual(tree.labels, ['unknown-price']);
    assert.equal(tree.observed.pricedSubtotalUsd, null);
  }
});

test('offline journal retains committed packet, rolls back identity conflicts, and recovers missing attempts', async t => {
  const [outbox, hub] = files(t);
  await assert.rejects(ingestAttempt(input, outbox, join(hub, 'missing')));
  await assert.rejects(ingestAttempt({ ...input, attemptId: 'conflict' }, outbox, hub), /attribution/);
  const journal = LocalMeterJournal.open(outbox, input.installation);
  assert.equal(journal.pending().events.length, 1);
  assert.equal(journal.pending().usage.length, 1);
  journal.close();
  await ingestAttempt(input, outbox, hub);
  const failed = { ...input, attemptId: 'retry', sessionId: 's2', status: 'failed', messages: [] };
  const { tree } = await ingestAttempt(failed, outbox, hub);
  assert.equal(tree.attempts, 2);
  assert.ok(tree.labels.includes('unmetered-attempt'));
  assert.ok(tree.labels.includes('failed-attempt'));
  const retry = await ingestAttempt({ ...failed, messages: [message] }, outbox, hub);
  assert.equal(retry.tree.observed.totalTokens, 40);
  assert.ok(!retry.tree.labels.includes('unmetered-attempt'));
  assert.equal(readUsage(hub, 'child').task.activeDurationMs, 100);
  const reset = { ...message, usage: { input_tokens: 2, output_tokens: 2 } };
  await assert.rejects(ingestAttempt({ ...input, messages: [reset] }, outbox, hub), /cumulative/);
});

test('projected responses preserve partial and absent coverage, reject raw text and inconsistent totals', async t => {
  const [outbox, hub] = files(t);
  const first = { id: 'm', final: false, usage: { input_tokens: 2, output_tokens: 1 } };
  const packet = { ...input, provider: 'anthropic', model: 'claude-opus-5-5', messages: [first] };
  const { tree } = await ingestAttempt(packet, outbox, hub);
  assert.ok(tree.labels.includes('unfinished-stream'));
  const repaired = await ingestAttempt({ ...packet, messages: [{ ...first, final: true }, { id: 'n', usage: null, final: true }] }, outbox, hub);
  assert.ok(repaired.tree.labels.includes('missing-usage'));
  assert.equal(repaired.tree.costCoverage, 'partial');
  assert.equal(decodeAttempt({ ...input, provider: 'google', messages: [{ id: 'g', final: true,
    usage: { promptTokenCount: 9, cachedContentTokenCount: 8, thoughtsTokenCount: 3, candidatesTokenCount: 2 } }] }).rows[0].totalTokens, 14);
  for (const bad of [{ prompt: 'private' }, { messages: [message, first] }, { messages: [{ ...first, content: 'private' }] },
    ...[{ ...usage, text: 'private' }, { ...usage, total_tokens: 5 }, { ...usage, input_tokens_details: { cached_tokens: 50 } },
      { input_tokens: 5 }].map(usage => ({ messages: [{ ...message, usage }] }))])
    assert.throws(() => decodeAttempt({ ...input, ...bad }));
});

test('unrecognised providers can record attempts without guessing a counter format', async t => {
  const [outbox, hub] = files(t);
  const packet = { ...input, provider: 'future-provider', model: 'unpriced' };
  assert.throws(() => decodeAttempt(packet), /Unknown counter format/);
  const { tree } = await ingestAttempt({ ...packet, messages: [{ id: 'm', final: true, usage: null }] }, outbox, hub);
  assert.equal(tree.attempts, 1);
  assert.ok(tree.labels.includes('unsupported-provider'));
  assert.equal(tree.observed.pricedSubtotalUsd, null);
  assert.equal(tree.costCoverage, 'unavailable');
});

test('a hard token cap, like a hard cost budget, blocks while an attempt has no usage or a stream is unfinished', async t => {
  const tokens = { enforcement: 'hard', providerEnforceable: true, limitTokens: 1000 } as const;
  const cost = { enforcement: 'hard', limitUsd: 100 } as const;
  const cases = [
    { label: 'unmetered-attempt' as const, messages: [] },
    { label: 'unfinished-stream' as const, messages: [{ id: 'm', final: false, usage: { input_tokens: 2, output_tokens: 1 } }] },
  ];
  for (const { label, messages } of cases) {
    const [outbox, hub] = files(t);
    await ingestAttempt({ ...input, provider: 'anthropic', model: 'claude-opus-5-5', messages }, outbox, hub);
    const { task } = HubMeterStore.readReports(hub, 'child');
    assert.ok(task.coverage.labels.includes(label), label);
    assert.equal(evaluateCostBudget(cost, task).action, 'block', label);
    const decision = evaluateTokenBudget(tokens, task);
    assert.deepEqual([decision.action, decision.status, decision.coverageIncomplete], ['block', 'incomplete-coverage', true], label);
    assert.ok(decision.reasons.includes(label), label);
    // An advisory cap goes on, and says why.
    assert.ok(evaluateTokenBudget({ ...tokens, enforcement: 'advisory' }, task).warnings.includes(label), label);
  }
  // Records of a provider the meter cannot decode are left out of the total too.
  const [outbox, hub] = files(t);
  await ingestAttempt(input, outbox, hub);
  const { task } = HubMeterStore.readReports(hub, 'child');
  assert.equal(evaluateTokenBudget(tokens, task).action, 'allow');
  const unsupported = { ...task, coverage: { ...task.coverage, labels: [...task.coverage.labels, 'unsupported-provider' as const] } };
  assert.equal(evaluateTokenBudget(tokens, unsupported).action, 'block');
});
