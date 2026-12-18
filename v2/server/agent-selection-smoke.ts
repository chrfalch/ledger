// Run after build:v2. One real HTTP canvas and one independent planning CLI.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { openFixture } from './fixture.js';
import { startFixtureServer } from './server.js';

const dir = mkdtempSync(join(tmpdir(), 'selection-roundtrip-'));
const store = openFixture(dir);
const { server, url } = await startFixtureServer(store, 'v2/canvas/dist');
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
  const changed = cli('select', 'keyboard', '--revision', String(selected.revision));
  await marker.locator('#card-keyboard').waitFor();
  assert.equal(new URL(page.url()).hash, '#canvas?task=shared-layout');
  cli('deselect', '--revision', String(changed.revision));
  await marker.waitFor({ state: 'detached' });
  await page.locator('.usage summary').click();
  await page.getByText('No usage received.').waitFor();
} finally {
  await browser.close();
  server.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
