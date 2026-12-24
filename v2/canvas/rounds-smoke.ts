// Run after build:v2. Synthetic rounds, paged history and review grouping.
// Every request is answered in memory. Set ROUNDS_SHOTS to keep screenshots.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import type { SpaceView } from '../core/planning.js';
import type { RunSummary } from '../procedures/types.js';

const dist = resolve(process.env.CANVAS_DIST ?? 'v2/canvas/dist');
const html = readFileSync(join(dist, 'index.html'), 'utf8');
const day = Date.UTC(2026, 11, 21, 9);
const at = (days: number) => new Date(day - days * 86400000).toISOString();
const sha = (seed: string) => seed.repeat(40).slice(0, 40);
type Entry = SpaceView['entries'][number];
function task(id: string, title: string, stage?: string, parent?: string): Entry {
  return { item: { id, kind: 'task', title, revision: 1, ...(parent && { parentId: parent, sourceRowId: 'r-' + id }) },
    placement: { itemId: id, spaceId: 's', position: null, folded: false, bookmarked: false, revision: 1 }, rows: [],
    dependencyIds: [], updates: stage ? [{ agent: 'Codex', at: day, revision: 1, stage, note: title }] : [] } as Entry;
}
const review = (id: string, stage: string, head: string, terminal: boolean, days: number) => ({ ...task(id, 'Review #55849', stage),
  run: { startedAt: at(days), repo: 'expo/expo', number: 55849, owner: 'track' },
  reviewSubject: { trackingTaskId: 'track', runId: 'run-' + id, head: sha(head), terminal, superseded: false } });
const entries = [task('track', 'Fix prebuild config merge'), review('now', 'Waiting', '9f2e6b10', false, 0),
  review('old', 'Verified', 'a41c09e2', true, 1), review('older', 'Archived', '77d0b1f4', true, 2), task('other', 'Unrelated task')];
const row = (childId: string, title: string, position = 0) => ({ rowId: 'r-' + childId, childId, parentId: 'now', position,
  revision: 1, title, link: null, completed: false, promoted: true });
entries[1].rows = [row('ci', 'Check CI'), row('bot', 'Request the bot review', 1)];
entries.push(task('ci', 'Check CI', 'Verified', 'now'));
entries.at(-1)!.completion = { stage: 'Verified', reasons: [] } as unknown as Entry['completion'];
const bot = task('bot', 'Request the bot review', undefined, 'now');
bot.item.step = { approvalRequired: true };
bot.workflowRun = true;
bot.dependencyIds = ['ci'];
bot.stepState = { status: 'waiting', reason: 'Awaiting operator approval', revision: 0, available: ['approve', 'decline', 'skip'] };
// Another task waits for a step inside the run.
const next = task('next', 'Ship the fix');
next.dependencyIds = ['bot'];
entries.push(bot, next);
const view: SpaceView = { space: { id: 's', title: 'SDK', revision: 1, repositories: ['expo/expo'] }, entries, issueNodes: [],
  prNodes: [{ repo: 'expo/expo', repoId: '1', number: 55849, title: 'Fix prebuild config merge', state: 'open', fresh: true,
    observedAt: day, checks: 'SUCCESS', links: [{ taskId: 'track', condition: null }, { taskId: 'old', condition: null }] }] };

const run = (id: string, stage: string, head: string, days: number, extra: Partial<RunSummary> = {}): RunSummary => ({
  runId: 'run-' + id, taskId: id, definitionId: 'd'.repeat(64), version: 3, startedAt: at(days), updatedAt: at(days - 1), stage,
  title: 'Review #55849', terminal: stage === 'Verified' || stage === 'Archived', superseded: false,
  repo: 'expo/expo', number: 55849, head: sha(head), roundId: 'monday', ...extra });
// The open attempt is older than the whole first page.
const attempts = [run('old', 'Verified', 'a41c09e2', 1), run('older', 'Archived', '77d0b1f4', 2, { roundId: undefined }),
  run('now', 'Working', '9f2e6b10', 3)];
