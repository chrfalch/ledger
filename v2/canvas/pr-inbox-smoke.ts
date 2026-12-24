// Run against the built canvas and isolated SQLite stores.
import { DatabaseSync } from 'node:sqlite';
import { FollowStore } from '../follow/store.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { openFixture } from '../server/fixture.js';
import { add } from './smoke-add.js';
import { startFixtureServer } from '../server/server.js';
import { postNotice, pending, recordReceipt, answerNotice } from '../follow/work.js';
import { chooseStates } from './smoke-more.js';

const dir = mkdtempSync(join(tmpdir(), 'changed-tasks-'));
const store = openFixture(dir);
const file = join(dir, 'work-inbox.sqlite');
const inbox = join(dir, 'pr-inbox.sqlite');
const db = new DatabaseSync(inbox);
const pulls = new FollowStore(db);
const ref = { repoId: 'R_1', repo: 'demo/release', number: 42 };
pulls.follow(ref, 'keyboard');
pulls.observe(ref, { at: 1, head: 'abc12345', state: 'open', draft: true, checks: 'FAILURE',
  reviews: 'digest', reviewStates: ['CHANGES_REQUESTED'], comments: 'none' });
const { server, url } = await startFixtureServer(store, resolve('v2/canvas/dist'), 0,
  undefined, undefined, undefined, undefined, undefined, undefined, inbox, file);
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ hasTouch: true });
  page.setDefaultTimeout(6000);
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  const n = { id: 'one', space: 'canvas', task: 'keyboard', kind: 'question', message: 'Which branch?' } as const;
  const cursor = Number(postNotice(file,n)!.cursor);
  postNotice(file,{ ...n, id: 'two', kind: 'ready', message: 'Build ready' });
  postNotice(file,{ ...n, id: 'three', task: 'shared-layout' });
  // Another space has something that needs the operator.
  store.apply({ action: 'create-space', operation: 'names', spaceId: 'names', title: 'Names' });
  store.createAndPlace({ action: 'create', operation: 'ask', id: 'ask', kind: 'task', title: 'Pick a name' }, 'names', 'ask-place');
  store.report({ spaceId: 'names', itemId: 'ask', revision: 0, agent: 'Claude', stage: 'Waiting', note: 'Two names left.', needs: 'Choose a name' });
  await page.goto(url + '/#canvas');
  const menu = page.locator('.space-trigger');
  assert.equal(await menu.locator('.change-dot').textContent(), '');
  assert.equal(await page.locator('.card:has(#card-keyboard) > .change-dot').textContent(), '1');
  const indicator = (await menu.locator('.change-dot').boundingBox())!;
  assert.ok(indicator.height >= 6 && indicator.height <= 9 && indicator.height === indicator.width);
  const dot = page.locator('.card:has(#card-keyboard) > .change-dot');
  const tip = page.locator('.change-preview');
  await page.locator('#card-keyboard').focus();
  await page.keyboard.press('Shift+Tab');
  await tip.getByText('Build ready').waitFor();
  assert.equal(await tip.locator('button, a').count(), 0);
  await page.keyboard.press('Escape');
  await tip.waitFor({ state: 'detached' });
  assert.ok(await dot.evaluate(el => el === document.activeElement));
  await dot.hover();
  await tip.getByText('Build ready').waitFor();
  await tip.getByText('Changes requested').waitFor();
  await tip.getByText('Draft', { exact: true }).waitFor();
  await tip.getByText('Checks failed').waitFor();
  assert.equal(await tip.locator('a').count(), 0);
  await dot.click();
  await page.mouse.move(1, 1);
  await page.waitForTimeout(250);
  assert.ok(await tip.isVisible());
  await page.keyboard.press('Escape');
  await tip.waitFor({ state: 'detached' });
  await dot.click();
  await dot.click();
  await tip.waitFor({ state: 'detached' });
  assert.equal(pending(file).unread, 3);
  assert.equal(await page.locator('.sheet').count(), 0);
  await menu.click();
  const checkAlignment = async () => {
    const positions = await page.locator('.space-option .unseen-dot').evaluateAll(dots =>
      dots.map(dot => dot.getBoundingClientRect().right));
    assert.equal(positions.length, 2);
    assert.ok(Math.abs(positions[0] - positions[1]) < 1, 'The current space keeps its dot in the same column');
  };
  await checkAlignment();
  // The number counts what needs the operator. Updates get the quiet dot.
  assert.deepEqual(await page.locator('.space-option .change-dot').allTextContents(), ['1']);
  assert.equal(await page.locator('.space-option', { hasText: 'Names' }).getAttribute('aria-description'), '1 needs you');
  assert.equal(await page.locator('.space-option[aria-current=true]').getAttribute('aria-description'), '2 tasks with unseen changes');
  await page.keyboard.press('Escape');
  await chooseStates(page);
  await page.getByRole('button', { name: 'Select none' }).click();
  await page.keyboard.press('Escape');
  await page.locator('#card-inbox').waitFor({ state: 'detached' });
  await page.locator('#card-keyboard').click();
  await page.getByText(/Build ready/).waitFor();
  await page.locator('.whats-new').getByText('Awaiting answer').waitFor();
  assert.equal(await page.locator('.whats-new .pr-reference a').getAttribute('href'), 'https://github.com/demo/release/pull/42');
  await page.waitForResponse(r => r.url().endsWith('/changes/seen') && r.ok()).catch(() => {
    assert.equal(pending(file).unread, 1);
  });
  await page.locator('#card-keyboard').waitFor({ state: 'detached' });
  assert.equal(await page.locator('.card').count(), 1);
  await page.locator('#card-shared-layout').waitFor({ state: 'attached' });
  await page.locator('[data-details=activity] > summary').click();
  await page.getByRole('button',{name:'Past updates'}).click();
  await page.getByLabel('Update history filter').selectOption('questions');
  await page.locator('.update-history').getByText('Which branch?').waitFor();
  const history = page.locator('.update-history');
  const journal = page.getByLabel('Update history filter');
  await history.getByText('Waiting for an answer').waitFor();
  await journal.selectOption('since');
  await history.locator('.update-entry').first().waitFor();
  await journal.selectOption('tree');
  await history.locator('.update-entry').first().waitFor();
  await journal.selectOption('since');
  await history.getByText('No matching plan changes.').waitFor();
  recordReceipt(file, n.space, n.task, cursor, 'received');
  answerNotice(file, n.id, 'private-branch');
  recordReceipt(file, n.space, n.task, cursor, 'applied');
  await journal.selectOption('conversations');
  await history.getByText('Which branch?').waitFor();
  for (const status of ['Sent', 'Received', 'Answered', 'Applied'])
    await history.locator('.receipt-history').getByText(new RegExp('^' + status + ' ·')).waitFor();
  assert.doesNotMatch(await history.innerText(), /private-branch/);
  await journal.selectOption('pr');
  await page.locator('.update-history').getByText('Changes requested').waitFor();
  assert.equal(pending(file).questions, 1);
  await page.keyboard.press('Escape');
  await chooseStates(page);
  assert.equal(await page.locator('.state-option input:checked').count(), 0);
  await page.getByRole('button', { name: 'Select all' }).click();
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 375, height: 730 });
  await menu.click();
  await checkAlignment();
  const current = page.locator('.space-option[aria-current=true]');
  assert.equal(await current.getAttribute('aria-description'), '1 task with unseen changes');
  assert.ok(Math.abs((await page.locator('.space-option .change-dot').boundingBox())!.height - 14) < 0.5);
  const cleared = page.waitForResponse(r => r.url().endsWith('/changes/seen') && r.ok());
  assert.equal(await page.locator('.spaces-overlay').getByText(/Changed tasks|Mark all/).count(), 0);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'More options' }).click();
  await page.getByRole('button', { name: 'Mark all as seen in ' + store.view('canvas')!.space.title }).click();
  await cleared;
  await menu.click();
  await current.locator('.unseen-dot').waitFor({ state: 'detached' });
  assert.equal(await menu.locator('.change-dot').count(), 1, 'Seen is not the same as answered');
  await page.keyboard.press('Escape');
  assert.equal(pending(file).unread, 0);
  assert.equal(pending(file).questions, 1);
  for (const child of ['ios', 'notes']) {
    store.apply({ action: 'create-row', operation: 'row-' + child, parentId: 'keyboard',
      rowId: child, revision: 0, title: child });
    store.promoteAndPlace({ action: 'promote-row', operation: 'promote-' + child,
      parentId: 'keyboard', rowId: child, revision: 1, childId: child }, 'canvas', 'place-' + child);
    postNotice(file, { ...n, id: 'notice-' + child, task: child, message: child + ' ready' });
  }
  const placement = store.getPlacement('canvas', 'keyboard')!;
  store.apply({ action: 'update-placement', operation: 'collapse', spaceId: 'canvas',
    itemId: 'keyboard', revision: placement.revision, folded: true, bookmarked: false, position: { x: 0, y: 0 } });
  await page.reload();
  const badge = page.locator('.card:has(#card-keyboard) > .change-dot');
  assert.equal(await badge.textContent(), '2');
  for (const step of ['Zoom out', 'Zoom in']) {
    await page.mouse.move(240, 200); await page.keyboard.down("Control"); await page.mouse.wheel(0, step === "Zoom out" ? 25 : -25); await page.keyboard.up("Control"); await page.waitForTimeout(200);
    const sizes = await badge.evaluate(el => {
      const card = el.parentElement!;
      const style = getComputedStyle(card);
      const bounds = card.getBoundingClientRect();
      const scale = new DOMMatrix(getComputedStyle(el.closest('.react-flow__viewport')!).transform).a;
      const original = el.textContent;
      try {
        return ['2', '12', '123'].map(count => {
          el.textContent = count;
          const r = el.getBoundingClientRect();
          return {
            height: r.height / scale, width: r.width / scale,
            dx: (r.x + r.width / 2 - bounds.x) / scale - parseFloat(style.borderLeftWidth) / 2,
            dy: (r.y + r.height / 2 - bounds.y) / scale - parseFloat(style.borderTopWidth) / 2,
          };
        });
      } finally { el.textContent = original; }
    });
    for (const { height, dx, dy } of sizes) {
      // A 1.5px border may be snapped to 1px by the browser.
      assert.ok(Math.abs(height - 20) < .02 && Math.abs(dx) < .26 && Math.abs(dy) < .26, JSON.stringify(sizes));
    }
    assert.ok(Math.abs(sizes[0].width - 20) < .02 && sizes[1].width > 20 && sizes[2].width > sizes[1].width);
  }
  await badge.tap();
  await tip.getByText('ios ready').waitFor();
  await tip.getByText('notes ready').waitFor();
  const bounds = (await tip.boundingBox())!;
  assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 375 && bounds.y >= 0 && bounds.y + bounds.height <= 730);
  assert.equal(pending(file).unread, 2);
  assert.equal(await tip.locator('button, a').count(), 0);
  await badge.tap();
  await tip.waitFor({ state: 'detached' });
  await page.locator('#card-keyboard').click();
  await page.locator('.changed-children').getByText(/ios ready/).waitFor();
  assert.equal(pending(file).unread, 2);
  await add(page, 'https://example.org/first', 'Add as a link');
  await page.getByRole('button', { name: 'Edit link https://example.org/first' }).click();
  const link = page.getByRole('textbox', { name: 'Link', exact: true });
  await link.fill('https://example.org/draft');
  page.once('dialog', dialog => dialog.dismiss());
  await page.locator('.changed-children button').filter({ hasText: 'ios ready' }).click();
  assert.equal(await link.inputValue(), 'https://example.org/draft');
  assert.equal(pending(file).unread, 2);
  await page.locator('.description-edit').getByText('Cancel').click();
  // A title saves on the way out, so leaving asks nothing.
  await page.getByRole('button', { name: 'Edit title' }).press('Enter');
  await page.getByRole('textbox', { name: 'Title', exact: true }).fill('Keep this title');
  assert.equal(pending(file).unread, 2);
  const readChild = page.waitForResponse(r => r.url().endsWith('/changes/seen') && r.ok());
  await page.locator('.changed-children button').filter({ hasText: 'ios ready' }).click();
  await readChild;
  assert.equal(pending(file).unread, 1);
  await page.locator('#card-keyboard').getByText('Keep this title').waitFor();
  assert.equal(store.get('keyboard')!.title, 'Keep this title');
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  server.close();
  db.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
