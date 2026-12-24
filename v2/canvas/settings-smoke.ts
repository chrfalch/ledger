// Run after building the canvas. Task place, sharing and space settings against a real server
// and a disposable database with invented data. Nothing contacts GitHub.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, type Locator, type Page } from 'playwright';
import { PlanningStore } from '../core/planning.js';
import { startFixtureServer } from '../server/server.js';
import { manage } from './smoke-more.js';

const dir = mkdtempSync(join(tmpdir(), 'ledger-settings-smoke-'));
const shots = process.env.SMOKE_SHOTS;
const store = PlanningStore.create(join(dir, 'planning.sqlite'));
const op = () => crypto.randomUUID();
store.apply({ action: 'create-space', operation: op(), spaceId: 's', title: 'Garden planner', repositories: ['team/garden', 'team/greenhouse'], logins: { own: ['robin'], internal: ['kim-soil', 'sam-seeds'] } });
store.apply({ action: 'create-space', operation: op(), spaceId: 'k', title: 'Kitchen', repositories: ['team/kitchen'], logins: { internal: ['alex-cooks'] } });
store.apply({ action: 'create-space', operation: op(), spaceId: 'h', title: 'Herbs', parentSpaceId: 's' });
store.apply({ action: 'create-space', operation: op(), spaceId: 'm', title: 'Mint', parentSpaceId: 'h' });
for (const [id, title, kind] of [['plan', 'Plan the spring beds', 'task'], ['clash', 'Trim the hedge', 'task'], ['phone', 'Build the greenhouse', 'task'], ['pond', 'A small pond', 'idea'], ['parent', 'Prepare the soil', 'task']] as const)
  store.createAndPlace({ action: 'create', operation: op(), id, kind, title }, 's', op());
store.apply({ action: 'create-row', operation: op(), parentId: 'parent', rowId: 'row', revision: 0, title: 'Sieve the compost' });
store.promoteAndPlace({ action: 'promote-row', operation: op(), parentId: 'parent', rowId: 'row', revision: 1, childId: 'child' }, 's', op());

const fleetFile = join(dir, 'fleet.json');
const machine = (id: string, capabilities: string[], ago = 0) => ({ id, lastSeen: Date.now() - ago, runningTasks: 0, subscriptionRemaining: 60, capabilities });
const report = (machines: unknown[]) => writeFile(fleetFile, JSON.stringify({ machines, events: [] }));
await report([]);

const { server, url } = await startFixtureServer(store, resolve(process.env.CANVAS_DIST ?? 'v2/canvas/dist'), 0, undefined, fleetFile);
const browser = await chromium.launch();
const errors: string[] = [];
const item = (id: string) => store.get(id)!;
const space = (id = 's') => store.view(id)!.space;
const placed = (id: string, spaceId: string) => { const found = store.getPlacement(spaceId, id); return !!found && !('removed' in found); };
const until = async (test: () => boolean, message: string) => {
  for (let i = 0; i < 100; i++) { if (test()) return; await new Promise(next => setTimeout(next, 50)); }
  assert.fail(message);
};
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
  const writes: { action: string }[] = [];
  page.on('request', request => { if (request.url().endsWith('/api/commands')) writes.push(request.postDataJSON()); });
  const card = page.locator('.settings-card');
  const row = (name: string) => card.getByRole('group', { name, exact: true });
  const button = (name: string | RegExp) => page.getByRole('button', { name, exact: typeof name === 'string' });
  const option = (text: string | RegExp) => page.locator('.rule-picker').getByRole('option').filter({ hasText: text }).first();
  const saved = () => page.locator('.save-status .saved').waitFor();
  const undo = () => button('Undo the last change').click();
  const visit = async (id: string, spaceId = 's') => {
    await page.goto('about:blank');
    await page.goto(`${url}/#${spaceId}?task=${id}`);
    await card.waitFor();
  };
  const settings = async (choice = 'Space settings') => {
    await page.locator('.space-trigger').click();
    if (choice === 'New space') await button(choice).click();
    else await manage(page, choice);
    await page.locator('.space-settings').waitFor();
  };
  return { page, card, row, button, option, saved, undo, visit, settings, writes };
}

