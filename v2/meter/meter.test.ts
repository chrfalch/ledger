import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { usdCost } from '../../tools/ledger/cost.js';
import {
  createInProcessTransport,
  evaluateCostBudget,
  evaluateTaskBudget,
  evaluateTimeBudget,
  evaluateTokenBudget,
  extractUsageRecord,
  fromLegacyMeterEvent,
  HubMeterStore,
  LocalMeterJournal,
  normalizeSourceEvent,
  roundUsd,
  type Attribution,
  type MeterUploadAck,
  type MeterUploadBatch,
  type MeterUploadTransport,
} from './index.js';

const BASE_TIME = Date.parse('2026-12-16T10:00:00.000Z');

function attr(overrides: Partial<Attribution> = {}): Attribution {
  return {
    taskId: 'task-research',
    runId: 'run-1',
    attemptId: 'att-1',
    sessionId: 'sess-1',
    workflowVersion: 'wf-v1',
    installation: 'inst-worker-1',
    ...overrides,
  };
}

test('extracts synthetic provider messages with v1 pricing semantics and strips raw transcript text', () => {
  // Anthropic with split 5m/1h cache writes on priced Opus.
  const opusRaw = {
    provider: 'anthropic' as const,
    transcriptId: 'tx-1',
    messageId: 'msg-opus-1',
    model: 'claude-opus-5-5-20261101',
    observedAt: BASE_TIME,
    attribution: attr(),
    usage: {
      input_tokens: 100_000,
      output_tokens: 20_000,
      cache_read_input_tokens: 200_000,
      cache_creation: {
        ephemeral_5m_input_tokens: 50_000,
        ephemeral_1h_input_tokens: 10_000,
      },
    },
    // Upstream raw fields that must never survive extraction.
    content: [{ type: 'text', text: 'PRIVATE_CANARY_TRANSCRIPT_TEXT' }],
    prompt: 'SECRET_PROMPT_BODY',
  };
  const opus = extractUsageRecord(opusRaw);
  const expectedOpusCost = usdCost('claude-opus-5-5-20261101', {
    input: 100_000,
    output: 20_000,
    cacheRead: 200_000,
    cacheWrite5m: 50_000,
    cacheWrite1h: 10_000,
  });
  assert.equal(opus.costStatus, 'priced');
  assert.equal(opus.usdCost, roundUsd(expectedOpusCost!));
  assert.equal(opus.totalTokens, 380_000);
  assert.equal(JSON.stringify(opus).includes('PRIVATE_CANARY_TRANSCRIPT_TEXT'), false);
  assert.equal(JSON.stringify(opus).includes('SECRET_PROMPT_BODY'), false);

  // Haiku longPrompt > 100k applies v1's 5x factor identically.
  const haikuLong = extractUsageRecord({
    provider: 'anthropic',
    transcriptId: 'tx-1',
    messageId: 'msg-haiku-long',
    model: 'claude-haiku-5-5',
    observedAt: BASE_TIME + 1000,
    attribution: attr(),
    usage: { input_tokens: 120_000, output_tokens: 10_000, cache_read_input_tokens: 0 },
  });
  const expectedHaiku = usdCost('claude-haiku-5-5', {
    input: 120_000,
    output: 10_000,
    cacheRead: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
  });
  assert.equal(haikuLong.usdCost, roundUsd(expectedHaiku!));
  assert.equal(haikuLong.usdCost, 0.085);

  // OpenAI / Codex: cached_input_tokens excluded from uncached input; unpriced model labeled unpriced.
  const codex = extractUsageRecord({
    provider: 'openai',
    transcriptId: 'tx-codex-1',
    messageId: 'resp-1',
    model: 'gpt-6.3-astra',
    observedAt: BASE_TIME + 2000,
    attribution: attr({ delegateRole: 'implementer' }),
    usage: { input_tokens: 50_000, output_tokens: 5_000, cached_input_tokens: 20_000 },
  });
  assert.deepEqual(codex.usage, { input: 30_000, output: 5_000, cacheRead: 20_000, cacheWrite5m: 0, cacheWrite1h: 0 });
  assert.equal(codex.totalTokens, 55_000);
  assert.equal(codex.costStatus, 'unpriced');
  assert.equal(codex.usdCost, null);

  // Google / Gemini: cachedContentTokenCount excluded from promptTokenCount; unpriced.
  const gemini = extractUsageRecord({
    provider: 'google',
    transcriptId: 'tx-gem-1',
    messageId: 'req-gem-1',
    model: 'gemini-4-neon',
    observedAt: BASE_TIME + 3000,
    attribution: attr({ delegateRole: 'reviewer' }),
    usage: { promptTokenCount: 40_000, candidatesTokenCount: 4_000, thoughtsTokenCount: 1_000, cachedContentTokenCount: 10_000 },
  });
  assert.deepEqual(gemini.usage, { input: 30_000, output: 5_000, cacheRead: 10_000, cacheWrite5m: 0, cacheWrite1h: 0 });
  assert.equal(gemini.costStatus, 'unpriced');

  // Missing usage produces an explicit missing-usage record rather than being dropped.
  const missing = extractUsageRecord({
    provider: 'openai',
    transcriptId: 'tx-codex-1',
    messageId: 'resp-missing',
    model: 'gpt-6.3-astra',
    observedAt: BASE_TIME + 4000,
    attribution: attr(),
    usage: null,
  });
  assert.equal(missing.usageStatus, 'missing');
  assert.equal(missing.costStatus, 'missing-usage');
  assert.equal(missing.totalTokens, 0);
  assert.equal(missing.usdCost, null);
});

