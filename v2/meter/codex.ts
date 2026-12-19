import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { extractUsageRecord, parseTimestampMs, requireId, type Attribution } from './extract.js';
import { LocalMeterJournal } from './store.js';

function count(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw Error('Invalid token count');
  return value;
}

function validateScope(attribution: Attribution) {
  const { sessionId, taskId, runId, attemptId, workflowVersion, installation } = attribution;
  for (const id of [sessionId, taskId, runId, attemptId, workflowVersion, installation]) requireId(id);
  for (const id of [attribution.parentTaskId, attribution.delegateRole]) if (id !== undefined) requireId(id);
  if (taskId === attribution.parentTaskId) throw Error('Invalid attribution');
}

function totals(total: Record<string, unknown>) {
  const input = count(total.input_tokens);
  const output = count(total.output_tokens);
  const cached = count(total.cached_input_tokens);
  // Cached input and reasoning output are already included in their respective totals.
  if (cached > input || count(total.total_tokens) !== input + output ||
      (total.reasoning_output_tokens !== undefined && count(total.reasoning_output_tokens) > output)) throw Error();
  return { input_tokens: input, output_tokens: output, cached_input_tokens: cached };
}

function snapshot(attribution: Attribution, observedAt: number, usage?: ReturnType<typeof totals>) {
  return extractUsageRecord({
    provider: 'openai', transcriptId: attribution.sessionId, messageId: 'codex-cumulative', model: 'codex-session',
    observedAt, attribution, usage: usage ?? null, isFinal: false,
  });
}

function fields(value: unknown, allowed: string[]): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !allowed.includes(key))) throw Error('Unexpected fields');
}

// One metadata-only snapshot from a trusted caller. No transcript stream,
// provider account data, arbitrary text or implicit task/session discovery.
async function readPacket(scope: Attribution) {
  validateScope(scope);
  fields(scope, ['sessionId','installation','taskId','parentTaskId','attemptId','runId','delegateRole','workflowVersion']);
  let bytes = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 8192) throw Error('Oversized usage snapshot');
    chunks.push(chunk);
  }
  const packet: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  fields(packet, ['type','sessionId','timestamp','total_token_usage']);
  if (packet.type !== 'token_count' || packet.sessionId !== scope.sessionId ||
      typeof packet.timestamp !== 'number') throw Error('Invalid usage snapshot');
  const total = packet.total_token_usage;
  fields(total, ['input_tokens','output_tokens','cached_input_tokens','reasoning_output_tokens','total_tokens']);
  return snapshot(scope, parseTimestampMs(packet.timestamp), totals(total));
}

/**
 * Import a single explicitly attributed Codex rollout, starting at session_meta.
 * Only suitable when the entire session belongs to one attempt. Re-read the
 * same file to advance its single cumulative observation. A token_count is
 * a snapshot, not proof that a turn finished. Totals can span several models,
 * so the stable codex-session label deliberately carries no price. Keep the
 * session snapshot nonfinal even across individual task_complete events.
 * CLI: node --import tsx v2/meter/codex.ts FILE JOURNAL ATTRIBUTION_JSON
 */
export async function importCodex(file: string, journal: LocalMeterJournal, attribution: Attribution) {
  validateScope(attribution);
  const { sessionId } = attribution;
  if (attribution.installation !== journal.installation) throw Error('Invalid attribution');
  const counts = { lines: 0, skipped: 0, malformed: 0, mismatched: 0, missing: 0, repeated: 0,
    inserted: 0, updated: 0, duplicate: 0 };
  let header = false;
  let observedAt: number | undefined;
  let usage: { input_tokens: number; output_tokens: number; cached_input_tokens: number } | undefined;
  const source = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await source.stat()).isFile()) throw Error('Expected regular transcript file');
    const lines = createInterface({ input: source.createReadStream({ autoClose: false }), crlfDelay: Infinity });
    for await (const line of lines) {
      counts.lines++;
      if (!line.trim()) { counts.skipped++; continue; }
      try {
        const row = JSON.parse(line);
        if (typeof row?.type !== 'string') throw Error();
        if (row.type === 'session_meta') {
          if (header || row.payload?.id !== sessionId) counts.mismatched++;
          header = true;
          if (row.timestamp !== undefined) observedAt = parseTimestampMs(row.timestamp);
          continue;
        }
        if (row.type !== 'event_msg' || row.payload?.type !== 'token_count') { counts.skipped++; continue; }
        if (!header || [row.session_id, row.payload.session_id].some(id => id != null && id !== sessionId)) {
          counts.mismatched++;
          continue;
        }
        const at = parseTimestampMs(row.timestamp);
        const total = row.payload.info?.total_token_usage;
        if (row.payload.info === null) {
          // Rate-limit-only events can have null info. They supply no new measurement.
          observedAt ??= at;
          counts.skipped++;
          continue;
        }
        if (!total) throw Error();
        const { input_tokens: input, output_tokens: output, cached_input_tokens: cached } = totals(total);
        if (usage) {
          if (output < usage.output_tokens || cached < usage.cached_input_tokens ||
              input - cached < usage.input_tokens - usage.cached_input_tokens) throw Error();
          if (input === usage.input_tokens && output === usage.output_tokens) { counts.repeated++; continue; }
        }
        usage = { input_tokens: input, output_tokens: output, cached_input_tokens: cached };
        observedAt = at;
      } catch {
        // Parse errors can quote private lines. Do not journal a corrupted or reset session.
        counts.malformed++;
      }
    }
  } finally {
    await source.close();
  }
  if (!header) counts.mismatched++;
  if (!usage) counts.missing++;
  if (counts.mismatched || counts.malformed || observedAt === undefined) return counts;
  const record = snapshot(attribution, observedAt, usage);
  counts[journal.recordUsage(record, { pinAttribution: true })]++;
  return counts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [file, db, scope, ...extra] = process.argv.slice(2);
  try {
    if (!file || !db || db === ':memory:' || !scope || extra.length) throw Error();
    const attribution: Attribution = JSON.parse(scope);
    const packet = file === '--snapshot' ? await readPacket(attribution) : undefined;
    const journal = LocalMeterJournal.open(db, attribution.installation);
    try {
      if (packet) {
        const status = journal.recordUsage(packet, { pinAttribution: true });
        console.log(JSON.stringify({ status }));
      } else {
        const result = await importCodex(file, journal, attribution);
        console.log(JSON.stringify(result));
        if (result.malformed || result.mismatched || result.missing) process.exitCode = 2;
      }
    } finally {
      journal.close();
    }
  } catch {
    console.error('Codex import failed. Check file, journal and attribution.');
    process.exitCode = 1;
  }
}
