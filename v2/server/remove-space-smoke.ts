import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { PlanningStore } from '../core/planning.js';
import { startFixtureServer } from './server.js';
import { manage } from '../canvas/smoke-more.js';

const store = PlanningStore.memory();
store.apply({ action: 'create-space', operation: 'new', spaceId: 'a', title: 'Workshop' });
store.createAndPlace({ action: 'create', operation: 'create', id: 'sample', kind: 'task', title: 'Only here' }, 'a', 'place');
const browser = await chromium.launch();
const { server, url } = await startFixtureServer(store, 'v2/canvas/dist');
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(4000);
  page.on('pageerror', err => { throw err; });
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await page.goto(url);
  await button('Space: Workshop').click();
  await manage(page, 'Space settings');
  await button('Remove space…').click();
  await page.getByText(/1 item in this space/).waitFor();
  await button('Cancel').click();
  await button('Remove space…').click();
  await button('Remove space').click();
  await button('Space: None').waitFor();
  assert.equal(new URL(page.url()).hash, '');
  await page.reload();
  await button('Space: None').click();
  await manage(page, 'Removed spaces');
  await button('Restore Workshop').click();
  await page.locator('[data-id="sample"]').waitFor();
  await page.setViewportSize({ width: 1280, height: 800 });
  store.apply({ action: 'create-space', operation: 'next', spaceId: 'b', title: 'Other' });
  await button('Space: Workshop').click();
  await manage(page, 'Space settings');
  await button('Remove space…').click();
  await button('Remove space').click();
  await button('Space: Other').waitFor();
  assert.equal(store.get('sample')?.title, 'Only here');
} finally {
  await browser.close();
  server.close();
  store.close();
}
