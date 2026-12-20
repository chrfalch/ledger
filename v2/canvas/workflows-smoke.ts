// Real guarded canvas route and private workflow store on disposable data.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { preference } from '../preferences/store.js';
import { workflow } from '../procedures/shared.js';
import { openFixture } from '../server/fixture.js';
import { startFixtureServer } from '../server/server.js';

const dir = mkdtempSync(join(tmpdir(), 'workflow-canvas-'));
const store = openFixture(dir);
const repo = 'expo/expo';
store.apply({
  action: 'rename-space',
  operation: 'repos',
  spaceId: 'canvas',
  title: 'Canvas',
  revision: 1,
  repositories: [repo],
});
const scope = { repo, role: 'reviewer', context: 'baseline' };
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
    if (/\/(workflows|operator-preferences)$/.test(r.url())) calls++;
  });
  const dialog = page.getByRole('dialog', { name: 'Preferences & workflows' });
  const button = (name: string) => dialog.getByRole('button', { name, exact: true });
  const more = page.getByRole('button', { name: 'More options' });
  async function open() {
    await more.click();
    await page.getByRole('button', { name: 'Preferences & workflows', exact: true }).click();
    await button('Workflows').click();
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
  // SDK duty v1, reconstructed on the disposable store. No provider or GitHub calls.
  const original = ['triage', 'expo-bot', 'wait-review', 'review', 'check-backport'];
  const sdk = () => {
    const result = call('history', { context: 'sdk-duty' });
    assert.ok('current' in result && result.current);
    return result.current;
  };
  await button('New workflow').click();
  await dialog.getByLabel('Role', { exact: true }).fill('reviewer');
  await dialog.getByLabel('Context', { exact: true }).fill('sdk-duty');
  await button('Continue').click();
  for (const step of original) await dialog.getByLabel('Step to add').selectOption(step);
  await button('Preview').click();
  await button('Confirm save').click();
  await dialog.getByText(/Current · v1/).waitFor();
  assert.deepEqual(sdk().steps, original);
  for (const answer of ['Cancel', 'Confirm save']) {
    await button('Edit steps').click();
    await dialog.getByLabel('Step to add').selectOption('rereview');
    await button('Move step 6 up').click();
    await button('Preview').click();
    await button(answer).click();
    await button('Edit steps').waitFor();
    if (answer === 'Cancel') assert.equal(sdk().version, 1);
  }
  assert.deepEqual(sdk().steps, [...original.slice(0, 4), 'rereview', 'check-backport']);
  await button('Restore v1').click();
  await button('Confirm restore').click();
  await dialog.getByText(/Current · v3 · Restored from v1/).waitFor();
  assert.deepEqual(sdk(), { version: 3, steps: original, restoredFrom: 1 });
  await button('Preferences').click();
  const questions = dialog.getByRole('combobox', { name: 'Questions', exact: true });
  await questions.selectOption('widget');
  await button('Preview questions').click();
  await button('Cancel').click();
  await questions.waitFor();
  assert.equal(await questions.inputValue(), '');
  for (const value of ['widget', 'text']) {
    await questions.selectOption(value);
    await button('Preview questions').click();
    await button('Confirm save').click();
    await questions.waitFor();
    assert.equal(await questions.inputValue(), value);
  }
  await dialog.locator('summary').filter({ hasText: 'Version history' }).click();
  await button('Restore v1').click();
  await button('Confirm restore').click();
  await questions.waitFor();
  assert.equal(await questions.inputValue(), 'widget');
  assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth));
  const selectScope = dialog.getByRole('combobox', { name: 'Scope', exact: true });
  await selectScope.selectOption(repo);
  await dialog.getByText('Current · v0').waitFor();
  assert.match(await questions.innerText(), /Use global · Native widget/);
  await questions.selectOption('text');
  await button('Preview questions').click();
  await button('Confirm save').waitFor();
  // A second client changes the inherited defaults after this preview.
  const prefs = (input: object) =>
    preference(join(dir, 'operator-preferences.sqlite'), 'operator', [repo], input);
  const other = prefs({ action: 'propose', key: 'answers', value: 'brief' });
  assert.ok('ticket' in other);
  prefs({ action: 'decide', ticket: other.ticket, answer: 'OK' });
  await button('Confirm save').click();
  await dialog.getByRole('alert').filter({ hasText: /changed/i }).waitFor();
  await button('Reload').click();
  await dialog.getByText('Current · v0').waitFor();
  for (const value of ['text', '']) {
    await questions.selectOption(value);
    await button('Preview questions').click();
    await button('Confirm save').click();
    await questions.waitFor();
    assert.equal(await questions.inputValue(), value);
  }
  await dialog.locator('summary').filter({ hasText: 'Version history' }).click();
  await dialog.getByText('Matches current preferences').waitFor();
  await selectScope.selectOption('');
  await dialog.getByText('Current · v4').waitFor();
  assert.equal(await questions.inputValue(), 'widget');
  await button('Guidance').click();
  await button('Add guidance').click();
  const input = dialog.getByRole('textbox', {name:'Guidance', exact:true});
  await dialog.getByLabel('Rule name').fill('triage-details');
  await input.fill('Show full URLs.');
  await button('Preview rule').click();
  await button('Confirm save').click();
  await button('Edit').waitFor();
  await selectScope.selectOption(repo + ':reviewer:sdk-duty');
  await button('Override').click();
  const text = 'Include the full URL and severity.\n' + 'x'.repeat(120);
  await input.fill(text);
  await button('Preview rule').click();
  await button('Cancel').click();
  await button('Override').click();
  assert.equal(await input.inputValue(),'Show full URLs.');
  await input.fill(text);
  await button('Preview rule').click();
  await dialog.getByText(/expo\/expo · reviewer · sdk-duty/).filter({visible:true}).first().waitFor();
  await button('Confirm save').click();
  await button('Remove').waitFor();
  assert.equal(await dialog.locator('.guidance-text').textContent(),text);
  assert.ok(await dialog.locator('.workflow-body').evaluate(el=>el.scrollWidth<=el.clientWidth));
  await button('Remove').click();
  await button('Confirm save').click();
  await button('Override').waitFor();
  assert.equal(await dialog.locator('.guidance-text').textContent(),'Show full URLs.');
  await dialog.locator('summary').filter({hasText:'Version history'}).click();
  await button('Restore v1').click();
  await button('Confirm restore').click();
  await button('Remove').waitFor();
  assert.equal(await dialog.locator('.guidance-text').textContent(),text);
  await button('Close learning').click();
  await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  server.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
