// Run against a built canvas. All requests intercepted, including the refresh queue.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { PlanningStore } from '../core/planning.js';
import { applyFixtureCommand } from '../server/commands.js';

const store = PlanningStore.memory();
const spaceId = 's', taskId = 'sample';
const pr = { repoId:'R_123', number:42, repo:'team/project', forge:'github.com' as const };
store.apply({ operation:'create-space', action:'create-space', spaceId, title:'Space' });
store.createAndPlace({ operation:'create', action:'create', id:taskId, kind:'task', title:'Release' }, spaceId, 'place');
store.applyPrRequirement({ operation:'link', action:'link-pr', taskId, spaceId, revision:0, pr, kind:'delivery', base:'main' });
store.applyPrRequirement({ operation:'done', action:'set-pr-handoff', taskId, spaceId, revision:0, localWorkComplete:true });
let snapshot: import('../follow/store.js').Observation = { at: Date.now(), state:'open' as 'open'|'closed', merged:false, draft:true, title:'Preview',
  checks:'PENDING', head:'a'.repeat(40), base:'main', reviews:'one', comments:'none' };
function view() {
  return store.canvasSnapshot(spaceId, () => [{ ...pr, active:true, tasks:[], standalone:true, observation:snapshot, gapAt:null }])!;
}
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width:390, height:800 } });
  page.setDefaultTimeout(8000);
  const errors:string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  const posts:unknown[] = [];
  const savedRevisions: number[] = [];
  await page.route('**/*', route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === 'POST' && !['/api/canvases', '/api/commands'].includes(path)) posts.push([path, request.postDataJSON()]);
    if (path === '/api/spaces') return route.fulfill({ json: store.listSpaces() });
    if (path === '/api/spaces/s') return route.fulfill({ json:view() });
    if (path === '/api/spaces/s/items/sample/pr-links') {
      const data = view();
      const { links, handoffs } = store.readPrRequirements(spaceId, taskId);
      return route.fulfill({ json:{ taskId, handoffs, links:links.map(link => ({
        ...link, evidence:{ ...data.prNodes![0], ...data.entries[0].delivery!.requirements[0] },
      })) } });
    }
    if (path.endsWith('/pr-refresh')) return route.fulfill({ json:{ queued:true } });
    if (path === '/api/commands') {
      savedRevisions.push(request.postDataJSON().revision);
      try { return route.fulfill({ json:applyFixtureCommand(store, request.postDataJSON()) }); }
      catch (error) { return route.fulfill({ status:409, json:{error:(error as Error).message} }); }
    }
    if (path === '/' || path.startsWith('/assets/'))
      return route.fulfill({path:(process.env.CANVAS_DIST ?? 'v2/canvas/dist') + (path === '/' ? '/index.html' : path)});
    return route.abort();
  });
  await page.goto('https://fixture.invalid/#s?task=sample');
  const pulls = page.locator('.task-pulls');
  await pulls.getByText('Draft',{exact:true}).waitFor();
  await pulls.getByText('Waiting to be marked ready for review', { exact:true }).waitFor();
  await page.locator('.task-reason').getByText(/Requires merge · Waiting to be marked ready for review/).waitFor();
  assert.equal(await page.locator('.completion-reasons').count(), 0);
  await pulls.getByText('CI · pending').waitFor();
  await page.getByRole('button',{name:'Add goal'}).click();
  const goal = page.getByRole('textbox',{name:'Goal'});
  await goal.fill('Unfinished draft');
  store.apply({ action:'set-description', operation:'concurrent', id:taskId, revision:1,
    description:{goal:'Other editor',context:'',acceptanceCriteria:'',links:[]} });
  await pulls.getByRole('button',{name:'Refresh team/project#42'}).click();
  await pulls.getByText('Refresh queued').waitFor();
  const conflict = page.locator('.field-conflict');
  await conflict.getByText('Other editor').waitFor();
  snapshot = { ...snapshot, at:Date.now(), draft:false, reviewStates:[] };
  await pulls.getByText('Waiting for review', { exact:true }).waitFor();
  snapshot = { ...snapshot, at:Date.now(), reviewStates:['APPROVED'], reviewEvidence:{
    head:snapshot.head, base:'main', decision:'APPROVED', submittedAt:snapshot.at, approvedAt:snapshot.at } };
  await pulls.getByText('Waiting for merge into main', { exact:true }).waitFor();
  const banner = page.locator('.task-reason');
  await banner.getByText('Waiting for merge into main · Not merged at last check, less than a minute ago').waitFor();
  snapshot = { ...snapshot, at:Date.now() - 6 * 60_000, reviewEvidence:{ ...snapshot.reviewEvidence!, submittedAt:1, approvedAt:1 } };
  await banner.getByText('Not merged at last check, 6 min ago').waitFor();
  assert.equal(await pulls.getByText(/Not merged at last check/).count(), 0);
  snapshot = { ...snapshot, at:Date.now(), state:'closed', draft:false, title:'Updated', checks:'SUCCESS' };
  await page.locator('.task-reason').getByText(/closed without merging/).waitFor();
  assert.equal(await banner.getByText(/Not merged at last check/).count(), 0);
  await pulls.getByText('Closed',{exact:true}).waitFor();
  await pulls.getByText('CI · passed').waitFor();
  await pulls.getByText('Updated',{exact:true}).waitFor();
  await pulls.getByText('Refresh queued').waitFor({state:'hidden'});
  snapshot = { ...snapshot, at:Date.now()-3600000 };
  await pulls.getByText('Last CI · passed').waitFor();
  await page.locator('.task-reason').getByText(/stale PR evidence/).waitFor();
  snapshot = { ...snapshot, at: Date.now(), state: 'merged', merged: true };
  await page.locator('.sheet-toolbar').getByText('Verified', { exact: true }).waitFor();
  assert.equal(await page.locator('.task-reason, .completion-reasons').count(), 0);
  assert.equal(await goal.inputValue(), 'Unfinished draft');
  assert.deepEqual(posts, [['/api/spaces/s/items/sample/pr-refresh', {repoId:pr.repoId, number:42}]]);
  // No refresh settled the conflict or wrote over the other text.
  await conflict.getByText('Other editor').waitFor();
  assert.ok(savedRevisions.every(revision => revision === 1));
  assert.equal(store.get(taskId)!.description!.goal, 'Other editor');
  await conflict.getByRole('button',{name:'Keep mine'}).click();
  await page.locator('.save-status .saved').waitFor();
  assert.equal(savedRevisions.at(-1),2);
  assert.equal(store.get(taskId)!.description!.goal, 'Unfinished draft');
  assert.deepEqual(errors,[]);
} finally {
  await browser.close();
  store.close();
}
