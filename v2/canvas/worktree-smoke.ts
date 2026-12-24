// Run after building the canvas. All requests are intercepted, with no live workspace.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { PlanningStore } from '../core/planning.js';

const store = PlanningStore.memory();
store.apply({ action: 'create-space', operation: 'space', spaceId: 's', title: 'Space' });
for (const [id, kind] of [['idea', 'idea'], ['task', 'task'], ['other', 'task']] as const) {
  store.createAndPlace({ action: 'create', operation: id, id, kind, title: id }, 's', 'place-' + id);
}

type WorktreeResponse =
  | { type: 'json'; value: unknown }
  | { type: 'status'; status: number; body?: unknown }
  | { type: 'abort' };

let worktreeResponse: WorktreeResponse = { type: 'json', value: null };
const worktreeRequests: string[] = [];
const executionRequests: string[] = [];

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  await page.clock.install();
  page.setDefaultTimeout(5000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));

  await page.route('**/*', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/spaces') return route.fulfill({ json: store.listSpaces() });
    if (path === '/api/spaces/s') return route.fulfill({ json: store.view('s') });
    if (path.endsWith('/execution')) { executionRequests.push(path); return route.fulfill({ json: null }); }
    if (path.endsWith('/usage')) return route.fulfill({ json: null });
    if (path.endsWith('/history')) return route.fulfill({ json: [] });
    if (path.endsWith('/worktree')) {
      worktreeRequests.push(path);
      if (worktreeResponse.type === 'abort') return route.abort();
      if (worktreeResponse.type === 'status') {
        return route.fulfill({ status: worktreeResponse.status, json: worktreeResponse.body ?? { error: 'Unavailable' } });
      }
      return route.fulfill({ json: worktreeResponse.value });
    }
    if (path === '/' || path.startsWith('/assets/')) {
      return route.fulfill({ path: (process.env.CANVAS_DIST ?? 'v2/canvas/dist') + (path === '/' ? '/index.html' : path) });
    }
    return route.abort();
  });

  // Ideas never request or display worktree status.
  await page.goto('https://fixture.invalid/?idea#s?task=idea');
  await page.getByRole('dialog').waitFor();
  const run = page.locator('[data-details="run"]');
  const activity = page.locator('[data-details="activity"]');
  assert.equal(await run.evaluate(el => (el as HTMLDetailsElement).open), false);
  assert.equal(await activity.evaluate(el => (el as HTMLDetailsElement).open), false);
  await run.locator('> summary').click();
  await run.getByText('Item ID').waitFor();
  assert.equal(await run.locator('.task-placement, .usage').count(), 0);
  await activity.locator('> summary').click();
  assert.equal(await activity.locator('[data-view="execution"], [data-view="updates"]').count(), 0);
  await page.clock.fastForward(3000);
  assert.deepEqual(worktreeRequests, []);
  assert.deepEqual(executionRequests, []);
  assert.equal(await page.getByRole('region', { name: 'Worktree' }).count(), 0);
  assert.equal(await page.locator('.worktree-unavailable').count(), 0);

  // Task with null worktree hides the section completely.
  await page.goto('https://fixture.invalid/?task#s?task=task');
  await page.getByRole('dialog').waitFor();
  await page.waitForFunction(() => document.querySelector('dialog') !== null);
  // Nothing polls while both disclosures are closed.
  await page.clock.fastForward(3000);
  assert.deepEqual(worktreeRequests, []);
  assert.deepEqual(executionRequests, []);
  await run.locator('> summary').click();
  await page.clock.fastForward(2500);
  assert.ok(worktreeRequests.some(req => req === '/api/spaces/s/items/task/worktree'));
  const region = page.getByRole('region', { name: 'Worktree' });
  assert.equal(await region.count(), 0);
  assert.equal(await page.locator('.worktree-unavailable').count(), 0);

  // Polling while open picks up a clean worktree and renders all fields read-only.
  const fullSha = '0123456789abcdef0123456789abcdef01234567';
  const worktreePath = '/Users/agent/work/ledger/.ledger-worktrees/task';
  const observedAt = Date.UTC(2025, 0, 1, 12, 0, 0);
  worktreeResponse = {
    type: 'json',
    value: {
      machine: 'mini-1',
      owner: 'worker-a',
      path: worktreePath,
      branch: 'ledger/task',
      sha: fullSha,
      dirty: false,
      bytes: 1572864,
      observedAt,
    },
  };
  await page.clock.fastForward(2500);
  await region.waitFor();
  assert.equal(await region.locator('button:not(.ago), input, select, textarea').count(), 0);
  await region.getByText('Clean', { exact: true }).waitFor();
  await region.getByText('mini-1', { exact: true }).waitFor();
  await region.getByText('worker-a', { exact: true }).waitFor();
  await region.getByText('ledger/task', { exact: true }).waitFor();
  await region.getByText('01234567', { exact: true }).waitFor();
  assert.equal(await region.locator(`code[title="${fullSha}"]`).count(), 1);
  await region.getByText(worktreePath, { exact: true }).waitFor();
  await region.getByText('1.5 MiB', { exact: true }).waitFor();
  assert.equal(await region.locator('time').getAttribute('datetime'), new Date(observedAt).toISOString());

  // Light and dark themes fit within the sheet with no horizontal overflow.
  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate(t => { document.documentElement.dataset.theme = t; }, theme);
    assert.ok(await page.locator('.sheet').evaluate(el => el.scrollWidth <= el.clientWidth), `${theme}: sheet overflow`);
  }
  await page.evaluate(() => { delete document.documentElement.dataset.theme; });

  // Live poll update transitions to dirty state with new sha and byte count.
  worktreeResponse = {
    type: 'json',
    value: {
      machine: 'mini-1',
      owner: 'worker-a',
      path: worktreePath,
      branch: 'ledger/task',
      sha: 'fedcba9876543210fedcba9876543210fedcba98',
      dirty: true,
      bytes: 512,
      observedAt: observedAt + 60_000,
    },
  };
  await page.clock.fastForward(2500);
  await region.getByText('Dirty', { exact: true }).waitFor();
  await region.getByText('fedcba98', { exact: true }).waitFor();
  await region.getByText('512 B', { exact: true }).waitFor();

  // Transient server error, network abort, and malformed payload are handled safely.
  worktreeResponse = { type: 'status', status: 503 };
  await page.clock.fastForward(2500);
  await region.getByText(/retrying/i).waitFor();
  await region.getByText('Dirty', { exact: true }).waitFor();

  worktreeResponse = { type: 'abort' };
  await page.clock.fastForward(2500);
  await region.getByText(/retrying/i).waitFor();

  worktreeResponse = { type: 'json', value: { broken: true } };
  await page.clock.fastForward(2500);
  await region.getByText(/retrying/i).waitFor();

  // Collapsing Run & details stops the poll. Reopening resumes it.
  await run.locator('> summary').click();
  await region.waitFor({ state: 'detached' });
  const countCollapsed = worktreeRequests.length;
  await page.clock.fastForward(6000);
  assert.equal(worktreeRequests.length, countCollapsed);
  worktreeResponse = { type: 'json', value: { machine: 'mini-1', owner: 'worker-a', path: worktreePath,
    branch: 'ledger/task', sha: fullSha, dirty: false, bytes: 1, observedAt } };
  await run.locator('> summary').click();
  await region.getByText('Clean', { exact: true }).waitFor();

  // Execution polls only while its activity view is showing.
  await activity.locator('> summary').click();
  await activity.locator('button[data-view="execution"]').click();
  await activity.getByText('No run recorded yet.').waitFor();
  const first = executionRequests.length;
  await page.clock.fastForward(2500);
  for (let i = 0; i < 50 && executionRequests.length === first; i++) await new Promise(resolve => setTimeout(resolve, 20));
  const polled = executionRequests.length;
  assert.ok(polled > first, String(polled));
  await activity.locator('button[data-view="reports"]').click();
  await activity.getByText('No progress reports yet.').waitFor();
  await page.clock.fastForward(6000);
  assert.equal(executionRequests.length, polled);
  await activity.locator('button[data-view="execution"]').click();
  await activity.getByText('No run recorded yet.').waitFor();
  await activity.locator('> summary').click();
  const collapsed = executionRequests.length;
  await page.clock.fastForward(6000);
  assert.equal(executionRequests.length, collapsed);

  // Returning null hides the section again.
  worktreeResponse = { type: 'json', value: null };
  await page.clock.fastForward(2500);
  await region.waitFor({ state: 'detached' });
  assert.equal(await page.locator('.worktree-unavailable').count(), 0);

  // Closing the sheet stops polling.
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'detached' });
  const countAfterClose = worktreeRequests.length;
  await page.clock.fastForward(6000);
  assert.equal(worktreeRequests.length, countAfterClose);

  // Opening a task while endpoint fails shows safe unavailable status and recovers on retry.
  worktreeResponse = { type: 'status', status: 503 };
  await page.goto('https://fixture.invalid/?other#s?task=other');
  await page.getByRole('dialog').waitFor();
  await run.locator('> summary').click();
  await page.locator('.worktree-unavailable').waitFor();
  worktreeResponse = {
    type: 'json',
    value: {
      machine: 'mini-2',
      owner: 'worker-b',
      path: '/tmp/wt/other',
      branch: 'ledger/other',
      sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      dirty: false,
      bytes: 0,
      observedAt,
    },
  };
  await page.clock.fastForward(2500);
  await region.getByText('mini-2', { exact: true }).waitFor();
  await region.getByText('0 B', { exact: true }).waitFor();
  assert.equal(await page.locator('.worktree-unavailable').count(), 0);

  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  store.close();
}
