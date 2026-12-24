// Run after building the canvas. Waiting and approval rules as sentences, against a real server and
// a disposable database with invented data. Nothing contacts GitHub or npm.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { chromium, type Locator, type Page } from 'playwright';
import { PlanningStore } from '../core/planning.js';
import { FollowStore, type Observation } from '../follow/store.js';
import { startFixtureServer } from '../server/server.js';

const dir = mkdtempSync(join(tmpdir(), 'ledger-rules-smoke-'));
const shots = process.env.SMOKE_SHOTS;
const store = PlanningStore.create(join(dir, 'planning.sqlite'));
const op = () => crypto.randomUUID();
for (const [spaceId, title] of [['s', 'Garden planner'], ['z', 'Kitchen']]) store.apply({ action: 'create-space', operation: op(), spaceId, title, repositories: ['team/garden'] });
const make = (id: string, title: string, space = 's') => store.createAndPlace({ action: 'create', operation: op(), id, kind: 'task', title }, space, op());
for (const [id, title] of [['plan', 'Plan the spring beds'], ['shed', 'Empty the shed'], ['soil', 'Buy soil'], ['sow', 'Sow the peas'], ['step', 'Paint the fence'], ['tools', 'Sharpen the tools'],
  ['clash', 'Trim the hedge'], ['loop', 'Water the lemon tree'], ['fold', 'Lay the path'], ['stones', 'Pick the stones'], ['phone', 'Build the greenhouse'], ['far', 'Boil the kettle', 'z']]) make(id, title, id === 'far' ? 'z' : 's');
const link = (taskId: string, number: number) => store.applyPrRequirement({ action: 'link-pr', operation: op(), spaceId: 's', taskId, revision: 0, kind: 'delivery', base: 'main',
  pr: { forge: 'github.com', repoId: 'R_garden', repo: 'team/garden', number } });
const depend = (taskId: string, dependsOn: string) => store.apply({ action: 'add-dependency', operation: op(), taskId, dependsOn, revision: 0 });
link('plan', 9); link('shed', 12); link('phone', 21); link('fold', 30);
depend('sow', 'plan'); depend('phone', 'shed');
// This circle runs through another space, so only the server can see it.
depend('far', 'loop'); depend('stones', 'far');
const phoneSource = { type: 'pr', taskId: 'phone', repoId: 'R_garden', number: 21 } as const;
store.applyDeliveryOrder({ action: 'set-delivery-order', operation: op(), spaceId: 's', source: phoneSource, revision: 0, prerequisites: [{ type: 'pr', taskId: 'shed', repoId: 'R_garden', number: 12 }], fulfilment: 'operator' });
store.apply({ action: 'set-step', operation: op(), id: 'phone', revision: 1, step: { decider: 'agent', when: 'the glass has arrived', approvalRequired: true } });

const inboxFile = join(dir, 'pr-inbox.sqlite');
const inboxDb = new DatabaseSync(inboxFile);
const follow = new FollowStore(inboxDb);
for (const number of [9, 12, 21, 30]) {
  const ref = { repo: 'team/garden', repoId: 'R_garden', number };
  follow.follow(ref);
  follow.observe(ref, { at: Date.now() - 100, state: 'open', head: 'a'.repeat(40), checks: 'SUCCESS', draft: false, merged: false, title: 'Work on bed ' + number, base: 'main',
    reviews: 'x', comments: 'x', reviewStates: [], reviewFingerprints: [] } as Observation);
}
const fleetFile = join(dir, 'fleet.json');
await writeFile(fleetFile, JSON.stringify({ machines: [{ id: 'desk', lastSeen: Date.now(), runningTasks: 0, subscriptionRemaining: 60, capabilities: ['repo.team.garden', 'runtime.node26', 'runtime.node24'] }], events: [] }));

