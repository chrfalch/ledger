// After build:v2. Intercept all requests, including writes, in a disposable board.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { PlanningStore } from '../core/planning.js';
import { applyFixtureCommand } from '../server/commands.js';
import { add } from './smoke-add.js';

const store = PlanningStore.memory();
const spaceId = 'sample';
store.apply({ action: 'create-space', operation: 'space', spaceId, title: 'Sample' });
for (const id of ['plan','prepare','publish','package']) {
  store.createAndPlace({ action: 'create', operation: 'create-' + id, kind: 'task', id,
    title: id === 'package' ? 'prepare' : id }, spaceId, 'place-' + id);
}
store.apply({ action: 'add-dependency', operation: 'dep', taskId: 'publish', dependsOn: 'plan', revision: 0 });
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 360, height: 720 }, hasTouch: true });

  page.setDefaultTimeout(5000);
  await page.route('**/*', route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === '/api/spaces/sample/items/plan/coordinator') return route.fulfill({ json: {
      owner: 'Orchestrator', generation: 2, observedAt: 1, deadline: null, mandate: { used: 7, limit: 10 },
      workers: { running: 2, uncertain: 1, reported: 0 }, hold: null, lastStop: null,
    } });
    if (path === '/api/spaces') return route.fulfill({ json: store.listSpaces() });
    if (path === '/api/spaces/sample') return route.fulfill({ json: store.view(spaceId) });
    if (path === '/api/commands') {
      try {
        return route.fulfill({ json: applyFixtureCommand(store, request.postDataJSON()) });
      } catch (error) {
        return route.fulfill({ status: 409, json: { error: (error as Error).message } });
      }
    }
    if (path === '/' || path.startsWith('/assets/')) {
      return route.fulfill({ path: (process.env.CANVAS_DIST ?? 'v2/canvas/dist') + (path === '/' ? '/index.html' : path) });
    }
    return route.abort();
  });
  await page.goto('https://fixture.invalid/#sample?task=plan');

  const section = page.locator('.task-relations');
  const button = (name: string) => section.getByRole('button', { name, exact: true });
  const title = section.getByLabel('Subtask title');
  const search = page.getByRole('combobox', { name: 'Add to this task' });
  const options = page.getByRole('listbox', { name: 'What to add' }).getByRole('option');
  const trigger = page.locator('.add-open');
  const rows = () => store.view(spaceId)!.entries.find(e => e.item.id === 'plan')!.rows ?? [];
  await section.getByText('Then starts', { exact: true }).waitFor();
  await section.getByRole('button', { name: /^publish/ }).waitFor();
  assert.equal(await page.getByText(/7 of 10 starts used/).count(), 0);
  await page.locator('summary').filter({ hasText: 'Run & details' }).click();
  await page.getByText(/7 of 10 starts used/).waitFor();
  await trigger.click();
  await search.fill('does-not-exist');
  assert.deepEqual(await options.locator('strong').allTextContents(), ['Add subtask “does-not-exist”']);
  await search.fill('prepare');
  // Two tasks share a name. Their IDs tell them apart.
  assert.deepEqual(await options.filter({ hasText: 'Start after “prepare”' }).locator('small').allTextContents().then(ids => ids.sort()), ['package · Planned', 'prepare · Planned']);
  await search.press('ArrowDown');
  assert.equal(await search.getAttribute('aria-activedescendant'), await options.nth(1).getAttribute('id'));
  await search.press('Escape');
  await search.waitFor({ state: 'detached' });
  await trigger.and(page.locator(':focus')).waitFor();
  await trigger.click();
  await search.fill('package');
  await search.press('Enter');
  const remove = button('Remove prerequisite prepare (package)');
  const progress = page.locator('.lead-box');
  await progress.getByText(/^This task can start when “prepare” is done\. That task has not started\.$/).waitFor();
  await remove.click();
  await progress.getByText(/can start when/).waitFor({ state: 'detached' });
  await button('Undo').click();
  await remove.waitFor();
  assert.deepEqual(store.getDependency('plan','package'), { taskId: 'plan', dependsOn: 'package', revision: 3 });

  await add(page, 'Write the tests', 'Add subtask');
  await button('Edit subtask Write the tests').click();
  await title.fill('Write tests');
  page.once('dialog', dialog => void dialog.dismiss());
  await section.getByRole('button', { name: /^publish/ }).click();
  assert.equal(await title.inputValue(), 'Write tests');
  await section.getByLabel('Subtask link').fill('https://example.invalid/docs');
  await button('Save').click();
  await section.getByRole('checkbox', { name: 'Write tests' }).click();
  await button('Edit subtask Write tests').click();
  assert.equal(rows()[0].completed, true);
  assert.equal(rows()[0].link, 'https://example.invalid/docs');
  await title.fill('My revision');
  store.apply({ action:'edit-row', parentId:'plan', rowId:rows()[0].rowId, revision:rows()[0].revision,
    title:'Other revision', operation:'external' });
  await button('Save').click();
  await section.getByRole('alert').waitFor();
  assert.equal(await title.inputValue(),'My revision');
  assert.equal(rows()[0].title,'Other revision');
  await title.press('Escape');
  await button('Edit subtask Other revision').click();
  await title.fill('Revised');
  await button('Save').click();
  await button('Edit subtask Revised').click();
  await button('Delete').click();
  await button('Confirm delete').click();
  await title.waitFor({ state: 'hidden' });
  assert.deepEqual(rows(), []);

  await add(page, 'Child', 'Add subtask');
  await button('Edit subtask Child').click();
  await button('Promote Child to child task').click();
  const child = section.getByRole('button', { name: /^Child/ });
  await child.waitFor();
  assert.ok(rows()[0].promoted);
  assert.equal(await section.getByRole('checkbox').count(), 0);
  assert.deepEqual(await section.evaluateAll(all => all.map(el => el.scrollWidth <= el.clientWidth)), [true, true]);
  await child.click();
  await page.waitForURL(url => url.hash.endsWith('?task=' + rows()[0].childId));
  const back = page.getByRole('button', {name:/^Back to /});
  await back.click();
  await page.waitForURL(url => url.hash.endsWith('?task=plan'));
  await child.waitFor();
  assert.equal(await back.count(), 0);
} finally {
  await browser.close();
  store.close();
}
