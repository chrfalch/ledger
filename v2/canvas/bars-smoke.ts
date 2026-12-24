// Run after build:v2. The top bar at every width and the bottom bar of a phone.
// Invented tasks only. SHOTS=DIR also saves screenshots.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, type Locator, type Page } from 'playwright';
import { startFixtureServer } from '../server/server.js';
import { panelFixture } from './panel-fixture.js';
import { chooseStates } from './smoke-more.js';

const dir = mkdtempSync(join(tmpdir(), 'bars-smoke-'));
const garden = panelFixture(dir);
const { store, op } = garden;
const long = 'Plan the vegetable beds, the greenhouse and the orchard for next year';
store.apply({ action: 'create-space', operation: op(), spaceId: 'long', title: long });
// Enough requests to scroll the inbox.
for (let i = 1; i <= 14; i++) {
  store.createAndPlace({ action: 'create', operation: op(), id: 'bed-' + i, kind: 'task', title: 'Plan bed ' + i }, 'long', op());
  store.report({ spaceId: 'long', itemId: 'bed-' + i, revision: 0, agent: 'Claude', stage: 'Waiting', note: 'Two plans are ready.', needs: 'Choose a plan for bed ' + i });
}
const place = store.getPlacement('panel', 'design')!;
store.apply({ action: 'update-placement', operation: op(), spaceId: 'panel', itemId: 'design', revision: place.revision, folded: false, bookmarked: true, position: null });
store.apply({ action: 'create-row', operation: op(), parentId: 'design', rowId: 'sketch', revision: 0, title: 'Sketch the day view' });

const { server, url } = await startFixtureServer(store, resolve(process.env.CANVAS_DIST ?? 'v2/canvas/dist'), 0,
  undefined, undefined, undefined, undefined, undefined, undefined, garden.inbox);
const browser = await chromium.launch();
const errors: string[] = [];
async function shot(page: Page, name: string) {
  if (!process.env.SHOTS) return;
  mkdirSync(process.env.SHOTS, { recursive: true });
  await page.screenshot({ path: join(process.env.SHOTS, name + '.png') });
}

async function open(options: Parameters<typeof browser.newContext>[0], at = 'panel') {
  const page = await (await browser.newContext({ deviceScaleFactor: 2, ...options })).newPage();
  page.setDefaultTimeout(6000);
  // tsx names the functions that run in the page with this.
  await page.addInitScript('globalThis.__name = value => value');
  page.on('pageerror', error => errors.push(error.message));
  const button = (name: string | RegExp) => page.getByRole('button', { name, exact: true });
  const moreOptions = button('More options');
  const menu = page.locator('.overflow-overlay');
  const parts = { page, button, options: moreOptions, menu, bar: page.getByRole('navigation', { name: 'Views' }),
    inbox: page.getByRole('complementary', { name: 'Inbox' }), activity: page.getByRole('complementary', { name: 'Activity' }),
    machines: page.getByRole('complementary', { name: 'Machines' }),
    focused: (target: Locator) => target.and(page.locator(':focus')).waitFor() };
  await page.goto(url + '/#' + at);
  await page.locator('.app[aria-busy=false] .card').first().waitFor();
  await page.locator('.canvas-number[data-number]').or(page.locator('.phone-bar')).first().waitFor();
  await button(/^Inbox, 15 tasks need you$/).waitFor();
  return parts;
}

/** Everything in the bar fits, nothing overlaps, and only a long space name is cut. */
async function tidy(page: Page, where: string) {
  const { phone, found, title, wide } = await page.evaluate(() => {
    const visible = (el: Element) => el.checkVisibility() && el.getBoundingClientRect().width > 0;
    const bars = [...document.querySelectorAll('.topbar, .phone-bar')];
    const found: string[] = [];
    for (const bar of bars) {
      const box = bar.getBoundingClientRect();
      if (bar.scrollWidth > bar.clientWidth || box.left < 0 || box.right > innerWidth) found.push('bar too wide');
      const items = [...bar.querySelectorAll('button, .canvas-number')].filter(visible);
      items.forEach((item, i) => {
        const a = item.getBoundingClientRect();
        const name = item.getAttribute('aria-label') ?? item.textContent;
        if (a.left < box.left || a.right > box.right || a.top < box.top - 1 || a.bottom > box.bottom + 1) found.push(name + ' sticks out');
        for (const other of items.slice(i + 1)) {
          const b = other.getBoundingClientRect();
          if (a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom) found.push(name + ' overlaps ' + (other.getAttribute('aria-label') ?? other.textContent));
        }
        for (const text of item.querySelectorAll<HTMLElement>('span:not(.space-title, .filter-dot, .change-dot), kbd'))
          if (visible(text) && (text.scrollWidth > text.clientWidth + 1 || text.getBoundingClientRect().right > a.right)) found.push(text.textContent + ' is cut off');
      });
    }
    const title = document.querySelector<HTMLElement>('.space-title')!;
    return { found, phone: !!document.querySelector('.phone-bar'), wide: document.documentElement.scrollWidth > innerWidth,
      title: { cut: title.scrollWidth > title.clientWidth, width: title.clientWidth, short: title.textContent!.length < 20 } };
  });
  assert.deepEqual(found, [], where);
  assert.equal(wide, false, where);
  assert.ok(title.short ? !title.cut : title.width > 80, `${where}: the space name has ${title.width}px`);
  return phone;
}

