// Run after build:v2. The space menu and the quick filters, on a desktop and a phone.
// Invented tasks only. SHOTS=DIR also saves screenshots.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, type Locator, type Page } from 'playwright';
import type { Inbox } from '../server/inbox.js';
import { startFixtureServer } from '../server/server.js';
import { panelFixture } from './panel-fixture.js';
import { chooseStates, manage, more } from './smoke-more.js';

const errors: string[] = [];
const browser = await chromium.launch();

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'spaces-smoke-'));
  const garden = panelFixture(dir);
  const { store, op } = garden;
  const space = (spaceId: string, title: string, parentSpaceId: string | null = null) =>
    store.apply({ action: 'create-space', operation: op(), spaceId, title, parentSpaceId });
  const ask = (spaceId: string, id: string, needs?: string) => {
    store.createAndPlace({ action: 'create', operation: op(), id, kind: 'task', title: 'Task ' + id }, spaceId, op());
    if (needs) store.report({ spaceId, itemId: id, revision: 0, agent: 'Claude', stage: 'Waiting', note: 'Two ways are possible.', needs });
  };
  space('home', 'Home');
  space('kitchen', 'Kitchen', 'home');
  space('shelves', 'Shelves for the pots, the pans and everything that has no place yet', 'kitchen');
  space('screws', 'Screws', 'shelves');
  space('sizes', 'Sizes that fit in every wall of the old house', 'screws');
  space('drawer', 'The drawer with Unverwechselbarkeitsbescheinigungen', 'sizes');
  space('travel', 'Travel');
  ask('shelves', 'wood', 'Choose the wood');
  ask('shelves', 'paint', 'Choose the paint');
  ask('travel', 'train', 'Choose a train');
  ask('home', 'lamp');
  return { ...garden, dir, ask };
}

async function shot(page: Page, name: string) {
  if (!process.env.SHOTS) return;
  mkdirSync(process.env.SHOTS, { recursive: true });
  await page.screenshot({ path: join(process.env.SHOTS, name + '.png') });
}

