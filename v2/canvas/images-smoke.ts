// Run after building the canvas. A real server and a disposable database, with generated images only.
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Page } from 'playwright';
import { heif, png } from '../core/image-fixtures.js';
import { PlanningStore } from '../core/planning.js';
import { startFixtureServer } from '../server/server.js';

const directory = mkdtempSync(join(tmpdir(), 'ledger-images-smoke-'));
const shots = process.env.SMOKE_SHOTS;
const dist = join(directory, 'dist');
cpSync(process.env.CANVAS_DIST ?? 'v2/canvas/dist', dist, { recursive: true });
const store = PlanningStore.create(join(directory, 'planning.sqlite'));
store.apply({ action: 'create-space', operation: 'space', spaceId: 's', title: 'Garden planner' });
for (const id of ['task', 'phone'])
  store.createAndPlace({ action: 'create', operation: id, id, kind: 'task', title: 'Compare two layouts for the seed list' }, 's', 'place-' + id);
const { server, url } = await startFixtureServer(store, dist);
writeFileSync(join(dist, 'assets/ux-mock-inbox.png'), png(300, 200, [15, 118, 110]));
const description = { goal: 'Choose one layout', context: '', acceptanceCriteria: '', links: [url + '/assets/ux-mock-inbox.png', 'https://example.org/other.png'] };
store.apply({ action: 'set-description', operation: 'links', id: 'task', revision: 1, description });

const file = (name: string, buffer: Buffer, mimeType = 'image/png') => ({ name, mimeType, buffer });
const blue = png(640, 400), red = png(300, 500, [185, 28, 28]), green = png(500, 300, [21, 128, 61]);
const browser = await chromium.launch();
const errors: string[] = [];
const outside: string[] = [];
function watch(page: Page) {
  page.setDefaultTimeout(5000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { if (!request.url().startsWith(url) && !/^(blob|data):/.test(request.url())) outside.push(request.url()); });
}
// The browser builds the event data itself, as it does for a real drop or paste.
async function transfer(page: Page, type: 'paste' | 'drop', target: string, buffer: Buffer, name: string, text?: string) {
  return page.locator(target).evaluate((element, { type, data, name, text }) => {
    const items = new DataTransfer();
    items.items.add(new File([Uint8Array.from(atob(data), c => c.charCodeAt(0))], name, { type: 'image/png' }));
    if (text) items.setData('text/plain', text);
    const init = { bubbles: true, cancelable: true };
    if (type === 'drop') element.dispatchEvent(new DragEvent('dragover', { ...init, dataTransfer: items }));
    return !element.dispatchEvent(type === 'paste' ? new ClipboardEvent(type, { ...init, clipboardData: items }) : new DragEvent(type, { ...init, dataTransfer: items }));
  }, { type, data: buffer.toString('base64'), name, text });
}
const shot = (page: Page, name: string) => shots ? page.screenshot({ path: join(shots, name + '.png') }) : undefined;

