// Run after building the canvas. The box that adds anything to a task, against a real server and a
// disposable database with invented data. Nothing contacts GitHub or npm.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { chromium, type Locator, type Page, type Request } from 'playwright';
import { png } from '../core/image-fixtures.js';
import { PlanningStore } from '../core/planning.js';
import { FollowStore, type Observation } from '../follow/store.js';
import { startFixtureServer } from '../server/server.js';

const dir = mkdtempSync(join(tmpdir(), 'ledger-add-smoke-'));
const shots = process.env.SMOKE_SHOTS;
const store = PlanningStore.create(join(dir, 'planning.sqlite'));
store.apply({ action: 'create-space', operation: 'space', spaceId: 's', title: 'Garden planner', repositories: ['team/garden'] });
for (const [id, title, kind] of [['plan', 'Plan the spring beds', 'task'], ['north', 'Dig the north bed', 'task'], ['sow', 'Sow the peas', 'task'],
  ['shed', 'Empty the shed', 'task'], ['phone', 'Water the lemon tree', 'task'], ['pond', 'Build a pond', 'idea']] as const)
  store.createAndPlace({ action: 'create', operation: id, id, kind, title, description: { goal: 'One clear result', context: '', acceptanceCriteria: '', links: [] } }, 's', 'place-' + id);
store.apply({ action: 'add-dependency', operation: 'sow-waits', taskId: 'sow', dependsOn: 'plan', revision: 0 });

const inboxFile = join(dir, 'pr-inbox.sqlite');
const inboxDb = new DatabaseSync(inboxFile);
const follow = new FollowStore(inboxDb);
const pullUrl = (number: number) => 'https://github.com/team/garden/pull/' + number;
const observation = { at: Date.now() - 100, state: 'open', head: 'a'.repeat(40), checks: 'SUCCESS', draft: false, merged: false,
  title: 'Draw the beds to scale', base: 'main', reviews: 'x', comments: 'x', reviewStates: [], reviewFingerprints: [] } as Observation;
const nine = { repo: 'team/garden', repoId: 'R_garden', number: 9 };
follow.follow(nine);
follow.observe(nine, observation);

const { server, url } = await startFixtureServer(store, resolve(process.env.CANVAS_DIST ?? 'v2/canvas/dist'), 0,
  undefined, undefined, undefined, undefined, undefined, undefined, inboxFile);
const browser = await chromium.launch();
const errors: string[] = [];
const shot = async (page: Page, name: string) => {
  if (!shots) return;
  for (const colorScheme of ['dark', 'light'] as const) {
    await page.emulateMedia({ colorScheme });
    await page.screenshot({ path: join(shots, `${name}-${colorScheme}.png`) });
  }
};
const entry = (id = 'plan') => store.view('s')!.entries.find(other => other.item.id === id)!;
const rows = (id = 'plan') => (entry(id).rows ?? []).map(row => row.title);
const pulls = (id = 'plan') => store.readPrRequirements('s', id).links.filter(link => !link.removed);
async function until(check: () => unknown, what: string) {
  for (let i = 0; i < 160; i++) { if (check()) return; await new Promise(done => setTimeout(done, 50)); }
  assert.fail('Timed out · ' + what);
}

async function open(viewport: { width: number; height: number }, touch = false) {
  const context = await browser.newContext({ viewport, hasTouch: touch, colorScheme: 'dark' });
  const page = await context.newPage();
  await page.clock.install();
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  // Everything except the steady reads of the canvas itself.
  const sent: Request[] = [];
  page.on('request', request => {
    const { pathname } = new URL(request.url());
    if (request.method() !== 'GET' || /\/(?:pr-resolve|github|npm-links|issue-links)/.test(pathname) || !request.url().startsWith(url)) sent.push(request);
  });
  const box = page.getByRole('combobox', { name: 'Add to this task' });
  const options = page.getByRole('listbox', { name: 'What to add' }).getByRole('option');
  const option = (name: string | RegExp) => options.filter({ hasText: name });
  const selected = options.and(page.locator('[aria-selected=true]'));
  const jobs = page.locator('.add-jobs p');
  const visit = async (id: string) => {
    await page.goto('about:blank');
    await page.goto(`${url}/#s?task=${id}`);
    await page.locator('dialog.details-sheet[open]').waitFor();
  };
  return { page, box, options, option, selected, jobs, sent, visit };
}
const names = async (options: Locator) => (await options.locator('strong').allTextContents());

