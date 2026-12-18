import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { extractUsageRecord, requireId, type Attribution } from './extract.js';
import { LocalMeterJournal } from './store.js';

function metadata(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_.:-]{1,200}$/.test(value)) throw Error('Invalid metadata');
  return value;
}

// One explicitly attributed Claude Code session, read sequentially. Never pass
// transcript content, file names or provider error objects into the journal.
export async function importClaude(file: string, journal: LocalMeterJournal, attribution: Attribution) {
  const { sessionId, taskId, runId, attemptId, workflowVersion, installation } = attribution;
  for (const id of [sessionId, taskId, runId, attemptId, workflowVersion, installation]) requireId(id);
  for (const optional of [attribution.parentTaskId, attribution.delegateRole]) if (optional !== undefined) requireId(optional);
  if (installation !== journal.installation || taskId === attribution.parentTaskId) throw Error('Invalid attribution');
  const counts = { lines: 0, skipped: 0, malformed: 0, mismatched: 0, missing: 0, partial: 0,
    inserted: 0, updated: 0, duplicate: 0 };
  const source = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await source.stat()).isFile()) throw Error('Expected regular transcript file');
    const input = source.createReadStream({ autoClose: false });
    const lines = createInterface({ input, crlfDelay: Infinity });
    for await (const line of lines) {
      counts.lines++;
      if (!line.trim()) { counts.skipped++; continue; }
      let record;
      try {
        const row = JSON.parse(line);
        if (typeof row?.type !== 'string') throw Error();
        if (row.type !== 'assistant') { counts.skipped++; continue; }
        if (row.sessionId !== sessionId) { counts.mismatched++; continue; }
        const m = row.message;
        if (m.role !== 'assistant' || typeof row.timestamp !== 'string') throw Error();
        const u = m.usage;
        const usage = u?.input_tokens != null && u?.output_tokens != null ? {
          input_tokens: u.input_tokens, output_tokens: u.output_tokens,
          cache_read_input_tokens: u.cache_read_input_tokens,
          cache_creation_input_tokens: u.cache_creation_input_tokens,
          cache_creation: u.cache_creation,
        } : null;
        record = extractUsageRecord({
          provider: 'anthropic', transcriptId: sessionId, attribution,
          messageId: metadata(m.id), model: metadata(m.model), observedAt: row.timestamp,
          usage, isFinal: typeof m.stop_reason === 'string' && !!m.stop_reason.trim(),
        });
      } catch {
        // JSON parse errors may quote private content. Count damaged lines only.
        counts.malformed++;
        continue;
      }
      if (!record.isFinal) counts.partial++;
      if (record.usageStatus === 'missing') counts.missing++;
      counts[journal.recordUsage(record, { pinAttribution: true })]++;
    }
    return counts;
  } finally {
    await source.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [file, db, scope, ...extra] = process.argv.slice(2);
  try {
    if (!file || !db || db === ':memory:' || !scope || extra.length) throw Error();
    const attribution: Attribution = JSON.parse(scope);
    const journal = LocalMeterJournal.open(db, attribution.installation);
    try {
      const result = await importClaude(file, journal, attribution);
      console.log(JSON.stringify(result));
      if (result.malformed || result.mismatched || result.missing ||
        !(result.inserted + result.updated + result.duplicate)) process.exitCode = 2;
    } finally {
      journal.close();
    }
  } catch {
    console.error('Claude import failed. Check file, journal and attribution. Earlier records may have committed.');
    process.exitCode = 1;
  }
}
