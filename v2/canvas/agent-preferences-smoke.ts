// Run after building the canvas. “How agents work with me” against a real server
// and a disposable preference store with invented rules. Nothing contacts GitHub.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, type Locator, type Page, type Route } from 'playwright';
import { PlanningStore } from '../core/planning.js';
import { preference } from '../preferences/store.js';
import { startFixtureServer } from '../server/server.js';

const dir = mkdtempSync(join(tmpdir(), 'ledger-agent-preferences-smoke-'));
const shots = process.env.SMOKE_SHOTS;
const store = PlanningStore.create(join(dir, 'planning.sqlite'));
const op = () => crypto.randomUUID();
const garden = 'team/garden', greenhouse = 'team/greenhouse';
store.apply({ action: 'create-space', operation: op(), spaceId: 's', title: 'Garden planner', repositories: [garden, greenhouse] });
store.apply({ action: 'create-space', operation: op(), spaceId: 'empty', title: 'Ideas' });
for (const [id, context] of [['a', 'beds'], ['b', 'seeds']]) store.writeBatch(() => store.appendWorkflow('operator', 'version', id.repeat(64), '1', {
  id: id.repeat(64), spaceId: 's', spaceTitle: 'Garden planner', version: 1, includes: [], fields: ['repo', 'pr', 'head'],
  reviewer: { repo: garden, role: 'reviewer', context, version: 1 }, plan: { key: 'r', title: 'Review {{pr}}', children: [{ key: 'read', title: 'Read the change' }] },
}));

const { server, url } = await startFixtureServer(store, resolve(process.env.CANVAS_DIST ?? 'v2/canvas/dist'), 0, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, join(dir, 'planning-grants.json'));
const browser = await chromium.launch();
const errors: string[] = [];

type Where = { repo?: string; role?: string; context?: string; guidance?: true };
type Found = { current: { version: number; values: Record<string, string> } };
const ask = (input: object) => preference(join(dir, 'operator-preferences.sqlite'), 'operator', [garden, greenhouse], input) as unknown;
const now = (where: Where = {}) => (ask({ action: 'history', ...where }) as Found).current;
/** An agent, or another window, that changes something meanwhile. */
function other(where: Where, key: string, value?: string) {
  const { ticket } = ask({ ...(value === undefined ? { action: 'remove', key } : { action: 'propose', key, value }), ...where }) as { ticket: string };
  ask({ action: 'decide', ticket, answer: 'OK', ...where });
}
const words = { guidance: true } as const;
const inGarden = { ...words, repo: garden };
const inBeds = { ...inGarden, role: 'reviewer', context: 'beds' };

const focused = (target: Locator) => target.evaluate(element => element === document.activeElement);
async function shot(page: Page, name: string, at?: Locator) {
  if (!shots) return;
  await at?.evaluate(element => element.scrollIntoView({ block: 'center' }));
  for (const colorScheme of ['dark', 'light'] as const) {
    await page.emulateMedia({ colorScheme });
    await page.screenshot({ path: join(shots, `${name}-${colorScheme}.png`) });
  }
}

async function open(viewport: { width: number; height: number }, touch = false) {
  const context = await browser.newContext({ viewport, hasTouch: touch, colorScheme: 'dark' });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  const dialog = page.getByRole('dialog', { name: 'How agents work with me', exact: true });
  const row = (name: string) => dialog.getByRole('group', { name, exact: true });
  const button = (name: string | RegExp, within: Locator = dialog) => within.getByRole('button', { name, exact: typeof name === 'string' });
  const pressed = async (name: string) => (await row(name).locator('[aria-pressed=true]').allTextContents()).join();
  const saved = () => dialog.locator('.save-status .saved').waitFor();
  const scope = async (name: string) => { await button(name, row('For')).click(); await dialog.locator('.agent-place').waitFor(); };
  /** The next save gets through, but its answer does not. */
  let losing = false;
  await page.route('**/operator-preferences', async route => {
    if (!losing || route.request().postDataJSON().action !== 'decide') return route.fallback();
    losing = false;
    await route.fetch();
    await route.abort();
  });
  const lose = () => { losing = true; };
  async function visit(space = 's') {
    await page.goto('about:blank');
    await page.goto(`${url}/#${space}`);
    await page.getByRole('button', { name: 'More options' }).click();
    await page.getByRole('button', { name: 'How agents work with me', exact: true }).click();
    await dialog.waitFor();
  }
  return { page, dialog, row, button, pressed, saved, scope, lose, visit };
}