async function kinds() {
  const { page, box, options, option, selected, jobs, sent, visit } = await open({ width: 1360, height: 900 });
  await visit('plan');

  // Every kind of input is worked out here. Nothing leaves the page before a choice.
  await box.click();
  sent.length = 0;
  await box.pressSequentially(pullUrl(9));
  assert.deepEqual(await names(options), ['This task is done when #9 is merged', 'Just follow #9', 'Done at review, approval or passing checks instead', 'Add as a link']);
  await shot(page, 'add-pr');
  await box.fill('team/garden#40');
  assert.deepEqual(await names(options), ['This task is done when #40 is merged', 'Just follow #40', 'Done at review, approval or passing checks instead', 'Follow issue #40']);
  await box.fill('https://github.com/team/garden/issues/7');
  assert.deepEqual(await names(options), ['Follow issue #7', 'Add as a link']);
  await box.fill('https://github.com/else/where/pull/2');
  await option('This task is done').getByText('Add else/where to the repositories of this space first.').waitFor();
  assert.match(await selected.innerText(), /Add as a link/);
  await box.fill('@team/seeds@1.4.0');
  assert.deepEqual(await names(options), ['Done when @team/seeds 1.4.0 is on npm', 'Just follow this release']);
  await option('Done when').getByText('The name is sent to registry.npmjs.org.', { exact: true }).waitFor();
  await shot(page, 'add-package');
  await box.fill('Write the planting note');
  assert.deepEqual(await names(options), ['Add subtask “Write the planting note”']);
  await shot(page, 'add-words');
  await box.fill('dig the north bed');
  assert.deepEqual(await names(options), ['Start after “Dig the north bed”', 'Start before it', 'Add subtask “dig the north bed”']);
  await shot(page, 'add-task');
  await box.fill('Sow the peas');
  await option('Start after “Sow the peas”').getByText('Not possible. The two tasks would wait for each other.').waitFor();
  await box.fill('beds.png');
  assert.equal((await names(options))[0], 'Choose an image…');
  assert.deepEqual(sent.map(request => request.url()), []);

  // The keyboard alone. Enter adds the subtask and the box is ready for the next one.
  await box.fill('Buy seeds');
  assert.equal(await box.getAttribute('aria-activedescendant'), await selected.getAttribute('id'));
  await box.press('Enter');
  await page.keyboard.type('Sharpen the spade');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Dig');
  await page.keyboard.press('ArrowDown');
  assert.match(await selected.innerText(), /Start after “Dig the north bed”/);
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowUp');
  assert.match(await selected.innerText(), /Start before it/);
  await page.keyboard.press('Escape');
  await options.first().waitFor({ state: 'detached' });
  assert.equal(await box.inputValue(), 'Dig');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Enter');
  const relations = page.locator('.task-relations');
  await relations.getByText('Waits for', { exact: true }).waitFor();
  await relations.getByText('Sharpen the spade').waitFor();
  assert.deepEqual(rows(), ['Buy seeds', 'Sharpen the spade']);
  assert.deepEqual(entry().dependencyIds, ['north']);
  await page.locator('.task-add').getByText('Added the order with “Dig the north bed”.').waitFor({ state: 'attached' });
  assert.equal(await box.evaluate(element => element === document.activeElement), true);

  // Escape with an empty box closes the task as before. Half-typed text waits for its return.
  await box.fill('Half a thought');
  await visit('north');
  assert.equal(await box.inputValue(), '');
  await visit('plan');
  assert.equal(await box.inputValue(), 'Half a thought');
  assert.equal(await options.count(), 0);

  await box.fill('Sow the peas');
  await option('Start before it').getByText('It already does.').waitFor();
  await box.fill('Empty the shed');
  await option('Start before it').click();
  await until(() => entry('shed').dependencyIds?.includes('plan'), 'the shed waits');

  // A pull request that is known. The operator still says when other work is done.
  await box.fill(pullUrl(9));
  await box.press('Enter');
  await page.locator('#task-pulls').getByText('Into main', { exact: true }).waitFor();
  assert.deepEqual(pulls().map(link => [link.kind, link.condition, link.base]), [['delivery', 'merge', 'main']]);
  assert.equal(store.readPrRequirements('s', 'plan').handoffs.length, 0);
  await page.getByRole('button', { name: 'Mark local work complete' }).waitFor();
  await box.fill('team/garden#9');
  await option('This task is done').getByText(/already on the task/).waitFor();
  // Now it is known to be a pull request, so it is no longer offered as an issue.
  assert.deepEqual(await names(options), ['This task is done when #9 is merged', 'Just follow #9']);
  await box.press('Enter');
  assert.equal(await box.inputValue(), 'team/garden#9');

  // One that GitHub has to answer for. It waits, survives a reload and links once.
  await box.fill('team/garden#40');
  await option('Done at review').click();
  assert.deepEqual(await names(options), ['This task is done when #40 is reviewed', 'This task is done when #40 is approved', 'This task is done when #40 passes its checks', 'This task is done when #40 is merged', 'Follow issue #40']);
  await option('is merged').click();
  await jobs.getByText('Waiting for GitHub before adding garden #40…').waitFor();
  await box.fill('Rake the leaves');
  await box.press('Enter');
  await until(() => rows().includes('Rake the leaves'), 'a subtask while GitHub is asked');
  await page.reload();
  await jobs.getByText('Waiting for GitHub before adding garden #40…').waitFor();
  inboxDb.prepare('UPDATE pr_lookups SET result=? WHERE number=40').run(JSON.stringify({ ref: { ...nine, number: 40 }, observation: { ...observation, base: 'release', title: 'Mark the paths' } }));
  await page.clock.fastForward(16_000);
  await page.locator('#task-pulls').getByText('Into release', { exact: true }).waitFor();
  await jobs.first().waitFor({ state: 'detached' });
  assert.equal(pulls().length, 2);

  await box.fill('team/garden#7');
  await option('Follow issue #7').click();
  await jobs.getByText('Waiting for GitHub before adding issue team/garden#7…').waitFor();
  inboxDb.prepare('UPDATE issue_sources SET repoId=?, snapshot=?, generation=generation+1 WHERE number=7').run(nine.repoId,
    JSON.stringify({ title: 'Slugs eat the salad', state: 'open', labels: [], assignees: [], at: Date.now(), comments: 'none' }));
  await page.clock.fastForward(16_000);
  await page.locator('#task-issues').getByText('Slugs eat the salad').waitFor();

  await box.fill('@team/seeds@1.4.0');
  await box.press('Enter');
  await page.locator('#task-npm').getByText('@team/seeds@1.4.0').waitFor();
  assert.deepEqual(store.readNpmRequirements('s', 'plan').map(link => [link.name, link.version, link.kind]), [['@team/seeds', '1.4.0', 'delivery']]);

  await box.fill('https://example.org/soil');
  await box.press('Enter');
  await page.locator('.description-links').getByText('https://example.org/soil').waitFor();
  assert.equal(entry().item.description!.goal, 'One clear result');

  // A pasted picture goes to the existing upload and leaves the text alone.
  await box.fill('Compost');
  await box.evaluate((element, image) => {
    const data = new DataTransfer();
    data.items.add(new File([Uint8Array.from(atob(image), c => c.charCodeAt(0))], 'bed.png', { type: 'image/png' }));
    element.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }));
  }, png(8, 8).toString('base64'));
  await until(() => entry().images?.length === 1, 'the picture');
  assert.equal(await box.inputValue(), 'Compost');
  await box.fill('bed.png');
  const chooser = page.waitForEvent('filechooser');
  await box.press('Enter');
  await chooser;
  await page.close();
}