test('deduplicates stably across streamed snapshots, retries, context resets, and delegates', async () => {
  const hub = HubMeterStore.memory();
  const journal = LocalMeterJournal.memory('inst-worker-1');
  const transport = createInProcessTransport(hub, { now: () => BASE_TIME + 60_000 });

  try {
    // 1. Streamed partial snapshot -> final snapshot -> out-of-order stale partial replay.
    const partial = extractUsageRecord({
      provider: 'anthropic',
      transcriptId: 'sess-1',
      messageId: 'msg-stream-1',
      model: 'claude-sonnet-5-5',
      observedAt: BASE_TIME + 1_000,
      streamSeq: 1,
      isFinal: false,
      attribution: attr({ sessionId: 'sess-1', attemptId: 'att-1' }),
      usage: { input_tokens: 10_000, output_tokens: 200 },
    });
    const finalSnap = extractUsageRecord({
      provider: 'anthropic',
      transcriptId: 'sess-1',
      messageId: 'msg-stream-1',
      model: 'claude-sonnet-5-5',
      observedAt: BASE_TIME + 2_000,
      streamSeq: 3,
      isFinal: true,
      attribution: attr({ sessionId: 'sess-1', attemptId: 'att-1' }),
      usage: { input_tokens: 10_000, output_tokens: 2_000 },
    });
    assert.equal(journal.recordUsage(partial), 'inserted');
    assert.equal(journal.recordUsage(finalSnap), 'updated');
    // Stale partial replay must be ignored and never regress final usage.
    assert.equal(journal.recordUsage(partial), 'duplicate');

    // 2. Context reset produces a new session/transcript under the same task.
    const afterReset = extractUsageRecord({
      provider: 'anthropic',
      transcriptId: 'sess-2',
      messageId: 'msg-reset-1',
      model: 'claude-sonnet-5-5',
      observedAt: BASE_TIME + 20_000,
      attribution: attr({ sessionId: 'sess-2', attemptId: 'att-2' }),
      usage: { input_tokens: 5_000, output_tokens: 1_000 },
    });
    assert.equal(journal.recordUsage(afterReset), 'inserted');

    // 3. Delegated child task + subagent transcript.
    const childSubagent = extractUsageRecord({
      provider: 'anthropic',
      transcriptId: 'sess-2/sub-impl',
      messageId: 'msg-sub-1',
      model: 'claude-sonnet-5-5',
      observedAt: BASE_TIME + 25_000,
      attribution: attr({
        taskId: 'task-child',
        parentTaskId: 'task-research',
        sessionId: 'sess-2',
        attemptId: 'att-2',
        delegateRole: 'implementer',
      }),
      usage: { input_tokens: 4_000, output_tokens: 500 },
    });
    assert.equal(journal.recordUsage(childSubagent), 'inserted');

    // 4. Shared transcript message re-observed from delegate hook: same immutable key -> deduped once.
    const sharedReobserved = extractUsageRecord({
      provider: 'anthropic',
      transcriptId: 'sess-2',
      messageId: 'msg-reset-1',
      model: 'claude-sonnet-5-5',
      observedAt: BASE_TIME + 26_000,
      attribution: attr({
        taskId: 'task-child',
        parentTaskId: 'task-research',
        sessionId: 'sess-2',
        attemptId: 'att-2',
        delegateRole: 'implementer',
      }),
      usage: { input_tokens: 5_000, output_tokens: 1_000 },
    });
    assert.equal(journal.recordUsage(sharedReobserved), 'duplicate');

    // 5. Overlapping attempt intervals + legacy v1 question event gaining an answer.
    journal.recordEvent(normalizeSourceEvent({
      sourceEventId: 'ev-att-1',
      taskId: 'task-research',
      kind: 'attempt',
      at: BASE_TIME,
      startedAt: BASE_TIME,
      endedAt: BASE_TIME + 30_000,
      sessionId: 'sess-1',
      attemptId: 'att-1',
      workflowVersion: 'wf-v1',
      attemptStatus: 'completed',
    }));
    journal.recordEvent(normalizeSourceEvent({
      sourceEventId: 'ev-att-2-overlap',
      taskId: 'task-child',
      parentTaskId: 'task-research',
      kind: 'attempt',
      at: BASE_TIME + 15_000,
      startedAt: BASE_TIME + 15_000,
      endedAt: BASE_TIME + 45_000,
      sessionId: 'sess-2',
      attemptId: 'att-2',
      delegateRole: 'implementer',
      workflowVersion: 'wf-v1',
      attemptStatus: 'completed',
    }));
    const legacyQ = fromLegacyMeterEvent(
      'ev-legacy-q1',
      'task-research',
      { kind: 'question', at: '2026-12-16T10:00:05.000Z', session: 'sess-1' },
      { runId: 'run-1', workflowVersion: 'wf-v1' },
    );
    assert.equal(journal.recordEvent(legacyQ), 'inserted');

    await journal.uploadPending(transport, { now: () => BASE_TIME + 60_000 });

    // Re-ingest a stale partial directly on hub + answer update for legacy question.
    const replayAck = hub.ingest({
      batchId: 'manual-replay-1',
      installation: 'inst-worker-1',
      usage: [partial, finalSnap],
      events: [
        fromLegacyMeterEvent(
          'ev-legacy-q1',
          'task-research',
          { kind: 'question', at: '2026-12-16T10:00:05.000Z', answered: '2026-12-16T10:00:15.000Z', session: 'sess-1' },
          { runId: 'run-1', workflowVersion: 'wf-v1' },
        ),
      ],
    });
    assert.equal(replayAck.deduplicatedUsage, 2);
    assert.equal(replayAck.updatedEvents, 1);

    // Conflicting model on the same immutable message identity must fail loudly.
    assert.throws(() => {
      hub.ingest({
        batchId: 'conflict-1',
        installation: 'inst-worker-1',
        usage: [
          extractUsageRecord({
            provider: 'anthropic',
            transcriptId: 'sess-1',
            messageId: 'msg-stream-1',
            model: 'claude-opus-5-5',
            observedAt: BASE_TIME + 3_000,
            attribution: attr(),
            usage: { input_tokens: 10_000, output_tokens: 2_000 },
          }),
        ],
        events: [],
      });
    }, /Conflicting model/);

    const report = hub.report('task-research');
    assert.deepEqual(report.includedTaskIds, ['task-research', 'task-child']);
    // 12,000 (msg-stream-1 final) + 6,000 (msg-reset-1 once) + 4,500 (msg-sub-1) = 22,500 tokens.
    assert.equal(report.observed.messages, 3);
    assert.equal(report.observed.totalTokens, 22_500);
    assert.equal(report.byDelegateRole.main.totalTokens, 18_000);
    assert.equal(report.byDelegateRole.implementer.totalTokens, 4_500);
    assert.equal(report.bySession['sess-1'].totalTokens, 12_000);
    assert.equal(report.bySession['sess-2'].totalTokens, 10_500);
    // [0..30s] U [15s..45s] merges to 45s instead of double-counting 60s.
    assert.equal(report.activeDurationMs, 45_000);
    assert.equal(report.events.questions, 1);
    assert.equal(report.events.answeredQuestions, 1);
    assert.equal(report.coverage.status, 'complete');
    assert.deepEqual(report.coverage.labels, []);
  } finally {
    journal.close();
    hub.close();
  }
});

