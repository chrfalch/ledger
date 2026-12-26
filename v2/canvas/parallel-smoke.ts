import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { PlanningStore } from '../core/planning.js';
import { startFixtureServer } from '../server/server.js';
import { workerActivity } from '../server/worker-activity.js';

const dir = mkdtempSync(join(tmpdir(), 'ledger-parallel-'));
const store = PlanningStore.memory();
const spaceId = 'demo';
store.apply({ action: 'create-space', operation: 'space', spaceId, title: 'Release' });
store.createAndPlace({ action: 'create', operation: 'root', id: 'root', kind: 'task', title: 'Ship Siri AI support' }, spaceId, 'place');
const tasks = { start: 'Define intent contracts', ios: 'Compile Siri skills', docs: 'Document Siri skills', end: 'Verify the integration' };
for (const [id, title] of Object.entries(tasks)) {
  store.apply({ action: 'create-row', operation: 'row-' + id, parentId: 'root', rowId: id, revision: 0, title });
  store.promoteAndPlace({ action: 'promote-row', operation: 'promote-' + id, parentId: 'root', rowId: id,
    revision: 1, childId: id }, spaceId, 'place-' + id);
  store.report({ spaceId, itemId: id, revision: 0, stage: id === 'start' ? 'Verified' : id === 'end' ? 'Waiting' : 'Working',
    note: title + ' for iOS', agent: id === 'docs' ? 'Claude' : 'Codex' });
}
for (const id of ['ios','docs']) {
  store.apply({ action: 'add-dependency', operation: 'from-' + id, taskId: id, dependsOn: 'start', revision: 0 });
  store.apply({ action: 'add-dependency', operation: 'to-' + id, taskId: 'end', dependsOn: id, revision: 0 });
}
mkdirSync(join(dir, spaceId));
const now = Date.now();
function signal(id: string, state = 'claimed', at = now) {
  writeFileSync(join(dir, spaceId, id + '.json'), JSON.stringify({ run: randomUUID(),
    context: { worker: randomUUID(), parent: randomUUID(), provider: 'test', model: id === 'ios' ? 'Codex' : 'Claude',
      workerName: id === 'ios' ? 'M5 Pro 2' : 'Mini M4', parentName: 'M5 Pro 1' },
    events: [{ source: 'worker', state, action: state === 'claimed' ? 'progress' : 'blocked', sequence: 1, at }] }));
}
const before = store.view(spaceId)!;
signal('ios', 'claimed', now - 120000);
signal('docs', 'claimed', now + 1000);
signal('end');
assert.equal(await workerActivity(dir, before, now), undefined);
signal('ios');
signal('docs');
const { server, url } = await startFixtureServer(store, 'v2/canvas/dist', 0, undefined, undefined, dir);
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 414, height: 820 }, colorScheme: 'dark' });
  page.setDefaultTimeout(6500);
  await page.goto(url + '/#demo');
  await page.getByText('2 in parallel · 1 waiting').waitFor();
  assert.equal(await page.locator('[data-running]').count(), 2);
  assert.deepEqual(await page.locator('.worker-label').allTextContents().then(a => a.sort()), ['Claude · Mini M4', 'Codex · M5 Pro 2']);
  const card = (id: string) => page.locator('[data-id="' + id + '"]');
  const pose = () => page.locator('.react-flow__node').evaluateAll(els => els.map(e => (e as HTMLElement).style.transform));
  await page.locator('.flow-line').nth(3).waitFor({ state: 'attached' });
  const paths = await page.locator('.flow-line .react-flow__edge-path').evaluateAll(els => els.map(e => e.getAttribute('d')!));
  assert.equal(paths.length, 4);
  // The cubic leaves and meets the vertical leads tangentially.
  for (const path of paths) {
    assert.match(path, /^M[^A-Za-z]+(?:V[^A-Za-z]+M[^A-Za-z]+)?C[^A-Za-z]+V[^A-Za-z]+$/);
    const [x, , first, , last, , end] = path.slice(path.lastIndexOf('M') + 1).split(/[ ,C]+/).map(Number);
    assert.equal(first, x);
    assert.equal(last, end);
  }
  const [start, left, right, end] = await Promise.all(['start','ios','docs','end'].map(async id => (await card(id).boundingBox())!));
  assert.equal(left.y, right.y);
  assert.ok(start.y < left.y && end.y > left.y && start.x === end.x);
  assert.ok(Math.abs((left.x + right.x) / 2 - start.x) < 1);
  const animation = () => card('ios').locator('.card').evaluate(el => getComputedStyle(el, '::after').animationName);
  assert.equal(await animation(), 'worker-pulse');
  // An endless pulse keeps an open canvas drawing every frame while an agent runs.
  const pulses = () => page.evaluate(() => document.getAnimations().filter(a => (a as CSSAnimation).animationName === 'worker-pulse' && a.playState !== 'finished').length);
  await page.evaluate(() => { for (const a of document.getAnimations()) if ((a as CSSAnimation).animationName === 'worker-pulse') a.finish(); });
  assert.equal(await pulses(), 0);
  // The ring stays, and the next heartbeat starts no new pulse.
  const ring = () => card('ios').locator('.card').evaluate(el => {
    const { opacity, borderTopWidth, boxShadow } = getComputedStyle(el, '::after');
    return { opacity, borderTopWidth, glow: boxShadow !== 'none' };
  });
  assert.deepEqual(await ring(), { opacity: '1', borderTopWidth: '3px', glow: true });
  const heartbeat = page.waitForResponse(async response => response.url().endsWith('/api/spaces/' + spaceId) &&
    (await response.json()).workers?.some((worker: { until: number }) => worker.until === now + 121_000));
  signal('ios', 'claimed', now + 1000);
  await heartbeat;
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  assert.equal(await page.locator('[data-running]').count(), 2);
  assert.equal(await pulses(), 0);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  assert.equal(await animation(), 'none');
  const positions = await pose();
  signal('docs', 'blocked');
  await page.getByText('1 active · 1 working · 1 waiting').waitFor();
  assert.equal(await card('root').locator('.child-progress').innerText(), '1 of 4 verified');
  assert.equal(await page.locator('[data-running]').count(), 1);
  assert.deepEqual(await pose(), positions);
  assert.deepEqual(store.view(spaceId), before);
} finally {
  await browser.close();
  server.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