async function trouble() {
  const { page, box, option, jobs, visit } = await open({ width: 1360, height: 900 });
  await visit('north');
  const commands: { action: string; operation: string; revision: number }[] = [];
  let mode: 'lose' | 'pass' = 'lose';
  let before: (() => void) | undefined;
  await page.route('**/api/commands', async route => {
    commands.push(route.request().postDataJSON());
    before?.();
    before = undefined;
    if (mode === 'pass') return route.continue();
    await route.fetch();
    await route.abort();
  });

  // The server saved it and the answer was lost. Trying again adds nothing.
  await box.fill('Find the string');
  await box.press('Enter');
  await jobs.getByText('Could not add “Find the string”. Not confirmed.').waitFor();
  await visit('sow');
  await page.locator('.unsaved-notice').getByText('Could not add “Find the string” to “Dig the north bed”').waitFor();
  await page.locator('.unsaved-notice').getByText('Open').click();
  mode = 'pass';
  await jobs.getByRole('button', { name: 'Retry' }).click();
  await jobs.first().waitFor({ state: 'detached' });
  assert.deepEqual(rows('north'), ['Find the string']);
  assert.equal(commands[0].operation, commands[1].operation);

  mode = 'lose';
  await box.fill('https://example.org/string');
  await box.press('Enter');
  await jobs.getByText('Not confirmed.').waitFor();
  mode = 'pass';
  await jobs.getByRole('button', { name: 'Retry' }).click();
  await jobs.first().waitFor({ state: 'detached' });
  assert.deepEqual(entry('north').item.description!.links, ['https://example.org/string']);

  // Someone else saves in between. Their words stay and the link is added.
  before = () => store.apply({ action: 'set-description', operation: 'other', id: 'north', revision: entry('north').item.revision,
    description: { ...entry('north').item.description!, context: 'Clay soil' } });
  await box.fill('https://example.org/clay');
  await box.press('Enter');
  await until(() => entry('north').item.description!.links.length === 2, 'both links');
  assert.equal(entry('north').item.description!.context, 'Clay soil');

  // A circle this page cannot see yet. The server refuses it and nothing is half added.
  await box.fill('Water the lemon tree');
  await page.route('**/api/spaces/s', route => route.abort());
  store.apply({ action: 'add-dependency', operation: 'elsewhere', taskId: 'phone', dependsOn: 'north', revision: 0 });
  const after = option('Start after “Water the lemon tree”');
  assert.equal(await after.getAttribute('aria-disabled'), 'false');
  await page.unroute('**/api/spaces/s');
  await after.click();
  await jobs.getByText('Could not add the order with “Water the lemon tree”. The two tasks would wait for each other.').waitFor();
  assert.equal(entry('north').dependencyIds?.length ?? 0, 0);
  await jobs.getByRole('button', { name: /^Do not add/ }).click();
  await jobs.first().waitFor({ state: 'detached' });

  await visit('pond');
  await box.fill('Line the bottom');
  await option('An idea holds text, links and images').waitFor();
  await box.fill('https://example.org/pond');
  await box.press('Enter');
  await until(() => entry('pond').item.description!.links.length === 1, 'a link on an idea');
  await page.close();
}

