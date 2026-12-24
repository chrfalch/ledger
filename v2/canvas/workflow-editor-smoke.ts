// Run after building the canvas. Editing a workflow against a real server and a
// disposable database with an invented workflow. Nothing contacts GitHub.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, type Locator, type Page, type Route } from 'playwright';
import { PlanningStore } from '../core/planning.js';
import { repeat } from '../procedures/repeat.js';
import type { Definition, Proposal } from '../procedures/types.js';
import { startFixtureServer } from '../server/server.js';

const dir = mkdtempSync(join(tmpdir(), 'ledger-workflow-editor-smoke-'));
const shots = process.env.SMOKE_SHOTS;
const store = PlanningStore.create(join(dir, 'planning.sqlite'));
const op = () => crypto.randomUUID();
store.apply({ action: 'create-space', operation: op(), spaceId: 's', title: 'Garden planner', repositories: ['team/garden'] });
store.apply({ action: 'create-space', operation: op(), spaceId: 'herbs', title: 'Herbs', parentSpaceId: 's' });
const about = (goal: string) => ({ goal, context: '', acceptanceCriteria: '', links: [] });
const id = (letter: string) => letter.repeat(64);
const spring = id('a'), phoneId = id('b');
const plan = { key: 'root', title: 'Prepare {{machine}} for spring', description: about('Every bed is ready to sow.'), children: [
  { key: 'soil', title: 'Test the soil', description: { ...about('Know what each bed needs.'), acceptanceCriteria: 'Each bed has a number\nThe numbers are in the notebook' }, rows: [{ title: 'Clean the spade' }] },
  { key: 'beds', title: 'Dig the beds', dependsOn: ['soil'], step: { approvalRequired: true }, children: [{ key: 'edge', title: 'Cut the edges' }] },
  { key: 'sow', title: 'Sow the peas', dependsOn: ['beds'], step: { decider: 'agent' as const, when: 'The soil is warm' } },
  { key: 'nested-0-0', title: 'Water the garden', description: about('Nothing dries out.'), dependsOn: ['sow'] },
] };
const publish = (key: string, rest: object) => store.writeBatch(() => store.appendWorkflow('operator', 'version', key, '1', {
  id: key, spaceId: 's', spaceTitle: 'Garden planner', version: 1, includes: [], fields: [], ...rest } as never));
publish(spring, { plan, fields: ['machine'], includes: [{ id: id('c'), version: 3, title: 'Water the garden' }] });
publish(phoneId, { plan: { key: 'r', title: 'Close the greenhouse', children: [{ key: 'windows', title: 'Close the windows' }, { key: 'door', title: 'Lock the door' }] } });
for (const [letter, title] of [['c', 'Water the garden'], ['d', 'Feed the birds'], ['e', 'Clean the shed'], ['f', 'Order seeds']]) publish(id(letter), { plan: { key: 'r', title } });

const { server, url } = await startFixtureServer(store, resolve(process.env.CANVAS_DIST ?? 'v2/canvas/dist'), 0, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, join(dir, 'planning-grants.json'));
const browser = await chromium.launch();
const errors: string[] = [];
const count = (kind: 'version' | 'draft', key = spring) => store.workflowRecords('operator', kind, key).length;
const now = (key = spring) => {
  const { versions, proposals } = repeat(store, 'operator', 's', { action: 'versions', id: key, limit: 1 }, 'operator') as unknown as { versions: Definition[]; proposals: Proposal[] };
  return { definition: versions[0], draft: proposals[0] as Proposal | undefined };
};
/** An agent that saves a draft meanwhile. */
function otherDraft(title: string) {
  const { definition, draft } = now();
  repeat(store, 'operator', 's', { action: 'propose', id: spring, version: definition.version, plan: { ...definition.plan, title }, rationale: 'Another idea', ...(draft && { expected: draft.digest }) }, 'agent');
}
const focused = (target: Locator) => target.evaluate(element => element === document.activeElement);
async function shot(page: Page, name: string, at?: Locator) {
  if (!shots) return;
  await at?.evaluate(element => element.scrollIntoView({ block: 'center' }));
  for (const colorScheme of ['dark', 'light'] as const) {
    await page.emulateMedia({ colorScheme });
    await page.waitForTimeout(200);
    await page.screenshot({ path: join(shots, `${name}-${colorScheme}.png`) });
  }
}

