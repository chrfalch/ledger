// Run the built app over HTTP against a disposable database with no API mocks.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { openFixture } from './fixture.js';
import { startFixtureServer } from './server.js';

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const rejections: number[] = [];
  const actions: string[] = [];
  const historyRequests: string[] = [];
  page.on('response', response => {
    const pathname = new URL(response.url()).pathname;
    if (pathname === '/api/commands') actions.push(response.request().postDataJSON().action);
    if (pathname.endsWith('/history')) historyRequests.push(pathname);
    if (pathname === '/api/commands' && [400, 409].includes(response.status())) {
      rejections.push(response.status());
      return;
    }
    if (response.status() >= 400) errors.push(response.status() + ' ' + response.url());
  });
  const directory = await mkdtemp(join(tmpdir(), 'ledger-canvas-smoke-'));
  const card = page.locator('[data-id="shared-layout"]');
  const title = 'Review shared canvas placement';
  const rowTitle = 'Test on a smaller screen';
  const child = page.locator('.card strong').filter({ hasText: rowTitle });
  const edge = page.locator('.react-flow__edge-path');
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const ready = () => page.locator('.app[aria-busy=false]').waitFor();

  async function run(check: (store: ReturnType<typeof openFixture>) => Promise<void>) {
    const store = openFixture(directory);
    try {
      const { server, url } = await startFixtureServer(store, 'v2/canvas/dist');
      try {
        await page.goto(url);
        await check(store);
      } finally {
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    } finally {
      store.close();
    }
  }

  try {
    await run(async store => {
      await card.locator('.content').click();
      await page.getByLabel('Title', { exact: true }).fill(title);
      await button('Save name').click();
      await card.getByText(title).waitFor();
      await card.getByText('Add subtask').click();
      const dialog = page.getByRole('dialog');
      await dialog.getByLabel('Title', { exact: true }).fill(rowTitle);
      await dialog.getByRole('button', { name: 'Add subtask' }).click();
      await card.getByRole('checkbox', { name: rowTitle }).click();
      await card.getByText('1/1').waitFor();
      const start = actions.length;
      await card.getByTitle('Promote to child task').click();
      await child.waitFor();
      await edge.waitFor({ state: 'attached' });
      assert.deepEqual(actions.slice(start), ['promote-and-place']);
      const promoted = store.view('canvas')!.entries.find(e => e.item.title === rowTitle)!;
      assert.equal(promoted.item.parentId, 'shared-layout');
      assert.equal(promoted.placement.position, null);
      assert.equal(store.getPlacement('release', promoted.item.id), undefined);
      const parentBox = (await card.boundingBox())!;
      const childBox = (await page.locator(`[data-id="${promoted.item.id}"]`).boundingBox())!;
      assert.ok(childBox.y >= parentBox.y + parentBox.height);
      await card.getByTitle('Fold', { exact: true }).click();
      await child.waitFor({ state: 'detached' });
      await card.getByTitle('Unfold').waitFor();
      await button('Add item').click();
      await button('task').click();
      await page.getByLabel('Title', { exact: true }).fill('Check persistence');
      await button('Add task').click();
      await page.getByText('Check persistence', { exact: true }).waitFor();
    });
    await run(async () => {
      await page.getByText('Check persistence', { exact: true }).waitFor();
      await card.getByTitle('Unfold').waitFor();
      assert.equal(await child.count(), 0);
      await card.getByTitle('Unfold').click();
      await child.waitFor();
      await edge.waitFor({ state: 'attached' });
      await card.getByTitle(/Open child/).click();
      await page.getByRole('dialog').getByText('Completed').waitFor();
      const historyRegion = page.getByRole('region', { name: 'History' });
      await historyRegion.getByText('Created as task').waitFor();
      assert.deepEqual(await historyRegion.locator('li .rev').allTextContents(), ['r1']);
      assert.doesNotMatch(await historyRegion.innerText(), /shared-layout|Completed/);
      await button('Close').click();
      await button('v2 release planning').click();
      await card.getByTitle('Remove bookmark').waitFor();
      await card.getByTitle('Fold', { exact: true }).waitFor();
      assert.equal(await child.count(), 0);
      assert.equal(await edge.count(), 0);
      assert.equal(await card.getByText(title).count(), 1);
      assert.equal(await page.getByText('Check persistence', { exact: true }).count(), 0);
      await card.locator('.content').click();
      await historyRegion.getByText('r2').waitFor();
      await historyRegion.getByText('Verify independent layouts for shared items').waitFor();
      assert.deepEqual(await historyRegion.locator('li .rev').allTextContents(), ['r2', 'r1']);
      await button('Close').click();
      const handoff = page.locator('[data-id="handoff"]');
      await handoff.locator('.content').click();
      await button('Promote to task').click();
      await ready();
      await handoff.locator('.content').click();
      await historyRegion.getByText('Promoted from idea to task').waitFor();
      assert.deepEqual(await historyRegion.locator('li .rev').allTextContents(), ['r2', 'r1']);
      await button('Close').click();
      assert.ok(historyRequests.includes('/api/spaces/release/items/shared-layout/history'));
      assert.ok(historyRequests.includes('/api/spaces/release/items/handoff/history'));
      assert.ok(!historyRequests.some(path => path.includes('/baseline/') || path.includes('/inbox/')));
    });
    const keyboard = page.locator('[data-id="keyboard"]');
    const dependency = page.locator('.react-flow__edge.dependency');
    const choose = page.getByLabel('Choose a prerequisite');
    const remove = button(`Remove prerequisite ${title} (shared-layout)`);
    const pair = { taskId: 'keyboard', dependsOn: 'shared-layout' };
    async function add(id: string) {
      await choose.selectOption(id);
      await button('Add prerequisite').press('Enter');
      await ready();
    }

    await run(async store => {
      await keyboard.waitFor();
      const placements = () => store.view('canvas')!.entries.map(e => e.placement);
      const before = placements();
      assert.equal(await page.locator('.idea .port').count(), 0);
      await card.locator('.port.source').hover();
      await page.mouse.down();
      const target = (await keyboard.locator('.port.target').boundingBox())!;
      await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 12 });
      await page.mouse.up();
      await dependency.waitFor({ state: 'attached' });
      assert.equal(await dependency.getAttribute('aria-label'), `${store.get('keyboard')!.title} waits for ${title}`);
      assert.ok(await dependency.locator('.react-flow__edge-path').getAttribute('marker-end'));
      assert.deepEqual(store.getDependency('keyboard', 'shared-layout'), { ...pair, revision: 1 });
      assert.deepEqual(placements(), before);

      await card.locator('.content').click();
      await add('keyboard');
      await page.getByRole('alert').getByText(/would create a cycle/).waitFor();
      assert.equal(store.getDependency('shared-layout', 'keyboard'), undefined);
      await dependency.waitFor({ state: 'attached' });
      await button('Close').click();
      await button('v2 release planning').click();
      await card.getByTitle('Remove bookmark').waitFor();
      assert.equal(await dependency.count(), 0);
    });

    await run(async store => {
      await dependency.waitFor({ state: 'attached' });
      await dependency.locator('.react-flow__edge-interaction').click();
      await remove.press('Enter');
      await dependency.waitFor({ state: 'detached' });
      assert.deepEqual(store.getDependency('keyboard', 'shared-layout'), { ...pair, revision: 2, removed: true });
    });

    await run(async store => {
      await keyboard.locator('.content').press('Enter');
      await add('shared-layout');
      await remove.waitFor();
      assert.deepEqual(store.getDependency('keyboard', 'shared-layout'), { ...pair, revision: 3 });

      // Another editor removes this pair while the sheet is open.
      store.apply({ action: 'remove-dependency', ...pair, revision: 3, operation: 'other-editor' });
      await remove.press('Enter');
      await page.getByRole('alert').getByText(/Stale revision/).waitFor();
      assert.equal(await remove.count(), 0);
      assert.equal(await dependency.count(), 0);
      const childId = store.view('canvas')!.entries.find(e => e.item.title === rowTitle)!.item.id;
      await add(childId);
      await dependency.waitFor({ state: 'attached' });
      await button('Close').click();
      await card.getByTitle('Fold', { exact: true }).click();
      await child.waitFor({ state: 'detached' });
      assert.equal(await edge.count(), 0);
      const folded = store.view('canvas')!.entries.find(e => e.item.id === 'keyboard')!;
      assert.equal(folded.dependencyIds, undefined);
      assert.deepEqual(folded.dependencyRevisions, { 'shared-layout': 4 });
      await keyboard.locator('.content').click();
      assert.doesNotMatch(await choose.innerText(), /Test on a smaller screen|Preview captured inbox|Add keyboard navigation/);
      await button('Close').click();
      await card.getByTitle('Unfold').click();
      await dependency.waitFor({ state: 'attached' });
      assert.equal(await edge.count(), 2);
    });
    assert.deepEqual(rejections, [400, 409]);
    assert.deepEqual(errors, []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
} finally {
  await browser.close();
}