const { server, url } = await startFixtureServer(store, resolve(process.env.CANVAS_DIST ?? 'v2/canvas/dist'), 0, undefined, fleetFile, undefined, undefined, undefined, undefined, inboxFile);
const browser = await chromium.launch();
const errors: string[] = [];
const entry = (id: string) => store.view('s')!.entries.find(other => other.item.id === id)!;
const waits = (id: string) => entry(id).dependencyIds ?? [];
const order = (id: string) => entry(id).deliverySteps?.[0];
async function shot(page: Page, name: string) {
  if (!shots) return;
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
  let fleet = 0;
  page.on('request', request => {
    if (request.method() === 'POST') writes.push(request.postDataJSON());
    if (request.url().endsWith('/api/fleet')) fleet++;
  });
  const view = page.locator('.sheet.rules');
  const visit = async (id: string) => {
    await page.goto('about:blank');
    await page.goto(`${url}/#s?task=${id}`);
    await page.locator('#open-rules').click();
    await view.waitFor();
  };
  const said = async () => (await view.locator('.rule-line p').evaluateAll(lines => lines.map(line => {
    const copy = line.cloneNode(true) as Element;
    copy.querySelectorAll('.sr-only, [data-extra], svg').forEach(part => part.remove());
    return copy.textContent!.trim();
  })));
  const reads = async (...lines: string[]) => {
    for (let i = 0; i < 100; i++) { if (JSON.stringify(await said()) === JSON.stringify(lines)) return; await page.waitForTimeout(50); }
    assert.deepEqual(await said(), lines);
  };
  const word = (text: string | RegExp) => view.locator('.rule-word').filter({ hasText: text }).first();
  const option = (text: string | RegExp) => page.locator('.rule-picker').getByRole('option').filter({ hasText: text }).first();
  const button = (name: string | RegExp) => page.getByRole('button', { name, exact: typeof name === 'string' });
  const saved = () => view.locator('.save-status .saved').waitFor();
  const undo = () => button('Undo the last change').click();
  const add = async (...path: (string | RegExp)[]) => {
    await button('Add rule').click();
    for (const text of path) await option(text).click();
  };
  return { page, view, visit, reads, word, option, button, saved, undo, add, writes, fleet: () => fleet };
}
const focused = (target: Locator) => target.evaluate(element => element === document.activeElement);