async function open(viewport: { width: number; height: number }, touch = false) {
  const context = await browser.newContext({ viewport, hasTouch: touch, colorScheme: 'dark' });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  const sent: string[] = [];
  /** The next request with this action gets through, but its answer does not. */
  let losing = '';
  await page.route('**/workflows', async route => {
    const command = route.request().postDataJSON() as { action: string; confirm?: string };
    const action = command.confirm ? 'confirm' : command.action;
    sent.push(action);
    if (losing !== action) return route.fallback();
    losing = '';
    await route.fetch();
    await route.abort();
  });
  const dialog = page.getByRole('dialog', { name: 'Workflows', exact: true });
  const button = (name: string | RegExp, within: Locator = dialog) => within.getByRole('button', { name, exact: typeof name === 'string' });
  const step = (key: string) => dialog.locator(`[data-step="${key}"]`);
  const option = (name: string | RegExp) => page.getByRole('option', { name });
  async function visit(space = 's') {
    await page.goto('about:blank');
    await page.goto(`${url}/#${space}`);
    await page.locator('.space-trigger', { hasText: space === 's' ? 'Garden planner' : 'Herbs' }).waitFor();
    await page.getByRole('button', { name: 'More options' }).click();
    await page.getByRole('button', { name: 'Workflows', exact: true }).click();
    await dialog.locator('.workflow-row').first().waitFor();
  }
  async function edit(name: string, how = 'Edit workflow') {
    await dialog.locator('.workflow-row', { hasText: name }).click();
    await button(how).click();
  }
  return { page, dialog, button, step, option, visit, edit, sent, lose: (action: string) => { losing = action; } };
}

async function library() {
  const { page, dialog, visit, button } = await open({ width: 1280, height: 900 });
  await visit();
  const row = dialog.locator('.workflow-row', { hasText: 'for spring' });
  assert.match(await row.innerText(), /Every bed is ready to sow\.\s+5 steps · asks for Target machine · Garden planner · v1/);
  await shot(page, 'workflow-library');
  const find = dialog.getByRole('searchbox', { name: 'Find a workflow' });
  await find.fill('birds');
  assert.equal(await dialog.locator('.repeat-group .workflow-row').count(), 1);
  await find.fill('snow');
  await dialog.getByText('No workflow matches.').waitFor();
  // A space inside this one can run it, but not edit it.
  await visit('herbs');
  await dialog.getByText('From spaces above', { exact: true }).waitFor();
  await dialog.locator('.workflow-row', { hasText: 'birds' }).click();
  await button('Preview local copy').waitFor();
  assert.equal(await button('Edit workflow').count(), 0);
  await page.context().close();
}

