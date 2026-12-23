// Run after building the canvas. The new-task window and editing in place, against a real server and a
// disposable database with invented data. Nothing contacts GitHub.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { chromium, type Locator, type Page } from 'playwright';
import { png } from '../core/image-fixtures.js';
import { PlanningStore } from '../core/planning.js';
import { FollowStore, type Observation } from '../follow/store.js';
import { startFixtureServer } from '../server/server.js';

const dir = mkdtempSync(join(tmpdir(), 'ledger-forms-smoke-'));
const shots = process.env.SMOKE_SHOTS;
const store = PlanningStore.create(join(dir, 'planning.sqlite'));
store.apply({ action: 'create-space', operation: 'space', spaceId: 's', title: 'Garden planner', repositories: ['team/garden'] });
store.apply({ action: 'create-space', operation: 'other', spaceId: 'z', title: 'Kitchen' });
const text = { goal: 'Choose one layout for the seed list', context: 'Two sketches exist. See https://example.org/sketches for both.',
  acceptanceCriteria: 'The list fits on a phone\nBoth seasons are visible', links: [] };
for (const [id, title, space] of [['plan', 'Plan the spring beds', 's'], ['list', 'Compare two layouts', 's'], ['order', 'Order the seeds', 's'], ['oven', 'Clean the oven', 'z'], ['beds', 'Dig the north bed', 's'], ['shed', 'Empty the shed', 's']])
  store.createAndPlace({ action: 'create', operation: id, id, kind: 'task', title, description: text }, space, 'place-' + id);
store.createAndPlace({ action: 'create', operation: 'bare', id: 'bare', kind: 'task', title: 'Water the lemon tree' }, 's', 'place-bare');

const inboxFile = join(dir, 'pr-inbox.sqlite');
const inboxDb = new DatabaseSync(inboxFile);
const follow = new FollowStore(inboxDb);
const pull = (number: number) => 'https://github.com/team/garden/pull/' + number;
function observe(number: number) {
  const ref = { repo: 'team/garden', repoId: 'R_garden', number };
  follow.follow(ref);
  follow.observe(ref, { at: Date.now() - 100, state: 'open', head: 'a'.repeat(40), checks: 'SUCCESS', draft: true, merged: false,
    title: 'Draw the beds', base: 'main', reviews: 'x', comments: 'x', reviewStates: [], reviewFingerprints: [] } as Observation);
}
observe(9);

const { server, url } = await startFixtureServer(store, resolve(process.env.CANVAS_DIST ?? 'v2/canvas/dist'), 0,
  undefined, undefined, undefined, undefined, undefined, undefined, inboxFile);
const browser = await chromium.launch();
const errors: string[] = [];
function watch(page: Page) {
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
}
const shot = async (page: Page, name: string) => {
  if (!shots) return;
  for (const colorScheme of ['dark', 'light'] as const) {
    await page.emulateMedia({ colorScheme });
    await page.screenshot({ path: join(shots, `${name}-${colorScheme}.png`) });
  }
};
const get = (id: string) => store.get(id)!;
const inSpace = (space = 's') => store.view(space)!.entries;
const titled = (title: string, space = 's') => inSpace(space).filter(entry => entry.item.title === title);
const agent = (id: string, change: Partial<typeof text>) => store.apply({ action: 'set-description', operation: crypto.randomUUID(), id,
  revision: get(id).revision, description: { ...get(id).description!, ...change } });
async function until(check: () => unknown, what: string) {
  for (let i = 0; i < 160; i++) { if (check()) return; await new Promise(done => setTimeout(done, 50)); }
  assert.fail('Timed out · ' + what);
}
async function paste(target: Locator, { value, image }: { value?: string; image?: Buffer }) {
  await target.focus();
  await target.evaluate((element, { value, image }) => {
    const data = new DataTransfer();
    if (value) data.setData('text/plain', value);
    if (image) data.items.add(new File([Uint8Array.from(atob(image), c => c.charCodeAt(0))], 'sketch.png', { type: 'image/png' }));
    // A synthetic paste inserts nothing by itself.
    if (element.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data })) && value) document.execCommand('insertText', false, value);
  }, { value, image: image?.toString('base64') });
}
const focused = (target: Locator) => target.evaluate(element => element === document.activeElement);
const caret = (target: Locator) => target.evaluate(element => (element as HTMLTextAreaElement).selectionStart);

