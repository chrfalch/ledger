// Exercise receipt changes while a preview stays open without waiting on an external observer.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { openFixture } from '../server/fixture.js';
import { startFixtureServer } from '../server/server.js';
import { chooseStates } from './smoke-more.js';

const dir = mkdtempSync(join(tmpdir(), 'attention-'));
const store = openFixture(dir);
const { server, url } = await startFixtureServer(store, resolve(process.env.CANVAS_DIST ?? 'v2/canvas/dist'));
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(9000);
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  let current = 1;
  const group = (id: number) => ({
    space: 'canvas', items: [{ task: 'shared-layout', work: 4, pr: 0, attention: [id] }],
  });
  store.report({ spaceId: 'release', itemId: 'baseline', revision: 0, agent: 'Claude', stage: 'Waiting', note: 'Two ways.', needs: 'Choose one' });
  const events = [
    { kind: 'ready', label: 'Ready', text: 'All prerequisites verified.' },
    { kind: 'decision', label: 'Decision', text: 'Review the evidence.' },
    { kind: 'blocked', label: 'Blocked', text: 'A prerequisite reopened.' },
  ];
  await page.route('**/api/changes**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/changes/seen') {
      current = 0;
      return route.fulfill({ json: { seen: true } });
    }
    const spaces = current ? [group(current), { ...group(current), space: 'release' }] : [];
    const details = current && path.endsWith('/shared-layout') ? [
      { ...events[current - 1], observedAt: Date.now() },
      { kind: 'question', label: 'question', text: 'Which platform?' },
    ] : [];
    return route.fulfill({ json: { spaces, details } });
  });
  await page.goto(url + '/#canvas');
  const menu = page.locator('.space-trigger');
  await menu.locator('.change-dot').waitFor();
  const desktop = page.viewportSize()!;
  for (const viewport of [{ width: 375, height: 730 }, desktop]) {
    await page.setViewportSize(viewport);
    await page.locator('.phone-bar').waitFor({ state: viewport.width === 375 ? 'visible' : 'detached' });
    const { dx, dy, inside, unclipped, touch, shown, hidden } = await menu.evaluate(button => {
      const dot = button.querySelector<HTMLElement>('.change-dot')!;
      const corner = button.getBoundingClientRect();
      const r = dot.getBoundingClientRect();
      const [shown, hidden] = ['', 'none'].map(display => {
        dot.style.display = display;
        return ['.space-title', '.space-caret'].map(selector => {
          const { x, y, width } = button.querySelector(selector)!.getBoundingClientRect();
          return { x, y, width };
        });
      });
      dot.style.display = '';
      let unclipped = true;
      for (let el: Element | null = button; el; el = el.parentElement) {
        const box = el.getBoundingClientRect();
        if (getComputedStyle(el).overflow !== 'visible' && (r.x < box.x || r.y < box.y)) unclipped = false;
      }
      const middle = corner.y + corner.height / 2;
      return {
        dx: r.x + r.width / 2 - corner.x, dy: r.y + r.height / 2 - corner.y,
        inside: r.x >= 0 && r.y >= 0, unclipped, shown, hidden,
        touch: [-21, 21].every(y => button.contains(document.elementFromPoint(corner.x + 20, middle + y))),
      };
    });
    assert.ok(Math.abs(dx) < 1 && Math.abs(dy) < 1, `Center the space dot on the corner: ${dx}, ${dy}`);
    assert.ok(inside && unclipped, 'Show the whole space dot');
    assert.deepEqual(shown, hidden, 'The space dot takes no layout space');
    if (viewport.width === 375) assert.ok(touch, 'Keep the 44px touch target');
  }
  await menu.click();
  assert.deepEqual(await page.locator('.space-option .change-dot').allTextContents(), ['1']);
  assert.equal(await page.locator('.space-option .unseen-dot').count(), 1);
  await page.keyboard.press('Escape');
  await chooseStates(page);
  await page.getByRole('button', { name: 'Select none' }).click();
  await page.keyboard.press('Escape');
  const badge = page.locator('.card:has(#card-shared-layout) > .change-dot');
  await badge.hover();
  assert.equal(await badge.innerText(), '1');
  const preview = page.locator('.change-preview');
  await preview.getByText('Ready', { exact: true }).waitFor();
  await preview.getByText(events[0].text).waitFor();
  await preview.getByText('Which platform?').waitFor();
  current = 2;
  await preview.getByText('Decision needed', { exact: true }).waitFor();
  await preview.getByText(events[1].text).waitFor();
  current = 3;
  await preview.getByText('Blocked', { exact: true }).waitFor();
  await preview.getByText(events[2].text).waitFor();
  await page.keyboard.press('Escape');
  const seen = page.waitForRequest(r => r.url().endsWith('/changes/seen'));
  await page.locator('#card-shared-layout').click();
  const changes = page.locator('.whats-new');
  await changes.getByText('Blocked', { exact: true }).waitFor();
  await changes.getByText(events[2].text).waitFor();
  await changes.getByText('Which platform?').waitFor();
  assert.deepEqual((await seen).postDataJSON(), group(3));
  await badge.waitFor({ state: 'detached' });
  await menu.click();
  await page.locator('.space-option').first().waitFor();
  await page.locator('.space-option .unseen-dot').waitFor({ state: 'detached' });
  await page.keyboard.press('Escape');
  await page.locator('.space-option').first().waitFor({ state: 'detached' });
  await page.keyboard.press('Escape');
  await page.locator('#card-shared-layout').waitFor({ state: 'detached' });
  // Exercise the actual planner, changes endpoint and automatic resolution too.
  await page.unrouteAll();
  store.apply({ action: 'add-dependency', taskId: 'shared-layout', dependsOn: 'keyboard',
    operation: 'attention-dependency', revision: 0 });
  store.report({ spaceId: 'canvas', itemId: 'keyboard', agent: 'Agent', stage: 'Verified',
    revision: 0, note: 'Checked' });
  await page.reload();
  await badge.hover();
  await preview.getByText('All prerequisite tasks verified').waitFor();
  assert.equal(await page.locator('.card:has(#card-keyboard) > .change-dot').count(), 0);
  store.report({ spaceId: 'canvas', itemId: 'shared-layout', agent: 'Agent', stage: 'Working',
    revision: 0, note: 'Started' });
  await badge.waitFor({ state: 'detached' });
  assert.deepEqual(store.attention(), []);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  server.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
