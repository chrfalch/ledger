// Run after build:v2. Only the in-memory planning fixture receives traffic.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { PlanningStore } from '../core/planning.js';
import type { PrNode } from '../core/pr-graph.js';
import { applyFixtureCommand } from '../server/commands.js';

const store = PlanningStore.memory();
store.apply({ action: 'create-space', operation: 'space', spaceId: 's', title: 'Space' });
store.createAndPlace({ action: 'create', operation: 'root', id: 'root', kind: 'task', title: 'Siri AI' }, 's', 'place');
for (const id of ['compile', 'docs']) {
  store.apply({ action: 'create-row', operation: 'row-' + id, parentId: 'root', rowId: id, revision: 0, title: id });
  store.promoteAndPlace({ action: 'promote-row', operation: 'promote-' + id, parentId: 'root',
    rowId: id, revision: 1, childId: id }, 's', 'place-' + id);
}
const goal = 'Explain how to compile Siri skills at prebuild. '.repeat(5).trim();
store.apply({ action: 'set-description', operation: 'describe', id: 'docs', revision: 1,
  description: { goal, context: 'Other context', acceptanceCriteria: '', links: [] } });
store.apply({ action: 'update-placement', operation: 'pin', spaceId: 's', itemId: 'root', revision: 1,
  folded: false, bookmarked: false, position: { x: 120, y: 140 } });
store.apply({ action: 'add-dependency', operation: 'stack', taskId: 'docs', dependsOn: 'compile', revision: 0 });
store.report({ spaceId: 's', itemId: 'compile', revision: 0, stage: 'Working', note: 'Prepare local changes', agent: 'Codex' });
store.applyPrRequirement({ action: 'link-pr', operation: 'merge-42', spaceId: 's', taskId: 'compile',
  kind: 'delivery', revision: 0, pr: { forge: 'github.com', repo: 'expo/expo', repoId: 'a', number: 42 }, base: 'main' });
store.applyPrRequirement({ action: 'set-pr-handoff', operation: 'complete', spaceId: 's', taskId: 'compile',
  revision: 0, localWorkComplete: true });
