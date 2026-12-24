// Run after build:v2. No observer, GitHub access or live board required.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { chromium } from 'playwright';
import { PlanningStore } from '../core/planning.js';
import { startFixtureServer } from '../server/server.js';

const store = PlanningStore.memory();
const spaceId = 'canvas';
store.apply({ action: 'create-space', operation: 'space', spaceId, title: 'Completion' });
store.createAndPlace({ action: 'create', operation: 'root', id: 'root', kind: 'task', title: 'Release' }, spaceId, 'place');
store.apply({ action: 'create-row', operation: 'row', parentId: 'root', rowId: 'child', revision: 0, title: 'Build' });
store.promoteAndPlace({ action: 'promote-row', operation: 'promote', parentId: 'root',
  rowId: 'child', revision: 1, childId: 'child' }, spaceId, 'place-child');
store.report({ spaceId, itemId: 'root', revision: 0, stage: 'Working', agent: 'Tester', note: 'Prepare release' });
store.report({ spaceId, itemId: 'child', revision: 0, stage: 'Verified', agent: 'Tester', note: 'Built' });

const { server, url } = await startFixtureServer(store, resolve(process.env.CANVAS_DIST ?? 'v2/canvas/dist'), 0);
const browser = await chromium.launch();
try {
  for (const width of [1280, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 860 } });
    page.setDefaultTimeout(5000);
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    const sheet = page.locator('dialog.details-sheet');
    const button = (name: string) => sheet.getByRole('button', { name, exact: true });
    const remaining = sheet.locator('.pull-handoff').filter({ hasText: 'Local work is not marked complete' });
    const lead = (title: string) => sheet.locator('.lead-box').getByRole('heading', { name: title, exact: true });
    await page.goto(url + '/#canvas?task=root');
    await remaining.waitFor();
    await button('Mark local work complete').click();
    await lead('Done').waitFor();
    assert.match(await sheet.locator('.lead-note').innerText(), /^Tester · .+ · Prepare release$/);
    assert.equal(await remaining.count(), 0);
    assert.equal(store.readPrRequirements(spaceId, 'root').handoffs[0]?.localWorkComplete, true);
    assert.ok(await sheet.evaluate(el => el.scrollWidth <= el.clientWidth));
    await button('Reopen local work').click();
    await remaining.waitFor();
    await lead('Tester is working on it').waitFor();
    assert.equal(store.readPrRequirements(spaceId, 'root').handoffs[0]?.localWorkComplete, false);
    assert.deepEqual(errors, []);
    await page.close();
  }
} finally {
  await browser.close();
  server.close();
  store.close();
}
