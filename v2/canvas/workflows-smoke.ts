// Real guarded canvas route and private workflow store on disposable data.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { chromium } from 'playwright';
import { FollowStore } from '../follow/store.js';
import { repeat } from '../procedures/repeat.js';
import type { Run } from '../procedures/types.js';
import { preference } from '../preferences/store.js';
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
store.apply({action:'create-space',operation:'make-child',spaceId:'child',title:'Child',parentSpaceId:'canvas',repositories:[repo]});
store.writeBatch(() => store.appendWorkflow('operator','version','a'.repeat(64),'1',{
  id:'a'.repeat(64),spaceId:'canvas',spaceTitle:'Canvas',version:1,includes:[],fields:['repo','pr','head'],
  legacy:{repo,role:'reviewer',context:'sdk-duty',version:1},plan:{key:'r',title:'Review {{pr}}'},
}));
store.writeBatch(() => store.appendWorkflow('operator', 'version', 'a'.repeat(64), '2', {
  id: 'a'.repeat(64), spaceId: 'canvas', spaceTitle: 'Canvas', version: 2, includes: [], fields: ['repo', 'pr', 'head'],
  reviewer: { repo, role: 'reviewer', context: 'sdk-duty', version: 1 },
  plan: { key: 'r', title: 'Review {{pr}}', children: [
    { key: 'first', title: 'Triage' },
    { key: 'bot', title: 'Request feedback', dependsOn: ['first'],
      step: { decider: 'agent', when: 'Review is missing', approvalRequired: true },
      description: { context: 'Current head {{head}}', goal: 'Check feedback', acceptanceCriteria: 'Record findings', links: [] },
      rows: [{ title: 'Check existing requests' }] },
    { key: 'checks', title: 'Check CI', dependsOn: ['first'], step: { approvalRequired: true } },
    { key: 'last', title: 'Draft review', dependsOn: ['checks', 'bot'] },
    { key: 'backport', title: 'Check backport', dependsOn: ['last'], step: { decider: 'agent', when: 'SDK branch targeted' } },
  ] },
}));
store.writeBatch(() => store.appendWorkflow('operator', 'version', 'b'.repeat(64), '1', {
  id: 'b'.repeat(64), spaceId: 'canvas', spaceTitle: 'Canvas', version: 1, includes: [], fields: ['machine'],
  plan: { key: 'disk', title: 'Disk cleanup', children: [
    'Measure disk', 'Prune worktrees', 'Remove build output', 'Clean repositories', 'Clean main checkouts',
    'Clean simulators', 'Clear caches', 'Remove leftovers', 'Report results',
  ].map((title, i) => ({
    key: 'step-' + i, title, dependsOn: i ? ['step-' + (i - 1)] : [],
    ...(i > 0 && i < 8 && { step: { when: 'Eligible items exist', decider: 'agent', approvalRequired: [1,5,7].includes(i) } }),
  })) },
}));
// Reviewer starts need one tracked PR with fresh evidence for the exact head.
const inbox = join(dir, 'pr-inbox.sqlite');
const db = new DatabaseSync(inbox);
const follow = new FollowStore(db);
const tracked = { repo, repoId: '1', number: 123 };
follow.follow(tracked);
follow.observe(tracked, { at: Date.now() - 100, state: 'open', merged: false, head: 'a'.repeat(40), base: 'main', draft: false,
  checks: 'SUCCESS', reviews: 'r', comments: 'c', title: 'Tracked PR' });
