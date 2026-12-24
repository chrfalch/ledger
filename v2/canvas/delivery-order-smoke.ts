// Disposable browser rehearsal. No forge, registry requests or host writes.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { chromium } from 'playwright';
import { PlanningStore } from '../core/planning.js';
import { startFixtureServer } from '../server/server.js';

const store = PlanningStore.memory();
const spaceId = 'canvas';
store.apply({ action:'create-space', spaceId, operation:'space', title:'Delivery' });
for (const id of ['release', 'check']) {
  store.createAndPlace({ action:'create', id, kind:'task', title:id, operation:id }, spaceId, 'place-' + id);
}
const scope = {spaceId, taskId:'release', revision:0, kind:'delivery'} as const;
store.applyPrRequirement({...scope, action:'link-pr', operation:'pr', base:'main',
  pr:{forge:'github.com', repoId:'1', repo:'sample/cli', number:124}});
store.applyPrRequirement({...scope, taskId:'check', action:'link-pr', operation:'shared-pr', base:'main',
  pr:{forge:'github.com', repoId:'1', repo:'sample/cli', number:124}});
store.applyNpmRequirement({...scope, action:'link-npm', operation:'npm', name:'@sample/cli', version:'0.27.1'});

const {server, url} = await startFixtureServer(store, resolve(process.env.CANVAS_DIST ?? 'v2/canvas/dist'), 0);
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport:{width:1280, height:860} });
  page.setDefaultTimeout(5000);
  const errors:string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(url + '/#canvas?task=release');
  const rules = page.locator('.sheet.rules');
  const open = () => page.locator('#open-rules').click();
  const pick = (name:string | RegExp) => rules.getByRole('option', { name }).first().click();
  const word = (name:string | RegExp) => rules.locator('.rule-word').filter({ hasText:name }).click();
  const said = (text:string) => page.locator('#open-rules').filter({ hasText:text }).waitFor();
  const back = () => rules.getByRole('button', { name:'Back to release' }).click();
  const direct = page.locator('.react-flow__edge[aria-label="release requires merge on sample/cli#124"]');
  const publication = page.locator('.react-flow__edge[aria-label="release requires publication of @sample/cli@0.27.1"]');
  await direct.waitFor({state:'attached'});
  await open();
  await rules.getByRole('button', { name:'Add rule' }).click();
  await pick(/Publish @sample\/cli@0\.27\.1 after/);
  await pick(/#124 is merged/);
  await word('+ and after');
  await pick(/“check” is done/);
  await word('not decided');
  await pick(/after asking me/);
  await rules.getByText('Waiting for sample/cli#124 (merge)').waitFor();
  await back();
  await said('Publish @sample/cli@0.27.1 after #124 is merged and check is done. An agent, after asking me, does it.');
  assert.deepEqual(store.view(spaceId)!.entries.find(e => e.item.id === 'release')!.deliverySteps!.find(step => step.source.type === 'npm')!.prerequisites.length, 2);
  const edges = page.locator('.delivery-order-edge');
  await edges.nth(1).waitFor({state:'attached'});
  assert.equal(await edges.locator('path[marker-end]').count(), 2);
  assert.ok((await edges.evaluateAll(els => els.map(e => e.getAttribute('aria-label'))))
    .includes('@sample/cli@0.27.1 waits for sample/cli#124'));
  assert.equal(await direct.count(), 0);
  assert.equal(await publication.count(), 0);
  await page.locator('.npm-node').getByText('Requires publication').waitFor();
  assert.equal(await page.locator('.react-flow__edge[aria-label="check requires merge on sample/cli#124"]').count(), 1);
  assert.equal(store.readPrRequirements(spaceId, 'release').links[0].condition, 'merge');
  await page.setViewportSize({width:390,height:840});
  await page.reload();
  await open();
  assert.ok(await rules.evaluate(el => el.scrollWidth <= el.clientWidth));
  await rules.getByRole('button', { name:/^Remove rule · Publish/ }).click();
  await rules.getByText('This task has no rules yet.').waitFor();
  await back();
  await said('No rules.');
  await edges.first().waitFor({state:'detached'});
  await direct.waitFor({state:'attached'});
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  server.close();
  store.close();
}
