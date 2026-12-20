// Run with tsx after building the canvas. All requests use an in-memory fixture.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { PlanningStore } from '../core/planning.js';
import { applyFixtureCommand } from '../server/commands.js';

const store = PlanningStore.memory();
for (const spaceId of ['source', 'target']) {
  store.apply({ action: 'create-space', operation: spaceId, spaceId, title: spaceId });
}
store.createAndPlace({ action: 'create', operation: 'create', id: 'example', kind: 'idea', title: 'Example' },
  'source', 'place');
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(4000);
  await page.route('**/*', route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === '/api/spaces') return route.fulfill({ json: store.listSpaces() });
    if (/^\/api\/spaces\/[\w-]+$/.test(path)) return route.fulfill({ json: store.view(path.split('/').at(-1)!) });
    if (path === '/api/spaces/source/items/example/placements') {
      return route.fulfill({ json: store.listSpaces().map(({ id: spaceId }) => {
        const placement = store.getPlacement(spaceId, 'example');
        return { spaceId, revision: placement?.revision ?? 0, placed: !!placement && !('removed' in placement) };
      }) });
    }
    if (path === '/api/commands') {
      try {
        return route.fulfill({ json: applyFixtureCommand(store, request.postDataJSON()) });
      } catch (error) {
        return route.fulfill({ status: 409, json: { error: (error as Error).message } });
      }
    }
    if (path === '/' || path.startsWith('/assets/')) {
      return route.fulfill({ path: (process.env.CANVAS_DIST ?? 'v2/canvas/dist') + (path === '/' ? '/index.html' : path) });
    }
    return route.abort();
  });
  await page.goto('https://fixture.invalid/#source?task=example');
  const more = page.getByRole('button', { name: 'More task actions' });
  await more.click();
  await page.getByRole('button', { name: 'Share across spaces' }).click();
  assert.equal(await more.getAttribute('aria-expanded'), 'false');
  const share = page.getByRole('button', { name: 'Share with target' });
  await share.waitFor();
  // Another user adds and removes the item while the original dialog stays open.
  const pair = { spaceId: 'target', itemId: 'example' };
  store.apply({ ...pair, action: 'add-placement', operation: 'add', revision: 0 });
  store.apply({ ...pair, action: 'remove-placement', operation: 'remove', revision: 1 });
  await share.click();
  await page.getByText(/Stale revision/).waitFor();
  assert.equal(store.view('target')!.entries.length, 0);
  await share.click();
  await page.getByRole('dialog').getByText('Shared', { exact: true }).waitFor();
  assert.equal(store.getPlacement('target', 'example')?.revision, 3);
  assert.equal(store.getPlacement('source', 'example')?.revision, 1);
  assert.equal(await share.count(), 0);

  const spaces = page.getByRole('button', { name: /^Space(?:s|:|$)/ });
  const click = (name: string) => page.getByRole('button', { name, exact: true }).click();
  await click('Close');
  await spaces.click();
  await click('New space');
  await page.getByLabel('Space name').fill('New plan');
  await click('Create space');
  await page.getByRole('button', { name: 'Space: New plan' }).waitFor();
  await spaces.click();
  await click('Rename or move space');
  await page.getByLabel('Space name').fill('Updated plan');
  await click('Save name');
  await page.getByRole('button', { name: 'Space: Updated plan' }).waitFor();
  assert.equal(store.listSpaces().find(space => space.title === 'Updated plan')?.revision, 2);
} finally {
  await browser.close();
}