// Cards print this time, and a longer one wraps to another line. Pin it so the exact height holds all day.
const checkedAt = Date.parse('2026-01-05T09:05:00Z');
const prs: PrNode[] = [
  { repoId: 'a', repo: 'expo/expo', number: 42, title: 'Compile Siri skills', author: 'octo-author', state: 'draft', checks: 'Pending',
    reviews: 'Requested', approvals: [{ login: 'team-mate', team: true }, { login: 'visitor', team: false }], fresh: true, observedAt: checkedAt,
    links: [{ taskId: 'compile', condition: 'merge' }, { taskId: 'docs', condition: null }] },
  { repoId: 'a', repo: 'expo/expo', number: 43, title: 'Document Siri skills', state: 'unknown', fresh: false, lastKnown: { state: 'draft', checks: 'SUCCESS', approvals: [{ login: 'visitor', team: false }] },
    observedAt: 1000, links: [{ taskId: 'docs', condition: 'merge' }] },
];
const issue = {
  repo: 'expo/expo', repoId: 'a', number: 42, taskIds: ['compile', 'docs'], title: 'Build failure',
  state: 'closed', reason: 'not_planned', fresh: false, observedAt: 1000,
};
let showIssue = false;
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ hasTouch: true, viewport: { width: 1240, height: 960 }, locale: 'en-US', timezoneId: 'UTC' });
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  page.setDefaultTimeout(5000);
  let moves: string[] = [];
  await page.route('**/*', route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === '/api/spaces') return route.fulfill({ json: store.listSpaces() });
    if (path === '/api/spaces/s') return route.fulfill({ json: { ...store.canvasSnapshot('s', () => [{
      repo: 'expo/expo', repoId: 'a', number: 42, standalone: true, tasks: [], active: true, gapAt: null,
      observation: { at: Date.now(), head: 'a'.repeat(40), base: 'main', draft: false,
        state: prs[0].state === 'closed' ? 'closed' : prs[0].state === 'merged' ? 'merged' : 'open',
        merged: prs[0].state === 'merged', checks: 'SUCCESS', reviews: 'r', comments: 'c' },
    }]), prNodes: prs, issueNodes: showIssue ? [issue] : [] } });
    if (['/api/commands', '/api/arrange'].includes(path)) {
      const command = request.postDataJSON();
      if (command.action === 'arrange') moves = command.moves.map((m: { itemId: string }) => m.itemId);
      return route.fulfill({ json: applyFixtureCommand(store, command) });
    }
    if (path === '/' || path.startsWith('/assets/'))
      return route.fulfill({ path: (process.env.CANVAS_DIST ?? 'v2/canvas/dist') + (path === '/' ? '/index.html' : path) });
    return route.abort();
  });
  await page.goto('https://fixture.invalid/#s');
  const first = page.getByRole('article', { exact: true, name: 'expo/expo#42' });
  const second = page.getByRole('article', { exact: true, name: 'expo/expo#43' });
  const link = first.getByRole('link');
  await link.waitFor();
  await page.locator('.react-flow__node[data-id=compile] .card-reason').filter({ hasText: '#42' }).waitFor();
  assert.equal(await link.getAttribute('href'), 'https://github.com/expo/expo/pull/42');
  assert.match(await first.innerText(), /Draft/);
  assert.match(await second.innerText(), /Stale/);
  assert.match(await second.innerText(), /Draft/);
  assert.match(await second.innerText(), /Last CI · passed/);
  assert.equal(await second.locator('.ci-status').getAttribute('data-tone'), 'neutral');
  assert.deepEqual(await first.evaluate(el => [el.clientWidth,el.clientHeight]), [186,156]);
  assert.match(await first.innerText(), /CI · pending/);
  assert.match(await first.innerText(), /Reviews · Requested/);
  assert.match(await first.innerText(), /@octo-author/);
  assert.match(await first.innerText(), /Approved · @team-mate, @visitor/);
  assert.equal(await first.getByRole('img', { name: 'Approved by the team' }).count(), 1);
  assert.match(await second.innerText(), /Approved · @visitor/);
  assert.equal(await second.getByRole('img', { name: 'Approved by the team' }).count(), 0);
  assert.equal(await second.locator('.pull-author').count(), 0);
  assert.match(await first.innerText(), /Checked ·/);
  assert.equal(await page.locator('.pull-condition').count(), 0);
  const summary = first.getByRole('button', { name: /Details for/ });
  await summary.hover();
  const details = page.locator('.pull-tip');
  await details.getByText(/Checked/).waitFor();
  await page.keyboard.press('Escape');
  await details.waitFor({ state: 'hidden' });
  const edges = page.locator('.react-flow__edge-pull');
  const merge = edges.and(page.locator('.flow-line[data-from="pr:a:42"][data-to="compile"]'));
  const watch = edges.and(page.locator('.tracking[data-from="pr:a:42"][data-to="docs"]'));
  await merge.waitFor({ state: 'attached' });
  await watch.waitFor({ state: 'attached' });
  assert.equal(await edges.count(), 2);
  assert.notEqual(await watch.locator('.react-flow__edge-path').evaluate(el => getComputedStyle(el).strokeDasharray), 'none');
  const compile = page.locator('.react-flow__node[data-id=compile]');
  const docs = page.locator('.react-flow__node[data-id=docs]');
  assert.equal(await edges.locator('.react-flow__edge-path[marker-end]').count(), 1);
  assert.equal(await page.locator('.tracking .react-flow__edge-path[marker-end]').count(), 0);
  for (const [edge, target] of [
    [merge, compile],
    [page.locator('.flow-line[data-from="compile"][data-to="docs"]'), docs],
  ]) {
    const end = await edge.locator('.react-flow__edge-path').evaluate(el => {
      const path = el as SVGPathElement;
      const point = path.getPointAtLength(path.getTotalLength()).matrixTransform(path.getScreenCTM()!);
      return { x: point.x, y: point.y };
    });
    const rect = (await target.boundingBox())!;
    assert.ok(end.x >= rect.x - 10 && end.x <= rect.x + rect.width + 10 &&
      Math.abs(end.y - rect.y) <= 10, 'Arrow lands at the top of the waiting task');
  }
  assert.equal(store.view('s')!.entries.find(e => e.item.id === 'root')!.childrenProgress?.total, 2);
  const tip = page.locator('.edge-tip');
  const linePoint = () => merge.locator('.react-flow__edge-interaction').evaluate(el => {
    const path = el as SVGPathElement;
    const screen = path.getPointAtLength(path.getTotalLength() - 12).matrixTransform(path.getScreenCTM()!);
    return { x: screen.x, y: screen.y };
  });
  const point = await linePoint();
  await page.mouse.move(point.x, point.y);
  await tip.waitFor();
  assert.match(await tip.innerText(), /compile requires merge/);
  await page.mouse.move(1, 1);
  await tip.waitFor({ state: 'hidden' });
  await merge.press('Enter');
  await tip.waitFor();
  assert.match(await tip.innerText(), /compile requires merge/);
  await page.keyboard.press('Escape');
  await tip.waitFor({ state: 'hidden' });
  const camera = () => page.locator('.react-flow__viewport').evaluate(el => el.style.transform);
  const before = await camera();
  prs[0].state = 'open';
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await first.getByText('Ready for review', { exact: true }).waitFor();
  assert.equal(await camera(), before);
  assert.deepEqual(store.view('s')!.entries.find(e => e.item.id === 'root')!.placement.position, { x: 120, y: 140 });
  for (const [state, label] of [['closed', 'Blocked'], ['open', 'Waiting'], ['merged', 'Verified']] as const) {
    prs[0].state = state;
    await page.getByRole('button', { name: 'Refresh', exact: true }).click();
    await compile.getByText(label, { exact: true }).waitFor();
  }
  assert.equal(store.view('s')!.entries.find(e => e.item.id === 'compile')!.updates?.[0].stage, 'Working');
  // The age of the observation must not change the merge badge colour.
  const badgeColor = (article: typeof first) => article.getByText('Merged', { exact: true })
    .evaluate(el => getComputedStyle(el).color);
  prs[1].lastKnown = { state: 'merged', checks: 'SUCCESS' };
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await second.getByText(/Last check ·/).waitFor();
  assert.ok(await second.getByText(/Last check ·/).evaluate(el => el.scrollWidth <= el.clientWidth));
  assert.equal(await badgeColor(second), await badgeColor(first));
  assert.match(await second.innerText(), /Last CI/);
  assert.doesNotMatch(await second.innerText(), /Stale/);
  prs[1].lastKnown = { state: 'open', checks: 'SUCCESS' };
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await second.getByText(/Stale ·/).waitFor();
  const filter = page.getByRole('button', { name: /^Task state:/ });
  await filter.click();
  await page.getByRole('button', { name: 'Select none' }).click();
  await page.getByRole('checkbox', { name: 'Verified', exact: true }).check();
  await second.waitFor({ state: 'hidden' });
  await first.waitFor();
  const contained = async (parent: typeof first, child: typeof first) => {
    // Sample both rectangles in one frame, after resize and camera updates.
    await page.waitForFunction(([outer, inner]) => {
      const box = outer.getBoundingClientRect();
      const row = inner.getBoundingClientRect();
      return row.width > 0 && row.height > 0 && row.x >= box.x && row.y >= box.y &&
        row.right <= box.right && row.bottom <= box.bottom;
    }, [await parent.elementHandle(), await child.elementHandle()]);
  };
  await merge.waitFor({ state: 'detached' });
  assert.equal(await edges.count(), 0);
  await contained(compile, first);
  // This PR is now private and satisfied. Its condition remains available
  // on inspection in both presentations without repeating it on the card.
  assert.equal(await first.locator('.resource-role').count(), 0);
  assert.equal(await summary.getAttribute('aria-description'), 'Requires merge');
  await page.keyboard.press('Escape');
  await compile.getByTitle('Fold', { exact: true }).click();
  await page.locator('.pr-node[data-compact]').waitFor();
  await contained(compile, first);
  assert.equal(await first.locator('.pull-signals').count(), 0);
  assert.equal(await first.locator('.resource-role').count(), 0);
  assert.match(await first.innerText(), /Merged/);
  await summary.tap();
  await details.getByText('Requires merge').waitFor();
  await details.getByText(/CI · pending/).waitFor();
  await page.keyboard.press('Escape');
  await compile.getByTitle('Unfold', { exact: true }).click();
  await first.locator('.pull-signals').waitFor();
  await filter.click();
  await page.getByRole('button', { name: 'Clear task state filter' }).click();
  await page.keyboard.press('Escape');
  await second.waitFor();
  const parent = page.locator('.react-flow__node[data-id=root]');
  assert.equal(await page.locator('.zoom, .react-flow__node.draggable').count(), 0);
  await merge.waitFor({ state: 'attached' });
  assert.equal(await compile.locator('.flow-summary').innerText(), 'Prepare local changes');
  const preview = docs.locator('.flow-summary');
  assert.equal(await preview.textContent(), goal);
  assert.equal(await preview.evaluate(el => el.clientHeight), 48);
  const top = (await compile.boundingBox())!;
  const lower = (await docs.boundingBox())!;
  await contained(parent, first);
  await contained(docs, second);
  const satellite = (await first.boundingBox())!;
  assert.ok(lower.y > top.y + top.height);
  assert.ok(satellite.y + satellite.height < top.y);
  assert.equal(await page.locator('.stage-heading').count(), 0);
  assert.equal(await compile.locator('code').count(), 0);
  assert.deepEqual(moves, []);
  showIssue = true;
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  const shared = page.getByRole('article', { name: 'Issue expo/expo#42' });
  await shared.waitFor();
  assert.equal(await shared.count(), 1);
  assert.match(await shared.innerText(), /Stale/);
  assert.equal(await shared.getByRole('link').getAttribute('href'), 'https://github.com/expo/expo/issues/42');
  await edges.nth(3).waitFor({ state: 'attached' });
  assert.equal(await edges.count(), 4);
  assert.equal(await edges.locator('.react-flow__edge-path[marker-end]').count(), 1);
  const issueDetails = shared.getByRole('button');
  await issueDetails.tap();
  await details.getByText(/not planned/).waitFor();
  await page.keyboard.press('Escape');
  await details.waitFor({ state: 'hidden' });
  await issueDetails.press('Enter');
  await details.getByText(/not planned/).waitFor();
  await page.keyboard.press('Escape');
  await parent.getByTitle('Fold', { exact: true }).click();
  await first.waitFor({ state: 'hidden' });
  await shared.waitFor({ state: 'hidden' });
  await second.waitFor({ state: 'hidden' });
  assert.match(await parent.locator('.resource-summary').innerText(), /#43/);
  assert.equal(await edges.count(), 0);
  await parent.getByTitle('Unfold', { exact: true }).click();
  await first.waitFor();
  assert.deepEqual(moves, []);
  await shared.waitFor();
  showIssue = false;
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await summary.waitFor();
  await summary.tap();
  await details.getByText(/Checked/).waitFor();
  await summary.tap();
  await details.waitFor({ state: 'hidden' });
  const tap = await linePoint();
  await page.touchscreen.tap(tap.x, tap.y);
  await tip.waitFor();
  assert.match(await tip.innerText(), /compile requires merge/);
  await page.touchscreen.tap(tap.x, tap.y);
  await tip.waitFor({ state: 'hidden' });
  // A pinch starting on the task zooms at its midpoint without opening it.
  const client = await page.context().newCDPSession(page);
  const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', points: number[][]) =>
    client.send('Input.dispatchTouchEvent', { type, touchPoints: points.map(([x, y], id) => ({ x, y, id })) });
  const view = () => page.locator('.react-flow__viewport').evaluate(el => {
    const matrix = new DOMMatrix(getComputedStyle(el).transform);
    return { x: matrix.e, y: matrix.f, zoom: matrix.a };
  });
  const rect = (await compile.boundingBox())!;
  const x = Math.round(rect.x + rect.width / 2), y = Math.round(rect.y + rect.height / 2);
  const start = await view();
  await touch('touchStart', [[x - 20, y], [x + 20, y]]);
  await touch('touchMove', [[x - 30, y], [x + 30, y]]);
  await touch('touchEnd', []);
  await page.waitForTimeout(100);
  const scaled = await view();
  assert.ok(Math.abs(scaled.zoom / start.zoom - 1.5) < .03, JSON.stringify({start, scaled}));
  assert.ok(Math.abs((await compile.boundingBox())!.x + rect.width * .75 - x) < 2);
  assert.equal(await page.locator('dialog[open]').count(), 0);
  for (const reduce of [false, true]) {
    await page.emulateMedia({ reducedMotion: reduce ? 'reduce' : 'no-preference' });
    const before = await view();
    await touch('touchStart', [[x, y]]);
    for (let i = 1; i <= 4; i++) await touch('touchMove', [[x + 8*i, y - 10*i]]);
    await touch('touchEnd', []);
    const released = await view();
    assert.ok(released.x > before.x && released.y < before.y);
    await page.waitForTimeout(100);
    const later = await view();
    if (reduce) assert.deepEqual(later, released);
    else assert.ok(later.x > released.x && later.y < released.y);
    // Stop inertia without tapping a task that may have moved under the contacts.
    await touch('touchStart', [[8, 90], [48, 90]]);
    const stopped = await view();
    await page.waitForTimeout(100);
    assert.deepEqual(await view(), stopped);
    await touch('touchEnd', []);
  }
  assert.deepEqual(moves, []);
  // One exact release can be required and tracked by separate tasks.
  const release = { action: 'link-npm', spaceId: 's', revision: 0,
    name: '@expo/example', version: '1.0.0-beta.2' } as const;
  store.applyNpmRequirement({ ...release, operation: 'npm-compile', taskId: 'compile', kind: 'delivery' });
  store.applyNpmRequirement({ ...release, operation: 'npm-docs', taskId: 'docs', kind: 'tracking' });
  store.applyNpmRequirement({ ...release, name: '@expo/example-long-package-name-for-wrapping', version: '1.0.0', operation: 'npm-stable', taskId: 'docs', kind: 'tracking' });
  await page.reload();
  const npm = page.getByRole('article', { name: 'npm release @expo/example@1.0.0-beta.2', exact: true });
  await npm.waitFor();
  assert.equal(await page.locator('.npm-node').count(), 2);
  await page.waitForFunction(() => [...document.querySelectorAll<HTMLElement>('.npm-node')].every(card =>
    card.offsetHeight === card.closest<HTMLElement>('.react-flow__node')?.offsetHeight));
  const heights = await page.locator('.npm-node').evaluateAll(cards => cards.map(card => ({
    height: card.clientHeight, title: card.querySelector('strong')!.clientHeight,
    role: card.querySelector('.resource-role')?.clientHeight ?? 0,
    clipped: card.scrollHeight > card.clientHeight,
  })).sort((a, b) => a.height - b.height));
  assert.ok(heights[0].height < 110 && heights[1].title > heights[0].title, JSON.stringify(heights));
  assert.equal(heights[1].height - heights[0].height, heights[1].title - heights[0].title + heights[1].role - heights[0].role);
  assert.ok(heights.every(h => !h.clipped));
  assert.match(await npm.innerText(), /Not checked/);
  assert.equal(await npm.getByRole('link').getAttribute('href'), 'https://www.npmjs.com/package/@expo/example/v/1.0.0-beta.2');
  const wordmark = npm.getByRole('link', { name: 'Open @expo/example@1.0.0-beta.2 on npm' }).locator('svg');
  assert.equal(await wordmark.evaluate(el => getComputedStyle(el).fill), await npm.evaluate(el => getComputedStyle(el).color));
  assert.equal(await wordmark.evaluate(el => getComputedStyle(el).width), '36px');
  assert.equal(await npm.getByRole('link').evaluate(el => el.clientWidth), 48);
  assert.equal(await npm.locator('[data-release]').count(), 1);
  assert.ok(await npm.locator('.npm-release-header').evaluate(header => {
    const logo = header.querySelector('svg')!.getBoundingClientRect();
    const badge = header.querySelector('.pr-state')!.getBoundingClientRect();
    return Math.abs(badge.right - header.getBoundingClientRect().right) < 1 &&
      badge.left > logo.right && Math.abs(badge.top + badge.height / 2 - logo.top - logo.height / 2) < 1;
  }));
  const required = edges.and(page.locator('[aria-label*="requires publication of @expo/example@1.0.0-beta.2"]'));
  await required.waitFor({ state: 'attached' });
  assert.equal(await required.locator('.react-flow__edge-path[marker-end]').count(), 1);
  assert.equal(await page.locator('.tracking[aria-label*="tracks @expo/example"]').count(), 1);
  const tracked = page.getByRole('article', { name: /npm release @expo\/example-long/ });
  await contained(docs, tracked);
  assert.equal(await tracked.locator('.resource-role').count(), 0);
  // Both shared requirements land on the waiting task from above.
  const approaches = await edges.locator('.react-flow__edge-path[marker-end]').evaluateAll(paths =>
    paths.map(element => {
      const path = element as SVGPathElement;
      const length = path.getTotalLength();
      const end = path.getPointAtLength(length);
      const before = path.getPointAtLength(length - 10);
      return { x: end.x - before.x, y: end.y - before.y, rise: end.y - path.getPointAtLength(0).y };
    }));
  assert.equal(approaches.length, 2);
  for (const p of approaches) assert.ok(p.rise > 0 && Math.abs(p.x) < 0.1 && Math.abs(p.y - 10) < 0.1, JSON.stringify(p));
  await required.press('Enter');
  await tip.getByText('npm release', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await parent.getByTitle('Fold', { exact: true }).click();
  await npm.waitFor({ state: 'hidden' });
  assert.equal(await page.locator('.npm-node').count(), 0);
  await parent.locator('.resource-summary').waitFor();
  await contained(parent.locator('.card'), parent.locator('.resource-summary'));
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  store.close();
}
