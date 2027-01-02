import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { openFixture } from './fixture.js';
import { startFixtureServer } from './server.js';
import type { Dispatcher } from './dispatch.js';

// @ref LLP 0023#dispatch
const choice = { installation: 'mac', repository: 'owner/repo', base: 'main', adapter: 'record', provider: 'p', model: 'm', mode: 'narrow' };

async function setup(t: TestContext, offers?: () => boolean, dispatchers?: () => Dispatcher[]) {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-dispatch-'));
  const store = openFixture(dir);
  const { server, url } = await startFixtureServer(store, dir, 0, undefined, undefined, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, offers, dispatchers);
  t.after(() => { server.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  const get = async (path: string) => (await fetch(url + path)).json();
  const post = async (path: string, data: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(url + path, { method: 'POST', body: JSON.stringify(data),
      headers: { 'Content-Type': 'application/json', 'X-Ledger-Fixture': '1', ...headers } });
    return { status: response.status, body: await response.json() };
  };
  return { store, get, post };
}

const route = '/api/spaces/canvas/items/keyboard/start';

test('the space view sends startable and getsStart on every entry', async t => {
  const { get } = await setup(t);
  const view = await get('/api/spaces/canvas');
  const by = Object.fromEntries(view.entries.map((e: { item: { id: string }; startable: boolean; getsStart: boolean }) =>
    [e.item.id, [e.startable, e.getsStart]]));
  assert.deepEqual(by, { inbox: [false, false], keyboard: [true, true], 'shared-layout': [true, true] });
});

test('Start without a dispatcher that offers the choice stops at check 4 and changes nothing', async t => {
  const { post, get } = await setup(t);
  const sheet = (await post(route, { step: 'open', sheet: 'sheet-0000000000000001' })).body;
  assert.equal(sheet.kind, 'request');
  const start = { step: 'start', sheet: 'sheet-0000000000000001', action: sheet.action, prompt: sheet.prompt.revision,
    press: 'press-0000000000000001', choice, confirmations: [] };
  assert.deepEqual(await post(route, start), { status: 409, body: { error: 'The machine no longer offers this choice', check: 4 } });
  assert.deepEqual(await get('/api/spaces/canvas/items/keyboard/actions'), []);
  assert.equal((await post(route, start, { 'X-Ledger-Key': 'k' })).status, 403);
});

test('a press dispatches once and the task loses Start; unknown is a Needs you reason that seen leaves in place', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { post, get, store } = await setup(t, () => true);
  const sheet = (await post(route, { step: 'open', sheet: 'sheet-0000000000000002' })).body;
  const start = { step: 'start', sheet: 'sheet-0000000000000002', action: sheet.action, prompt: sheet.prompt.revision,
    press: 'press-0000000000000002', choice, confirmations: [] };
  const first = await post(route, start);
  assert.equal(first.status, 200);
  assert.deepEqual(await post(route, start), first);
  const entry = (await get('/api/spaces/canvas')).entries.find((e: { item: { id: string } }) => e.item.id === 'keyboard');
  assert.deepEqual([entry.startable, entry.getsStart], [true, false]);
  const [claim] = store.claimStarts('mac');
  assert.equal(claim.action, sheet.action);
  t.mock.timers.tick(6 * 60_000);
  const needs = async () => (await get('/api/inbox')).needs.map((r: { task: string; why: string; done?: unknown }) => [r.task, r.why, r.done]);
  assert.deepEqual(await needs(), [['keyboard', 'Did the agent start?', undefined]]);
  const inbox = await get('/api/inbox');
  assert.equal((await post('/api/inbox', { action: 'seen', spaces: inbox.receipts })).status, 200);
  assert.deepEqual(await needs(), [['keyboard', 'Did the agent start?', undefined]]);
  // The dispatcher's in-flight confirmation never comes from the browser.
  const answer = await post(route, { step: 'answer', action: sheet.action, attempt: 1,
    answer: { kind: 'answered not started', confirmed: true, dispatcher: { inFlight: false, findings: [] } } });
  assert.equal(answer.status, 400);
  const started = await post(route, { step: 'answer', action: sheet.action, attempt: 1, answer: { kind: 'answered started', thread: 't-1' } });
  assert.equal(started.body.state, 'delivered');
  assert.deepEqual(await needs(), []);
});

// @ref LLP 0026#the-start-sheet
const mac = (reachedAt: number): Dispatcher => ({ installation: 'mac', name: 'Studio Mac', reachedAt,
  repositories: [{ repository: 'owner/repo', defaultBranch: 'trunk' }],
  adapters: [{ adapter: 'record', qualified: true, providers: [{ provider: 'p', models: ['m'] }], modes: [{ mode: 'narrow', allows: 'Reads only.' }] },
    { adapter: 'untested', qualified: false, providers: [{ provider: 'p', models: ['m'] }], modes: [{ mode: 'narrow', allows: 'x' }] }] });

async function withRepository(store: ReturnType<typeof openFixture>) {
  const space = store.listSpaces().find(s => s.id === 'canvas')!;
  store.apply({ action: 'rename-space', operation: 'repo', spaceId: 'canvas', title: space.title, revision: space.revision, repositories: ['owner/repo'] });
}

test('the sheet lists machines that reached the host lately, with qualified adapters and a suggestion; check 4 reads the same facts', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  let reached = Date.now();
  const { post, store } = await setup(t, undefined, () => [mac(reached)]);
  await withRepository(store);
  const sheet = (await post(route, { step: 'open', sheet: 'sheet-0000000000000003' })).body;
  assert.deepEqual(sheet.targets.repositories, ['owner/repo']);
  assert.deepEqual(sheet.targets.machines.map((d: Dispatcher) => [d.installation, d.adapters.map(a => a.adapter)]), [['mac', ['record']]]);
  assert.deepEqual(sheet.targets.suggested, { 'owner/repo': 'mac' });
  // The machine goes quiet before the press: Start stops at check 4 and names it.
  reached -= 3 * 60_000;
  const start = { step: 'start', sheet: 'sheet-0000000000000003', action: sheet.action, prompt: sheet.prompt.revision,
    press: 'press-0000000000000003', choice, confirmations: [] };
  assert.deepEqual(await post(route, start), { status: 409, body: { error: 'The machine no longer offers this choice', check: 4 } });
  assert.deepEqual((await post(route, { step: 'open', sheet: 'sheet-0000000000000004' })).body.targets.machines, []);
  reached = Date.now();
  assert.equal((await post(route, { ...start, press: 'press-0000000000000004' })).status, 200);
});

