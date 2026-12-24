// Exercise the production chooser and write routes against an isolated space directory.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { PlanningStore } from '../core/planning.js';
import { startFixtureServer } from '../server/server.js';
import { manage } from './smoke-more.js';

const store = PlanningStore.memory();
function create(spaceId: string, title: string, parentSpaceId?: string) {
  store.apply({
    action: 'create-space',
    spaceId,
    operation: spaceId,
    title,
    parentSpaceId: parentSpaceId ?? null,
  });
}
create('expo', 'Expo');
create('rn', 'React Native');
create('sdk', 'SDK duty', 'expo');
create('abi', 'ABI', 'rn');
create('triage', 'Triage', 'sdk');
store.createAndPlace(
  { action: 'create', id: 'ticket', title: 'Audio', kind: 'task', operation: 'audio' },
  'expo',
  'place',
);
const { server, url } = await startFixtureServer(store, process.env.CANVAS_DIST ?? 'v2/canvas/dist');
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(4000);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.route('**/api/changes', (route) =>
    route.fulfill({
      json: {
        spaces: [{ space: 'triage', items: [{ task: 'work' }] }],
        details: [],
      },
    }),
  );
  // The tree. Recent above it can list the same space.
  const all = page.getByRole('group', { name: /^(All|Matching) spaces$/ });
  const row = (name: string) => all.getByRole('button', { name, exact: true });
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const trigger = page.locator('.space-trigger');
  const parent = page.getByRole('button', { name: /Change the space it is inside/ });
  const inside = page.getByRole('listbox', { name: 'Inside' }).getByRole('option');
  const move = async (name: string) => { await parent.click(); await inside.filter({ hasText: name }).click(); };
  const search = page.getByRole('searchbox', { name: 'Go to space' });
  await page.goto(url + '/#rn');
  await trigger.click();
  await button('Expand Expo').locator('.unseen-dot').waitFor();
  assert.equal(await button('Expand Expo').getAttribute('aria-description'), 'Unseen changes in subspaces');
  await row('Expo').focus();
  await page.keyboard.press('ArrowRight');
  await button('Collapse Expo').waitFor();
  await page.keyboard.press('ArrowRight');
  assert.equal(await page.locator(':focus .overlay-item-label').innerText(), 'SDK duty');
  await page.keyboard.press('ArrowLeft');
  assert.equal(await page.locator(':focus .overlay-item-label').innerText(), 'Expo');
  assert.equal(new URL(page.url()).hash, '#rn');
  await search.fill('expo triage');
  await row('Expo › SDK duty › Triage').click();
  await button('Space: Triage').waitFor();
  await page.reload();
  await trigger.click();
  await button('Collapse SDK duty').waitFor();
  assert.equal(await all.locator('.space-option[aria-current=true] .unseen-dot').count(), 1);
  await row('SDK duty').click();
  await button('Space: SDK duty').waitFor();
  await page.setViewportSize({ width: 360, height: 740 });
  await trigger.click();
  await manage(page, 'Space settings');
  await button('Remove space…').click();
  await page.getByRole('alert').filter({ hasText: 'child spaces' }).waitFor();
  assert.ok(await button('Remove space').isDisabled());
  await button('Cancel').click();
  assert.match(await parent.innerText(), /^Expo/);
  await parent.click();
  assert.deepEqual(await inside.locator('strong').allInnerTexts(), ['Top level', 'Expo', 'React Native', 'React Native › ABI']);
  await inside.filter({ hasText: 'React Native' }).first().click();
  await page.locator('.space-trigger[title="React Native › SDK duty"]').waitFor();
  assert.equal(new URL(page.url()).hash, '#sdk');
  assert.equal(store.view('triage')!.space.parentSpaceId, 'sdk');
  await button('Close').click();
  await trigger.click();
  await manage(page, 'New subspace');
  assert.match(await parent.innerText(), /^React Native › SDK duty/);
  await page.getByLabel('Space name').fill('Next week');
  await button('Create space').click();
  await button('Space: Next week').waitFor();
  const id = store.listSpaces().find((row) => row.title === 'Next week')!.id;
  assert.equal(store.view(id)?.space.parentSpaceId, 'sdk');
  await trigger.click();
  assert.ok(
    await page.locator('.spaces-overlay .overlay-body').evaluate((el) => el.scrollWidth <= el.clientWidth),
  );
  await manage(page, 'Space settings');
  await move('Top level');
  await page.locator('.space-trigger[title="Next week"]').waitFor();
  assert.equal(store.view(id)?.space.parentSpaceId, undefined);
  await page.goto(url + '/#expo?task=ticket');
  await page.reload();
  await button('Add a space').click();
  await page.getByRole('option', { name: 'React Native › SDK duty › Triage' }).click();
  await button('Stop showing it in · React Native › SDK duty › Triage').waitFor();
  assert.equal(store.view('triage')?.entries.length, 1);
  assert.equal(store.view('sdk')?.entries.length, 0);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  server.close();
  store.close();
}
