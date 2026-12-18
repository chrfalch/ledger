import { tokensOf, usdCost, type Usage } from '../../tools/ledger/cost.js';
import { meterEventIn, type MeterEvent } from '../../tools/ledger/meter-log.js';

export type { Usage };

export type ProviderName = 'anthropic' | 'openai' | 'google' | (string & {});
export type ObservationKind = 'observed' | 'estimated';
export type UsageStatus = 'observed' | 'missing';
export type CostStatus = 'priced' | 'unpriced' | 'missing-usage';
export type PriceFn = (model: string, usage: Usage) => number | undefined;

export type Attribution = Readonly<{
  taskId: string;
  parentTaskId?: string;
  runId: string;
  attemptId: string;
  sessionId: string;
  delegateRole?: string;
  workflowVersion: string;
  installation: string;
}>;

/**
 * Synthetic provider usage message input. Any raw prompt/response text fields on an upstream
 * message are intentionally ignored so raw transcripts never cross the extraction boundary.
 */
export type SyntheticUsageMessage = Readonly<{
  provider: ProviderName;
  transcriptId: string;
  messageId: string;
  model: string;
  observedAt: number | string;
  attribution: Attribution;
  usage?: Record<string, unknown> | Usage | null;
  streamSeq?: number;
  isFinal?: boolean;
  observationKind?: ObservationKind;
}>;

/** Structured usage record persisted locally and uploaded to the hub without raw transcript text. */
export type ExtractedUsageRecord = Readonly<{
  dedupKey: string;
  provider: string;
  installation: string;
  transcriptId: string;
  messageId: string;
  model: string;
  observedAt: number;
  streamSeq: number;
  isFinal: boolean;
  observationKind: ObservationKind;
  usageStatus: UsageStatus;
  costStatus: CostStatus;
  usage: Usage;
  totalTokens: number;
  usdCost: number | null;
  taskId: string;
  parentTaskId: string | null;
  runId: string;
  attemptId: string;
  sessionId: string;
  delegateRole: string | null;
  workflowVersion: string;
}>;

export type SourceEventKind = 'stage' | 'question' | 'clear-point' | 'session' | 'attempt';
export type AttemptStatus = 'running' | 'completed' | 'failed' | 'unresolved';

export type SourceMeterEvent = Readonly<{
  sourceEventId: string;
  taskId: string;
  parentTaskId: string | null;
  kind: SourceEventKind;
  at: number;
  answered: number | null;
  startedAt: number | null;
  endedAt: number | null;
  sessionId: string | null;
  runId: string | null;
  attemptId: string | null;
  delegateRole: string | null;
  workflowVersion: string | null;
  stage: string | null;
  outcome: string | null;
  attemptStatus: AttemptStatus | null;
}>;

export const ZERO_USAGE: Usage = Object.freeze({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite5m: 0,
  cacheWrite1h: 0,
});

export function requireId(value: string, label = 'identifier'): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || Buffer.from(value).toString() !== value) {
    throw new Error(`Invalid ${label}`);
  }
  return value;
}

export function optionalId(value: string | null | undefined, label = 'identifier'): string | null {
  if (value === undefined || value === null) return null;
  return requireId(value, label);
}

export function parseTimestampMs(value: number | string, label = 'timestamp'): number {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid ${label}`);
    return value;
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`Invalid ${label}`);
    return parsed;
  }
  throw new Error(`Invalid ${label}`);
}

function tokenCount(value: unknown, label: string): number {
  if (value === undefined || value === null) return 0;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid token count for ${label}`);
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function roundUsd(value: number): number {
  return Number(value.toFixed(9));
}

/**
 * Immutable provider + transcript message identity key per LLP 0009.
 * Stable across hooks, workers, retries, subagent delegates, and context resets.
 */
export function usageDedupKey(
  provider: string,
  installation: string,
  transcriptId: string,
  messageId: string,
): string {
  return JSON.stringify([
    requireId(provider, 'provider'),
    requireId(installation, 'installation'),
    requireId(transcriptId, 'transcriptId'),
    requireId(messageId, 'messageId'),
  ]);
}

export function supportedProvider(provider: string): boolean {
  return provider === 'anthropic' || provider === 'openai' || provider === 'google';
}