async function choices() {
  const { page, dialog, row, button, pressed, saved, scope, lose, visit } = await open({ width: 1280, height: 900 });
  await visit();
  await dialog.locator('.agent-place').waitFor();
  assert.equal(await pressed('Questions'), 'No preference');
  assert.match(await row('Questions').innerText(), /decide this themselves/);
  // One click is the approval. The sentence that agents read is right below.
  await button('Buttons', row('Questions')).click();
  await saved();
  assert.equal(now().values.questions, 'widget');
  assert.match(await row('Questions').innerText(), /native question widget/);
  await button('Undo the last change').click();
  await page.waitForFunction(() => !document.querySelector('.agent-place .save-status .link'));
  assert.deepEqual(now(), { version: 2, values: {} });
  // The keyboard does the same.
  await button('Plain text', row('Questions')).focus();
  await page.keyboard.press('Space');
  await saved();
  assert.equal(now().values.questions, 'text');
  // The answer is lost after it was saved. Trying again does not save it twice.
  lose();
  await button('Short', row('Answers')).click();
  await dialog.getByRole('alert').filter({ hasText: 'Trying again will not save it twice' }).waitFor();
  assert.equal(now().version, 4);
  await button('Retry').click();
  await saved();
  assert.equal(now().version, 4);

  // This space has two repositories, so it says which one.
  await scope('This space');
  assert.equal(await pressed('Questions'), 'Same as everywhere');
  assert.match(await row('Questions').innerText(), /Plain text, from everywhere/);
  await button('Buttons', row('Questions')).click();
  await saved();
  assert.deepEqual([now({ repo: garden }).values, now().values], [{ questions: 'widget' }, { questions: 'text', answers: 'brief' }]);
  await button(/Choose another repository/).click();
  await page.getByRole('option', { name: greenhouse }).click();
  await row('Repository').getByText(greenhouse, { exact: true }).waitFor();
  await page.waitForFunction(() => /Same as everywhere/.test(document.querySelector('.agent-place [aria-pressed=true]')?.textContent ?? ''));

  // A workflow has no choices of its own. It shows those that count, and where they are from.
  await scope('One workflow');
  assert.match(await row('Questions').innerText(), /Buttons · from team\/garden/);
  assert.match(await row('Answers').innerText(), /Short · from everywhere/);
  assert.equal(await row('Questions').getByRole('button').count(), 0);

  // The same choice changed somewhere else. Both are shown.
  await scope('Everywhere');
  assert.equal(await pressed('Answers'), 'Short');
  other({}, 'answers');
  await button('Detailed', row('Answers')).click();
  const conflict = dialog.getByRole('group', { name: 'The choice was changed somewhere else' });
  await conflict.waitFor();
  assert.deepEqual(await conflict.locator('dd').allTextContents(), ['Answers: No preference', 'Answers: Detailed']);
  await shot(page, 'agents-conflict');
  await button('Keep mine').click();
  await saved();
  assert.equal(now().values.answers, 'detailed');

  // An earlier version is shown first and then restored, once, also when the answer is lost.
  await dialog.getByText('Earlier versions', { exact: true }).click();
  const before = now().version;
  const version = button('Restore version 1…');
  await version.click();
  const versions = row('Earlier versions · How they ask and answer');
  assert.ok(await focused(button('Restore', versions)));
  await button('Cancel', versions).click();
  assert.ok(await focused(version));
  assert.equal(now().version, before);
  await version.click();
  assert.match(await versions.locator('dl').innerText(), /numbered text choices[\s\S]*native question widget/);
  lose();
  await button('Restore', versions).click();
  await versions.getByText('Trying again will not restore it twice').waitFor();
  await button('Restore', versions).click();
  await versions.getByText('Version 1 is back.').waitFor();
  assert.deepEqual(now(), { version: before + 1, values: { questions: 'widget' } });
  assert.equal(await pressed('Questions'), 'Buttons');
  // It changed between looking and restoring.
  await button('Restore version 3…').click();
  await button('Restore', versions).waitFor();
  other({}, 'answers', 'brief');
  await button('Restore', versions).click();
  await versions.getByText('Something was changed meanwhile').waitFor();
  assert.deepEqual(now().values, { questions: 'widget', answers: 'brief' });

  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.ok(await focused(page.getByRole('button', { name: 'More options' })));
  await visit('empty');
  await button('This space', row('For')).click();
  await dialog.getByText('This space has no repository.').waitFor();
  await button('One workflow', row('For')).click();
  await dialog.getByText('No review workflow is saved').waitFor();
  await page.context().close();
}