async function task() {
  const { page, card, row, button, option, saved, undo, visit, writes } = await open({ width: 1360, height: 900 });
  await visit('plan');
  // With the keyboard alone. Only repositories of the space are suggested.
  const repository = row('Repository').getByRole('button', { name: /Change the repository/ });
  await repository.focus();
  await page.keyboard.press('Enter');
  const search = page.getByRole('combobox', { name: 'Search · Repository' });
  await search.and(page.locator(':focus')).waitFor();
  assert.deepEqual(await page.getByRole('option').locator('strong').allInnerTexts(), ['team/garden', 'team/greenhouse']);
  await page.keyboard.type('green');
  await page.keyboard.press('Enter');
  await saved();
  assert.equal(item('plan').description?.repository, 'team/greenhouse');
  assert.equal(await focused(repository), true);
  assert.deepEqual(writes.map(write => write.action), ['set-description']);

  // Another one can be typed. Text that is no name is not offered.
  await repository.click();
  await search.fill('not a name');
  await page.getByText('Nothing matches.').waitFor();
  await search.fill('else/where');
  await option('else/where').getByText('Not a repository of this space.').waitFor();
  await page.keyboard.press('Enter');
  await row('Repository').getByText('Not a repository of this space, so its pull requests cannot be followed here.').waitFor();
  await undo();
  await row('Repository').getByText('team/greenhouse').first().waitFor();
  assert.equal(item('plan').description?.repository, 'team/greenhouse');

  const branch = row('Branch').getByRole('button', { name: /Change the branch/ });
  const name = page.getByRole('textbox', { name: 'Branch' });
  await branch.click();
  await name.fill('spring beds');
  await page.keyboard.press('Enter');
  await page.getByText('Type a branch name like feature/login.').waitFor();
  // Half-written text survives a reload, and says so.
  await page.waitForTimeout(100);
  await page.reload();
  await row('Branch').getByRole('button', { name: /Not saved yet: “spring beds”/ }).click();
  assert.equal(await name.inputValue(), 'spring beds');
  await name.fill('spring/beds');
  await page.keyboard.press('Enter');
  await saved();
  await row('Branch').getByText('spring/beds').waitFor();
  assert.equal(await row('Branch').getByText('Not saved yet').count(), 0);
  assert.deepEqual([item('plan').description?.repository, item('plan').description?.branch], ['team/greenhouse', 'spring/beds']);
  await page.reload();
  await row('Branch').getByText('spring/beds').waitFor();
  assert.equal(await row('Branch').getByText('Not saved yet').count(), 0);

  // Needs are the same rules as in Waiting and approval.
  await report([machine('desk', ['runtime.node26', 'repo.team.garden']), machine('shed', ['runtime.node26'], 3_600_000), machine('barn', ['runtime.node24'])]);
  await row('Needs').getByRole('button', { name: 'Add what it needs' }).click();
  await option('Needs a Node version').click();
  await option('Node 26').click();
  await row('Needs').getByText('desk can run it. shed could when it last reported.').waitFor();
  assert.deepEqual(item('plan').requirements, ['runtime.node26']);
  await shot(page, 'task-place', card);
  await page.locator('#open-rules').click();
  await page.locator('.sheet.rules .rule').getByText('Node 26', { exact: true }).waitFor();
  assert.equal(await page.locator('.sheet.rules .rule').count(), 1);
  await page.locator('.sheet.rules .rule-word').click();
  await option('Node 24').click();
  await saved();
  await button('Back to Plan the spring beds').click();
  await row('Needs').getByText('barn can run it.').waitFor();
  await report([machine('barn', ['runtime.node24'], 3_600_000)]);
  await page.reload();
  await row('Needs').getByText('No machine has reported lately, so Ledger does not know who can run it now. barn could when it last reported.').waitFor();
  await report([]);
  await page.reload();
  await row('Needs').getByText('No machine has told Ledger what it has, so Ledger does not know which ones can run it.').waitFor();
  await button('Does not need Node 24').click();
  await row('Needs').getByRole('button', { name: 'Add what it needs' }).and(page.locator(':focus')).waitFor();
  assert.deepEqual(item('plan').requirements, []);

  // Sharing. The space that is open is never offered for removal.
  const shown = row('Also shown in');
  await shown.getByText('Only in Garden planner').waitFor();
  await shown.getByRole('button', { name: 'Add a space' }).click();
  assert.deepEqual(await page.getByRole('option').locator('strong').allInnerTexts(), ['Kitchen', 'Garden planner › Herbs', 'Garden planner › Herbs › Mint']);
  await option('Kitchen').click();
  await shown.getByText('Edits show in every space. Each space keeps its own layout.').waitFor();
  assert.equal(placed('plan', 'k'), true);
  await button('Stop showing it in · Kitchen').click();
  await shown.getByText('Only in Garden planner').waitFor();
  assert.equal(placed('plan', 'k'), false);
  assert.equal(await focused(shown.getByRole('button', { name: 'Add a space' })), true);
  await undo();
  await shown.getByText('Kitchen').waitFor();
  assert.equal(placed('plan', 'k'), true);
  // It was taken away here meanwhile. Taking away the other one would lose the task.
  store.apply({ action: 'remove-placement', operation: op(), spaceId: 's', itemId: 'plan', revision: store.getPlacement('s', 'plan')!.revision });
  await button('Stop showing it in · Kitchen').click();
  await until(() => writes.at(-1)?.action === 'add-placement', 'nothing was sent');
  await page.waitForTimeout(300);
  assert.equal(placed('plan', 'k'), true);
  store.apply({ action: 'add-placement', operation: op(), spaceId: 's', itemId: 'plan', revision: store.getPlacement('s', 'plan')!.revision });

  // An idea has no needs. A task in a folded one can still be shared.
  await visit('pond');
  await card.getByRole('heading', { name: 'Where this idea belongs' }).waitFor();
  assert.deepEqual(await card.locator('.setting-label').allInnerTexts(), ['Repository', 'Branch', 'Also shown in']);
  await row('Repository').getByRole('button', { name: /Change the repository/ }).click();
  await option('team/garden').click();
  await saved();
  assert.equal(item('pond').description?.repository, 'team/garden');
  store.apply({ action: 'update-placement', operation: op(), ...store.view('s')!.entries.find(entry => entry.item.id === 'parent')!.placement, folded: true });
  await visit('child');
  assert.deepEqual(await card.locator('.setting-label').allInnerTexts(), ['Also shown in']);
  await page.close();
}

