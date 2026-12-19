import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { decodeAttempt } from '../meter/attempt.js';

type Scope = {
  sessionId: string; parentSessionId: string; installation: string; taskId: string;
  parentTaskId: string; workflowVersion: string; runId: string;
};

function check(value: unknown): asserts value {
  if (!value) throw Error('Expected one completed Codex delegate with consistent counters');
}

const fields = ['input_tokens', 'cached_input_tokens', 'output_tokens', 'total_tokens'] as const;
type Usage = Record<typeof fields[number], number>;

// A fork includes prior session headers, prompts, usage and even terminal
// events. Skip that prefix by ordinal. Require the first child delta to
// start at zero and every subsequent delta to reconcile with its own total.
export async function delegatePacket(lines: AsyncIterable<string>, scope: Scope) {
  let ordinal = -1, boundary = -1, startedAt = 0, endedAt = 0;
  let turn: string | undefined, model: string | undefined, usage: Usage | undefined;
  check(scope.sessionId && scope.parentSessionId && scope.sessionId !== scope.parentSessionId);
  for await (const line of lines) {
    ordinal++;
    if (ordinal && ordinal < boundary) continue;
    let row;
    try { row = JSON.parse(line); } catch { throw Error('Invalid delegate record'); }
    const p = row?.payload;
    if (!ordinal) {
      check(row.type === 'session_meta' && p.id === scope.sessionId && p.parent_thread_id === scope.parentSessionId);
      boundary = p.subagent_history_start_ordinal;
      check(Number.isSafeInteger(boundary) && boundary > 0);
      continue;
    }
    check(row?.type && p && row.type !== 'session_meta');
    if (row.type === 'turn_context') {
      check(turn && p.turn_id === turn && !endedAt && typeof p.model === 'string' && (!model || model === p.model));
      model = p.model;
    }
    if (row.type !== 'event_msg') continue;
    if (p.type === 'task_started') {
      check(!turn && typeof p.turn_id === 'string' && p.turn_id);
      turn = p.turn_id;
      startedAt = Date.parse(row.timestamp);
      check(Number.isSafeInteger(startedAt) && startedAt > 0);
    } else if (p.type === 'token_count' && p.info) {
      check(turn && !endedAt);
      const total = p.info.total_token_usage, delta = p.info.last_token_usage;
      check(total && delta && !total.cache_write_input_tokens);
      for (const k of fields) {
        check(Number.isSafeInteger(total[k]) && Number.isSafeInteger(delta[k]) && delta[k] >= 0 &&
          total[k] === (usage?.[k] ?? 0) + delta[k]);
      }
      check(delta.cached_input_tokens <= delta.input_tokens && delta.input_tokens + delta.output_tokens === delta.total_tokens);
      usage = Object.fromEntries(fields.map(k => [k, total[k]])) as Usage;
    } else if (p.type === 'task_complete') {
      check(turn && p.turn_id === turn && !endedAt);
      endedAt = Date.parse(row.timestamp);
      check(Number.isSafeInteger(endedAt) && endedAt >= startedAt);
    } else if (p.type === 'turn_aborted') throw Error('Interrupted delegate');
  }
  check(endedAt && usage && turn && model);
  const { installation, sessionId, taskId, parentTaskId, runId, workflowVersion } = scope;
  const packet = { installation, sessionId, taskId, parentTaskId, runId, workflowVersion, attemptId: turn,
    startedAt, endedAt, provider: 'openai', model, status: 'completed', delegateRole: 'worker',
    messages: [{ id: 'codex-cumulative', final: true, usage }] };
  decodeAttempt(packet);
  return packet;
}

async function main([path, json, ...extra]: string[]) {
  check(path && json && !extra.length);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    check((await file.stat()).isFile());
    const stream = file.createReadStream({ autoClose: false });
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    try { console.log(JSON.stringify(await delegatePacket(lines, JSON.parse(json)))); }
    finally { lines.close(); stream.destroy(); }
  } finally { await file.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main(process.argv.slice(2)).catch(() => {
    console.error('Cannot confirm delegate scope, completion and usage. No packet emitted.');
    process.exitCode = 1;
  });
