// Run after building the canvas. All requests are intercepted, with no live workspace.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { PlanningStore } from '../core/planning.js';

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
const errors: string[] = [];
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 375, height: 700 } });
  page.setDefaultTimeout(5000);
  await page.clock.install();
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => {
    const path = new URL(route.request().url()).pathname;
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

  const details = page.locator('dialog details.usage');
  const toggle = details.locator('summary');
  await page.goto('https://fixture.invalid/?idea#s?task=idea');
  await page.getByRole('dialog').waitFor();
  assert.equal(await details.count(), 0);
  await page.goto('https://fixture.invalid/?task#s?task=task');
  await toggle.waitFor();
  await page.clock.fastForward(5000);
  assert.deepEqual(requests, []);
  await toggle.click();
  await details.getByText('No usage received.').waitFor();
  await toggle.click();
  await details.locator('p').waitFor({ state: 'detached' });
  usage = { taskId: 'other', task, tree };
  await toggle.click();
  await details.getByText(/Usage unavailable/).waitFor();
  await toggle.click();
  await details.locator('p').waitFor({ state: 'detached' });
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
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  store.close();
}
