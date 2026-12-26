// Two pages show one space and get the same random edits and gestures. One keeps equal
// cards and lines, the other draws all of them every time. Their DOM must be the same.
// Run it longer or with other edits: KEPT_STEPS=100 KEPT_SEED=7 tsx v2/canvas/kept-cards-compare-smoke.ts
// Set KEPT_OTHER_DIST to a build of another commit to compare with that build instead.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, type Page } from 'playwright';
import { PlanningStore } from '../core/planning.js';
import { startFixtureServer } from '../server/server.js';

const steps = Number(process.env.KEPT_STEPS ?? 20);
let seed = Number(process.env.KEPT_SEED ?? 1);
const random = (n: number) => (seed = Math.imul(seed ^ (seed >>> 15), 2246822519) + 1640531527 >>> 0, (seed >>> 7) % n);
const pick = <T>(list: readonly T[]) => list[random(list.length)]!;

const dir = mkdtempSync(join(tmpdir(), 'ledger-kept-compare-'));
const spaceId = 'random', running = join(dir, 'timelines', spaceId);
mkdirSync(running, { recursive: true });
const store = PlanningStore.create(join(dir, 'planning.sqlite'));
let operation = 0;
const op = () => 'op-' + operation++;
store.apply({ action: 'create-space', operation: op(), spaceId, title: 'Random board' });
// The tasks on the board, and how many were ever made.
const ids: string[] = [];
let cards = 0;
function create(kind: 'task' | 'idea' = 'task') {
  const id = 'card-' + cards++;
  store.createAndPlace({ action: 'create', operation: op(), id, kind, title: 'Title ' + id }, spaceId, op());
  ids.push(id);
}
function row(parentId: string, promote: boolean) {
  const rowId = 'row-' + operation;
  store.apply({ action: 'create-row', operation: op(), parentId, rowId, revision: 0, title: 'Row ' + rowId });
  if (!promote) return;
  const childId = 'card-' + cards++;
  store.promoteAndPlace({ action: 'promote-row', operation: op(), parentId, rowId, revision: 1, childId }, spaceId, op());
  ids.push(childId);
}
for (let i = 0; i < 12; i++) create();
for (let i = 0; i < 6; i++) row(pick(ids), i % 2 === 0);
let unread: { task: string; work: number; pr: number }[] = [];

const entry = (id: string) => store.view(spaceId)!.entries.find(e => e.item.id === id);
const revisions = new Map<string, number>();
const done: Record<string, number> = {}, refused: Record<string, number> = {};
const edits: Record<string, (id: string) => void> = {
  rename: id => store.apply({ action: 'rename', operation: op(), id, revision: store.get(id)!.revision, title: 'Name ' + random(1000) }),
  describe: id => store.apply({ action: 'set-description', operation: op(), id, revision: store.get(id)!.revision,
    description: { context: 'Context ' + random(9), goal: 'Goal', acceptanceCriteria: 'Done', links: random(2) ? ['https://example.org/' + random(9)] : [], ...(random(2) && { repository: 'team/part-' + random(3) }) } }),
  depend: id => {
    const on = pick(ids), known = entry(id)!.dependencyIds?.includes(on);
    store.apply({ action: known ? 'remove-dependency' : 'add-dependency', operation: op(), taskId: id, dependsOn: on, revision: revisions.get(id + on) ?? 0 });
    revisions.set(id + on, (revisions.get(id + on) ?? 0) + 1);
  },
  row: id => row(id, false),
  child: id => row(id, true),
  check: id => { const found = entry(id)!.rows!.find(r => !r.promoted)!;
    store.apply({ action: 'edit-row', operation: op(), parentId: id, rowId: found.rowId, revision: found.revision, completed: !found.completed }); },
  create: () => create(random(3) ? 'task' : 'idea'),
  move: id => store.apply({ action: 'reparent', operation: op(), id, parentId: pick(ids), rowId: 'moved-' + operation, revision: store.get(id)!.revision }),
  report: id => { store.report({ spaceId, itemId: id, revision: entry(id)!.updates?.[0]?.revision ?? 0, agent: 'Agent ' + random(3), stage: pick(['Working', 'Review', 'Waiting', 'Blocked'] as const), note: 'Note ' + random(99) }); },
  fold: id => { const { placement } = entry(id)!;
    store.apply({ action: 'update-placement', operation: op(), spaceId, itemId: id, revision: placement.revision, position: placement.position, folded: !placement.folded, bookmarked: placement.bookmarked }); },
  bookmark: id => { const { placement } = entry(id)!;
    store.apply({ action: 'update-placement', operation: op(), spaceId, itemId: id, revision: placement.revision, position: placement.position, folded: placement.folded, bookmarked: !placement.bookmarked }); },
  remove: id => { if (ids.length < 10) throw Error('Keep some cards');
    store.apply({ action: 'remove-placement', operation: op(), spaceId, itemId: id, revision: entry(id)!.placement.revision }); ids.splice(ids.indexOf(id), 1); },
  worker: id => writeFileSync(join(running, id + '.json'), JSON.stringify({ run: '12121212-1234-5678-9012-121212121212',
    events: [{ sequence: 1, at: Date.now(), source: 'worker', action: 'claim', state: 'claimed' }] })),
  stop: () => rmSync(join(running, pick(readdirSync(running)))),
  unread: () => { unread = ids.filter(() => !random(4)).map(task => ({ task, work: 1 + random(9), pr: 0 })); },
};