async function ownWords() {
  const { page, dialog, row, button, saved, scope, lose, visit } = await open({ width: 1280, height: 900 });
  await visit();
  const add = button('Write another rule');
  await add.click();
  const rule = dialog.getByRole('textbox', { name: 'New rule' });
  assert.ok(await focused(rule));
  // Nothing is saved while it is written, and a reload does not lose it.
  await page.keyboard.type('Show the full URL.');
  assert.equal(await dialog.getByLabel('Name').inputValue(), 'show-the-full-url');
  await page.keyboard.press('Escape');
  assert.equal(await rule.inputValue(), 'Show the full URL.');
  assert.equal(now(words).version, 0);
  await visit();
  assert.equal(await rule.inputValue(), 'Show the full URL.');
  await dialog.getByLabel('Name').fill('Full URL');
  await button('Save rule').click();
  await dialog.getByText('A name has small letters').waitFor();
  await dialog.getByLabel('Name').fill('urls');
  await rule.focus();
  await page.keyboard.press('ControlOrMeta+Enter');
  await saved();
  assert.deepEqual(now(words), { version: 1, values: { urls: 'Show the full URL.' } });
  await rule.waitFor({ state: 'detached' });
  assert.ok(await focused(row('Rule urls').locator('.agent-text')));

  // Other words for one repository. The rule above stays.
  await scope('This space');
  assert.match(await row('Rule urls').innerText(), /from everywhere/);
  await row('Rule urls').locator('.agent-text').click();
  const editor = dialog.getByRole('textbox', { name: 'Rule', exact: true });
  await editor.fill('Show the full URL and the bed number.');
  other(words, 'urls', 'Show every URL.');
  await button('Save rule').click();
  const conflict = dialog.getByRole('group', { name: 'The rule was changed somewhere else' });
  await conflict.waitFor();
  assert.ok(await dialog.locator('section', { hasText: 'In your own words' }).first().locator('.field-conflict').isVisible(), 'the question is with the rules');
  assert.deepEqual(await conflict.locator('dd').allTextContents(), ['Show every URL. (from above)', 'Show the full URL and the bed number.']);
  assert.equal(await editor.inputValue(), 'Show the full URL and the bed number.');
  await button('Keep mine').click();
  await saved();
  await editor.waitFor({ state: 'detached' });
  assert.deepEqual([now(inGarden).values.urls, now(words).values.urls], ['Show the full URL and the bed number.', 'Show every URL.']);
  assert.match(await row('Rule urls').innerText(), /Instead of: Show every URL\./);

  // A workflow takes the rule of its repository, and names it.
  await scope('One workflow');
  await row('Workflow').getByText('beds', { exact: true }).waitFor();
  assert.match(await row('Rule urls').innerText(), /from team\/garden/);
  await row('Rule urls').locator('.agent-text').click();
  await editor.fill('Only show the bed number.');
  lose();
  await button('Save rule').click();
  await dialog.getByRole('alert').filter({ hasText: 'Not confirmed' }).waitFor();
  assert.equal(await editor.inputValue(), 'Only show the bed number.');
  await button('Retry').click();
  await saved();
  assert.deepEqual(now(inBeds), { version: 1, values: { urls: 'Only show the bed number.' } });
  await shot(page, 'agents-workflow');
  await button(/Go back to the rule from above/).click();
  await page.waitForFunction(() => /from team\/garden/.test(document.querySelector('.agent-rule')?.textContent ?? ''));
  assert.deepEqual(now(inBeds).values, {});
  await button('Undo the last change').click();
  await dialog.getByText('Instead of:').waitFor();
  assert.deepEqual(now(inBeds).values, { urls: 'Only show the bed number.' });

  // Too long says so at once, and a rule that was removed meanwhile keeps the words.
  await scope('Everywhere');
  await row('Rule urls').locator('.agent-text').click();
  await editor.fill('x'.repeat(1201));
  await dialog.getByText('1 bytes too long').waitFor();
  await editor.fill('Show most URLs.');
  other(words, 'urls');
  await button('Save rule').click();
  await conflict.waitFor();
  assert.deepEqual(await conflict.locator('dd').allTextContents(), ['No rule.', 'Show most URLs.']);
  await button('Use theirs').click();
  await row('Rule urls').waitFor({ state: 'detached' });
  assert.deepEqual(now(words).values, {});
  // The service refuses the save. The words stay and can be sent again.
  await add.click();
  await rule.fill('Water the beds first.');
  const refuse = (route: Route) => route.request().postDataJSON().action === 'propose' ? route.fulfill({ status: 409, json: { error: 'Guidance scope exceeds 5500 bytes' } }) : route.fallback();
  await page.route('**/operator-preferences', refuse);
  await button('Save rule').click();
  await dialog.getByRole('alert').filter({ hasText: 'All rules in this place together are too long' }).waitFor();
  assert.equal(await rule.inputValue(), 'Water the beds first.');
  await page.unroute('**/operator-preferences', refuse);
  await button('Save rule').click();
  await saved();
  await button('Remove rule water-the-beds-first').click();
  await row('Rule water-the-beds-first').waitFor({ state: 'detached' });
  assert.ok(await focused(add));
  await button('Undo the last change').click();
  await row('Rule water-the-beds-first').waitFor();
  other(words, 'plants', 'Name each plant in full.');
  await visit();
  await row('Rule plants').waitFor();
  await add.click();
  await rule.fill('Ask before you cut a hedge.');
  await shot(page, 'agents-everywhere');
  await page.context().close();
}

