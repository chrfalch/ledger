import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { openFixture } from './fixture.js';
import { startFixtureServer } from './server.js';

// @ref LLP 0023#dispatch
const choice = { installation: 'mac', repository: 'owner/repo', base: 'main', adapter: 'record', provider: 'p', model: 'm', mode: 'narrow' };

async function setup(t: TestContext, offers?: () => boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-dispatch-'));
  const store = openFixture(dir);
  const { server, url } = await startFixtureServer(store, dir, 0, undefined, undefined, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, offers);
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
  assert.deepEqual(await needs(), [['keyboard', 'Start attempt 1: did it start?', undefined]]);
  const inbox = await get('/api/inbox');
  assert.equal((await post('/api/inbox', { action: 'seen', spaces: inbox.receipts })).status, 200);
  assert.deepEqual(await needs(), [['keyboard', 'Start attempt 1: did it start?', undefined]]);
  // The dispatcher's in-flight confirmation never comes from the browser.
  const answer = await post(route, { step: 'answer', action: sheet.action, attempt: 1,
    answer: { kind: 'answered not started', confirmed: true, dispatcher: { inFlight: false, findings: [] } } });
  assert.equal(answer.status, 400);
  const started = await post(route, { step: 'answer', action: sheet.action, attempt: 1, answer: { kind: 'answered started', thread: 't-1' } });
  assert.equal(started.body.state, 'delivered');
  assert.deepEqual(await needs(), []);
});