async function desktop() {
  const context = await browser.newContext({ viewport: { width: 1360, height: 900 }, colorScheme: 'dark' });
  const page = await context.newPage();
  watch(page);
  const button = (name: string | RegExp) => page.getByRole('button', { name, exact: true });
  const box = (name: string) => page.getByRole('textbox', { name, exact: true });
  const field = (name: string) => page.locator(`.field[data-field=${name}]`);
  const status = page.locator('.save-status');
  const form = page.locator('dialog.new-task');
  const visit = async (id: string, space = 's') => {
    await page.goto('about:blank');
    await page.goto(`${url}/#${space}?task=${id}`);
    await page.locator('dialog.details-sheet[open]').waitFor();
  };
  async function openNew(kind: 'task' | 'idea' = 'task') {
    await button('Add item').click();
    await button('Create ' + kind).click();
    await form.waitFor();
  }

  return { page, button, box, field, form, status, visit, openNew };
}

async function newTask() {
  const { page, button, box, form, visit, openNew } = await desktop();
  // Opened from a task, it suggests that task as the parent. Everything goes in at once.
  await visit('plan');
  await openNew();
  assert.equal(await focused(box('Title')), true);
  await form.locator('.token', { hasText: 'Plan the spring beds' }).waitFor();
  await box('Title').fill('Draw the beds to scale');
  await box('Title').press('Enter');
  assert.equal(await focused(box('Goal')), true);
  await page.keyboard.type('The beds are on paper');
  await box('Done when 1').click();
  await page.keyboard.type('Every bed has a size');
  await page.keyboard.press('Enter');
  await page.keyboard.type('North is marked');
  await paste(box('Context'), { value: `Start from ${pull(9)}/files today` });
  assert.equal(await box('Context').inputValue(), `Start from ${pull(9)}/files today`);
  const card = form.locator('.new-pull', { hasText: 'garden #9' });
  await card.getByText('Found in what you pasted.').waitFor();
  // Nothing is chosen for the operator.
  assert.equal(await card.locator('[aria-pressed=true]').count(), 0);
  await card.getByRole('button', { name: 'Merging it finishes this task' }).click();
  await button('Link').click();
  await box('Link').fill('example.org');
  await box('Link').press('Enter');
  await form.getByText(/Enter an address that starts with/).waitFor();
  await box('Link').fill('https://example.org/scale');
  await box('Link').press('Enter');
  await form.getByRole('link', { name: 'https://example.org/scale' }).waitFor();
  await paste(box('Context'), { image: png(320, 200) });
  await form.getByText('Uploads when you add it').waitFor();
  await form.locator('.new-after').getByRole('button', { name: 'Add' }).click();
  await page.getByRole('combobox', { name: 'Choose a prerequisite' }).fill('compare');
  await page.keyboard.press('Enter');
  await form.locator('.new-after .token', { hasText: 'Compare two layouts' }).waitFor();
  await shot(page, 'new-task-desktop');
  await box('Title').press('ControlOrMeta+Enter');
  await page.getByRole('heading', { name: 'Draw the beds to scale' }).waitFor();
  const [made] = titled('Draw the beds to scale');
  assert.equal(made.item.parentId, 'plan');
  assert.deepEqual(made.dependencyIds, ['list']);
  assert.deepEqual(made.item.description, { goal: 'The beds are on paper', acceptanceCriteria: 'Every bed has a size\nNorth is marked',
    context: `Start from ${pull(9)}/files today`, links: [pull(9), 'https://example.org/scale'] });
  await until(() => store.readImages('s', made.item.id).images.length === 1, 'the image uploads after the task');
  const requirements = () => store.readPrRequirements('s', made.item.id);
  await until(() => requirements().handoffs[0]?.localWorkComplete, 'the PR is linked');
  assert.deepEqual(requirements().links.map(link => [link.pr.number, link.kind, link.kind === 'delivery' && link.condition, link.kind === 'delivery' && link.base]), [[9, 'delivery', 'merge', 'main']]);

  // A half-written task survives closing and reloading. Images do not survive a reload, and it says so.
  await openNew();
  await button('Not under Draw the beds to scale').click();
  await box('Title').fill('Buy compost');
  await box('Context').fill('Twelve bags');
  await paste(box('Context'), { image: png(300, 300) });
  await form.getByText('Uploads when you add it').waitFor();
  await page.keyboard.press('Escape');
  await form.waitFor({ state: 'detached' });
  assert.equal(titled('Buy compost').length, 0);
  await page.locator('dialog.details-sheet[open]').waitFor(); // Back at the task it was opened from.
  await openNew();
  assert.equal(await box('Title').inputValue(), 'Buy compost');
  await form.getByText('Uploads when you add it').waitFor();
  page.once('dialog', dialog => void dialog.accept());
  await page.reload();
  await openNew();
  assert.equal(await box('Title').inputValue(), 'Buy compost');
  assert.equal(await box('Context').inputValue(), 'Twelve bags');
  await form.getByText('1 image was not kept. Add it again.').waitFor();
  await form.getByText('This is the task you started earlier.').waitFor();

  // A lost reply. The window keeps the text, a retry makes no second task, and later words still arrive.
  const sent: string[] = [];
  await page.route('**/api/commands', async route => {
    sent.push(route.request().postData()!);
    await route.fetch();
    await route.abort();
  }, { times: 1 });
  await button('Add task').click();
  await form.getByText(/did not confirm it.*will not be added twice/).waitFor();
  await page.reload();
  await openNew();
  await form.getByText(/did not confirm this task last time/).waitFor();
  await box('Context').fill('Twelve bags, peat free');
  page.on('request', request => { if (request.url().endsWith('/api/commands')) sent.push(request.postData()!); });
  await button('Add task').click();
  await form.waitFor({ state: 'detached' });
  assert.equal(sent[1], sent[0]);
  await until(() => titled('Buy compost')[0]?.item.description?.context === 'Twelve bags, peat free', 'later words are saved');
  assert.equal(titled('Buy compost').length, 1);

  // Add and write another keeps the space and the parent. An idea takes neither parent nor order.
  await visit('plan');
  await openNew();
  await box('Title').fill('Measure the fence');
  await button('Add and write another').click();
  await form.getByText('Added “Measure the fence”. Write the next one.').waitFor();
  assert.equal(await box('Title').inputValue(), '');
  assert.equal(await focused(box('Title')), true);
  await box('Title').fill('Paint the fence');
  await form.locator('.token', { hasText: 'Plan the spring beds' }).waitFor();
  await button('Save as idea').click();
  await page.getByRole('alertdialog', { name: 'Save as idea' }).getByRole('button', { name: 'Save without them' }).click();
  await form.waitFor({ state: 'detached' });
  assert.equal(titled('Measure the fence')[0].item.parentId, 'plan');
  assert.deepEqual([titled('Paint the fence')[0].item.kind, titled('Paint the fence')[0].item.parentId ?? null], ['idea', null]);

  // Another space, an unregistered repository and a refusal that adds nothing.
  await openNew();
  await form.getByRole('combobox', { name: 'Space' }).selectOption('z');
  await box('Title').fill('Descale the kettle');
  await paste(box('Context'), { value: pull(9) });
  await form.getByText('It stays a plain link. team/garden is not a repository of this space.').waitFor();
  await page.route('**/api/commands', route => route.fulfill({ status: 400, json: { error: 'Not today' } }), { times: 1 });
  await button('Add task').click();
  await form.getByText('Nothing was added. Not today.').waitFor();
  await button('Add task').click();
  await page.waitForURL(/#z\?task=/);
  assert.deepEqual(titled('Descale the kettle', 'z')[0].item.description?.links, [pull(9)]);

  // GitHub evidence that is pending never holds the task back.
  await visit('bare');
  await openNew();
  await box('Title').fill('Follow the shed plans');
  await paste(box('Context'), { value: pull(12) });
  await button('Just follow it').click();
  await button('Add task').click();
  await page.getByRole('heading', { name: 'Follow the shed plans' }).waitFor();
  await page.getByText('Waiting for GitHub before adding garden #12…').waitFor();
  await page.clock.install();
  const asked = page.waitForResponse(response => response.url().endsWith('/github'));
  await page.reload();
  await page.getByText(/garden #12…/).waitFor();
  await (await asked).finished();
  observe(12);
  await page.clock.fastForward(16_000);
  await until(() => store.readPrRequirements('s', titled('Follow the shed plans')[0].item.id).links[0]?.kind === 'tracking', 'it is linked later');

}

async function editing() {
  const { page, button, box, field, status, visit } = await desktop();
  await visit('list');
  const revision = () => get('list').revision;
  // A link opens. It does not start an edit.
  assert.equal(await field('context').getByRole('link').getAttribute('href'), 'https://example.org/sketches');
  await page.evaluate(() => document.addEventListener('click', event => event.preventDefault(), { once: true, capture: true }));
  await field('context').getByRole('link').click();
  assert.equal(await page.locator('.field[data-editing]').count(), 0);
  // Tab moves between fields, Enter starts, Escape finishes and saves.
  await button('Edit goal').focus();
  await page.keyboard.press('Tab');
  assert.equal(await focused(button('Edit done when')), true);
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Enter');
  assert.equal(await focused(box('Goal')), true);
  await page.keyboard.type(' and season');
  await status.getByText('Saving…').waitFor();
  const before = revision();
  await page.keyboard.press('Escape');
  assert.equal(await focused(button('Edit goal')), true);
  await status.getByText('Saved', { exact: true }).last().waitFor();
  await page.locator('dialog.details-sheet[open]').waitFor();
  assert.equal(get('list').description?.goal, text.goal + ' and season');
  assert.equal(revision(), before + 1);

  // It saves after a pause while the field stays open, and undo returns to the start of the session.
  await field('goal').locator('p').click();
  await box('Goal').press('ControlOrMeta+a');
  await page.keyboard.type('One');
  await until(() => get('list').description?.goal === 'One', 'saves after a pause');
  await page.keyboard.type(' layout');
  await until(() => get('list').description?.goal === 'One layout', 'saves again');
  assert.equal(await focused(box('Goal')), true);
  await button('Undo edit of goal').click();
  await until(() => get('list').description?.goal === text.goal + ' and season', 'undo saves the earlier text');
  assert.equal(await box('Goal').inputValue(), text.goal + ' and season');
  await box('Goal').press('Escape');
  const typed = store.activity('s')!.entries.filter(entry => entry.itemId === 'list').slice(0, 3);
  assert.deepEqual(typed.map(entry => entry.saves), [undefined, 2, undefined]);

  // Clicking puts the caret where the text was clicked.
  const words = (await field('context').locator('p').boundingBox())!;
  await page.mouse.click(words.x + 24, words.y + 8);
  const at = await caret(box('Context'));
  assert.ok(at > 0 && at < 8, 'caret at ' + at);

  // A change of another field appears without moving the caret or the focus.
  await page.keyboard.type('XY');
  agent('list', { goal: 'Their goal' });
  await field('goal').getByText('Their goal').waitFor();
  assert.equal(await focused(box('Context')), true);
  assert.equal(await caret(box('Context')), at + 2);
  await until(() => get('list').description?.context.includes('XY'), 'both changes are kept');
  assert.equal(get('list').description?.goal, 'Their goal');
  await page.waitForTimeout(2300);
  assert.equal(await caret(box('Context')), at + 2);

  // Images pasted while editing. The text stays open.
  await paste(box('Context'), { image: png(200, 200) });
  await until(() => store.readImages('s', 'list').images.length === 1, 'pasted image');
  assert.equal(await focused(box('Context')), true);
  await shot(page, 'edit-desktop');

  // The same field changed elsewhere. Each answer in turn.
  for (const [choice, expected] of [['Use theirs', 'Theirs'], ['Keep mine', 'Mine'], ['Combine', 'Mine\n\nTheirs']] as const) {
    await box('Context').fill('Base');
    await until(() => get('list').description?.context === 'Base', 'base text');
    await box('Context').fill('Mine');
    agent('list', { context: 'Theirs' });
    const conflict = page.locator('.field-conflict');
    await conflict.getByText('The context was changed somewhere else while you were writing').waitFor();
    assert.equal(await conflict.locator('blockquote').textContent(), 'Theirs');
    assert.equal(await box('Context').inputValue(), 'Mine');
    if (choice === 'Combine') await shot(page, 'conflict-desktop');
    await conflict.getByRole('button', { name: choice }).click();
    await conflict.waitFor({ state: 'detached' });
    assert.equal(await box('Context').inputValue(), expected);
    assert.equal(await focused(box('Context')), true);
    await until(() => get('list').description?.context === expected, choice);
  }

  // Too long to save. It says so, and nothing is cut off.
  for (const size of [15_800, 40_000]) {
    await box('Context').fill('x'.repeat(size));
    await page.getByText(/^Not saved\. The text is too long\..*Your text is kept in this browser\.$/).waitFor();
    assert.equal((await box('Context').inputValue()).length, size);
  }

  // Offline. The text stays, the failure is plain, and it survives a reload.
  await page.route('**/api/commands', route => route.abort());
  await box('Context').fill('Written without a connection');
  await page.getByText(/^Not saved\..*Your text is kept in this browser\.$/).waitFor();
  await status.getByText('Not saved', { exact: true }).waitFor();
  await page.unroute('**/api/commands');
  await button('Retry saving context').click();
  await until(() => get('list').description?.context === 'Written without a connection', 'retry');
  await page.route('**/api/commands', route => route.abort());
  await box('Context').fill('Kept over a reload');
  await status.getByText('Not saved', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await button('Close').click();
  await page.getByText('Context of “Compare two layouts” is not saved').waitFor();
  await page.unroute('**/api/commands');
  await page.reload();
  await until(() => get('list').description?.context === 'Kept over a reload', 'saved by the next page');

  // Closing, going back and hiding the page while it saves.
  await visit('list');
  await field('goal').click();
  await box('Goal').fill('Closed at once');
  await button('Close').click();
  await until(() => get('list').description?.goal === 'Closed at once', 'close');
  await visit('list');
  await field('title').click();
  await box('Title').fill('Compare three layouts');
  await page.evaluate(() => { location.hash = '#s?task=order'; });
  await page.getByRole('heading', { name: 'Order the seeds' }).waitFor();
  await until(() => get('list').title === 'Compare three layouts', 'navigation');
  await field('goal').click();
  await box('Goal').fill('Left by closing the tab');
  await page.goto('about:blank');
  await until(() => get('order').description?.goal === 'Left by closing the tab', 'page hide');

  // A lost reply is not a conflict with ourselves.
  await visit('order');
  await page.route('**/api/commands', async route => { await route.fetch(); await route.abort(); }, { times: 1 });
  await field('goal').click();
  await box('Goal').fill('Seeds are here');
  await box('Goal').press('Escape');
  await button('Retry saving goal').click();
  await status.getByText('Saved', { exact: true }).last().waitFor();
  assert.equal(await page.locator('.field-conflict').count(), 0);

  // Done when: one line each. Enter adds, Backspace on an empty line removes, several pasted lines make several.
  await field('acceptanceCriteria').locator('li').first().click();
  assert.equal(await page.locator('.criteria input[type=checkbox], .field input[type=checkbox]').count(), 0);
  await box('Done when 1').press('End');
  await page.keyboard.press('Enter');
  assert.equal(await focused(box('Done when 2')), true);
  await page.keyboard.press('Backspace');
  assert.equal(await page.locator('.criteria textarea').count(), 2);
  assert.equal(await focused(box('Done when 1')), true);
  await button('Add another').click();
  await paste(box('Done when 3'), { value: '- Beans\n- [ ] Peas\n\n2. Kale' });
  assert.equal(await focused(box('Done when 5')), true);
  await page.keyboard.press('Escape');
  await until(() => get('order').description?.acceptanceCriteria === text.acceptanceCriteria + '\nBeans\nPeas\nKale', 'criteria');

  // An empty field starts as a quiet button. An empty title is never saved.
  await visit('bare');
  await button('Add goal').click();
  await page.keyboard.type('It has enough water');
  await page.keyboard.press('ControlOrMeta+Enter');
  await until(() => get('bare').description?.goal === 'It has enough water', 'first goal');
  await field('title').click();
  await box('Title').fill('');
  await box('Title').press('Enter');
  await page.getByRole('heading', { name: 'Water the lemon tree' }).waitFor();
  assert.equal(get('bare').title, 'Water the lemon tree');

}

async function onPhone() {
  const handset = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2, colorScheme: 'dark' });
  const phone = await handset.newPage();
  watch(phone);
  const tap = (name: string) => phone.getByRole('button', { name, exact: true }).tap();
  const input = (name: string) => phone.getByRole('textbox', { name, exact: true });
  const fits = () => phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
  const large = (target: Locator) => target.evaluate(element => parseFloat(getComputedStyle(element).fontSize) >= 16);
  await phone.goto(url + '/#s?task=beds');
  await phone.locator('.field[data-field=context] p').tap({ position: { x: 20, y: 8 } });
  assert.equal(await focused(input('Context')), true);
  assert.equal(await large(input('Context')), true);
  // The buttons and the text stay above a keyboard.
  await phone.evaluate(`Object.defineProperty(visualViewport, 'height', { configurable: true, get: () => innerHeight - 336 });
    visualViewport.dispatchEvent(new Event('resize'))`);
  const bar = phone.getByRole('toolbar', { name: 'Add to this task' });
  const bottom = async (target: Locator) => { const { y, height } = (await target.boundingBox())!; return y + height; };
  assert.ok(await bottom(bar) <= 844 - 336 + 1);
  assert.ok(await bottom(input('Context')) <= (await bar.boundingBox())!.y + 1);
  // Safari also scrolls the page by its keyboard, and innerHeight shrinks with it.
  await phone.evaluate(`document.querySelector('dialog').style.translate = '0 -150px';
    Object.defineProperty(window, 'innerHeight', { configurable: true, get: () => 844 - 150 });
    Object.defineProperty(visualViewport, 'height', { configurable: true, get: () => 844 - 336 });
    Object.defineProperty(visualViewport, 'offsetTop', { configurable: true, get: () => 150 });
    visualViewport.dispatchEvent(new Event('resize'))`);
  assert.ok(Math.abs(await bottom(bar) - (844 - 336)) <= 1);
  await phone.evaluate(`document.querySelector('dialog').style.translate = '';
    delete window.innerHeight; delete visualViewport.offsetTop;
    visualViewport.dispatchEvent(new Event('resize'))`);
  await input('Context').fill(text.context + ' Bring string.');
  await shot(phone, 'edit-phone');
  const [chooser] = await Promise.all([phone.waitForEvent('filechooser'), bar.getByRole('button', { name: 'Image' }).tap()]);
  await chooser.setFiles({ name: 'bed.png', mimeType: 'image/png', buffer: png(300, 200) });
  await until(() => store.readImages('s', 'beds').images.length === 1, 'phone image');
  assert.equal(await focused(input('Context')), true);
  agent('beds', { context: 'Use the long string instead.' });
  await phone.locator('.field-conflict').waitFor();
  assert.equal(await fits(), true);
  await phone.locator('.field-conflict').scrollIntoViewIfNeeded();
  await shot(phone, 'conflict-phone');
  await phone.getByRole('button', { name: 'Keep mine' }).tap();
  await bar.getByRole('button', { name: 'Done' }).tap();
  await bar.waitFor({ state: 'detached' });
  await until(() => get('beds').description?.context.includes('Bring string.'), 'phone text');
  await phone.locator('.field[data-field=goal]').tap();
  await bar.getByRole('button', { name: 'Link' }).tap();
  const box = phone.getByRole('combobox', { name: 'Add to this task' });
  await phone.waitForFunction(() => document.activeElement?.getAttribute('role') === 'combobox');
  assert.equal(await large(box), true);
  await box.fill('https://example.org/string');
  await phone.getByRole('option', { name: /Add as a link/ }).tap();
  await phone.locator('.add-sheet').waitFor({ state: 'detached' });
  await until(() => get('beds').description?.links.includes('https://example.org/string'), 'phone link');

  // The new-task sheet asks for a title and shows the rest on demand.
  await tap('Close');
  await tap('Add item');
  await tap('Create task');
  await phone.locator('dialog.new-task').waitFor();
  assert.equal(await focused(input('Title')), true);
  await input('Title').fill('Sharpen the spade before the beds are dug');
  assert.equal(await input('Goal').count(), 0);
  await shot(phone, 'new-task-phone');
  await tap('Goal, context, links or images…');
  await phone.waitForFunction(() => document.activeElement?.closest('label')?.textContent?.startsWith('Goal'));
  await phone.keyboard.type('It cuts clay');
  await tap('Done when');
  await phone.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Done when 1');
  await phone.keyboard.type('The edge is straight');
  await tap('Starts after');
  await phone.getByRole('combobox', { name: 'Choose a prerequisite' }).fill('shed');
  await phone.getByRole('option', { name: /Empty the shed/ }).tap();
  for (const target of [input('Title'), input('Goal'), input('Done when 1'), input('Context')]) assert.equal(await large(target), true);
  assert.equal(await fits(), true);
  await shot(phone, 'new-task-phone-full');
  await phone.getByRole('button', { name: 'Add', exact: true }).first().tap();
  await until(() => titled('Sharpen the spade before the beds are dug').length === 1, 'phone task');
  const [spade] = titled('Sharpen the spade before the beds are dug');
  assert.deepEqual([spade.item.description?.goal, spade.item.description?.acceptanceCriteria, spade.dependencyIds], ['It cuts clay', 'The edge is straight', ['shed']]);

}

try {
  // Each flow has its own browser context and its own tasks.
  await Promise.all([newTask(), editing(), onPhone()]);
  assert.deepEqual(errors, []);
  console.log('Forms smoke passed');
} catch (error) {
  for (const [index, page] of browser.contexts().flatMap(context => context.pages()).entries())
    if (shots) await page.screenshot({ path: join(shots, `failure-${index}.png`) });
  throw error;
} finally {
  await browser.close();
  server.closeAllConnections();
  server.close();
  inboxDb.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
