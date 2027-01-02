import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { chromium, type Page } from 'playwright';
import type { Report } from '../core/progress.js';
import { FollowStore, type Observation } from '../follow/store.js';
import { openFixture } from '../server/fixture.js';
import { startFixtureServer } from '../server/server.js';
import { more } from './smoke-more.js';

// Invented spaces, tasks and PRs. SHOTS=DIR also saves screenshots.
const directory = mkdtempSync(join(tmpdir(), 'ledger-inbox-smoke-'));
const file = join(directory, 'planning.sqlite'), inboxFile = join(directory, 'pr-inbox.sqlite');
const store = openFixture(directory);
const db = new DatabaseSync(file);
const follow = new FollowStore(new DatabaseSync(inboxFile));
let operation = 0;
const op = () => 'smoke-' + ++operation;
const space = (spaceId: string, title: string) => store.apply({ action: 'create-space', spaceId, title, operation: op() });
const task = (id: string, title: string, spaceId: string) =>
  store.createAndPlace({ action: 'create', id, title, kind: 'task', operation: op() }, spaceId, op());
const revisions = new Map<string, number>();
function report(spaceId: string, itemId: string, stage: Report['stage'], hours: number, extra: Partial<Report> = {}) {
  const revision = store.report({ spaceId, itemId, stage, agent: 'Claude', note: 'Work continues', revision: revisions.get(itemId) ?? 0, ...extra });
  revisions.set(itemId, revision);
  const at = Date.now() - hours * 3_600_000 - 60_000;
  db.prepare('UPDATE progress SET at=? WHERE itemId=? AND revision=?').run(at, itemId, revision);
  if (extra.needs) db.prepare('UPDATE progress_needs SET since=? WHERE itemId=? AND revision=?').run(at, itemId, revision);
  if (extra.review) db.prepare('UPDATE progress_reviews SET since=? WHERE itemId=? AND revision=?').run(at, itemId, revision);
  return revision;
}
const reference = (number: number) => ({ repo: 'demo/weather', repoId: 'R_demo', number });
const track = (spaceId: string, taskId: string, number: number) => store.applyPrRequirement({ action: 'link-pr', operation: op(), spaceId, taskId,
  revision: 0, pr: { forge: 'github.com', ...reference(number) }, kind: 'tracking' });
function pull(spaceId: string, taskId: string, number: number, changes: Partial<Observation>[]) {
  const ref = reference(number);
  const seen: Observation = { at: Date.now() - 7_200_000, state: 'open', head: 'abc12345', checks: 'PENDING', reviews: 'a', comments: 'a',
    reviewStates: [], reviewFingerprints: [] };
  follow.follow(ref, taskId);
  follow.observe(ref, seen);
  changes.forEach((change, i) => follow.observe(ref, { ...seen, ...change, at: seen.at + (i + 1) * 60_000 }));
  track(spaceId, taskId, number);
}
space('weather', 'Weather app');
space('website', 'Website');
task('widget', 'Add a rain widget to the Home Screen', 'weather');
task('signing', 'Install a signed build on a real phone', 'weather');
task('icons', 'Choose the new app icon', 'website');
task('tokens', 'Move colours to design tokens', 'website');
task('dark', 'Add dark mode to every page', 'website');
task('maps', 'Update the map library', 'weather');
task('docs', 'Write the release notes', 'website');
task('proof', 'Proofread the release notes', 'website');
task('print', 'Print the release notes', 'website');
pull('weather', 'widget', 412, [{ checks: 'FAILURE' }, { checks: 'SUCCESS', comments: 'b' }]);
pull('website', 'docs', 420, [{ checks: 'FAILURE' }]);
store.apply({ action: 'add-dependency', taskId: 'dark', dependsOn: 'tokens', revision: 0, operation: op() });
report('weather', 'widget', 'Waiting', 11, { needs: 'Mark #412 ready and pick a reviewer' });
report('weather', 'signing', 'Working', 3, { agent: 'Codex', needs: 'Unlock the test phone and start the signed build' });
report('website', 'icons', 'Review', 1, { review: { reviewer: 'operator', check: 'Pick one of the three icons', evidence: 'Mock-ups are linked' } });
report('weather', 'maps', 'Blocked', 26, { note: 'The new version does not build. Waiting for a fix upstream.' });
report('website', 'tokens', 'Verified', 2);

const { server, url } = await startFixtureServer(store, process.env.CANVAS_DIST ?? 'v2/canvas/dist', 0, undefined, undefined, undefined, undefined,
  undefined, undefined, inboxFile);