async function trouble() {
  const { page, card, row, button, option, saved, undo, visit, writes } = await open({ width: 1360, height: 900 });
  // The task changes between the read and the write. Both changes stay.
  await visit('clash');
  await page.route('**/api/commands', async route => {
    store.apply({ action: 'set-description', operation: op(), id: 'clash', revision: item('clash').revision, description: { goal: 'A straight hedge', context: '', acceptanceCriteria: '', links: [] } });
    await route.continue();
  }, { times: 1 });
  await row('Repository').getByRole('button', { name: /Change the repository/ }).click();
  await option('team/garden').click();
  await saved();
  assert.equal(writes.length, 2);
  assert.deepEqual([item('clash').description?.goal, item('clash').description?.repository], ['A straight hedge', 'team/garden']);

  // The reply is lost after it was saved. Trying again sends nothing.
  await page.route('**/api/commands', async route => { await route.fetch(); await route.abort(); }, { times: 1 });
  await row('Branch').getByRole('button', { name: /Change the branch/ }).click();
  await page.getByRole('textbox', { name: 'Branch' }).fill('trim/hedge');
  await page.keyboard.press('Enter');
  await card.getByRole('alert').getByText(/^Not confirmed\. .*Trying again will not save it twice\.$/).waitFor();
  await card.getByRole('alert').getByText('trim/hedge').waitFor();
  writes.length = 0;
  await button('Retry').click();
  await saved();
  assert.deepEqual(writes, []);

  // A definite no keeps the text, also over a reload.
  await page.route('**/api/commands', route => route.fulfill({ status: 409, json: { error: 'Not today' } }), { times: 1 });
  await row('Branch').getByRole('button', { name: /Change the branch/ }).click();
  await page.getByRole('textbox', { name: 'Branch' }).fill('trim/roses');
  await page.keyboard.press('Enter');
  await card.getByRole('alert').getByText('Not saved. Not today.').waitFor();
  page.once('dialog', dialog => void dialog.dismiss());
  await button('Close').click();
  await card.getByRole('alert').waitFor();
  await page.reload();
  await row('Branch').getByRole('button', { name: /Not saved yet: “trim\/roses”/ }).click();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  assert.equal(await row('Branch').getByText('Not saved yet').count(), 0);

  // Someone else changes the same value. Both are shown.
  await row('Repository').getByRole('button', { name: /Change the repository/ }).click();
  await option('team/greenhouse').waitFor();
  store.apply({ action: 'set-description', operation: op(), id: 'clash', revision: item('clash').revision, description: { ...item('clash').description!, repository: 'else/where' } });
  await option('team/greenhouse').click();
  const conflict = card.getByRole('group', { name: 'The setting was changed somewhere else' });
  await conflict.getByText('else/where').waitFor();
  await conflict.getByText('team/greenhouse').waitFor();
  assert.equal(item('clash').description?.repository, 'else/where');
  await shot(page, 'task-place-conflict', card);
  await button('Keep mine').click();
  await saved();
  assert.equal(item('clash').description?.repository, 'team/greenhouse');
  await undo();
  await row('Repository').getByText('else/where').first().waitFor();

  // A shared space that was added meanwhile is found, not added twice.
  await row('Also shown in').getByRole('button', { name: 'Add a space' }).click();
  await option('Kitchen').waitFor();
  store.apply({ action: 'add-placement', operation: op(), itemId: 'clash', spaceId: 'k', revision: 0 });
  writes.length = 0;
  await option('Kitchen').click();
  await button('Stop showing it in · Kitchen').waitFor();
  assert.deepEqual(writes, []);
  await page.close();
}

