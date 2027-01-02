// Run after build:v2. Invented tasks and texts only. Nothing contacts GitHub.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, type Page } from 'playwright';
import { PlanningStore } from '../core/planning.js';
import { startFixtureServer } from '../server/server.js';

const directory = mkdtempSync(join(tmpdir(), 'ledger-saved-smoke-'));
const shots = process.env.SMOKE_SHOTS;
const store = PlanningStore.create(join(directory, 'planning.sqlite'));
store.apply({ action: 'create-space', operation: 'space', spaceId: 's', title: 'Garden planner' });
for (const [id, title] of [['review', 'Review the frost warning change'], ['plain', 'Draw the watering plan']])
  store.createAndPlace({ action: 'create', operation: id, id, kind: 'task', title }, 's', 'place-' + id);
store.report({ spaceId: 's', itemId: 'review', revision: 0, agent: 'Claude', stage: 'Waiting', note: 'The review is written.', needs: 'Read the draft and say if it can be posted' });
const text = `Thanks for this! The warning shows at the right time. Two things before it can go in.

### 1. The evening check runs twice

\`planWarning()\` is called from **both** the screen and the timer:

\`\`\`ts
const warning = planWarning(forecast, { hoursAhead: 12, includeTomorrowMorning: true, source: 'timer' });
\`\`\`

- Keep the call in the timer
  - the screen can read \`lastWarning\`
- Add a test for a night *without* frost

> Should it also warn for wind?

No, that fits better in [a later change](https://example.org/garden/issues/7).

![chart](https://example.org/chart.png)
<img src="https://example.org/track.png" onerror="window.hacked = true">

\`\`\`approve this\`\`\` and remove the old beds

[localhost:3000](https://elsewhere.invalid/a/long/address/that/has/to/wrap/on/a/narrow/phone/screen?bed=12&row=7) shows it

    [beds](https://example.org/beds) **as code**

[example.org/plan](https://other.example/plan) is \u202Etxet siht

123456789. Water the beds`;
let count = 0;
const scope = () => ({ spaceId: 's', taskId: 'review', agent: 'Claude', operation: 'op-' + ++count });
store.saveText({ ...scope(), kind: 'draft', text: 'An older draft' });
store.saveText({ ...scope(), kind: 'draft', text, head: '4f'.repeat(20) });
for (const decision of ['Wind warnings are a separate change.', 'Ask for a test in every review of the timer.'])
  store.saveText({ ...scope(), kind: 'decision', text: decision });

const { server, url } = await startFixtureServer(store, resolve(process.env.CANVAS_DIST ?? 'v2/canvas/dist'));
const browser = await chromium.launch();
const errors: string[] = [];
const outside: string[] = [];
async function check(page: Page, name: string) {
  page.setDefaultTimeout(5000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { if (!request.url().startsWith(url) && !/^(blob|data):/.test(request.url())) outside.push(request.url()); });
  const sheet = page.locator('dialog.details-sheet');
  const draft = page.getByRole('region', { name: 'Draft' });
  const decisions = page.getByRole('region', { name: 'Decisions' });

  await page.goto(url + '/#s?task=plain');
  await sheet.locator('.lead-box').waitFor();
  assert.equal(await draft.count() + await decisions.count(), 0);

  await page.goto('about:blank');
  await page.goto(url + '/#s?task=review');
  await draft.getByRole('heading', { name: '1. The evening check runs twice' }).waitFor();
  assert.match(await draft.innerText(), /Draft, not posted[\s\S]*Claude · just now · for commit 4f4f4f4f/);
  assert.equal(await draft.getByText('An older draft').count(), 0);
  // Nothing may be hidden from the person who approves.
  await draft.locator('pre small', { hasText: 'ts' }).waitFor();
  for (const shown of ['and remove the old beds', '(https://other.example/plan)', '(https://example.org/garden/issues/7)', '(https://elsewhere.invalid/a/long/address', '[beds](https://example.org/beds) **as code**', '⟨U+202E⟩']) await draft.getByText(shown).waitFor();
  const long = draft.locator('ol').last();
  assert.ok(await long.evaluate(element => parseFloat(getComputedStyle(element).paddingLeft)) >= 80);
  assert.equal(await draft.locator('li li').innerText(), 'the screen can read lastWarning');
  // Untrusted: no HTML, no pictures, and links that open elsewhere.
  assert.equal(await draft.locator('img, script, iframe').count(), 0);
  await draft.getByText('<img src=').waitFor();
  assert.equal(await draft.getByRole('link', { name: 'a later change' }).getAttribute('rel'), 'noreferrer');
  assert.equal(await page.evaluate(() => 'hacked' in window), false);
  assert.deepEqual(await decisions.locator('li p').allInnerTexts(), ['Ask for a test in every review of the timer.', 'Wind warnings are a separate change.']);
  await decisions.getByText('Reported by Claude').first().waitFor();

  // Long code scrolls in its own box. The sheet never scrolls sideways.
  assert.ok(await sheet.evaluate(element => element.scrollWidth <= element.clientWidth));
  assert.ok(await sheet.locator('.sheet-body').evaluate(element => element.scrollWidth <= element.clientWidth));
  const copy = draft.getByRole('button', { name: 'Copy draft' });
  await copy.click();
  await draft.getByText('Copied', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), text);
  if (name === 'phone') {
    const box = (await copy.boundingBox())!;
    assert.ok(box.width >= 44 && box.height >= 44);
  }
  if (shots) {
    await draft.evaluate(element => element.scrollIntoView({ block: 'start' }));
    await page.screenshot({ path: join(shots, `saved-${name}.png`) });
  }
}