async function each() {
  const { page, view, visit, reads, word, option, button, saved, undo, add, writes, fleet } = await open({ width: 1360, height: 900 });
  await page.goto(`${url}/#s?task=plan`);
  const summary = page.locator('#open-rules');
  assert.match(await summary.innerText(), /Waiting and approval\s+No rules\./);

  // With the keyboard alone.
  await summary.focus();
  await page.keyboard.press('Enter');
  assert.equal(await focused(view.getByRole('heading', { name: 'Waiting and approval' })), true);
  await view.getByText('This task has no rules yet.').waitFor();
  await button('Add rule').focus();
  await page.keyboard.press('Enter');
  await page.getByRole('listbox', { name: 'Add a rule' }).and(page.locator(':focus')).or(page.getByRole('combobox', { name: /Add a rule/ }).and(page.locator(':focus'))).waitFor();
  await page.keyboard.press('Enter');
  const search = page.getByRole('combobox', { name: 'Search · Start when this is done' });
  await search.and(page.locator(':focus')).waitFor();
  await option('Sow the peas').getByText('Not possible. The two tasks would wait for each other.').waitFor();
  await page.keyboard.type('shed');
  await page.keyboard.press('Enter');
  await reads('Start when Empty the shed is done.');
  await saved();
  assert.equal(await focused(button('Add rule')), true);
  assert.deepEqual(waits('plan'), ['shed']);

  // One command replaces it. Escape changes nothing and returns to the word.
  await word('Empty the shed').focus();
  await page.keyboard.press('Enter');
  await search.waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await focused(word('Empty the shed')), true);
  writes.length = 0;
  await word('Empty the shed').click();
  await option('Buy soil').click();
  await reads('Start when Buy soil is done.');
  await saved();
  assert.equal(await focused(word('Buy soil')), true);
  assert.deepEqual(writes.map(write => write.action), ['replace-dependency']);
  await undo();
  await reads('Start when Empty the shed is done.');
  assert.deepEqual(waits('plan'), ['shed']);
  await button('Undo the last change').waitFor({ state: 'detached' });
  await button('Remove rule · Start when Empty the shed is done.').click();
  await view.getByText('This task has no rules yet.').waitFor();
  await undo();
  await reads('Start when Empty the shed is done.');

  // Delivery order.
  await add('Merge #9 after…', '#12 is merged');
  await reads('Start when Empty the shed is done.', 'Merge #9 after #12 is merged. Who does it is not decided.');
  await word('not decided').click();
  await option('I do it').click();
  await reads('Start when Empty the shed is done.', 'Merge #9 after #12 is merged. I do it.');
  assert.equal(order('plan')!.fulfilment, 'operator');
  await undo();
  await reads('Start when Empty the shed is done.', 'Merge #9 after #12 is merged. Who does it is not decided.');
  await word('not decided').click();
  await option('after asking me').click();
  await word('+ and after').click();
  await option('“Sow the peas” is done').getByText('Not possible. It already waits for this one.').waitFor();
  await option('“Buy soil” is done').click();
  await reads('Start when Empty the shed is done.', 'Merge #9 after #12 is merged and Buy soil is done. An agent, after asking me, does it.');
  await view.locator('.rules-now').getByText(/This task can start when “Empty the shed” is done\. #9 waits until #12 is merged and “Buy soil” is done\./).waitFor();
  await view.getByText('A rule never gives an agent permission to merge or publish.').waitFor();
  await word('#12').click();
  await option('Do not wait for this').click();
  await reads('Start when Empty the shed is done.', 'Merge #9 after Buy soil is done. An agent, after asking me, does it.');
  await button(/Remove rule · Merge/).click();
  await reads('Start when Empty the shed is done.');
  await undo();
  await reads('Start when Empty the shed is done.', 'Merge #9 after Buy soil is done. An agent, after asking me, does it.');

  // Back to the task, where the panel has a few lines.
  await button('Back to Plan the spring beds').click();
  await summary.and(page.locator(':focus')).waitFor();
  assert.match(await summary.innerText(), /Starts after 1 task\.\s+Merge #9 after Buy soil is done\. An agent, after asking me, does it\./);

  // The step rule and the approval.
  await visit('step');
  await add('Skip this step unless something');
  await page.getByRole('textbox', { name: 'This is true' }).and(page.locator(':focus')).waitFor();
  await page.keyboard.press('Enter');
  await page.getByText('Write what must be true.').waitFor();
  await page.keyboard.type('the paint is dry');
  await page.keyboard.press('Enter');
  await reads('Skip this step unless the paint is dry. I decide.');
  await word(/^I\./).click();
  await option('An agent decides').click();
  await reads('Skip this step unless the paint is dry. An agent decides.');
  await add('Ask me before the work starts');
  await reads('Ask me before the work starts.', 'Skip this step unless the paint is dry. An agent decides.');
  assert.deepEqual(entry('step').item.step, { when: 'the paint is dry', decider: 'agent', approvalRequired: true });
  await undo();
  await reads('Skip this step unless the paint is dry. An agent decides.');
  await word('An agent').click();
  await option('Ledger decides, when the PR is merged').click();
  await reads('Skip this step unless the PR is merged. Ledger decides.');
  await undo();
  await reads('Skip this step unless the paint is dry. An agent decides.');
  // Half-written text stays while another word is open, and leaving asks first.
  await word('the paint is dry').click();
  await page.getByRole('textbox', { name: 'This is true' }).fill('the paint is dry and');
  await word('An agent').click();
  await word('the paint is dry').click();
  assert.equal(await page.getByRole('textbox', { name: 'This is true' }).inputValue(), 'the paint is dry and');
  page.once('dialog', dialog => void dialog.dismiss());
  await button('Back to Paint the fence').click();
  await view.waitFor();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();

  // Requirements. The machines are read only while their choices are on screen.
  await visit('tools');
  assert.equal(fleet(), 0);
  await add('Needs a Node version', 'Node 26');
  await reads('Needs Node 26.');
  assert.ok(fleet() > 0);
  await word('Node 26').click();
  await option('Node 24').click();
  await reads('Needs Node 24.');
  await undo();
  await reads('Needs Node 26.');
  await add('Needs Xcode', 'A version or newer');
  await page.getByRole('textbox', { name: 'Xcode version' }).fill('27.');
  await page.keyboard.press('Enter');
  await page.getByText('Type a version like 27.3.').waitFor();
  await page.getByRole('textbox', { name: 'Xcode version' }).fill('27.3');
  await page.keyboard.press('Enter');
  await reads('Needs Node 26.', 'Needs Xcode 27.3 or newer.');
  await add('Needs a checkout', 'team/garden');
  assert.deepEqual((await reads('Needs team/garden on the machine.', 'Needs Node 26.', 'Needs Xcode 27.3 or newer.'), entry('tools').item.requirements), ['repo.team.garden', 'runtime.node26', 'tool.xcode>=27.3']);
  await page.close();
}

async function trouble() {
  const { page, view, visit, reads, word, option, button, saved, add, writes } = await open({ width: 1360, height: 900 });
  // The task changes between the read and the write. The rule is still saved once.
  await visit('clash');
  await page.route('**/api/commands', async route => {
    store.apply({ action: 'rename', operation: op(), id: 'clash', revision: entry('clash').item.revision, title: 'Trim the tall hedge' });
    await route.continue();
  }, { times: 1 });
  writes.length = 0;
  await add('Ask me before the work starts');
  await reads('Ask me before the work starts.');
  await saved();
  assert.equal(writes.length, 2);
  assert.equal(entry('clash').item.title, 'Trim the tall hedge');

  // The reply is lost after it was saved. Trying again finds it and sends nothing.
  await page.route('**/api/commands', async route => { await route.fetch(); await route.abort(); }, { times: 1 });
  await add('Start when another task', 'Buy soil');
  await view.getByRole('alert').getByText(/^Not confirmed\. .*Trying again will not save it twice\.$/).waitFor();
  await view.getByRole('alert').getByText('Start when Buy soil is done.').waitFor();
  assert.deepEqual(waits('clash'), ['soil']);
  writes.length = 0;
  await button('Retry').click();
  await saved();
  assert.deepEqual(writes, []);
  await reads('Start when Buy soil is done.', 'Ask me before the work starts.');

  // Someone else changes the same rule.
  store.apply({ action: 'set-requirements', operation: op(), id: 'clash', revision: entry('clash').item.revision, requirements: ['runtime.node26'] });
  await word('Node 26').click();
  await option('Node 24').waitFor();
  store.apply({ action: 'set-requirements', operation: op(), id: 'clash', revision: entry('clash').item.revision, requirements: ['runtime.node22'] });
  await option('Node 24').click();
  const conflict = view.getByRole('group', { name: 'The rule was changed somewhere else' });
  await conflict.getByText('Needs Node 22.').waitFor();
  await conflict.getByText('Needs Node 24.').waitFor();
  await shot(page, 'rules-conflict');
  assert.deepEqual(entry('clash').item.requirements, ['runtime.node22']);
  await button('Keep mine').click();
  await reads('Start when Buy soil is done.', 'Ask me before the work starts.', 'Needs Node 24.');
  await word('Buy soil').click();
  await option('Pick the stones').waitFor();
  store.apply({ action: 'remove-dependency', operation: op(), taskId: 'clash', dependsOn: 'soil', revision: entry('clash').dependencyRevisions!.soil });
  await option('Pick the stones').click();
  await conflict.getByText('No rule.').waitFor();
  await button('Use theirs').click();
  await reads('Ask me before the work starts.', 'Needs Node 24.');
  assert.deepEqual(waits('clash'), []);

  // A circle through another space is refused by the server. The old rule stays.
  await visit('loop');
  await add('Start when another task', 'Buy soil');
  await reads('Start when Buy soil is done.');
  await word('Buy soil').click();
  await option('Pick the stones').click();
  await view.getByRole('alert').getByText('Not saved. Two things would wait for each other.').waitFor();
  assert.deepEqual(waits('loop'), ['soil']);
  await button('Discard').click();
  await reads('Start when Buy soil is done.');

  // Folded and removed prerequisites are never dropped by accident.
  store.apply({ action: 'create-row', operation: op(), parentId: 'stones', rowId: 'row', revision: 0, title: 'Wash the stones' });
  store.promoteAndPlace({ action: 'promote-row', operation: op(), parentId: 'stones', rowId: 'row', revision: 1, childId: 'wash' }, 's', op());
  store.applyDeliveryOrder({ action: 'set-delivery-order', operation: op(), spaceId: 's', source: { type: 'pr', taskId: 'fold', repoId: 'R_garden', number: 30 }, revision: 0,
    prerequisites: [{ type: 'task', taskId: 'soil' }, { type: 'task', taskId: 'wash' }], fulfilment: 'operator' });
  const { placement } = entry('stones');
  store.apply({ action: 'update-placement', operation: op(), ...placement, folded: true });
  await visit('fold');
  await reads('Merge #30 after Buy soil is done and something in a folded task. I do it.');
  assert.equal(await view.locator('.rule button').count(), 0);
  store.apply({ action: 'update-placement', operation: op(), ...placement, revision: placement.revision + 1 });
  store.apply({ action: 'remove-placement', operation: op(), spaceId: 's', itemId: 'wash', revision: entry('wash').placement.revision });
  await reads('Merge #30 after Buy soil is done and something that is gone. I do it.');
  await button('Stop waiting for what is gone').click();
  await reads('Merge #30 after Buy soil is done. I do it.');
  assert.equal(order('fold')!.missingPrerequisites, undefined);

  // An older requirement that only this browser has.
  await page.evaluate(() => localStorage.setItem('ledger.placement.sow', '["runtime.node26"]'));
  await visit('sow');
  await reads('Start when Plan the spring beds is done.', 'Needs Node 26.');
  await view.getByText('Only this browser knows this. No one else sees it.').waitFor();
  assert.equal(entry('sow').item.requirements, undefined);
  await button('Save it on the task').click();
  await saved();
  assert.deepEqual(entry('sow').item.requirements, ['runtime.node26']);
  await page.close();
}

async function phone() {
  const { page, view, visit, reads, word, option, button, saved } = await open({ width: 390, height: 844 }, true);
  await visit('phone');
  await reads('Start when Empty the shed is done.', 'Merge #21 after #12 is merged. I do it.', 'Ask me before the work starts.', 'Skip this step unless the glass has arrived. An agent decides.');
  const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && [...document.querySelectorAll('.rules, .rule-sheet')].every(part => part.scrollWidth <= part.clientWidth));
  assert.equal(await fits(), true);
  for (const target of await view.locator('button:visible').all()) {
    const box = (await target.boundingBox())!;
    assert.ok(box.width >= 43.5 && box.height >= 43.5, await target.innerText() + JSON.stringify(box));
  }
  await shot(page, 'rules-phone');
  await word('Empty the shed').tap();
  const sheet = page.locator('dialog.rule-sheet');
  await sheet.waitFor();
  assert.equal(await fits(), true);
  assert.ok((await option('Buy soil').boundingBox())!.height >= 44);
  assert.equal(await focused(sheet.getByRole('listbox')), true);
  assert.equal(await sheet.getByRole('combobox').evaluate(input => parseFloat(getComputedStyle(input).fontSize) >= 16), true);
  await shot(page, 'rules-phone-picker');
  await option('Buy soil').tap();
  await saved();
  assert.deepEqual(waits('phone'), ['soil']);
  await word('the glass has arrived').tap();
  const text = sheet.getByRole('textbox', { name: 'This is true' });
  await text.and(page.locator(':focus')).waitFor();
  assert.equal(await text.evaluate(input => parseFloat(getComputedStyle(input).fontSize) >= 16), true);
  await page.evaluate(`Object.defineProperty(visualViewport, 'height', { configurable: true, get: () => innerHeight - 336 }); visualViewport.dispatchEvent(new Event('resize'))`);
  const save = sheet.getByRole('button', { name: 'Save', exact: true });
  const { y, height } = (await save.boundingBox())!;
  assert.ok(y + height <= 844 - 336 + 1);
  await text.fill('the glass has arrived and is whole');
  await save.tap();
  await reads('Start when Buy soil is done.', 'Merge #21 after #12 is merged. I do it.', 'Ask me before the work starts.', 'Skip this step unless the glass has arrived and is whole. An agent decides.');
  await button('Back to Build the greenhouse').tap();
  await page.locator('#open-rules').waitFor();
  await page.locator('#open-rules').scrollIntoViewIfNeeded();
  await shot(page, 'rules-phone-summary');
  await page.close();
}

async function pictures() {
  if (!shots) return;
  const { page, visit, word } = await open({ width: 1360, height: 900 });
  await visit('phone');
  await shot(page, 'rules');
  await word('Empty the shed').or(word('Buy soil')).first().click();
  await shot(page, 'rules-picker');
  await page.close();
}

try {
  await pictures();
  // Each flow has its own browser context and its own tasks.
  await Promise.all([each(), trouble(), phone()]);
  assert.deepEqual(errors, []);
  console.log('Rules smoke passed');
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await browser.close();
  server.close();
  store.close();
  inboxDb.close();
  rmSync(dir, { recursive: true, force: true });
}
