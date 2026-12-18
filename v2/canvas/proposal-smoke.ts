import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { openFixture } from '../server/fixture.js';
import { startFixtureServer } from '../server/server.js';

const { run } = await import(new URL('../everywhere/client.mjs', import.meta.url).href);
const dir = mkdtempSync(join(tmpdir(), 'proposal-'));
const store = openFixture(dir);
const { server, url } = await startFixtureServer(store, 'v2/canvas/dist');
const browser = await chromium.launch();
try {
  const propose = () => run(url, 'canvas', ['propose', 'child', 'keyboard', 'Test navigation']);
  await assert.rejects(propose, /selected task/);
  store.agentSelections('canvas', { revision: 0, itemIds: ['keyboard'] });
  const before = store.view('canvas');
  const proposal = await propose();
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(5000);
  await page.goto(url + '/#canvas?task=keyboard');
  await page.getByText('Review agent proposal').click();
  const input = page.getByLabel('Paste proposal JSON');
  await input.fill(JSON.stringify(proposal));
  await page.getByText('Add child task', { exact: true }).waitFor();
  await page.getByText('Cancel proposal').click();
  assert.equal(await input.inputValue(), '');
  assert.deepEqual(store.view('canvas'), before);
  await input.fill(JSON.stringify({ ...proposal, itemRevision: 500 }));
  await page.getByText(/Request a new proposal/).waitFor();
  await input.fill(JSON.stringify(proposal));
  await page.getByText('Apply proposal').click();
  await page.getByText('Proposal applied.').waitFor();
  assert.equal(store.get('child-' + proposal.operation)?.parentId, 'keyboard');
} finally {
  await browser.close();
  server.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
