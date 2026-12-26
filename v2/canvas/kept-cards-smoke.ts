// The canvas only draws a card again when its data changed. A card that was kept, also one
// outside the view, must still follow the board and act on the current page.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { chromium } from 'playwright';
import { PlanningStore } from '../core/planning.js';
import { startFixtureServer } from '../server/server.js';

const store = PlanningStore.memory();
const spaceId = 'long';
let operation = 0;
const op = () => 'op-' + operation++;
store.apply({ action: 'create-space', operation: op(), spaceId, title: 'Long board' });
// A chain gives one column, so the last card is far below the view.
const ids = Array.from({ length: 30 }, (_, i) => 'step-' + String(i).padStart(2, '0'));
ids.forEach((id, i) => {
  store.createAndPlace({ action: 'create', operation: op(), id, kind: 'task', title: 'Chain ' + id }, spaceId, op());
  if (i) store.apply({ action: 'add-dependency', operation: op(), taskId: id, dependsOn: ids[i - 1], revision: 0 });
});
const [first] = ids, last = ids.at(-1)!, before = ids.at(-2)!;
const rename = (id: string, title: string) =>
  store.apply({ action: 'rename', operation: op(), id, revision: store.get(id)!.revision, title });

const { server, url } = await startFixtureServer(store, resolve(process.env.CANVAS_DIST ?? 'v2/canvas/dist'), 0);
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(9000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/api/changes', route => route.fulfill({ json: { references: [], details: [],
    spaces: [{ space: spaceId, items: [{ task: first, work: 1, pr: 0 }] }] } }));
  const card = (id: string) => page.locator(`[data-id="${id}"] .card`);
  const inView = (id: string) => card(id).evaluate(el => {
    const r = el.getBoundingClientRect(), b = el.closest('.react-flow')!.getBoundingClientRect();
    return r.top >= b.top && r.bottom <= b.bottom && r.left >= b.left && r.right <= b.right;
  });
  const places = () => page.locator('.react-flow__node').evaluateAll(els => els.map(e => (e as HTMLElement).style.transform));
  await page.goto(url + '/#' + spaceId);
  await card(first).waitFor();
  await page.waitForTimeout(500);
  assert.equal(await page.locator('.card').count(), ids.length, 'Every card stays in the page');
  assert.equal(await page.locator('.react-flow__edge').count(), ids.length - 1);
  assert.equal(await inView(last), false);

  // The badge sits on the corner, outside the box of the node, and takes clicks there.
  await card(first).locator('.change-dot').waitFor();
  assert.ok(await card(first).evaluate(el => {
    const dot = el.querySelector('.change-dot')!, r = dot.getBoundingClientRect(), box = el.getBoundingClientRect();
    return r.top < box.top - 4 && dot.contains(document.elementFromPoint(r.left + r.width / 2, r.top + 2));
  }), 'The node does not cut off its badge');

  // A changed card outside the view shows its highlight when it comes into view.
  const layout = await places();
  store.report({ spaceId, itemId: last, revision: 0, agent: 'Test', stage: 'Working', note: 'Started' });
  await page.waitForFunction(id => document.querySelector(`[data-id="${id}"] .card`)!.getAnimations().some(a => a.id === 'attention'), last);
  assert.equal(await card(last).getAttribute('data-state'), 'working');
  assert.deepEqual(await places(), layout, 'No card moves');

  // Kept cards still follow a name they show from another task.
  rename(before, 'Renamed prerequisite');
  await card(before).getByText('Renamed prerequisite').waitFor({ state: 'attached' });
  assert.equal(await page.locator(`[role=button][data-to="${last}"]`).getAttribute('aria-label'), `Chain ${last} waits for Renamed prerequisite`);

  // Browser find and the keyboard reach it.
  const find = () => page.evaluate(text => (window as unknown as { find(text: string): boolean }).find(text), 'Chain ' + last);
  assert.equal(await find(), true, 'Browser find reaches a card outside the view');
  await page.reload();
  await card(first).waitFor();
  await page.waitForTimeout(500);
  await card(before).locator('.content').evaluate(el => (el as HTMLElement).focus({ preventScroll: true }));
  const reached: (string | undefined)[] = [];
  for (let i = 0; i < 8; i++) {
    await page.keyboard.press('Tab');
    reached.push(await page.evaluate(() => document.activeElement?.id));
  }
  assert.ok(reached.includes('card-' + last), 'Tab goes on to the next card outside the view');

  // A link reveals its card beside the open task, and closing returns.
  await page.goto('about:blank');
  await page.goto(url + '/#' + spaceId + '?task=' + last);
  await page.locator('.details-sheet #heading').waitFor();
  await page.waitForFunction(id => {
    const r = document.getElementById('card-' + id)?.getBoundingClientRect();
    return r && r.top >= 0 && r.bottom <= innerHeight;
  }, last);

  // An action on a card that was kept uses the current page, not the one it was first drawn in.
  await page.keyboard.press('Escape');
  await page.locator('.details-sheet').waitFor({ state: 'detached' });
  await card(first).getByRole('button', { name: 'Bookmark', exact: true }).click();
  await card(first).getByRole('button', { name: 'Remove bookmark', exact: true }).click();
  await card(first).getByRole('button', { name: 'Bookmark', exact: true }).waitFor();
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  server.close();
  store.close();
}
