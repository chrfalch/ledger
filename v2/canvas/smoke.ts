// Run after "npx vite build v2/canvas" with "npx tsx v2/canvas/smoke.ts".
// Playwright intercepts all requests. No server, installed store or CLI.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { PlanningStore } from '../core/planning.js';
import { applyFixtureCommand, type FixtureCommand } from '../server/commands.js';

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
  await page.clock.install();
  page.setDefaultTimeout(4000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  let failLoad = true;
  let failHistory = true;
  let failActivity = true;
  let dropCreation = false;
  let dropPromotion = false;
  const commands: FixtureCommand[] = [];
  const historyRequests: string[] = [];
  let spaceReads = 0;
  async function expectPollingPaused() {
    const before = spaceReads;
    await page.clock.fastForward(3000);
    assert.equal(spaceReads, before);
  }
  await page.route('**/*', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === '/api/spaces') {
      spaceReads++;
      if (failLoad) {
        failLoad = false;
        return route.fulfill({ status: 503, json: { error: 'Fixture unavailable' } });
      }
      return route.fulfill({ json: store.listSpaces() });
    }
    const history = /^\/api\/spaces\/([a-zA-Z0-9_-]{1,128})\/items\/([a-zA-Z0-9_-]{1,128})\/history$/.exec(path);
    if (history) {
      const [, spaceId, itemId] = history;
      historyRequests.push(`${spaceId}/${itemId}`);
      if (failHistory) {
        failHistory = false;
        return route.fulfill({ status: 503, json: { error: 'History unavailable' } });
      }
      const placement = store.getPlacement(spaceId, itemId);
      if (!placement || 'removed' in placement) return route.fulfill({ status: 404, json: { error: 'Unknown item' } });
      return route.fulfill({
        json: store.history(itemId).map(({ revision, kind, title }) => ({ revision, kind, title })),
      });
    }
    if (path.endsWith('/activity')) {
      assert.equal(request.headers()['x-ledger-view'], 'test-view');
      if (failActivity) {
        failActivity = false;
        return route.fulfill({ status: 503, json: { error: 'Activity unavailable' } });
      }
      return route.fulfill({ json: store.activity(path.split('/').at(-2)!) });
    }
    if (path.startsWith('/api/spaces/')) return route.fulfill({
      headers: { 'X-Ledger-View': 'test-view' }, json: store.view(path.split('/').at(-1)!),
    });
    if (path === '/api/commands') {
      assert.equal(request.method(), 'POST');
      assert.equal(request.headers()['x-ledger-fixture'], '1');
      assert.equal(request.headers()['content-type'], 'application/json');
      const command = request.postDataJSON();
      commands.push(command);
      try {
        const json = applyFixtureCommand(store, command);
        if (command.action === 'promote-and-place' && dropPromotion) {
          dropPromotion = false;
          return route.fulfill({ status: 503, json: { error: 'Lost promotion response' } });
        }
        if (command.action === 'create-and-place' && dropCreation) {
          dropCreation = false;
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
  await expectPollingPaused();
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
  assert.deepEqual(historyRequests, []);
  await card.locator('.content').click();
  const historyRegion = page.getByRole('region', { name: 'History' });
  await historyRegion.getByText(/History unavailable/).waitFor();
  await historyRegion.getByRole('button', { name: 'Retry' }).click();
  await historyRegion.getByText('Created as idea').waitFor();
  await historyRegion.getByText('Explore a compact sidebar').waitFor();
  await page.getByLabel('Title', { exact: true }).fill('My change');
  store.apply({ action: 'rename', id: 'navigation', operation: 'remote', title: 'Newer title', revision: 1 });
  await expectPollingPaused();
  await button('Save name').click();
  await page.getByText(/Stale revision/).waitFor();
  assert.equal(await page.locator('dialog h3').textContent(), 'Newer title');
  assert.equal(await page.locator('input').inputValue(), 'My change');
  await historyRegion.getByText('r2').waitFor();
  await historyRegion.getByText('Newer title').waitFor();
  await button('Save name').click();
  await card.getByText('My change').click();
  await historyRegion.getByText('r3').waitFor();
  await historyRegion.getByText('My change').waitFor();
  await button('Promote to task').click();
  await ready();
  assert.equal(store.get('navigation')?.kind, 'task');
  await card.locator('.content').click();
  await historyRegion.getByText('r4').waitFor();
  await historyRegion.getByText('Promoted from idea to task').waitFor();
  assert.deepEqual(await historyRegion.locator('li .rev').allTextContents(), ['r4', 'r3', 'r2', 'r1']);
  assert.ok(historyRequests.every(entry => entry === 'research/navigation'));
  await button('Remove from space').click();
  await button('Confirm removal').click();
  await button('Add an idea or task').waitFor();
  await button('Activity').press('Enter');
  await page.getByText('Could not load activity.').waitFor();
  await button('Retry').press('Enter');
  await page.getByText('No recorded changes for the visible cards.').waitFor();
  await expectPollingPaused();
  await page.keyboard.press('Escape');
  await page.getByRole('complementary').waitFor({ state: 'detached' });
  assert.ok(await button('Activity').evaluate(el => el === document.activeElement));
  assert.equal(store.view('design')!.entries.find(e => e.item.id === 'navigation')!.item.title, 'My change');
  await button('Add item').click();
  await button('task').click();
  await page.getByLabel('Title', { exact: true }).fill('Retry safely');
  const creationIndex = commands.length;
  dropCreation = true;
  await button('Add task').click();
  await button('Retry').click();
  await page.getByText('Retry safely').waitFor();
  const creation = commands[creationIndex];
  assert.ok(creation.action === 'create-and-place');
  assert.deepEqual(commands.slice(creationIndex), [creation, creation]);
  assert.equal(creation.spaceId, 'research');
  assert.equal(store.activity('research')!.entries.filter(e => e.itemId === creation.id).length, 1);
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

  // Edit a shared task. Only the new child's active space gets a placement.
  const parentId = store.view('research')!.entries[0].item.id;
  const other = store.apply({ action: 'add-placement', operation: 'other', spaceId: 'design', itemId: parentId, revision: 0 });
  const node = (id: string) => page.locator(`.react-flow__node[data-id="${id}"]`);
  const parent = node(parentId);
  const dialog = page.getByRole('dialog');
  const title = dialog.getByLabel('Title', { exact: true });
  const link = 'https://example.invalid/plan';
  await page.getByLabel('Space', { exact: true }).selectOption('research');
  await parent.getByText('Add subtask').click();
  await title.fill('Check spacing');
  await dialog.getByLabel('Link (optional)').fill('https://example.invalid/draft');
  await dialog.getByRole('button', { name: 'Add subtask' }).click();
  await parent.getByText('Check spacing').click();
  await title.fill('Check spacing on phones');
  const row = store.view('research')!.entries[0].rows![0];
  store.apply({ action: 'edit-row', operation: 'remote-row', parentId, rowId: row.rowId, revision: 1, title: 'New scope', link });
  await button('Save subtask').click();
  await dialog.getByText(/Stale revision/).waitFor();
  assert.equal(await dialog.locator('h3').textContent(), 'New scope');
  assert.equal(await title.inputValue(), 'Check spacing on phones');
  assert.equal(await dialog.getByLabel('Link (optional)').inputValue(), link);
  await button('Save subtask').click();
  await parent.getByRole('checkbox', { name: 'Check spacing on phones' }).click();
  await parent.getByText('1/1').waitFor();
  assert.ok(await parent.getByRole('checkbox').isChecked());
  assert.equal(await parent.getByRole('link').getAttribute('href'), link);
  assert.equal(store.get(parentId)!.revision, 1);
  const original = store.getPlacement('research', parentId);
  dropPromotion = true;
  const startIndex = commands.length;
  await parent.getByTitle('Promote to child task').click();
  await page.getByText(/Lost promotion response/).waitFor();
  const promotion = commands[startIndex];
  assert.ok(promotion.action === 'promote-and-place');
  assert.equal(promotion.spaceId, 'research');
  assert.ok(store.getPlacement('research', promotion.childId));
  await button('Retry').click();
  await ready();
  assert.deepEqual(commands.slice(startIndex), [promotion, promotion]);
  assert.equal(store.view('research')!.entries.length, 2);
  assert.deepEqual(store.getPlacement('research', parentId), original);
  const child = node(promotion.childId);
  const edge = page.locator('.react-flow__edge-path');
  await edge.waitFor({ state: 'attached' });
  await child.getByText('Check spacing on phones').waitFor();
  assert.equal(await parent.getByRole('checkbox').count(), 0);
  assert.equal(await parent.getByTitle('Promote to child task').count(), 0);
  await parent.getByTitle(/Open child/).click();
  await dialog.getByText('Completed').waitFor();
  assert.equal(await dialog.getByRole('link').getAttribute('href'), link);
  await historyRegion.getByText('Created as task').waitFor();
  assert.deepEqual(await historyRegion.locator('li .rev').allTextContents(), ['r1']);
  assert.doesNotMatch(await historyRegion.innerText(), /example\.invalid|Retry safely|Completed/);
  await dialog.getByText('Parent · Retry safely').click();
  await dialog.getByRole('heading', { name: 'Retry safely' }).waitFor();
  await button('Close').click();

  await button('Activity').click();
  const activity = page.getByRole('complementary', { name: 'Space activity' });
  await activity.getByText('Promoted subtask to child task').waitFor();
  assert.doesNotMatch(await activity.innerText(), /example\.invalid|https?:/);
  assert.equal(await activity.getByRole('link').count(), 0);
  await button('Close activity').click();

  await page.setViewportSize({ width: 1280, height: 780 });
  await page.emulateMedia({ colorScheme: 'light' });
  await page.reload();
  await edge.waitFor({ state: 'attached' });
  const childBox = (await child.boundingBox())!;
  await page.mouse.move(childBox.x + 40, childBox.y + 25);
  await page.mouse.down();
  await page.mouse.move(childBox.x + 230, childBox.y + 40, { steps: 10 });
  await page.mouse.up();
  await ready();
  const pinned = store.getPlacement('research', promotion.childId)!;
  assert.ok(!('removed' in pinned) && pinned.position);
  assert.deepEqual(store.getPlacement('research', parentId), original);
  assert.equal(store.get(promotion.childId)!.parentId, parentId);
  await parent.getByTitle('Fold', { exact: true }).click();
  await child.waitFor({ state: 'detached' });
  await page.reload();
  await parent.getByText('1/1').waitFor();
  assert.equal(await edge.count(), 0);
  assert.equal(await child.count(), 0);
  assert.equal(await parent.locator('.row').count(), 0);
  await button('Design studio').click();
  await parent.getByText('Outside space').waitFor();
  assert.equal(await child.count(), 0);
  assert.equal(await edge.count(), 0);
  assert.equal(await parent.getByTitle('Promote to child task').count(), 0);
  assert.deepEqual(store.getPlacement('design', parentId), other);
  assert.equal(store.getPlacement('design', promotion.childId), undefined);
  await button('Research').click();
  await parent.getByTitle('Unfold').click();
  await edge.waitFor({ state: 'attached' });
  await child.waitFor();
  assert.deepEqual(store.getPlacement('research', promotion.childId), pinned);
  // Multiple branches stay distinct and a folded ancestor hides all levels.
  for (const [owner, name] of [[parent, 'Check tablet'], [child, 'Check landscape']] as const) {
    await owner.getByText('Add subtask').click();
    await title.fill(name);
    await dialog.getByRole('button', { name: 'Add subtask' }).click();
    await owner.getByTitle('Promote to child task').click();
    await ready();
  }
  await edge.nth(2).waitFor({ state: 'attached' });
  const grandchild = page.locator('.card strong').filter({ hasText: 'Check landscape' });
  await child.getByTitle('Fold', { exact: true }).click();
  await edge.nth(2).waitFor({ state: 'detached' });
  await parent.getByTitle('Fold', { exact: true }).click();
  await child.waitFor({ state: 'detached' });
  assert.equal(await page.locator('.card').count(), 1);
  await parent.getByTitle('Unfold').click();
  await child.getByTitle('Unfold').waitFor();
  assert.equal(await page.locator('.card').count(), 3);
  await child.getByTitle('Unfold').click();
  await grandchild.waitFor();
  assert.equal(await page.locator('.card').count(), 4);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  store.close();
}
