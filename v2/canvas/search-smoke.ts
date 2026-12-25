// Run after building the canvas. One search over several spaces, against a real server and a disposable
// database with invented data. SMOKE_SHOTS=DIR also saves screenshots.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { chromium, type BrowserContextOptions, type Page } from 'playwright';
import { PlanningStore } from '../core/planning.js';
import type { Report } from '../core/progress.js';
import { FollowStore, type Observation } from '../follow/store.js';
import { startFixtureServer } from '../server/server.js';

const dir = mkdtempSync(join(tmpdir(), 'ledger-search-smoke-'));
const shots = process.env.SMOKE_SHOTS;
const store = PlanningStore.create(join(dir, 'planning.sqlite'));
let operation = 0;
const op = () => 'smoke-' + ++operation;
const space = (spaceId: string, title: string, parentSpaceId?: string) =>
  store.apply({ action: 'create-space', operation: op(), spaceId, title, ...(parentSpaceId && { parentSpaceId }), repositories: ['team/garden'] });
const task = (id: string, spaceId: string, title: string, links: string[] = []) => store.createAndPlace({ action: 'create', operation: op(), id, kind: id === 'pond' ? 'idea' : 'task', title,
  description: { goal: 'One clear result', context: '', acceptanceCriteria: '', links } }, spaceId, op());
const report = (itemId: string, spaceId: string, stage: Report['stage']) => store.report({ itemId, spaceId, stage, agent: 'Claude', note: 'Work continues', revision: 0 });
space('garden', 'Garden');
space('house', 'Greenhouse', 'garden');
space('kitchen', 'Kitchen');
const link = 'https://example.com/liners?token=private-token';
task('plan', 'garden', 'Plan the spring beds');
task('paint', 'garden', 'Paint the bed frames');
task('water', 'garden', 'Water everything');
task('pond', 'garden', 'Build a pond');
task('labels', 'garden', 'Print plant labels');
task('warm', 'house', 'Warm the seed bed');
task('heater', 'house', 'Fix the bed heater');
task('cover', 'house', 'Bed covers for the night');
task('liners', 'kitchen', 'Order bed liners', [link]);
task('herbs', 'kitchen', 'Weed the herb bed');
task('photo', 'kitchen', 'Photograph each bed');
task('recipes', 'kitchen', 'Collect soup recipes');
store.apply({ action: 'add-placement', operation: op(), spaceId: 'house', itemId: 'labels', revision: 0 });
store.apply({ action: 'create-row', operation: op(), parentId: 'water', rowId: 'drip', revision: 0, title: 'Lay the drip hose' });
store.promoteAndPlace({ action: 'promote-row', operation: op(), parentId: 'water', rowId: 'drip', revision: 1, childId: 'hose' }, 'garden', op());
store.apply({ action: 'create-row', operation: op(), parentId: 'water', rowId: 'clips', revision: 0, title: 'Buy steel clips' });
store.apply({ action: 'update-placement', operation: op(), spaceId: 'garden', itemId: 'water', revision: 1, folded: true, bookmarked: false, position: null });
report('plan', 'garden', 'Working');
report('paint', 'garden', 'Verified');
report('hose', 'garden', 'Blocked');
report('warm', 'house', 'Waiting');
report('labels', 'garden', 'Verified');
report('labels', 'house', 'Working');

const inboxFile = join(dir, 'pr-inbox.sqlite');
const inboxDb = new DatabaseSync(inboxFile);
const follow = new FollowStore(inboxDb);
function pull(number: number, taskId: string, spaceId: string, title: string, state: 'open' | 'merged') {
  const ref = { repo: 'team/garden', repoId: 'R_garden', number };
  follow.follow(ref, taskId);
  follow.observe(ref, { at: Date.now() - 100, state, head: 'a'.repeat(40), checks: 'SUCCESS', draft: false, merged: state === 'merged', title,
    base: 'main', reviews: 'x', comments: 'x', reviewStates: [], reviewFingerprints: [] } as Observation);
  store.applyPrRequirement({ action: 'link-pr', operation: op(), spaceId, taskId, revision: 0, pr: { forge: 'github.com', ...ref }, kind: 'tracking' });
}
pull(41, 'warm', 'house', 'Add a bed temperature alarm', 'open');
pull(9, 'plan', 'garden', 'Draw the beds to scale', 'merged');
inboxDb.exec(`CREATE TABLE issue_links (taskId TEXT, repo TEXT, number INTEGER, repoId TEXT, revision INTEGER, removed INTEGER, afterCursor INTEGER, PRIMARY KEY(taskId,repo,number));
  CREATE TABLE issue_sources (repo TEXT, number INTEGER, repoId TEXT, snapshot TEXT, gapAt INTEGER, wrongKind INTEGER, due INTEGER, requestedUntil INTEGER, attempts INTEGER, generation INTEGER, PRIMARY KEY(repo,number));
  INSERT INTO issue_links VALUES ('hose','team/garden',17,'R_garden',1,0,0)`);