async function spaces() {
  const { page, card, row, button, option, saved, undo, settings, writes } = await open({ width: 1360, height: 900 });
  await page.goto(url + '/#s');
  await settings();
  await page.keyboard.press('Tab');
  await row('Name').getByRole('button', { name: /Change the name/ }).click();
  const name = page.getByRole('textbox', { name: 'Space name' });
  await name.fill('  ');
  await page.keyboard.press('Enter');
  await page.getByText('A space needs a name.').waitFor();
  await name.fill('Garden');
  await page.keyboard.press('Enter');
  await saved();
  await button('Space: Garden').waitFor();
  assert.equal(space().title, 'Garden');

  // It cannot be inside itself or a space below it.
  await row('Inside').getByRole('button', { name: /Change the space/ }).click();
  assert.deepEqual(await page.getByRole('option').locator('strong').allInnerTexts(), ['Top level', 'Kitchen']);
  await page.keyboard.press('Escape');

  // Other spaces suggest their names. A list changes one name at a time.
  await row('Repositories').getByRole('button', { name: 'Add' }).click();
  await option('team/kitchen').getByText('In Kitchen').waitFor();
  store.apply({ action: 'rename-space', operation: op(), spaceId: 's', revision: space().revision, title: 'Garden', repositories: ['team/garden', 'team/greenhouse', 'team/pond'] });
  writes.length = 0;
  await option('team/kitchen').click();
  await row('Repositories').getByText('team/pond').waitFor();
  assert.deepEqual(space().repositories, ['team/garden', 'team/greenhouse', 'team/pond', 'team/kitchen']);
  assert.deepEqual(writes.map(({ operation: _, ...write }: { action: string; operation?: string }) => write), [{ action: 'rename-space', spaceId: 's', revision: 3, title: 'Garden', repositories: space().repositories }]);
  await row('Repositories').getByRole('button', { name: 'Remove · team/greenhouse' }).click();
  await until(() => space().repositories!.length === 3, 'the repository is removed');
  await undo();
  await until(() => space().repositories?.[1] === 'team/greenhouse', 'it returns to its place');

  // The operator's own accounts are shown and cannot be removed here.
  await row('Team').getByText('robin you').waitFor();
  assert.equal(await button('Remove from the team · robin').count(), 0);
  await row('Team').getByRole('button', { name: 'Add' }).click();
  const search = page.getByRole('combobox', { name: 'Search · Add a teammate' });
  await search.fill('@Robin');
  await option('robin').getByText('Already here.').waitFor();
  await search.fill('@Jo-Rakes');
  await page.keyboard.press('Enter');
  await row('Team').getByText('jo-rakes').waitFor();
  assert.deepEqual(space().logins, { own: ['robin'], internal: ['kim-soil', 'sam-seeds', 'jo-rakes'] });
  await button('Remove from the team · kim-soil').click();
  await until(() => !space().logins!.internal!.includes('kim-soil'), 'the member is removed');
  await saved();
  assert.deepEqual(space().logins?.own, ['robin']);
  await shot(page, 'space-settings');

  // Someone else renames it. The reply of a second try is lost.
  await row('Name').getByRole('button', { name: /Change the name/ }).click();
  store.apply({ action: 'rename-space', operation: op(), spaceId: 's', revision: space().revision, title: 'Orchard' });
  await name.fill('Back garden');
  await page.keyboard.press('Enter');
  const conflict = page.getByRole('group', { name: 'The setting was changed somewhere else' });
  await conflict.getByText('Orchard').waitFor();
  await conflict.getByText('Back garden').waitFor();
  await page.route('**/api/commands', async route => { await route.fetch(); await route.abort(); }, { times: 1 });
  await button('Keep mine').click();
  await page.getByRole('alert').getByText(/^Not confirmed/).waitFor();
  const revision = space().revision;
  await button('Retry').click();
  await saved();
  assert.deepEqual([space().title, space().revision], ['Back garden', revision]);

  // Removing keeps its own confirmation and its rules, and Cancel returns here.
  await button('Remove space…').click();
  await page.getByRole('alert').filter({ hasText: 'child spaces' }).waitFor();
  assert.ok(await button('Remove space').isDisabled());
  await button('Cancel').click();
  await card.waitFor();
  await page.keyboard.press('Escape');
  await card.waitFor({ state: 'detached' });
  await page.locator('.space-trigger:focus').waitFor();

  // A new space is saved when it is created, and is still there after a reload.
  await settings('New subspace');
  writes.length = 0;
  await page.getByLabel('Space name').fill('Orchid house');
  await row('Repositories').getByRole('button', { name: 'Add' }).click();
  await option('team/kitchen').click();
  await row('Team').getByRole('button', { name: 'Add' }).click();
  await option('alex-cooks').click();
  await row('Team').getByText('alex-cooks').waitFor();
  assert.deepEqual(writes, []);
  await page.waitForTimeout(100);
  await shot(page, 'space-new');
  await page.reload();
  await settings('New space');
  await page.getByText('This is the space you started earlier.').waitFor();
  assert.equal(await page.getByLabel('Space name').inputValue(), 'Orchid house');
  await page.route('**/api/commands', async route => { await route.fetch(); await route.abort(); }, { times: 1 });
  await button('Create space').click();
  await page.getByText(/^Ledger did not confirm it\. .* It will not be made twice\.$/).waitFor();
  await button('Create space').click();
  await button('Space: Orchid house').waitFor();
  const made = store.listSpaces().filter(other => other.title === 'Orchid house');
  assert.equal(made.length, 1);
  assert.deepEqual([made[0].parentSpaceId, made[0].repositories, made[0].logins], ['s', ['team/kitchen'], { internal: ['alex-cooks'] }]);
  await settings('New space');
  assert.equal(await page.getByLabel('Space name').inputValue(), '');
  await page.close();
}

