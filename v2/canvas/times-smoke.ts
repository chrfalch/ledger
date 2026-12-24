// Run after build:v2. Ages read the same everywhere, grow while the page is open
// and give the exact time. Invented tasks only. SHOTS=DIR also saves screenshots.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, type Page } from 'playwright';
import { startFixtureServer } from '../server/server.js';
import { panelFixture, repo } from './panel-fixture.js';

const dir = mkdtempSync(join(tmpdir(), 'times-smoke-'));
const garden = panelFixture(dir);
const { server, url } = await startFixtureServer(garden.store, resolve(process.env.CANVAS_DIST ?? 'v2/canvas/dist'), 0,
  undefined, undefined, undefined, undefined, undefined, undefined, garden.inbox);
const browser = await chromium.launch();
const errors: string[] = [];
const exact = /^(Seen )?[A-Z][a-z]{2} \d{1,2} [A-Z][a-z]{2,3} \d{4}, \d\d:\d\d:\d\d$/;
const age = /^(just now|\d+ (min|h|days) ago)$/;
async function shot(page: Page, name: string) {
  if (!process.env.SHOTS) return;
  mkdirSync(process.env.SHOTS, { recursive: true });
  await page.screenshot({ path: join(process.env.SHOTS, name + '.png') });
}
async function open(options: Parameters<typeof browser.newContext>[0], at = '') {
  const page = await (await browser.newContext({ deviceScaleFactor: 2, ...options })).newPage();
  page.setDefaultTimeout(6000);
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript('globalThis.__name = value => value');
  await page.clock.install();
  // Count the timers of the ages.
  await page.addInitScript(() => {
    const running = new Set<number>();
    const [start, stop] = [window.setInterval, window.clearInterval];
    window.setInterval = ((...args: Parameters<typeof start>) => { const id = Number(start(...args)); if (args[1] === 20_000) running.add(id); return id; }) as typeof start;
    window.clearInterval = id => { running.delete(Number(id)); stop(id); };
    Object.assign(window, { running });
  });
  await page.goto(url + '/#panel' + at);
  await page.locator('.app[aria-busy=false] .pull-node').first().waitFor();
  await page.waitForFunction(() => document.getAnimations().length === 0);
  return page;
}
const checked = (page: Page, number: number) => page.getByRole('article', { name: repo + '#' + number, exact: true }).locator('.pull-signals > :last-child');
const boxes = (page: Page) => page.locator('.react-flow__node').evaluateAll(all => all.map(el => [el.getAttribute('data-id'), (el as HTMLElement).style.transform, (el as HTMLElement).offsetHeight]));

async function board() {
  const page = await open({ viewport: { width: 1440, height: 900 }, colorScheme: 'dark' });
  // Checked and stale keep their meaning, in one line.
  await checked(page, 12).getByText('Checked · 3 min ago').waitFor();
  assert.equal(await checked(page, 13).innerText(), 'Stale · 3 h ago');
  for (const line of await page.locator('.pull-signals > :last-child').all()) assert.ok((await line.evaluate(el => (el as HTMLElement).offsetHeight)) <= 16);
  await shot(page, 'times-board');

  // Time passes. Only the words change, with one timer for all of them.
  const before = await boxes(page);
  await page.evaluate(() => {
    const changed: string[] = [];
    Object.assign(window, { changed });
    new MutationObserver(all => all.forEach(({ type, target }) => changed.push(target.parentElement?.closest('.pull-signals') ? type : type + ' of ' + (target as Element).className)))
      .observe(document.querySelector('.react-flow__nodes')!, { subtree: true, childList: true, attributes: true, characterData: true });
  });
  await page.clock.fastForward('10:00');
  await checked(page, 12).getByText('Checked · 13 min ago').waitFor();
  await checked(page, 11).getByText('Checked · 13 min ago').waitFor();
  const { changed, running } = await page.evaluate(() => { const w = window as unknown as { changed: string[]; running: Set<number> }; return { changed: [...new Set(w.changed)], running: w.running.size }; });
  assert.deepEqual(changed, ['characterData'], 'Only the text of the ages changed on the board');
  assert.equal(running, 1);
  assert.deepEqual(await boxes(page), before);

  // The tip of a card has the exact time, for the pointer and for the keyboard.
  const card = page.getByRole('button', { name: 'Details for ' + repo + '#12' });
  await card.hover();
  assert.match(await page.locator('.pull-tip-signals > :last-child').innerText(), /^Checked · [A-Z][a-z]{2} \d.*:\d\d$/);
  await page.mouse.move(2, 2);

  // In the panel the exact time is one click or Enter away, and Escape keeps the panel.
  await page.locator('#card-review').click();
  const sheet = page.locator('.details-sheet');
  const time = sheet.locator('.pull-row .ago').first();
  await time.waitFor();
  assert.match(await time.innerText(), age);
  assert.match((await time.getAttribute('title'))!, exact);
  await time.press('Enter');
  const tip = sheet.locator('.ago-exact:popover-open').first();
  assert.equal(await tip.innerText(), await time.getAttribute('title'));
  await shot(page, 'times-panel');
  await page.keyboard.press('Escape');
  await tip.waitFor({ state: 'detached' });
  assert.ok(await time.evaluate(el => el === document.activeElement));
  assert.ok(await sheet.isVisible());
  await time.click();
  await tip.waitFor();
  await time.click();
  await tip.waitFor({ state: 'detached' });
  await page.context().close();
}

