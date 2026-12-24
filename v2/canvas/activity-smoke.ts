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

// Invented spaces, tasks and PRs. SHOTS=DIR also saves screenshots.
const directory = mkdtempSync(join(tmpdir(), 'ledger-activity-smoke-'));
const inboxFile = join(directory, 'pr-inbox.sqlite');
const store = openFixture(directory);
const db = new DatabaseSync(join(directory, 'planning.sqlite'));
const prs = new DatabaseSync(inboxFile);
const follow = new FollowStore(prs);
// Hours before this moment. At night that is late last evening, so that the
// recent events are on one day.
const now = new Date().getHours() < 6 ? new Date().setHours(-1, 0, 0, 0) : Date.now();
let operation = 0;
const op = () => 'smoke-' + ++operation;
const space = (spaceId: string, title: string) => store.apply({ action: 'create-space', spaceId, title, operation: op() });
const task = (id: string, title: string, spaceId: string) =>
  store.createAndPlace({ action: 'create', id, title, kind: 'task', operation: op() }, spaceId, op());
const revisions = new Map<string, number>();
function report(spaceId: string, itemId: string, stage: Report['stage'], hours: number, note: string, extra: Partial<Report> = {}) {
  const revision = store.report({ spaceId, itemId, stage, agent: 'Claude', note, revision: revisions.get(itemId) ?? 0, ...extra });
  revisions.set(itemId, revision);
  const at = hours ? now - hours * 3_600_000 : Date.now();
  db.prepare('UPDATE progress SET at=? WHERE itemId=? AND revision=?').run(at, itemId, revision);
  return revision;
}
type Seen = Partial<Observation> & { hours: number };
function pull(spaceId: string, taskId: string, number: number, changes: Seen[]) {
  const ref = { repo: 'demo/weather', repoId: 'R_demo', number };
  follow.follow(ref, taskId);
  let last: Observation = { at: 0, state: 'open', head: 'abc12345', checks: 'PENDING', reviews: 'a', comments: 'a', reviewStates: [], reviewFingerprints: [] };
  for (const { hours, ...change } of changes) follow.observe(ref, last = { ...last, ...change, at: now - hours * 3_600_000 });
  store.applyPrRequirement({ action: 'link-pr', operation: op(), spaceId, taskId, revision: 0, pr: { forge: 'github.com', ...ref }, kind: 'tracking' });
}
space('weather', 'Weather app');
space('website', 'Website');
task('widget', 'Add a rain widget to the Home Screen', 'weather');
task('signing', 'Install a signed build on a real phone', 'weather');
task('maps', 'Update the map library and keep the offline tiles of every saved place', 'weather');
task('icons', 'Choose the new app icon', 'website');
task('tokens', 'Move colours to design tokens', 'website');
const failed = (name: string) => ({ checks: 'FAILURE', failed: { count: 1, jobs: [{ name, url: 'https://github.com/demo/weather/actions/runs/1/job/1' }] } });
pull('weather', 'widget', 412, [{ hours: 30 }, { hours: 29, ...failed('Unit tests') }, { hours: 3, head: 'def67890', ...failed('Unit tests') },
  { hours: 2.5, comments: 'b' }, { hours: 2.2, comments: 'c' }, { hours: 2, comments: 'd' }]);
report('weather', 'widget', 'Waiting', 1.5, 'The simulator has no space left', { needs: 'Free some space and mark #412 ready' });
report('weather', 'signing', 'Working', 5, 'Looking for the certificate', { agent: 'Codex' });
report('weather', 'signing', 'Working', 4.5, 'Found the certificate', { agent: 'Codex' });
report('weather', 'signing', 'Blocked', 4, 'The certificate has expired', { agent: 'Codex' });
report('weather', 'maps', 'Waiting', 27, 'The next version of the library is not out yet');
report('website', 'icons', 'Review', 1, 'Three drafts are ready', { review: { reviewer: 'operator', check: 'Pick one of the three icons', evidence: 'Mock-ups are linked' } });
report('website', 'tokens', 'Verified', 2, 'Every page uses the tokens');
// Older work, enough for more than one page.
for (let i = 0; i < 70; i++) {
  const id = 'old-' + i;
  task(id, 'Older page ' + i, 'website');
  report('website', id, 'Verified', 72 + i, 'Moved');
}