async function run(name: 'desktop' | 'phone', colorScheme: 'light' | 'dark') {
  const { store, inbox: pulls, dir } = fixture();
  const { server, url } = await startFixtureServer(store, resolve(process.env.CANVAS_DIST ?? 'v2/canvas/dist'), 0,
    undefined, undefined, undefined, undefined, undefined, undefined, pulls);
  const phone = name === 'phone';
  const page = await (await browser.newContext({ deviceScaleFactor: 2, colorScheme, hasTouch: phone, isMobile: phone,
    viewport: phone ? { width: 375, height: 740 } : { width: 1440, height: 860 } })).newPage();
  page.setDefaultTimeout(6000);
  page.on('pageerror', error => errors.push(error.message));
  const button = (label: string | RegExp) => page.getByRole('button', { name: label, exact: true });
  const focused = (target: Locator) => target.and(page.locator(':focus')).waitFor();
  const trigger = page.locator('.space-trigger');
  const ready = () => page.locator('.app[aria-busy=false]').waitFor();
  const inbox = async () => (await (await fetch(url + '/api/inbox')).json()) as Inbox;
  const cards = () => page.locator('.card [id^=card-]').evaluateAll(all => all.map(card => card.id.slice(5)).sort());
  const showing = (ids: string[]) => page.waitForFunction(wanted =>
    [...document.querySelectorAll('.card [id^=card-]')].map(card => card.id.slice(5)).sort().join() === wanted, [...ids].sort().join());
  // A phone has the filter in the bar only while it hides tasks.
  const filter = page.locator('.state-trigger');
  const show = page.getByRole('dialog', { name: 'Show', exact: true });
  async function openFilter() {
    if (await filter.count()) await filter.click();
    else await more(page, /^Task state:/);
    await show.waitFor();
  }
  async function pick(label: string) {
    await openFilter();
    await show.getByRole('button', { name: label, exact: true }).click();
    await show.waitFor({ state: 'detached' });
  }
  async function fits(dialog: Locator) {
    const small = await dialog.evaluate((el, touch) => {
      const box = el.getBoundingClientRect();
      const body = el.querySelector('.overlay-body')!;
      if (box.left < 0 || box.right > innerWidth || box.top < 0 || box.bottom > innerHeight || body.scrollWidth > body.clientWidth) return ['the menu'];
      return [...el.querySelectorAll('button, input')].filter(one => {
        const { left, right, height } = one.getBoundingClientRect();
        return left < box.left || right > box.right || (touch && height < 44);
      }).map(one => one.getAttribute('aria-label') ?? one.textContent);
    }, phone);
    assert.deepEqual(small, [], name + ': nothing sticks out and everything is easy to touch');
  }

  await page.goto(url + '/#panel');
  await page.locator('.card').first().waitFor();
  await button(/^Inbox, 4 tasks need you$/).waitFor();
  // Unseen changes stay visible under every filter, so they go first.
  await more(page, 'Mark all as seen in Garden app');
  await page.locator('.undo-notice').getByRole('button', { name: 'Dismiss' }).click();

  // Quick filters. The view of today is none of them.
  const all = await cards();
  const states = new Map(store.view('panel')!.entries.map(e => [e.item.id, e.completion?.stage]));
  assert.equal(states.get('done'), 'Verified');
  await openFilter();
  assert.deepEqual(await show.locator('.overlay-item-label').allInnerTexts(), ['Active', 'Needs me', 'Done', 'Everything', 'Choose states…']);
  assert.equal(await show.locator('[aria-current]').count(), 0);
  assert.equal(await show.getByRole('button', { name: 'Choose states…' }).getAttribute('aria-description'), 'Now All states');
  await fits(show);
  await shot(page, name + '-filter-menu');
  await show.getByRole('button', { name: 'Needs me', exact: true }).click();
  const needed = async () => (await inbox()).needs.filter(row => row.space === 'panel').map(row => row.task);
  assert.deepEqual(await needed(), ['needs']);
  await showing(['needs']);
  await focused(filter);
  assert.equal(await filter.innerText(), 'Needs me');
  await shot(page, name + '-needs-me');

  // It follows the inbox while the page is open, and stays after a reload.
  store.report({ spaceId: 'panel', itemId: 'waits', revision: 0, agent: 'Claude', stage: 'Review', note: 'Built.',
    review: { reviewer: 'operator', check: 'Try it on a phone', evidence: 'All tests pass' } });
  await page.locator('#card-waits').waitFor({ timeout: 9000 });
  assert.deepEqual((await needed()).sort(), await cards());
  await page.reload();
  await showing(['needs', 'waits']);
  await openFilter();
  assert.equal(await show.locator('[aria-current]').innerText(), 'Needs me');
  await focused(show.locator('[aria-current]'));
  await page.keyboard.press('Escape');
  await focused(filter);
  // The choice from before was kept.
  await chooseStates(page);
  const boxes = page.getByRole('group', { name: 'Visible states' });
  assert.deepEqual(await boxes.locator('input:not(:checked)').evaluateAll(all => all.map(one => (one as HTMLInputElement).value)), ['archived', 'abandoned']);
  await page.keyboard.press('Escape');
  await page.locator('.state-overlay').waitFor({ state: 'detached' });
  await focused(filter);
  // A space without a request says so, and has its own filter.
  await page.goto(url + '/#home');
  await page.locator('#card-lamp').waitFor();
  await pick('Needs me');
  await page.getByText('Nothing in this space needs you.').waitFor();
  await pick('Everything');
  await page.locator('#card-lamp').waitFor();
  await page.goto(url + '/#panel');
  await showing(['needs', 'waits']);

  await more(page, /^Mark all as seen in Garden app$/);
  await page.locator('.undo-notice').getByRole('button', { name: 'Dismiss' }).click();
  await pick('Active');
  await showing(all.filter(id => id !== 'done'));
  assert.equal(await filter.innerText(), 'Active');
  await page.reload();
  await showing(all.filter(id => id !== 'done'));
  await pick('Done');
  await showing(['done']);
  await pick('Everything');
  await showing(all);
  await openFilter();
  await button('Choose states…').click();
  await boxes.getByRole('checkbox', { name: 'Verified' }).uncheck();
  await page.keyboard.press('Escape');
  await button(/^Task state: 11 of 12$|^Task state: Except Verified$/).waitFor();
  await showing(all.filter(id => id !== 'done'));

  // The space menu. Its numbers are the rows of the inbox.
  await page.goto(url + '/#shelves');
  await page.locator('#card-wood').waitFor();
  await page.goto(url + '/#panel');
  await page.locator('#card-needs').waitFor();
  assert.equal(await trigger.getAttribute('aria-description'), 'Something needs you in 3 spaces');
  await trigger.locator('.change-dot').waitFor();
  await trigger.click();
  const menu = page.getByRole('dialog', { name: 'Spaces', exact: true });
  const recent = menu.getByRole('group', { name: 'Recent' });
  const tree = menu.getByRole('group', { name: 'All spaces' });
  const long = 'Shelves for the pots, the pans and everything that has no place yet';
  assert.deepEqual(await recent.locator('.overlay-item-label').allInnerTexts(), ['Garden app', long, 'Home']);
  await focused(recent.getByRole('button', { name: 'Garden app' }));
  const expand = (label: string) => tree.getByRole('button', { name: 'Expand ' + label, exact: true });
  assert.equal(await expand('Home').getAttribute('aria-description'), '2 need you in subspaces');
  await fits(menu);
  assert.ok(await menu.locator('.spaces-footer').isVisible());
  await shot(page, name + '-space-menu');
  for (const label of ['Home', 'Kitchen', long, 'Screws', 'Sizes that fit in every wall of the old house']) await expand(label).click();
  await tree.getByRole('button', { name: /^The drawer/ }).waitFor();
  await fits(menu);
  const rows = await inbox();
  const numbers = await tree.locator('.space-option').evaluateAll(all => all.map(row => [row.getAttribute('title')!, Number(row.querySelector('.change-dot')?.textContent ?? 0)] as const));
  for (const [title, number] of numbers) {
    const id = rows.spaces.find(space => title.endsWith(space.title))!.id;
    assert.equal(number, rows.needs.filter(row => row.space === id).length, title);
  }
  assert.equal(numbers.reduce((sum, [, number]) => sum + number, 0), rows.needs.length);
  await menu.getByText(/^Numbers count what needs you, not every update\./).waitFor();
  assert.match((await tree.getByRole('button', { name: long, exact: true }).getAttribute('aria-description'))!, /2 need you/);
  await shot(page, name + '-space-menu-open');

  // News changes a number and leaves focus where it is.
  const here = recent.getByRole('button', { name: 'Home', exact: true });
  await here.focus();
  store.report({ spaceId: 'home', itemId: 'lamp', revision: 0, agent: 'Claude', stage: 'Waiting', note: 'Two lamps fit.', needs: 'Choose a lamp' });
  await here.locator('.change-dot').getByText('1').waitFor({ timeout: 9000 });
  await focused(here);

  // Type a part of the name and press Enter.
  const search = menu.getByRole('searchbox', { name: 'Go to space' });
  await search.fill('trav');
  await menu.getByRole('group', { name: 'Matching spaces' }).getByRole('button', { name: 'Travel' }).waitFor();
  assert.equal(await recent.count(), 0);
  await search.press('Enter');
  await button('Space: Travel').waitFor();
  await page.locator('#card-train').waitFor();
  await ready();
  await trigger.click();
  assert.equal(await recent.locator('.space-option').first().innerText().then(text => text.split('\n')[0]), 'Travel');

  // Everything rarely used is behind Manage.
  await button('Manage').click();
  const managing = page.getByRole('dialog', { name: 'Manage spaces' });
  assert.deepEqual(await managing.locator('.overlay-item-label').allInnerTexts(), ['Space settings', 'New subspace', 'Removed spaces']);
  await fits(managing);
  await shot(page, name + '-manage');
  await page.keyboard.press('Escape');
  await focused(trigger);
  await trigger.click();
  await manage(page, 'Space settings');
  await page.locator('.space-settings').getByRole('heading', { name: 'Space settings' }).waitFor();
  await button('Remove space…').waitFor();
  await page.locator('.space-settings').getByRole('button', { name: 'Close' }).click();

  // The dot goes when nothing needs the operator anywhere.
  for (const row of (await inbox()).needs) {
    const { updates } = store.view(row.space)!.entries.find(e => e.item.id === row.task)!;
    store.report({ spaceId: row.space, itemId: row.task, revision: updates![0].revision, agent: 'Claude', stage: 'Working', note: 'Going on.' });
  }
  await trigger.locator('.change-dot').waitFor({ state: 'detached', timeout: 9000 });
  assert.equal(await trigger.getAttribute('aria-description'), null);
  await page.context().close();
  server.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
}

try {
  await Promise.all([run('desktop', 'dark'), run('phone', 'light')]);
  assert.deepEqual(errors, []);
  console.log('Spaces smoke passed');
} finally {
  await browser.close();
}
