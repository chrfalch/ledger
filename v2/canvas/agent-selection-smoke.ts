// Run after building the canvas. All requests are intercepted, with no live workspace.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { PlanningStore } from '../core/planning.js';
import { chooseStates } from './smoke-more.js';

const store = PlanningStore.memory();
store.apply({ action: 'create-space', operation: 'space', spaceId: 's', title: 'Space' });
for (const [id, kind] of [['idea', 'idea'], ['task', 'task'], ['other', 'task']] as const) {
  store.createAndPlace({ action: 'create', operation: id, id, kind, title: id }, 's', 'place-' + id);
}

let current: { revision: number; itemIds: string[] } = { revision: 0, itemIds: [] };
const writes: unknown[] = [];
const errors: string[] = [];
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === '/api/spaces') return route.fulfill({ json: store.listSpaces() });
    if (path === '/api/spaces/s') return route.fulfill({ json: store.view('s') });
    if (path === '/api/canvases') {
      assert.equal(request.method(), 'POST');
      const { session, spaceId, ...body } = request.postDataJSON();
      assert.match(session, /^[0-9a-f]{32}$/);
      assert.equal(spaceId, 's');
      if ('revision' in body) {
        writes.push([request.headers()['x-ledger-fixture'], body]);
        if (writes.length === 2) {
          current = { revision: 3, itemIds: ['other'] };
          return route.fulfill({ status: 409, json: {} });
        }
        current = { revision: current.revision + 1, itemIds: body.itemIds };
      }
      return route.fulfill({ json: { ...current, spaceId, number: 42, identity: 'fixture', cue: null } });
    }
    if (path === '/' || path.startsWith('/assets/')) {
      return route.fulfill({ path: (process.env.CANVAS_DIST ?? 'v2/canvas/dist') + (path === '/' ? '/index.html' : path) });
    }
    return route.abort();
  });
  const url = 'https://fixture.invalid/#s?task=task';
  await page.goto(url);
  await page.locator('.canvas-number[data-number="042"]').waitFor();
  const dialog = page.getByRole('dialog');
  const badge = page.locator('.agent-badge');
  const selected = page.locator('.card[data-agent-selected]');
  const more = dialog.getByRole('button', { name: 'More task actions' });
  await more.click();
  const select = dialog.getByText('Select for agent', { exact: true });
  await select.click();
  await selected.locator('#card-task').waitFor();
  await badge.getByText('task', { exact: true }).waitFor();
  current = { revision: 2, itemIds: [] };
  await select.waitFor();
  await selected.waitFor({ state: 'detached' });
  await select.click();
  await dialog.getByText(/Selection changed elsewhere/).waitFor();
  await selected.locator('#card-other').waitFor();
  assert.equal(page.url(), url);
  await page.keyboard.press('Escape');
  await more.waitFor();
  assert.equal(await more.getAttribute('aria-expanded'), 'false');
  await page.keyboard.press('Escape');
  await page.locator('#card-task').click({ modifiers: ['Shift'] });
  await badge.getByText('2 tasks selected').waitFor();
  assert.equal(await selected.count(), 2);
  await page.locator('#card-task').click();
  await more.click();
  await dialog.getByRole('button', { name: 'Clear agent selection' }).waitFor();
  await page.keyboard.press('Escape');
  await badge.getByText('task', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await page.locator('#card-other').click();
  await badge.getByText('other', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await chooseStates(page);
  await page.getByRole('button', { name: 'Select none' }).click();
  await page.keyboard.press('Escape');
  await selected.waitFor({ state: 'detached' });
  await badge.getByText('other', { exact: true }).waitFor();
  await badge.getByRole('button', { name: 'Clear agent selection' }).click();
  await badge.waitFor({ state: 'detached' });
  assert.deepEqual(writes, [
    ['1', { itemIds: ['task'], revision: 0 }],
    ['1', { itemIds: ['task'], revision: 2 }],
    ['1', { itemIds: ['other', 'task'], revision: 3 }],
    ['1', { itemIds: ['task'], revision: 4 }],
    ['1', { itemIds: ['other'], revision: 5 }],
    ['1', { itemIds: [], revision: 6 }],
  ]);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