try {
  const context = await browser.newContext({ viewport: { width: 1360, height: 900 }, permissions: ['clipboard-read', 'clipboard-write'] });
  const page = await context.newPage();
  watch(page);
  const images = page.getByRole('region', { name: 'Images' });
  const thumbs = images.locator('button.image-thumb');
  const viewer = page.locator('.image-viewer');
  const button = (name: string | RegExp) => page.getByRole('button', { name, exact: true });
  const count = (n: number) => page.waitForFunction(n => document.querySelectorAll('.task-images button.image-thumb').length === n &&
    !document.querySelector('.image-upload'), n);
  const saved = (task = 'task') => store.readImages('s', task).images;
  await page.goto(url + '/#s?task=task');

  // A link to this canvas is shown. Any other link stays a link.
  await count(1);
  assert.equal(await images.locator('img').getAttribute('src'), '/assets/ux-mock-inbox.png');
  await page.getByRole('link', { name: 'https://example.org/other.png' }).waitFor();
  // The picture is on screen, so its link needs only a name.
  await page.getByRole('link', { name: 'ux-mock-inbox.png', exact: true }).waitFor();

  // Paste from the real clipboard with nothing focused.
  await page.evaluate(async data => {
    const blob = await (await fetch('data:image/png;base64,' + data)).blob();
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
  }, blue.toString('base64'));
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press('ControlOrMeta+v');
  await count(2);
  assert.deepEqual([saved()[0].width, saved()[0].height], [640, 400]);

  // Paste while editing keeps the draft. Text in a field stays text.
  await page.locator('.field[data-field=goal]').getByText('Choose one layout').click();
  const goal = page.getByRole('textbox', { name: 'Goal' });
  await goal.fill('Choose one layout today');
  assert.equal(await transfer(page, 'paste', '.field-box textarea', red, 'red.png'), true);
  await count(3);
  assert.equal(await transfer(page, 'paste', '.field-box textarea', red, 'cells.png', 'one two'), false);
  assert.equal(await transfer(page, 'paste', '.field-box textarea', green, 'green.png', 'green.png'), true);
  await count(4);
  assert.equal(await goal.inputValue(), 'Choose one layout today');
  assert.equal(await goal.evaluate(element => element === document.activeElement), true);
  await goal.press('ControlOrMeta+Enter');
  await page.locator('.field-box').waitFor({ state: 'detached' });
  await page.locator('.save-status .saved').waitFor();
  assert.equal(store.get('task')?.description?.goal, 'Choose one layout today');

  // Drop in the sheet, and beside it.
  assert.equal(await transfer(page, 'drop', '.sheet-body', green, 'dropped.png'), true);
  await count(5);
  assert.equal(await page.locator('dialog[data-drop-images]').count(), 0);
  assert.equal(await transfer(page, 'drop', '.board', green, 'beside.png'), true);
  assert.equal(saved().length, 4);

  // Pick several. Dismissing the picker keeps the sheet.
  const picker = page.getByLabel('Choose images');
  await picker.evaluate(input => input.dispatchEvent(new Event('cancel', { bubbles: true })));
  await picker.setInputFiles([file('a.png', blue), file('photo.heic', heif('heic'), 'image/heic'), file('notes.txt', Buffer.from('x'), 'text/plain')]);
  await images.getByText('Not an image').waitFor();
  await button('Discard notes.txt').click();
  await count(7);
  await images.getByText('No preview in this browser').waitFor();
  assert.deepEqual(saved().slice(-2).map(i => i.type), ['image/png', 'image/heic']);

  // Progress, a lost connection, and Retry with the same operation.
  let hold: () => void = () => {};
  const held = new Promise<void>(resolve => { hold = resolve; });
  const operations: string[] = [];
  await page.route('**/items/task/images', async route => {
    operations.push(JSON.parse(Buffer.from(route.request().headers()['x-ledger-image'], 'base64').toString()).operation);
    if (operations.length > 1) return route.continue();
    await held;
    await route.abort();
  });
  await picker.setInputFiles([file('slow.png', red), file('second.png', green)]);
  await images.getByRole('progressbar', { name: 'Uploading slow.png' }).waitFor();
  await images.getByText('Waiting', { exact: true }).waitFor();
  await shot(page, 'desktop-progress');
  hold();
  await images.getByText('Connection lost.').waitFor();
  await page.waitForFunction(() => document.querySelectorAll('.image-upload').length === 1);
  assert.equal(saved().length, 7);
  await shot(page, 'desktop-failure');
  // The failure is still there after closing and opening the task.
  await button('Close').click();
  await page.locator('#card-task').waitFor();
  await page.evaluate(() => { location.hash = '#s?task=task'; });
  await images.getByText('Connection lost.').waitFor();
  await images.getByRole('button', { name: 'Retry' }).click();
  await count(9);
  assert.equal(operations[2], operations[0]);
  await page.unroute('**/items/task/images');

  // Bytes that are not an image are refused by the server.
  await picker.setInputFiles(file('fake.png', Buffer.from('<html></html>')));
  await images.getByText(/^Unsupported image/).waitFor();
  assert.equal(await images.getByRole('button', { name: 'Retry' }).count(), 0);
  await button('Discard fake.png').click();

  // Everything is there after a reload.
  await page.reload();
  await count(9);
  await shot(page, 'desktop-sheet');

  // Full size, next and previous, caption, Escape.
  await thumbs.first().click();
  const counter = viewer.getByText(/ of 9$/);
  assert.equal(await counter.textContent(), '1 of 9');
  assert.equal(await button('Previous image').isDisabled(), true);
  await page.keyboard.press('ArrowRight');
  await viewer.getByText('2 of 9').waitFor();
  await button('Next image').click();
  await viewer.getByText('3 of 9').waitFor();
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await viewer.getByText('1 of 9').waitFor();
  const caption = viewer.getByRole('textbox', { name: 'Caption' });
  await caption.fill('Wide list, one column');
  await caption.press('Enter');
  await viewer.getByRole('img', { name: 'Wide list, one column' }).waitFor();
  assert.equal(saved()[0].caption, 'Wide list, one column');
  await viewer.getByRole('img').click();
  assert.equal(await viewer.locator('.image-stage').getAttribute('data-zoomed'), 'true');
  await viewer.getByRole('img').click();
  await shot(page, 'desktop-viewer');
  await caption.fill('dropped');
  await caption.press('Escape');
  assert.equal(await caption.inputValue(), 'Wide list, one column');
  await page.keyboard.press('Escape');
  await viewer.waitFor({ state: 'detached' });
  await page.locator('dialog.details-sheet[open]').waitFor();
  await images.getByText('Wide list, one column').waitFor();

  // An unshown type says so and can still be downloaded.
  await thumbs.nth(5).click();
  await viewer.getByText(/This browser cannot show HEIC/).waitFor();
  const [download] = await Promise.all([page.waitForEvent('download'), viewer.getByRole('link', { name: 'Download' }).click()]);
  assert.match(download.suggestedFilename(), /\.heic$/);
  await page.keyboard.press('Escape');

  // Remove, undo, and a change made elsewhere while the sheet is open.
  await thumbs.first().click();
  await viewer.getByRole('button', { name: 'Remove' }).click();
  await images.getByText('Image removed').waitFor();
  assert.equal(saved().length, 7);
  await page.waitForTimeout(2500); // Survives the next canvas read.
  await shot(page, 'desktop-removed');
  await images.getByRole('button', { name: 'Undo' }).click();
  await count(9);
  assert.equal(saved()[0].caption, 'Wide list, one column');
  store.editImage({ action: 'remove-image', operation: 'agent', spaceId: 's', taskId: 'task', imageId: saved()[1].id, revision: 1 });
  await count(8);

  // A new item with images. The sheet opens on it and they upload.
  await button('Close').click();
  await button('Add item').click();
  await button('Create task').click();
  await page.getByRole('textbox', { name: 'Title', exact: true }).fill('Pick a colour');
  await transfer(page, 'paste', 'dialog.new-task', red, 'new.png');
  await page.getByLabel('Choose images').setInputFiles([file('b.png', blue), file('no.png', green)]);
  await button('Discard no.png').click();
  assert.equal(await images.getByText('Uploads when you add it').count(), 2);
  await shot(page, 'desktop-add');
  await button('Add task').click();
  await page.getByRole('heading', { name: 'Pick a colour', level: 2 }).waitFor();
  await count(2);
  const created = store.view('s')!.entries.find(e => e.item.title === 'Pick a colour')!;
  assert.deepEqual(created.images?.map(i => i.width), [300, 640]);

  // Phone width. The sheet is modal, so Escape must only close the image.
  const phone = await (await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 })).newPage();
  watch(phone);
  await phone.goto(url + '/#s?task=phone');
  const section = phone.getByRole('region', { name: 'Images' });
  const choose = phone.getByLabel('Choose images');
  // `image/*` alone makes iOS offer photos and the camera, and convert HEIC.
  assert.equal(await choose.getAttribute('accept'), 'image/*');
  assert.equal(await choose.evaluate(input => (input as HTMLInputElement).multiple), true);
  await choose.evaluate(input => input.dispatchEvent(new Event('cancel', { bubbles: true })));
  const [chooser] = await Promise.all([phone.waitForEvent('filechooser'), section.getByRole('button', { name: 'Add images' }).tap()]);
  await chooser.setFiles([file('1.png', red), file('2.png', blue), file('3.png', green)]);
  await phone.waitForFunction(() => document.querySelectorAll('.task-images button.image-thumb').length === 3);
  assert.equal(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  const add = (await section.getByRole('button', { name: 'Add images' }).boundingBox())!;
  assert.ok(add.height >= 44 && add.width >= 44);
  await section.scrollIntoViewIfNeeded();
  await shot(phone, 'phone-sheet');
  await section.locator('button.image-thumb').nth(1).tap();
  const full = phone.locator('.image-viewer');
  await full.getByText('2 of 3').waitFor();
  assert.equal(await full.evaluate(element => element.scrollWidth <= innerWidth), true);
  await full.getByRole('button', { name: 'Next image' }).tap();
  await full.getByText('3 of 3').waitFor();
  await shot(phone, 'phone-viewer');
  await phone.keyboard.press('Escape');
  await full.waitFor({ state: 'detached' });
  await phone.locator('dialog.details-sheet[open]').waitFor();
  assert.deepEqual(errors, []);
  assert.deepEqual(outside, []);
  console.log('Task images smoke passed');
} finally {
  await browser.close();
  server.closeAllConnections();
  server.close();
  store.close();
  rmSync(directory, { recursive: true, force: true });
}
