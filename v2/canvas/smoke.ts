// Run after "npx vite build v2/canvas" with "npx tsx v2/canvas/smoke.ts".
// Playwright intercepts all requests. No server, installed store or CLI.
import assert from 'node:assert/strict';
import { add } from './smoke-add.js';
import { chromium } from 'playwright';
import { PlanningStore } from '../core/planning.js';
import { createTree } from '../client/tree.js';
import { applyFixtureCommand, type FixtureCommand } from '../server/commands.js';
import type { TreeCommand } from '../server/server.js';
import { more, chooseStates, manage } from './smoke-more.js';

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
  let historyFailures = 2;
  let failActivity = true;
  let dropCreation = false;
  let dropPromotion = false;
  const commands: (FixtureCommand | TreeCommand)[] = [];
  function applyCommand(command: FixtureCommand | TreeCommand) {
    if (command.action !== 'create-tree') return applyFixtureCommand(store, command);
    const { action: _, spaceId, ...tree } = command;
    return { created: createTree(store, spaceId, tree).created.map(item => item.id) };
  }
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
      if (historyFailures > 0) {
        if (--historyFailures === 1) return route.fulfill({ status: 502, body: '' });
        return route.fulfill({ status: 503, json: { error: 'History unavailable' } });
      }
      const placement = store.getPlacement(spaceId, itemId);
      if (!placement || 'removed' in placement) return route.fulfill({ status: 404, json: { error: 'Unknown item' } });
      return route.fulfill({
        json: store.history(itemId).map(({ revision, kind, title }) => ({ revision, kind, title })),
      });
    }
    if (/^\/api\/spaces\/.*\/activity$/.test(path)) {
      assert.equal(request.headers()['x-ledger-view'], 'test-view');
      if (failActivity) {
        failActivity = false;
        return route.fulfill({ status: 503, json: { error: 'Activity unavailable' } });
      }
      return route.fulfill({ json: store.activity(path.split('/').at(-2)!) });
    }
    if (path.endsWith('/execution')) return route.fulfill({ json: null });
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
        const json = applyCommand(command);
        if (command.action === 'promote-and-place' && dropPromotion) {
          dropPromotion = false;
          return route.fulfill({ status: 503, json: { error: 'Lost promotion response' } });
        }
        if (command.action === 'create-tree' && dropCreation) {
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

  const spaces = page.getByRole('button', { name: /^Space(?:s|:|$)/ });
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const card = page.locator('[data-id="navigation"]');
  const ready = () => page.locator('[aria-busy=false]').first().waitFor();
  await page.goto('https://fixture.invalid/');
  await page.getByText(/Fixture unavailable/).waitFor();
  await button('Retry').click();
  await card.waitFor();
  await card.getByTitle('Bookmark').click();
  await card.getByTitle('Remove bookmark').waitFor();
  await more(page, 'Bookmarks (1)');
  const bookmarkIcon = page.locator('.bookmarks-list .bookmark-option svg').first();
  assert.equal(await bookmarkIcon.locator('path').getAttribute('d'),
    await card.getByTitle('Remove bookmark').locator('path').getAttribute('d'));
  assert.equal(await bookmarkIcon.evaluate(el => getComputedStyle(el).fill === getComputedStyle(el).color), true);
  await page.keyboard.press('Escape');
  await button('More options').and(page.locator(':focus')).waitFor();
  assert.equal(await page.locator('.zoom, .react-flow__node.draggable').count(), 0);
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
  assert.ok(!('removed' in moved) && !moved.position && moved.bookmarked);
  await card.getByTitle('Fold', { exact: true }).click();
  await ready();
  await page.reload();
  await card.getByTitle('Unfold').waitFor();
  await card.getByTitle('Remove bookmark').waitFor();
  const saved = store.getPlacement('design', 'navigation')!;
  assert.ok(!('removed' in saved) && saved.folded);
  assert.deepEqual(saved.position, moved.position);
  await spaces.click();
  await button('Research').click();
  await card.getByTitle('Bookmark').waitFor();
  await card.getByTitle('Fold', { exact: true }).waitFor();
  assert.deepEqual(historyRequests, []);
  await card.locator('.content').click();
  const historyRegion = page.getByRole('region', { name: 'History' });
  async function openRevisions() {
    await page.locator('.sheet summary').filter({ hasText: 'Activity' }).click();
    await page.locator('.detail-switch button[data-view=history]').click();
  }
  await openRevisions();
  await historyRegion.getByText('Canvas service unavailable (HTTP 502)', { exact: false }).waitFor();
  await historyRegion.getByRole('button', { name: 'Retry' }).click();
  await historyRegion.getByText(/History unavailable/).waitFor();
  await historyRegion.getByRole('button', { name: 'Retry' }).click();
  await historyRegion.getByText('Created as idea').waitFor();
  await historyRegion.getByText('Explore a compact sidebar').waitFor();
  await button('Edit title').press('Enter');
  const naming = page.getByRole('textbox', { name: 'Title', exact: true });
  await naming.fill('My change');
  store.apply({ action: 'rename', id: 'navigation', operation: 'remote', title: 'Newer title', revision: 1 });
  // Details still poll coordinator notes, while the typed text stays and nothing is overwritten.
  await page.clock.fastForward(3000);
  const conflict = page.locator('.field-conflict');
  await conflict.getByText('Newer title').waitFor();
  assert.equal(await page.locator('dialog h2').textContent(), 'Newer title');
  assert.equal(await naming.inputValue(), 'My change');
  assert.equal(store.get('navigation')!.title, 'Newer title');
  await historyRegion.getByText('r2').waitFor();
  await historyRegion.getByText('Newer title').waitFor();
  await conflict.getByRole('button', { name: 'Keep mine' }).click();
  await naming.press('Enter');
  await page.getByRole('dialog').getByRole('heading', { name: 'My change', exact: true }).waitFor();
  await historyRegion.getByText('r3').waitFor();
  await historyRegion.getByText('My change').waitFor();
  await button('Promote to task').click();
  await ready();
  assert.equal(store.get('navigation')?.kind, 'task');
  await card.locator('.content').click();
  await openRevisions();
  await historyRegion.getByText('r4').waitFor();
  await historyRegion.getByText('Promoted from idea to task').waitFor();
  assert.deepEqual(await historyRegion.locator('li .rev').allTextContents(), ['r4', 'r3', 'r2', 'r1']);
  assert.ok(historyRequests.every(entry => entry === 'research/navigation'));
  await button('More task actions').click();
  await button('Remove from space').click();
  await button('Confirm removal').click();
  await button('Add an idea or task').waitFor();
  await button('Activity').press('Enter');
  await button('Raw log').press('Enter');
  await button('Plan history').click();
  await page.getByText('Could not load activity.').waitFor();
  const mark = button('Mark as checked');
  assert.ok(!await mark.count() || await mark.isDisabled());
  await button('Retry').press('Enter');
  await page.getByText('No recorded changes for the visible cards.').waitFor();
  assert.ok(!await mark.count() || await mark.isDisabled());
  await expectPollingPaused();
  await page.keyboard.press('Escape');
  await page.getByRole('complementary').waitFor({ state: 'detached' });
  assert.ok(await button('Activity').evaluate(el => el === document.activeElement));
  assert.equal(store.view('design')!.entries.find(e => e.item.id === 'navigation')!.item.title, 'My change');
  await button('Add item').click();
  await button('Create task').click();
  await page.getByRole('textbox', { name: 'Title', exact: true }).fill('Retry safely');
  const creationIndex = commands.length;
  dropCreation = true;
  await button('Add task').click();
  await page.getByText(/It will not be added twice/).waitFor();
  await button('Add task').click();
  await page.locator('dialog.new-task').waitFor({ state: 'detached' });
  await page.locator('.card').getByText('Retry safely').waitFor();
  const creation = commands[creationIndex];
  assert.ok(creation.action === 'create-tree' && 'root' in creation);
  assert.deepEqual(commands.slice(creationIndex), [creation, creation]);
  assert.equal(creation.spaceId, 'research');
  assert.equal(store.activity('research')!.entries.filter(e => e.itemId === creation.root.id).length, 1);
  assert.equal(store.view('research')!.entries.length, 1);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await spaces.click();
  await button('Design studio').click();
  await card.waitFor();
  const first = (await page.locator('.card').first().boundingBox())!;
  assert.ok(first.width > 220 && first.x >= 0 && first.x + first.width <= 390);
  await more(page, 'Bookmarks (1)');
  await page.getByRole('dialog', { name: 'Bookmarks' }).getByRole('button', { name: 'My change' }).click();
  await button('Close').click();
  const focused = (await card.boundingBox())!;
  assert.ok(focused.x >= 0 && focused.x + focused.width <= 390);
  await spaces.click();
  await button('New space').click();
  await page.getByLabel('Space name').fill('New plan');
  await button('Create space').click();
  await page.getByRole('button', { name: 'Space: New plan' }).waitFor();
  await spaces.click();
  await manage(page, 'Space settings');
  await page.getByRole('button', { name: /Change the name/ }).click();
  await page.getByLabel('Space name').fill('Updated plan');
  await button('Save').click();
  await page.getByRole('button', { name: 'Space: Updated plan' }).waitFor();
  await button('Close').click();
  await page.reload();
  await page.getByRole('button', { name: 'Space: Updated plan' }).waitFor();

  // Edit a shared task. Only the new child's active space gets a placement.
  const parentId = store.view('research')!.entries[0].item.id;
  const other = store.apply({ action: 'add-placement', operation: 'other', spaceId: 'design', itemId: parentId, revision: 0 });
  const node = (id: string) => page.locator(`.react-flow__node[data-id="${id}"]`);
  const parent = node(parentId);
  const dialog = page.getByRole('dialog');
  const relations = dialog.locator('.task-relations');
  const title = relations.getByLabel('Subtask title', { exact: true });
  const rowLink = relations.getByLabel('Subtask link');
  const saveRow = relations.getByRole('button', { name: 'Save', exact: true });
  const link = 'https://example.invalid/plan';
  await spaces.click();
  await button('Research').click();
  await parent.locator('.content').click();
  await add(page, 'Check spaces', 'Add subtask');
  await button('Edit subtask Check spaces').click();
  await title.fill('Check spacing');
  await rowLink.fill('https://example.invalid/draft');
  await saveRow.click();
  await button('Edit subtask Check spacing').click();
  await title.fill('Check spacing on phones');
  const row = store.view('research')!.entries[0].rows![0];
  store.apply({ action: 'edit-row', operation: 'remote-row', parentId, rowId: row.rowId, revision: 2, title: 'New scope', link });
  await saveRow.click();
  await dialog.getByText(/Stale revision/).waitFor();
  await relations.getByText(/This subtask changed/).waitFor();
  assert.equal(await title.inputValue(), 'Check spacing on phones');
  assert.equal(await rowLink.inputValue(), 'https://example.invalid/draft');
  assert.ok(await saveRow.isDisabled());
  await relations.getByRole('button', { name: 'Cancel' }).click();
  await button('Edit subtask New scope').click();
  assert.equal(await rowLink.inputValue(), link);
  await title.fill('Check spacing on phones');
  await saveRow.click();
  await button('Edit subtask Check spacing on phones').waitFor();
  await button('Close').click();
  await parent.getByRole('checkbox', { name: 'Check spacing on phones' }).click();
  await parent.getByText('1/1').waitFor();
  assert.ok(await parent.getByRole('checkbox').isChecked());
  assert.equal(await parent.getByRole('link').getAttribute('href'), link);
  assert.equal(store.get(parentId)!.revision, 1);
  const original = store.getPlacement('research', parentId);
  dropPromotion = true;
  const startIndex = commands.length;
  await parent.locator('.content').click();
  await button('Edit subtask Check spacing on phones').click();
  await button('Promote Check spacing on phones to child task').click();
  await page.getByText(/Lost promotion response/).waitFor();
  const promotion = commands[startIndex];
  assert.ok(promotion.action === 'promote-and-place');
  assert.equal(promotion.spaceId, 'research');
  assert.ok(store.getPlacement('research', promotion.childId));
  await dialog.getByRole('alert').filter({ hasText: 'Lost promotion response' }).getByRole('button', { name: 'Retry' }).click();
  await ready();
  assert.deepEqual(commands.slice(startIndex), [promotion, promotion]);
  await button('Close').click();
  assert.equal(store.view('research')!.entries.length, 2);
  assert.deepEqual(store.getPlacement('research', parentId), original);
  const child = node(promotion.childId);
  const edge = page.locator('.react-flow__edge-path');
  await parent.locator('.card.nest').waitFor();
  await child.getByText('Check spacing on phones').waitFor();
  const tip = page.getByRole('tooltip');
  async function selectLine(selector: string, description: string) {
    const line = page.locator(selector + ' .react-flow__edge-interaction').first();
    await line.waitFor({ state: 'attached' });
    const point = await line.evaluate(el => {
      const path = el as SVGPathElement;
      const p = path.getPointAtLength(path.getTotalLength() / 2).matrixTransform(path.getScreenCTM()!);
      return { x: p.x, y: p.y };
    });
    await page.mouse.move(point.x, point.y);
    await tip.waitFor();
    await page.mouse.click(point.x, point.y);
    await tip.waitFor({ timeout: 3000 });
    assert.ok((await tip.innerText()).includes(description));
    if (selector.includes('dependency:')) assert.ok(await page.locator('.edge-muted').count() > 0);
    await page.mouse.move(1, 1);
    assert.ok(await tip.isVisible());
    await page.mouse.click(point.x, point.y);
    await tip.waitFor({ state: 'hidden' });
    await page.mouse.click(point.x, point.y);
    await tip.waitFor();
    await page.mouse.click(1, 1);
    await page.mouse.move(1, 1);
    await tip.waitFor({ state: 'hidden' });
  }
  assert.equal(await parent.getByRole('checkbox').count(), 0);
  assert.equal(await parent.getByTitle('Promote to child task').count(), 0);
  await child.locator('.content').click();
  await dialog.locator('.lead-box').getByRole('heading', { name: 'Checked off', exact: true }).waitFor();
  assert.equal(await dialog.getByRole('link').getAttribute('href'), link);
  await openRevisions();
  await historyRegion.getByText('Created as task').waitFor();
  assert.deepEqual(await historyRegion.locator('li .rev').allTextContents(), ['r1']);
  assert.doesNotMatch(await historyRegion.innerText(), /example\.invalid|Retry safely|Completed/);
  await button('Parent · Retry safely').click();
  await dialog.getByRole('heading', { name: 'Retry safely' }).waitFor();
  await button('Close').click();

  // Simulate browser storage restrictions until the next reload.
  await page.evaluate(() => void Object.defineProperty(window, 'localStorage', {
    configurable: true,
    get() { throw new DOMException('Blocked', 'SecurityError'); },
  }));
  await button('Activity').click();
  await button('Raw log').click();
  await button('Plan history').click();
  const activity = page.getByRole('complementary', { name: 'Space activity' });
  await activity.getByText('Promoted subtask to child task').waitFor();
  assert.doesNotMatch(await activity.innerText(), /example\.invalid|https?:/);
  assert.equal(await activity.getByRole('link').count(), 0);
  await mark.press('Enter');
  await activity.getByText('Could not save checkpoint in this browser.').waitFor();
  assert.equal(await button('Reset checkpoint').count(), 0);
  await button('Close activity').click();

  await page.setViewportSize({ width: 1280, height: 780 });
  await page.emulateMedia({ colorScheme: 'light' });
  await page.reload();
  const childBox = (await child.boundingBox())!;
  await page.mouse.move(childBox.x + 40, childBox.y + 25);
  await page.mouse.down();
  await page.mouse.move(childBox.x + 230, childBox.y + 40, { steps: 10 });
  await page.mouse.up();
  await ready();
  const pinned = store.getPlacement('research', promotion.childId)!;
  assert.ok(!('removed' in pinned) && !pinned.position);
  assert.deepEqual(store.getPlacement('research', parentId), original);
  assert.equal(store.get(promotion.childId)!.parentId, parentId);
  await parent.getByTitle('Fold', { exact: true }).click();
  await child.waitFor({ state: 'detached' });
  await page.reload();
  await parent.getByText('0/1 verified').waitFor();
  assert.equal(await edge.count(), 0);
  assert.equal(await child.count(), 0);
  assert.equal(await parent.locator('.row').count(), 0);
  await spaces.click();
  await button('Design studio').click();
  await parent.getByText('Outside space').waitFor();
  assert.equal(await child.count(), 0);
  assert.equal(await edge.count(), 0);
  assert.equal(await parent.getByTitle('Promote to child task').count(), 0);
  assert.deepEqual(store.getPlacement('design', parentId), other);
  assert.equal(store.getPlacement('design', promotion.childId), undefined);
  await spaces.click();
  await button('Research').click();
  await parent.getByTitle('Unfold').click();
  await child.waitFor();
  assert.deepEqual(store.getPlacement('research', promotion.childId), pinned);
  // Multiple branches stay distinct and a folded ancestor hides all levels.
  for (const [owner, name] of [[parent, 'Check tablet'], [child, 'Check landscape']] as const) {
    await owner.locator('.content').click();
    await add(page, name, 'Add subtask');
    await button('Edit subtask ' + name).click();
    await button('Promote ' + name + ' to child task').click();
    await button('Close').click();
    await ready();
  }
  await page.getByText('Check landscape', {exact:true}).first().waitFor();
  const grandchild = page.locator('.card strong').filter({ hasText: 'Check landscape' });
  await child.getByTitle('Fold', { exact: true }).click();
  await grandchild.waitFor({ state: 'detached' });
  await parent.getByTitle('Fold', { exact: true }).click();
  await child.waitFor({ state: 'detached' });
  assert.equal(await page.locator('.card').count(), 1);
  await parent.getByTitle('Unfold').click();
  await child.getByTitle('Unfold').waitFor();
  assert.equal(await page.locator('.card').count(), 3);
  await child.getByTitle('Unfold').click();
  await grandchild.waitFor();
  assert.equal(await page.locator('.card').count(), 4);

  const filter = page.getByRole('button', { name: /^Task state:/ });
  const picker = page.getByRole('group', { name: 'Visible states' });
  const stateToggle = (name: string) => picker.getByRole('checkbox', { name, exact: true });
  async function selectOnly(state: string) {
    if (await filter.getAttribute('aria-expanded') !== 'true') await chooseStates(page);
    await button('Select none').click();
    await stateToggle(state[0].toUpperCase() + state.slice(1)).check();
  }
  const clearFilter = button('Clear task state filter');
  store.report({ itemId: parentId, spaceId: 'research', revision: 0, agent: 'Neon', stage: 'Review', review: { reviewer: 'orchestrator', check: 'Compare layout with the fixture', evidence: 'Layout smoke results' }, note: 'Ready' });
  await more(page, 'Refresh');
  await parent.locator('[data-state="review"]').waitFor();
  const beforeFilter = commands.length;
  const research = store.view('research');
  const poseFor = (exclude: string[]) => page.evaluate((skip: string[]) => ({
    viewport: document.querySelector<HTMLElement>('.react-flow__viewport')!.style.transform,
    nodes: Object.fromEntries(Array.from(document.querySelectorAll<HTMLElement>('.react-flow__node'))
      .filter(n => !skip.includes(n.dataset.id!))
      .map(n => [n.dataset.id!, n.style.transform])),
  }), exclude);
  const beforeFilterPose = await poseFor([parentId]);
  await selectOnly('planned');
  await parent.waitFor({ state: 'detached' });
  await grandchild.waitFor();
  assert.equal(await page.locator('.card').count(), 3);
  assert.equal(await edge.count(), 0);
  // A remote addition and removal must not remount the filtered graph.
  const graphPose = () => page.evaluate(() => [
    document.querySelector<HTMLElement>('.react-flow__viewport')!.style.transform,
    ...Array.from(document.querySelectorAll<HTMLElement>('.react-flow__node:not([data-id="000-extra"])'), n => n.style.transform),
  ]);
  await page.waitForTimeout(400);
  const pose = await graphPose();
  store.createAndPlace({ action: 'create', operation: 'add-extra', id: '000-extra', kind: 'task', title: 'Extra' }, 'research', 'place-extra');
  await more(page, 'Refresh');
  await node('000-extra').waitFor();
  assert.deepEqual(await graphPose(), pose);
  store.apply({ action: 'remove-placement', operation: 'remove-extra', itemId: '000-extra', spaceId: 'research', revision: 1 });
  await more(page, 'Refresh');
  await node('000-extra').waitFor({ state: 'detached' });
  assert.deepEqual(await graphPose(), pose);
  assert.equal(commands.length, beforeFilter);
  const afterAutoLayoutCamera = (await poseFor([])).viewport;
  await page.locator('.removal-fade .card').waitFor({ state: 'detached' });
  await selectOnly('blocked');
  await page.getByRole('status').filter({ hasText: 'No visible cards match' }).waitFor();
  assert.equal(await page.locator('.card').count(), 0);
  assert.equal(await edge.count(), 0);
  await clearFilter.click();
  await parent.waitFor();
  assert.equal(await filter.getAttribute('aria-label'), 'Task state: All states');
  assert.equal(await page.locator('.card').count(), 4);
  const afterClearPose = await poseFor([parentId]);
  assert.equal(afterClearPose.viewport, afterAutoLayoutCamera);
  assert.deepEqual(afterClearPose.nodes, beforeFilterPose.nodes);
  assert.equal(commands.length, beforeFilter);
  assert.deepEqual(store.view('research'), research);

  // Visual vocabulary: v1 state colors, checklist independence, contrast, folded & phone layout.
  store.apply({ action: 'create-space', operation: 'states-space', spaceId: 'states', title: 'State review' });
  const stateItems = [
    ['st-idea', 'Explore visual vocabulary', 'idea'],
    ['st-open', 'Open planned task', 'task'],
    ['st-checked', 'Task with checked checklist', 'task'],
    ['st-working', 'Working task with long agent and chips', 'task'],
    ['st-waiting', 'Waiting on external pull request', 'task'],
    ['st-review', 'Task awaiting operator review', 'task'],
    ['st-blocked', 'Blocked task held on issue', 'task'],
    ['st-deferred', 'Future experiment', 'task'],
    ['st-verified', 'Verified completed task', 'task'],
  ] as const;
  for (const [id, itemTitle, kind] of stateItems) {
    store.apply({ action: 'create', operation: 'mk-' + id, id, title: itemTitle, kind });
    store.apply({ action: 'add-placement', operation: 'pl-' + id, itemId: id, spaceId: 'states', revision: 0 });
  }
  store.apply({ action: 'create-row', operation: 'r-chk-1', parentId: 'st-checked', rowId: 'chk-1', revision: 0, title: 'Step one', completed: true });
  store.apply({ action: 'create-row', operation: 'r-chk-2', parentId: 'st-checked', rowId: 'chk-2', revision: 0, title: 'Step two', completed: false });
  store.apply({ action: 'create-row', operation: 'r-wrk-1', parentId: 'st-working', rowId: 'wrk-1', revision: 0, title: 'Subtask A', completed: true });
  store.apply({ action: 'create-row', operation: 'r-wrk-2', parentId: 'st-working', rowId: 'wrk-2', revision: 0, title: 'Subtask B', completed: true });
  store.apply({ action: 'add-dependency', operation: 'dep-open', taskId: 'st-open', dependsOn: 'st-checked', revision: 0 });
  store.apply({ action: 'add-dependency', operation: 'dep-wrk', taskId: 'st-working', dependsOn: 'st-open', revision: 0 });
  store.report({ itemId: 'st-working', spaceId: 'states', revision: 0, agent: 'CoordinatorLongAgentName', stage: 'Working', note: 'Active implementation' });
  store.report({ itemId: 'st-waiting', spaceId: 'states', revision: 0, agent: 'Neon', stage: 'Waiting', note: 'PR #123' });
  store.report({ itemId: 'st-review', spaceId: 'states', revision: 0, agent: 'Neon', stage: 'Review', review: { reviewer: 'orchestrator', check: 'Compare layout with the fixture', evidence: 'Layout smoke results' }, note: 'Ready for operator review' });
  store.report({ itemId: 'st-deferred', spaceId: 'states', revision: 0, agent: 'Codex', stage: 'Deferred', note: 'Later experiment' });
  store.report({ itemId: 'st-blocked', spaceId: 'states', revision: 0, agent: 'Codex', stage: 'Blocked', note: 'Waiting on upstream fix' });
  store.report({ itemId: 'st-verified', spaceId: 'states', revision: 0, agent: 'Neon', stage: 'Verified', note: 'Checks passed' });

  await more(page, 'Refresh');
  await ready();
  await spaces.click();
  await button('State review').click();
  await node('st-blocked').waitFor();

  await chooseStates(page);
  await stateToggle('Verified').uncheck();
  await node('st-verified').waitFor({ state: 'detached' });
  assert.equal(await filter.getAttribute('aria-label'), 'Task state: Except Verified');
  assert.equal(await page.locator('.card').count(), 8);
  await stateToggle('Blocked').uncheck();
  assert.equal(await page.locator('.card').count(), 7);
  await page.keyboard.press('Escape');
  assert.equal(await filter.getAttribute('aria-expanded'), 'false');
  await node('st-open').locator('.content').click({timeout: 1800});
  await button('Close').click();
  await button('Search or do anything').click();
  const query = page.getByRole('combobox', { name: 'Search or do anything' });
  await query.fill('st-verified');
  await page.getByRole('option', { name: /Verified completed task/ }).click();
  await page.getByText('Hidden by the current task state filter.').waitFor();
  await button('Close').click();
  assert.equal(await page.locator('.card').count(), 7);
  await chooseStates(page);
  await button('Select all').click();
  assert.equal(await page.locator('.card').count(), 9);
  for (const state of ['idea', 'working', 'review', 'waiting', 'blocked', 'deferred', 'verified']) {
    await selectOnly(state);
    await node('st-' + state).waitFor();
    assert.equal(await page.locator('.card').count(), 1);
    assert.equal(await edge.count(), 0);
  }
  await selectOnly('planned');
  await page.locator('[data-id="dependency:st-checked:st-open"]').waitFor({ state: 'attached' });
  assert.equal(await page.locator('.card').count(), 2);
  assert.equal(await edge.count(), 1);
  await clearFilter.click();
  await edge.nth(1).waitFor({ state: 'attached' });
  assert.equal(await page.locator('.card').count(), stateItems.length);
  await selectLine('[data-id="dependency:st-checked:st-open"]', 'Open planned task waits for Task with checked checklist');
  // A partial checklist stays planned.
  assert.equal(await node('st-idea').locator('.card').getAttribute('data-state'), 'idea');
  assert.equal(await node('st-open').locator('.card').getAttribute('data-state'), 'planned');
  assert.equal(await node('st-checked').locator('.card').getAttribute('data-state'), 'planned');
  assert.equal(await node('st-working').locator('.card').getAttribute('data-state'), 'working');
  assert.equal(await node('st-review').locator('.card').getAttribute('data-state'), 'review');
  assert.equal(await node('st-blocked').locator('.card').getAttribute('data-state'), 'blocked');
  assert.equal(await node('st-verified').locator('.card').getAttribute('data-state'), 'verified');

  // Finishing a checklist verifies its task and leaves its consumer planned.
  await node('st-checked').getByRole('checkbox', { name: 'Step two' }).click();
  await node('st-checked').locator('.card[data-state="verified"]').waitFor();
  assert.match((await node('st-checked').locator('.card').getAttribute('aria-label'))!, /2 of 2 subtasks checked/);
  assert.equal(await node('st-open').locator('.card').getAttribute('data-state'), 'planned');

  // Accessible labels on cards, compact chips, and icon-only buttons.
  const workingLabel = await node('st-working').locator('.card').getAttribute('aria-label');
  assert.match(workingLabel!, /Working \(CoordinatorLongAgentName\)/);
  assert.match(workingLabel!, /2 of 2 subtasks checked/);
  assert.match(workingLabel!, /1 prerequisite/);
  assert.equal(await node('st-blocked').getByRole('button', { name: 'Fold', exact: true }).count(), 1);
  assert.equal(await node('st-working').locator('.needs').textContent(), '↳1 prerequisite');

  function luminance([r, g, b]: [number, number, number]) {
    const ch = (v: number) => {
      const c = v / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
  }
  function contrastRatio(fg: [number, number, number], bg: [number, number, number]) {
    const [hi, lo] = [luminance(fg), luminance(bg)].sort((a, b) => b - a);
    return (hi + 0.05) / (lo + 0.05);
  }
  async function inspectVisuals() {
    const raw = await page.evaluate(ids => {
      const ctx = document.createElement('canvas').getContext('2d')!;
      const cards: Record<string, {
        bg: [number, number, number];
        border: [number, number, number];
        borderStyle: string;
        boxShadow: string;
        chips: { cls: string; fg: [number, number, number]; bg: [number, number, number]; fitsCard: boolean }[];
        chipsClearActions: boolean;
      }> = {};
      ctx.fillStyle = getComputedStyle(document.querySelector('header')!).backgroundColor;
      ctx.fillRect(0, 0, 1, 1);
      const sd = ctx.getImageData(0, 0, 1, 1).data;
      const surface: [number, number, number] = [sd[0], sd[1], sd[2]];
      for (const id of ids) {
        const el = document.querySelector<HTMLElement>(`[data-id="${id}"] .card`)!;
        const cs = getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        const [bg, border] = [cs.backgroundColor, cs.borderTopColor].map(css => {
          ctx.clearRect(0, 0, 1, 1);
          ctx.fillStyle = css;
          ctx.fillRect(0, 0, 1, 1);
          const d = ctx.getImageData(0, 0, 1, 1).data;
          return [d[0], d[1], d[2]] as [number, number, number];
        });
        const chips = Array.from(el.querySelectorAll<HTMLElement>('.chip'), chip => {
          const ccs = getComputedStyle(chip);
          const crect = chip.getBoundingClientRect();
          const [fg, cbg] = [ccs.color, ccs.backgroundColor].map(css => {
            ctx.clearRect(0, 0, 1, 1);
            ctx.fillStyle = css;
            ctx.fillRect(0, 0, 1, 1);
            const d = ctx.getImageData(0, 0, 1, 1).data;
            return [d[0], d[1], d[2]] as [number, number, number];
          });
          return {
            cls: chip.className,
            fg,
            bg: cbg,
            fitsCard: crect.left >= rect.left - 0.5 && crect.right <= rect.right + 0.5,
          };
        });
        const actionsRect = el.querySelector<HTMLElement>('.card-actions')!.getBoundingClientRect();
        const chipsRect = el.querySelector<HTMLElement>('.chips')?.getBoundingClientRect();
        cards[id] = {
          bg,
          border,
          borderStyle: cs.borderTopStyle,
          boxShadow: cs.boxShadow,
          chips,
          chipsClearActions: !chipsRect || !el.classList.contains('folded') || chipsRect.right <= actionsRect.left + 0.5,
        };
      }
      return { surface, cards };
    }, ['st-idea', 'st-open', 'st-checked', 'st-working', 'st-review', 'st-waiting', 'st-blocked', 'st-deferred', 'st-verified']);
    const enrich = (id: string) => ({
      ...raw.cards[id],
      chips: raw.cards[id].chips.map(c => ({ ...c, contrast: contrastRatio(c.fg, c.bg) })),
    });
    return {
      surface: raw.surface,
      idea: enrich('st-idea'),
      open: enrich('st-open'),
      checked: enrich('st-checked'),
      working: enrich('st-working'),
      waiting: enrich('st-waiting'),
      review: enrich('st-review'),
      blocked: enrich('st-blocked'),
      deferred: enrich('st-deferred'),
      verified: enrich('st-verified'),
    };
  }

  // Verify both light and dark themes on desktop (clear hover/focus from the checkbox click first).
  await page.mouse.move(1, 1);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate(t => { document.documentElement.dataset.theme = t; }, theme);
    const v = await inspectVisuals();
    // Blocked is red with a dashed border.
    assert.equal(v.blocked.borderStyle, 'dashed', `${theme}: blocked border must be dashed`);
    assert.ok(v.blocked.border[0] > v.blocked.border[1] + 40 && v.blocked.border[0] > v.blocked.border[2] + 40,
      `${theme}: blocked border must be red, got ${v.blocked.border}`);
    assert.ok(v.blocked.bg[0] > v.blocked.bg[1], "blocked surface has a red tint");
    const blockedChip = v.blocked.chips.find(c => c.cls.includes('Blocked'))!;
    assert.ok(blockedChip.fg[0] > blockedChip.fg[1] + 50 && blockedChip.fg[0] > blockedChip.fg[2] + 50,
      `${theme}: blocked chip text must be red, got ${blockedChip.fg}`);
    // Traffic light: Working is violet and solid, Review amber (caution), Blocked red (stop).
    assert.equal(v.working.borderStyle, 'solid', `${theme}: working border must be solid`);
    assert.ok(v.working.border[2] > v.working.border[1],
      `${theme}: working border must be violet, got ${v.working.border}`);
    assert.ok(v.waiting.border[2] > v.waiting.border[1] + 25, `${theme}: waiting border must be blue, got ${v.waiting.border}`);
    assert.notDeepEqual(v.waiting.bg, v.working.bg, `${theme}: waiting and working washes must differ`);
    const waitingChip = v.waiting.chips.find(c => c.cls.includes('Waiting'))!;
    assert.ok(waitingChip.fg[2] > waitingChip.fg[1] + 40, `${theme}: waiting chip must be blue, got ${waitingChip.fg}`);
    assert.ok(v.review.border[0] > v.review.border[2] + 40 && v.review.border[1] > v.review.border[2] + 20 && v.review.border[0] > v.review.border[1],
      `${theme}: review border must be yellow, got ${v.review.border}`);
    // Planned is grey and verified is green; Deferred is dotted.
    const spread = (rgb: number[]) => Math.max(...rgb) - Math.min(...rgb);
    assert.ok(spread(v.open.border) < 30, `${theme}: planned border must be grey, got ${v.open.border}`);
    assert.ok(v.verified.border[1] > v.verified.border[0], 'green verified border');
    const verifiedChip = v.verified.chips.find(c => c.cls.includes('Verified'))!;
    assert.ok(verifiedChip, 'verified badge');
    assert.equal(v.deferred.borderStyle, 'dotted', `${theme}: deferred border must be dotted`);
    assert.deepEqual(v.checked.bg, v.verified.bg, `${theme}: 2/2 checked task gets verified surface`);
    assert.deepEqual(v.checked.border, v.verified.border, `${theme}: 2/2 checked task gets verified border`);
    assert.notDeepEqual(v.working.bg, v.checked.bg, `${theme}: working card distinct from checked task`);
    assert.notDeepEqual(v.review.bg, v.working.bg, `${theme}: review card distinct from working`);
    assert.notDeepEqual(v.review.bg, v.idea.bg, `${theme}: review card distinct from idea`);
    // Verified recedes with no shadow like v1 done.
    assert.equal(v.verified.boxShadow, 'none', `${theme}: verified card should have no shadow`);
    assert.notDeepEqual(v.verified.bg, v.open.bg, `${theme}: verified card distinct from planned task`);
    // Every chip across all cards reaches WCAG AA (>= 4.5:1) and fits cleanly inside its card.
    for (const [name, info] of Object.entries(v)) {
      if (name === 'surface' || !('chips' in info)) continue;
      for (const chip of info.chips) {
        assert.ok(chip.contrast >= 4.5, `${theme} ${name} (${chip.cls}) contrast ${chip.contrast.toFixed(2)} < 4.5`);
        assert.ok(chip.fitsCard, `${theme} ${name} (${chip.cls}) overflows card`);
      }
    }
  }

  // Folded status cards keep their badge, state colour and 76px geometry.
  await node('st-waiting').getByRole('button', { name: 'Fold', exact: true }).click();
  await ready();
  await node('st-blocked').getByRole('button', { name: 'Fold', exact: true }).click();
  await ready();
  await node('st-working').getByRole('button', { name: 'Fold', exact: true }).click();
  await ready();
  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate(t => { document.documentElement.dataset.theme = t; }, theme);
    const v = await inspectVisuals();
    assert.equal(v.blocked.borderStyle, 'dashed', `${theme}: folded blocked stays dashed`);
    assert.ok(v.blocked.chips.some(c => c.cls.includes('Blocked')), `${theme}: folded blocked keeps live badge`);
    assert.ok(v.working.chips.some(c => c.cls.includes('Working')), `${theme}: folded working keeps live badge`);
    assert.ok(v.waiting.chips.some(c => c.cls.includes('Waiting') && c.fg[2] > c.fg[1] + 40), `${theme}: folded waiting keeps blue badge`);
    assert.ok(v.waiting.chipsClearActions, `${theme}: folded waiting chip must not overlap actions`);
    assert.ok(v.blocked.chipsClearActions, `${theme}: folded blocked chip must not overlap actions`);
    assert.ok(v.working.chipsClearActions, `${theme}: folded working chip must not overlap actions`);
  }
  assert.equal(await node('st-blocked').evaluate(el => Math.round(el.getBoundingClientRect().height /
    new DOMMatrix(getComputedStyle(document.querySelector('.react-flow__viewport')!).transform).a)), 76);

  // Details sheet progress report chips keep v1 state contrast & colors.
  await node('st-blocked').locator('.content').click();
  await page.locator('.sheet summary').filter({ hasText: 'Activity' }).click();
  const sheetBlocked = await page.locator('.sheet .reports .chip.report.Blocked').evaluate(el => {
    const ctx = document.createElement('canvas').getContext('2d')!;
    const cs = getComputedStyle(el);
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = cs.color;
    ctx.fillRect(0, 0, 1, 1);
    const fg = Array.from(ctx.getImageData(0, 0, 1, 1).data.slice(0, 3)) as [number, number, number];
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = cs.backgroundColor;
    ctx.fillRect(0, 0, 1, 1);
    const bg = Array.from(ctx.getImageData(0, 0, 1, 1).data.slice(0, 3)) as [number, number, number];
    return { fg, bg };
  });
  assert.ok(sheetBlocked.fg[0] > sheetBlocked.fg[1] + 50 && sheetBlocked.fg[0] > sheetBlocked.fg[2] + 50);
  assert.ok(contrastRatio(sheetBlocked.fg, sheetBlocked.bg) >= 4.5);
  await button('Close').click();

  // Phone viewport (390x844, both themes): folded & unfolded cards fit cleanly with no overflow.
  await page.setViewportSize({ width: 390, height: 844 });
  for (const width of [320, 680, 681, 768, 1080, 390]) {
    await page.setViewportSize({ width, height: 1080 });
    const header = page.locator('main > header');
    await page.locator('.phone-bar').waitFor({ state: width <= 680 ? 'visible' : 'detached' });
    assert.ok(await header.evaluate(el => el.scrollWidth <= el.clientWidth &&
      el.getBoundingClientRect().height <= 50), `Single row at ${width}px`);
    for (const trigger of [spaces, button('More options'), button('Search or do anything'), button('Add item'), button('Activity')]) {
      const bounds = await trigger.boundingBox();
      assert.ok(bounds && bounds.width > 0 && bounds.x >= 0 && bounds.x + bounds.width <= width,
        `Navigation must fit at ${width}px`);
    }
  }
  await page.setViewportSize({ width: 390, height: 844 });
  const graph = page.locator('.react-flow');
  const bounds = await graph.boundingBox();
  assert.equal(bounds?.width, 390);
  await spaces.click();
  await button('New space').waitFor();
  await page.keyboard.press('End');
  await button('Manage').and(page.locator(':focus')).waitFor();
  await page.keyboard.press('Home');
  await page.locator('.space-option').first().and(page.locator(':focus')).waitFor();
  assert.deepEqual(await graph.boundingBox(), bounds);
  await page.keyboard.press('Escape');
  await spaces.and(page.locator(':focus')).waitFor();
  await more(page, /^Task state/);
  await button('Choose states…').click();
  const popup = await picker.boundingBox();
  assert.ok(popup && popup.x >= 0 && popup.x + popup.width <= 390 && popup.y + popup.height <= 844);
  await page.keyboard.press('Escape');
  await button('Search or do anything').click();
  await query.fill('st-');
  const searchDialog = page.getByRole('dialog', { name: 'Search', exact: true });
  assert.ok(await searchDialog.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth));
  await query.press('ArrowDown');
  assert.equal(await query.getAttribute('aria-activedescendant'), await searchDialog.getByRole('option').nth(1).getAttribute('id'));
  assert.equal(await searchDialog.getByRole('option').nth(1).getAttribute('aria-selected'), 'true');
  await query.fill('subtask b');
  await searchDialog.getByText('Subtask · Subtask B').waitFor();
  await query.press('Escape');
  await searchDialog.waitFor({ state: 'detached' });
  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate(t => { document.documentElement.dataset.theme = t; }, theme);
    const phoneOk = await page.evaluate(() => {
      const zoom = document.querySelector<HTMLElement>('.react-flow')!.getBoundingClientRect();
      return zoom.left >= 0 && zoom.right <= innerWidth && document.documentElement.scrollWidth <= innerWidth;
    });
    assert.ok(phoneOk, `${theme}: phone layout should fit viewport without horizontal overflow`);
  }
  // Turn a waiting leaf into a group and check the whole section uses the same blue.
  await page.setViewportSize({ width: 1280, height: 780 });
  await node('st-waiting').getByRole('button', { name: 'Unfold', exact: true }).click();
  await ready();
  for (const id of ['review', 'checks']) {
    const rowId = 'waiting-' + id;
    store.apply({ action: 'create-row', operation: 'row-' + id, parentId: 'st-waiting', rowId, revision: 0, title: 'Check ' + id });
    store.promoteAndPlace({ action: 'promote-row', operation: 'promote-' + id, parentId: 'st-waiting',
      rowId, revision: 1, childId: 'wait-' + id }, 'states', 'place-' + id);
    store.report({ itemId: 'wait-' + id, spaceId: 'states', revision: 0, agent: 'Neon', stage: 'Waiting', note: id });
  }
  // Filtering and drawing must use child progress even with an older coordination report.
  store.report({ itemId: 'st-waiting', spaceId: 'states', revision: 1, agent: 'Coordinator',
    stage: 'Working', note: 'Coordinating reviews' });
  store.apply({ action: 'set-container', operation: 'wait-container', id: 'st-waiting',
    revision: store.get('st-waiting')!.revision, containerOnly: true });
  await more(page, 'Refresh');
  await node('wait-checks').waitFor();
  await selectOnly('waiting');
  const frame = node('st-waiting').locator('.card.nest.state-waiting');
  await frame.waitFor();
  // The visible waiting children carry the badge. The parent only counts them.
  assert.equal(await frame.locator('.child-progress').innerText(), '0 of 2 verified');
  assert.equal(await frame.locator('.parallel-summary').innerText(), '2 waiting');
  assert.equal(await frame.locator('.chip.report').count(), 0);
  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate(t => { document.documentElement.dataset.theme = t; }, theme);
    const color = await node('wait-checks').locator('.chip.report.Waiting').evaluate(el => getComputedStyle(el).color);
    assert.equal(await stateToggle('Waiting').evaluate(el => getComputedStyle(el).accentColor), color);
    assert.notEqual(await stateToggle('Working').evaluate(el => getComputedStyle(el).accentColor), color);
  }
  await page.evaluate(() => { delete document.documentElement.dataset.theme; });

  await clearFilter.click();
  for (const stage of ['Archived', 'Abandoned'] as const) {
    const id = 'old-' + stage;
    store.createAndPlace({action:'create',operation:id,id,kind:'task',title:id},'states',id+'-place');
    store.report({itemId:id, spaceId:'states', revision:0, agent:'Ledger', stage, note:'Historical record'});
  }
  await more(page, 'Refresh');
  await ready();
  await chooseStates(page);
  for (const stage of ['Archived', 'Abandoned']) {
    assert.equal(await stateToggle(stage).isChecked(),false);
    assert.equal(await node('old-' + stage).count(),0);
    await stateToggle(stage).check();
    await node('old-' + stage).locator('.chip.report.'+stage).waitFor();
  }
  await clearFilter.click();
  await node('old-Archived').waitFor({state:'detached'});
  await node('old-Abandoned').waitFor({state:'detached'});
  await node('st-deferred').waitFor();
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  store.close();
}