/** Every age on this view reads the same, fits, and does not cover a neighbour. */
async function tidy(page: Page, where: string) {
  const found = await page.evaluate(() => {
    const times = [...document.querySelectorAll<HTMLElement>('.ago')].filter(el => el.checkVisibility());
    const hit = (el: Element) => {
      const { left, top, width, height } = el.getBoundingClientRect();
      return document.elementFromPoint(left + width / 2, top + height / 2);
    };
    const others = times.flatMap(el => [...el.closest('li, .inbox-row, .pull-row, .report, section')?.querySelectorAll('button, a, summary') ?? []])
      .filter(el => el.checkVisibility() && !el.matches('.ago'));
    return { words: times.map(el => el.innerText), titles: times.map(el => el.title),
      out: times.filter(el => el.getBoundingClientRect().right > innerWidth).length,
      covered: others.filter(el => hit(el)?.closest('.ago')).map(el => el.textContent) ,
      wrong: times.filter(el => { const at = hit(el)?.closest('.ago'); return at && at !== el; }).length };
  });
  assert.ok(found.words.length, where);
  for (const text of found.words) assert.match(text, age, where);
  for (const text of found.titles) assert.match(text, exact, where);
  assert.deepEqual([found.out, found.covered, found.wrong], [0, [], 0], where);
}

async function phone(width: number, colorScheme: 'light' | 'dark') {
  const page = await open({ viewport: { width, height: 780 }, hasTouch: true, isMobile: true, colorScheme });
  const bar = page.getByRole('navigation', { name: 'Views' });
  for (const name of [/^Inbox/, 'Activity'] as const) {
    await bar.getByRole('button', { name }).tap();
    const drawer = page.locator('.drawer');
    const time = drawer.locator('.ago').first();
    await time.waitFor();
    await tidy(page, String(name));
    await time.tap();
    const tip = drawer.locator('.ago-exact:popover-open');
    assert.match(await tip.innerText(), exact);
    const box = (await tip.boundingBox())!;
    assert.ok(box.x >= 0 && box.x + box.width <= width && box.y >= 0 && box.y + box.height <= 780);
    await shot(page, `times-phone-${width}-${name === 'Activity' ? 'activity' : 'inbox'}`);
    // The next touch closes it and nothing else.
    await time.tap();
    await tip.waitFor({ state: 'detached' });
    await drawer.waitFor();
  }
  await page.goto(url + '/#panel?task=review');
  const time = page.locator('.details-sheet .pull-row .ago').first();
  await time.waitFor();
  await tidy(page, 'task');
  await time.scrollIntoViewIfNeeded();
  await time.tap();
  assert.match(await page.locator('.ago-exact:popover-open').innerText(), exact);
  await shot(page, `times-phone-${width}-task`);
  await page.context().close();
}

try {
  await Promise.all([board(), phone(375, 'light'), phone(390, 'dark')]);
  assert.deepEqual(errors, []);
  console.log('Times smoke passed');
} finally {
  await browser.close();
  server.close();
  garden.close();
  rmSync(dir, { recursive: true, force: true });
}