inboxDb.prepare("INSERT INTO issue_sources VALUES ('team/garden',17,'R_garden',?,NULL,0,0,0,0,0)").run(JSON.stringify({ title: 'Hose bed fittings leak', state: 'open', labels: [], assignees: [], comments: 'x', at: Date.now() - 100 }));

const { server, url } = await startFixtureServer(store, resolve(process.env.CANVAS_DIST ?? 'v2/canvas/dist'), 0,
  undefined, undefined, undefined, undefined, undefined, undefined, inboxFile);
const browser = await chromium.launch();
const errors: string[] = [];

async function open(options: BrowserContextOptions, hash = 'garden') {
  const context = await browser.newContext({ colorScheme: 'dark', deviceScaleFactor: 2, ...options });
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  page.on('pageerror', error => errors.push(error.message));
  const outside: string[] = [], reads: string[] = [], writes: string[] = [];
  page.on('request', request => {
    if (!request.url().startsWith(url)) outside.push(request.url());
    const { pathname } = new URL(request.url());
    if (pathname === '/api/search') reads.push(pathname);
    // An opened task keeps its place and its seen changes, however it was opened.
    if (request.method() !== 'GET' && !/^\/api\/(?:preferences|canvases|changes\/seen$)/.test(pathname)) writes.push(pathname);
  });
  const dialog = page.getByRole('dialog', { name: 'Search', exact: true });
  const query = dialog.getByRole('combobox', { name: 'Search or do anything' });
  const group = (name: string) => dialog.getByRole('group', { name, exact: true });
  const selected = dialog.locator('[role=option][aria-selected=true]');
  const ready = () => page.locator('.app[aria-busy=false]').waitFor();
  const visit = async (to: string) => { await page.goto('about:blank'); await page.goto(url + '/#' + to); await ready(); };
  // The index can arrive after the first key. These steps are about what follows.
  // A closed window can be in the page for a moment, and has no role then.
  const press = async () => {
    await page.locator('.task-search').waitFor({ state: 'detached' });
    await page.keyboard.press('ControlOrMeta+k');
  };
  const start = async () => {
    const loaded = page.waitForResponse(url + '/api/search');
    await press();
    await loaded;
    await dialog.locator('footer[data-quiet]').waitFor({ state: 'attached' });
  };
  const sheet = (title: string) => page.locator('dialog.details-sheet[open]').getByText(title, { exact: true }).first().waitFor();
  await visit(hash);
  return { page, dialog, query, group, selected, ready, visit, press, start, sheet, outside, reads, writes };
}
type Canvas = Awaited<ReturnType<typeof open>>;
const names = (group: ReturnType<Canvas['group']>) => group.getByRole('option').locator('strong').allTextContents();
async function shot(page: Page, name: string) {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  await page.waitForTimeout(400); // The browser's own tap mark fades.
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });
    await page.screenshot({ path: join(shots, `${name}-${colorScheme}.png`) });
  }
}