const { server, url } = await startFixtureServer(store, process.env.CANVAS_DIST ?? 'v2/canvas/dist', 0, undefined, undefined, undefined, undefined,
  undefined, undefined, inboxFile);
const browser = await chromium.launch();
const errors: string[] = [];
async function shoot(page: Page, name: string) {
  if (!process.env.SHOTS) return;
  mkdirSync(process.env.SHOTS, { recursive: true });
  await page.screenshot({ path: join(process.env.SHOTS, name + '.png') });
}
const receipts = () => JSON.stringify([
  prs.prepare('SELECT * FROM github_reads').all(),
  db.prepare('SELECT id, seen FROM graph_attention ORDER BY id').all(),
]);
const parts = (page: Page) => {
  const panel = page.getByRole('complementary', { name: 'Activity', exact: true });
  const button = (name: string) => panel.getByRole('button', { name, exact: true });
  return { panel, button, body: panel.locator('.drawer-body'), group: (title: string) => panel.getByRole('article').filter({ has: page.getByRole('button', { name: title, exact: true }) }).first() };
};
const focused = (page: Page) => page.evaluate(() => document.activeElement?.textContent);
/** Nothing reaches past the panel, also inside a line. */
const cut = (page: Page) => parts(page).panel.evaluate(el => [...el.querySelectorAll<HTMLElement>('*')].filter(child => {
  if (child.closest('.sr-only')) return false;
  const box = child.getBoundingClientRect();
  return box.width && (box.right > innerWidth + 0.5 || box.left < -0.5 || (getComputedStyle(child).overflowX !== 'visible' && child.scrollWidth > child.clientWidth + 1));
}).map(child => child.outerHTML.slice(0, 200)));
async function start(options: Parameters<typeof browser.newContext>[0], open = true) {
  const page = await (await browser.newContext({ deviceScaleFactor: 2, ...options })).newPage();
  page.setDefaultTimeout(6000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  await page.goto(url + '/#website');
  await page.locator('.app[aria-busy=false]').waitFor();
  if (open) await openActivity(page);
  return page;
}
async function openActivity(page: Page) {
  const toggle = page.getByRole('button', { name: 'Activity', exact: true });
  if (!await toggle.isVisible()) await page.getByRole('button', { name: 'More options' }).click();
  await toggle.click();
  await parts(page).panel.waitFor();
}
try {
  const before = receipts();
  const page = await start({ viewport: { width: 1440, height: 900 }, colorScheme: 'dark' });
  const { panel, button, body, group } = parts(page);
  await group('Choose the new app icon').waitFor();
  assert.equal(await button('All spaces').getAttribute('aria-pressed'), 'true');
  assert.equal(await button('Summary').getAttribute('aria-pressed'), 'true');
  const widget = group('Add a rain widget to the Home Screen');
  const said = (await widget.innerText()).replace(/\s+/g, ' ');
  assert.match(said, /Weather app/);
  assert.match(said, /Claude needs you: Free some space and mark #412 ready/);
  assert.match(said, /The simulator has no space left/);
  assert.match(said, /Comments changed on #412.*2 earlier/);
  assert.match(said, /Checks failed again on #412 Unit tests/);
  assert.equal(await widget.getByRole('link', { name: '#412' }).first().getAttribute('href'), 'https://github.com/demo/weather/pull/412');
  assert.match(await group('Install a signed build on a real phone').innerText(), /Codex is blocked[\s\S]*Codex worked on it[\s\S]*1 earlier/);
  assert.match(await group('Move colours to design tokens').innerText(), /Claude finished it/);
  assert.match(await widget.locator('time').last().getAttribute('title') ?? '', /^Seen .*\d{4}/);
  assert.match(await panel.locator('section').last().getAttribute('aria-label') ?? '', /day,? /);
  assert.deepEqual(await cut(page), []);
  await shoot(page, 'desktop-summary-all-dark');

  // Pages neither lose nor repeat a task, and the reader stays where they are.
  await button('Load older').focus();
  await page.keyboard.press('Enter');
  await group('Older page 69').waitFor();
  const titles = await panel.locator('h4').allTextContents();
  assert.deepEqual(titles.filter(t => t.startsWith('Older')), Array.from({ length: 70 }, (_, i) => 'Older page ' + i));
  assert.equal(await button('Load older').count(), 0);
  assert.match(await focused(page) ?? '', /^Older page \d+$/);

  // New activity waits for the reader. Nothing moves and focus stays.
  const old = group('Older page 20').getByRole('button');
  await old.focus();
  const top = () => group('Older page 20').evaluate(el => el.getBoundingClientRect().top);
  const was = await top();
  report('website', 'tokens', 'Working', 0, 'A contrast problem came back');
  await button('Show new activity').waitFor();
  assert.equal(await top(), was);
  assert.equal(await focused(page), 'Older page 20');
  assert.equal(await panel.getByText('A contrast problem came back').count(), 0);
  await button('Show new activity').click();
  await panel.getByText('A contrast problem came back').waitFor();
  assert.equal(await body.evaluate(el => el.scrollTop), 0);
  assert.equal(await button('Show new activity').count(), 0);
  assert.ok(await panel.evaluate(el => el.contains(document.activeElement)));

  // A task of another space opens, and closing it comes back to the same place.
  const maps = group('Update the map library and keep the offline tiles of every saved place');
  await maps.getByRole('button').first().click();
  const sheet = page.getByRole('dialog').or(page.locator('.details-sheet')).first();
  await sheet.getByText('Update the map library').first().waitFor();
  assert.match(page.url(), /#weather\?task=maps$/);
  await page.locator('.app[aria-busy=false]').waitFor();
  await sheet.getByRole('button', { name: 'Close', exact: true }).first().click();
  await panel.waitFor();
  assert.match(await focused(page) ?? '', /^Update the map library/);
  await maps.getByRole('button').first().click();
  await page.locator('.app[aria-busy=false]').waitFor();
  await sheet.waitFor();
  await page.goBack();
  await panel.waitFor();

  // This space, and the raw log of it. Both choices are kept for the next time.
  await button('This space').click();
  await group('Install a signed build on a real phone').waitFor();
  assert.equal(await group('Choose the new app icon').count(), 0);
  await shoot(page, 'desktop-summary-space-dark');
  await button('Raw log').click();
  const line = panel.getByRole('listitem').filter({ hasText: 'The certificate has expired' });
  await line.waitFor();
  assert.match(await line.locator('time').innerText(), /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
  assert.equal(await panel.getByText('Pick one of the three icons').count(), 0);
  assert.ok(await panel.getByRole('listitem').filter({ hasText: 'demo/weather#412' }).first().getByRole('img', { name: /^Pull request/ }).isVisible());
  await shoot(page, 'desktop-log-space-dark');
  await button('All spaces').click();
  await panel.getByRole('listitem').filter({ hasText: 'Pick one of the three icons' }).filter({ hasText: 'Website' }).waitFor();
  assert.deepEqual(await cut(page), []);
  await shoot(page, 'desktop-log-all-dark');
  await page.reload();
  await page.locator('.app[aria-busy=false]').waitFor();
  await openActivity(page);
  assert.equal(await button('Raw log').getAttribute('aria-pressed'), 'true');
  await panel.getByRole('listitem').first().waitFor();
  await page.keyboard.press('Escape');
  await panel.waitFor({ state: 'detached' });
  assert.equal(receipts(), before, 'reading marks nothing as seen');

  const light = await start({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });
  await parts(light).group('Choose the new app icon').waitFor();
  await shoot(light, 'desktop-summary-all-light');
  for (const width of [375, 390]) for (const colorScheme of ['dark', 'light'] as const) {
    const phone = await start({ viewport: { width, height: 812 }, colorScheme, hasTouch: true, isMobile: true });
    const p = parts(phone);
    await p.group('Choose the new app icon').waitFor();
    for (const scope of ['All spaces', 'This space']) for (const view of ['Summary', 'Raw log']) {
      await p.button(scope).click();
      await p.button(view).click();
      await (view === 'Summary' ? p.panel.getByRole('article') : p.panel.getByRole('listitem')).first().waitFor();
      assert.deepEqual(await cut(phone), [], [width, scope, view].join(' '));
      await shoot(phone, ['phone', width, view === 'Summary' ? 'summary' : 'log', scope === 'All spaces' ? 'all' : 'space', colorScheme].join('-'));
    }
  }
  assert.deepEqual(errors, []);
  console.log('Activity: sentences, both switches, pages, a task of another space, news without a jump and phone widths passed.');
} finally {
  await browser.close();
  server.close();
  server.closeAllConnections();
  prs.close();
  db.close();
  store.close();
  rmSync(directory, { recursive: true, force: true });
}
