// Run against the built canvas and isolated SQLite stores.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { openFixture } from '../server/fixture.js';
import { startFixtureServer } from '../server/server.js';
import { postNotice, pending } from '../follow/work.js';

const dir = mkdtempSync(join(tmpdir(), 'changed-tasks-'));
const store = openFixture(dir);
const file = join(dir, 'work-inbox.sqlite');
const { server, url } = await startFixtureServer(store, resolve('v2/canvas/dist'), 0,
  undefined, undefined, undefined, undefined, undefined, undefined, undefined, file);
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  const n = { id: 'one', space: 'canvas', task: 'keyboard', kind: 'question', message: 'Which branch?' } as const;
  postNotice(file,n);
  postNotice(file,{ ...n, id: 'two', kind: 'ready', message: 'Build ready' });
  postNotice(file,{ ...n, id: 'three', task: 'shared-layout' });
  await page.goto(url + '/#canvas');
  const menu = page.locator('.space-trigger');
  assert.equal(await menu.locator('.change-dot').textContent(), '2');
  assert.equal(await page.locator('.card:has(#card-keyboard) > .change-dot').textContent(), '1');
  assert.ok(Math.abs((await menu.locator('.change-dot').boundingBox())!.height - 14) < 0.5);
  await menu.click();
  const count = page.locator('.space-option[aria-current=true] .change-dot');
  await count.getByText('changed tasks').waitFor();
  assert.equal(await count.innerText().then(x => parseInt(x)), 2);
  await page.keyboard.press('Escape');
  await page.locator('#card-keyboard').click();
  await page.getByText(/Build ready/).waitFor();
  await page.waitForResponse(r => r.url().endsWith('/changes/seen') && r.ok()).catch(() => {
    assert.equal(pending(file).unread, 1);
  });
  assert.equal(pending(file).questions, 2);
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 375, height: 730 });
  await menu.click();
  await page.locator('.space-option[aria-current=true] .change-dot').filter({ hasText: /^1/ }).waitFor();
  const cleared = page.waitForResponse(r => r.url().endsWith('/changes/seen') && r.ok());
  await page.getByRole('button', { name: 'Mark all as seen in this space' }).click();
  await cleared;
  await page.keyboard.press('Escape');
  await menu.locator('.change-dot').waitFor({ state: 'detached' });
  assert.equal(pending(file).unread, 0);
  assert.equal(pending(file).questions, 2);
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
    await page.getByRole('button', { name: step, exact: true }).click();
    const relativeSize = await badge.evaluate(el => {
      const title = el.parentElement!.querySelector('strong')!;
      const scale = title.getBoundingClientRect().height / parseFloat(getComputedStyle(title).lineHeight);
      return el.getBoundingClientRect().height / (scale * parseFloat(getComputedStyle(title).fontSize));
    });
    assert.ok(Math.abs(relativeSize - 1) < 0.03, String(relativeSize));
  }
  await page.locator('#card-keyboard').click();
  await page.locator('.changed-children').getByText(/ios ready/).waitFor();
  assert.equal(pending(file).unread, 2);
  const readChild = page.waitForResponse(r => r.url().endsWith('/changes/seen') && r.ok());
  await page.locator('.changed-children button').filter({ hasText: 'ios ready' }).click();
  await readChild;
  assert.equal(pending(file).unread, 1);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  server.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