store.applyPrRequirement({ action: 'link-pr', operation: 'track-123', spaceId: 'canvas', taskId: 'shared-layout',
  kind: 'tracking', revision: 0, pr: { forge: 'github.com', ...tracked } });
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
  inbox,
  undefined,
  undefined,
  join(dir, 'planning-grants.json'),
);
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ hasTouch: true });
  page.setDefaultTimeout(4500);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  let calls = 0;
  const actions: string[] = [];
  page.on('request', (r) => {
    if (/\/(workflows|operator-preferences)$/.test(r.url())) calls++;
    if (/\/workflows$/.test(r.url())) actions.push(r.postDataJSON().action);
  });
  const workflows = page.getByRole('dialog', { name: 'Workflows', exact: true });
  const preferences = page.getByRole('dialog', { name: 'How agents work with me', exact: true });
  const dialog = workflows.or(preferences);
  const button = (name: string) => dialog.getByRole('button', { name, exact: true });
  const more = page.getByRole('button', { name: 'More options' });
  async function open(empty = false) {
    await more.click();
    const menu = page.locator('.overflow-overlay');
    await menu.waitFor();
    const order = await menu.locator('.overlay-item-label, [role="separator"]').evaluateAll(items =>
      items.map(item => item.getAttribute('role') === 'separator' ? 'divider' : item.textContent));
    // Only with something new, and that loads after the page.
    const seen = order.filter(name => name === 'Mark all as seen');
    assert.deepEqual(order, [...page.viewportSize()!.width <= 680 ? [...empty ? [] : ['Task state'], 'Machines'] : [],
      'Workflows', 'Bookmarks', ...seen, 'divider', 'How agents work with me', 'Refresh', 'Theme']);
    await page.getByRole('button', { name: 'Workflows', exact: true }).click();
    await workflows.waitFor();
    assert.equal(await button('Preferences').count(), 0);
    await dialog.locator('.workflow-body').waitFor();
  }
  await page.goto(url + '/#canvas');
  await more.waitFor();
  assert.equal(calls, 0);
  await open();
  assert.doesNotMatch(await dialog.innerText(), /private/);
  assert.equal(await dialog.getByText('PR review procedures').count(),0);
  const graph = dialog.locator('.workflow-graph');
  const instructions = page.locator('dialog.workflow-instructions');
  const nodes = graph.locator('button.workflow-node, button.conditional-branch');
  const branches = graph.locator('.conditional-branch[data-ready=true][data-status=definition]');
  const bot = branches.filter({hasText:'Request feedback'});
  const atOpen = store.view('canvas')!.entries.length;
  await dialog.locator('.workflow-row').filter({hasText:'sdk-duty'}).click();
  await dialog.getByText('Runs · 0').waitFor();
  assert.equal(await graph.count(), 1);
  assert.equal(await nodes.count(), 6);
  const edges = graph.locator('path.workflow-edge');
  assert.equal(await edges.count(), 5);
  assert.ok(await edges.evaluateAll(paths => paths.every(path => {
    const edge = path as SVGPathElement;
    const length = edge.getTotalLength();
    return edge.hasAttribute('marker-end') && edge.getPointAtLength(length).y > edge.getPointAtLength(0).y;
  })));
  // All three rule shapes share the same workflow. Internal decision paths
  // must never multiply the five real prerequisites or create extra tasks.
  await branches.nth(2).waitFor();
  assert.equal(await branches.count(), 3);
  for (const part of ['ask', 'approval', 'work', 'skip', 'join']) {
    assert.equal(await bot.locator('[data-part=' + part + ']').count(), 1, part);
  }
  const routes = await bot.locator('[data-branch-edge]').evaluateAll(paths => Object.fromEntries(
    paths.map(path => [path.getAttribute('data-branch-edge'), path.parentElement?.querySelector('text')?.textContent ?? ''])
  ));
  assert.deepEqual(routes, {
    'ask-approval': 'Yes', 'ask-skip': 'No', 'approval-work': 'Approve', 'approval-skip': 'Skip',
    'work-join': '', 'skip-join': '',
  });
  const checks = branches.filter({hasText:'Check CI'});
  assert.equal(await checks.locator('[data-part=approval]').count(), 1);
  assert.equal(await checks.locator('[data-part=ask]').count(), 0);
  const backport = branches.filter({hasText:'Check backport'});
  assert.equal(await backport.locator('[data-part=ask]').count(), 1);
  assert.equal(await backport.locator('[data-part=approval]').count(), 0);
  assert.ok(await branches.evaluateAll(items => items.every(item =>
    item.scrollHeight <= item.clientHeight + 1 && item.scrollWidth <= item.clientWidth + 1)));
  const atInspect = calls;
  await bot.focus();
  await page.keyboard.press('Enter');
  await instructions.getByText(/Record findings/).waitFor();
  assert.match(await instructions.innerText(), /Review is missing/);
  assert.match(await instructions.innerText(), /Check existing requests/);
  const simulation = instructions.locator('.branch-simulation');
  await simulation.locator('summary').click();
  const outcome = simulation.getByLabel('Simulate outcome');
  await outcome.selectOption({label:'Declined'});
  await simulation.locator('[data-part=approval][data-tone=active]').waitFor();
  assert.match(await simulation.innerText(), /Simulation only/);
  assert.equal(await simulation.locator('[data-part=join][data-tone=done]').count(), 0);
  await outcome.selectOption({label:'Approved'});
  await simulation.locator('[data-part=work][data-tone=active]').waitFor();
  await outcome.selectOption({label:'Work verified'});
  await simulation.locator('[data-part=join][data-tone=done]').waitFor();
  assert.equal(calls, atInspect, 'Simulated decisions must stay local');
  await instructions.getByRole('button', {name:'Close instructions'}).click();
  await instructions.waitFor({state:'detached'});
  assert.equal(await graph.locator('input,select,textarea').count(), 0);
  await button('History').click();
  await dialog.locator('h3:focus').waitFor();
  const historySummary = dialog.locator('summary').filter({hasText:'Version history'});
  await historySummary.click();
  const versions = dialog.getByLabel('Workflow version');
  await graph.last().locator('.conditional-branch[data-ready=true]').nth(2).waitFor();
  await versions.selectOption({index:1});
  assert.equal(await graph.last().locator('.conditional-branch').count(), 0);
  assert.equal(await graph.count(), 2);
  assert.equal(await graph.last().locator('button.workflow-node').count(), 1);
  await historySummary.click();
  await graph.nth(1).waitFor({state:'detached'});
  await page.setViewportSize({width:360, height:740});
  await bot.tap();
  await instructions.waitFor();
  await instructions.getByRole('button', {name:'Close instructions'}).tap();
  assert.equal(calls, atInspect + 1, 'Only opening version history reads the older plans');
  assert.equal(actions.at(-1), 'versions');
  assert.ok(await dialog.locator('.workflow-body').evaluate(el => el.scrollWidth <= el.clientWidth));
  await button('Run setup').tap();
  await dialog.locator('form:focus').waitFor();
  const pr = 'https://github.com/expo/expo/pull/123';
  const head = 'a'.repeat(40);
  await dialog.getByLabel('Pull request URL').fill(pr);
  await dialog.getByLabel('Head SHA').fill(head);
  await button('Preview run').click();
  await button('Start run').waitFor();
  assert.ok((await graph.innerText()).includes(pr));
  await bot.tap();
  assert.ok((await instructions.innerText()).includes(head));
  await instructions.getByRole('button', {name:'Close instructions'}).tap();
  await button('Cancel').click();
  assert.equal(store.view('canvas')!.entries.length, atOpen);
  assert.equal(store.workflowRecords('operator','run').length, 0);
  // A reviewer with no source or current run can be improved in place.
  const reviewer = 'a'.repeat(64);
  const editor = dialog.locator('.workflow-editor');
  await button('Edit workflow').tap();
  const draftStep = (key: string) => editor.locator(`[data-step="${key}"]`);
  // Every step can be read at once, with its own rules as sentences.
  assert.equal(await editor.locator('.draft-step').count(), 6);
  assert.match(await draftStep('bot').innerText(), /Ask me before the work starts\.[\s\S]*Skip this step unless/);
  await draftStep('first').getByLabel('Name of step 1').fill('Triage the current PR');
  await editor.getByLabel('Why change it?').fill('Make the scope explicit');
  await editor.getByLabel(/What showed it/).fill('Operator feedback');
  await button('Save draft').tap();
  await button('Review draft').waitFor();
  assert.equal(store.workflowRecords('operator','version',reviewer).length, 2);
  assert.equal(store.workflowRecords('operator','draft',reviewer).length, 1);
  await button('Review draft').tap();
  await button('Add step').tap();
  const added = editor.locator('.draft-step').last();
  await added.getByLabel('Name of step 6').fill('Record follow-up');
  await added.getByRole('button', { name: 'Rule', exact: true }).tap();
  await page.getByRole('option', { name: /^Skip this step unless something/ }).tap();
  await page.getByRole('textbox', { name: 'This is true' }).fill('Follow-up needed');
  await page.keyboard.press('Enter');
  await added.getByRole('button', { name: /Change who decides/ }).tap();
  await page.getByRole('option', { name: 'An agent decides' }).tap();
  await button('Preview changes').tap();
  await button('Publish version').waitFor();
  const diff = dialog.locator('.workflow-diff');
  assert.match(await diff.innerText(), /Triage the current PR/);
  assert.match(await diff.innerText(), /Follow-up needed/);
  assert.ok(await dialog.locator('.workflow-body').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await button('Publish version').tap();
  await dialog.getByText(/saved · v3/).waitFor();
  const versionsAfter = store.workflowRecords('operator','version',reviewer);
  assert.equal(versionsAfter.length, 3);
  assert.equal(JSON.parse(versionsAfter[2]).reviewer.repo, repo);
  assert.equal(store.workflowRecords('operator','draft',reviewer).length, 0);
  assert.equal(store.view('canvas')!.entries.length, atOpen);
  assert.equal(store.workflowRecords('operator','run').length, 0);

  await dialog.locator('.workflow-row').filter({hasText:'Disk cleanup'}).click();
  await dialog.getByText('Runs · 0').waitFor();
  assert.equal(await nodes.count(), 10);
  assert.equal(await edges.count(), 8);
  await branches.nth(6).waitFor();
  assert.equal(await branches.count(), 7);
  assert.equal(await branches.locator('[data-part=approval]').count(), 3);
  assert.ok(await graph.locator('.workflow-viewport').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await nodes.filter({hasText:'Report results'}).tap();
  await instructions.waitFor();
  await instructions.getByRole('button', {name:'Close instructions'}).tap();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  await more.and(page.locator(':focus')).waitFor();
  // Open the run fixture via a fresh deep link, outside the catalog session.
  await page.goto('about:blank');
  await page.goto(url + '/#canvas?task=keyboard');
  const rules = page.locator('.sheet.rules');
  const back = () => rules.getByRole('button',{name:/^Back to/}).click();
  const ruleLines = page.locator('#open-rules');
  await ruleLines.click();
  const step = page.locator('.workflow-step');
  const act = (name: string) => step.getByRole('button',{name,exact:true}).click();
  const add = async (name: RegExp) => {
    await rules.getByRole('button',{name:'Add rule'}).click();
    await page.getByRole('option',{name}).click();
  };
  await add(/^Skip this step unless something/);
  await page.getByRole('textbox',{name:'This is true'}).fill('Testing is requested');
  await page.keyboard.press('Enter');
  await rules.getByText('I. Change who decides').waitFor();
  await add(/^Ask me before/);
  await rules.getByText('Ask me before the work starts.').waitFor();
  await back();
  await ruleLines.getByText('Skip this step unless Testing is requested. I decide.').waitFor();
  await page.getByRole('button',{ name:'More task actions' }).click();
  await page.getByRole('button',{ name:'Make repeatable' }).click();
  await dialog.getByText('Ask for inputs at each run').click();
  await dialog.getByLabel('Target machine').check();
  await button('Preview workflow').click();
  await branches.locator('[data-part=ask]').waitFor();
  await nodes.tap();
  assert.match(await instructions.innerText(), /Testing is requested/);
  await instructions.getByRole('button', {name:'Close instructions'}).tap();
  await button('Save workflow').click();
  const keyboard = dialog.locator('.workflow-row').filter({hasText:'Add keyboard navigation'});
  await keyboard.click();
  await dialog.getByLabel('Target machine').fill('mini-m4');
  await button('Preview run').click();
  await button('Start run').waitFor();
  assert.ok(await dialog.locator('.workflow-body').evaluate(el => el.scrollWidth <= el.clientWidth));
  const before = store.view('canvas')!.entries.length;
  await button('Start run').click();
  await dialog.waitFor({state:'hidden'});
  await page.waitForFunction(() => location.hash.includes('?task=') && !location.hash.includes('keyboard'));
  assert.equal(store.view('canvas')!.entries.length, before + 1);
  await page.locator('.workflow-step[data-status=pending]').waitFor();
  const path = step.locator('details.conditional-path');
  const current = path.locator('.conditional-branch[data-ready=true]');
  await current.locator('[data-part=ask][data-tone=active]').waitFor();
  assert.equal(await current.getAttribute('data-status'), 'pending');
  assert.equal(await current.locator('[data-tone=active]').count(), 1);
  // A run keeps the rules of its workflow. They are shown, and nothing changes them.
  await ruleLines.click();
  await rules.getByText('Skip this step unless').waitFor();
  assert.equal(await rules.locator('.rule button').count(),0);
  assert.equal(await rules.getByText('The rules of a run come from its workflow.').count(),2);
  await rules.getByRole('button',{name:'Add rule'}).click();
  await page.getByRole('option',{name:/^Needs Xcode/}).waitFor();
  assert.equal(await page.getByRole('option',{name:/Ask me before|Skip this step/}).count(),0);
  await page.keyboard.press('Escape');
  await back();
  async function decide(name: string, reason: string) {
    await act(name);
    await step.getByLabel('Reason').fill(reason);
    await act('Preview decision');
    await step.locator("p").filter({hasText:reason}).waitFor();
    await act('Confirm decision');
  }
  await decide('Applies','Operator requested testing');
  await page.locator('.workflow-step[data-status=waiting]').waitFor();
  await current.locator('[data-part=approval][data-tone=active]').waitFor();
  await decide('Decline and wait','Hold for the lab');
  await step.getByText('Approval declined · Waiting', {exact:true}).first().waitFor();
  await current.locator('[data-part=approval][data-tone=active]').waitFor();
  assert.equal(await current.getAttribute('data-status'), 'waiting');
  assert.equal(await current.locator('[data-tone=active]').count(), 1, 'Declining must pause at approval');
  assert.ok(await step.evaluate(el => el.scrollWidth <= el.clientWidth));
  await page.keyboard.press('Escape');
  await page.locator('.item-sheet').waitFor({state:'hidden'});
  await more.waitFor();
  await open();
  await keyboard.click();
  await dialog.getByLabel('Target machine').fill('mini-m4');
  await button('Preview run').click();
  await button('Resume run').click();
  await dialog.waitFor({state:'hidden'});
  await page.locator('.workflow-step[data-status=waiting]').waitFor();
  assert.equal(store.view('canvas')!.entries.length, before + 1);
  await decide('Skip step','No longer needed');
  await page.locator('.workflow-step[data-status=skipped]').waitFor();
  await page.locator('.owned-run .chip.Skipped').first().waitFor({state:'attached'});
  await path.locator('summary').waitFor();
  assert.equal(await path.evaluate(el => (el as HTMLDetailsElement).open), false);
  await path.locator('summary').tap();
  await current.locator('[data-part=skip][data-tone=done]').waitFor();
  assert.equal(await current.getAttribute('data-status'), 'skipped');
  assert.equal(await current.locator('[data-tone=active]').count(), 0);
  await page.keyboard.press('Escape');
  await page.locator('.item-sheet').waitFor({state:'hidden'});
  await more.waitFor();
  await open();
  await keyboard.click();
  await dialog.getByText('Runs · 1').waitFor();
  const filter = dialog.getByLabel('Run history by machine');
  await filter.fill('other');
  await button('Filter runs').click();
  await dialog.getByText('Runs · other · 0').waitFor();
  await button('All machines').click();
  await dialog.getByText('Runs · 1').waitFor();
  await dialog.getByLabel('Target machine').fill('mini-m4');
  await button('Preview run').click();
  await button('Start run').waitFor(); // The previous run was skipped.
  await button('Cancel').click();
  await button('Preview update from run').click();
  await button('Save workflow').waitFor();
  await dialog.locator('summary').filter({hasText:'Previous version'}).click();
  await graph.nth(1).waitFor();
  assert.equal(await graph.count(), 2);
  await branches.nth(1).waitFor();
  assert.equal(await branches.locator('[data-part=approval]').count(), 2);
  await button('Cancel').click();
  const runRow = dialog.locator('.run-row');
  await runRow.getByText('Run details').click();
  await runRow.getByText('machine · mini-m4', {exact:true}).waitFor();
  await runRow.locator('.workflow-row').click();
  await page.locator('.item-sheet').waitFor();
  assert.equal(store.view('canvas')!.entries.length, before + 1);
  await page.keyboard.press('Escape');
  await page.locator('.item-sheet').waitFor({state:'hidden'});
  // The run is a row on its source, not a second tree with the same title.
  const template = page.locator('.card.state-template');
  assert.equal(await template.count(), 1);
  assert.match(await template.innerText(), /Template/);
  assert.doesNotMatch(await template.innerText(), /verified|\btask\b/);
  assert.match(await template.locator('.owned-run').innerText(), /mini-m4\s+Skipped\s+\d+ \w+, \d\d:\d\d/);
  assert.equal(await page.locator('.card .card-run').count(), 0);
  await template.locator('.content').click();
  await page.locator('.lead-box').getByText('This belongs to a saved workflow. Nothing here waits to be done.', {exact:true}).waitFor();
  await page.getByRole('link', {name:/Workflow and runs/}).click();
  await dialog.getByText('Runs · 1').waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({state:'hidden'});
  // Closing the dialog updates the address just after it hides. Let that settle first.
  await page.waitForFunction(() => location.hash === '#canvas');
  await page.goto(url + '/#child');
  await page.waitForFunction(() => document.querySelector('header')?.textContent?.includes('Child'));
  await open(true);
  await dialog.getByText('From spaces above', {exact:true}).waitFor();
  await keyboard.click();
  await button('Preview local copy').click();
  await button('Make local copy').click();
  await dialog.getByText('This space', {exact:true}).waitFor();
  assert.equal(await keyboard.count(),2);
  await keyboard.first().click();
  await button('Preview retirement').click();
  await button('Retire workflow').click();
  await dialog.getByText('Retired', {exact:true}).waitFor();
  await page.keyboard.press('Escape');
  await workflows.waitFor({state:'hidden'});
  await more.click();
  await page.getByRole('button', {name:'How agents work with me', exact:true}).click();
  await preferences.waitFor();
  assert.equal(await button('Workflows').count(), 0);
  const row = (name: string) => preferences.getByRole('group', { name, exact: true });
  const pressed = (name: string) => row(name).locator('[aria-pressed=true]');
  const within = (name: string, choice: string) => row(name).getByRole('button', { name: choice, exact: true });
  const saved = () => preferences.locator('.save-status .saved').waitFor();
  const prefs = (input: object) =>
    preference(join(dir, 'operator-preferences.sqlite'), 'operator', [repo], input) as unknown as {
      ticket: string; current: { version: number; values: Record<string, string> } };
  const now = (scope = {}) => prefs({ action: 'history', ...scope }).current;
  assert.equal(await pressed('Questions').textContent(), 'No preference');
  for (const [name, value] of [['Buttons', 'widget'], ['Plain text', 'text']]) {
    await within('Questions', name).click();
    await within('Questions', name).and(page.locator('[aria-pressed=true]')).waitFor();
    await saved();
    assert.equal(now().values.questions, value);
  }
  await preferences.locator('summary').filter({ hasText: 'Earlier versions' }).click();
  await button('Restore version 1…').click();
  await button('Restore').click();
  await preferences.getByText('Version 1 is back.').waitFor();
  assert.deepEqual(now(), { version: 3, values: { questions: 'widget' } });
  assert.ok(await preferences.evaluate(el => el.scrollWidth <= el.clientWidth));
  await within('For', 'This space').click();
  await row('Repository').getByText(repo).waitFor();
  await row('Questions').getByText('Buttons, from everywhere').waitFor();
  // A second client changes the inherited defaults between the preview and the save.
  let decides = 0;
  await page.route('**/operator-preferences', route => {
    if (route.request().postDataJSON().action === 'decide' && !decides++) {
      const other = prefs({ action: 'propose', key: 'answers', value: 'brief' });
      prefs({ action: 'decide', ticket: other.ticket, answer: 'OK' });
    }
    return route.fallback();
  });
  // The server refuses the old preview. The page makes a new one for the same click.
  await within('Questions', 'Plain text').click();
  await saved();
  assert.equal(decides, 2, 'the first save was refused');
  assert.deepEqual([now({ repo }), now()], [{ version: 1, values: { questions: 'text' } }, { version: 4, values: { questions: 'widget', answers: 'brief' } }]);
  await row('Answers').getByText('Short, from everywhere').waitFor();
  await within('Questions', 'Same as everywhere').click();
  await row('Questions').getByText('Buttons, from everywhere').waitFor();
  assert.deepEqual(now({ repo }), { version: 2, values: {} });
  await within('For', 'Everywhere').click();
  await within('Questions', 'Buttons').and(page.locator('[aria-pressed=true]')).waitFor();

  await button('Write another rule').click();
  await dialog.getByLabel('Name').fill('triage-details');
  await dialog.getByRole('textbox', { name: 'New rule' }).fill('Show full URLs.');
  await button('Save rule').click();
  await saved();
  await within('For', 'One workflow').click();
  await row('Workflow').getByText('sdk-duty').waitFor();
  const rule = row('Rule triage-details');
  const input = rule.getByRole('textbox', { name: 'Rule', exact: true });
  const duty = { guidance: true, repo, role: 'reviewer', context: 'sdk-duty' };
  await rule.getByText(/from everywhere/).waitFor();
  await rule.locator('.agent-text').click();
  const text = 'Include the full URL and severity.\n' + 'x'.repeat(120);
  await input.fill(text);
  await button('Cancel').click();
  await rule.locator('.agent-text').click();
  assert.equal(await input.inputValue(), 'Show full URLs.');
  assert.equal(now(duty).version, 0);
  await input.fill(text);
  await button('Save rule').click();
  await saved();
  assert.equal(await rule.locator('.agent-text > span').first().textContent(), text);
  assert.ok(await preferences.locator('.sheet-body').evaluate(el => el.scrollWidth <= el.clientWidth));
  await button('Go back to the rule from above · triage-details').click();
  await rule.getByText(/from everywhere/).waitFor();
  assert.equal(await rule.locator('.agent-text > span').first().textContent(), 'Show full URLs.');
  await preferences.locator('summary').filter({ hasText: 'Earlier versions' }).click();
  await button('Restore version 1…').click();
  await button('Restore').click();
  await preferences.getByText('Version 1 is back.').waitFor();
  assert.equal(await rule.locator('.agent-text > span').first().textContent(), text);
  await button('Close').click();
  await preferences.waitFor({ state: 'hidden' });
  // A second start of the same head finds the open review and resumes it.
  await page.goto('about:blank');
  await page.goto(url + '/#canvas');
  await more.waitFor();
  async function startReview(confirm: string) {
    await open();
    await dialog.locator('.workflow-row').filter({hasText:'sdk-duty'}).click();
    await dialog.getByLabel('Pull request URL').fill(pr);
    await dialog.getByLabel('Head SHA').fill(head);
    await button('Preview run').click();
    await button(confirm).waitFor();
  }
  await startReview('Start run');
  await button('Start run').click();
  await dialog.waitFor({state:'hidden'});
  const reviewRuns = () => store.workflowRecords('operator','run',reviewer);
  assert.equal(reviewRuns().length, 1);
  const root = JSON.parse(reviewRuns()[0]).taskId;
  await page.waitForFunction(id => location.hash.includes('?task=' + id), root);
  await page.keyboard.press('Escape');
  await page.locator('.item-sheet').waitFor({state:'hidden'});
  const tasks = store.view('canvas')!.entries.length;
  // The real private view lists the review on its tracking card.
  const card = (id: string) => page.locator('.react-flow__node[data-id="' + id + '"]');
  await card('shared-layout').locator('.owned-run[data-run="' + root + '"]').waitFor({state:'attached'});
  assert.equal(await card(root).count(), 0);
  assert.equal(store.view('canvas')!.entries.find(e => e.item.id === root)!.item.parentId, undefined);
  await startReview('Resume review');
  await dialog.getByText(/No tasks will be created/).waitFor();
  await button('Resume review').click();
  await dialog.waitFor({state:'hidden'});
  await page.waitForFunction(id => location.hash.includes('?task=' + id), root);
  assert.equal(store.view('canvas')!.entries.length, tasks);
  assert.equal(reviewRuns().length, 1);
  assert.ok(!actions.includes('runs'), 'The canvas must not request unbounded history');
  // A chat link addresses a specific request. No URL or initial render can answer it.
  function commit(command: Record<string, unknown>) {
    const { digest } = repeat(store, 'operator', 'canvas', command) as {digest:string};
    return repeat(store, 'operator', 'canvas', {...command,confirm:digest});
  }
  const {run} = commit({action:'start',id:'b'.repeat(64),inputs:{machine:'Mac test'},resumeAware:true}) as {run:Run};
  const task = (index:number) => Object.keys(run.keys).find(id => run.keys[id] === 'step-' + index)!;
  store.report({spaceId:'canvas',itemId:task(0),agent:'Test',revision:0,stage:'Verified',note:'Synthetic baseline'});
  const taskId = task(1);
  const state = () => store.view('canvas')!.entries.find(e => e.item.id === taskId)!.stepState!;
  commit({action:'decide',taskId,revision:0,decision:'apply',reason:'Eligible worktrees'});
  const summary = 'Prune two finished worktrees';
  const targets = ['repos/test/<example>', 'repos/test/' + 'long-folder-'.repeat(10)];
  commit({action:'request-approval',taskId,revision:state().revision,summary,targets});
  const requestId = state().request!.id;
  const link = url + '/#canvas?task=' + taskId + '&approval=';
  const phone = await browser.newPage({hasTouch:true,viewport:{width:360,height:740}});
  phone.setDefaultTimeout(4500);
  phone.on('pageerror',e => errors.push(e.message));
  const answers: {requestId:string;confirm?:string}[] = [];
  phone.on('request',r => {
    if (/\/workflows$/.test(r.url()) && r.postDataJSON().action === 'decide') answers.push(r.postDataJSON());
  });
  const approval = phone.getByRole('button',{name:'Approve step',exact:true});
  for (const stale of ['0'.repeat(64), 'invalid', requestId + '&approval=' + requestId]) {
    await phone.goto(link + stale);
    await phone.getByText(/approval request has changed or expired/).waitFor();
    assert.equal(await approval.count(),0);
  }
  await phone.goto(link + requestId);
  const request = phone.getByLabel('Approval request');
  await request.getByText('Mac test',{exact:true}).waitFor();
  await request.getByText(summary,{exact:true}).waitFor();
  assert.deepEqual(await request.locator('code').allTextContents(),targets);
  assert.ok(await phone.locator('.workflow-step').evaluate(el => el.scrollWidth <= el.clientWidth));
  assert.equal(phone.url(),link + requestId);
  assert.equal(answers.length,0);
  await approval.tap();
  await phone.getByRole('button',{name:'Confirm decision'}).waitFor();
  assert.equal(state().status,'waiting');
  assert.equal(answers.length,1);
  assert.equal(answers[0].confirm,undefined);
  // Replace the manifest while the confirmation is visible. The live sheet
  // must discard the preview, never retarget an open link to new work.
  const replacement = [...targets, 'repos/test/another'];
  commit({action:'request-approval',taskId,revision:state().revision,summary,targets:replacement});
  const replacementId = state().request!.id;
  assert.notEqual(replacementId,requestId);
  await phone.getByText(/approval request has changed or expired/).waitFor();
  assert.equal(await phone.getByRole('button',{name:'Confirm decision'}).count(),0);
  assert.equal(await approval.count(),0);
  assert.equal(answers.length,1);
  await phone.goto(link + replacementId);
  await approval.tap();
  await phone.getByRole('button',{name:'Confirm decision'}).tap();
  await phone.locator('.workflow-step[data-status=ready]').waitFor();
  assert.equal(state().approval,'approved');
  assert.deepEqual(answers.map(answer => answer.requestId),[requestId,replacementId,replacementId]);
  assert.deepEqual(await request.locator('code').allTextContents(),replacement);
  await phone.close();

  // A shared link opens one definition, keeps its address and starts nothing.
  const visitor = await browser.newPage();
  visitor.setDefaultTimeout(4500);
  visitor.on('pageerror', e => errors.push(e.message));
  const sent: string[] = [];
  visitor.on('request', r => { if (/\/workflows$/.test(r.url())) sent.push(r.postDataJSON().action); });
  const library = visitor.getByRole('dialog', { name: 'Workflows', exact: true });
  const address = (id: string, space = 'canvas') => url + '/#' + space + '?workflow=' + id;
  await visitor.goto(address('b'.repeat(64)));
  await library.getByRole('button', { name: 'History', exact: true }).waitFor();
  await library.locator('.workflow-graph').getByText('Measure disk').waitFor();
  assert.equal(visitor.url(), address('b'.repeat(64)));
  assert.ok(sent.every(action => ['catalog', 'versions', 'history', 'insights'].includes(action)), sent.join());
  // An inherited workflow opens in the space the link names.
  await visitor.evaluate(hash => { location.hash = hash; }, '#child?workflow=' + 'a'.repeat(64));
  await library.locator('.workflow-graph').getByText('Triage').waitFor();
  await visitor.goBack();
  await library.locator('.workflow-graph').getByText('Measure disk').waitFor();
  await library.getByRole('button', { name: 'Close workflows' }).click();
  await library.waitFor({ state: 'detached' });
  await visitor.waitForURL(url + '/#canvas');
  await visitor.goBack();
  await library.locator('.workflow-graph').getByText('Measure disk').waitFor();
  // Unsaved edits are kept, so a link can be followed and the edits are there on the way back.
  await library.getByRole('button', { name: 'Edit workflow' }).click();
  const name = library.getByRole('textbox', { name: 'Name of the workflow' });
  await name.fill('Changed');
  await visitor.evaluate(hash => { location.hash = hash; }, '#canvas?workflow=' + 'a'.repeat(64));
  await library.locator('.workflow-graph').getByText('Triage').waitFor();
  await visitor.goBack();
  await library.getByRole('button', { name: 'Continue editing' }).click();
  assert.equal(await name.inputValue(), 'Changed');
  // When the browser cannot keep them, they hold the page.
  await visitor.evaluate(() => { Storage.prototype.setItem = () => { throw Error('Full'); }; });
  await name.fill('Changed again');
  await library.getByText('This browser cannot keep your edits.').waitFor();
  await visitor.evaluate(hash => { location.hash = hash; }, '#canvas?workflow=' + 'a'.repeat(64));
  await visitor.waitForURL(address('b'.repeat(64)));
  assert.equal(await name.inputValue(), 'Changed again');
  visitor.once('dialog', question => void question.dismiss());
  await library.getByRole('button', { name: 'Close workflows' }).click();
  assert.equal(await name.inputValue(), 'Changed again');
  await visitor.close();
  for (const [target, text] of [
    [address('c'.repeat(64)), /workflow is unavailable in the linked space/],
    [address('nope'), /workflow link is invalid or its space is unavailable/],
    [address('b'.repeat(64), 'gone'), /workflow link is invalid or its space is unavailable/],
    [address('b'.repeat(64)) + '&task=shared-layout', /workflow link is invalid or its space is unavailable/],
  ] as const) {
    const wrong = await browser.newPage();
    wrong.setDefaultTimeout(4500);
    await wrong.goto(target);
    await wrong.getByText(text).waitFor();
    assert.equal(await wrong.locator('.workflow-graph').count(), 0);
    await wrong.close();
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  server.close();
  db.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