test('a copy from a listed control is a warning on the sheet', async t => {
  const { post } = await setup(t);
  assert.equal((await post('/api/spaces/canvas/items/keyboard/copies', { control: 'copy for agent in the inbox' })).status, 200);
  const sheet = (await post(route, { step: 'open', sheet: 'sheet-0000000000000005' })).body;
  assert.deepEqual(sheet.warnings.map((w: { kind: string; text: string }) => [w.kind, w.text]),
    [['copy', "This task's reference was copied in the last hour (copy for agent in the inbox)"]]);
});

// @ref LLP 0026#the-inbox
test('attempt reasons reach the entry, the inbox and Activity in the words of one module, and the inbox answers them', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { post, get, store } = await setup(t, undefined, () => [mac(Date.now())]);
  await withRepository(store);
  const sheet = (await post(route, { step: 'open', sheet: 'sheet-0000000000000006' })).body;
  const started = await post(route, { step: 'start', sheet: 'sheet-0000000000000006', action: sheet.action, prompt: sheet.prompt.revision,
    press: 'press-0000000000000006', choice, confirmations: [] });
  assert.equal(started.status, 200);
  const entry = async () => (await get('/api/spaces/canvas')).entries.find((e: { item: { id: string } }) => e.item.id === 'keyboard');
  assert.deepEqual((await entry()).start.attempt, { action: sheet.action, number: 1, state: 'dispatched', open: true, machine: 'Studio Mac',
    adapter: 'record', mode: 'narrow', at: Date.now() });
  store.claimStarts('mac');
  t.mock.timers.tick(1000);
  store.recordStartResult('mac', { action: sheet.action, attempt: 1, state: 'delivered',
    receipt: { thread: 't-1', mode: 'wide', link: 'https://example.test/thread/1' } });
  const start = (await entry()).start;
  assert.equal(start.attempt.state, 'delivered');
  assert.equal(start.attempt.noArrivalAt, Date.now() + 10 * 60_000);
  assert.deepEqual(start.needs.map((n: { reason: string }) => n.reason), ['mode not confirmed']);
  const needs = async () => (await get('/api/inbox')).needs.filter((r: { task: string }) => r.task === 'keyboard');
  const [row] = await needs();
  assert.deepEqual([row.why, row.by, row.thread, row.attempt, row.more], ["Check the agent's mode", 'Studio Mac',
    'https://example.test/thread/1', { action: sheet.action, number: 1, reason: 'mode not confirmed' }, undefined]);
  // Ten minutes later a second reason: the task is still listed once, with "and 1 more".
  t.mock.timers.tick(10 * 60_000);
  const both = await needs();
  assert.deepEqual([both.length, both[0].attempt.reason, both[0].more], [1, 'mode not confirmed', 1]);
  assert.equal((await get('/api/inbox')).needs.filter((r: { task: string }) => r.task === 'keyboard').length, 1);
  const attempt = { action: sheet.action, number: 1 };
  assert.deepEqual((await post('/api/inbox', { action: 'accepted-mode', space: 'canvas', task: 'keyboard', attempt })).body, {});
  const [next] = await needs();
  assert.deepEqual([next.why, next.more], ['No first report from the agent, 10 minutes after the start', undefined]);
  const done = (await post('/api/inbox', { action: 'no-arrival-done', space: 'canvas', task: 'keyboard', attempt })).body;
  assert.deepEqual(done, { undo: { action: 'undo-no-arrival-done', space: 'canvas', task: 'keyboard', attempt } });
  assert.deepEqual(await needs(), []);
  const kinds = async () => (await get('/api/spaces/canvas/items/keyboard/actions'))[0].attempts[0].events.map((e: { kind: string }) => e.kind);
  assert.deepEqual((await kinds()).slice(-2), ['accepted mode', 'no arrival done']);
  // Activity: each event once, none folded, and the done entry gone after undo.
  const feed = async () => (await get('/api/activity/canvas')).events.filter((e: { key: string }) => e.key.startsWith('start-'));
  const texts = (events: { by?: string; text: string; fold?: string }[]) => events.map(e => (e.by ? e.by + ' ' : '') + e.text);
  const before = await feed();
  assert.ok(before.every((e: { fold?: string }) => !e.fold));
  assert.deepEqual(texts(before).sort(), ["Studio Mac picked up the start", "Studio Mac started the agent", "The agent's mode could not be confirmed",
    "No first report from the agent, 10 minutes after the start", "You accepted the agent's mode", "You asked Studio Mac to start an agent with record, in narrow",
    'You marked the missing report as done'].sort());
  assert.equal(before.find((e: { text: string }) => e.text.startsWith('No first report')).mark, 'plain');
  assert.equal((await post('/api/inbox', done.undo)).status, 200);
  assert.equal((await needs())[0].why, 'No first report from the agent, 10 minutes after the start');
  const after = await feed();
  assert.ok(!texts(after).includes('You marked the missing report as done'));
  assert.equal(after.find((e: { text: string }) => e.text.startsWith('No first report')).mark, 'needs');
  // The derived deadline is not recorded yet; the raw log has the same events, and reading wrote nothing.
  const log = (await get('/api/diagnostics')).lines.filter((l: { source: string }) => l.source === 'Start').map((l: { text: string }) => l.text);
  assert.ok(log.includes('attempt 1 · no arrival (not recorded yet) · mac'), log.join(', '));
  assert.deepEqual((await kinds()).filter((k: string) => k === 'no arrival'), ['no arrival']);
  assert.equal(store.recordStartDeadlines(), 1);
});

