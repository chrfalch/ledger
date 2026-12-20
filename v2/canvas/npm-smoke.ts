// Disposable canvas only. No observer or registry access.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { chromium } from 'playwright';
import { PlanningStore } from '../core/planning.js';
import { startFixtureServer } from '../server/server.js';

const store = PlanningStore.memory();
const spaceId = 'canvas', taskId = 'release';
store.apply({ action: 'create-space', operation: 's', spaceId, title: 'Releases' });
store.createAndPlace({ action: 'create', operation: 't', id: taskId, kind: 'task', title: 'Release package' }, spaceId, 'place');
const { server, url } = await startFixtureServer(store, resolve(process.env.CANVAS_DIST ?? 'v2/canvas/dist'), 0);
const browser = await chromium.launch();
try {
  for (const width of [1280, 390]) {
    const page = await browser.newPage({ viewport: {width, height: 860} });
    page.setDefaultTimeout(5000);
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    const sheet = page.locator('dialog.details-sheet');
    const button = (name: string) => sheet.getByRole('button', { name, exact: true });
    const requirement = sheet.getByRole('combobox', { name: 'Release requirement' });
    const release = sheet.locator('#task-npm a').filter({ hasText: '@team/pkg@1.2.3' });
    const waiting = sheet.locator('.task-reason[data-stage="Waiting"]').filter({ hasText: '@team/pkg@1.2.3' });
    const links = () => store.readNpmRequirements(spaceId, taskId);

    await page.goto(url + '/#canvas?task=release');
    await button('Add relationship').click();
    await button('Add npm release').click();
    await sheet.getByRole('textbox', { name: 'Package name' }).fill('@team/pkg');
    await sheet.getByRole('textbox', { name: 'Exact version' }).fill('1.2.3');
    assert.equal(await requirement.inputValue(), 'delivery');
    await button('Save release').click();
    await release.waitFor();
    assert.equal(links()[0].kind, 'delivery');
    const entryComplete = () => store.readPrRequirements(spaceId,taskId).handoffs[0]?.localWorkComplete;
    if (!entryComplete()) assert.equal(await waiting.count(), 0);
    assert.ok(await sheet.locator('#task-npm').evaluate(el => el.scrollWidth <= el.clientWidth));
    if (!entryComplete()) await button('Mark local work complete').click();
    await waiting.waitFor();

    await button('Edit @team/pkg@1.2.3').click();
    await requirement.selectOption('tracking');
    await button('Save release').click();
    await waiting.waitFor({ state: 'detached' });
    assert.equal(links()[0].kind, 'tracking');
    await release.waitFor();
    page.once('dialog', dialog => dialog.accept());
    await button('Remove @team/pkg@1.2.3').click();
    await release.waitFor({ state: 'detached' });
    assert.equal(links()[0].removed, true);
    assert.deepEqual(errors, []);
    await page.close();
  }
} finally {
  await browser.close();
  server.close();
  store.close();
}
