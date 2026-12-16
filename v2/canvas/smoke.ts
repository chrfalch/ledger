// Run after "npx vite build v2/canvas" with "npx tsx v2/canvas/smoke.ts".
// Playwright intercepts all requests. No server, installed store or CLI.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { PlanningStore } from '../core/planning.js';

const store = PlanningStore.memory();
for (const spaceId of ['design', 'research']) {
  store.apply({ action: 'create-space', operation: spaceId, spaceId, title: spaceId === 'design' ? 'Design studio' : 'Research' });
}
for (const [id, title, kind] of [
  ['navigation', 'Explore a compact sidebar', 'idea'],
  ['onboarding', 'Review the welcome flow on mobile', 'task'],
  ['palette', 'Try a warmer palette', 'idea'],
  ['layout', 'Adapt the grid to small screens', 'task'],
  ['feedback', 'Sketch a feedback widget', 'idea'],
] as const) {
  store.apply({ action: 'create', operation: id, id, title, kind });
  store.apply({ action: 'add-placement', operation: id + '-add', itemId: id, spaceId: 'design', revision: 0 });
}
store.apply({ action: 'add-placement', operation: 'shared', itemId: 'navigation', spaceId: 'research', revision: 0 });

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 780 } });
  page.setDefaultTimeout(4000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  let failLoad = true;
  let dropPlacement = false;
  await page.route('**/*', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === '/api/spaces') {
      if (failLoad) {
        failLoad = false;
        return route.fulfill({ status: 503, json: { error: 'Fixture unavailable' } });
      }
      return route.fulfill({ json: store.listSpaces() });
    }
    if (path.startsWith('/api/spaces/')) return route.fulfill({ json: store.view(path.split('/').at(-1)!) });
    if (path === '/api/commands') {
      assert.equal(request.method(), 'POST');
      assert.equal(request.headers()['x-ledger-fixture'], '1');
      assert.equal(request.headers()['content-type'], 'application/json');
      const command = request.postDataJSON();
      try {
        const json = store.apply(command);
        if (command.action === 'add-placement' && dropPlacement) {
          dropPlacement = false;
          return route.abort();
        }
        return route.fulfill({ json });
      } catch (error) {
        return route.fulfill({ status: 409, json: { error: (error as Error).message } });
      }
    }
    if (path === '/' || path.startsWith('/assets/')) {
      return route.fulfill({ path: 'v2/canvas/dist' + (path === '/' ? '/index.html' : path) });
    }
    return route.abort();
  });

  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const card = page.locator('[data-id="navigation"]');
  const ready = () => page.locator('[aria-busy=false]').first().waitFor();
  await page.goto('https://fixture.invalid/');
  await page.getByText(/Fixture unavailable/).waitFor();
  await button('Retry').click();
  await card.waitFor();
  await card.getByTitle('Bookmark').click();
  await card.getByTitle('Remove bookmark').waitFor();
  const percent = page.locator('output');
  const initial = await percent.textContent();
  await button('Zoom out').click();
  await page.waitForFunction(value => document.querySelector('output')?.textContent !== value, initial);
  await button('Fit to view').click();
  await page.getByText(initial!, { exact: true }).waitFor();
  const beforePan = (await card.boundingBox())!;
  await page.mouse.move(315, 120);
  await page.mouse.down();
  await page.mouse.move(281, 135, { steps: 5 });
  await page.mouse.up();
  const box = (await card.boundingBox())!;
  assert.ok(box.x < beforePan.x && box.y > beforePan.y);
  const start = { x: box.x + 45, y: box.y + 30 };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 65, start.y + 80, { steps: 12 });
  await page.mouse.up();
  await ready();
  const moved = store.getPlacement('design', 'navigation')!;
  assert.ok(!('removed' in moved) && moved.position && moved.bookmarked);
  await card.getByTitle('Fold', { exact: true }).click();
  await ready();
  await page.reload();
  await card.getByTitle('Unfold').waitFor();
  await card.getByTitle('Remove bookmark').waitFor();
  const saved = store.getPlacement('design', 'navigation')!;
  assert.ok(!('removed' in saved) && saved.folded);
  assert.deepEqual(saved.position, moved.position);
  const rendered = await card.evaluate(element => {
    const matrix = new DOMMatrix(getComputedStyle(element).transform);
    return { x: matrix.e, y: matrix.f };
  });
  assert.ok(Math.abs(rendered.x - moved.position.x) < 0.01 && Math.abs(rendered.y - moved.position.y) < 0.01);
  await button('Research').click();
  await card.getByTitle('Bookmark').waitFor();
  await card.getByTitle('Fold', { exact: true }).waitFor();
  await card.locator('.content').click();
  await page.getByLabel('Title', { exact: true }).fill('My change');
  store.apply({ action: 'rename', id: 'navigation', operation: 'remote', title: 'Newer title', revision: 1 });
  await button('Save name').click();
  await page.getByText(/Stale revision/).waitFor();
  assert.equal(await page.locator('dialog h3').textContent(), 'Newer title');
  assert.equal(await page.locator('input').inputValue(), 'My change');
  await button('Save name').click();
  await card.getByText('My change').click();
  await button('Promote to task').click();
  await ready();
  assert.equal(store.get('navigation')?.kind, 'task');
  await card.locator('.content').click();
  await button('Remove from space').click();
  await button('Confirm removal').click();
  await button('Add an idea or task').waitFor();
  assert.equal(store.view('design')!.entries.find(e => e.item.id === 'navigation')!.item.title, 'My change');
  await button('Add item').click();
  await button('task').click();
  await page.getByLabel('Title', { exact: true }).fill('Retry safely');
  dropPlacement = true;
  await button('Add task').click();
  await button('Retry').click();
  await page.getByText('Retry safely').waitFor();
  assert.equal(store.view('research')!.entries.length, 1);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.getByLabel('Space', { exact: true }).selectOption('design');
  await card.waitFor();
  const first = (await page.locator('.card').first().boundingBox())!;
  assert.ok(first.width > 220 && first.x >= 0 && first.x + first.width <= 390);
  await page.getByLabel('Bookmarks', { exact: true }).selectOption('navigation');
  await button('Close').click();
  const focused = (await card.boundingBox())!;
  assert.ok(focused.x >= 0 && focused.x + focused.width <= 390);
  await button('New space').click();
  await page.getByLabel('Space name').fill('New plan');
  await button('Create space').click();
  await page.getByRole('heading', { name: 'New plan' }).waitFor();
  await button('Rename space').click();
  await page.getByLabel('Space name').fill('Updated plan');
  await button('Save name').click();
  await page.getByRole('heading', { name: 'Updated plan' }).waitFor();
  await page.reload();
  await page.getByRole('heading', { name: 'Updated plan' }).waitFor();
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  store.close();
}
