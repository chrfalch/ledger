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
  page.on('response', response => {
    if (response.status() >= 400) errors.push(response.status() + ' ' + response.url());
  });
  const directory = await mkdtemp(join(tmpdir(), 'ledger-canvas-smoke-'));
  const card = page.locator('[data-id="shared-layout"]');
  const title = 'Review shared canvas placement';
  const rowTitle = 'Test on a smaller screen';
  const child = page.locator('.card strong').filter({ hasText: rowTitle });
  const edge = page.locator('.react-flow__edge-path');
  const button = (name: string) => page.getByRole('button', { name, exact: true });

  async function run(check: () => Promise<void>) {
    const store = openFixture(directory);
    try {
      const { server, url } = await startFixtureServer(store, 'v2/canvas/dist');
      try {
        await page.goto(url);
        await check();
      } finally {
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    } finally {
      store.close();
    }
  }

  try {
    await run(async () => {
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
      await card.getByTitle('Promote to child task').click();
      await child.waitFor();
      await edge.waitFor({ state: 'attached' });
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
      await button('Close').click();
      await button('v2 release planning').click();
      await card.getByTitle('Remove bookmark').waitFor();
      await card.getByTitle('Fold', { exact: true }).waitFor();
      assert.equal(await child.count(), 0);
      assert.equal(await edge.count(), 0);
      assert.equal(await card.getByText(title).count(), 1);
      assert.equal(await page.getByText('Check persistence', { exact: true }).count(), 0);
    });
    assert.deepEqual(errors, []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
} finally {
  await browser.close();
}