const calls: Record<string, any>[] = [];
let expire = false;
function answer(q: Record<string, any>) {
  calls.push(q);
  if (q.action === 'catalog') return { items: [] };
  if (q.action === 'run') return { run: { inputs: { pr: 'https://github.com/expo/expo/pull/55849' } } };
  if (q.action === 'history') {
    if (q.issue) return { runs: [] };
    if (q.pr !== 'https://github.com/expo/expo/pull/55849') return { runs: [] };
    if (q.open) return { runs: [attempts[2]] };
    return q.cursor ? { runs: attempts.slice(1) } : { runs: attempts.slice(0, 1), next: 'attempts-2' };
  }
  assert.equal(q.action, 'round-history');
  assert.equal(q.repo, 'expo/expo');
  const rounds = [
    { id: 'monday', status: 'finished', startedAt: at(1), until: at(1), prs: 4, issues: 2, handoffs: 1, issueHandoffs: 1 },
    { id: 'friday', status: 'cancelled', startedAt: at(4), until: at(4), prs: 1, issues: 0, handoffs: 0 }];
  if (q.roundId) return { rounds: rounds.slice(0, 1), ...(q.cursor ? { events: [{ at: at(1), kind: 'open' }] } : { next: 'events-2', events: [
    { at: at(1), kind: 'done', outcome: 'handoff', subjectKind: 'pr', number: 55849, taskId: 'now', head: sha('9f2e6b10') },
    { at: at(1), kind: 'skip', subjectKind: 'issue', number: 55001 }] }) };
  if (q.issue || (q.pr && q.pr !== 55849)) return { rounds: [] };
  return q.cursor ? { rounds: rounds.slice(1) } : { rounds: rounds.slice(0, 1), next: 'rounds-2' };
}