async function keyboard() {
  const { page, dialog, query, group, selected, start, sheet, outside, reads, writes } = await open({ viewport: { width: 1360, height: 900 } });
  assert.deepEqual(reads, [], 'Nothing is read before search opens');

  // Nothing was opened yet, and that is said. No action is chosen by itself.
  await start();
  await dialog.getByText('Tasks you open are listed here.').waitFor();
  assert.equal(await selected.count(), 0);
  assert.deepEqual(await names(group('Do')), ['Open Inbox', 'Open Machines', 'Open Activity', 'Open Workflows', 'How agents work with me', 'Space settings', 'Switch theme to Light']);
  await shot(page, 'desktop-empty-first');

  // Groups, order, marks, spaces and states.
  await page.keyboard.type('BED');
  assert.deepEqual(await names(group('Tasks')), ['Bed covers for the night', 'Plan the spring beds', 'Fix the bed heater', 'Order bed liners', 'Photograph each bed', 'More tasks']);
  assert.match(await group('Tasks').getByRole('option').nth(1).innerText(), /Garden · Working/);
  assert.deepEqual(await group('Tasks').getByRole('option').first().locator('mark').allTextContents(), ['Bed']);
  assert.deepEqual(await names(group('Pull requests')), ['Add a bed temperature alarm', 'Draw the beds to scale']);
  assert.match(await group('Pull requests').innerText(), /On Warm the seed bed\s+team\/garden#41 · Open · Greenhouse/);
  assert.deepEqual(await names(group('Issues')), ['Hose bed fittings leak']);
  assert.deepEqual(await names(group('Do')), ['Add a task called “BED”']);
  assert.equal(await query.getAttribute('aria-activedescendant'), await selected.getAttribute('id'));
  await dialog.getByRole('status').filter({ hasText: /^11 results$/ }).waitFor({ state: 'attached' });
  await shot(page, 'desktop-results');

  // The rest of a group opens in place, with the first new row marked.
  for (let i = 0; i < 5; i++) await page.keyboard.press('ArrowDown');
  assert.match(await selected.innerText(), /^More tasks/);
  await page.keyboard.press('Enter');
  assert.equal(await selected.locator('strong').innerText(), 'Warm the seed bed');
  assert.deepEqual((await names(group('Tasks'))).slice(5), ['Warm the seed bed', 'Weed the herb bed', 'Paint the bed frames'], 'Finished work is last');
  await query.fill('bed the seed');
  assert.deepEqual(await names(group('Tasks')), ['Warm the seed bed']);
  await query.fill('garden');
  assert.deepEqual(await names(group('Spaces')), ['Garden', 'Greenhouse']);
  assert.match(await group('Spaces').getByRole('option').nth(1).innerText(), /Garden · 4 tasks/);

  // One result for a shared task. It names both spaces, with the state of the open one.
  await query.fill('plant labels');
  assert.deepEqual(await names(group('Tasks')), ['Print plant labels']);
  assert.match(await group('Tasks').innerText(), /Garden, Greenhouse · Verified/);
  await dialog.getByRole('button', { name: 'This space' }).click();
  await query.fill('bed');
  assert.deepEqual(await names(group('Tasks')), ['Plan the spring beds', 'Paint the bed frames']);
  assert.equal(await query.evaluate(element => element === document.activeElement), true);
  await dialog.getByRole('button', { name: 'All spaces' }).click();

  // A folded task and a subtask are found. Opening one leaves the fold alone.
  await query.fill('steel');
  await group('Tasks').getByText('Subtask · Buy steel clips').waitFor();
  await query.fill('drip');
  assert.match(await group('Tasks').innerText(), /Garden · Blocked/);
  await page.keyboard.press('Enter');
  await sheet('Lay the drip hose');
  await page.locator('.lead-box').getByText(/which is folded\. Unfold that one to see/).waitFor();
  assert.equal(new URL(page.url()).hash, '#garden?task=hose');

  // A task in another space, over the open one. Back returns.
  await start();
  await page.keyboard.type('warm');
  await page.keyboard.press('Enter');
  await sheet('Warm the seed bed');
  assert.equal(new URL(page.url()).hash, '#house?task=warm');
  await page.goBack();
  await sheet('Lay the drip hose');

  // Recent tasks of every space, the last one first, without the open one.
  await start();
  assert.deepEqual(await names(group('Recent tasks')), ['Warm the seed bed']);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  await page.locator('dialog.details-sheet[open]').getByRole('button', { name: /^Close/ }).first().click();
  await page.locator('dialog.details-sheet[open]').waitFor({ state: 'detached' });
  await start();
  await group('Recent tasks').waitFor();
  assert.deepEqual(await names(group('Recent tasks')), ['Lay the drip hose', 'Warm the seed bed']);
  assert.match(await group('Recent tasks').getByRole('option').nth(1).innerText(), /Greenhouse · Waiting/);
  await shot(page, 'desktop-empty');

  // Copying marked text stays an ordinary copy. Otherwise the marked task is copied for an agent.
  const clipboard = () => page.evaluate(() => navigator.clipboard.readText());
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ControlOrMeta+c');
  await dialog.getByText('Copied.').waitFor();
  assert.equal(await clipboard(), 'Space ID: house\nItem ID: warm\nTitle: "Warm the seed bed"\nItem revision: 1');
  await query.fill('heater');
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('ControlOrMeta+c');
  await page.waitForFunction(async () => await navigator.clipboard.readText() === 'heater');
  await dialog.getByRole('button', { name: 'Copy for agent' }).click();
  await dialog.getByText('Copied.').waitFor();
  assert.match(await clipboard(), /Item ID: heater/);

  // A pasted address is looked up here and nowhere else.
  await query.fill('https://github.com/Team/Garden/pull/41/files');
  assert.deepEqual(await names(group('Tasks')), ['Warm the seed bed']);
  await group('Tasks').getByText('team/garden#41 · Open · Add a bed temperature alarm').waitFor();
  assert.deepEqual(await names(group('Reviews and on-call rounds')), ['team/garden#41']);
  await shot(page, 'desktop-pasted-pr');
  await query.fill('https://github.com/team/garden/issues/17');
  assert.deepEqual(await names(group('Tasks')), ['Lay the drip hose']);
  await query.fill(link);
  assert.deepEqual(await names(group('Tasks')), ['Order bed liners']);
  await query.fill(url + '/#house?task=heater');
  assert.deepEqual(await names(group('Tasks')), ['Fix the bed heater']);
  await query.fill('https://github.com/else/where/pull/3');
  await dialog.getByText('No task has this pull request. else/where is not registered in this space.').waitFor();
  assert.equal(await group('Tasks').count(), 0);
  await query.fill('Repair the wheelbarrow');
  await dialog.getByText('No results found.').waitFor();
  await shot(page, 'desktop-no-result');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  assert.deepEqual(outside, [], 'Typing and pasting ask no other service');
  // Only the copy events of LLP 0026, one per copy, which the Start sheet warns about.
  assert.deepEqual(writes.filter(path => !/^\/api\/spaces\/[^/]+\/items\/[^/]+\/copies$/.test(path)), [], 'Searching changes nothing');
  assert.deepEqual(writes, ['/api/spaces/house/items/warm/copies', '/api/spaces/house/items/heater/copies']);
  assert.equal(reads.length, 4, 'One read each time search opens');
  await page.context().close();
}

async function actions() {
  const { page, dialog, query, group, start, sheet, ready, writes } = await open({ viewport: { width: 1360, height: 900 } }, 'garden?task=plan');
  const trigger = page.getByRole('button', { name: 'Search or do anything' });
  // A field in use keeps its keys. So does a window.
  await page.getByRole('combobox', { name: 'Add to this task' }).click();
  await page.keyboard.press('ControlOrMeta+k');
  assert.equal(await dialog.count(), 0);
  await trigger.click();
  await query.waitFor();
  await page.keyboard.press('Escape');
  await trigger.and(page.locator(':focus')).waitFor();

  // The new-task window opens with the title, in the space and not under the open task.
  await start();
  await page.keyboard.type('Oil the gate');
  await page.keyboard.press('ControlOrMeta+Enter');
  const added = page.getByRole('dialog', { name: 'New task' });
  const title = added.getByRole('textbox', { name: 'Title', exact: true });
  assert.equal(await title.inputValue(), 'Oil the gate');
  assert.equal(await added.getByText('Plan the spring beds').count(), 0);
  assert.deepEqual(writes, [], 'Nothing is added unseen');
  await title.press('End');
  await page.keyboard.type(' hinge');
  await page.keyboard.press('Escape');
  // A half-written task is never replaced.
  await start();
  await page.keyboard.type('Sweep the path');
  await page.keyboard.press('Enter');
  assert.equal(await title.inputValue(), 'Oil the gate hinge');
  await added.getByText('Start over to use “Sweep the path” instead.').waitFor();
  page.once('dialog', question => void question.accept());
  await added.getByRole('button', { name: 'Start over' }).click();
  assert.equal(await title.inputValue(), 'Sweep the path');
  await page.keyboard.press('ControlOrMeta+Enter');
  await added.waitFor({ state: 'detached' });
  await ready();
  assert.ok(store.view('garden')!.entries.some(entry => entry.item.title === 'Sweep the path' && !entry.item.parentId));
  // An address becomes a link of the new task.
  await page.keyboard.press('Escape');
  await start();
  await query.fill('https://example.com/new');
  await group('Do').getByRole('option', { name: 'Add a task with this link' }).click();
  assert.equal(await title.inputValue(), '');
  await added.getByRole('link', { name: 'https://example.com/new' }).waitFor();
  await page.keyboard.press('Escape');

  for (const [words, opened] of [['inbox', page.getByRole('complementary', { name: 'Inbox' })], ['machines', page.getByRole('complementary', { name: 'Machines' })],
    ['workflows', page.getByRole('dialog', { name: 'Workflows' })], ['how agents', page.getByRole('dialog', { name: 'How agents work with me' })],
    ['settings', page.locator('dialog.space-settings')]] as const) {
    await start();
    await query.fill(words);
    await group('Do').getByRole('option').nth(1).click();
    await opened.waitFor();
    await page.keyboard.press('Escape');
    await opened.waitFor({ state: 'detached' });
  }
  await start();
  await query.fill('theme');
  await group('Do').getByRole('option', { name: 'Switch theme to Light' }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
  await start();
  await query.fill('activity');
  await group('Do').getByRole('option', { name: 'Open Activity' }).click();
  await page.locator('.drawer.activity').first().waitFor();
  await start();
  await query.fill('activity');
  assert.deepEqual(await names(group('Do')), ['Add a task called “activity”'], 'It is open already');
  await query.fill('kitchen');
  await group('Spaces').getByRole('option', { name: 'Kitchen' }).click();
  await page.getByRole('button', { name: 'Space: Kitchen' }).waitFor();
  assert.equal(new URL(page.url()).hash, '#kitchen');

  // Unsaved work is asked about once, and Cancel keeps it.
  await page.goto(url + '/#garden?task=water');
  await sheet('Water everything');
  await page.getByRole('button', { name: 'Edit subtask Buy steel clips' }).click();
  const field = page.getByRole('textbox', { name: 'Subtask title' });
  await field.fill('Buy brass clips');
  const asked: string[] = [];
  let answer = false;
  page.on('dialog', question => { asked.push(question.message()); void (answer ? question.accept() : question.dismiss()); });
  for (answer of [false, true]) {
    await trigger.click();
    await query.fill('soup');
    await dialog.getByRole('option', { name: /Collect soup recipes/ }).click();
    if (!answer) assert.equal(await field.inputValue(), 'Buy brass clips');
  }
  await sheet('Collect soup recipes');
  assert.equal(asked.length, 2);
  assert.match(asked[0], /^Discard unsaved changes/);
  await page.context().close();
}

async function slowAndFailed() {
  const { page, dialog, query, group, selected, press, sheet } = await open({ viewport: { width: 1360, height: 900 } });
  let release = () => {}, answer: { status: number; body: string } | undefined;
  await page.route('**/api/search', async route => {
    await new Promise<void>(done => { release = done; });
    await (answer ? route.fulfill({ ...answer, contentType: 'application/json' }) : route.continue()).catch(() => {});
  });
  // The open space answers at once. Late rows go below, so nothing moves.
  await press();
  await page.keyboard.type('bed');
  assert.deepEqual(await names(group('Tasks')), ['Plan the spring beds', 'Paint the bed frames']);
  await dialog.getByText('Reading the other spaces…').waitFor();
  await page.keyboard.press('ArrowDown');
  const place = async () => JSON.stringify([await selected.locator('strong').innerText(), await selected.boundingBox(), await group('Do').boundingBox()]);
  const before = await place();
  release();
  await group('Also found').waitFor();
  assert.equal(await place(), before, 'A late answer moves nothing');
  assert.deepEqual(await names(group('Tasks')), ['Plan the spring beds', 'Paint the bed frames']);
  assert.ok((await names(group('Also found'))).includes('Bed covers for the night'));
  // The next key sorts everything together.
  await page.keyboard.type(' ');
  assert.equal((await names(group('Tasks')))[0], 'Bed covers for the night');
  assert.equal(await group('Also found').count(), 0);
  await page.keyboard.press('Escape');

  // Nothing here yet. Enter does not add a task while the rest is still being read.
  await press();
  await page.keyboard.type('soup');
  await dialog.getByText('Nothing in this space. Reading the other spaces…').waitFor();
  assert.equal(await selected.count(), 0);
  await page.keyboard.press('Enter');
  assert.ok(await dialog.isVisible());
  const add = await group('Do').boundingBox();
  release();
  await dialog.getByText('Not in this space. Other spaces have it, see below.').waitFor();
  assert.deepEqual(await group('Do').boundingBox(), add);
  await page.keyboard.press('Enter');
  await sheet('Collect soup recipes');

  // Every kind of bad answer is said, and what is here still works.
  await page.goto(url + '/#garden');
  await page.getByRole('button', { name: 'Space: Garden' }).waitFor();
  for (answer of [{ status: 500, body: '{"error":"No"}' }, { status: 200, body: 'null' }, { status: 404, body: 'null' }, { status: 200, body: '{}' }]) {
    await press();
    await page.keyboard.type('bed');
    release();
    await dialog.getByText('The other spaces could not be read. This is only Garden.').waitFor();
    assert.deepEqual(await names(group('Tasks')), ['Plan the spring beds', 'Paint the bed frames']);
    if (answer.body !== '{}') await page.keyboard.press('Escape');
  }
  await query.fill('soup');
  await dialog.getByText('No results found in this space.').waitFor();
  await shot(page, 'desktop-failed');
  answer = undefined;
  await dialog.getByRole('button', { name: 'Try again' }).click();
  await dialog.getByText('Reading the other spaces…', { exact: true }).waitFor();
  release();
  await group('Also found').getByText('Collect soup recipes').waitFor();
  await page.context().close();
}

async function phone() {
  const { page, dialog, query, group, sheet, visit, outside } = await open({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  await visit('house?task=warm');
  await visit('garden?task=labels');
  await page.locator('dialog.details-sheet[open]').getByRole('button', { name: /^Close/ }).first().tap();
  const loaded = page.waitForResponse(url + '/api/search');
  await page.getByRole('button', { name: 'Search or do anything' }).tap();
  await loaded;
  const fits = async () => {
    assert.deepEqual(await dialog.boundingBox(), { x: 0, y: 0, width: 390, height: 844 });
    assert.ok(await dialog.evaluate(element => [element, element.querySelector('.search-list')!].every(box => box.scrollWidth <= box.clientWidth)));
    for (const control of await dialog.locator('button, [role=option], input').all()) {
      const box = await control.boundingBox();
      assert.ok(box && box.height >= 44 && box.width >= 44, await control.innerText());
    }
  };
  assert.deepEqual(await names(group('Recent tasks')), ['Print plant labels', 'Warm the seed bed']);
  assert.ok(parseFloat(await query.evaluate(element => getComputedStyle(element).fontSize)) >= 16);
  await fits();
  await shot(page, 'phone-empty');
  await query.fill('bed');
  await fits();
  await shot(page, 'phone-results');
  // The keyboard covers the lower part. The last row can still be reached above it.
  await dialog.evaluate(element => element.style.setProperty('--keyboard', '336px'));
  assert.ok(await dialog.locator('.search-list').evaluate(list => list.getBoundingClientRect().bottom <= innerHeight - 336));
  await group('Do').getByRole('option').last().scrollIntoViewIfNeeded();
  assert.ok((await group('Do').getByRole('option').last().boundingBox())!.y < 844 - 336);
  await dialog.evaluate(element => element.style.setProperty('--keyboard', '0px'));
  await query.fill('https://github.com/team/garden/pull/41');
  await fits();
  await shot(page, 'phone-pasted-pr');
  await query.fill('Repair the wheelbarrow');
  await dialog.getByText('No results found.').waitFor();
  await fits();
  await shot(page, 'phone-no-result');
  await query.fill('heater');
  await group('Tasks').getByRole('option').tap();
  await sheet('Fix the bed heater');
  assert.equal(new URL(page.url()).hash, '#house?task=heater');
  assert.deepEqual(outside, []);
  await page.context().close();
}

try {
  await keyboard();
  await actions();
  await slowAndFailed();
  await phone();
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  await new Promise(done => server.close(done));
  inboxDb.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
