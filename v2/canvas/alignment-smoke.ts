// Run against a canvas build. This only opens an in-memory fixture.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { PlanningStore } from '../core/planning.js';
import { startFixtureServer } from '../server/server.js';

const store = PlanningStore.memory();
const spaceId = 'demo';
store.apply({ action: 'create-space', operation: 's', spaceId, title: 'Card alignment' });
for (const [id, title] of Object.entries({ short: 'Prebuild packages', long: 'Resolve duplicate package manager warnings' })) {
  store.createAndPlace({ action: 'create', operation: id, id, kind: 'task', title }, spaceId, 'place-' + id);
  store.report({ spaceId, itemId: id, revision: 0, stage: 'Working', agent: 'Ledger',
    note: 'Check native dependency resolution for both debug and release builds on two devices.' });
}
const { server, url } = await startFixtureServer(store, process.argv[2] ?? 'v2/canvas/dist', 0);
const browser = await chromium.launch();
try {
  for (const width of [1280, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 850 }, reducedMotion: 'reduce' });
    page.setDefaultTimeout(5000);
    await page.goto(url + '/#demo');
    await page.locator('.canvas-number[data-number]').waitFor();
    const card = page.locator('#card-long');
    await card.waitFor();
    const metrics = (id: string) => page.locator('#card-' + id).evaluate(button => {
      const offsets = ['.report', 'strong', '.flow-summary'].map(selector =>
        button.querySelector<HTMLElement>(selector)!.offsetTop);
      return [...offsets, (button as HTMLElement).offsetHeight];
    });
    const before = await metrics('long');
    await card.hover();
    assert.deepEqual(await metrics('long'), before, 'pointer entry must not move text');
    assert.deepEqual((await metrics('short')).slice(0, 2), before.slice(0, 2), 'align short and wrapped titles');
    await card.click();
    await page.locator('[data-agent-selected] #card-long').waitFor();
    assert.deepEqual(await metrics('long'), before, 'opening the details sheet must preserve alignment');
    await page.close();
  }
} finally {
  await browser.close();
  server.close();
  store.close();
}
