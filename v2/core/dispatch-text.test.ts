import assert from 'node:assert/strict';
import test from 'node:test';
import { eventSaid, failReason, flagRow, inboxText, needsOrder, refusal, stateRow, type AttemptView } from './dispatch-text.js';

// @ref LLP 0026#what-the-operator-sees-of-an-attempt
const at = Date.parse('2026-12-25T10:00:00Z');
const base: AttemptView = { action: 'act-0000000000000001', number: 1, state: 'dispatched', open: true, machine: 'mac', adapter: 'cli', mode: 'acceptEdits', at };

test('each state has its lead words and tone', () => {
  const row = (extra: Partial<AttemptView>, now = at) => { const r = stateRow({ ...base, ...extra }, now); return r && [r.title, r.tone, r.button]; };
  assert.deepEqual(row({}), ['Starting on mac', 'working', undefined]);
  assert.deepEqual(row({ state: 'claimed' }), ['mac is starting the agent', 'working', undefined]);
  assert.deepEqual(row({ state: 'claimed', candidate: 'Claude' }), ['The agent reported. Waiting for mac to confirm the start', 'working', undefined]);
  assert.deepEqual(row({ state: 'delivered', noArrivalAt: at + 1 }), ["Waiting for the agent's first report", 'waiting', undefined]);
  assert.deepEqual(row({ state: 'delivered', link: 'https://x.test/t' }), ["Waiting for the agent's first report", 'waiting', 'thread']);
  assert.deepEqual(row({ state: 'delivered', noArrivalAt: at }), ['No first report from the agent', 'needs', undefined]);
  assert.deepEqual(row({ state: 'failed', open: false, reason: { kind: 'branch exists' } }), ['The start failed', 'blocked', 'start']);
  assert.deepEqual(row({ state: 'failed', open: false, reason: { kind: 'not started' } }), ['You said it did not start', 'blocked', 'start']);
  // Arrived and closed attempts give way to the task's own lead.
  assert.equal(row({ state: 'delivered', open: false }), undefined);
  assert.equal(row({ state: 'unknown' }), undefined);
});

test('reasons, flags, inbox text and refusals', () => {
  assert.deepEqual([
    failReason({ kind: 'not collected' }, 'mac'), failReason({ kind: 'refused at claim', check: 2 }, 'mac'),
    failReason({ kind: 'not served' }, 'mac', 'o/r'), failReason({ kind: 'branch exists' }, 'mac'),
    failReason({ kind: 'adapter', message: 'Quota spent' }, 'mac'), failReason({ kind: 'not started' }, 'mac'),
  ], ['mac did not pick up the start in time', 'the task changed before mac picked it up: check 2, the task still gets Start',
    'mac no longer serves o/r', 'the branch for this start already exists on mac', 'Quota spent', 'You said it did not start']);
  const need = { action: base.action, number: 1, at, machine: 'mac' };
  assert.deepEqual(needsOrder.map(reason => [flagRow({ ...need, reason }).title, flagRow({ ...need, reason }).button, inboxText({ reason })]), [
    ['Did the agent start?', 'answer', 'Did the agent start?'],
    ['Two results for one start', 'attempt', 'Two results for one start'],
    ["Check the agent's mode", 'attempt', "Check the agent's mode"],
    ['No first report from the agent', undefined, 'No first report from the agent, 10 minutes after the start'],
  ]);
  assert.equal(inboxText({ reason: 'unknown', candidate: 'Claude' }), 'The agent reported. Confirm it started');
  assert.equal(flagRow({ ...need, reason: 'unknown', candidate: 'Claude' }).title, 'The agent reported. Confirm it started');
  assert.equal(refusal(4, 'The machine no longer offers this choice'),
    'Nothing was started. Check 4 failed, the machine still offers this choice: The machine no longer offers this choice.');
});

test('each event and answer has one Activity sentence, and an undone Done has none', () => {
  const a = { machine: 'mac', adapter: 'cli', mode: 'acceptEdits' };
  const open = () => true;
  const said = (kind: string, extra: Record<string, unknown> = {}) => {
    const s = eventSaid({ kind, at, ...extra }, a, open);
    return s && [s.by, s.text, s.mark].filter(Boolean).join(' | ');
  };
  assert.deepEqual([
    said('dispatched'), said('claimed'), said('not collected'), said('no result'),
    said('result', { state: 'delivered', receipt: { thread: 't-1' } }), said('result', { state: 'failed', reason: 'adapter', message: 'No' }),
    said('no arrival'), said('answered started', { thread: 't-1' }), said('answered not started'), said('accepted mode'),
    said('kept result', { result: 3, keptAt: at }), said('kept result', { dismiss: true }), said('no arrival done'), said('no arrival undone'),
  ], [
    'You | asked mac to start an agent with cli, in acceptEdits | plain', 'mac | picked up the start | plain',
    'The start failed: mac did not pick up the start in time | bad', 'Ledger could not tell whether the agent started | needs',
    'mac | started the agent | plain', 'The start failed: No | bad', 'No first report from the agent, 10 minutes after the start | needs',
    'You | said the agent started | plain', 'You | said the agent did not start | plain', "You | accepted the agent's mode | plain",
    `You | kept the result from ${new Date(at).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }).replace(',', '')}, ${new Date(at).toLocaleTimeString('en-GB')} | plain`,
    'You | dismissed the second result | plain', 'You | marked the missing report as done | plain', undefined,
  ]);
  assert.equal(eventSaid({ kind: 'no result', at }, a, () => false)!.mark, 'plain');
});
