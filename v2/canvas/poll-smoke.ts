// Run after building the canvas. An idle page must not download or draw again.
// A real server and a disposable database with invented data.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { PlanningStore } from '../core/planning.js';
import { startFixtureServer } from '../server/server.js';

const dir = mkdtempSync(join(tmpdir(), 'ledger-poll-smoke-'));
const store = PlanningStore.create(join(dir, 'planning.sqlite'));
let operation = 0;
const op = () => 'smoke-' + ++operation;
for (const id of ['garden', 'kitchen']) store.apply({ action: 'create-space', operation: op(), spaceId: id, title: id === 'garden' ? 'Garden' : 'Kitchen' });
for (const [id, space, title] of [['beds', 'garden', 'Plan the beds'], ['hose', 'garden', 'Fix the hose'], ['soup', 'kitchen', 'Cook the soup']])
  store.createAndPlace({ action: 'create', operation: op(), id, kind: 'task', title }, space, op());
const dist = resolve('v2/canvas/dist');
let running = await startFixtureServer(store, dist);
const port = Number(new URL(running.url).port);
const stop = () => new Promise<void>(done => { running.server.close(() => done()); running.server.closeAllConnections(); });
const browser = await chromium.launch();
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  // React reports each commit to this hook, also in a production build.
  await context.addInitScript(`window.commits = 0;
    window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = { renderers: new Map(), supportsFiber: true, inject: () => 1,
      onCommitFiberUnmount() {}, onCommitFiberRoot() { window.commits++; } };`);
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const polls: { path: string; status: number }[] = [];
  page.on('response', response => {
    const path = new URL(response.url()).pathname;
    if (/^\/api\/spaces(\/[a-z]+)?$/.test(path)) polls.push({ path, status: response.status() });
  });
  const commits = () => page.evaluate(() => (window as unknown as { commits: number }).commits);
  const idle = async (space: string, what: string) => {
    // Let the page settle: two unchanged polls, then watch three more.
    const next = (count: number) => { let seen = 0; return page.waitForResponse(r => r.url().endsWith('/api/spaces/' + space) && r.status() === 304 && ++seen === count, { timeout: 20_000 }); };
    await next(2);
    await page.waitForTimeout(300);
    const before = await commits();
    polls.length = 0;
    await next(3);
    await page.waitForTimeout(300);
    assert.deepEqual(new Set(polls.map(poll => poll.status)), new Set([304]), what);
    // The clock of the relative times may tick once in this time.
    const drawn = await commits() - before;
    assert.ok(drawn <= 1, `${what}: ${drawn} commits`);
  };
  const card = (id: string) => page.locator(`[data-id="${id}"]`);
  await page.goto(running.url + '/#garden');
  await card('beds').waitFor();
  assert.ok(await commits() > 0, 'the hook must count');
  await idle('garden', 'idle board');

  store.apply({ action: 'rename', operation: op(), id: 'beds', revision: 1, title: 'Plan the flower beds' });
  await card('beds').getByText('Plan the flower beds').waitFor();

  await card('beds').getByText('Plan the flower beds').click();
  await page.waitForFunction(() => location.hash.includes('task=beds'));
  await idle('garden', 'open task');
  // The open sheet still follows the plan, and closing it shows all of it.
  store.apply({ action: 'rename', operation: op(), id: 'hose', revision: 1, title: 'Replace the hose' });
  await card('hose').getByText('Replace the hose').waitFor();
  store.createAndPlace({ action: 'create', operation: op(), id: 'rake', kind: 'task', title: 'Buy a rake' }, 'garden', op());
  await page.waitForResponse(r => r.url().endsWith('/api/spaces/garden') && r.status() === 304);
  await page.evaluate(() => { location.hash = '#garden'; });
  await card('rake').waitFor();

  await page.evaluate(() => { location.hash = '#kitchen'; });
  await card('soup').waitFor();
  assert.equal(await card('beds').count(), 0);
  await page.evaluate(() => { location.hash = '#garden'; });
  await card('rake').waitFor();

  await stop();
  await page.waitForTimeout(2500);
  assert.equal(await card('rake').count(), 1, 'the last view stays while the server is away');
  running = await startFixtureServer(store, dist, port);
  store.apply({ action: 'rename', operation: op(), id: 'rake', revision: 1, title: 'Borrow a rake' });
  await card('rake').getByText('Borrow a rake').waitFor();

  // A second load takes the built files from the browser cache.
  const files: { path: string; cached: boolean }[] = [];
  const session = await context.newCDPSession(page);
  await session.send('Network.enable');
  const paths = new Map<string, string>();
  session.on('Network.requestWillBeSent', event => paths.set(event.requestId, new URL(event.request.url).pathname));
  session.on('Network.requestServedFromCache', event => files.push({ path: paths.get(event.requestId)!, cached: true }));
  session.on('Network.responseReceived', event => { if (event.response.fromDiskCache) files.push({ path: paths.get(event.requestId)!, cached: true });
    else files.push({ path: paths.get(event.requestId)!, cached: false }); });
  await page.goto('about:blank');
  await page.goto(running.url + '/#garden');
  await card('rake').waitFor();
  const cached = new Set(files.filter(file => file.cached).map(file => file.path));
  assert.ok([...cached].some(path => path?.endsWith('.js')) && [...cached].some(path => path?.endsWith('.css')), JSON.stringify(files));
  assert.ok([...cached].every(path => path?.startsWith('/assets/')), 'only built files may come from the cache');
  assert.deepEqual(errors, []);
  console.log('Poll smoke passed');
} finally {
  await browser.close();
  await stop();
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