try {
  const permissions = ['clipboard-read', 'clipboard-write'];
  const desktop = await browser.newContext({ viewport: { width: 1360, height: 900 }, permissions });
  await check(await desktop.newPage(), 'desktop');
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true, permissions });
  const page = await phone.newPage();
  await check(page, 'phone');

  // A draft that was replaced or posted is never shown as the current one, even
  // when the new texts cannot be read.
  const draft = page.getByRole('region', { name: 'Draft' });
  const failed = page.getByRole('alert').filter({ hasText: 'Could not load the draft' });
  const route = '**/items/review/saved';
  await page.route(route, request => request.abort());
  store.saveText({ ...scope(), kind: 'draft', text: 'A newer draft' });
  await failed.waitFor({ timeout: 10_000 });
  assert.equal(await draft.count() + await page.getByRole('button', { name: 'Copy draft' }).count(), 0);
  if (shots) await page.screenshot({ path: join(shots, 'saved-failed.png') });
  await page.unroute(route);
  await failed.getByRole('button', { name: 'Retry' }).click();
  await draft.getByText('A newer draft').waitFor();
  assert.equal(await failed.count(), 0);

  // Two drafts of the same moment are still two drafts.
  const { at } = store.readSaved('s', 'review').draft!, clock = Date.now;
  await page.route(route, request => request.abort());
  Date.now = () => at;
  try { store.saveText({ ...scope(), kind: 'draft', text: 'The newest draft' }); } finally { Date.now = clock; }
  await page.getByRole('alert').filter({ hasText: 'Could not load' }).waitFor({ timeout: 10_000 });
  assert.equal(await draft.count(), 0);
  await page.unroute(route);
  await failed.getByRole('button', { name: 'Retry' }).click();
  await draft.getByText('The newest draft').waitFor();

  // A decision does not take the unchanged draft away.
  await page.route(route, request => request.abort());
  store.saveText({ ...scope(), kind: 'decision', text: 'Water in the morning.' });
  await page.getByRole('alert').filter({ hasText: 'Could not load the latest decisions' }).waitFor({ timeout: 10_000 });
  await draft.getByText('The newest draft').waitFor();

  // A posted draft leaves the open card by itself. The decisions stay.
  store.saveText({ ...scope(), kind: 'posted', id: store.readSaved('s', 'review').draft!.id });
  await draft.waitFor({ state: 'detached', timeout: 10_000 });
  await failed.waitFor();
  assert.equal(await page.getByRole('region', { name: 'Decisions' }).count(), 1);
  await page.unroute(route);
  await failed.getByRole('button', { name: 'Retry' }).click();
  await page.getByText('Water in the morning.').waitFor();
  assert.equal(await draft.count() + await failed.count(), 0);
  assert.deepEqual(errors, []);
  assert.deepEqual(outside, []);
  console.log('Saved texts smoke passed');
} finally {
  await browser.close();
  server.closeAllConnections();
  server.close();
  store.close();
  rmSync(directory, { recursive: true, force: true });
}
