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
    await page.goto('https://fixture.invalid/?' + id + '#s?task=' + id);
    const context = page.getByRole('textbox', { name: 'Context', exact: true });
    const save = page.getByRole('button', { name: 'Save description' });
    await page.getByRole('button', { name: 'About Context' }).focus();
    await page.getByRole('tooltip').filter({ hasText: 'Explain why this work matters' }).waitFor();
    await context.fill('draft\nnotes');
    await page.getByLabel('Links (one per line)', { exact: true }).fill('javascript:alert(1)');
    assert.equal(await save.isDisabled(), true);
    await page.getByLabel('Links (one per line)', { exact: true }).fill('https://example.org');
    await page.getByLabel('Repository', { exact: true }).fill('org/repo');
    await page.getByLabel('Branch', { exact: true }).fill('feature/login');
    const pullRequest = page.getByLabel('Pull request', { exact: true });
    await pullRequest.fill('org/repo#3');
    assert.equal(await save.isDisabled(), true);
    await pullRequest.fill('https://github.com/org/repo/pull/3');
    store.apply({ action: 'set-description', id, revision: 1, operation: 'external-' + id,
      description: { context: 'concurrent edit', goal: '', acceptanceCriteria: '', links: [] } });
    await save.click();
    await page.locator('dialog').getByText(/concurrent edit/).waitFor();
    assert.equal(await context.inputValue(), 'draft\nnotes');
    assert.equal(await save.isDisabled(), true);
    await page.getByRole('button', { name: 'Keep draft for revision 2' }).click();
    await save.click();
    await page.getByText('Shared across spaces · revision 3', { exact: true }).first().waitFor();
    assert.equal(store.get(id)?.description?.context, 'draft\nnotes');
    await page.reload();
    await page.getByRole('link', { name: 'org/repo#3' }).waitFor();
    assert.equal(await page.getByLabel('Branch', { exact: true }).inputValue(), 'feature/login');
    assert.equal(await context.inputValue(), 'draft\nnotes');
  }
} finally {
  await browser.close();
  store.close();
}
