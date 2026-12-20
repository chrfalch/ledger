// Run after building the canvas. All requests are intercepted, with no live workspace.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { PlanningStore } from '../core/planning.js';
import { applyFixtureCommand } from '../server/commands.js';

const store = PlanningStore.memory();
store.apply({ action: 'create-space', operation: 'space', spaceId: 's', title: 'Space' });
for (const kind of ['idea', 'task'] as const) {
  store.createAndPlace({ action: 'create', operation: kind, id: kind, kind, title: kind }, 's', 'place-' + kind);
}
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.route('**/*', route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === '/api/spaces') return route.fulfill({ json: store.listSpaces() });
    if (path === '/api/spaces/s') return route.fulfill({ json: store.view('s') });
    if (path.endsWith('/execution')) return route.fulfill({ json: null });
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
  for (const id of ['idea', 'task']) {
    await page.setViewportSize({width:id === 'task' ? 390 : 1280,height:800});
    await page.goto('https://fixture.invalid/?' + id + '#s?task=' + id);
    const definition = page.locator('.description-definition');
    const edit = page.locator('.description-edit');
    const save = edit.getByRole('button', { name: 'Save', exact:true });
    const button = (name:string) => page.getByRole('button',{name,exact:true});
    const field = (name:string) => edit.getByRole('textbox', { name, exact:true });
    await definition.waitFor();
    assert.equal(await definition.locator('input,textarea').count(),0);
    const add = definition.getByRole('combobox', { name:'Add field' });
    assert.equal(await definition.getByRole('button').count(), 0);
    await add.selectOption('goal');
    await field('Goal').fill('throwaway');
    await field('Goal').press('Escape');
    await add.selectOption('context');
    await field('Context').fill('draft\nnotes');
    store.apply({ action: 'set-description', id, revision: 1, operation: 'external-' + id,
      description: { context: 'concurrent edit', goal: 'Keep me', acceptanceCriteria: '', links: [] } });
    await save.click();
    await edit.getByText('concurrent edit').waitFor();
    assert.equal(await field('Context').inputValue(), 'draft\nnotes');
    assert.equal(await save.isDisabled(), true);
    await button('Keep draft').click();
    await field('Context').press('Control+Enter');
    await edit.waitFor({state:'detached'});
    assert.equal(store.get(id)?.description?.context, 'draft\nnotes');
    assert.equal(store.get(id)?.description?.goal, 'Keep me');
    assert.deepEqual(await add.locator('option').allTextContents(), ['＋ Add field','Acceptance criteria','Link']);
    const box = definition.locator('.description-box').filter({ hasText:'Keep me' });
    assert.equal(await box.evaluate(node => getComputedStyle(node).borderTopWidth), '1px');
    await box.getByText('Keep me').selectText();
    await box.evaluate(node => (node as HTMLElement).click());
    assert.equal(await edit.count(), 0);
    await page.evaluate(() => window.getSelection()?.removeAllRanges());
    await box.click();
    assert.equal(await field('Goal').inputValue(), 'Keep me');
    await field('Goal').press('Escape');
    await button('Edit context').press('Enter');
    assert.equal(await field('Context').inputValue(), 'draft\nnotes');
    await field('Context').press('Escape');
    await add.selectOption('links');
    await field('Link').fill('javascript:alert(1)');
    assert.equal(await save.isDisabled(), true);
    await field('Link').fill('https://example.org');
    await field('Link').press('Enter');
    await button('Edit link https://example.org').click();
    await edit.getByRole('button',{name:'Remove',exact:true}).click();
    await button('Save removal').click();
    await edit.waitFor({state:'detached'});
    assert.deepEqual(store.get(id)?.description?.links,[]);
    await page.reload();
    await definition.getByText('draft notes').waitFor();
    const run = page.locator('details[data-details="run"]');
    assert.equal(await run.evaluate(details => details.hasAttribute('open')),false);
    await run.locator(':scope > summary').click();
    await button('Add repository').click();
    await edit.locator('input').fill('org/repo');
    await save.click();
    await button('Add branch').click();
    await field('Branch').fill('feature/login');
    await save.click();
    await edit.waitFor({state:'detached'});
    assert.equal(store.get(id)?.description?.branch,'feature/login');
    const pr='https://github.com/org/repo/pull/3';
    store.apply({action:'set-description',id,revision:store.get(id)!.revision,operation:'reference-' + id,
      description:{...store.get(id)!.description!,pullRequest:pr,links:[pr]}});
    await page.reload();
    const pulls=page.locator('.description-pulls');
    await pulls.getByRole('link', {name:'org/repo#3'}).waitFor();
    await button('Edit pr reference ' + pr).click();
    await field('PR reference').fill('invalid');
    assert.equal(await save.isDisabled(),true);
    await field('PR reference').fill('https://github.com/org/repo/pull/4');
    await save.click();
    await pulls.getByRole('link', {name:'org/repo#4'}).waitFor();
    assert.deepEqual(store.get(id)?.description?.links,[]);
    assert.equal(store.get(id)?.description?.branch,'feature/login');
  }
} finally {
  await browser.close();
  store.close();
}
