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
const review = (id: string, stage: string, head: string, terminal: boolean) => ({ ...task(id, 'Review #55849', stage),
  reviewSubject: { trackingTaskId: 'track', runId: 'run-' + id, head: sha(head), terminal, superseded: false } });
const entries = [task('track', 'Fix prebuild config merge'), review('now', 'Working', '9f2e6b10', false),
  review('old', 'Verified', 'a41c09e2', true), review('older', 'Archived', '77d0b1f4', true), task('other', 'Unrelated task')];
entries[1].rows = [{ rowId: 'r-ci', childId: 'ci', parentId: 'now', position: 0, revision: 1, title: 'Check CI', link: null, completed: false, promoted: true }];
entries.push(task('ci', 'Check CI', 'Working', 'now'));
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

    // One tracking card holds the active review and a folded list of the rest.
    const node = (id: string) => page.locator('.react-flow__node[data-id="' + id + '"]');
    await node('now').waitFor();
    assert.equal(await node('old').count(), 0);
    assert.equal(await node('older').count(), 0);
    const inside = async (inner: string, outer: string) => {
      const a = (await node(inner).boundingBox())!, b = (await node(outer).boundingBox())!;
      return a.x >= b.x && a.y >= b.y && a.x + a.width <= b.x + b.width + 1 && a.y + a.height <= b.y + b.height + 1;
    };
    assert.ok(await inside('now', 'track'));
    assert.ok(await inside('ci', 'now'));
    assert.equal(await inside('other', 'track'), false);
    assert.equal(await page.locator('.react-flow__edge').count(), 0, 'Grouping must not draw a dependency');
    assert.doesNotMatch(await node('track').innerText(), /verified/i, 'A review is not a completion requirement');
    const toggle = node('track').getByRole('button', { name: '2 earlier reviews', exact: true });
    await shot('grouped');
    const before = (await node('track').boundingBox())!.height;
    await toggle.click();
    await node('track').getByRole('button', { name: /Open review of a41c09e2/ }).waitFor();
    assert.equal(await node('track').locator('.review-history .row').count(), 2);
    assert.ok((await node('track').boundingBox())!.height > before);
    assert.ok(await inside('now', 'track'));
    const list = (await node('track').locator('.review-history').boundingBox())!;
    assert.ok(list.y + list.height <= (await node('now').boundingBox())!.y + 1, 'The list must not cover the review');
    await shot('grouped-open');
    await node('track').getByRole('button', { name: /Open review of a41c09e2/ }).click();
    const sheet = page.locator('.item-sheet');
    await sheet.waitFor();
    await page.getByText('Listed as an earlier review on Fix prebuild config merge.').waitFor();
    await page.keyboard.press('Escape');
    await sheet.waitFor({ state: 'hidden' });

    // Exact references lead to history. Ordinary text search is unchanged.
    calls.length = 0;
    const search = page.getByRole('dialog', { name: 'Search tasks and ideas' });
    const query = search.getByRole('combobox');
    const lookup = async (text: string) => {
      await page.getByRole('button', { name: 'Search tasks' }).click();
      await query.fill(text);
    };
    await lookup('Unrelated');
    assert.deepEqual(await search.getByRole('option').locator('strong').allInnerTexts(), ['Unrelated task']);
    await query.fill('other/repo#1');
    await search.getByText('other/repo is not registered in this space').waitFor();
    await query.fill('#55849');
    await search.getByRole('option', { name: /expo\/expo#55849/ }).waitFor();
    assert.equal(calls.length, 0, 'Typing must stay local');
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
    await dialog.getByRole('button', { name: /On-call rounds/ }).click();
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
