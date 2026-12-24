// Run after build:v2. Invented tasks only. Nothing contacts GitHub.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, type Page } from 'playwright';
import { startFixtureServer } from '../server/server.js';
import { panelFixture, space } from './panel-fixture.js';

const dir = mkdtempSync(join(tmpdir(), 'panel-smoke-'));
const garden = panelFixture(dir);
const { server, url } = await startFixtureServer(garden.store, resolve(process.env.CANVAS_DIST ?? 'v2/canvas/dist'), 0,
  undefined, undefined, undefined, undefined, undefined, undefined, garden.inbox);
const browser = await chromium.launch();
const pr = (number: number) => 'https://github.com/team/garden/pull/' + number;

/** The state, the bold line, the sentence and the one button of each task. */
const states: Record<string, [string, string, RegExp, string?]> = {
  needs: ['needs', 'Needs you', /^Choose one of the three sets of colours in PR #11\. Claude asked (just now|.+ ago)\.$/, 'Open PR'],
  review: ['pr-review', 'Waiting for a review on GitHub', /^A check failed\. Merging #12 finishes this task\.$/, 'Open PR'],
  blocked: ['blocked', 'Blocked', /^The sensor maker has not sent the protocol description yet\. Claude reported it (just now|.+ ago)\.$/],
  waits: ['task', 'Waiting for another task', /^This task can start when “Draw the watering plan” is done\. That task is being worked on\.$/, 'Open task'],
  design: ['working', 'Claude is working on it', /^Nothing for you to do\. Started (just now|.+ ago)\.$/],
  done: ['done', 'Done', /Claude reported it (just now|.+ ago)\.$/],
  stale: ['pr-unknown', 'Not known how #13 stands now', /^Ledger last checked it 3 h ago, when it was open\. This task waits until it is merged\.$/, 'Open PR'],
  notes: ['folded', 'Being worked on', /^This task is inside “Prepare the spring release”, which is folded\. Unfold that one to see what is next here\.$/],
};

function parts(page: Page) {
  const sheet = page.locator('dialog.details-sheet');
  return { sheet, lead: sheet.locator('.lead-box'), action: sheet.locator('.lead-action'), card: sheet.locator('.pull-card') };
}
async function show(page: Page, id: string) {
  await page.goto('about:blank');
  await page.goto(`${url}/#${space}?task=${id}`);
  await page.locator('.lead-box').waitFor();
}
async function open(viewport: { width: number; height: number }, touch = false) {
  const page = await browser.newPage({ viewport, hasTouch: touch, isMobile: touch });
  page.setDefaultTimeout(5000);
  page.on('pageerror', error => errors.push(error.message));
  return page;
}
const errors: string[] = [];

async function everyState(page: Page) {
  const { sheet, lead, action } = parts(page);
  for (const [id, [state, title, text, button]] of Object.entries(states)) {
    await show(page, id);
    assert.equal(await lead.getAttribute('data-lead'), state, id);
    assert.equal(await lead.getByRole('heading', { level: 3 }).innerText(), title);
    assert.match(await lead.locator('p').innerText(), text);
    assert.deepEqual(await action.allInnerTexts(), button ? [button] : [], id);
    // It is the first thing under the title, on every screen, before any scrolling.
    const box = (await lead.boundingBox())!;
    const heading = (await sheet.locator('#heading').boundingBox())!;
    assert.ok(box.y > heading.y && box.y + box.height <= page.viewportSize()!.height, id);
    assert.ok(await sheet.evaluate(el => el.scrollWidth <= el.clientWidth), id);
    const levels = await sheet.locator('h1, h2, h3, h4').evaluateAll(all => all.filter(el => el.checkVisibility()).map(el => +el.tagName[1]));
    assert.equal(levels[0], 2, id);
    assert.ok(levels.every((level, i) => !i || level - levels[i - 1] <= 1), id + ' ' + levels);
    // Less used parts start closed and say what is in them.
    assert.equal(await sheet.locator('details[open]').count(), 0, id);
    assert.ok((await sheet.locator('.task-disclosure summary small').allInnerTexts()).every(Boolean), id);
  }
}

try {
  const page = await open({ width: 1440, height: 900 });
  const { sheet, lead, action, card } = parts(page);
  await everyState(page);

  // A PR has one card. Nothing else in the panel repeats what it says.
  await show(page, 'review');
  await card.waitFor();
  assert.equal(await card.count(), 1);
  assert.equal(await action.getAttribute('href'), pr(12));
  for (const text of [/2 checks failed/, /^14 checks passed$/, /^Waiting for review$/, /^Checked (just now|.+ ago)$/, /^Ready for review$/]) assert.equal(await sheet.getByText(text).count(), 1, String(text));
  const failed = card.getByRole('list', { name: 'Failed checks' }).getByRole('listitem');
  assert.deepEqual(await failed.allInnerTexts(), ['phone screenshots', 'lint']);
  assert.deepEqual(await failed.getByRole('link').evaluateAll(all => all.map(el => [el.getAttribute('href'), el.getAttribute('rel')])),
    [['https://github.com/team/garden/actions/runs/1', 'noopener noreferrer']]);
  // The words of an agent are shown as that agent's words.
  assert.match(await sheet.locator('.lead-note').innerText(), /^Claude · .+ · The screenshots differ by one pixel in the header\.$/);
  await show(page, 'needs');
  await card.getByText(/approved/i).waitFor();
  assert.match(await card.innerText(), /robin/);
  await show(page, 'stale');
  await card.getByText('Last known', { exact: true }).waitFor();
  await card.getByText('Last CI · passed').waitFor();
  await card.getByText('16 checks passed').waitFor();
  await card.getByText('Checked 3 h ago').waitFor();

  // Names come from the repository, so they are text and there are never too many.
  const name = '<img src=x onerror=alert(1)>';
  garden.observe(12, 'Show frost warnings on the plant page', { checks: 'FAILURE',
    failed: { count: 40, jobs: Array.from({ length: 10 }, (_, i) => ({ name: i ? 'job ' + i : name })) } }, 0);
  await show(page, 'review');
  await card.getByText('40 checks failed').waitFor();
  // A record from before the count was read says nothing about it.
  assert.equal(await card.getByText(/checks? passed/).count(), 0);
  assert.deepEqual([await failed.count(), await failed.first().innerText(), await failed.last().innerText()], [11, name, 'and 30 more']);
  assert.equal(await card.locator('img').count(), 0);
  assert.ok(await sheet.evaluate(el => el.scrollWidth <= el.clientWidth));

  // The order: the task itself, what it is made of, what comes after it, then the rest.
  await show(page, 'review');
  await card.waitFor();
  const order = await sheet.evaluate(el => ['.lead-box', '.definition', '#task-pulls', '#task-dependencies', '#open-rules', '#add-anything', '[data-details=activity]', '[data-details=run]', '.task-updated']
    .map(selector => el.querySelector(selector)?.getBoundingClientRect().top ?? selector));
  assert.ok(order.every((top, i) => typeof top === 'number' && (!i || top > (order[i - 1] as number))), order.join());
  assert.match(await sheet.locator('.task-updated').innerText(), /^Updated (just now|.+ ago) by Claude$/);

  // The task that comes next is a chip that opens it, and the lead there opens this one again.
  await sheet.getByRole('button', { name: /^Send frost warnings as a notification/ }).click();
  await page.waitForURL(/task=notify$/);
  assert.equal(await lead.getAttribute('data-lead'), 'task');
  await action.focus();
  await page.keyboard.press('Enter');
  await page.waitForURL(/task=review$/);
  await lead.getByText('Waiting for a review on GitHub').waitFor();

  // Inside a folded task only the state is known. Nothing is claimed about the rest.
  await show(page, 'notes');
  assert.equal(await sheet.getByText(/Planned|No reports yet|No rules|Private detail/).count(), 0);
  assert.equal(await card.count(), 0);
  await show(page, 'store-pictures');
  assert.equal(await lead.getAttribute('data-lead'), 'folded');
  assert.equal(await lead.getByRole('heading').innerText(), 'Waiting');

  // A refresh is silent and moves nothing. A new state is said once.
  await show(page, 'design');
  const said = sheet.locator('.lead [role=status]');
  await sheet.getByRole('button', { name: 'Edit goal' }).focus();
  await page.keyboard.press('Enter');
  const field = sheet.getByRole('textbox', { name: 'Goal' });
  await field.press('End');
  await field.pressSequentially(' Also');
  garden.report('design', 'Working', 'The day view is drawn too.');
  await sheet.locator('.lead-note').getByText('The day view is drawn too.').waitFor();
  assert.equal(await said.innerText(), '');
  assert.ok(await field.evaluate(el => el === document.activeElement));
  assert.match(await field.inputValue(), / Also$/);
  garden.report('design', 'Blocked', 'The printer is broken.');
  await lead.getByRole('heading', { name: 'Blocked', exact: true }).waitFor();
  assert.equal(await said.textContent(), 'Blocked');
  assert.ok(await field.evaluate(el => el === document.activeElement));
  assert.match(await field.inputValue(), / Also$/);
  await page.close();

  const phone = await open({ width: 390, height: 844 }, true);
  garden.report('design', 'Working', 'The printer works again.');
  await everyState(phone);
  await show(phone, 'review');
  const small = parts(phone);
  await small.card.waitFor();
  for (const target of await small.sheet.locator('.lead-action, .pull-card > button, .then-task, #open-rules, .task-disclosure summary, .sheet-toolbar button').all()) {
    const box = (await target.boundingBox())!;
    assert.ok(box.height >= 44 && box.width >= 44, `${await target.evaluate(el => el.outerHTML.slice(0, 80))} ${box.width}x${box.height}`);
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  server.close();
  garden.close();
  rmSync(dir, { recursive: true, force: true });
}