async function editing() {
  const { page, dialog, button, step, option, visit, edit, sent, lose } = await open({ width: 1280, height: 900 });
  await visit();
  await edit('for spring');
  await dialog.getByText('Runs use version 1 until you publish this.').waitFor();
  // Everything is on the page. The included workflow can be read, but not changed.
  assert.equal(await dialog.locator('.draft-step').count(), 6);
  assert.match(await step('sow').innerText(), /Start when\s+Dig the beds[\s\S]*Skip this step unless\s+the soil is warm/);
  assert.match(await step('soil').innerText(), /No other step has to be done first/);
  assert.match(await step('nested-0-0').innerText(), /From the workflow “Water the garden”, version 3/);
  assert.equal(await step('nested-0-0').locator('button, textarea').count(), 0);
  // Text is edited where it is read, and only this browser knows it.
  const title = step('soil').getByLabel('Name of step 1');
  await title.fill('Test the soil of each bed');
  await step('soil').getByLabel('Done when 2').evaluate((field: HTMLTextAreaElement) => { field.focus(); field.setSelectionRange(field.value.length, field.value.length); });
  await page.keyboard.press('Enter');
  await page.keyboard.type('The lab has the samples');
  await button(/^Goal$/, step('sow')).click();
  assert.ok(await focused(step('sow').getByLabel('Goal')));
  await page.keyboard.type('Peas in every bed.');
  // A rule changes with the keyboard, in the words of a task.
  await button(/Change the step that comes first/, step('sow')).focus();
  await page.keyboard.press('Enter');
  assert.equal(await option(/Water the garden/).getAttribute('aria-disabled'), 'true');
  await option(/Cut the edges/).hover();
  await page.keyboard.press('Escape');
  await button(/Change the step that comes first/, step('sow')).press('Enter');
  await option(/Test the soil of each bed/).click();
  await step('sow').getByText('Test the soil of each bed').waitFor();
  assert.ok(!sent.some(action => action === 'propose' || action === 'revise'), 'nothing is saved while editing');
  await shot(page, 'workflow-editor');
  // Undo takes back one edit, also a removed step with everything in it.
  await step('beds').locator('summary').click();
  await button('Remove step', step('beds')).click();
  await dialog.getByText('“Dig the beds” and the step in it removed.').waitFor();
  assert.equal(await dialog.locator('.draft-step').count(), 4);
  await button('Undo the last edit').click();
  assert.equal(await dialog.locator('.draft-step').count(), 6);
  // What another workflow waits for stays.
  await step('sow').locator('summary').click();
  assert.ok(await button('Remove step', step('sow')).isDisabled());
  await step('sow').getByText(/“Water the garden” waits for it/).waitFor();
  await button('Move up', step('sow')).click();
  assert.match(await step('sow').innerText(), /^2\n/);

  // A reload loses nothing. The list says so too.
  await visit();
  await dialog.locator('.workflow-row', { hasText: 'Edits not saved yet' }).waitFor();
  await edit('for spring', 'Continue editing');
  assert.equal(await title.inputValue(), 'Test the soil of each bed');
  assert.equal(await step('soil').getByLabel('Done when 3').inputValue(), 'The lab has the samples');
  assert.deepEqual([count('version'), count('draft')], [1, 0]);
  // What is missing is said before anything is sent, and the field has the focus.
  await button('Add step').click();
  const added = dialog.locator('.draft-step').last();
  await button('Save draft').click();
  await dialog.getByRole('alert').filter({ hasText: 'This step needs a name.' }).waitFor();
  assert.ok(await focused(added.getByLabel('Name of step 5')));
  await page.keyboard.type('Tell {{branch}}');
  await button('Save draft').click();
  await dialog.getByRole('alert').filter({ hasText: 'Turn on the input Branch' }).waitFor();
  await added.getByLabel('Name of step 5').fill('Tell the neighbours');
  await button('Save draft').click();
  await dialog.getByRole('alert').filter({ hasText: 'Say why you change it' }).waitFor();
  const why = dialog.getByLabel('Why change it?');
  assert.ok(await focused(why));
  await why.fill('Every bed is different');
  // The answer to the save is lost. The same button does not save it twice.
  lose('propose');
  await button('Save draft').click();
  await dialog.getByRole('alert').filter({ hasText: 'It will not be done twice' }).waitFor();
  assert.equal(await why.inputValue(), 'Every bed is different');
  const { digest } = now().draft!;
  await button('Save draft').click();
  await dialog.getByText('Draft saved. Runs still use the published version.').waitFor();
  assert.equal(now().draft!.digest, digest);
  assert.equal(sent.filter(action => action === 'propose').length, 1);
  assert.equal(count('version'), 1);

  // An agent saves another draft meanwhile. Both are shown, and neither is lost.
  await button('Review draft').click();
  await title.fill('Test all soil');
  otherDraft('Prepare {{machine}} for summer');
  await button('Save draft').click();
  const clash = dialog.getByRole('group', { name: 'This workflow was changed somewhere else' });
  await clash.waitFor();
  assert.match(await clash.innerText(), /for summer[\s\S]*for spring/);
  assert.match(await clash.innerText(), /Test all soil/);
  assert.equal((await clash.innerText()).match(/for summer/g)!.length, 1, 'a new title is one difference');
  await shot(page, 'workflow-conflict');
  // Also after a reload.
  await visit();
  await edit('for spring', 'Continue editing');
  await clash.waitFor();
  await button('Keep mine').click();
  assert.equal(await title.inputValue(), 'Test all soil');
  await button('Preview changes').click();
  await dialog.locator('.workflow-diff').getByText(/Test all soil/).first().waitFor();
  assert.equal(count('version'), 1, 'a preview publishes nothing');
  await shot(page, 'workflow-publish');
  // It changes between the preview and the confirmation.
  otherDraft('Prepare {{machine}} for autumn');
  await button('Publish version').click();
  await clash.waitFor();
  assert.equal(count('version'), 1);
  await button('Keep mine').click();
  await button('Preview changes').click();
  // The answer to the publication is lost. A second click gives the same version.
  lose('confirm');
  await button('Publish version').click();
  await dialog.getByRole('alert').filter({ hasText: 'It will not be done twice' }).waitFor();
  assert.equal(count('version'), 2);
  await button('Publish version').click();
  await dialog.getByText(/saved · v2/).waitFor();
  assert.deepEqual([count('version'), count('draft')], [2, 0]);
  const { definition } = now();
  assert.deepEqual([definition.plan.children![0].title, definition.improvement!.rationale], ['Test all soil', 'Every bed is different']);
  assert.deepEqual(definition.plan.children!.find(child => child.key === 'nested-0-0'), plan.children[3]);
  assert.equal(await dialog.getByText('Edits not saved yet').count(), 0);

  // Every field is kept over a reload, also the last one alone.
  await edit('for spring');
  await dialog.getByLabel(/What showed it/).fill('The peas were late');
  await visit();
  await edit('for spring', 'Continue editing');
  assert.equal(await dialog.getByLabel(/What showed it/).inputValue(), 'The peas were late');
  await dialog.getByLabel(/What showed it/).fill('');
  await button('← All workflows').click();
  await dialog.locator('.workflow-row').first().waitFor();
  assert.equal(await dialog.getByText('Edits not saved yet').count(), 0);

  // Theirs replaces mine only when the operator says so, and so does a discard.
  await edit('for spring');
  await title.fill('Smell the soil');
  otherDraft('Prepare {{machine}} for winter');
  await why.fill('Faster');
  await button('Save draft').click();
  await clash.waitFor();
  await button('Use theirs').click();
  assert.equal(await dialog.getByLabel('Name of the workflow').inputValue(), 'Prepare {{machine}} for winter');
  assert.equal(await title.inputValue(), 'Test all soil');
  await title.fill('Taste the soil');
  page.once('dialog', question => void question.accept());
  await button('Discard edits').click();
  await button('Review draft').waitFor();
  page.once('dialog', question => void question.accept());
  await button('Dismiss draft').click();
  await dialog.getByText('Draft dismissed.').waitFor();
  assert.equal(count('draft'), 0);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  await page.context().close();
}

