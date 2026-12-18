// Run after build:v2. One real HTTP canvas and one independent planning CLI.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { postNotice } from '../follow/work.js';
import { openFixture } from './fixture.js';
import { startFixtureServer } from './server.js';

const dir = mkdtempSync(join(tmpdir(), 'selection-roundtrip-'));
const store = openFixture(dir);
const work = join(dir, 'work-inbox.sqlite');
const { server, url } = await startFixtureServer(store, 'v2/canvas/dist', 0, undefined, undefined,
  undefined, undefined, undefined, undefined, undefined, work);
for (const task of ['shared-layout', 'keyboard']) {
  postNotice(work, { id: task, space: 'canvas', task, kind: 'ready', message: 'Review ' + task });
}
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  const cli = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [
    '--import', 'tsx', 'v2/client/local.ts', join(dir, 'planning.sqlite'), 'canvas', ...args,
  ], { encoding: 'utf8' }));
  await page.goto(url + '/#canvas?task=shared-layout');
  const select = page.getByRole('button', { name: 'Select for agent' });
  await select.waitFor();
  assert.equal(cli('selected').itemId, null);
  await select.click();
  const marker = page.locator('.card[data-agent-selected]');
  await marker.locator('#card-shared-layout').waitFor();
  const selected = cli('selected');
  assert.equal(selected.task.item.id, 'shared-layout');
  await page.keyboard.press('Escape');
  await page.locator('#card-keyboard').click();
  await page.getByText(/Review keyboard/).waitFor();
  await marker.locator('#card-keyboard').waitFor();
  assert.equal(cli('selected').itemId, 'keyboard');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Select more' }).click();
  await page.locator('#card-shared-layout').click();
  await page.getByText('2 tasks selected').waitFor();
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await page.goto(url + '/#canvas?task=keyboard');
  await page.reload();
  await page.getByRole('button', { name: 'Remove from agent selection' }).waitFor();
  assert.equal(await marker.count(), 2);
  assert.equal(await page.locator('.sheet #heading').first().innerText(), 'Add keyboard navigation between canvas cards');
  const history = cli('selected-changes');
  assert.deepEqual(history.tasks.map((t: { task: string }) => t.task), ['keyboard', 'shared-layout']);
  assert.equal(history.tasks[1].events[0].seen, true);
  assert.equal(history.tasks[1].events[0].text, 'Review shared-layout');
  await page.getByRole('button', { name: 'Remove from agent selection' }).click();
  await page.getByRole('button', { name: 'Select for agent' }).waitFor();
  assert.equal(cli('selected').task.item.id, 'shared-layout');
  await page.keyboard.press('Escape');
  await page.locator('#card-shared-layout').click();
  const changed = cli('select', 'keyboard', '--revision', String(cli('selected').revision));
  await marker.locator('#card-keyboard').waitFor();
  assert.equal(new URL(page.url()).hash, '#canvas?task=shared-layout');
  cli('deselect', '--revision', String(changed.revision));
  await marker.waitFor({ state: 'detached' });
  await page.locator('.usage summary').click();
  await page.getByText('No usage received.').waitFor();
  await page.keyboard.press('Escape');
  const shift = { modifiers: ['Shift'] as ['Shift'] };
  await page.locator('#card-shared-layout').click(shift);
  await page.locator('#card-keyboard').click(shift);
  await page.getByText('2 tasks selected').waitFor();
  assert.equal(await page.locator('dialog[open]').count(), 0);
  assert.deepEqual(cli('selected').itemIds, ['shared-layout','keyboard']);
  await page.locator('#card-keyboard').click(shift);
  await marker.locator('#card-keyboard').waitFor({ state: 'detached' });
  assert.equal(cli('selected').itemId, 'shared-layout');
  const phone = await browser.newPage({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });
  phone.setDefaultTimeout(6000);
  await phone.goto(url + '/#canvas');
  await phone.getByRole('button', { name: 'Fit to view' }).tap();
  await phone.locator('#card-keyboard').tap();
  await phone.getByRole('dialog').getByRole('button', { name: 'Clear agent selection' }).waitFor();
  await marker.locator('#card-keyboard').waitFor();
  assert.equal(cli('selected').itemId, 'keyboard');
  await phone.keyboard.press('Escape');
  await phone.getByRole('button', { name: 'Select more' }).tap();
  await phone.locator('#card-shared-layout').tap();
  await phone.getByText('2 tasks selected').waitFor();
  await phone.getByRole('button', { name: 'Done', exact: true }).tap();
  await page.getByText('2 tasks selected').waitFor();
  await page.getByRole('button', { name: 'Clear all selected tasks' }).click();
  await marker.first().waitFor({ state: 'detached' });
  await phone.locator('.agent-badge').waitFor({ state: 'detached' });
  assert.equal(cli('selected').itemId, null);
} finally {
  await browser.close();
  server.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