test('an unanswered start keeps its own row and button beside other requests about its pull request', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { post, get, store } = await setup(t, undefined, () => [mac(Date.now())]);
  await withRepository(store);
  for (const taskId of ['keyboard', 'shared-layout']) store.applyPrRequirement({ action: 'link-pr', operation: 'link-' + taskId, spaceId: 'canvas', taskId,
    revision: 0, pr: { forge: 'github.com', repo: 'owner/repo', repoId: 'R', number: 7 }, kind: 'tracking' });
  const sheet = (await post(route, { step: 'open', sheet: 'sheet-0000000000000007' })).body;
  assert.equal((await post(route, { step: 'start', sheet: 'sheet-0000000000000007', action: sheet.action, prompt: sheet.prompt.revision,
    press: 'press-0000000000000007', choice, confirmations: [] })).status, 200);
  store.claimStarts('mac');
  const ask = (itemId: string, needs: string) => store.report({ spaceId: 'canvas', itemId, stage: 'Waiting', agent: 'Claude', note: 'Asked', needs,
    revision: store.reportHistory('canvas', itemId)[0]?.revision ?? 0 });
  ask('shared-layout', 'Pick a layout');
  t.mock.timers.tick(6 * 60_000);
  ask('keyboard', 'Pick a key');
  const needs = (await get('/api/inbox')).needs as { task: string; why: string; attempt?: { action: string }; also?: { task: string; why: string }[] }[];
  const rows = needs.map(r => [r.task, r.why, r.attempt?.action, r.also]);
  assert.deepEqual(rows.find(([, , action]) => action), ['keyboard', 'Did the agent start?', sheet.action, undefined]);
  assert.deepEqual(rows.find(([, why]) => why === 'Pick a layout'), ['shared-layout', 'Pick a layout', undefined,
    [{ task: 'keyboard', title: 'Add keyboard navigation between canvas cards', why: 'Pick a key' }]]);
});