async function setWidth(page: Page, width: number, height = 860) {
  await page.setViewportSize({ width, height });
  await page.locator('.phone-bar').waitFor({ state: width <= 680 ? 'visible' : 'detached' });
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
}

async function widths(at: string) {
  const { page, button } = await open({ viewport: { width: 1440, height: 860 }, colorScheme: 'dark' }, at);
  for (const filtered of [false, true]) {
    if (filtered) {
      await setWidth(page, 1440);
      await chooseStates(page);
      await page.getByRole('checkbox', { name: 'Verified' }).uncheck();
      await page.keyboard.press('Escape');
      await button('Task state: Except Verified').waitFor();
    }
    for (const width of [1440, 1100, 1041, 1040, 901, 900, 820, 700, 681, 680, 390, 375, 320]) {
      await setWidth(page, width);
      assert.equal(await tidy(page, `${at} at ${width}px${filtered ? ', filtered' : ''}`), width <= 680);
      if ([1440, 900, 700, 390].includes(width)) await shot(page, `${at}-${width}${filtered ? '-filtered' : ''}`);
    }
  }
  await page.context().close();
}

/** A docked task leaves the whole bar in use. */
async function docked() {
  const { page } = await open({ viewport: { width: 1440, height: 860 } }, 'long?task=bed-1');
  await page.locator('.app[data-docked]').waitFor();
  for (const width of [1440, 1100]) {
    await setWidth(page, width);
    await tidy(page, `docked at ${width}px`);
    const [bar, sheet] = await Promise.all([page.locator('.topbar').boundingBox(), page.locator('.details-sheet').boundingBox()]);
    assert.ok(bar!.y + bar!.height <= sheet!.y + 1 && bar!.width === width);
    await shot(page, 'docked-' + width);
  }
  await page.context().close();
}

/** The buttons and the styles change in the same frame, and an open search stays. */
async function resize() {
  const { page, button } = await open({ viewport: { width: 760, height: 800 } });
  await button('Search or do anything').click();
  const query = page.getByRole('combobox', { name: 'Search or do anything' });
  await query.fill('frost');
  await page.evaluate(() => {
    const frames: boolean[] = [];
    Object.assign(window, { frames_: frames });
    const media = matchMedia('(max-width: 680px)');
    const look = () => { frames.push(media.matches === !!document.querySelector('.phone-bar')); requestAnimationFrame(look); };
    requestAnimationFrame(look);
  });
  for (const width of [390, 760, 390]) await setWidth(page, width);
  assert.equal(await query.inputValue(), 'frost');
  const frames = await page.evaluate(() => (window as unknown as { frames_: boolean[] }).frames_);
  assert.ok(frames.length > 5 && frames.every(Boolean), 'A frame had the styles of one width and the buttons of another');
  await page.context().close();
}

