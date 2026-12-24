// Run against a canvas build. This only opens an in-memory fixture.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { PlanningStore } from '../core/planning.js';
import { startFixtureServer } from '../server/server.js';

const store = PlanningStore.memory();
const spaceId = 'demo';
store.apply({ action: 'create-space', operation: 's', spaceId, title: 'Card alignment' });
for (const [id, title] of Object.entries({ short: 'Prebuild packages', long: 'Resolve duplicate package manager warnings' })) {
  store.createAndPlace({ action: 'create', operation: id, id, kind: 'task', title }, spaceId, 'place-' + id);
  store.report({ spaceId, itemId: id, revision: 0, stage: 'Working', agent: 'Ledger',
    note: 'Check native dependency resolution for both debug and release builds on two devices.' });
}
const repo = 'example/long-repository-name-for-phone-layout-checks';
store.apply({ action:'set-description', operation:'goal', id:'short', revision:1,
  description:{ goal:'When a JavaScript background task behind an app intent fails, Siri needs readable text. '.repeat(3),
    repository:repo, context:'', acceptanceCriteria:'', links:[] } });
store.report({ spaceId, itemId:'short', revision:1, stage:'Waiting', agent:'Claude',
  note:'#55700 · Waiting to be marked ready for review' });
const { server, url } = await startFixtureServer(store, process.argv[2] ?? 'v2/canvas/dist', 0);
const browser = await chromium.launch();
try {
  for (const width of [1280, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 850 }, reducedMotion: 'reduce' });
    page.setDefaultTimeout(5000);
    await page.goto(url + '/#demo');
    await page.locator(width === 390 ? '.phone-bar' : '.canvas-number[data-number]').waitFor();
    const card = page.locator('#card-long');
    await card.waitFor();
    const metrics = (id: string) => page.locator('#card-' + id).evaluate(button => {
      const offsets = ['.report', 'strong', '.flow-summary'].map(selector =>
        button.querySelector<HTMLElement>(selector)!.offsetTop);
      return [...offsets, (button as HTMLElement).offsetHeight];
    });
    const fits = await page.locator('#card-short .flow-summary').evaluate(summary => {
      const reason = summary.querySelector<HTMLElement>('.card-reason')!;
      const button = summary.parentElement!;
      const style = getComputedStyle(button);
      const available = button.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      return summary.clientWidth <= available + 1 && summary.scrollWidth <= available + 1 &&
        summary.clientHeight <= 3 * 16 && reason.getClientRects().length === 2;
    });
    assert.ok(fits, 'the waiting reason and description should fit inside the card padding');
    const repository = page.locator('#card-short strong + .card-repository');
    assert.equal(await repository.getAttribute('title'), repo);
    assert.ok(await repository.locator('span').evaluate(el => el.scrollWidth > el.clientWidth));
    assert.equal(await card.locator('.card-repository').count(), 0);
    const before = await metrics('long');
    assert.equal((await metrics('short'))[3] - before[3], 22);
    await card.hover();
    assert.deepEqual(await metrics('long'), before, 'pointer entry must not move text');
    assert.deepEqual((await metrics('short')).slice(0, 2), before.slice(0, 2), 'align short and wrapped titles');
    await card.click();
    await page.locator('[data-agent-selected] #card-long').waitFor();
    assert.deepEqual(await metrics('long'), before, 'opening the details sheet must preserve alignment');
    const pane = page.locator('dialog.details-sheet');
    await pane.waitFor();
    const board = page.locator('.board');
    if (width === 390) {
      assert.ok(await pane.evaluate(el => el.matches(':modal')));
      assert.equal((await pane.boundingBox())!.width, width);
    } else {
      const edge = (await board.boundingBox())!.width;
      const box = (await pane.boundingBox())!;
      assert.ok(!await pane.evaluate(el => el.matches(':modal')));
      assert.ok(Math.abs(edge - box.x) < 1 && edge > width / 2);
      assert.ok(Math.abs(box.x + box.width - width) < 1 && box.y === 48);
      assert.ok(await pane.locator('.sheet-body').evaluate(el => el.scrollWidth <= el.clientWidth));
      await page.keyboard.press('Control+k');
      await page.locator('dialog.task-search:modal').waitFor();
      await page.keyboard.press('Escape');
      await page.locator('dialog.task-search').waitFor({ state: 'detached' });
      await pane.waitFor();
      const short = page.locator('#card-short');
      await short.click();
      await pane.getByRole('heading', { name: 'Prebuild packages' }).waitFor();
      await pane.getByRole('heading', { name: 'Prebuild packages' }).click();
      const input = pane.getByRole('textbox', { name: 'Title', exact: true });
      await input.fill('Draft title');
      await page.setViewportSize({width: 900, height: 850});
      await page.locator('dialog.details-sheet:modal').waitFor();
      assert.equal(await input.inputValue(), 'Draft title');
      await page.setViewportSize({width, height: 850});
      await page.locator('dialog.details-sheet:not(:modal)').waitFor();
      assert.equal(await input.inputValue(), 'Draft title');
      // Another task opens without a question, since the text is saved on the way.
      let prompted = false;
      page.on('dialog', async dialog => { prompted = true; await dialog.dismiss(); });
      await card.click();
      await pane.getByRole('heading', { name: 'Resolve duplicate package manager warnings' }).waitFor();
      await short.getByText('Draft title').waitFor();
      assert.equal(store.get('short')!.title, 'Draft title');
      assert.ok(!prompted);
      store.apply({ action: 'rename', operation: 'name-again', id: 'short', revision: store.get('short')!.revision, title: 'Prebuild packages' });
      await short.getByText('Prebuild packages').waitFor();
    }
    await page.keyboard.press('Escape');
    await pane.waitFor({ state: 'detached' });
    assert.equal((await board.boundingBox())!.width, width);
    if (width === 1280) {
      // Move the task under the future pane and verify opening it reveals the card.
      const rect = (await card.boundingBox())!;
      await page.mouse.move(30, 150);
      await page.mouse.wheel(rect.x - 850, 0);
      await page.waitForFunction(() => document.querySelector('#card-long')!.getBoundingClientRect().left > 840);
      await card.click();
      await pane.waitFor();
      await page.waitForFunction(() => document.querySelector('#card-long')!.getBoundingClientRect().right
        <= document.querySelector('.board')!.getBoundingClientRect().right);
      await page.keyboard.press('Escape');
      await pane.waitFor({ state: 'detached' });
      await page.waitForFunction(() => document.querySelector('#card-long')!.getBoundingClientRect().left > 840);
    }
    await page.close();
  }
} finally {
  await browser.close();
  server.close();
  store.close();
}
