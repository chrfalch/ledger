// Real guarded canvas route and private workflow store on disposable data.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { workflow } from '../procedures/shared.js';
import { openFixture } from '../server/fixture.js';
import { startFixtureServer } from '../server/server.js';

const dir = mkdtempSync(join(tmpdir(), 'workflow-canvas-'));
const store = openFixture(dir);
const repo = 'team/project';
store.apply({
  action: 'rename-space',
  operation: 'repos',
  spaceId: 'canvas',
  title: 'Canvas',
  revision: 1,
  repositories: [repo],
});
const scope = { repo, role: 'reviewer', context: 'sdk-duty' };
function call(action: string, args: object, operator = 'operator') {
  return workflow(join(dir, 'workflows.sqlite'), operator, [repo], {
    ...scope,
    context: operator === 'operator' ? scope.context : 'private',
    action,
    ...args,
  });
}
function teach(steps: string[], operator = 'operator') {
  const result = call('propose', { steps }, operator);
  assert.ok('ticket' in result);
  call('decide', { answer: 'OK', ticket: result.ticket }, operator);
}
teach(['triage', 'approvals']);
teach(['check-backport', 'triage']);
teach(['reply'], 'another');
const { server, url } = await startFixtureServer(
  store,
  resolve(process.env.CANVAS_DIST ?? 'v2/canvas/dist'),
  0,
  undefined,
  undefined,
  undefined,
  undefined,
  undefined,
  undefined,
  undefined,
  undefined,
  undefined,
  join(dir, 'planning-grants.json'),
);
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(4500);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  let calls = 0;
  page.on('request', (r) => {
    if (r.url().endsWith('/workflows')) calls++;
  });
  const dialog = page.getByRole('dialog', { name: 'Workflows' });
  const button = (name: string) => dialog.getByRole('button', { name, exact: true });
  const more = page.getByRole('button', { name: 'More options' });
  async function open() {
    await more.click();
    await page.getByRole('button', { name: 'Workflows', exact: true }).click();
    await dialog.locator('.workflow-row').click();
  }
  await page.goto(url + '/#canvas');
  await more.waitFor();
  assert.equal(calls, 0);
  await open();
  await dialog.getByText(/Current · v2/).waitFor();
  assert.doesNotMatch(await dialog.innerText(), /Draft replies/);
  assert.match(await dialog.innerText(), /Removed · Check required approvals/);
  await button('Disable suggestions').click();
  await button('Cancel').click();
  await dialog.getByText(/Current · v2/).waitFor();
  await button('Restore v1').click();
  await button('Confirm restore').waitFor();
  teach(['review']);
  await button('Confirm restore').click();
  await dialog.getByRole('alert').waitFor();
  assert.equal(await button('Confirm restore').count(), 0);
  await button('Reload').click();
  await dialog.getByText(/Current · v3/).waitFor();
  teach(['review', 'rereview']);
  await button('Disable suggestions').click();
  await dialog
    .getByRole('alert')
    .filter({ hasText: /changed/ })
    .waitFor();
  assert.equal(await button('Confirm disable').count(), 0);
  await button('Reload').click();
  await dialog.getByText(/Current · v4/).waitFor();
  await button('Disable suggestions').click();
  await button('Confirm disable').click();
  await dialog.getByText(/Current · v5 · Suggestions disabled/).waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  // Native dialog close is dispatched after the dialog becomes hidden.
  await more.and(page.locator(':focus')).waitFor();
  await page.setViewportSize({ width: 360, height: 740 });
  await open();
  await button('Restore v1').click();
  await button('Confirm restore').waitFor();
  assert.ok(
    await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth && el.clientWidth <= window.innerWidth),
  );
  await button('Confirm restore').click();
  await dialog.getByText(/Current · v6 · Restored from v1/).waitFor();
  const data = call('history', {});
  assert.ok('current' in data);
  assert.deepEqual(data.current?.steps, ['triage', 'approvals']);
  await button('All workflows').click();
  await dialog.locator('.workflow-row').waitFor();
  await button('Close workflows').click();
  await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  server.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