const browser = await chromium.launch();
const errors: string[] = [];
async function shoot(page: Page, name: string) {
  if (!process.env.SHOTS) return;
  mkdirSync(process.env.SHOTS, { recursive: true });
  await page.screenshot({ path: join(process.env.SHOTS, name + '.png') });
}
const parts = (page: Page) => ({
  toggle: page.getByRole('button', { name: /^Inbox/ }),
  panel: page.getByRole('complementary', { name: 'Inbox' }),
});
const fits = (page: Page) => parts(page).panel.evaluate(el => {
  const body = el.querySelector('.drawer-body')!;
  return el.getBoundingClientRect().right <= innerWidth + 0.5 && body.scrollWidth <= body.clientWidth;
});
const focused = (page: Page) => page.evaluate(() => (document.activeElement as HTMLElement).dataset.inboxRow);
async function start(options: Parameters<typeof browser.newPage>[0]) {
  const page = await browser.newPage({ deviceScaleFactor: 2, ...options });
  page.setDefaultTimeout(6000);
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(url + '/#website');
  await page.locator('.app[aria-busy=false]').waitFor();
  await page.getByRole('button', { name: 'Inbox, 3 tasks need you' }).waitFor();
  return page;
}
try {
  const page = await start({ viewport: { width: 1440, height: 900 }, colorScheme: 'dark' });
  const { toggle, panel } = parts(page);
  await toggle.click();
  const section = (name: RegExp) => panel.getByRole('region', { name });
  const needs = section(/^Needs you/);
  await needs.getByText('Mark #412 ready and pick a reviewer').waitFor();
  assert.deepEqual(await panel.locator('.inbox-title').allTextContents(), ['#412 Add a rain widget to the Home Screen',
    'Install a signed build on a real phone', 'Choose the new app icon', 'Add dark mode to every page', 'Update the map library']);
  assert.match(await needs.locator('li').first().innerText(), /Weather app · Claude asked 11 h ago/);
  assert.ok(await needs.locator('.ago').first().getAttribute('title'));
  assert.equal(await needs.getByRole('link', { name: /^Open PR/ }).getAttribute('href'), 'https://github.com/demo/weather/pull/412');
  assert.equal(await needs.getByRole('button', { name: /^Open task/ }).count(), 2);
  assert.ok(await section(/^Ready to start/).getByRole('button', { name: /^Copy for agent/ }).isVisible());
  assert.ok(await section(/^Stuck/).getByText('Waiting for a fix upstream').isVisible());
  // The failed check of a task that nobody asked about is only an update.
  assert.equal(await panel.getByText('Write the release notes').count(), 0);
  assert.ok(await fits(page));
  await shoot(page, 'desktop-dark');

  // Arrow keys move between tasks, and Enter opens one in its own space.
  assert.equal(await focused(page), 'widget');
  await page.keyboard.press('ArrowDown');
  assert.equal(await focused(page), 'signing');
  await page.keyboard.press('End');
  assert.equal(await focused(page), 'maps');
  await page.keyboard.press('Home');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  const sheet = page.locator('.item-sheet[open]');
  await sheet.getByText('Install a signed build on a real phone').first().waitFor();
  await sheet.getByText('Unlock the test phone and start the signed build').waitFor();
  assert.match(page.url(), /#weather\?task=signing$/);
  await page.keyboard.press('Escape');
  await panel.waitFor();
  assert.equal(await focused(page), 'signing');
  // Browser Back returns to the inbox as well.
  await panel.getByRole('button', { name: 'Choose the new app icon', exact: true }).click();
  await page.waitForURL(/#website\?task=icons$/);
  await sheet.waitFor();
  await page.goBack();
  await panel.waitFor();
  await sheet.waitFor({ state: 'detached' });

  // Done applies to this report, can be undone, and keeps the keyboard in place.
  const done = panel.getByRole('button', { name: 'Done: Install a signed build on a real phone' });
  await done.focus();
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: 'Inbox, 2 tasks need you' }).waitFor();
  assert.equal(await done.count(), 0);
  assert.ok(store.view('weather')!.entries.find(e => e.item.id === 'signing')!.updates![0].operatorDone);
  await page.waitForFunction(() => (document.activeElement as HTMLElement).dataset.inboxRow === 'icons');
  const undo = page.locator('.undo-notice');
  await shoot(page, 'desktop-undo');
  await undo.getByRole('button', { name: 'Undo' }).click();
  await done.waitFor();
  await undo.waitFor({ state: 'detached' });

  await panel.getByRole('button', { name: 'Dismiss: Add dark mode to every page' }).click();
  await section(/^Ready to start/).waitFor({ state: 'detached' });
  await undo.getByRole('button', { name: 'Undo' }).click();
  await section(/^Ready to start/).waitFor();

  // A live request joins at the end, so the rows above stay where they are.
  const before = await needs.locator('li').first().boundingBox();
  report('website', 'docs', 'Waiting', 0, { needs: 'Approve the wording' });
  await needs.getByText('Approve the wording').waitFor({ timeout: 9000 });
  assert.deepEqual(await needs.locator('li').first().boundingBox(), before);
  report('website', 'docs', 'Working', 0);
  await needs.getByText('Approve the wording').waitFor({ state: 'detached', timeout: 9000 });

  // Two requests about one pull request share a row, and each opens its own card.
  for (const id of ['proof', 'print']) track('website', id, 431);
  report('website', 'proof', 'Waiting', 0, { needs: 'Check the spelling' });
  report('website', 'print', 'Waiting', -0.01, { needs: 'Choose the paper' });
  const shared = needs.locator('li').filter({ hasText: '#431 Proofread the release notes' });
  await shared.getByText('Check the spelling and 1 more').waitFor({ timeout: 9000 });
  await shared.getByRole('button', { name: 'Print the release notes · Choose the paper' }).click();
  await sheet.getByText('Print the release notes').first().waitFor();
  await page.goBack();
  await panel.waitFor();
  await sheet.waitFor({ state: 'detached' });
  assert.ok(await fits(page));
  await shoot(page, 'desktop-shared-pull');
  for (const id of ['proof', 'print']) report('website', id, 'Working', 0);
  await shared.waitFor({ state: 'detached', timeout: 9000 });

  await panel.getByRole('button', { name: 'Show', exact: true }).click();
  await panel.getByText('Checks passed on #412').waitFor();
  await panel.getByText('Checks failed on #420').waitFor();
  await panel.getByText('New comments on #412').waitFor();
  assert.ok(await fits(page));
  await shoot(page, 'desktop-everything');
  await panel.getByRole('button', { name: 'Mark seen' }).click();
  await panel.getByText('No unread updates').waitFor();
  assert.ok(await page.getByRole('button', { name: 'Inbox, 3 tasks need you' }).isVisible());
  await undo.getByRole('button', { name: 'Undo' }).click();
  await panel.getByText('Checks failed on #420').waitFor();
  await page.keyboard.press('Escape');
  await panel.waitFor({ state: 'detached' });
  assert.match(await page.evaluate(() => document.activeElement!.getAttribute('aria-label')!), /^Inbox/);

  // The button that marks one space as seen has the same undo.
  const mark = page.getByRole('button', { name: 'Mark all as seen in Weather app' });
  const options = page.getByRole('button', { name: 'More options' });
  await more(page, 'Mark all as seen in Weather app');
  // The menu closes, so that the undo can be used, and has no such row now.
  await options.and(page.locator(':focus')).waitFor();
  await undo.waitFor();
  await options.click();
  await page.getByRole('button', { name: 'Workflows', exact: true }).waitFor();
  await mark.waitFor({ state: 'detached' });
  await page.keyboard.press('Escape');
  await undo.getByRole('button', { name: 'Undo' }).click();
  await options.click();
  await mark.waitFor();
  await page.close();

  const light = await start({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });
  await parts(light).toggle.click();
  await parts(light).panel.getByText('Pick one of the three icons').waitFor();
  await shoot(light, 'desktop-light');
  await light.close();

  const phone = await start({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, colorScheme: 'dark' });
  await shoot(phone, 'phone-board');
  assert.ok((await parts(phone).toggle.boundingBox())!.width >= 44);
  assert.ok(await phone.locator('.topbar').evaluate(el => el.scrollWidth <= el.clientWidth));
  await parts(phone).toggle.tap();
  await parts(phone).panel.getByText('Mark #412 ready').waitFor();
  assert.ok(await fits(phone));
  await shoot(phone, 'phone-dark');
  await parts(phone).panel.getByRole('button', { name: 'Everything' }).tap();
  await parts(phone).panel.getByText('Checks failed on #420').waitFor();
  assert.ok(await fits(phone));
  await parts(phone).panel.getByRole('button', { name: 'To do' }).tap();

  // Without anything to do the button has no number.
  report('weather', 'widget', 'Working', 0);
  report('weather', 'signing', 'Verified', 0);
  report('website', 'icons', 'Verified', 0);
  report('weather', 'maps', 'Verified', 0);
  report('website', 'dark', 'Working', 0);
  await parts(phone).panel.getByText('Nothing needs you').waitFor({ timeout: 9000 });
  assert.equal(await parts(phone).toggle.getAttribute('aria-label'), 'Inbox');
  assert.equal(await phone.locator('.inbox-count').count(), 0);
  await shoot(phone, 'phone-empty');
  assert.deepEqual(errors, []);
  console.log('Inbox smoke passed');
} finally {
  await browser.close();
  server.close();
  store.close();
  db.close();
  rmSync(directory, { recursive: true, force: true });
}