async function phone() {
  const { page, box, options, option, visit } = await open({ width: 390, height: 844 }, true);
  await visit('phone');
  const trigger = page.getByRole('button', { name: 'Add a subtask, link, PR or image' });
  await trigger.tap();
  const sheet = page.locator('dialog.add-sheet');
  assert.equal(await box.evaluate(element => element === document.activeElement), true);
  assert.deepEqual(await sheet.boundingBox(), { x: 0, y: 0, width: 390, height: 844 });
  assert.ok(await box.evaluate(element => parseFloat(getComputedStyle(element).fontSize)) >= 16);
  await box.fill(pullUrl(9));
  await shot(page, 'add-phone-pr');
  for (const target of [...await options.all(), sheet.getByRole('button', { name: 'Close' })]) {
    const size = (await target.boundingBox())!;
    assert.ok(size.width >= 44 && size.height >= 44, JSON.stringify(size));
  }
  // The choices end above the keyboard.
  await sheet.evaluate(element => element.style.setProperty('--keyboard', '340px'));
  await box.fill('e');
  await box.fill('bed');
  const last = (await options.last().boundingBox())!;
  assert.ok(last.y + last.height <= 844 - 340 || await page.locator('.add-sheet [role=listbox]').evaluate(element => element.scrollHeight > element.clientHeight));
  await box.fill('Pick lemons');
  await option('Add subtask').tap();
  await sheet.getByText('Added “Pick lemons”.').waitFor();
  assert.equal(await box.evaluate(element => element === document.activeElement), true);
  await box.fill(pullUrl(9));
  await option('Just follow #9').tap();
  await sheet.waitFor({ state: 'detached' });
  await trigger.and(page.locator(':focus')).waitFor();
  await page.locator('#task-pulls').getByText('Tracking only').waitFor();
  await trigger.tap();
  await box.fill('Half a thought');
  await sheet.getByRole('button', { name: 'Close' }).tap();
  await page.getByRole('button', { name: 'Half a thought' }).waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.close();
}

try {
  await kinds();
  await trouble();
  await phone();
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  server.close();
  inboxDb.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