const browser = await chromium.launch();
try {
  for (const [name, width, height] of [['desktop', 1440, 900], ['phone', 390, 844]] as const) {
    const page = await browser.newPage({ viewport: { width, height }, hasTouch: name === 'phone', reducedMotion: 'reduce',
      colorScheme: name === 'phone' ? 'dark' : 'light', serviceWorkers: 'block' });
    page.setDefaultTimeout(5000);
    const errors: string[] = [];
    page.on('pageerror', e => errors.push(e.message));
    const origin = 'https://canvas.invalid';
    const writes: string[] = [];
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: html });
      if (/^\/assets\/[\w-]+\.(css|js|woff2)$/.test(url.pathname)) return route.fulfill({ path: join(dist, url.pathname) });
      if (url.pathname === '/api/spaces') return route.fulfill({ json: [view.space] });
      if (url.pathname === '/api/changes') return route.fulfill({ json: { spaces: [{ space: 's', items: [{ task: 'bot' }] }], details: [] } });
      if (url.pathname === '/api/spaces/s') return route.fulfill({ json: view });
      if (url.pathname === '/api/spaces/s/workflows') {
        const q = route.request().postDataJSON();
        if (expire && q.cursor) { expire = false; return route.fulfill({ status: 400, json: { error: 'Invalid history cursor' } }); }
        return route.fulfill({ json: answer(q) });
      }
      if (route.request().method() === 'POST' &&
        !url.pathname.startsWith('/api/preferences/') && url.pathname !== '/api/canvases') writes.push(url.pathname);
      return route.fulfill({ status: 404, json: {} });
    });
    const shot = async (label: string) => {
      if (process.env.ROUNDS_SHOTS) await page.screenshot({ path: join(process.env.ROUNDS_SHOTS, label + '-' + name + '.png') });
    };
    await page.goto(origin + '/#s');

    // The tracking card lists every run as one row. No run has a card.
    const node = (id: string) => page.locator('.react-flow__node[data-id="' + id + '"]');
    const run = (id: string) => node('track').locator('.owned-run[data-run="' + id + '"]');
    await run('now').waitFor();
    for (const id of ['now', 'ci', 'bot', 'old', 'older']) assert.equal(await node(id).count(), 0);
    assert.match(await run('now').innerText(), /Review · 9f2e6b10\s+Needs you\s+21 Dec, .* · Approval needed/);
    assert.doesNotMatch(await node('track').innerText(), /verified/i, 'A review is not a completion requirement');
    assert.deepEqual(await page.locator('.react-flow__edge').evaluateAll(edges => edges.map(e => [e.getAttribute('data-from'), e.getAttribute('data-to')])),
      [['track', 'next']], 'An arrow from a run step starts at its owner');
    assert.ok(await run('now').evaluate(el => [...el.children].every(c => c.scrollWidth <= c.clientWidth + 1)), 'No row text is cut off');
    const inCard = async () => {
      const box = (await node('track').boundingBox())!, list = (await node('track').locator('.run-rows').boundingBox())!;
      return list.y >= box.y && list.y + list.height <= box.y + box.height;
    };
    assert.ok(await inCard());
    // An update inside the run marks its row and its owner. Folding keeps both.
    await run('now').locator('.run-unread').waitFor();
    await node('track').locator('.change-dot').waitFor();
    assert.match((await run('now').getAttribute('aria-label'))!, /Needs you.*Unread changes/);
    const toggle = node('track').getByRole('button', { name: '2 older runs', exact: true });
    await shot('rows');
    const before = (await node('track').boundingBox())!.height;
    await toggle.click();
    await run('older').waitFor();
    assert.deepEqual(await node('track').locator('.owned-run').evaluateAll(rows => rows.map(r => r.getAttribute('data-run'))), ['now', 'old', 'older']);
    assert.ok((await node('track').boundingBox())!.height > before);
    assert.ok(await inCard());
    await shot('rows-open');

    // The run opens beside the board. Its steps and approvals live there.
    const sheet = page.locator('.item-sheet');
    const camera = () => page.locator('.react-flow__viewport').getAttribute('style');
    const place = await camera();
    await run('now').click();
    await sheet.getByRole('button', { name: 'Back to Fix prebuild config merge' }).waitFor();
    await page.waitForTimeout(150);
    // The docked panel may cover the end of the row. Only that part is revealed.
    const opened = await camera();
    if (name === 'phone') assert.equal(opened, place, 'Opening a run keeps the board still');
    else assert.equal(opened!.split(', ')[1], place!.split(', ')[1], 'Opening a run never moves the board up or down');
    assert.equal(await sheet.getByText(/Hidden by|folded branch/).count(), 0);
    await shot('run');
    await sheet.getByRole('region', { name: 'Waiting for you' }).getByRole('button', { name: /Request the bot review/ }).click();
    await sheet.getByRole('button', { name: 'Approve step' }).waitFor();
    assert.equal(await camera(), opened, 'Steps of one run share a place on the board');
    await shot('step');
    await sheet.getByRole('button', { name: 'Back to Review #55849' }).click();
    await sheet.getByRole('button', { name: 'Back to Fix prebuild config merge' }).click();
    // The owner lists the same runs, so a phone never needs the board.
    await sheet.getByRole('heading', { name: 'Fix prebuild config merge' }).waitFor();
    assert.equal(await sheet.locator('.owned-run').count(), 1);
    await sheet.getByRole('button', { name: '2 older runs' }).click();
    await sheet.locator('.owned-run[data-run="old"]').click();
    await page.waitForFunction(() => location.hash === '#s?task=old');
    await page.keyboard.press('Escape');
    await sheet.waitFor({ state: 'hidden' });

    // A direct link to a step opens that step. Focus shows the run as cards.
    await page.goto(origin + '/#s?task=bot');
    await sheet.getByRole('button', { name: 'Approve step' }).waitFor();
    await sheet.getByRole('button', { name: 'Back to Review #55849' }).click();
    await sheet.getByRole('button', { name: 'Focus on related tasks' }).click();
    await node('bot').waitFor();
    await page.getByRole('button', { name: 'Back to graph' }).click();
    await run('now').waitFor();
    assert.equal(await node('bot').count(), 0);

    // No state filter can hide a run that waits for the operator.
    const states = page.getByRole('button', { name: /state/i }).first();
    await states.click();
    await page.getByRole('button', { name: 'Select none' }).click();
    await page.keyboard.press('Escape');
    await run('now').waitFor();
    assert.equal(await node('other').count(), 0);
    await states.click();
    await page.getByRole('button', { name: 'Select all' }).click();
    await page.keyboard.press('Escape');
    await node('other').waitFor();

    // Exact references lead to history. Ordinary text search is unchanged.
    calls.length = 0;
    const search = page.getByRole('dialog', { name: 'Search', exact: true });
    const query = search.getByRole('combobox');
    const lookup = async (text: string) => {
      await page.getByRole('button', { name: 'Search or do anything' }).click();
      await query.fill(text);
    };
    await lookup('Unrelated');
    assert.deepEqual(await search.getByRole('option').locator('strong').allInnerTexts(), ['Unrelated task', 'Add a task called “Unrelated”']);
    await query.fill('other/repo#1');
    await search.getByText('other/repo is not registered in this space').waitFor();
    await query.fill('#55849');
    // The tasks that have it come first, and its history is a row of its own.
    await search.getByRole('group', { name: 'Tasks' }).waitFor();
    assert.deepEqual(await search.getByRole('group').getByRole('option').locator('strong').allInnerTexts().then(all => all.slice(0, 5)),
      ['Fix prebuild config merge', 'Review #55849', 'Review #55849', 'Review #55849', 'expo/expo#55849']);
    const history = search.getByRole('group', { name: 'Reviews and on-call rounds' }).getByRole('option', { name: /expo\/expo#55849/ });
    await history.waitFor();
    assert.equal(calls.length, 0, 'Typing must stay local');
    while (await history.getAttribute('aria-selected') !== 'true') await query.press('ArrowDown');
    await query.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Workflows', exact: true });
    const button = (label: string) => dialog.getByRole('button', { name: label, exact: true });
    await dialog.getByRole('heading', { name: 'PR expo/expo#55849' }).waitFor();
    const rows = dialog.locator('.run-row');
    await rows.nth(1).waitFor();
    assert.deepEqual(await rows.evaluateAll(items => items.map(i => i.getAttribute('data-run'))), ['run-now', 'run-old']);
    assert.match(await rows.first().innerText(), /Working · 9f2e6b10/);
    assert.doesNotMatch(await dialog.innerText(), new RegExp(sha('9f2e6b10')), 'Full SHA only on demand');
    assert.ok(calls.every(q => q.action !== 'run' && q.action !== 'runs'));
    await rows.first().getByText('Run details').click();
    await rows.first().getByText(sha('9f2e6b10')).waitFor();
    expire = true;
    await button('Show older attempts').click();
    await dialog.getByRole('alert').filter({ hasText: 'Invalid history cursor' }).waitFor();
    assert.equal(await rows.count(), 2, 'A failed page keeps the loaded rows');
    await button('Reload attempts').click();
    await button('Show older attempts').click();
    await rows.nth(2).waitFor();
    assert.equal(await rows.count(), 3, 'Overlapping pages must not repeat a run');
    await rows.nth(2).getByText('Started outside a round').waitFor();
    const fits = () => dialog.locator('.workflow-body').evaluate(el => el.scrollWidth <= el.clientWidth);
    assert.ok(await fits());
    await shot('subject');

    // Round backlink, then the list. Finished rounds stay distinct from reviews.
    await rows.first().getByRole('button', { name: 'Open round' }).click();
    await dialog.getByText('Handed over').waitFor();
    await dialog.getByText(/A finished round is not a verified review/).waitFor();
    await button('Show older decisions').click();
    await dialog.getByText('Round opened').waitFor();
    assert.ok(await fits());
    await shot('round');
    await button('On-call rounds').click();
    const rounds = dialog.locator('.round-row');
    await rounds.waitFor();
    assert.match(await rounds.innerText(), /Round finished · 4 PRs · 2 issues · 1 review handoff · 1 issue handoff/);
    await button('Show older rounds').click();
    await rounds.nth(1).waitFor();
    assert.match(await rounds.nth(1).innerText(), /Round cancelled · 1 PR · 0 issues$/);
    assert.ok(await fits());
    await shot('rounds');
    await dialog.getByLabel('Find a PR or issue').fill('https://github.com/expo/expo/issues/55001');
    await button('Show history').click();
    await dialog.getByRole('heading', { name: 'Issue expo/expo#55001' }).waitFor();
    await dialog.getByText('No unfinished review.').waitFor();
    await button('← All workflows').click();
    // An icon at the left edge, then the text, then an arrow at the right edge.
    const entry = dialog.getByRole('button', { name: /On-call rounds/ });
    const [box, icon, text, arrow] = await entry.evaluate(el => [el, ...el.children].map(part => part.getBoundingClientRect().toJSON() as DOMRect));
    assert.ok(icon.left - box.left <= 16 && text.left - icon.right <= 14 && box.right - arrow.right <= 16 && text.right <= arrow.left);
    await shot('entry');
    await entry.click();
    await rounds.first().waitFor();
    await rounds.first().locator('summary').click();
    await dialog.getByRole('button', { name: 'Open task' }).click();
    await dialog.waitFor({ state: 'hidden' });
    await page.waitForFunction(() => location.hash === '#s?task=now');
    assert.deepEqual(writes, []);
    assert.deepEqual(errors, []);
    await page.close();
  }
} finally {
  await browser.close();
}
