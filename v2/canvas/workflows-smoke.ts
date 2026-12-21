// Real guarded canvas route and private workflow store on disposable data.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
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
    { key: 'checks', title: 'Check CI', dependsOn: ['first'] },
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
  const page = await browser.newPage({ hasTouch: true });
  page.setDefaultTimeout(4500);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  let calls = 0;
  page.on('request', (r) => {
    if (/\/(workflows|operator-preferences)$/.test(r.url())) calls++;
  });
  const workflows = page.getByRole('dialog', { name: 'Workflows', exact: true });
  const preferences = page.getByRole('dialog', { name: 'Preferences & guidance', exact: true });
  const dialog = workflows.or(preferences);
  const button = (name: string) => dialog.getByRole('button', { name, exact: true });
  const more = page.getByRole('button', { name: 'More options' });
  async function open() {
    await more.click();
    const menu = page.locator('.overflow-overlay');
    await menu.waitFor();
    const order = await menu.locator('.overlay-item-label, [role="separator"]').evaluateAll(items =>
      items.map(item => item.getAttribute('role') === 'separator' ? 'divider' : item.textContent));
    assert.deepEqual(order.slice(-5), page.viewportSize()!.width <= 820
      ? ['Activity', 'Workflows', 'divider', 'Theme', 'Preferences & guidance']
      : ['Workflows', 'Preferences & guidance']);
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
  const nodes = graph.locator('button.workflow-node');
  const bot = nodes.filter({hasText:'Request feedback'});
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
  await bot.locator('.workflow-condition').waitFor();
  await bot.locator('.workflow-approval').waitFor();
  const atInspect = calls;
  await bot.focus();
  await page.keyboard.press('Enter');
  await instructions.getByText(/Record findings/).waitFor();
  assert.match(await instructions.innerText(), /Review is missing/);
  assert.match(await instructions.innerText(), /Check existing requests/);
  await instructions.getByRole('button', {name:'Close instructions'}).click();
  assert.equal(await graph.locator('input,select,textarea').count(), 0);
  await button('History').click();
  await dialog.locator('h3:focus').waitFor();
  const historySummary = dialog.locator('summary').filter({hasText:'Version history'});
  await historySummary.click();
  const versions = dialog.getByLabel('Workflow version');
  await versions.selectOption({index:1});
  assert.equal(await graph.count(), 2);
  assert.equal(await graph.last().locator('button.workflow-node').count(), 1);
  await historySummary.click();
  await graph.nth(1).waitFor({state:'detached'});
  await page.setViewportSize({width:360, height:740});
  await bot.tap();
  await instructions.waitFor();
  await instructions.getByRole('button', {name:'Close instructions'}).tap();
  assert.equal(calls, atInspect, 'Browsing graph instructions and versions must stay local');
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
  await dialog.getByRole('button', {name:/All workflows/}).click();
  await dialog.locator('.workflow-row').filter({hasText:'Disk cleanup'}).click();
  await dialog.getByText('Runs · 0').waitFor();
  assert.equal(await nodes.count(), 10);
  assert.equal(await edges.count(), 8);
  assert.equal(await graph.locator('.workflow-approval').count(), 3);
  await nodes.filter({hasText:'Report results'}).tap();
  await instructions.waitFor();
  await instructions.getByRole('button', {name:'Close instructions'}).tap();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  await more.and(page.locator(':focus')).waitFor();
  await page.goto(url + '/#canvas?task=keyboard');
  await page.getByRole('button',{ name:'More task actions' }).click();
  await page.getByRole('button',{name:'Add step rule'}).click();
  const step = page.locator('.workflow-step');
  const act = (name: string) => step.getByRole('button',{name,exact:true}).click();
  await step.getByLabel('Applies when').fill('Testing is requested');
  await step.getByRole('checkbox').check();
  await act('Save step');
  await step.getByText(/Testing is requested/).waitFor();
  await page.getByRole('button',{ name:'More task actions' }).click();
  await page.getByRole('button',{ name:'Make repeatable' }).click();
  await dialog.getByText('Ask for inputs at each run').click();
  await dialog.getByLabel('Target machine').check();
  await button('Preview workflow').click();
  await nodes.locator('.workflow-condition').waitFor();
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
  assert.equal(await step.getByRole('button',{name:'Edit workflow step'}).count(),0);
  async function decide(name: string, reason: string) {
    await act(name);
    await step.getByLabel('Reason').fill(reason);
    await act('Preview decision');
    await step.locator("p").filter({hasText:reason}).waitFor();
    await act('Confirm decision');
  }
  await decide('Applies','Operator requested testing');
  await page.locator('.workflow-step[data-status=waiting]').waitFor();
  await decide('Decline and wait','Hold for the lab');
  await step.getByText('Approval declined · Waiting').waitFor();
  assert.ok(await step.evaluate(el => el.scrollWidth <= el.clientWidth));
  await decide('Skip step','No longer needed');
  await page.locator('.workflow-step[data-status=skipped]').waitFor();
  await page.locator('.card.state-skipped').first().waitFor({state:'attached'});
  await page.keyboard.press('Escape');
  await page.locator('.item-sheet').waitFor({state:'hidden'});
  await more.waitFor();
  await open();
  await keyboard.click();
  await dialog.getByText('Runs · 1').waitFor();
  await button('Preview update from run').click();
  await button('Save workflow').waitFor();
  await dialog.locator('summary').filter({hasText:'Previous version'}).click();
  await graph.nth(1).waitFor();
  assert.equal(await graph.count(), 2);
  assert.equal(await nodes.locator('.workflow-approval').count(), 2);
  await button('Cancel').click();
  const runRow = dialog.locator('.workflow-row').filter({hasText:'mini-m4'});
  await runRow.click();
  await page.locator('.item-sheet').waitFor();
  assert.equal(store.view('canvas')!.entries.length, before + 1);
  await page.keyboard.press('Escape');
  await page.locator('.item-sheet').waitFor({state:'hidden'});
  await page.goto(url + '/#child');
  await page.waitForFunction(() => document.querySelector('header')?.textContent?.includes('Child'));
  await open();
  await dialog.getByText('Inherited', {exact:true}).waitFor();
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
  await page.getByRole('button', {name:'Preferences & guidance', exact:true}).click();
  await preferences.waitFor();
  assert.equal(await button('Workflows').count(), 0);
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
  await button('Close preferences').click();
  await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  server.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