const { server, url } = await startFixtureServer(store, resolve(process.env.CANVAS_DIST ?? 'v2/canvas/dist'), 0, undefined, undefined, join(dir, 'timelines'));
const other = process.env.KEPT_OTHER_DIST ? await startFixtureServer(store, resolve(process.env.KEPT_OTHER_DIST), 0, undefined, undefined, join(dir, 'timelines')) : undefined;
const browser = await chromium.launch();
try {
  const errors: [string[], string[]] = [[], []];
  const open = async (redraw: boolean, url: string) => {
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
    if (redraw) await page.addInitScript(() => localStorage.setItem('ledger.v2.redraw', 'all'));
    page.setDefaultTimeout(9000);
    page.on('pageerror', error => errors[redraw ? 1 : 0].push(error.message));
    await page.route('**/api/changes', route => route.fulfill({ json: { references: [], details: [], spaces: [{ space: spaceId, items: unread }] } }));
    await page.goto(url + '/#' + spaceId);
    await page.locator('.card').first().waitFor();
    return page;
  };
  const pages = [await open(false, url), await open(true, other?.url ?? url)] as const;
  const board = (page: Page) => page.evaluate(() => ['nodes', 'edges'].map(part => document.querySelector('.react-flow__' + part)!.outerHTML
    // React numbers these by the order of drawing.
    .replace(/_r_[0-9a-z]+_/g, 'react-id').replace(/></g, '>\n<')).join('\n'));
  const answered = async (page: Page, path: string) => {
    const request = await page.waitForRequest(r => r.url().endsWith(path));
    await (await request.response())!.finished();
  };
  // An open sheet holds back new rows and links behind it. So a read that a gesture
  // started must end before the next edit, or the pages rightly show different boards.
  const reading = new Map(pages.map(page => [page, new Set<unknown>()]));
  for (const [page, open] of reading) {
    page.on('request', request => { if (request.url().includes('/api/')) open.add(request); });
    page.on('requestfinished', request => { open.delete(request); });
    page.on('requestfailed', request => { open.delete(request); });
  }
  const quiet = async (page: Page) => {
    for (let calm = 0; calm < 4;) { await page.waitForTimeout(75); calm = reading.get(page)!.size ? 0 : calm + 1; }
  };
  const gestures: Record<string, (page: Page, id: string) => Promise<unknown>> = {
    select: (page, id) => page.locator('#card-' + id).evaluate(el => el.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }))),
    hover: (page, id) => page.locator(`.react-flow__edge[data-to="${id}"], [data-to="${id}"]`).first().dispatchEvent('mouseover', {}, { timeout: 500 }).catch(() => {}),
    task: async (page, id) => { await page.evaluate(hash => { location.hash = hash; }, '#' + spaceId + '?task=' + id); await page.locator('.details-sheet #heading').waitFor(); },
    close: async page => { await page.keyboard.press('Escape'); await page.evaluate(hash => { location.hash = hash; }, '#' + spaceId); await page.locator('.details-sheet').waitFor({ state: 'detached' }); },
    leave: page => page.mouse.move(2, 2),
  };
  let last = '', drawn = 0, ran = 0;
  const compare = async (what: string) => {
    let kept = '', all = '';
    for (const end = Date.now() + 8000; Date.now() < end;) {
      [kept, all] = await Promise.all([board(pages[0]), board(pages[1])]) as [string, string];
      if (kept === all) break;
      await pages[0].waitForTimeout(100);
    }
    if (kept !== all) {
      const a = kept.split('\n'), b = all.split('\n'), at = a.findIndex((line, i) => line !== b[i]);
      assert.fail(`${what}: the pages differ\n  kept:  ${a[at]}\n  drawn: ${b[at]}`);
    }
    if (kept !== last) drawn++;
    last = kept;
  };
  await compare('start');
  for (let step = 0; step < steps; step++, ran++) {
    const names: string[] = [];
    for (let n = random(4); n >= 0; n--) {
      const name = pick(Object.keys(edits)), id = pick(ids);
      // A random edit can be impossible, such as a cycle. The store refuses it.
      try { edits[name]!(id); done[name] = (done[name] ?? 0) + 1; names.push(name + ' ' + id); } catch { refused[name] = (refused[name] ?? 0) + 1; }
    }
    const seen = await Promise.all(pages.map(page => Promise.all([answered(page, '/api/spaces/' + spaceId), answered(page, '/api/changes')]).then(() => true, () => false)));
    assert.equal(seen[0], seen[1], `step ${step}: only one page still reads the space`);
    // Some boards crash the layout with and without kept cards. Then there is nothing left to compare.
    if (!seen[0]) {
      assert.ok(errors[0].length, `step ${step}: the pages stopped reading without an error`);
      console.log(`Both pages crashed at step ${step}: ${errors[0][0]}`);
      break;
    }
    await compare(`step ${step}, ${names.join(', ')}`);
    const gesture = pick(Object.keys(gestures)), id = pick(ids);
    if (gesture === 'select' && entry(id)?.item.kind !== 'task') continue;
    if (!await pages[0].locator('#card-' + id).count()) continue;
    await Promise.all(pages.map(async page => { await gestures[gesture]!(page, id); await quiet(page); }));
    done[gesture] = (done[gesture] ?? 0) + 1;
    await compare(`step ${step}, ${gesture} ${id}`);
  }
  assert.deepEqual(errors[0], errors[1]);
  assert.ok(errors[0].length || drawn > steps / 2, 'Most steps must change the board: ' + drawn);
  console.log(`${ran} steps gave the same board, ${drawn} changes of it. Done ${JSON.stringify(done)}, refused ${JSON.stringify(refused)}`);
} finally {
  await browser.close();
  for (const running of [server, other?.server]) { running?.close(); running?.closeAllConnections(); }
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