async function phone() {
  const { page, dialog, button, step, option, visit, edit } = await open({ width: 390, height: 844 }, true);
  const fits = async () => assert.ok(await dialog.evaluate(element => [element, element.querySelector('.workflow-body')!, document.documentElement].every(box => box.scrollWidth <= box.clientWidth)), 'nothing is wider than the phone');
  await visit();
  await edit('greenhouse');
  await step('door').waitFor();
  await step('door').locator('summary').tap();
  await fits();
  for (const target of await dialog.locator('.workflow-editor :is(button, summary, textarea):visible').all()) {
    const { width, height } = (await target.boundingBox())!;
    assert.ok(width >= 43.5 && height >= 43.5, `${await target.innerText()} is ${width}×${height}`);
  }
  for (const field of await dialog.locator('.workflow-editor textarea:visible').all()) assert.ok(await field.evaluate(element => parseFloat(getComputedStyle(element).fontSize) >= 16));
  await button('Rule', step('door')).tap();
  await page.locator('dialog.rule-sheet').waitFor();
  await option(/^Start when another step is done/).tap();
  await option(/Close the windows/).tap();
  await step('door').getByText('Start when').waitFor();
  assert.equal(await dialog.evaluate(element => { element.querySelector('.draft-steps')!.lastElementChild!.scrollIntoView({ block: 'center' }); return element.scrollTop; }), 0, 'only the page inside the sheet scrolls');
  await button('Add step').tap();
  assert.ok(await focused(dialog.locator('.draft-step').last().locator('.step-title')));
  await page.keyboard.type('Turn off the light');
  await dialog.getByLabel('Why change it?').fill('Nobody did it');
  await fits();
  await shot(page, 'phone-workflow-editor', step('door'));
  await button('Preview changes').tap();
  await button('Publish version').waitFor();
  await fits();
  // It is published, but the list does not come. That is not a failed save.
  const list = (route: Route) => route.request().postDataJSON().action === 'catalog' ? route.abort() : route.fallback();
  await page.route('**/workflows', list);
  await button('Publish version').tap();
  await dialog.getByRole('alert').filter({ hasText: 'is saved, but the list could not be read' }).waitFor();
  await page.unroute('**/workflows', list);
  await button('Reload').tap();
  await dialog.locator('.workflow-row', { hasText: 'greenhouse' }).getByText(/v2$/).waitFor();
  assert.deepEqual(now(phoneId).definition.plan.children!.map(child => [child.title, child.dependsOn]), [['Close the windows', undefined], ['Lock the door', ['windows']], ['Turn off the light', undefined]]);
  await shot(page, 'phone-workflow-library');
  await page.context().close();
}

try {
  await library();
  await Promise.all([editing(), phone()]);
  assert.deepEqual(errors, []);
  console.log('workflow editor smoke passed');
} finally {
  await browser.close();
  await new Promise<void>(done => server.close(() => done()));
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