// @ref LLP 0026#activity
test('an event stamped at a past deadline pages by when it was recorded, and the arrival replaces a plain Working report', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { post, get, store } = await setup(t, () => true);
  const sheet = (await post(route, { step: 'open', sheet: 'sheet-0000000000000007' })).body;
  await post(route, { step: 'start', sheet: 'sheet-0000000000000007', action: sheet.action, prompt: sheet.prompt.revision,
    press: 'press-0000000000000007', choice, confirmations: [] });
  const dispatchedAt = Date.now();
  t.mock.timers.tick(5 * 60_000);
  const first = await get('/api/activity/canvas');
  const notCollected = first.events.find((e: { text: string }) => e.text.includes('did not pick up'));
  assert.deepEqual([notCollected.at, notCollected.recordedAt, notCollected.mark], [dispatchedAt + 2 * 60_000, dispatchedAt + 2 * 60_000, 'bad']);
  assert.equal(store.recordStartDeadlines(), 1);
  const second = await get('/api/activity/canvas');
  const recorded = second.events.find((e: { text: string }) => e.text.includes('did not pick up'));
  assert.deepEqual([recorded.at, recorded.recordedAt], [dispatchedAt + 2 * 60_000, Date.now()]);
  assert.equal(second.events[0].key, recorded.key);
  // A second attempt that arrives: its entry replaces the plain Working report.
  const again = (await post(route, { step: 'open', sheet: 'sheet-0000000000000008' })).body;
  assert.equal(again.action, sheet.action);
  await post(route, { step: 'start', sheet: 'sheet-0000000000000008', action: again.action, prompt: again.prompt.revision,
    press: 'press-0000000000000008', choice, confirmations: [] });
  store.claimStarts('mac');
  store.recordStartResult('mac', { action: again.action, attempt: 2, state: 'delivered', receipt: { thread: 't-2', mode: 'narrow' } });
  t.mock.timers.tick(1000);
  store.report({ spaceId: 'canvas', itemId: 'keyboard', revision: 0, agent: 'Claude', stage: 'Working', note: 'On it #dispatch:' + again.action + '.2' });
  const feed = (await get('/api/activity/canvas')).events.filter((e: { task: string }) => e.task === 'keyboard');
  assert.ok(feed.some((e: { by?: string; text: string; mark: string }) => e.by === 'Claude' && e.text === 'started work from this start' && e.mark === 'good'));
  assert.ok(!feed.some((e: { text: string }) => e.text === 'worked on it'));
  assert.equal((await get('/api/spaces/canvas')).entries.find((e: { item: { id: string } }) => e.item.id === 'keyboard').start, undefined);
});
