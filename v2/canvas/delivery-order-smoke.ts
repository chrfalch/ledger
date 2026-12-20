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
store.applyNpmRequirement({...scope, action:'link-npm', operation:'npm', name:'@sample/cli', version:'0.27.1'});

const {server, url} = await startFixtureServer(store, resolve(process.env.CANVAS_DIST ?? 'v2/canvas/dist'), 0);
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport:{width:1280, height:860} });
  page.setDefaultTimeout(5000);
  const errors:string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(url + '/#canvas?task=release');
  const order = page.locator('.delivery-order');
  const button = (name:string) => order.getByRole('button', { name, exact:true });
  await button('+ Set prerequisites or owner').click();
  const select = order.getByLabel('Waits for');
  await select.selectOption({label:'sample/cli#124 · merge'});
  await select.selectOption({label:'check'});
  await order.getByLabel('Owner').selectOption('agent-with-approval');
  await button('Save delivery order').click();
  await order.getByText(/Agent with approval ·/).waitFor();
  const edges = page.locator('.delivery-order-edge');
  await edges.nth(1).waitFor({state:'attached'});
  assert.equal(await edges.locator('path[marker-end]').count(), 2);
  assert.ok((await edges.evaluateAll(els => els.map(e => e.getAttribute('aria-label'))))
    .includes('@sample/cli@0.27.1 waits for sample/cli#124'));
  await page.setViewportSize({width:390,height:840});
  await page.reload();
  await button('Edit order for @sample/cli@0.27.1').click();
  assert.ok(await order.evaluate(el => el.scrollWidth <= el.clientWidth));
  await button('Remove prerequisite check').click();
  await button('Remove prerequisite sample/cli#124 · merge').click();
  await order.getByLabel('Owner').selectOption('');
  await button('Save delivery order').click();
  await button('+ Set prerequisites or owner').waitFor();
  await edges.first().waitFor({state:'detached'});
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  server.close();
  store.close();
}
