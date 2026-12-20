// After build:v2. All edits are against an in-memory board.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { PlanningStore } from '../core/planning.js';
import { startFixtureServer } from '../server/server.js';

const base = 'https://github.com/chrfalch/ledger/blob/main/llp/';
const inherited = base + '0012-agent-owned-execution.decision.md#one-handoff';
const plan = base + '0011-ledger-v2-implementation.plan.md';
const link = 'https://example.org/other';
const store = PlanningStore.memory();
store.apply({ action: 'create-space', operation: 'space', spaceId: 's', title: 'Space' });
store.createAndPlace({ action: 'create', operation: 'root', id: 'root', kind: 'task', title: 'Release' }, 's', 'place');
store.apply({ action: 'create-row', operation: 'row', parentId: 'root', rowId: 'child', revision: 0, title: 'Publish package' });
store.promoteAndPlace({ action: 'promote-row', operation: 'promote', parentId: 'root',
  rowId: 'child', revision: 1, childId: 'child' }, 's', 'place-child');
store.apply({ action: 'create-row', operation: 'check', parentId: 'child', rowId: 'check', revision: 0, title: 'Check registry' });
const description = { goal: 'Verify publication', context: '', acceptanceCriteria: '', repository: 'org/tool' };
store.apply({ action: 'set-description', operation: 'parent', id: 'root', revision: 1,
  description: { ...description, links: [inherited, base + '0015-npm-releases.plan.md'] } });
store.apply({ action: 'set-description', operation: 'local', id: 'child', revision: 1,
  description: { ...description, links: [link, plan] } });
const { server, url } = await startFixtureServer(store, process.argv[2] ?? 'v2/canvas/dist', 0);
const browser = await chromium.launch();
try {
  for (const width of [390, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 850 }, reducedMotion: 'reduce' });
    page.setDefaultTimeout(5000);
    await page.goto(url + '/#s');
    const card = page.locator('.card:has(> #card-child)');
    const chips = card.locator('.card-llps');
    await chips.waitFor();
    assert.equal(await card.locator('button a.llp-link').count(), 0);
    assert.equal(await chips.locator('a').count(), 2);
    assert.equal(await chips.locator('a').first().getAttribute('href'), width === 390 ? plan : plan + '#a--everyday-ledger');
    assert.ok(await chips.evaluate(el => el.scrollWidth <= el.clientWidth &&
      el.getBoundingClientRect().bottom <= el.parentElement!.querySelector('.subtasks')!.getBoundingClientRect().top + 1));
    await chips.getByRole('button').click();
    const sheet = page.locator('.details-sheet');
    await sheet.waitFor();
    const refs = sheet.locator('.llp-references');
    await refs.waitFor();
    assert.equal(await refs.locator('a').count(), 3);
    assert.equal(await refs.locator('button.llp-source').first().textContent(), 'Inherited from Release');
    assert.equal(await refs.getByRole('link', { name: /one handoff/ }).getAttribute('href'), inherited);
    assert.equal(await sheet.locator('a[href^="' + plan + '"]').count(), 1);
    assert.ok(await sheet.locator('.sheet-body').evaluate(el => el.scrollWidth <= el.clientWidth));
    await refs.getByRole('button', { name: /Edit LLP 0011/ }).click();
    const editor = refs.locator('.description-edit');
    const replacement = width === 390 ? plan + '#a--everyday-ledger' : plan;
    await editor.locator('input').fill(replacement);
    await editor.getByRole('button', { name: 'Save' }).click();
    await refs.locator('a[href="' + replacement + '"]').waitFor();
    assert.deepEqual(store.get('child')?.description?.links, [link, replacement]);
    await refs.locator('button.llp-source').first().click();
    await sheet.getByRole('heading', { name: 'Release', exact: true }).waitFor();
    await page.close();
  }
} finally {
  await browser.close();
  server.close();
  store.close();
}
