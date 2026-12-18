import assert from 'node:assert/strict';
import test from 'node:test';
import { delegatePacket } from './delegate.js';
import { hostObservation } from './host.js';

const scope = { sessionId: 'child', parentSessionId: 'parent', installation: 'worker', taskId: 'task',
  parentTaskId: 'root', runId: 'trial', workflowVersion: 'one' };
const event = (type: string, values = {}) => ({ type: 'event_msg', payload: { type, turn_id: 'turn', ...values } });
function counter(total: number, last: number) {
  const use = (n: number) => ({ input_tokens: n, cached_input_tokens: n, output_tokens: n, total_tokens: n * 2 });
  return event('token_count', { info: { total_token_usage: use(total), last_token_usage: use(last) } });
}
const start = event('task_started');
const end = event('task_complete', { last_agent_message: 'private' });
const prefix = [{ type: 'session_meta', payload: { id: 'child', parent_thread_id: 'parent', subagent_history_start_ordinal: 4 } },
  { type: 'session_meta', payload: { id: 'parent' } }, counter(900, 900), end];
const context = { type: 'turn_context', payload: { turn_id: 'turn', model: 'test' } };
async function* rows(events: unknown[]) {
  let n = 0;
  for (const e of events) yield JSON.stringify({ ...e as object, timestamp: new Date(1000 + n++).toISOString() });
}

test('one child only, no inherited history, text or double counted cumulative snapshots', async () => {
  const packet = await delegatePacket(rows([...prefix, start, context, counter(10, 10), counter(12, 2), end]), scope);
  assert.equal(packet.messages[0].usage.total_tokens, 24);
  assert.equal(JSON.stringify(packet).includes('private'), false);
  assert.equal(packet.startedAt, 1004);
});

test('reject missing data, incomplete, mismatched, reset and multi-turn attempts', async () => {
  for (const tail of [[end], [counter(10, 1), end], [counter(10, 10)], [counter(10, 10), counter(1, 1), end],
    [counter(10, 10), event('turn_aborted')], [counter(10, 10), end, start], [counter(1, 1), event('task_complete', { turn_id: 'other' })]]) {
    await assert.rejects(delegatePacket(rows([...prefix, start, context, ...tail]), scope));
  }
  await assert.rejects(delegatePacket(rows(prefix), { ...scope, parentSessionId: 'other' }));
});

test('volume evidence is path-free and unavailable volumes never imply free space', async () => {
  const measure = async () => ({ capabilities: [], runningTasks: null, subscriptionRemaining: null });
  const value = await hostObservation('worker', 2, process.cwd(), measure);
  assert.ok(Number.isSafeInteger(value.freeBytes));
  assert.equal(JSON.stringify(value).includes(process.cwd()), false);
  assert.equal((await hostObservation('worker', 2, '/no-such-volume-for-ledger', measure)).freeBytes, null);
  await assert.rejects(hostObservation('worker', 0, '.', measure));
});