function normalizeUsage(provider: string, raw: Record<string, unknown> | Usage | null | undefined): Usage | null {
  if (!supportedProvider(provider) || raw === undefined || raw === null) return null;
  if (!isRecord(raw)) throw new Error('Invalid usage payload');
  if (Object.keys(raw).length === 0) return null;

  // Already normalized v1 Usage shape.
  if ('input' in raw || 'output' in raw || 'cacheRead' in raw || 'cacheWrite5m' in raw || 'cacheWrite1h' in raw) {
    return Object.freeze({
      input: tokenCount(raw.input, 'input'),
      output: tokenCount(raw.output, 'output'),
      cacheRead: tokenCount(raw.cacheRead, 'cacheRead'),
      cacheWrite5m: tokenCount(raw.cacheWrite5m, 'cacheWrite5m'),
      cacheWrite1h: tokenCount(raw.cacheWrite1h, 'cacheWrite1h'),
    });
  }

  // Google / Gemini shape.
  if (provider === 'google') {
    if (!('promptTokenCount' in raw || 'candidatesTokenCount' in raw)) return null;
    const cached = tokenCount(raw.cachedContentTokenCount, 'cachedContentTokenCount');
    const promptTotal = tokenCount(raw.promptTokenCount, 'promptTokenCount');
    const input = Math.max(0, promptTotal - cached);
    const output = tokenCount(raw.candidatesTokenCount, 'candidatesTokenCount')
      + tokenCount(raw.thoughtsTokenCount, 'thoughtsTokenCount');
    return Object.freeze({ input, output, cacheRead: cached, cacheWrite5m: 0, cacheWrite1h: 0 });
  }

  // OpenAI / Codex shape (responses API or chat completions API).
  if (provider === 'openai') {
    if (!('input_tokens' in raw || 'output_tokens' in raw ||
          'prompt_tokens' in raw || 'completion_tokens' in raw)) return null;
    const inputDetails = isRecord(raw.input_tokens_details) ? raw.input_tokens_details : undefined;
    const promptDetails = isRecord(raw.prompt_tokens_details) ? raw.prompt_tokens_details : undefined;
    const cached = tokenCount(
      raw.cached_input_tokens ?? inputDetails?.cached_tokens ?? promptDetails?.cached_tokens,
      'cached_tokens',
    );
    const rawInput = tokenCount(raw.input_tokens ?? raw.prompt_tokens, 'input_tokens');
    const output = tokenCount(raw.output_tokens ?? raw.completion_tokens, 'output_tokens');
    // OpenAI reports total prompt tokens inclusive of cached_tokens; avoid double counting.
    const input = raw.cached_input_tokens !== undefined || inputDetails?.cached_tokens !== undefined || promptDetails?.cached_tokens !== undefined
      ? Math.max(0, rawInput - cached)
      : rawInput;
    return Object.freeze({ input, output, cacheRead: cached, cacheWrite5m: 0, cacheWrite1h: 0 });
  }

  // Anthropic / Claude shape (preserving v1 tools/ledger/report.ts cache_creation 5m/1h semantics).
  if (
    'input_tokens' in raw ||
    'output_tokens' in raw ||
    'cache_read_input_tokens' in raw ||
    'cache_creation_input_tokens' in raw ||
    'cache_creation' in raw
  ) {
    const split = isRecord(raw.cache_creation) ? raw.cache_creation : undefined;
    const hasSplit = split !== undefined && (
      typeof split.ephemeral_5m_input_tokens === 'number' || typeof split.ephemeral_1h_input_tokens === 'number'
    );
    return Object.freeze({
      input: tokenCount(raw.input_tokens, 'input_tokens'),
      output: tokenCount(raw.output_tokens, 'output_tokens'),
      cacheRead: tokenCount(raw.cache_read_input_tokens, 'cache_read_input_tokens'),
      cacheWrite5m: hasSplit
        ? tokenCount(split.ephemeral_5m_input_tokens, 'ephemeral_5m_input_tokens')
        : tokenCount(raw.cache_creation_input_tokens, 'cache_creation_input_tokens'),
      cacheWrite1h: hasSplit ? tokenCount(split.ephemeral_1h_input_tokens, 'ephemeral_1h_input_tokens') : 0,
    });
  }

  return null;
}

/**
 * Extracts a structured, transcript-free usage record from a synthetic provider message,
 * reusing v1 pricing semantics (`tools/ledger/cost.ts`) by default.
 */