async function phone() {
  const { page, card, row, button, option, saved, visit, settings } = await open({ width: 390, height: 844 }, true);
  const fits = async () => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'nothing is wider than the phone');
  const small = () => card.locator('button').evaluateAll(all => all.filter(one => one.getBoundingClientRect().height < 44).map(one => one.textContent));
  await visit('phone');
  await row('Branch').getByRole('button', { name: /Change the branch/ }).tap();
  const sheet = page.getByRole('dialog', { name: 'Branch' });
  const name = sheet.getByRole('textbox', { name: 'Branch' });
  assert.equal(await focused(name), true);
  assert.ok(await name.evaluate(input => parseFloat(getComputedStyle(input).fontSize) >= 16));
  await name.fill('green/house');
  await sheet.getByRole('button', { name: 'Save' }).tap();
  await saved();
  await row('Also shown in').getByRole('button', { name: 'Add a space' }).tap();
  await option('Kitchen').tap();
  await row('Also shown in').getByText('Kitchen').waitFor();
  assert.deepEqual(await small(), []);
  await fits();
  await shot(page, 'phone-task-place', card);
  await button('Close').tap();
  await settings();
  assert.deepEqual(await small(), []);
  await fits();
  await shot(page, 'phone-space-settings');
  await row('Repositories').getByRole('button', { name: 'Add' }).tap();
  await shot(page, 'phone-space-choices');
  await page.getByRole('button', { name: 'Close choices' }).tap();
  await button('Close').tap();
  await settings('New space');
  assert.ok(await page.getByLabel('Space name').evaluate(input => parseFloat(getComputedStyle(input).fontSize) >= 16));
  await page.close();
}

try {
  await task();
  await trouble();
  await spaces();
  await phone();
  assert.deepEqual(errors, []);
  console.log('Settings smoke passed');
} finally {
  await browser.close();
  server.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
