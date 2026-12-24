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
import { postNotice, pending } from '../follow/work.js';
import { more } from './smoke-more.js';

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
const { server, url } = await startFixtureServer(store, resolve(process.env.CANVAS_DIST ?? 'v2/canvas/dist'), 0,
  undefined, undefined, undefined, undefined, undefined, undefined, inbox, file);
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ hasTouch: true });
  page.setDefaultTimeout(6000);
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  postNotice(file, { id: 'other', space: 'release', task: 'baseline', kind: 'ready', message: 'Private release' });
  postNotice(file, { id: 'here', space: 'canvas', task: 'keyboard', kind: 'ready', message: 'Build ready' });
  let requests = 0;
  page.on('request', r => { if (r.url().endsWith('/diagnostics')) requests++; });
  await page.goto(url + '/#canvas');
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const panel = page.locator('.diagnostics');
  await button('Activity').waitFor();
  assert.equal(requests, 0);
  await button('Activity').click();
  await button('This space').click();
  await button('Raw log').click();
  await panel.getByText(/Build ready/).waitFor();
  const line = panel.locator('.log-line').filter({ hasText: 'Build ready' }).first();
  assert.doesNotMatch(await panel.innerText(), /Private release|Compare placement/);
  assert.equal(await panel.locator('.pr-reference a').getAttribute('href'), 'https://github.com/demo/release/pull/42');
  pulls.observe(ref, { ...pulls.get(ref)!.observation!, at: 2 });
  store.report({ itemId: 'keyboard', spaceId: 'canvas', revision: 0, stage: 'Working', agent: 'Tester', note: 'Live update' });
  await panel.getByText(/Live update/).waitFor();
  await panel.getByText(/Last checked/).waitFor();
  assert.ok(await panel.locator('.log-icon[data-tone=agent] svg').count() > 0);
  for (const source of ['Plan', 'Space']) {
    const entry = panel.locator('.log-line[data-source=' + source + '] .log-message').first();
    assert.match(await entry.innerText(), new RegExp('^.+ · ' + source + ' r[0-9]+'));
  }
  assert.equal(await panel.locator('[data-source=PR] b, [data-source=Agent] b').count(), 0);
  await panel.getByRole('searchbox').fill('Live update');
  assert.equal(await panel.locator('.log-line').count(), 1);
  // Reading the log marks nothing as seen. Opening a task does, after a moment.
  assert.equal(pending(file).unread, 2);
  await panel.getByRole('link').click();
  await page.locator('.sheet').waitFor();
  await page.locator('.lead-note time[datetime]').waitFor();
  assert.equal(new URL(page.url()).hash, '#canvas?task=keyboard');
  // Closing the task comes back to the log and its filter.
  await page.keyboard.press('Escape');
  await panel.waitFor();
  assert.equal(await panel.getByRole('searchbox').inputValue(), 'Live update');
  // Only the precise handoff receives review context. A sibling can continue
  // while the operator considers it, without moving or selecting a task.
  await panel.getByRole('searchbox').fill('Check alignment');
  const viewport = page.locator('.react-flow__viewport');
  const transform = await viewport.evaluate(el => getComputedStyle(el).transform);
  const before = page.url();
  store.report({ itemId: 'keyboard', spaceId: 'canvas', revision: 1, stage: 'Review',
    agent: 'Tester', note: 'Waiting for feedback',
    review: { reviewer: 'operator', check: 'Check alignment', evidence: 'layout.fixture' } });
  store.report({ itemId: 'shared-layout', spaceId: 'canvas', revision: 0, stage: 'Working',
    agent: 'Peer', note: 'Independent work' });
  await panel.getByText(/Operator review · Check alignment · layout.fixture/).waitFor();
  assert.equal(await panel.locator('.log-line').count(), 1);
  await panel.getByRole('searchbox').fill('Independent work');
  await panel.getByText(/Peer · Working/).waitFor();
  assert.equal(await viewport.evaluate(el => getComputedStyle(el).transform), transform);
  assert.equal(page.url(), before);
  await panel.getByRole('searchbox').fill('Check alignment');
  await panel.getByRole('link').click();
  await page.getByRole('region', { name: 'Review details' }).getByText('Check alignment').waitFor();
  const progress = page.locator('.lead');
  assert.match(await progress.innerText(), /Waiting for your review\s+Tester asked/);
  assert.doesNotMatch(await progress.innerText(), /Owner|Peer/);
  await page.keyboard.press('Escape');
  await panel.waitFor();
  await button('Close activity').click();
  const count = requests;
  await page.waitForTimeout(2200);
  assert.equal(requests, count);
  await button('Activity').click();
  await panel.waitFor();
  // The open task above may have marked its changes as seen. This one is new.
  postNotice(file, { id: 'later', space: 'canvas', task: 'keyboard', kind: 'ready', message: 'Later build' });
  await page.reload();
  await button('Activity').waitFor();
  assert.equal(await panel.count(), 0);
  await more(page, 'Mark all as seen in Canvas workshop');
  await page.locator('.overflow-trigger:focus').waitFor();
  assert.equal(pending(file).unread, 1);
  await page.setViewportSize({ width: 360, height: 690 });
  await button('Activity').click();
  await panel.getByText(/Build ready/).waitFor();
  // Long lines wrap. Nothing is cut off.
  assert.ok(await line.locator('.log-message').evaluate(el => el.scrollWidth <= el.clientWidth && el.clientHeight > 26));
  assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().bottom <= innerHeight));
  const checkEdges = async () => assert.ok(await panel.evaluate(el => {
    const box = el.getBoundingClientRect();
    const bar = el.querySelector('.log-tools')!.getBoundingClientRect();
    return bar.left === box.left && bar.right === box.right && bar.top === box.top + el.clientTop;
  }));
  await checkEdges();
  await button('Close activity').click();
  await page.setViewportSize({ width: 1280, height: 900 });
  let offset = 0;
  await page.route('**/api/spaces/canvas/diagnostics', route => route.fulfill({
    json: { unavailable: [], lines: Array.from({ length: 400 }, (_, i) => ({
      key: String(i + offset), source: 'Agent', space: 'canvas', text: 'Event ' + (i + offset), tasks: [],
    })) },
  }));
  await button('Activity').click();
  await panel.getByText('Event 399', { exact: true }).waitFor();
  await checkEdges();
  const middle = panel.getByText('Event 200', { exact: true });
  await middle.evaluate(el => el.closest('.log-line')!.scrollIntoView());
  await button('Latest').waitFor();
  const y = (await middle.boundingBox())!.y;
  offset = 20;
  // Older lines retire and new ones arrive, but the reader stays at the same line.
  await panel.getByText('Event 419', { exact: true }).waitFor();
  assert.equal((await middle.boundingBox())!.y, y);
  await button('Latest').click();
  await page.waitForFunction(() => { const el = document.querySelector('.log-lines')!; return el.scrollTop > 0 && el.scrollHeight - el.clientHeight - el.scrollTop < 2; });
  await panel.getByRole('searchbox').fill('Event 234');
  await panel.getByText('Event 234', { exact: true }).waitFor();
  assert.equal(await panel.locator('.log-line').count(), 1);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  server.close();
  db.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