async function desktop() {
  const { page, button, options, menu, bar, inbox, activity, machines, focused } = await open({ viewport: { width: 1440, height: 860 }, colorScheme: 'light' });
  assert.equal(await bar.count(), 0);
  // The controls in their order, and nothing else.
  assert.deepEqual(await page.locator('.topbar').locator('button, .canvas-number').evaluateAll(all => all.map(el => el.getAttribute('aria-label')!.replace(/\d+/, 'N'))),
    ['Space: Garden app', 'Canvas N', 'Task state: All states', 'Search or do anything', 'Inbox, N tasks need you', 'Activity', 'Machines', 'Add item', 'More options']);
  assert.ok((await button('Search or do anything').boundingBox())!.width >= 320);

  for (const [name, panel] of [[/^Inbox/, inbox], ['Activity', activity], ['Machines', machines]] as const) {
    const toggle = button(name);
    await toggle.press('Enter');
    await panel.waitFor();
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
    await page.keyboard.press('Escape');
    await panel.waitFor({ state: 'detached' });
    await focused(toggle);
  }
  // Search works from an open panel as well.
  await button(/^Inbox/).click();
  await inbox.locator('.inbox-title').first().waitFor();
  await page.keyboard.press('ControlOrMeta+k');
  await page.getByRole('combobox', { name: 'Search or do anything' }).fill('frost');
  await page.getByRole('option', { name: /^Show frost warnings on the plant page/ }).click();
  await page.locator('.details-sheet').getByRole('heading', { name: 'Show frost warnings on the plant page' }).waitFor();
  await page.keyboard.press('Escape');
  await page.locator('.details-sheet').waitFor({ state: 'detached' });
  assert.equal(await inbox.count(), 0);

  // Everything that moved, with the keyboard alone.
  const choose = async (name: string | RegExp) => {
    await options.press('Enter');
    await menu.waitFor();
    const row = menu.getByRole('button', { name, exact: true });
    await focused(menu.getByRole('button', { name: 'Workflows' }));
    for (let i = 0; i < 9 && !await row.evaluate(el => el === document.activeElement); i++) await page.keyboard.press('ArrowDown');
    await focused(row);
    if (name === 'Refresh') await shot(page, 'more-desktop');
    await page.keyboard.press('Enter');
  };
  for (const name of ['Workflows', 'How agents work with me']) {
    await choose(name);
    const dialog = page.getByRole('dialog', { name, exact: true });
    await dialog.waitFor();
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
    await focused(options);
  }
  await choose('Bookmarks (1)');
  const bookmarks = page.getByRole('dialog', { name: 'Bookmarks' });
  await focused(bookmarks.getByRole('button', { name: 'Draw the watering plan' }));
  await page.keyboard.press('Escape');
  await focused(options);
  await choose('Bookmarks (1)');
  await page.keyboard.press('Enter');
  await page.locator('.details-sheet').getByRole('heading', { name: 'Draw the watering plan' }).waitFor();
  await page.keyboard.press('Escape');
  const read = page.waitForRequest(request => new URL(request.url()).pathname === '/api/spaces/panel');
  await choose('Refresh');
  await read;
  await page.locator('.app[aria-busy=false]').waitFor();
  await choose(/^Theme: System/);
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
  await page.keyboard.press('Escape');
  await focused(options);
  const dot = page.locator('.space-trigger .change-dot');
  await dot.waitFor();
  await choose('Mark all as seen in Garden app');
  await focused(options);
  const notice = page.locator('.undo-notice');
  await notice.getByText(/^\d+ updates in Garden app marked as seen$/).waitFor();
  await shot(page, 'undo-desktop');
  await notice.getByRole('button', { name: 'Undo' }).press('Enter');
  await notice.waitFor({ state: 'detached' });
  await focused(options);
  await dot.waitFor();

  // Only a server that says so gets the label.
  const label = menu.getByRole('note').getByText('Test board, not the live one');
  await options.click();
  await label.waitFor();
  await page.keyboard.press('Escape');
  await focused(options);
  await page.route('**/api/spaces', async route => {
    const response = await route.fetch();
    const { 'x-ledger-trial': _, ...headers } = response.headers();
    await route.fulfill({ response, headers });
  });
  await choose('Refresh');
  await page.locator('.app[aria-busy=false]').waitFor();
  await options.click();
  await menu.getByRole('button', { name: 'Refresh' }).waitFor();
  await label.waitFor({ state: 'detached' });
  await page.keyboard.press('Escape');
  await focused(options);

  // A failure to read or to mark changes shows, also with the menu closed.
  await page.route('**/api/changes/seen', route => route.fulfill({ status: 500 }));
  await choose('Mark all as seen in Garden app');
  await menu.getByRole('alert').getByText('Could not mark changes seen.').waitFor();
  assert.ok(await menu.evaluate(el => el.scrollWidth <= el.clientWidth && el.querySelector('[role=alert]')!.getBoundingClientRect().bottom <= el.getBoundingClientRect().bottom));
  await page.keyboard.press('Escape');
  await page.route('**/api/changes', route => route.fulfill({ status: 500 }));
  await options.locator('.filter-dot[data-problem]').waitFor();
  assert.equal(await options.getAttribute('aria-description'), 'Changes temporarily unavailable');
  await setWidth(page, 390);
  await options.locator('.filter-dot[data-problem]').waitFor();
  await options.click();
  await menu.getByText('Changes temporarily unavailable').waitFor();
  await page.context().close();
}