test('durable local upload retry survives lost replies and disk reopen, and hub serves offline reports', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ledger-v2-meter-'));
  const localPath = path.join(dir, 'worker-local.sqlite');
  const hubPath = path.join(dir, 'hub.sqlite');
  const unrelatedPath = path.join(dir, 'unrelated.sqlite');

  try {
    // Reject unrelated SQLite files and empty files without modifying them.
    const otherDb = new DatabaseSync(unrelatedPath);
    otherDb.exec('CREATE TABLE foreign_table (id INTEGER PRIMARY KEY) STRICT;');
    otherDb.close();
    assert.throws(() => HubMeterStore.open(unrelatedPath), /unrelated or incompatible/);
    assert.throws(() => LocalMeterJournal.open(unrelatedPath, 'inst-w1'), /unrelated or incompatible/);

    const emptyPath = path.join(dir, 'empty.sqlite');
    writeFileSync(emptyPath, '');
    assert.throws(() => HubMeterStore.open(emptyPath), /unrelated or incompatible/);

    let local = LocalMeterJournal.open(localPath, 'inst-w1');
    let hub = HubMeterStore.open(hubPath);

    const partialMsg = extractUsageRecord({
      provider: 'anthropic',
      transcriptId: 'tx-disk-1',
      messageId: 'msg-1',
      model: 'claude-opus-5-5',
      observedAt: BASE_TIME,
      streamSeq: 1,
      isFinal: false,
      attribution: attr({ installation: 'inst-w1', taskId: 'task-disk' }),
      usage: { input_tokens: 100_000, output_tokens: 10_000 },
    });
    local.recordUsage(partialMsg);
    assert.equal(local.pending().usage.length, 1);

    // Phase 1: Hub commits the batch, then the reply is lost before worker receives ack.
    const dropReplyTransport: MeterUploadTransport = {
      upload(batch: MeterUploadBatch): MeterUploadAck {
        hub.ingest(batch, { now: () => BASE_TIME + 5_000 });
        throw new Error('simulated lost ack reply');
      },
    };
    await assert.rejects(() => local.uploadPending(dropReplyTransport), /simulated lost ack reply/);
    assert.equal(local.pending().usage.length, 1);

    // Reopen worker journal from disk after crash/restart and retry idempotently.
    local.close();
    local = LocalMeterJournal.open(localPath, 'inst-w1');
    assert.equal(local.pending().usage.length, 1);

    const reliableTransport = createInProcessTransport(hub, { now: () => BASE_TIME + 10_000 });
    const retryRes = await local.uploadPending(reliableTransport, { now: () => BASE_TIME + 10_000 });
    assert.equal(retryRes.uploadedUsage, 1);
    assert.equal(retryRes.pendingUsage, 0);
    assert.ok(retryRes.ackId);

    // Phase 2: Final streamed snapshot arrives AFTER partial snapshot was uploaded -> marks dirty & re-uploads.
    const finalMsg = extractUsageRecord({
      provider: 'anthropic',
      transcriptId: 'tx-disk-1',
      messageId: 'msg-1',
      model: 'claude-opus-5-5',
      observedAt: BASE_TIME + 12_000,
      streamSeq: 2,
      isFinal: true,
      attribution: attr({ installation: 'inst-w1', taskId: 'task-disk' }),
      usage: { input_tokens: 100_000, output_tokens: 25_000 },
    });
    assert.equal(local.recordUsage(finalMsg), 'updated');
    assert.equal(local.pending().usage.length, 1);
    await local.uploadPending(reliableTransport, { now: () => BASE_TIME + 15_000 });
    assert.equal(local.pending().usage.length, 0);

    // Retire worker completely (offline) and verify second device reads exact report after hub reopen.
    local.close();
    rmSync(localPath, { force: true });
    hub.close();

    hub = HubMeterStore.open(hubPath);
    const offlineReport = hub.report('task-disk');
    assert.equal(offlineReport.observed.messages, 1);
    assert.equal(offlineReport.observed.usage.output, 25_000);
    assert.equal(offlineReport.observed.totalTokens, 125_000);
    assert.equal(offlineReport.observed.usdCost, 0.9);
    assert.equal(offlineReport.coverage.status, 'complete');

    // Verify no raw prompt content leaked into the SQLite file on disk.
    const rawBytes = readFileSync(hubPath);
    assert.equal(rawBytes.includes('PRIVATE_CANARY'), false);
    hub.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('tracks missing-cost coverage, observed-vs-estimated separation, and offline upload gaps', async () => {
  const hub = HubMeterStore.memory();
  const journal = LocalMeterJournal.memory('inst-mix');
  const transport = createInProcessTransport(hub, { now: () => BASE_TIME + 5_000 });

  try {
    // 1. Priced Claude message: $0.60 (100k input @ $4/M + 10k output @ $20/M).
    journal.recordUsage(extractUsageRecord({
      provider: 'anthropic',
      transcriptId: 's-1',
      messageId: 'm-priced',
      model: 'claude-opus-5-5',
      observedAt: BASE_TIME,
      attribution: attr({ installation: 'inst-mix', taskId: 'task-cov' }),
      usage: { input_tokens: 100_000, output_tokens: 10_000 },
    }));
    // 2. Unpriced Codex message.
    journal.recordUsage(extractUsageRecord({
      provider: 'openai',
      transcriptId: 's-2',
      messageId: 'm-unpriced',
      model: 'gpt-6.3-astra',
      observedAt: BASE_TIME + 1_000,
      attribution: attr({ installation: 'inst-mix', taskId: 'task-cov', sessionId: 's-2' }),
      usage: { input_tokens: 80_000, output_tokens: 10_000 },
    }));
    // 3. Missing-usage message.
    journal.recordUsage(extractUsageRecord({
      provider: 'google',
      transcriptId: 's-3',
      messageId: 'm-missing',
      model: 'gemini-4-neon',
      observedAt: BASE_TIME + 2_000,
      attribution: attr({ installation: 'inst-mix', taskId: 'task-cov', sessionId: 's-3' }),
      usage: null,
    }));
    // 4. Separate estimate record — must never mix into observed usage/cost!
    journal.recordUsage(extractUsageRecord({
      provider: 'anthropic',
      transcriptId: 's-est',
      messageId: 'm-estimate',
      model: 'claude-opus-5-5',
      observedAt: BASE_TIME + 3_000,
      observationKind: 'estimated',
      attribution: attr({ installation: 'inst-mix', taskId: 'task-cov', sessionId: 's-est' }),
      usage: { input_tokens: 500_000, output_tokens: 50_000 },
    }));
    // 5. Failed and unresolved attempts.
    journal.recordEvent(normalizeSourceEvent({
      sourceEventId: 'att-fail-1',
      taskId: 'task-cov',
      kind: 'attempt',
      at: BASE_TIME + 4_000,
      attemptId: 'att-failed',
      attemptStatus: 'failed',
      workflowVersion: 'wf-v1',
    }));
    journal.recordEvent(normalizeSourceEvent({
      sourceEventId: 'att-unres-1',
      taskId: 'task-cov',
      kind: 'attempt',
      at: BASE_TIME + 4_500,
      attemptId: 'att-unresolved',
      attemptStatus: 'unresolved',
      workflowVersion: 'wf-v1',
    }));

    // Upload only 2 records first so pendingRemainingByTask records an unuploaded offline gap on the hub.
    const partialUpload = await journal.uploadPending(transport, { batchSize: 2, now: () => BASE_TIME + 5_000 });
    assert.equal(partialUpload.pendingUsage + partialUpload.pendingEvents, 4);

    const midReport = hub.report('task-cov');
    assert.equal(midReport.coverage.unuploadedOfflineGaps.length, 1);
    assert.equal(midReport.coverage.unuploadedOfflineGaps[0].pendingRecords, 4);
    assert.ok(midReport.coverage.labels.includes('unuploaded-offline-gap'));

    // Flush remaining local records -> hub clears the batch-pending offline gap.
    await journal.uploadPending(transport, { now: () => BASE_TIME + 6_000 });
    // Explicitly record a second worker's offline gap.
    hub.recordOfflineGap({
      installation: 'inst-offline-laptop',
      taskId: 'task-cov',
      pendingRecords: 3,
      reason: 'worker-offline-before-ack',
      observedAt: BASE_TIME + 7_000,
    });

    const report = hub.report('task-cov');
    assert.equal(report.observed.usdCost, 0.6);
    assert.equal(report.estimated.usdCost, 3);
    assert.equal(report.observed.pricedTokens, 110_000);
    assert.equal(report.observed.unpricedTokens, 90_000);
    assert.equal(report.observed.totalTokens, 200_000);
    assert.equal(report.coverage.status, 'partial');
    assert.equal(report.coverage.pricedTokenRatio, 0.55);
    assert.deepEqual(report.coverage.unpricedModels, ['gpt-6.3-astra']);
    assert.equal(report.coverage.missingUsageCount, 1);
    assert.deepEqual(report.coverage.failedAttempts, ['att-failed']);
    assert.deepEqual(report.coverage.unresolvedAttempts, ['att-unresolved']);
    assert.equal(report.coverage.unuploadedOfflineGaps.length, 1);
    assert.deepEqual(report.coverage.labels, [
      'unknown-price',
      'unmetered-attempt',
      'missing-usage',
      'unuploaded-offline-gap',
      'failed-attempt',
      'unresolved-attempt',
    ]);
  } finally {
    journal.close();
    hub.close();
  }
});

test('enforces task budget decisions for time boxes, token ceilings, and cost coverage rules', () => {
  const hub = HubMeterStore.memory();
  try {
    // Seed a task with $0.60 observed priced usage + $5.00 excluded estimate.
    hub.ingest({
      batchId: 'b-budget-1',
      installation: 'inst-1',
      usage: [
        extractUsageRecord({
          provider: 'anthropic',
          transcriptId: 's-1',
          messageId: 'm-1',
          model: 'claude-opus-5-5',
          observedAt: BASE_TIME,
          attribution: attr({ taskId: 'task-budget', installation: 'inst-1' }),
          usage: { input_tokens: 100_000, output_tokens: 10_000 },
        }),
        extractUsageRecord({
          provider: 'anthropic',
          transcriptId: 's-est',
          messageId: 'm-est',
          model: 'claude-opus-5-5',
          observedAt: BASE_TIME + 1000,
          observationKind: 'estimated',
          attribution: attr({ taskId: 'task-budget', installation: 'inst-1' }),
          usage: { input_tokens: 1_000_000, output_tokens: 50_000 },
        }),
      ],
      events: [],
    });
    const cleanReport = hub.report('task-budget');

    // 1. Time box: pinned start across resets/moves; stops at expiry and requires explicit extension.
    const beforeExpiry = evaluateTimeBudget(
      { clockBasis: 'monotonic-ms', firstExecutionAt: BASE_TIME, limitMs: 3_600_000 },
      BASE_TIME + 3_000_000,
    );
    assert.equal(beforeExpiry.action, 'allow');
    assert.equal(beforeExpiry.remainingMs, 600_000);
    assert.equal(beforeExpiry.overrunMs, 0);

    const expired = evaluateTimeBudget(
      { clockBasis: 'monotonic-ms', firstExecutionAt: BASE_TIME, limitMs: 3_600_000 },
      BASE_TIME + 3_720_000,
    );
    assert.equal(expired.status, 'expired');
    assert.equal(expired.action, 'stop-and-checkpoint');
    assert.equal(expired.checkpointRequested, true);
    assert.equal(expired.requiresExtensionToResume, true);
    assert.equal(expired.overrunMs, 120_000);

    const extended = evaluateTimeBudget(
      {
        clockBasis: 'monotonic-ms',
        firstExecutionAt: BASE_TIME,
        limitMs: 3_600_000,
        extensions: [
          {
            extensionId: 'ext-1',
            addedMs: 1_800_000,
            approvedAt: BASE_TIME + 3_725_000,
            approvedBy: 'operator-1',
            reason: 'Finish final verification',
          },
        ],
      },
      BASE_TIME + 3_730_000,
    );
    assert.equal(extended.action, 'allow');
    assert.equal(extended.effectiveLimitMs, 5_400_000);
    assert.equal(extended.remainingMs, 1_670_000);

    assert.throws(
      () => evaluateTimeBudget({ clockBasis: 'monotonic-ms', firstExecutionAt: BASE_TIME, limitMs: 1_000 }, BASE_TIME - 1),
      /precedes firstExecutionAt/,
    );

    // 2. Token budget: refuse hard cap when provider cannot enforce it; allow when enforceable and under limit.
    const refusedHardTokens = evaluateTokenBudget(
      { limitTokens: 500_000, enforcement: 'hard', providerEnforceable: false },
      cleanReport,
    );
    assert.equal(refusedHardTokens.status, 'refused-unenforceable');
    assert.equal(refusedHardTokens.action, 'refuse');
    assert.equal(refusedHardTokens.observedTokens, 110_000);
    assert.equal(refusedHardTokens.estimatedTokensExcluded, 1_050_000);

    const allowedHardTokens = evaluateTokenBudget(
      { limitTokens: 500_000, enforcement: 'hard', providerEnforceable: true },
      cleanReport,
    );
    assert.equal(allowedHardTokens.action, 'allow');

    const advisoryTokensExceeded = evaluateTokenBudget(
      { limitTokens: 100_000, enforcement: 'advisory', providerEnforceable: false },
      cleanReport,
    );
    assert.equal(advisoryTokensExceeded.status, 'exceeded');
    assert.equal(advisoryTokensExceeded.action, 'allow-with-warning');

    // 3. Cost budget: refuse subscription-capacity inference; allow clean spend under limit (ignoring estimate).
    const refusedSubCap = evaluateCostBudget(
      { limitUsd: 10, enforcement: 'advisory', purpose: 'subscription-capacity' },
      cleanReport,
    );
    assert.equal(refusedSubCap.status, 'refused-subscription-inference');
    assert.equal(refusedSubCap.action, 'refuse');

    const cleanCostOk = evaluateCostBudget(
      { limitUsd: 1.0, enforcement: 'hard' },
      cleanReport,
    );
    assert.equal(cleanCostOk.action, 'allow');
    assert.equal(cleanCostOk.observedCostUsd, 0.6);
    assert.equal(cleanCostOk.estimatedCostUsdExcluded, 5);

    // Add an unpriced Codex message -> cost coverage becomes partial -> hard USD cap fails closed, advisory warns!
    hub.ingest({
      batchId: 'b-budget-2',
      installation: 'inst-1',
      usage: [
        extractUsageRecord({
          provider: 'openai',
          transcriptId: 's-codex',
          messageId: 'm-codex-1',
          model: 'gpt-6.3-astra',
          observedAt: BASE_TIME + 5_000,
          attribution: attr({ taskId: 'task-budget', installation: 'inst-1' }),
          usage: { input_tokens: 40_000, output_tokens: 10_000 },
        }),
      ],
      events: [],
    });
    const partialReport = hub.report('task-budget');

    const hardCostPartial = evaluateCostBudget({ limitUsd: 1.0, enforcement: 'hard' }, partialReport);
    assert.equal(hardCostPartial.status, 'incomplete-cost-coverage');
    assert.equal(hardCostPartial.action, 'block');
    assert.ok(hardCostPartial.reasons.includes('unknown-price'));

    // An unpriced model still has exact observed tokens, so a provider-enforceable hard token cap stays allowed.
    const hardTokensWithUnpriced = evaluateTokenBudget(
      { limitTokens: 500_000, enforcement: 'hard', providerEnforceable: true },
      partialReport,
    );
    assert.equal(hardTokensWithUnpriced.action, 'allow');
    assert.equal(hardTokensWithUnpriced.observedTokens, 160_000);

    const advisoryCostPartial = evaluateCostBudget({ limitUsd: 1.0, enforcement: 'advisory' }, partialReport);
    assert.equal(advisoryCostPartial.status, 'within-limit-incomplete-coverage');
    assert.equal(advisoryCostPartial.action, 'allow-with-warning');

    // Even with incomplete coverage, an already-exceeded observed spend blocks immediately.
    const hardCostExceeded = evaluateCostBudget({ limitUsd: 0.5, enforcement: 'hard' }, partialReport);
    assert.equal(hardCostExceeded.status, 'exceeded');
    assert.equal(hardCostExceeded.action, 'block');

    // Combined decision honours precedence (refuse > stop-and-checkpoint > block > allow-with-warning > allow).
    const combined = evaluateTaskBudget({
      report: partialReport,
      now: BASE_TIME + 4_000_000,
      policy: {
        time: { clockBasis: 'utc-wall-ms', firstExecutionAt: BASE_TIME, limitMs: 3_600_000 },
        tokens: { limitTokens: 500_000, enforcement: 'hard', providerEnforceable: true },
        cost: { limitUsd: 1.0, enforcement: 'hard' },
      },
    });
    assert.equal(combined.dispatchAllowed, false);
    assert.equal(combined.action, 'stop-and-checkpoint');
    assert.equal(combined.checkpointRequested, true);
    assert.ok(combined.reasons.includes('time-box-expired'));
    assert.ok(combined.reasons.includes('hard-cost-cap-incomplete-coverage'));
  } finally {
    hub.close();
  }
});

function treeUsage(taskId: string, parentTaskId: string | undefined, attemptId: string, tokens: number) {
  return extractUsageRecord({
    provider: 'anthropic', model: 'claude-sonnet-5-5', transcriptId: 'tree',
    messageId: attemptId, observedAt: BASE_TIME, usage: { input_tokens: tokens, output_tokens: 0 },
    attribution: attr({ taskId, parentTaskId, attemptId }),
  });
}

test('moved retries and their events and offline gaps stay with the recorded parent', t => {
  const hub = HubMeterStore.memory();
  t.after(() => hub.close());
  const usage = [treeUsage('child', 'A', 'first', 15), treeUsage('child', 'B', 'retry', 16)];
  const batch = {
    installation: attr().installation, batchId: 'move', usage,
    events: usage.map(({ taskId, parentTaskId, attemptId }, i) => normalizeSourceEvent({
      taskId, parentTaskId, attemptId, kind: 'attempt', sourceEventId: attemptId,
      at: BASE_TIME, startedAt: BASE_TIME, endedAt: BASE_TIME + i + 1,
      attemptStatus: i ? 'completed' : 'failed',
    })),
  };
  hub.ingest(batch);
  hub.ingest(batch);
  const gap = { installation: batch.installation, taskId: 'child', pendingRecords: 2,
    observedAt: BASE_TIME, reason: 'offline' };
  hub.recordOfflineGap({ ...gap, parentTaskId: 'B' });
  const a = hub.report('A');
  const b = hub.report('B');
  assert.deepEqual([a.observed.totalTokens, b.observed.totalTokens], [15, 16]);
  assert.deepEqual([a.activeDurationMs, b.activeDurationMs], [1, 2]);
  assert.deepEqual(a.coverage.failedAttempts, ['first']);
  assert.deepEqual(b.coverage.failedAttempts, []);
  assert.equal(a.coverage.unuploadedOfflineGaps.length, 0);
  assert.equal(b.coverage.unuploadedOfflineGaps.length, 1);
  hub.recordOfflineGap(gap);
  assert.equal(hub.report('B').coverage.unuploadedOfflineGaps.length, 0);
  assert.ok(hub.report('A').coverage.labels.includes('ambiguous-parent'));
  assert.equal(hub.report('child').coverage.unuploadedOfflineGaps.length, 1);
  hub.ingest({ ...batch, pendingRemainingByTask: { child: 1 } });
  assert.equal(hub.report('child').coverage.unuploadedOfflineGaps[0].parentTaskId, null);
  hub.ingest({ ...batch, pendingRemainingByTask: { child: 0 } });
  assert.equal(hub.report('A').coverage.status, 'complete');
  hub.ingest({ ...batch, usage: [treeUsage('child', undefined, 'standalone', 7)], events: [] });
  assert.equal(hub.report('child').observed.totalTokens, 38);
  assert.equal(hub.report('A').observed.totalTokens, 15);
  assert.equal(hub.report('B').observed.totalTokens, 16);
});

test('a moved task’s descendants roll up once to a common ancestor, never to either branch', t => {
  const hub = HubMeterStore.memory();
  t.after(() => hub.close());
  hub.ingest({
    installation: attr().installation, batchId: 'nested', events: [],
    usage: [
      treeUsage('A', 'root', 'a', 1), treeUsage('B', 'other', 'b', 2),
      treeUsage('other', 'root', 'other', 3),
      treeUsage('child', 'A', 'first', 15), treeUsage('child', 'B', 'retry', 16),
      treeUsage('grandchild', 'child', 'nested', 30),
    ],
  });
  const a = hub.report('A');
  assert.deepEqual(a.includedTaskIds, ['A', 'child']);
  assert.equal(a.observed.totalTokens, 16);
  assert.equal(hub.report('B').observed.totalTokens, 18);
  assert.equal(a.coverage.status, 'partial');
  assert.ok(a.coverage.labels.includes('ambiguous-parent'));
  assert.equal(evaluateTokenBudget({
    enforcement: 'hard', providerEnforceable: true, limitTokens: 100,
  }, a).status, 'incomplete-coverage');
  assert.equal(hub.report('child', { includeTree: false }).observed.totalTokens, 31);
  assert.equal(hub.report('child').observed.totalTokens, 61);
  assert.equal(hub.report('root').observed.totalTokens, 67);
  assert.equal(hub.report('root').coverage.status, 'complete');
});