export function extractUsageRecord(
  input: SyntheticUsageMessage,
  priceOf: PriceFn = usdCost,
): ExtractedUsageRecord {
  const provider = requireId(input.provider, 'provider');
  const installation = requireId(input.attribution.installation, 'installation');
  const transcriptId = requireId(input.transcriptId, 'transcriptId');
  const messageId = requireId(input.messageId, 'messageId');
  const model = requireId(input.model, 'model');
  const observedAt = parseTimestampMs(input.observedAt, 'observedAt');
  const streamSeq = input.streamSeq === undefined ? 0 : tokenCount(input.streamSeq, 'streamSeq');
  const isFinal = input.isFinal ?? true;
  if (typeof isFinal !== 'boolean') throw new Error('Invalid isFinal flag');
  const observationKind = input.observationKind ?? 'observed';
  if (observationKind !== 'observed' && observationKind !== 'estimated') {
    throw new Error('Invalid observationKind');
  }

  const taskId = requireId(input.attribution.taskId, 'taskId');
  const parentTaskId = optionalId(input.attribution.parentTaskId, 'parentTaskId');
  if (parentTaskId === taskId) throw new Error('Task cannot be its own parent');
  const runId = requireId(input.attribution.runId, 'runId');
  const attemptId = requireId(input.attribution.attemptId, 'attemptId');
  const sessionId = requireId(input.attribution.sessionId, 'sessionId');
  const delegateRole = optionalId(input.attribution.delegateRole, 'delegateRole');
  const workflowVersion = requireId(input.attribution.workflowVersion, 'workflowVersion');

  const parsed = normalizeUsage(provider, input.usage);
  const usageStatus: UsageStatus = parsed === null ? 'missing' : 'observed';
  const usage = parsed ?? ZERO_USAGE;
  const totalTokens = tokensOf(usage);

  let costStatus: CostStatus;
  let cost: number | null;
  if (usageStatus === 'missing') {
    costStatus = 'missing-usage';
    cost = null;
  } else {
    const computed = priceOf(model, usage);
    if (computed === undefined) {
      costStatus = 'unpriced';
      cost = null;
    } else {
      costStatus = 'priced';
      cost = roundUsd(computed);
    }
  }

  return Object.freeze({
    dedupKey: usageDedupKey(provider, installation, transcriptId, messageId),
    provider,
    installation,
    transcriptId,
    messageId,
    model,
    observedAt,
    streamSeq,
    isFinal,
    observationKind,
    usageStatus,
    costStatus,
    usage,
    totalTokens,
    usdCost: cost,
    taskId,
    parentTaskId,
    runId,
    attemptId,
    sessionId,
    delegateRole,
    workflowVersion,
  });
}

/**
 * Decides whether `incoming` should replace `existing` for the same immutable message identity.
 * Rejects immutable identity conflicts (model or observationKind mismatch) and retains the final
 * or newest complete snapshot for streamed updates while ignoring stale/duplicate replays.
 */
export function compareUsageSnapshot(
  existing: ExtractedUsageRecord,
  incoming: ExtractedUsageRecord,
): 'replace' | 'keep' {
  if (
    existing.dedupKey !== incoming.dedupKey ||
    existing.provider !== incoming.provider ||
    existing.installation !== incoming.installation ||
    existing.transcriptId !== incoming.transcriptId ||
    existing.messageId !== incoming.messageId
  ) {
    throw new Error('Dedup key mismatch');
  }
  if (existing.model !== incoming.model) {
    throw new Error(`Conflicting model for ${existing.dedupKey}: ${existing.model} vs ${incoming.model}`);
  }
  if (existing.observationKind !== incoming.observationKind) {
    throw new Error(`Conflicting observation kind for ${existing.dedupKey}`);
  }

  if (existing.provider === 'openai' && existing.messageId === 'codex-cumulative' && existing.model === 'codex-session') {
    const fields = ['input', 'output', 'cacheRead'] as const;
    // Partial prefixes may arrive out of order. A declared final total must
    // dominate every prefix and remain unchanged on subsequent retries.
    const shrank = fields.some(key => incoming.usage[key] < existing.usage[key]);
    const grew = fields.some(key => incoming.usage[key] > existing.usage[key]);
    if ((shrank && grew) || (shrank && incoming.isFinal) || (grew && existing.isFinal))
      throw Error('Conflicting cumulative usage');
  }
  // Final snapshot always wins over a partial snapshot; never regress final -> partial.
  if (existing.isFinal !== incoming.isFinal) {
    return incoming.isFinal ? 'replace' : 'keep';
  }
  // Observed usage beats a missing-usage placeholder.
  if (existing.usageStatus !== incoming.usageStatus) {
    return incoming.usageStatus === 'observed' ? 'replace' : 'keep';
  }
  // Within the same finality, higher stream sequence wins.
  if (incoming.streamSeq !== existing.streamSeq) {
    return incoming.streamSeq > existing.streamSeq ? 'replace' : 'keep';
  }
  // Larger total token count wins (e.g. streamed update without explicit streamSeq).
  if (incoming.totalTokens !== existing.totalTokens) {
    return incoming.totalTokens > existing.totalTokens ? 'replace' : 'keep';
  }
  // Exact same snapshot or older duplicate: keep existing.
  if (
    existing.usage.input === incoming.usage.input &&
    existing.usage.output === incoming.usage.output &&
    existing.usage.cacheRead === incoming.usage.cacheRead &&
    existing.usage.cacheWrite5m === incoming.usage.cacheWrite5m &&
    existing.usage.cacheWrite1h === incoming.usage.cacheWrite1h &&
    existing.costStatus === incoming.costStatus &&
    existing.usdCost === incoming.usdCost
  ) {
    return 'keep';
  }
  return incoming.observedAt > existing.observedAt ? 'replace' : 'keep';
}