async function phone(width: number, colorScheme: 'light' | 'dark') {
  const { page, button, options, menu, bar, inbox, activity, machines, focused } = await open({ viewport: { width, height: 780 }, hasTouch: true, isMobile: true, colorScheme });
  const tab = (name: string | RegExp) => bar.getByRole('button', { name, exact: true });
  const surface = page.locator('.surface');
  const current = () => bar.locator('[aria-current=page]').evaluateAll(all => all.map(el => el.textContent!.replace(/\d+/, '')));
  /** The bar takes its own place under the page. */
  const clear = async () => {
    const [above, below] = await Promise.all([surface.boundingBox(), bar.boundingBox()]);
    assert.ok(above!.y + above!.height <= below!.y + 0.5 && Math.abs(below!.y + below!.height - 780) < 1);
    return below!.y;
  };
  const top = await clear();
  assert.deepEqual(await page.locator('.topbar button').evaluateAll(all => all.map(el => el.getAttribute('aria-label'))), ['Space: Garden app', 'More options']);
  assert.deepEqual(await bar.getByRole('button').evaluateAll(all => all.map(el => el.getAttribute('aria-label') ?? el.textContent)),
    ['Board', 'Inbox, 15 tasks need you', 'Add item', 'Search or do anything', 'Activity']);
  for (const target of await bar.getByRole('button').or(options).all()) {
    const box = (await target.boundingBox())!;
    assert.ok(box.width >= 44 && box.height >= 44);
  }
  assert.deepEqual(await current(), ['Board']);
  await shot(page, `phone-${width}-${colorScheme}-board`);

  await tab(/^Inbox/).tap();
  await inbox.locator('.inbox-title').first().waitFor();
  assert.deepEqual(await current(), ['Inbox']);
  await clear();
  const last = inbox.locator('.inbox-row').last();
  await inbox.locator('.drawer-body').evaluate(el => { el.scrollTop = el.scrollHeight; });
  const row = (await last.boundingBox())!;
  assert.ok(row.y + row.height <= top, 'The last row can be reached');
  await shot(page, `phone-${width}-${colorScheme}-inbox`);
  // The open view stays when it is tapped again.
  await tab(/^Inbox/).tap();
  assert.equal(await inbox.count(), 1);
  // A task covers the bar, and closing it returns to the inbox.
  await inbox.getByRole('button', { name: 'Pick the colours of the season view', exact: true }).tap();
  const sheet = page.locator('.details-sheet');
  await sheet.waitFor();
  const board = (await tab('Board').boundingBox())!;
  assert.ok(await page.evaluate(([x, y]) => !!document.elementFromPoint(x, y)?.closest('.details-sheet'), [board.x + 20, board.y + 20]));
  await shot(page, `phone-${width}-${colorScheme}-task`);
  await sheet.getByRole('button', { name: 'Close', exact: true }).tap();
  await inbox.waitFor();
  assert.deepEqual(await current(), ['Inbox']);

  await tab('Activity').tap();
  await activity.getByRole('button', { name: 'Raw log' }).tap();
  assert.deepEqual(await current(), ['Activity']);
  await clear();
  // The keyboard gets the room of the bar.
  await activity.getByRole('searchbox', { name: 'Filter activity' }).tap();
  await bar.waitFor({ state: 'hidden' });
  await activity.getByRole('searchbox').evaluate((el: HTMLElement) => el.blur());
  await bar.waitFor();
  await activity.getByRole('button', { name: 'Summary' }).tap();
  await tab('Board').tap();
  await activity.waitFor({ state: 'detached' });
  assert.deepEqual(await current(), ['Board']);

  await tab('Search or do anything').tap();
  const search = page.getByRole('dialog', { name: 'Search', exact: true });
  await search.getByRole('button', { name: 'Close search' }).tap();
  await focused(tab('Search or do anything'));

  // A form with unsaved text asks, and Cancel keeps it.
  await tab('Add item').tap();
  await button('Create task').tap();
  const form = page.getByRole('dialog', { name: 'New task' });
  await form.waitFor();
  assert.ok(await page.evaluate(([x, y]) => !!document.elementFromPoint(x, y)?.closest('.new-task'), [board.x + 20, board.y + 20]));
  await form.getByRole('button', { name: 'Cancel' }).tap();
  await form.waitFor({ state: 'detached' });

  // What the top bar of a wide page has is in More options here.
  const choose = async (name: string | RegExp) => { await options.tap(); await menu.getByRole('button', { name, exact: true }).tap(); };
  await options.tap();
  assert.match(await menu.locator('.canvas-row').innerText(), /^Canvas number\s+\d{3}$/);
  for (const target of await menu.getByRole('button').all()) assert.ok((await target.boundingBox())!.height >= 44);
  assert.ok(await menu.evaluate(el => el.scrollWidth <= el.clientWidth));
  await shot(page, `phone-${width}-${colorScheme}-more`);
  await menu.getByRole('button', { name: 'Close More options' }).tap();
  await focused(options);
  await choose('Machines');
  await machines.waitFor();
  assert.deepEqual(await current(), []);
  assert.equal(await options.getAttribute('aria-description'), 'Machines is open');
  await clear();
  await choose('Machines');
  await machines.waitFor({ state: 'detached' });
  for (const name of ['Workflows', 'How agents work with me']) {
    await choose(name);
    const dialog = page.getByRole('dialog', { name, exact: true });
    await dialog.waitFor();
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
  }
  await choose('Bookmarks (1)');
  await page.getByRole('dialog', { name: 'Bookmarks' }).getByRole('button', { name: 'Draw the watering plan' }).tap();
  await sheet.getByRole('heading', { name: 'Draw the watering plan' }).waitFor();

  // Unsaved text of an open task is asked about, once per attempt.
  await sheet.getByRole('button', { name: 'Edit subtask Sketch the day view' }).tap();
  const field = page.getByRole('textbox', { name: 'Subtask title' });
  await field.fill('Sketch the night view');
  for (const answer of [false, true]) {
    let asked = 0;
    page.once('dialog', question => { asked++; void (answer ? question.accept() : question.dismiss()); });
    await sheet.getByRole('button', { name: 'Close', exact: true }).tap();
    if (!answer) assert.equal(await field.inputValue(), 'Sketch the night view');
    assert.equal(asked, 1);
  }
  await sheet.waitFor({ state: 'detached' });

  // A filter that hides tasks always shows.
  await choose(/^Task state: All states/);
  await button('Choose states…').tap();
  const states = page.getByRole('dialog', { name: 'Task state' });
  await states.getByRole('checkbox', { name: 'Verified' }).tap();
  await states.getByRole('button', { name: 'Close Task state' }).tap();
  const chip = page.locator('.topbar').getByRole('button', { name: 'Task state: Except Verified' });
  await chip.waitFor();
  assert.ok(await chip.getByText('Except Verified').isVisible());
  assert.deepEqual(await tidy(page, `filter at ${width}px`), true);
  await shot(page, `phone-${width}-${colorScheme}-filter`);
  await options.tap();
  await menu.getByRole('button', { name: 'Task state: Except Verified' }).waitFor();
  await page.keyboard.press('Escape');
  await chip.tap();
  await button('Choose states…').tap();
  await states.getByRole('button', { name: 'Clear task state filter' }).tap();
  await chip.waitFor({ state: 'detached' });
  await focused(options);

  await choose('Mark all as seen in Garden app');
  const undo = page.locator('.undo-notice');
  await undo.getByText(/^\d+ updates in Garden app marked as seen$/).waitFor();
  const inside = async () => {
    const notice = (await undo.boundingBox())!;
    assert.ok(notice.y + notice.height <= top, 'The undo lies above the bar');
    assert.ok(notice.x >= 0 && notice.x + notice.width <= width && await undo.evaluate(el => el.scrollWidth <= el.clientWidth));
    for (const target of await undo.getByRole('button').all()) {
      const box = (await target.boundingBox())!;
      assert.ok(box.width >= 44 && box.height >= 44 && box.x + box.width <= width);
    }
  };
  await inside();
  await shot(page, `phone-${width}-${colorScheme}-undo`);
  await undo.getByRole('button', { name: 'Undo' }).tap();
  await undo.waitFor({ state: 'detached' });
  await choose(/^Theme: System/);
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
  await page.keyboard.press('Escape');
  await choose('Refresh');
  await page.locator('.app[aria-busy=false]').waitFor();

  // Room for the line at the bottom of a phone without a home button.
  const session = await page.context().newCDPSession(page);
  await session.send('Emulation.setSafeAreaInsetsOverride', { insets: { bottom: 34 } });
  await page.waitForFunction(() => document.querySelector('.phone-bar')!.getBoundingClientRect().height === 94);
  assert.equal(await clear(), top - 34);
  const lowest = (await tab('Board').boundingBox())!;
  assert.ok(lowest.y + lowest.height <= 780 - 34);
  await page.context().close();
}

try {
  await resize();
  await Promise.all([
    widths('panel'), widths('long').then(docked),
    // These mark changes as seen and undo that, so they take turns.
    desktop().then(() => phone(375, 'light')).then(() => phone(390, 'dark')),
  ]);
  assert.deepEqual(errors, []);
  console.log('Bars smoke passed');
} finally {
  await browser.close();
  server.close();
  garden.close();
  rmSync(dir, { recursive: true, force: true });
}