async function phone() {
  const { page, dialog, row, button, saved, scope, visit } = await open({ width: 390, height: 844 }, true);
  const fits = async () => assert.ok(await dialog.evaluate(element => [element, element.querySelector('.sheet-body')!, document.documentElement].every(box => box.scrollWidth <= box.clientWidth)), 'nothing is wider than the phone');
  await visit();
  await scope('This space');
  await fits();
  const reachable = async () => { for (const target of await dialog.locator('button:visible, summary:visible, input:visible').all()) {
    const { width, height } = (await target.boundingBox())!;
    assert.ok(width >= 44 && height >= 43.5, `${await target.innerText()} is ${width}×${height}`);
  } };
  await reachable();
  await button(/Choose another repository/).tap();
  await page.locator('dialog.rule-sheet').waitFor();
  await page.getByRole('option', { name: greenhouse }).tap();
  await row('Repository').getByText(greenhouse, { exact: true }).waitFor();
  await button('Detailed', row('Answers')).tap();
  await saved();
  assert.equal(now({ repo: greenhouse }).values.answers, 'detailed');
  await shot(page, 'phone-agents');
  await button('Write another rule').tap();
  const rule = dialog.getByRole('textbox', { name: 'New rule' });
  assert.ok(await focused(rule));
  for (const field of await dialog.locator('input, textarea').all()) assert.ok(await field.evaluate(element => parseFloat(getComputedStyle(element).fontSize) >= 16));
  await rule.fill('Open the windows when it is warm. ' + 'x'.repeat(120));
  await reachable();
  await fits();
  await shot(page, 'phone-agents-rule', rule);
  await button('Save rule').tap();
  await saved();
  await dialog.getByText('Earlier versions', { exact: true }).tap();
  await button('Clear all of these…').first().tap();
  await button('Restore').waitFor();
  await reachable();
  await fits();
  await shot(page, 'phone-agents-versions', button('Restore'));
  assert.equal(Object.keys(now({ ...words, repo: greenhouse }).values).length, 1);
  await page.context().close();
}

try {
  await choices();
  await ownWords();
  await phone();
  assert.deepEqual(errors, []);
  console.log('agent preferences smoke passed');
} finally {
  await browser.close();
  await new Promise<void>(done => server.close(() => done()));
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