export function normalizeSourceEvent(input: {
  sourceEventId: string;
  taskId: string;
  parentTaskId?: string | null;
  kind: SourceEventKind;
  at: number | string;
  answered?: number | string | null;
  startedAt?: number | string | null;
  endedAt?: number | string | null;
  sessionId?: string | null;
  runId?: string | null;
  attemptId?: string | null;
  delegateRole?: string | null;
  workflowVersion?: string | null;
  stage?: string | null;
  outcome?: string | null;
  attemptStatus?: AttemptStatus | null;
}): SourceMeterEvent {
  const sourceEventId = requireId(input.sourceEventId, 'sourceEventId');
  const taskId = requireId(input.taskId, 'taskId');
  const parentTaskId = optionalId(input.parentTaskId, 'parentTaskId');
  if (parentTaskId === taskId) throw new Error('Task cannot be its own parent');
  const at = parseTimestampMs(input.at, 'at');
  const answered = input.answered === undefined || input.answered === null ? null : parseTimestampMs(input.answered, 'answered');
  if (answered !== null && answered < at) throw new Error('answered timestamp precedes event time');
  const startedAt = input.startedAt === undefined || input.startedAt === null ? null : parseTimestampMs(input.startedAt, 'startedAt');
  const endedAt = input.endedAt === undefined || input.endedAt === null ? null : parseTimestampMs(input.endedAt, 'endedAt');
  if (startedAt !== null && endedAt !== null && endedAt < startedAt) {
    throw new Error('endedAt precedes startedAt');
  }

  const kind = input.kind;
  const stage = optionalId(input.stage, 'stage');
  const outcome = optionalId(input.outcome, 'outcome');
  const attemptStatus = input.attemptStatus ?? null;

  if (kind === 'stage' && (stage === null || outcome === null)) {
    throw new Error('Stage event requires stage and outcome');
  }
  if (kind === 'session' && !optionalId(input.sessionId, 'sessionId')) {
    throw new Error('Session event requires sessionId');
  }
  if (kind === 'attempt') {
    if (!optionalId(input.attemptId, 'attemptId')) throw new Error('Attempt event requires attemptId');
    if (
      attemptStatus !== 'running' &&
      attemptStatus !== 'completed' &&
      attemptStatus !== 'failed' &&
      attemptStatus !== 'unresolved'
    ) {
      throw new Error('Invalid attemptStatus');
    }
  }

  return Object.freeze({
    sourceEventId,
    taskId,
    parentTaskId,
    kind,
    at,
    answered,
    startedAt,
    endedAt,
    sessionId: optionalId(input.sessionId, 'sessionId'),
    runId: optionalId(input.runId, 'runId'),
    attemptId: optionalId(input.attemptId, 'attemptId'),
    delegateRole: optionalId(input.delegateRole, 'delegateRole'),
    workflowVersion: optionalId(input.workflowVersion, 'workflowVersion'),
    stage,
    outcome,
    attemptStatus,
  });
}

/**
 * Imports a legacy v1 `MeterEvent` (tools/ledger/meter-log.ts) preserving its source identity.
 */
export function fromLegacyMeterEvent(
  sourceEventId: string,
  taskId: string,
  legacy: MeterEvent | unknown,
  context: { parentTaskId?: string; runId?: string; attemptId?: string; workflowVersion?: string } = {},
): SourceMeterEvent {
  const checked = meterEventIn(legacy);
  if (checked === undefined) throw new Error('Invalid legacy v1 meter event');
  return normalizeSourceEvent({
    sourceEventId,
    taskId,
    parentTaskId: context.parentTaskId,
    kind: checked.kind,
    at: checked.at,
    answered: checked.kind === 'question' || checked.kind === 'clear-point' ? checked.answered : undefined,
    sessionId: checked.session,
    runId: context.runId,
    attemptId: context.attemptId,
    workflowVersion: context.workflowVersion,
    stage: checked.kind === 'stage' ? checked.stage : undefined,
    outcome: checked.kind === 'stage' ? checked.outcome : undefined,
  });
}
