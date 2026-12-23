// Run after building the canvas. All requests are intercepted, with no live workspace.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { PlanningStore } from '../core/planning.js';
import { applyFixtureCommand } from '../server/commands.js';

const store = PlanningStore.memory();
store.apply({ action: 'create-space', operation: 'space', spaceId: 's', title: 'Space' });
for (const [id, kind] of [['idea', 'idea'], ['task', 'task'], ['other', 'task']] as const) {
  store.createAndPlace({ action: 'create', operation: id, id, kind, title: id }, 's', 'place-' + id);
}

const task = {
  includedTaskCount: 1,
  observed: { usage: { input: 60, output: 25, cacheRead: 400, cacheWrite5m: 10, cacheWrite1h: 5 }, totalTokens: 500, unpricedTokens: 30, pricedSubtotalUsd: 0.0123 },
  estimated: { totalTokens: 90, unpricedTokens: 90, pricedSubtotalUsd: null },
  attempts: 3, failedAttempts: 1, unresolvedAttempts: 0, missingUsageCount: 2, offlineGaps: 1,
  labels: ['unknown-price'], costCoverage: 'partial', elapsedMs: 62000, activeDurationMs: 3000,
};
const tree = { ...task, includedTaskCount: 2, observed: { ...task.observed, usage: { ...task.observed.usage, input: 160 }, totalTokens: 600 } };
let usage: unknown = null;
const requests: string[] = [];
let fleetRequests = 0;
const errors: string[] = [];
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 375, height: 700 } });
  page.setDefaultTimeout(5000);
  await page.clock.install();
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/commands') {
      try {
        return route.fulfill({ json: applyFixtureCommand(store, route.request().postDataJSON()) });
      } catch (error) {
        return route.fulfill({ status: 409, json: { error: (error as Error).message } });
      }
    }
    if (path === '/api/fleet') {
      fleetRequests++;
      return route.fulfill({ json: { machines: [{ id: 'desk', lastSeen: Date.now(), runningTasks: 0,
        subscriptionRemaining: 60, capabilities: ['codex.quota', 'runtime.node26', 'repo.org.app'] }], events: [] } });
    }
    if (path === '/api/spaces') return route.fulfill({ json: store.listSpaces() });
    if (path === '/api/spaces/s') return route.fulfill({ json: store.view('s') });
    if (path.endsWith('/execution') || path.endsWith('/worktree')) return route.fulfill({ json: null });
    if (path.endsWith('/history')) return route.fulfill({ json: [] });
    if (path.endsWith('/usage')) {
      requests.push(route.request().method() + ' ' + path);
      return route.fulfill({ json: usage });
    }
    if (path === '/' || path.startsWith('/assets/')) {
      return route.fulfill({ path: (process.env.CANVAS_DIST ?? 'v2/canvas/dist') + (path === '/' ? '/index.html' : path) });
    }
    return route.abort();
  });

  // Usage sits in Run & details. It loads once each time that disclosure opens and never polls.
  const run = page.locator('dialog [data-details="run"]');
  const details = run.locator('section.usage');
  const toggle = run.locator('> summary');
  await page.goto('https://fixture.invalid/?idea#s?task=idea');
  await page.getByRole('dialog').waitFor();
  await toggle.click();
  await run.getByText('Item ID').waitFor();
  assert.equal(await details.count(), 0);
  await page.goto('https://fixture.invalid/?task#s?task=task');
  await toggle.waitFor();
  await page.clock.fastForward(5000);
  assert.deepEqual(requests, []);
  await toggle.click();
  await details.getByText('No usage received.').waitFor();
  await toggle.click();
  await details.waitFor({ state: 'detached' });
  usage = { taskId: 'other', task, tree };
  await toggle.click();
  await details.getByText(/Usage unavailable/).waitFor();
  await toggle.click();
  await details.waitFor({ state: 'detached' });
  usage = { taskId: 'task', task, tree };
  await toggle.click();
  await details.getByText('This task', { exact: true }).waitFor();
  await page.clock.fastForward(15000);
  // Metrics render as label and value cells. Compare the text without layout line breaks.
  const content = (await details.innerText()).replace(/\s+/g, ' ');
  for (const phrase of ['Observed 500 tokens', '30 unpriced', '60 fresh input · 25 output · 400 cache reads · 15 cache writes', '$0.0123', 'Estimated 90 tokens',
    'No priced subtotal', 'Elapsed 1m 2s', 'Active 3s', 'Failed 1', 'Cost coverage Partial',
    'Missing usage 2', 'Offline gaps 1', 'Task tree (2 tasks', 'Observed 600 tokens', '160 fresh input']) {
    assert.ok(content.includes(phrase), content);
  }
  assert.equal(await details.locator('button, input, select, textarea').count(), 0);
  assert.ok(await details.evaluate(el => el.scrollWidth <= el.clientWidth));
  assert.deepEqual(requests, Array(3).fill('GET /api/spaces/s/items/task/usage'));

  // The record lists the item ID with a copy button, the revision and the space, without a position.
  const record = run.locator('dl.task-record');
  assert.equal((await record.innerText()).replace(/\s+/g, ' ').trim(), 'Item ID task Revision 1 Space Space');
  await page.evaluate(`Object.defineProperty(navigator, 'clipboard', {
    configurable: true, value: { writeText(text) { window.copied = text; return Promise.resolve(); } },
  })`);
  await record.getByRole('button', { name: 'Copy item ID' }).click();
  await record.getByText('Copied', { exact: true }).waitFor();
  assert.equal(await page.evaluate('window.copied'), 'task');

  // Requirements open from an inline pencil. The fleet is read only while the editor or preview shows.
  const root = page.locator('dialog .task-details');
  const placement = run.locator('.task-placement');
  const pencil = placement.getByRole('button', { name: 'Edit requirements' });
  assert.equal(fleetRequests, 0);
  assert.equal(await root.getAttribute('data-unsaved-requirements'), 'false');
  await placement.getByText('None selected').waitFor();
  await pencil.click();
  await placement.getByLabel('Node runtime').waitFor();
  await placement.locator('option', { hasText: 'Node 26' }).waitFor({ state: 'attached' });
  assert.ok(fleetRequests > 0);
  assert.equal(await root.getAttribute('data-unsaved-requirements'), 'false');
  await placement.getByLabel('Node runtime').selectOption('runtime.node26');
  await placement.getByLabel('Require Xcode').check();
  await placement.getByLabel('Xcode version').fill('27.3');
  assert.equal(await root.getAttribute('data-unsaved-requirements'), 'true');

  // A dirty draft survives a collapse and a new item revision.
  await toggle.click();
  await placement.waitFor({ state: 'detached' });
  await run.locator('> summary').getByText('Unsaved requirements').waitFor();
  assert.equal(await root.getAttribute('data-unsaved-requirements'), 'true');
  const idle = fleetRequests;
  await page.clock.fastForward(6000);
  assert.equal(fleetRequests, idle);
  await page.getByRole('button', { name: 'Edit title' }).press('Enter');
  await page.getByRole('textbox', { name: 'Title', exact: true }).fill('task renamed');
  await page.keyboard.press('Enter');
  await page.getByRole('dialog').getByRole('heading', { name: 'task renamed' }).waitFor();
  await page.locator('.save-status .saved').waitFor();
  await toggle.click();
  await record.getByText('2', { exact: true }).waitFor();
  assert.equal(await placement.getByLabel('Node runtime').inputValue(), 'runtime.node26');
  assert.equal(await placement.getByLabel('Xcode version').inputValue(), '27.3');
  assert.equal(await root.getAttribute('data-unsaved-requirements'), 'true');
  await placement.getByRole('button', { name: 'Save requirements' }).click();
  await page.locator('dialog .task-details[data-unsaved-requirements="false"]').waitFor();
  assert.deepEqual(store.view('s')!.entries.find(e => e.item.id === 'task')!.item.requirements, ['runtime.node26', 'tool.xcode>=27.3']);
  assert.equal(await placement.getByLabel('Node runtime').count(), 0);
  await placement.getByText('Node 26', { exact: false }).first().waitFor();

  // Discarding an edit returns to the shared value.
  await pencil.click();
  await placement.getByLabel('Require Xcode').uncheck();
  assert.equal(await root.getAttribute('data-unsaved-requirements'), 'true');
  await placement.getByRole('button', { name: 'Discard draft' }).click();
  assert.equal(await root.getAttribute('data-unsaved-requirements'), 'false');
  assert.ok(await run.evaluate(el => el.scrollWidth <= el.clientWidth));
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  store.close();
}
