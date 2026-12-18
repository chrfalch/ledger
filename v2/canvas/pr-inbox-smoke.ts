// Run against a built canvas. Every request is intercepted.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { PlanningStore } from '../core/planning.js';

const store = PlanningStore.memory();
store.apply({ action: 'create-space', operation: 'space', spaceId: 's', title: 'Space' });
store.createAndPlace({ action: 'create', operation: 'task', id: 'task', kind: 'task', title: 'Linked task' }, 's', 'place');
const update = {
  cursor: 7, url: 'https://github.com/org/repo/pull/8', kind: 'observe', at: Date.now(),
  state: 'open', head: 'abc1234567', checks: 'SUCCESS', tasks: ['task', 'remote'],
};
const gap = { ...update, cursor: 9, kind: 'gap', url: 'javascript:alert(1)', tasks: [] };
const reads: string[] = [];
const writes: unknown[] = [];
let fail = true;
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  await page.clock.install();
  page.setDefaultTimeout(5000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => {
    const request = route.request();
    const { pathname, search } = new URL(request.url());
    if (pathname === '/api/spaces') return route.fulfill({ json: store.listSpaces() });
    if (pathname === '/api/spaces/s') return route.fulfill({ json: store.view('s') });
    if (pathname === '/api/work-inbox') return route.fulfill({ json: {
      unread: 0, questions: 1, total: 1, cursor: 1, items: [
        { cursor: 1, kind: 'question', task: 'task', space: 's', seen: 1, message: 'Which branch?' },
      ],
    } });
    if (pathname === '/api/pr-inbox') {
      reads.push(request.method() + search);
      if (writes.length) return route.fulfill({ json: { unread: 0, cursor: 0, items: [] } });
      const more = search === '?after=7';
      return route.fulfill({ json: { unread: 2, cursor: more ? 9 : 7, items: [more ? gap : update] } });
    }
    if (pathname === '/api/pr-inbox/read') {
      writes.push([request.method(), request.headers()['content-type'], request.headers()['x-ledger-fixture'], request.postDataJSON()]);
      if (fail) return route.fulfill({ status: 503 });
      return route.fulfill({ json: { read: true, cursor: 9 } });
    }
    if (pathname.endsWith('/history')) return route.fulfill({ json: [] });
    if (pathname.startsWith('/api/')) return route.fulfill({ json: null });
    if (pathname === '/' || pathname.startsWith('/assets/')) {
      return route.fulfill({ path: (process.env.CANVAS_DIST ?? 'v2/canvas/dist') + (pathname === '/' ? '/index.html' : pathname) });
    }
    return route.abort();
  });

  await page.goto('https://fixture.invalid/#s');
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const inbox = page.getByRole('dialog', { name: 'Inbox' });
  await button('Space: Space').waitFor();
  await button('More options').click();
  assert.deepEqual(reads, []);
  await button('Inbox').press('Enter');
  await inbox.getByText('2 unread').waitFor();
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'More options');
  await button('More options').click();
  await button('Inbox').click();
  await button('Load more').click();
  await inbox.getByText(/Observation gap/).waitFor();
  await page.setViewportSize({ width: 360, height: 650 });
  await page.locator('dialog.pr-inbox[open]').waitFor();
  await page.clock.fastForward(60000);
  assert.deepEqual(reads, ['GET?after=0', 'GET?after=0', 'GET?after=7']);
  assert.deepEqual(writes, []);
  assert.equal(await inbox.getByRole('link', { name: 'org/repo#8' }).getAttribute('href'), update.url);
  assert.equal(await inbox.getByRole('button', { name: 'remote' }).count(), 0);
  assert.equal(await inbox.getByText(/Recorded/).count(), 2);
  assert.equal(await inbox.evaluate(el => el.scrollWidth <= el.clientWidth), true);
  const mark = inbox.getByRole('button', { name: 'Mark read' }).last();
  await mark.click();
  await inbox.getByRole('alert').waitFor();
  fail = false;
  await mark.click();
  await inbox.getByText('1 unread').waitFor();
  assert.deepEqual(writes, Array(2).fill(['POST', 'application/json', '1', { cursor: 9 }]));
  await inbox.getByRole('button', { name: 'Linked task' }).click();
  await page.waitForURL('**/#s?task=task');
  await page.goto('https://fixture.invalid/?empty#s');
  await button('Space: Space').waitFor();
  await button('More options').click();
  await button('Inbox').click();
  await inbox.getByText('No unread PR updates.').waitFor();
  await inbox.getByText('Which branch?').waitFor();
  await inbox.getByRole('link', { name: 's / task' }).click();
  await page.waitForURL('**#s?task=task');
  await inbox.waitFor({ state: 'hidden' });
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
