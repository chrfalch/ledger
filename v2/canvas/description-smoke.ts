// Run after building the canvas. All requests are intercepted, with no live workspace.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { PlanningStore } from '../core/planning.js';
import { applyFixtureCommand } from '../server/commands.js';
import { add } from './smoke-add.js';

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
    const definition = page.locator('.definition');
    const edit = page.locator('.description-edit');
    const save = edit.getByRole('button', { name: 'Save', exact:true });
    const button = (name:string) => page.getByRole('button',{name,exact:true});
    const field = (name:string) => page.getByRole('textbox', { name, exact:true });
    const saved = page.locator('.save-status .saved');
    const empty = () => page.locator('.definition .field-add, .description-links button').allTextContents();
    await definition.waitFor();
    assert.equal(await definition.locator('input:not([type=file]),textarea').count(),0);
    assert.deepEqual(await empty(), ['Add goal','Add done when','Add context']);
    // Text typed and removed again saves nothing.
    await button('Add goal').click();
    await field('Goal').fill('throwaway');
    await field('Goal').fill('');
    await field('Goal').press('Escape');
    await button('Add goal').and(page.locator(':focus')).waitFor();
    assert.equal(store.get(id)?.revision, 1);
    await button('Add context').click();
    await field('Context').fill('draft\nnotes');
    store.apply({ action: 'set-description', id, revision: 1, operation: 'external-' + id,
      description: { context: 'concurrent edit', goal: 'Keep me', acceptanceCriteria: '', links: [] } });
    await field('Context').press('Control+Enter');
    const conflict = page.locator('.field-conflict');
    await conflict.getByText('concurrent edit').waitFor();
    assert.equal(await field('Context').inputValue(), 'draft\nnotes');
    assert.equal(store.get(id)?.description?.context, 'concurrent edit');
    await conflict.getByRole('button', { name:'Keep mine' }).click();
    await saved.waitFor();
    assert.equal(store.get(id)?.description?.context, 'draft\nnotes');
    assert.equal(store.get(id)?.description?.goal, 'Keep me');
    if (await field('Context').count()) await field('Context').press('Escape');
    assert.deepEqual(await empty(), ['Add done when']);
    const box = definition.locator('.field[data-field=goal]');
    await box.getByText('Keep me').selectText();
    await box.evaluate(node => (node as HTMLElement).click());
    assert.equal(await definition.locator('.field-box').count(), 0);
    await page.evaluate(() => window.getSelection()?.removeAllRanges());
    await box.getByText('Keep me').click();
    assert.equal(await field('Goal').inputValue(), 'Keep me');
    await field('Goal').press('Escape');
    await button('Edit context').press('Enter');
    assert.equal(await field('Context').inputValue(), 'draft\nnotes');
    await field('Context').press('Escape');
    // Looking at a field without changing it saves nothing.
    assert.equal(store.get(id)?.revision, 3);
    await add(page, 'https://example.com', 'Add as a link');
    await button('Edit link https://example.com').click();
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
    const place = page.locator('.settings-card');
    await place.getByRole('button', { name: /Change the repository/ }).click();
    await page.getByRole('combobox', { name: 'Search · Repository' }).fill('org/repo');
    await page.getByRole('option', { name: /^org\/repo/ }).click();
    await place.getByRole('link', { name: 'Open on GitHub' }).waitFor();
    await place.getByRole('button', { name: /Change the branch/ }).click();
    await field('Branch').fill('feature/login');
    await field('Branch').press('Enter');
    await place.locator('[data-setting=branch]').getByText('feature/login').waitFor();
    assert.equal(store.get(id)?.description?.repository,'org/repo');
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
