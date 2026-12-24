// Run against the built canvas and isolated SQLite stores.
import { DatabaseSync } from 'node:sqlite';
import { FollowStore } from '../follow/store.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { openFixture } from '../server/fixture.js';
import { startFixtureServer } from '../server/server.js';

const dir = mkdtempSync(join(tmpdir(), 'changed-tasks-'));
const store = openFixture(dir);
const file = join(dir, 'work-inbox.sqlite');
const inbox = join(dir, 'pr-inbox.sqlite');
const db = new DatabaseSync(inbox);
const pulls = new FollowStore(db);
const ref = { repoId: 'R_1', repo: 'demo/release', number: 42 };
const link = 'https://github.com/demo/release/pull/42';
const spaceId = 'canvas', parentId = 'keyboard', taskId = 'compile';
store.apply({ action: 'create-row', operation: 'row', parentId, rowId: taskId, revision: 0, title: 'Compile' });
store.promoteAndPlace({ action: 'promote-row', operation: 'promote', parentId, rowId: taskId,
  revision: 1, childId: taskId }, spaceId, 'place');
store.apply({ action: 'update-placement', operation: 'collapse', spaceId, itemId: parentId,
  revision: store.getPlacement(spaceId, parentId)!.revision, folded: true, bookmarked: false, position: { x: 0, y: 0 } });
store.applyPrRequirement({ action: 'link-pr', operation: 'link', spaceId, taskId,
  kind: 'delivery', revision: 0, pr: { forge: 'github.com', ...ref }, base: 'main' });
store.applyPrRequirement({ action: 'set-pr-handoff', operation: 'done', spaceId, taskId,
  revision: 0, localWorkComplete: true });
pulls.follow(ref);
pulls.observe(ref, { at: Date.now(), head: 'a'.repeat(40), state: 'closed', draft: false, merged: false,
  base: 'main', checks: 'SUCCESS', reviews: 'digest', comments: 'none' });
const { server, url } = await startFixtureServer(store, resolve(process.env.CANVAS_DIST ?? 'v2/canvas/dist'), 0,
  undefined, undefined, undefined, undefined, undefined, undefined, inbox, file);
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(url + '/#canvas');
  const filter = page.getByRole('button', { name: /^Task state:/ });
  await filter.click();
  await page.getByRole('button', { name: 'Select none' }).click();
  await page.keyboard.press('Escape');
  const badge = page.locator('.card:has(#card-keyboard) > .change-dot');
  await badge.hover();
  const reason = /closed without merging/i;
  const preview = page.locator('.change-preview');
  await preview.getByText(reason).waitFor();
  assert.equal(await preview.getByRole('link').getAttribute('href'), link);
  assert.equal(await page.locator('#card-compile').count(), 0);
  await page.keyboard.press('Escape');
  await page.locator('#card-keyboard').click();
  const child = page.locator('.changed-children button').filter({ hasText: reason });
  await child.waitFor();
  assert.equal(await child.getByRole('link').count(), 0);
  const seen = page.waitForResponse(r => r.url().endsWith('/changes/seen') && r.ok());
  await child.click();
  await seen;
  const changes = page.locator('.whats-new');
  await changes.getByText(reason).waitFor();
  assert.equal(await changes.locator('.pr-reference a').getAttribute('href'), link);
  await badge.waitFor({ state: 'detached' });
  const lead = page.locator('.lead-box');
  await lead.getByRole('heading', { name: 'Blocked', exact: true }).waitFor();
  assert.equal(await page.getByRole('group', { name: 'Pull requests' }).count(), 0);
  await lead.getByText(/which is folded\. Unfold that one to see/).waitFor();
  await page.keyboard.press('Escape');
  await filter.click();
  await page.getByRole('button', { name: 'Select all' }).click();
  await page.keyboard.press('Escape');
  const parent = page.locator('.react-flow__node[data-id=keyboard]');
  await parent.getByTitle('Unfold', { exact: true }).click();
  await page.locator('.react-flow__node[data-id=compile]').getByText('Blocked', { exact: true }).waitFor();
  await page.locator('#card-compile').click();
  const requirements = page.getByRole('group', { name: 'Pull requests' });
  await requirements.getByText(reason).waitFor();
  await lead.getByRole('heading', { name: /^Blocked by #\d+$/ }).waitFor();
  await lead.getByText(/was closed without being merged\./).waitFor();
  assert.equal(await lead.getByRole('link', { name: 'Open PR' }).getAttribute('href'), link);
  assert.equal(await requirements.locator('.pr-reference a').getAttribute('href'), link);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Activity', exact: true }).click();
  await page.getByRole('button', { name: 'Raw log' }).click();
  const line = page.locator('.log-line').filter({ hasText: reason }).first();
  assert.equal(await line.locator('.pr-reference a').getAttribute('href'), link);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  server.close();
  db.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
