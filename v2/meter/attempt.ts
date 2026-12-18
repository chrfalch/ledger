import { pathToFileURL } from 'node:url';
import { extractUsageRecord, normalizeSourceEvent, supportedProvider } from './extract.js';
import { LocalMeterJournal, HubMeterStore, createInProcessTransport } from './store.js';
import { readUsage } from './usage-report.js';

function fields(value: unknown, keys: string): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(k => !keys.split(' ').includes(k))) throw Error('Unexpected fields');
}

function id(value: unknown) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_.:@/+~-]{1,256}$/.test(value)) throw Error('Invalid metadata ID');
  return value;
}

function count(value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw Error('Invalid counter');
  return value;
}

// Accept projected per-response counters only. Validate both required totals
// before using the general decoder, which also supports incomplete streams.
function counters(provider: string, raw: unknown) {
  if (raw === null) return null;
  if (provider === 'openai') {
    fields(raw, 'input_tokens output_tokens cached_input_tokens input_tokens_details output_tokens_details total_tokens');
    const input = count(raw.input_tokens), output = count(raw.output_tokens);
    let cached = raw.cached_input_tokens;
    if (raw.input_tokens_details !== undefined) {
      fields(raw.input_tokens_details, 'cached_tokens');
      if (cached !== undefined) throw Error('Ambiguous cache read');
      cached = raw.input_tokens_details.cached_tokens;
    }
    if (raw.output_tokens_details !== undefined) {
      fields(raw.output_tokens_details, 'reasoning_tokens');
      if (count(raw.output_tokens_details.reasoning_tokens) > output) throw Error('Invalid reasoning count');
    }
    if ((cached !== undefined && count(cached) > input) ||
        (raw.total_tokens !== undefined && count(raw.total_tokens) !== input + output)) throw Error('Invalid totals');
  } else if (provider === 'google') {
    fields(raw, 'promptTokenCount candidatesTokenCount cachedContentTokenCount thoughtsTokenCount totalTokenCount');
    const prompt = count(raw.promptTokenCount);
    const total = prompt + count(raw.candidatesTokenCount) + count(raw.thoughtsTokenCount ?? 0);
    if (count(raw.cachedContentTokenCount ?? 0) > prompt ||
        (raw.totalTokenCount !== undefined && count(raw.totalTokenCount) !== total)) throw Error('Invalid totals');
  } else {
    fields(raw, 'input_tokens output_tokens cache_read_input_tokens cache_creation_input_tokens cache_creation');
    count(raw.input_tokens);
    count(raw.output_tokens);
    if (raw.cache_creation !== undefined) {
      fields(raw.cache_creation, 'ephemeral_5m_input_tokens ephemeral_1h_input_tokens');
      const writes = count(raw.cache_creation.ephemeral_5m_input_tokens ?? 0) + count(raw.cache_creation.ephemeral_1h_input_tokens ?? 0);
      if (raw.cache_creation_input_tokens !== undefined && count(raw.cache_creation_input_tokens) !== writes)
        throw Error('Invalid cache creation totals');
    }
  }
  for (const [key, value] of Object.entries(raw))
    if (!['cache_creation','input_tokens_details','output_tokens_details'].includes(key)) count(value);
  return raw;
}

export function decodeAttempt(input: unknown) {
  fields(input, 'installation taskId parentTaskId runId attemptId sessionId workflowVersion delegateRole startedAt endedAt status provider model messages');
  const attribution = {
    installation: id(input.installation), taskId: id(input.taskId), runId: id(input.runId),
    attemptId: id(input.attemptId), sessionId: id(input.sessionId), workflowVersion: id(input.workflowVersion),
    parentTaskId: input.parentTaskId === undefined ? undefined : id(input.parentTaskId),
    delegateRole: input.delegateRole === undefined ? undefined : id(input.delegateRole),
  };
  const provider = id(input.provider), model = id(input.model);
  if (!supportedProvider(provider) || !Array.isArray(input.messages) ||
      (input.status !== 'completed' && input.status !== 'failed')) throw Error('Invalid attempt');
  const startedAt = count(input.startedAt), endedAt = count(input.endedAt);
  const { installation, runId, attemptId, sessionId } = attribution;
  const event = normalizeSourceEvent({
    ...attribution, kind: 'attempt', at: startedAt, startedAt, endedAt, attemptStatus: input.status,
    sourceEventId: JSON.stringify(['provider-attempt', installation, runId, attemptId]),
  });
  const messages = input.messages;
  const rows = messages.map((message: unknown) => {
    fields(message, 'id usage final');
    if (typeof message.final !== 'boolean') throw Error('Missing finality');
    const messageId = id(message.id);
    // Share the exact identity and deliberately unpriced model of codex.ts.
    const cumulative = provider === 'openai' && messageId === 'codex-cumulative';
    if (cumulative && (messages.length !== 1 || message.usage === null)) throw Error('Invalid session total');
    const row = extractUsageRecord({
      provider, model: cumulative ? 'codex-session' : model, attribution, transcriptId: sessionId, messageId,
      observedAt: endedAt, isFinal: message.final, usage: counters(provider, message.usage),
    });
    count(row.totalTokens);
    return row;
  });
  return { installation, event, rows };
}

async function run([outbox, hub, ...extra]: string[]) {
  if (!outbox || outbox === ':memory:' || !hub || hub === ':memory:' || extra.length) throw Error('Invalid paths');
  let bytes = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 1024 * 1024) throw Error('Oversized packet');
    chunks.push(chunk);
  }
  return ingestAttempt(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))), outbox, hub);
}

export async function ingestAttempt(input: unknown, outbox: string, hub: string) {
  if (!outbox || outbox === ':memory:' || !hub || hub === ':memory:') throw Error('Expected persistent paths');
  const packet = decodeAttempt(input);
  const journal = LocalMeterJournal.open(outbox, packet.installation);
  try {
    journal.recordAttempt(packet.event, packet.rows);
    const store = HubMeterStore.open(hub);
    try {
      await journal.uploadPending(createInProcessTransport(store));
    } finally { store.close(); }
  } finally { journal.close(); }
  return readUsage(hub, packet.event.parentTaskId ?? packet.event.taskId);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run(process.argv.slice(2)).then(report => console.log(JSON.stringify(report))).catch(() => {
    console.error('Meter attempt failed. Verify metadata and paths. Retry identical input with the same journal and hub.');
    process.exitCode = 1;
  });
}
