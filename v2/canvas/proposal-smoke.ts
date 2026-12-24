import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { canvasNumber } from './smoke-more.js';
import { openFixture } from '../server/fixture.js';
import { startFixtureServer } from '../server/server.js';

const { run } = await import(new URL('../everywhere/client.mjs', import.meta.url).href);
const dir = mkdtempSync(join(tmpdir(), 'proposal-'));
const store = openFixture(dir);
const { server, url } = await startFixtureServer(store, process.env.CANVAS_DIST ?? 'v2/canvas/dist');
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(5000);
  await page.goto(url + '/#canvas?task=keyboard');
  /** The open task covers the bar, so it closes the task and opens it again. */
  async function numberOf(tab: typeof page) {
    const task = tab.locator('dialog.details-sheet');
    await task.waitFor();
    await tab.keyboard.press('Escape');
    await task.waitFor({ state: 'detached' });
    const number = await canvasNumber(tab);
    // A click would also select it for the agent.
    await tab.goto(url + '/#canvas?task=keyboard');
    await task.waitFor();
    return number;
  }
  const address = await numberOf(page);
  assert.match(address, /^\d{3}$/);
  const command = (...args: string[]) => run(url, 'canvas', ['--canvas', address, ...args]);
  function openRelease(target: string) {
    const { number, identity, spaceId } = store.canvases.read(Number(target));
    store.canvases.send(number, { identity, spaceId, action: 'open', target: 'release' });
  }
  const propose = () => command('propose', 'child', 'keyboard', 'Test navigation');
  await assert.rejects(propose, /selected task/);
  await page.getByRole('button', { name: 'More task actions' }).click();
  await page.getByText('Select for agent', { exact: true }).click();
  await page.getByText('Clear agent selection', { exact: true }).waitFor();
  const before = store.view('canvas');
  const proposal = await propose();

  // window.open copies sessionStorage. A live tab must keep its own address.
  const popup = page.waitForEvent('popup');
  await page.evaluate(() => { window.open(location.href); });
  const duplicate = await popup;
  duplicate.setDefaultTimeout(5000);
  const other = await numberOf(duplicate);
  assert.notEqual(other, address);
  await duplicate.getByRole('button', { name: 'More task actions' }).click();
  await duplicate.getByText('Select for agent', { exact: true }).waitFor();
  await duplicate.keyboard.press('Escape');
  openRelease(other);
  await duplicate.waitForURL(url + '/#release');
  assert.equal(page.url(), url + '/#canvas?task=keyboard');
  assert.deepEqual(store.canvases.read(Number(address)).itemIds, ['keyboard']);
  await duplicate.close();
  await page.reload();
  assert.equal(await numberOf(page), address);
  await page.locator('[data-details=run] > summary').click();
  await page.getByText('Review agent proposal').click();
  const input = page.getByLabel('Paste proposal JSON');
  await input.fill(JSON.stringify({ ...proposal, canvasNumber: Number(other) }));
  await page.getByText(/belongs to another canvas/).waitFor();
  await input.fill(JSON.stringify({ ...proposal, canvasIdentity: crypto.randomUUID() }));
  await page.getByText(/belongs to another canvas/).waitFor();
  await input.fill(JSON.stringify(proposal));
  await page.getByText('Add child task', { exact: true }).waitFor();
  await page.getByText('Cancel proposal').click();
  assert.equal(await input.inputValue(), '');
  assert.deepEqual(store.view('canvas'), before);
  await input.fill(JSON.stringify({ ...proposal, itemRevision: 500 }));
  await page.getByText(/Request a new proposal/).waitFor();
  await input.fill(JSON.stringify(proposal));
  openRelease(address);
  await page.waitForResponse(async r => r.url() === url + '/api/canvases' && !!(await r.json()).cue);
  assert.equal(await input.inputValue(), JSON.stringify(proposal));
  assert.equal(page.url(), url + '/#canvas?task=keyboard');
  await page.getByText('Apply proposal').click();
  await page.getByText('Proposal applied.').waitFor();
  assert.equal(store.get('child-' + proposal.operation)?.parentId, 'keyboard');
} finally {
  await browser.close();
  server.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
