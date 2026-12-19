// Run the built app over HTTP against a disposable database with no API mocks.
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run as plan } from '../client/cli.js';
import { chromium } from 'playwright';
import { openFixture } from './fixture.js';
import { startFixtureServer } from './server.js';

const browser = await chromium.launch();
try {
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const rejections: number[] = [];
  const actions: string[] = [];
  const historyRequests: string[] = [];
  const activityRequests: string[] = [];
  let staleViews = 0;
  let fleetErrors = 0;
  page.on('response', response => {
    const pathname = new URL(response.url()).pathname;
    if (pathname === '/api/fleet' && response.status() === 503) {
      fleetErrors++;
      return;
    }
    if (pathname === '/api/commands') actions.push(response.request().postDataJSON().action);
    if (pathname.endsWith('/activity')) {
      activityRequests.push(response.url());
      if (response.status() === 409) {
        staleViews++;
        return;
      }
    }
    if (pathname.endsWith('/history')) historyRequests.push(pathname);
    if (pathname === '/api/commands' && [400, 409].includes(response.status())) {
      rejections.push(response.status());
      return;
    }
    if (response.status() >= 400) errors.push(response.status() + ' ' + response.url());
  });
  const directory = await mkdtemp(join(tmpdir(), 'ledger-canvas-smoke-'));
  const fleetFile = join(directory, 'fleet.json');
  const timelines = join(directory, 'timelines');
  await mkdir(join(timelines, 'release'), { recursive: true });
  const timeline = join(timelines, 'release/shared-layout.json');
  await writeFile(timeline, JSON.stringify({ run: '12121212-1234-5678-9012-121212121212', events: [] }));
  let fleetReads = 0;
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/fleet') fleetReads++;
  });
  const card = page.locator('[data-id="shared-layout"]');
  const title = 'Review shared canvas placement';
  const rowTitle = 'Test on a smaller screen';
  const child = page.locator('.card strong').filter({ hasText: rowTitle });
  const edge = page.locator('.react-flow__edge-path');
  const spaces = page.getByRole('button', { name: /^Space(?:s|:|$)/ });
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const ready = () => page.locator('.app[aria-busy=false]').waitFor();

  async function run(check: (store: ReturnType<typeof openFixture>) => Promise<void>) {
    const store = openFixture(directory);
    try {
      const { server, url } = await startFixtureServer(store, 'v2/canvas/dist', 0, undefined, fleetFile, timelines, join(directory, 'planning.sqlite.attention'));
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
      await button('Edit title').click();
      await page.getByLabel('Title', { exact: true }).fill(title);
      await button('Save name').click();
      await page.getByRole('dialog').getByRole('heading', { name: title, exact: true }).waitFor();
      await button('Close').click();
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
      assert.match((await edge.getAttribute('d'))!, /C/);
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
      const beforeSearch = actions.length;
      await page.keyboard.press('Control+k');
      const query = page.getByRole('combobox', { name: 'Search tasks and ideas' });
      await query.fill('Missing result xyzzy');
      await page.getByText('No results found').waitFor();
      await query.fill('smaller screen');
      await query.press('Enter');
      await page.getByText('Inside a folded branch.').waitFor();
      assert.equal(await page.locator('.details-sheet #heading').textContent(), rowTitle);
      await button('Close').click();
      await card.getByTitle('Unfold').waitFor();
      assert.equal(actions.length, beforeSearch);
      await button('Add item').click();
      await button('Create task').click();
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
      await page.getByRole('dialog').getByText('Completed', { exact: true }).waitFor();
      const historyRegion = page.getByRole('region', { name: 'History' });
      await historyRegion.getByText('Created as task').waitFor();
      assert.deepEqual(await historyRegion.locator('li .rev').allTextContents(), ['r1']);
      assert.doesNotMatch(await historyRegion.innerText(), /shared-layout|Completed/);
      await button('Close').click();
      await spaces.click();
      await button('v2 release planning').click();
      await card.getByTitle('Remove bookmark').waitFor();
      await card.getByTitle('Fold', { exact: true }).waitFor();
      assert.equal(await child.count(), 0);
      assert.equal(await edge.count(), 0);
      assert.equal(await card.getByText(title).count(), 1);
      assert.equal(await page.getByText('Check persistence', { exact: true }).count(), 0);
      await card.locator('.content').click();
      await page.getByRole('dialog').waitFor();
      assert.ok(await button('Edit title').evaluate(el => el === document.activeElement));
      await page.getByText('Execution · Approved · 0 events').click();
      const sourceFilter = page.getByRole('combobox', { name: 'Execution source' });
      await sourceFilter.selectOption('worker');
      await writeFile(timeline, JSON.stringify({ run: '12121212-1234-5678-9012-121212121212',
        context: { parentName: 'Mini 1', workerName: 'Mini 2', provider: 'codex', model: 'astra',
          parent: '12121212-1234-5678-9012-121212121212', worker: '34343434-1234-5678-9012-121212121212',
          thread: 'mcp:launch:' + 'a'.repeat(64) },
        events: [{ sequence: 1, at: Date.now(), source: 'operator', action: 'preflight', state: 'approved' },
          { sequence: 2, at: Date.now(), source: 'worker', action: 'progress', state: 'claimed',
            reason: 'private text', publicNote: 'Checked layouts' }] }));
      await page.getByText('Checked layouts').waitFor();
      assert.equal(await sourceFilter.inputValue(), 'worker');
      assert.equal(await page.locator('.execution li').count(), 1);
      await page.getByText('Execution · Claimed · 2 events').waitFor();
      await sourceFilter.selectOption('parent');
      assert.equal(await page.locator('.execution li').count(), 0);
      await button('Show all').click();
      assert.equal(await sourceFilter.inputValue(), 'all');
      assert.equal(await page.locator('.execution li').count(), 2);
      assert.doesNotMatch(await page.locator('.execution').innerText(), /private text/);
      await button('Mini 2 · astra').click();
      await page.locator('.execution-machine').getByText('34343434-1234-5678-9012-121212121212').waitFor();
      assert.equal(await page.locator('.execution a').getAttribute('href'),
        't3-thread://v2/34343434-1234-5678-9012-121212121212/mcp:launch:' + 'a'.repeat(64));
      await page.getByText('Worker checks confirmed').waitFor();
      await sourceFilter.selectOption('handoffs');
      await page.getByText('No handoffs or decisions yet.').waitFor();
      const run = JSON.parse(await readFile(timeline, 'utf8'));
      run.events.push(
        { sequence: 3, at: Date.now(), source: 'worker', action: 'deliver', state: 'review', commit: 'c'.repeat(40) },
        { sequence: 4, at: Date.now(), source: 'parent', action: 'decide', state: 'accepted', publicNote: 'Verified combined tests',
          reviewed: { base: 'b'.repeat(40), head: 'c'.repeat(40), digest: 'a'.repeat(64), files: 2,
            bytes: 1024, tests: 'passed', openIssues: 0, patch: 'private text' } },
      );
      await writeFile(timeline, JSON.stringify(run));
      await page.getByText('Verified combined tests').waitFor();
      await page.getByText('cccccccc', { exact: true }).waitFor();
      const review = page.locator('.execution-review');
      await review.locator('summary').click();
      await review.getByText('Parent reported tests · passed').waitFor();
      await review.getByText('Open issues · 0').waitFor();
      await review.getByText('Diff · 2 files · 1024 bytes').waitFor();
      assert.doesNotMatch(await review.innerText(), /private text/);
      assert.equal(await page.locator('.execution li').count(), 2);
      await historyRegion.getByText('r2').waitFor();
      await historyRegion.getByText('Verify independent layouts for shared items').waitFor();
      assert.deepEqual(await historyRegion.locator('li .rev').allTextContents(), ['r2', 'r1']);
      await button('Edit title').click();
      const draft = page.getByLabel('Title', { exact: true });
      await draft.fill('Unsubmitted draft');
      const reference = `Space ID: release\nItem ID: shared-layout\nTitle: "${title}"\nItem revision: 2`;
      await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(page.url()).origin });
      await button('Copy for T3').click();
      await page.getByText('Reference copied.').waitFor();
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), reference);
      await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { value: undefined }));
      await button('Copy for T3').click();
      assert.equal(await page.getByLabel('T3 reference').inputValue(), reference);
      assert.equal(await draft.inputValue(), 'Unsubmitted draft');
      page.once('dialog', dialog => dialog.accept());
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
    const tangent = () => dependency.locator('.react-flow__edge-path').evaluate(element => {
      const path = element as SVGPathElement;
      const start = path.getPointAtLength(0);
      const next = path.getPointAtLength(1);
      return Math.abs(next.x - start.x) > Math.abs(next.y - start.y) ? 'horizontal' : 'vertical';
    });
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
      assert.equal(await page.locator('.card .react-flow__handle:visible, .card .port').count(), 0);
      await keyboard.locator('.content').click();
      await add('shared-layout');
      await remove.waitFor();
      await button('Close').click();
      await dependency.waitFor({ state: 'attached' });
      assert.equal(await dependency.getAttribute('aria-label'), `${store.get('keyboard')!.title} waits for ${title}`);
      assert.ok(await dependency.locator('.react-flow__edge-path').getAttribute('marker-end'));
      assert.match((await dependency.locator('.react-flow__edge-path').getAttribute('d'))!, /C/);
      assert.equal(await tangent(), 'horizontal');
      assert.deepEqual(store.getDependency('keyboard', 'shared-layout'), { ...pair, revision: 1 });
      assert.deepEqual(placements(), before);
      await keyboard.getByText('1 prereq').waitFor();
      const camera = () => page.locator('.react-flow__viewport').evaluate(el => el.style.transform);
      const beforeFocus = await camera();
      await keyboard.locator('.content').click();
      await button('Focus on related tasks').click();
      await page.locator('.focus-root').waitFor();
      assert.equal(await page.locator('.card').count(), 2);
      assert.equal(await page.locator('.react-flow__node.draggable').count(), 0);
      await keyboard.locator('.content').click();
      await button('Close').click();
      await button('Back to graph').click();
      await page.locator('.card.idea').waitFor();
      await page.waitForFunction(saved => document.querySelector<HTMLElement>('.react-flow__viewport')?.style.transform === saved, beforeFocus);
      assert.deepEqual(placements(), before);
      await page.getByRole('button', { name: /Theme: System/ }).click();
      await page.getByRole('button', { name: /Theme: Light/ }).click();
      assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
      await page.getByRole('button', { name: /Theme: Dark/ }).click();
      await button('Auto layout').click();
      await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>('.arrange')?.disabled);
      await dependency.locator('.react-flow__edge-path').waitFor({ state: 'attached' });
      assert.match((await dependency.locator('.react-flow__edge-path').getAttribute('d'))!, /C/);
      assert.equal(await tangent(), 'horizontal');
      assert.ok((await keyboard.boundingBox())!.x > (await card.boundingBox())!.x);
      const pane = page.locator('.react-flow__pane');
      const box = (await pane.boundingBox())!;
      await page.mouse.move(box.x + 10, box.y + 10);
      const zoom = page.locator('.zoom output');
      const initialZoom = await zoom.innerText();
      const left = (await card.boundingBox())!.x;
      await page.mouse.wheel(80, 0);
      await page.waitForFunction(x => document.querySelector('[data-id="shared-layout"]')!.getBoundingClientRect().x < x - 60, left);
      assert.equal(await zoom.innerText(), initialZoom);
      await page.mouse.wheel(-80, 0);
      await page.waitForFunction(x => document.querySelector('[data-id="shared-layout"]')!.getBoundingClientRect().x > x - 5, left);
      const top = (await card.boundingBox())!.y;
      await page.mouse.wheel(0, 100);
      await page.waitForFunction(y => document.querySelector('[data-id="shared-layout"]')!.getBoundingClientRect().y < y - 90, top);
      assert.equal(await zoom.innerText(), initialZoom);
      await page.mouse.wheel(50, -50);
      await page.waitForFunction(([x, y]) => {
        const rect = document.querySelector('[data-id="shared-layout"]')!.getBoundingClientRect();
        return Math.abs(rect.x - x + 50) < 2 && Math.abs(rect.y - y + 50) < 2;
      }, [left, top]);
      assert.equal(await zoom.innerText(), initialZoom);
      for (const key of ['Control', 'Meta']) {
        const beforeZoom = parseInt(await zoom.innerText());
        const beforeRect = (await card.boundingBox())!;
        await page.keyboard.down(key);
        await page.mouse.wheel(0, key === 'Control' ? 10 : 100);
        await page.keyboard.up(key);
        await page.waitForFunction(z => parseInt(document.querySelector('.zoom output')!.textContent!) < z, beforeZoom);
        const afterRect = (await card.boundingBox())!;
        const scale = afterRect.width / beforeRect.width;
        for (const axis of ['x', 'y'] as const) {
          const pointer = box[axis] + 10;
          assert.ok(Math.abs(afterRect[axis] - pointer - (beforeRect[axis] - pointer) * scale) < 1);
        }
        if (key === 'Meta') {
          // Restore the zoom used by the layout breakpoint checks below.
          await page.keyboard.down(key);
          await page.mouse.wheel(0, -100);
          await page.keyboard.up(key);
          await page.waitForFunction(z => parseInt(document.querySelector('.zoom output')!.textContent!) === z, beforeZoom);
        }
      }
      const screen = page.viewportSize()!;
      for (const size of [{ width: 360, height: 640 }, screen]) {
        await page.setViewportSize(size);
        await button('Auto layout').click();
        await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>('.arrange')?.disabled);
        assert.equal(await tangent(), size.width === 360 ? 'vertical' : 'horizontal');
        await page.waitForFunction(() => {
          const board = document.querySelector('.react-flow')!.getBoundingClientRect();
          const bottom = document.querySelector('.zoom')!.getBoundingClientRect().top;
          const cards = Array.from(document.querySelectorAll('.react-flow__node'), n => n.getBoundingClientRect());
          return cards.length > 1 && cards.every(r => r.left >= board.left && r.right <= board.right &&
            r.top >= board.top && r.bottom <= bottom);
        });
      }
      assert.notDeepEqual(placements(), before);
      for (const { position } of placements()) {
        if (!position) continue;
        assert.equal(position.x % 320, 0);
        assert.equal(position.y % 20, 0);
      }
      await page.locator('.react-flow__node.draggable').first().waitFor();
      const path = dependency.locator('.react-flow__edge-path');
      const original = await path.getAttribute('d');
      await card.locator('.content').hover();
      const start = (await card.locator('.content').boundingBox())!;
      await page.evaluate(() => {
        const calls: string[] = [];
        const orig = Element.prototype.animate;
        (window as unknown as Record<string, unknown>).__placementAnimations = calls;
        (window as unknown as Record<string, unknown>).__restoreAnimate = () => { Element.prototype.animate = orig; };
        Element.prototype.animate = function (keyframes, options) {
          if (typeof options === 'object' && options?.id === 'placement') calls.push((this as HTMLElement).dataset.id ?? '');
          return orig.call(this, keyframes, options);
        };
      });
      try {
        await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
        await page.mouse.down();
        await page.mouse.move(start.x + start.width / 2 + 26, start.y + start.height / 2 + 18, { steps: 8 });
        await page.locator('.react-flow__node.dragging').waitFor();
        assert.equal(await path.count(), 1, 'keep the edge during drag');
        assert.notEqual(await path.getAttribute('d'), original);
        await page.mouse.up();
        await ready();
        await path.waitFor({ state: 'attached' });
        const snapped = placements().find(p => p.itemId === 'shared-layout')!.position!;
        assert.ok(snapped.x % 20 === 0 && snapped.y % 20 === 0);
        assert.deepEqual(await page.evaluate(() => (window as unknown as Record<string, unknown>).__placementAnimations), []);

        const touchContext = await browser.newContext({ hasTouch: true });
        try {
          const touchPage = await touchContext.newPage();
          touchPage.setDefaultTimeout(5000);
          await touchPage.goto(page.url());
          await touchPage.locator('.app[aria-busy=false]').waitFor();
          await touchPage.evaluate(() => {
            const calls: string[] = [];
            const orig = Element.prototype.animate;
            (window as unknown as Record<string, unknown>).__placementAnimations = calls;
            Element.prototype.animate = function (keyframes, options) {
              if (typeof options === 'object' && options?.id === 'placement') calls.push((this as HTMLElement).dataset.id ?? '');
              return orig.call(this, keyframes, options);
            };
          });
          const touchCard = touchPage.locator('[data-id="shared-layout"]');
          const touchStart = (await touchCard.locator('.content').boundingBox())!;
          const cdp = await touchContext.newCDPSession(touchPage);
          const x0 = touchStart.x + touchStart.width / 2;
          const y0 = touchStart.y + touchStart.height / 2;
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x0, y: y0, id: 0 }] });
          for (let i = 1; i <= 8; i++) {
            await cdp.send('Input.dispatchTouchEvent', {
              type: 'touchMove',
              touchPoints: [{ x: x0 + (32 * i) / 8, y: y0 + (24 * i) / 8, id: 0 }],
            });
          }
          await touchPage.locator('.react-flow__node.dragging').waitFor();
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
          await touchPage.locator('.app[aria-busy=false]').waitFor();
          const touchSnapped = placements().find(p => p.itemId === 'shared-layout')!.position!;
          assert.notDeepEqual(touchSnapped, snapped);
          assert.ok(touchSnapped.x % 20 === 0 && touchSnapped.y % 20 === 0);
          assert.deepEqual(await touchPage.evaluate(() => (window as unknown as Record<string, unknown>).__placementAnimations), []);
          await cdp.detach();
        } finally {
          await touchContext.close();
        }
      } finally {
        await page.evaluate(() => (window as unknown as Record<string, () => void>).__restoreAnimate?.());
      }

      await card.locator('.content').click();
      await add('keyboard');
      await page.getByRole('alert').getByText(/would create a cycle/).waitFor();
      assert.equal(store.getDependency('shared-layout', 'keyboard'), undefined);
      await dependency.waitFor({ state: 'attached' });
      await button('Close').click();
      await spaces.click();
      await button('v2 release planning').click();
      await card.getByTitle('Remove bookmark').waitFor();
      assert.equal(await dependency.count(), 0);
    });

    await run(async store => {
      await dependency.waitFor({ state: 'attached' });
      await keyboard.locator('.content').click();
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
    await run(async store => {
      await keyboard.waitFor();
      assert.deepEqual(activityRequests, []);
      const toggle = button('Activity');
      const activity = page.getByRole('complementary', { name: 'Space activity' });
      const rows = activity.locator('li');
      const checkpoint = (space: string) => page.evaluate(id =>
        localStorage.getItem('ledger.v2.activity-checkpoint.' + id), space);
      const mark = button('Mark as checked');
      const reset = button('Reset checkpoint');
      const boundary = activity.getByRole('separator', { name: 'Checked up to here' });
      const badges = rows.getByText('New', { exact: true });
      const task = store.get('keyboard')!.title;
      const events = store.activity('canvas')!.entries;
      assert.ok(events.length > 12);
      await toggle.press('Enter');
      await button('Plan history').click();
      await button('Load older').waitFor();
      assert.equal(await rows.count(), 12);
      assert.equal(await rows.first().locator('strong').innerText(), task);
      assert.match(await rows.first().innerText(), /Added prerequisite\s+Test on a smaller screen/);
      assert.match(await rows.nth(1).innerText(), /Removed prerequisite\s+Review shared canvas placement/);
      assert.match(await activity.innerText(), /Promoted subtask to child task/);
      assert.match(await activity.innerText(), /Edited subtask\s+Test on a smaller screen · Done/);
      assert.doesNotMatch(await activity.innerText(), /shared-layout|Compare placement|https?:/);
      assert.equal(await checkpoint('canvas'), null);
      assert.equal(await badges.count(), 0);
      // A second tab saves a newer checkpoint while this drawer is still open.
      const other = await context.newPage();
      await other.goto(page.url());
      const saveElsewhere = (sequence: number) => other.evaluate(value =>
        localStorage.setItem('ledger.v2.activity-checkpoint.canvas', String(value)), sequence);
      await saveElsewhere(events[0].sequence + 1);
      await mark.press('Enter');
      await activity.getByText('A newer checkpoint is already saved.').waitFor();
      assert.equal(await checkpoint('canvas'), String(events[0].sequence + 1));
      assert.ok(await reset.evaluate(el => el === document.activeElement));
      await reset.press('Enter');
      assert.ok(await mark.evaluate(el => el === document.activeElement));
      await page.keyboard.press('Escape');

      // The exact saved event is only on the second page.
      await saveElsewhere(events[12].sequence);
      await other.close();
      await toggle.press('Enter');
      await button('Plan history').click();
      await button('Load older').waitFor();
      assert.equal(await boundary.count(), 0);
      assert.equal(await badges.count(), 12);
      await button('Load older').press('Enter');
      await rows.nth(12).locator('button:focus').waitFor();
      await rows.nth(12).getByRole('separator').waitFor();
      assert.equal(await checkpoint('canvas'), String(events[12].sequence));
      await mark.press('Enter');
      await boundary.waitFor();
      assert.equal(await checkpoint('canvas'), String(events[0].sequence));
      assert.equal(await badges.count(), 0);
      assert.equal(await rows.count(), events.length);
      assert.equal(new URL(activityRequests[2]).searchParams.get('before'), String(events[11].sequence));
      assert.equal(await button('Load older').count(), 0);
      await page.keyboard.press('Escape');
      await activity.waitFor({ state: 'detached' });
      assert.ok(await toggle.evaluate(el => el === document.activeElement));

      await toggle.click();
      await button('Plan history').click();
      await button('Load older').waitFor();
      const placement = store.getPlacement('canvas', 'shared-layout')!;
      assert.ok(!('removed' in placement));
      store.apply({ ...placement, action: 'update-placement', operation: 'remote-fold', folded: true });
      await button('Load older').click();
      await activity.getByText(/space has changed/).waitFor();
      assert.equal(await rows.count(), 0);
      assert.ok(!await mark.count() || await mark.isDisabled());
      assert.equal(await checkpoint('canvas'), String(events[0].sequence));
      await button('Refresh canvas').click();
      await card.getByTitle('Unfold').waitFor();
      await toggle.click();
      await button('Plan history').click();
      await rows.first().waitFor();
      assert.doesNotMatch(await activity.innerText(), /Promoted subtask to child task|Added prerequisite\s+Test on a smaller screen/);
      assert.equal(await badges.count(), 0);
      await reset.waitFor();
      assert.equal(await boundary.count(), 0);
      await spaces.click();
      await button('v2 release planning').click();
      await activity.waitFor({ state: 'detached' });
      await card.getByTitle('Remove bookmark').waitFor();

      await page.setViewportSize({ width: 360, height: 640 });
      await page.emulateMedia({ colorScheme: 'dark' });
      await button('More options').click();
      await toggle.press('Enter');
      await button('Plan history').click();
      await activity.getByText('Promoted idea to task').waitFor();
      assert.equal(await checkpoint('release'), null);
      const releaseSequence = store.activity('release')!.entries[0].sequence;
      await mark.press('Enter');
      assert.equal(await checkpoint('release'), String(releaseSequence));
      assert.doesNotMatch(await activity.innerText(), /keyboard navigation|Check persistence|prerequisite/);
      assert.ok(await activity.evaluate(el => el.scrollWidth <= el.clientWidth &&
        el.getBoundingClientRect().right <= innerWidth && el.getBoundingClientRect().bottom <= innerHeight));
      await rows.first().locator('button').press('Enter');
      const focused = page.locator('[data-id="handoff"] .content:focus');
      await focused.waitFor();
      const box = (await focused.boundingBox())!;
      assert.ok(box.x >= 0 && box.x + box.width <= 360 && box.y >= 0 && box.y + box.height <= 640);
      assert.equal(await activity.count(), 0);

      // A trusted external planner edits the open space through the HTTP API.
      const viewport = () => page.locator('.react-flow__viewport').evaluate(el => getComputedStyle(el).transform);
      const before = await viewport();
      const args = ['--url', new URL(page.url()).origin];
      await plan([...args, 'add-row', 'release', 'shared-layout', '--row', 'ci',
        '--title', 'Run CI', '--operation', 'add-ci']);
      await card.getByRole('checkbox', { name: 'Run CI' }).waitFor();
      const promote = [...args, 'promote', 'release', 'shared-layout', '--row', 'ci',
        '--revision', '1', '--child', 'ci-task', '--operation', 'promote-ci', '--placement-operation', 'place-ci'];
      await plan(promote);
      await plan(promote);
      await plan([...args, 'verify', 'release', 'shared-layout', '--row', 'ci', '--child', 'ci-task']);
      await page.locator('[data-id="ci-task"] strong').filter({ hasText: 'Run CI' }).waitFor();
      assert.equal(await viewport(), before);
      assert.match(await spaces.innerText(), /v2 release planning/);
      await button('More options').click();
      await toggle.click();
      await button('Plan history').click();
      await rows.first().getByText('Promoted subtask to child task').waitFor();
      assert.equal(await rows.filter({ hasText: 'Promoted subtask to child task' }).count(), 1);
      assert.match(await rows.first().innerText(), /Run CI/);
      const newer = store.activity('release')!.entries.filter(event => event.sequence > releaseSequence);
      assert.ok(newer.length > 0);
      assert.equal(await badges.count(), newer.length);
      await rows.nth(newer.length).getByRole('separator').waitFor();
      assert.equal(await checkpoint('release'), String(releaseSequence));
      await page.evaluate(() => {
        const remove = Storage.prototype.removeItem;
        Storage.prototype.removeItem = () => {
          Storage.prototype.removeItem = remove;
          throw new DOMException('Blocked', 'SecurityError');
        };
      });
      await reset.press('Enter');
      await activity.getByText('Could not reset checkpoint in this browser.').waitFor();
      assert.equal(await checkpoint('release'), String(releaseSequence));
      assert.equal(await badges.count(), newer.length);
      await reset.press('Enter');
      assert.equal(await boundary.count(), 0);
      assert.equal(await badges.count(), 0);
      assert.equal(await checkpoint('release'), null);
      assert.equal(await checkpoint('canvas'), String(events[0].sequence));
      await page.setViewportSize({ width: 1280, height: 800 });
    });
    await run(async store => {
      await ready();
      await card.waitFor();
      store.report({ itemId: 'shared-layout', spaceId: 'canvas', revision: 0,
        agent: 'Neon', stage: 'Working', note: 'Testing overlap' });
      await card.locator('.report').filter({ hasText: 'Working' }).waitFor();
      await card.locator('.content').press('Enter');
      await page.getByRole('region', { name: 'Progress reports' }).getByText('Testing overlap').waitFor();
      await button('Edit title').click();
      const draft = page.getByLabel('Title', { exact: true });
      await draft.fill('Draft in progress');
      store.report({ itemId: 'shared-layout', spaceId: 'canvas', revision: 1,
        agent: 'Neon', stage: 'Review', note: 'Ready for review',
        review: { reviewer: 'independent', check: 'Verify card spacing', evidence: 'layout.test.ts · 4 passed' } });
      await page.getByText('Ready for review', { exact: true }).waitFor();
      const handoff = page.getByRole('region', { name: 'Review details' });
      await handoff.getByText('Independent agent').waitFor();
      await handoff.getByText('Verify card spacing').waitFor();
      await handoff.getByText('layout.test.ts · 4 passed').waitFor();
      await handoff.getByText('In review since').waitFor();
      const started = await handoff.locator('time').getAttribute('datetime');
      assert.equal(started, await page.locator('.reports time').first().getAttribute('datetime'));
      store.report({ itemId: 'shared-layout', spaceId: 'canvas', revision: 2,
        agent: 'Codex', stage: 'Verified', note: 'Spacing verified' });
      await handoff.waitFor({ state: 'detached' });
      assert.equal(await draft.inputValue(), 'Draft in progress');
      page.once('dialog', dialog => dialog.accept());
      await button('Close').click();
    });
    await page.clock.install();
    await run(async () => {
      await ready();
      assert.equal(fleetReads, 0);
      const toggle = button('Machines');
      const panel = page.getByRole('complementary', { name: 'Machines' });
      await toggle.press('Enter');
      await panel.getByText('No machine feed yet.').waitFor();
      const now = await page.evaluate(() => Date.now());
      await writeFile(fleetFile, JSON.stringify({
        machines: [
          { id: 'desk', lastSeen: now, capabilities: ['build', 'test', 'codex.quota'], runningTasks: 0, subscriptionRemaining: 0 },
          { id: 'lab', lastSeen: now - 120000, capabilities: [], runningTasks: null, subscriptionRemaining: null },
        ],
        events: [
          { id: 'old', at: now - 65000, from: 'desk', to: 'lab', state: 'queued', body: 'private' },
          { id: 'new', at: now, from: 'lab', to: 'desk', state: 'delivered', token: 'private' },
        ],
      }));
      await page.clock.fastForward(3000);
      await panel.getByText('build · test').waitFor();
      const advice = panel.getByRole('region', { name: 'Placement suggestion' });
      await advice.getByText('No suggestion yet').waitFor();
      await panel.getByText('No Codex quota left').waitFor();
      const machines = panel.locator('ul li');
      assert.match(await machines.first().innerText(), /Active T3 runs 0\s+Codex quota left 0%/);
      assert.match(await machines.last().innerText(), /Stale · 2m ago/);
      assert.match(await machines.last().innerText(), /Active T3 runs Unknown\s+Codex quota left Unknown/);
      assert.match(await panel.locator('ol li').first().innerText(), /lab → desk\s+delivered/);
      assert.doesNotMatch(await panel.innerText(), /private/);
      assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth));
      await page.clock.fastForward(60000);
      await machines.first().getByText('Stale · 1m ago').waitFor();
      assert.match(await machines.first().innerText(), /Active T3 runs Unknown\s+Codex quota left Unknown/);
      const recovered = await page.evaluate(() => Date.now());
      await writeFile(fleetFile, JSON.stringify({
        machines: [
          { id: 'desk', lastSeen: recovered, capabilities: ['codex.quota'], runningTasks: 2, subscriptionRemaining: 81 },
          { id: 'lab', lastSeen: recovered + 60000, capabilities: [], runningTasks: 0, subscriptionRemaining: 100 },
        ],
        events: [],
      }));
      await page.clock.fastForward(3000);
      await machines.first().getByText(/Reporting ·/).waitFor();
      await advice.getByText('desk', { exact: true }).waitFor();
      assert.match(await machines.first().innerText(), /Active T3 runs 2\s+Codex quota left 81%/);
      assert.match(await machines.last().innerText(), /Clock ahead/);
      assert.match(await machines.last().innerText(), /Active T3 runs Unknown\s+Codex quota left Unknown/);
      await writeFile(fleetFile, '{"private":');
      await page.clock.fastForward(3000);
      await panel.getByText('Machine feed unavailable. Retrying…').waitFor();
      assert.doesNotMatch(await panel.innerText(), /private|desk/);
      assert.equal(await advice.count(), 0);
      assert.ok(fleetErrors > 0);
      await rm(fleetFile);
      await page.clock.fastForward(3000);
      await panel.getByText('No machine feed yet.').waitFor();
      await page.keyboard.press('Escape');
      await panel.waitFor({ state: 'detached' });
      assert.ok(await toggle.evaluate(el => el === document.activeElement));
      const before = fleetReads;
      const resumed = page.waitForResponse('**/api/spaces');
      await page.clock.fastForward(5000);
      await resumed;
      assert.equal(fleetReads, before);

      const lastSeen = await page.evaluate(() => Date.now());
      const common = { lastSeen, runningTasks: 0, subscriptionRemaining: 60 };
      await writeFile(fleetFile, JSON.stringify({
        machines: [
          { ...common, id: 'desk', capabilities: ['codex.quota', 'runtime.node26'] },
          { ...common, id: 'lab', runningTasks: 1, capabilities: ['codex.quota', 'repo.org.app', 'tool.xcode.27.10'] },
        ], events: [],
      }));
      const preview = page.locator('.task-placement');
      const openPreview = async () => {
        await button('Fit to view').click();
        await card.locator('.content').click();
        await preview.locator('summary').click();
        await preview.getByLabel('Local checkout').waitFor();
      };
      await openPreview();
      assert.equal(await preview.locator('strong').innerText(), 'desk');
      await preview.getByLabel('Local checkout').selectOption('repo.org.app');
      await preview.getByLabel('Require Xcode').check();
      assert.equal(await preview.locator('strong').innerText(), 'lab');
      const minimum = preview.getByLabel('Xcode version');
      await minimum.fill('27.');
      assert.ok(await preview.getByRole('button', { name: 'Save requirements' }).isDisabled());
      await minimum.fill('27.11');
      assert.equal(await preview.locator('strong').innerText(), 'No suggestion yet');
      await minimum.fill('27.3');
      assert.equal(await preview.locator('strong').innerText(), 'lab');
      await preview.getByLabel('Match exactly').check();
      assert.equal(await preview.locator('strong').innerText(), 'No suggestion yet');
      await preview.getByLabel('Match exactly').uncheck();
      await preview.getByLabel('Node runtime').selectOption('runtime.node26');
      assert.equal(await preview.locator('strong').innerText(), 'No suggestion yet');
      const start = preview.getByRole('region', { name: 'Start preview' });
      assert.ok((await start.locator('pre').innerText()).startsWith(title));
      await start.getByText(/Launch disabled/).waitFor();
      await preview.getByRole('button', { name: 'Save requirements' }).click();
      await preview.getByText(/Shared across spaces/).waitFor();
      await page.evaluate(() => localStorage.removeItem('ledger.placement.shared-layout'));
      await button('Close').click();
      await openPreview();
      assert.equal(await preview.getByLabel('Local checkout').inputValue(), 'repo.org.app');
      assert.ok(await preview.getByLabel('Require Xcode').isChecked());
      assert.equal(await minimum.inputValue(), '27.3');
      await button('Close').click();
    });
    await run(async store => {
      await page.setViewportSize({ width: 1280, height: 800 });
      const spaceId = 'wrap';
      store.apply({ action: 'create-space', operation: 'wrap-space', spaceId, title: 'Wrap test' });
      for (let i = 0; i < 20; i++) {
        const id = 'wrap-' + i;
        store.createAndPlace({ action: 'create', id, title: id, kind: 'task', operation: id }, spaceId, 'place-' + id);
      }
      await button('Refresh').click();
      await spaces.click();
      await button('Wrap test').click();
      let resume!: () => void;
      const held = new Promise<void>(resolve => { resume = resolve; });
      await page.route('**/api/arrange', async route => {
        await held;
        await route.continue();
      }, { times: 1 });
      const saving = page.waitForRequest('**/api/arrange');
      await button('Auto layout').click();
      await saving;
      try {
        const working = button('Arranging…');
        assert.ok(await working.isDisabled());
        assert.equal(await working.getAttribute('aria-busy'), 'true');
        assert.ok(await working.locator('.layout-spinner').isVisible());
      } finally { resume(); }
      await button('Auto layout').waitFor();
      await page.waitForFunction(() => document.querySelector('.arrange:enabled'));
      assert.equal(await button('Undo layout').count(), 0);
      const outline = await page.locator('.stage-heading').evaluate(el => {
        const style = getComputedStyle(el, '::after');
        return [style.borderTopStyle, style.borderRadius, style.backgroundColor];
      });
      assert.deepEqual(outline, ['solid', '12px', 'rgba(0, 0, 0, 0)']);
      const snapshot = store.view(spaceId);
      const columns = () => new Set(Array.from(document.querySelectorAll('.react-flow__node'),
        n => Math.round(n.getBoundingClientRect().left))).size;
      const positions = () => page.locator('.react-flow__node').evaluateAll(nodes =>
        nodes.map(n => [n.getAttribute('data-id'), (n as HTMLElement).style.transform]));
      const initial = await positions();
      const beforeZoom = await page.locator('.zoom output').innerText();
      for (let i = 0; i < 4; i++) await button('Zoom out').click();
      await page.waitForTimeout(500);
      assert.notEqual(await page.locator('.zoom output').innerText(), beforeZoom);
      assert.deepEqual(await positions(), initial);
      const viewParam = () => document.querySelector<HTMLElement>('.react-flow__viewport')?.style.transform;
      const savedCamera = await page.evaluate(viewParam);
      assert.ok(savedCamera);
      await page.reload();
      await page.locator('.zoom output').waitFor();
      await page.waitForTimeout(350);
      assert.equal(await page.evaluate(viewParam), savedCamera);
      await page.setViewportSize({ width: 760, height: 800 });
      await page.waitForTimeout(350);
      assert.deepEqual(await positions(), initial);
      await page.setViewportSize({ width: 1280, height: 800 });
      assert.deepEqual(store.view(spaceId), snapshot);
      await button('Auto layout').click();
      await page.waitForFunction(() => document.querySelector('.arrange:enabled'));
      assert.ok(await page.evaluate(columns) > 5);
      await button('Task state: All states').click();
      await page.getByRole('checkbox', { name: 'Verified' }).uncheck();
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => location.hash === '#wrap');
      await page.waitForTimeout(200);
      await page.reload();
      await button('Task state: Except Verified').waitFor();
      await spaces.click();
      await button('Canvas workshop').click();
      await button('Task state: All states').waitFor();
      await spaces.click();
      await button('Wrap test').click();
      await button('Task state: Except Verified').waitFor();
      assert.equal(new URL(page.url()).hash, '#wrap');

    });
    await run(async store => {
      await page.setViewportSize({ width: 1280, height: 800 });
      // Legacy filtered fits saved the camera but lost the visible-only positions.
      const spaceId = 'offscreen';
      store.apply({ action: 'create-space', operation: 'offscreen', spaceId, title: 'Offscreen' });
      for (let i = 0; i < 8; i++) {
        const id = 'far-' + i;
        store.createAndPlace({ action: 'create', id, title: id, kind: 'task', operation: id }, spaceId, 'place-' + id);
        store.apply({ action: 'update-placement', operation: 'position-' + id, spaceId, itemId: id,
          revision: 1, position: { x: 980, y: 1460 + i * 300 }, folded: false, bookmarked: false });
      }
      const before = store.view(spaceId);
      const viewer = await page.evaluate(() => sessionStorage.getItem('ledger.v2.canvas')!);
      store.preferences(spaceId, viewer, { states: ['planned'], collapsed: false, camera: { x: 17, y: 50, zoom: 0.93 } });
      await button('Refresh').click();
      await spaces.click();
      await button('Offscreen').click();
      const first = page.locator('#card-far-0');
      await first.waitFor();
      await page.waitForFunction(() => {
        const r = document.getElementById('card-far-0')?.getBoundingClientRect();
        return r && r.top >= 48 && r.bottom < innerHeight;
      });
      const saved = page.waitForResponse(r => r.url().endsWith('/preferences/offscreen') &&
        r.request().method() === 'POST' && r.request().postDataJSON().filterLayout?.length === 8 && r.ok());
      await button('Auto layout').click();
      await saved;
      await page.waitForFunction(() => document.querySelector('.arrange:enabled'));
      const pose = () => page.locator('.react-flow__viewport, .react-flow__node').evaluateAll(els =>
        els.map(el => (el as HTMLElement).style.transform));
      const arranged = await pose();
      await page.reload();
      await first.waitFor();
      await page.waitForTimeout(350);
      assert.deepEqual(await pose(), arranged);
      assert.deepEqual(store.view(spaceId), before);
      await page.getByRole('button', { name: /^Task state:/ }).click();
      await button('Clear task state filter').click();
      await page.waitForFunction(() => document.querySelector<HTMLElement>('[data-id="far-0"]')?.style.transform.includes('1460px'));
      assert.deepEqual(store.view(spaceId), before);
    });
    await run(async store => {
      const spaceId = 'rollup';
      store.apply({ action: 'create-space', operation: 'rollup-space', spaceId, title: 'Container progress' });
      store.createAndPlace({ action: 'create', id: 'container', title: 'Parent', kind: 'task', operation: 'container' }, spaceId, 'place-container');
      for (const id of ['left', 'right']) {
        store.apply({ action: 'create-row', parentId: 'container', title: id, rowId: id, revision: 0, operation: 'row-' + id });
        store.promoteAndPlace({ action: 'promote-row', parentId: 'container', rowId: id,
          childId: id, revision: 1, operation: 'child-' + id }, spaceId, 'place-' + id);
        store.report({ itemId: id, spaceId, revision: 0, agent: 'Test', stage: 'Verified', note: 'Checked' });
      }
      await button('Refresh').click();
      await spaces.click();
      await button('Container progress').click();
      await button('Auto layout').click();
      await page.waitForFunction(() => document.querySelector('.arrange:enabled'));
      const parent = page.locator('[data-id="container"] .card');
      await parent.getByText('2/2 verified').waitFor();
      assert.equal(await parent.getAttribute('data-state'), 'verified');
      await parent.getByTitle('Fold', { exact: true }).click();
      await parent.getByTitle('Unfold', { exact: true }).waitFor();
      await parent.getByText('2/2 verified').waitFor();
      store.report({ itemId: 'left', spaceId, revision: 1, agent: 'Test', stage: 'Blocked', note: 'Reopened' });
      await parent.getByText('1/2 verified').waitFor();
      assert.equal(await parent.getAttribute('data-state'), 'blocked');
      store.report({ itemId: 'left', spaceId, revision: 2, agent: 'Test', stage: 'Verified', note: 'Fixed' });
      store.report({ itemId: 'container', spaceId, revision: 0, agent: 'Test', stage: 'Review', note: 'Parent approval pending',
        review: { reviewer: 'operator', check: 'Confirm release scope', evidence: 'Both children verified' } });
      await page.locator('[data-id="container"] .state-review').getByText('2/2 verified').waitFor();
      await parent.getByTitle('Unfold', { exact: true }).click();
      await page.locator('#card-left').waitFor();
      await page.getByRole('button', { name: /^Task state:/ }).click();
      await page.getByRole('checkbox', { name: 'Verified', exact: true }).uncheck();
      const hidden = parent.getByText('2 hidden');
      await hidden.hover();
      assert.equal(await hidden.getAttribute('title'), 'Hidden by the state filter · 2 Verified');
      await parent.getByText('2/2 verified').waitFor();
      assert.equal(await parent.getByTitle(/Open child/).count(), 0);
      assert.equal(await page.locator('#card-left, #card-right').count(), 0);
      await button('Clear task state filter').click();
      await page.locator('#card-left').waitFor();
      assert.equal(await parent.locator('.hidden-count').count(), 0);
    });
    await run(async store => {
      await page.setViewportSize({ width: 1280, height: 800 });
      const spaceId = 'nested';
      store.apply({ action: 'create-space', operation: 'nested-space', spaceId, title: 'Nested tasks' });
      store.createAndPlace({ action: 'create', id: 'group', title: 'Feature', kind: 'task', operation: 'group' }, spaceId, 'place-group');
      for (const id of ['first', 'second', 'inline']) {
        store.apply({ action: 'create-row', parentId: 'group', title: id, rowId: id, revision: 0, operation: 'row-' + id });
        if (id !== 'inline') store.promoteAndPlace({ action: 'promote-row', parentId: 'group', rowId: id,
          childId: id, revision: 1, operation: 'child-' + id }, spaceId, 'place-' + id);
      }
      store.apply({ action: 'add-dependency', operation: 'dep-nested', taskId: 'second', dependsOn: 'first', revision: 0 });
      await button('Refresh').click();
      await spaces.click();
      await button('Nested tasks').click();
      await button('Auto layout').click();
      const frame = page.locator('.card.nest');
      await frame.getByText('0/2 verified').waitFor();
      await frame.getByRole('checkbox', { name: 'inline' }).waitFor();
      await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>('.arrange')?.disabled);
      const nestedEdge = page.locator('.react-flow__edge[data-id="dependency:first:second"]');
      await nestedEdge.waitFor({ state: 'attached' });
      const stacking = await nestedEdge.evaluate(g => {
        const path = g.querySelector<SVGPathElement>('.react-flow__edge-path')!;
        const mid = path.getPointAtLength(path.getTotalLength() / 2).matrixTransform(path.getScreenCTM()!);
        return {
          edgeZ: Number(getComputedStyle(g.closest('svg')!).zIndex),
          frameZ: Number(getComputedStyle(document.querySelector('[data-id="group"]')!).zIndex),
          childZ: Number(getComputedStyle(document.querySelector('[data-id="first"]')!).zIndex),
          hit: document.elementFromPoint(mid.x, mid.y)?.closest('.react-flow__edge')?.getAttribute('data-id') ?? null,
          mid: { x: mid.x, y: mid.y },
        };
      });
      assert.ok(stacking.edgeZ > stacking.frameZ && stacking.edgeZ <= stacking.childZ, 'nested edge stacks above frame and below children');
      assert.equal(stacking.hit, 'dependency:first:second');
      await page.mouse.move(stacking.mid.x, stacking.mid.y);
      const tooltip = page.getByRole('tooltip');
      assert.equal(await tooltip.count(), 0);
      await page.mouse.click(stacking.mid.x, stacking.mid.y);
      await tooltip.filter({ hasText: 'second waits for first' }).waitFor();
      // Expanded frames already express parentage. Only the dependency remains.
      assert.equal(await page.locator('.react-flow__edge-parent').count(), 0);
      assert.equal(await page.locator('.edge-pinned').count(), 1);
      await page.mouse.click(stacking.mid.x, stacking.mid.y);
      await tooltip.waitFor({ state: 'hidden' });
      assert.equal(await page.locator('.edge-muted').count(), 0);
      const positions = () => store.view(spaceId)!.entries.map(e => e.placement.position!);
      const before = positions();
      const header = (await frame.locator('.content').boundingBox())!;
      await page.mouse.move(header.x + 64, header.y + 25);
      await page.mouse.down();
      await page.mouse.move(header.x + 144, header.y + 65, { steps: 8 });
      await page.mouse.up();
      await ready();
      const after = positions();
      assert.notDeepEqual(after, before);
      for (let i = 1; i < after.length; i++) {
        assert.equal(after[i].x - before[i].x, after[0].x - before[0].x);
        assert.equal(after[i].y - before[i].y, after[0].y - before[0].y);
      }
      await frame.getByTitle('Fold', { exact: true }).click();
      await button('Unfold').click();
      await frame.waitFor();
      await page.reload();
      await frame.waitFor();
      assert.deepEqual(positions(), after);
      const titleSize = () => frame.locator('.content strong').evaluate(el => getComputedStyle(el).fontSize);
      const originalSize = await titleSize();
      for (let i = 0; i < 10; i++) await button('Zoom out').click();
      await page.waitForFunction(() => new DOMMatrix(getComputedStyle(document.querySelector('.react-flow__viewport')!).transform).a < 0.3);
      await frame.getByRole('checkbox', { name: 'inline' }).waitFor();
      assert.equal(await titleSize(), originalSize);
      const headingSize = await frame.locator('.stage-heading').evaluate(el => parseFloat(getComputedStyle(el).fontSize));
      const graph = page.locator('.react-flow');
      const graphBounds = await graph.boundingBox();
      assert.equal(graphBounds?.width, page.viewportSize()!.width);
      const transform = () => page.locator('.react-flow__viewport').evaluate(el => el.style.transform);
      const initialView = await transform();
      for (const trigger of [spaces, page.getByRole('button', { name: /^Bookmarks/ })]) {
        await trigger.press('Enter');
        assert.equal(await trigger.getAttribute('aria-expanded'), 'true');
        assert.deepEqual(await graph.boundingBox(), graphBounds);
        await page.keyboard.press('Escape');
        assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
        await trigger.and(page.locator(':focus')).waitFor();
        assert.equal(await transform(), initialView);
      }
      await page.reload();
      await ready();
      assert.deepEqual(positions(), after);
      const number = (await page.locator('.canvas-number[data-number]').getAttribute('data-number'))!;
      const cue = (action: string, id: string) => execFileSync(process.execPath, [
        '--import', 'tsx', 'v2/client/local.ts', join(directory, 'planning.sqlite'), spaceId, '--canvas', number, action, id,
      ]);
      const pulse = (id: string, count: number) => page.waitForFunction(([id, count]) =>
        document.querySelector(`[data-id="${id}"] .card`)?.getAnimations().some(a =>
          a.id === 'attention' && a.effect?.getTiming().iterations === count), [id, count]);
      const camera = () => page.locator('.react-flow__viewport').evaluate(el => el.style.transform);
      await frame.waitFor();
      const originalCamera = await camera();
      const activity = store.activity(spaceId);
      cue('highlight', 'group');
      await pulse('group', 3);
      assert.equal(await camera(), originalCamera);
      cue('focus', 'first');
      await pulse('first', 3);
      await page.waitForFunction(old => document.querySelector<HTMLElement>('.react-flow__viewport')!.style.transform !== old, originalCamera);
      assert.deepEqual(store.activity(spaceId), activity);
      const moves = store.view(spaceId)!.entries.map(({ placement }) => ({
        ...placement, position: { ...placement.position!, x: placement.position!.x + 80 },
      }));
      store.arrange('remote-shift', spaceId, moves);
      await page.waitForFunction(() => document.querySelector('[data-id="group"]')?.getAnimations()
        .some(a => a.id === 'placement'));
      store.report({ itemId: 'second', spaceId, revision: 0, agent: 'Test', stage: 'Verified', note: 'Checked' });
      await pulse('second', 2);
      store.report({ itemId: 'second', spaceId, revision: 1, agent: 'Test', stage: 'Verified', note: 'Checked again' });
      await pulse('second', 1);
      await page.reload();
      const second = page.locator('[data-id="second"] .card');
      await second.getByTitle('Unfold', { exact: true }).click();
      await second.getByTitle('Fold', { exact: true }).waitFor();
      assert.equal(store.view(spaceId)!.entries.find(e => e.item.id === 'second')!.placement.folded, false);
      await frame.getByTitle('Fold', { exact: true }).click();
      await second.waitFor({ state: 'detached' });
      await page.emulateMedia({ reducedMotion: 'reduce' });
      const group = page.locator('[data-id="group"]');
      const shifted = await group.evaluate(el => el.style.transform);
      store.arrange('remote-return', spaceId, store.view(spaceId)!.entries.map(({ placement }, i) => ({
        ...placement, position: after[i],
      })));
      await page.waitForFunction(old => document.querySelector<HTMLElement>('[data-id="group"]')!.style.transform !== old, shifted);
      assert.equal(await group.evaluate(el => el.getAnimations().some(a => a.id === 'placement')), false);
      cue('highlight', 'second');
      await pulse('group', 1);
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      await page.locator('[data-id="group"]').getByTitle('Unfold', { exact: true }).click();
      await second.waitFor();
      const link = new URL('/#nested?task=second', page.url()).href;
      await page.goto(link);
      const linkedTitle = page.locator('.details-sheet #heading');
      await linkedTitle.waitFor();
      assert.equal(await linkedTitle.textContent(), 'second');
      await page.reload();
      await linkedTitle.waitFor();
      assert.equal(await linkedTitle.textContent(), 'second');
      await button('Close').click();
      await page.waitForURL(url => url.hash === '#nested');
      await page.goBack();
      await linkedTitle.waitFor();
      await page.goForward();
      await linkedTitle.waitFor({ state: 'detached' });
      // A space switch keeps each selection. A bare return restores the sheet
      // without centering the card, while a direct link takes precedence.
      const switchSpace = async (hash: string) => {
        await page.goto(new URL('/#' + hash, link).href);
        await page.getByRole('button', { name: hash === 'canvas' ? 'Space: Canvas workshop' : 'Space: Nested tasks' }).waitFor();
        await ready();
      };
      await page.goto(link);
      await linkedTitle.waitFor();
      const rememberedCamera = await camera();
      await switchSpace('canvas');
      await linkedTitle.waitFor({ state: 'detached' });
      await switchSpace('nested');
      await page.waitForURL(url => url.hash === '#nested?task=second');
      await page.waitForFunction(value => document.querySelector<HTMLElement>('.react-flow__viewport')?.style.transform === value, rememberedCamera);
      assert.equal(await linkedTitle.textContent(), 'second');
      await switchSpace('canvas');
      await switchSpace('nested?task=first');
      assert.equal(await linkedTitle.textContent(), 'first');
      await button('Close').click();
      await switchSpace('canvas');
      await switchSpace('nested');
      assert.equal(await linkedTitle.count(), 0);
      await page.goto(new URL('/#nested?task=missing', link).href);
      await page.getByText('This task is unavailable in the linked space.').waitFor();
      assert.deepEqual(positions(), after);
      assert.ok(headingSize > parseFloat(originalSize) && headingSize <= 24, 'Distant headings get a bounded boost');
      assert.deepEqual(positions(), after);
      await button('Fit to view').click();
      await page.waitForTimeout(500);
      const removeCard = (itemId: string) => store.apply({ action: 'remove-placement', spaceId, itemId,
        revision: store.getPlacement(spaceId, itemId)!.revision, operation: 'remove-' + itemId });
      removeCard('second');
      const fading = page.locator('.removal-fade[inert] .card');
      await fading.waitFor({ state: 'attached' });
      assert.equal(await fading.locator('[id]').count(), 0);
      await fading.waitFor({ state: 'detached' });
      await page.emulateMedia({ reducedMotion: 'reduce' });
      removeCard('first');
      await page.locator('[data-id="first"]').waitFor({ state: 'detached' });
      assert.equal(await fading.count(), 0);
      await page.goto(new URL('/#nested?task=group', link).href);
      await linkedTitle.waitFor();
      await switchSpace('canvas');
      removeCard('group');
      await switchSpace('nested');
      assert.equal(await linkedTitle.count(), 0);
      assert.equal(new URL(page.url()).hash, '#nested');
      await page.emulateMedia({ reducedMotion: 'no-preference' });
    });
    await run(async store => {
      const spaceId = 'vertical';
      store.apply({ action: 'create-space', operation: 'vertical-space', spaceId, title: 'Vertical' });
      for (let i = 0; i < 30; i++) {
        const id = 'vertical-' + i;
        store.createAndPlace({ action: 'create', id, title: id, kind: 'task', operation: id }, spaceId, 'place-' + id);
      }
      await ready();
      await button('Refresh').click();
      await spaces.click();
      await button('Vertical').click();
      await page.locator('[data-id="vertical-0"]').waitFor();
      await button('Auto layout').click();
      const checkWidth = () => page.waitForFunction(() => {
        const board = document.querySelector('.react-flow')!.getBoundingClientRect();
        const cards = Array.from(document.querySelectorAll('.card'), c => c.getBoundingClientRect());
        return cards.length === 30 && cards.every(c => c.left >= board.left && c.right <= board.right) &&
          Math.min(...cards.map(c => c.top)) >= board.top &&
          Math.max(...cards.map(c => c.bottom)) > board.bottom && cards[0].width > 150;
      });
      await checkWidth();
      await page.waitForFunction(() => document.querySelector('.arrange:enabled'));
      assert.equal(await button('Undo layout').count(), 0);
      await page.reload();
      await ready();
      await checkWidth();
      await button('Fit to view').click();
      await page.waitForFunction(() => {
        const board = document.querySelector('.react-flow')!.getBoundingClientRect();
        return Array.from(document.querySelectorAll('.card')).every(c => c.getBoundingClientRect().bottom <= board.bottom);
      });
      execFileSync(process.execPath, [
        '--import', 'tsx', 'v2/client/local.ts', join(directory, 'planning.sqlite'), spaceId, '--canvas', (await page.locator('.canvas-number[data-number]').getAttribute('data-number'))!, 'open', 'Canvas workshop',
      ]);
      await page.waitForFunction(() => document.querySelector('h1')?.textContent === 'Canvas workshop' && location.hash.startsWith('#canvas'));
      await spaces.click();
      await button('Vertical').click();
      await page.waitForFunction(() => document.querySelector('h1')?.textContent === 'Vertical');
      await page.waitForTimeout(2500);
      assert.equal(await page.locator('h1').textContent(), 'Vertical');
    });
    assert.equal(staleViews, 1);
    assert.deepEqual(rejections, [400, 409]);
    assert.deepEqual(errors, []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
} finally {
  await browser.close();
}
