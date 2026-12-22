// Run against the built canvas (CANVAS_DIST) and disposable SQLite stores. Nothing contacts GitHub.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { chromium } from 'playwright';
import { FollowStore, type Observation } from '../follow/store.js';
import { openFixture } from '../server/fixture.js';
import { startFixtureServer } from '../server/server.js';

const dir = mkdtempSync(join(tmpdir(), 'task-pulls-'));
const store = openFixture(dir);
const inbox = join(dir, 'pr-inbox.sqlite');
const db = new DatabaseSync(inbox);
const follow = new FollowStore(db);
const spaceId = 'canvas', taskId = 'shared-layout', ideaId = 'inbox';
store.apply({ action: 'rename-space', operation: 'repos', spaceId, title: 'Canvas', revision: 1,
  repositories: ['team/project'] });
const nine = { repo: 'team/project', repoId: 'R_team', number: 9 };
const ten = { ...nine, number: 10 };
const url = (number: number) => 'https://github.com/team/project/pull/' + number;
const observe = (ref: typeof nine) => {
  follow.follow(ref);
  follow.observe(ref, { at: Date.now() - 100, state: 'open', head: 'a'.repeat(40), checks: 'SUCCESS', draft: false,
    merged: false, title: 'Improve release notes', base: 'main', reviews: 'private', comments: 'private', reviewStates: [], reviewFingerprints: [] } as Observation);
};
const describe = (id: string, operation: string, links: string[], pullRequest?: string) => store.apply({
  action: 'set-description', id, revision: store.get(id)!.revision, operation,
  description: { goal: '', context: '', acceptanceCriteria: '', links, pullRequest } });
describe(taskId, 'task-mentions', [url(10)], url(9));
describe(ideaId, 'idea-mentions', [url(9)]);
observe(nine);
const links = () => store.readPrRequirements(spaceId, taskId).links;
const stored = (number: number) => links().find(link => link.pr.number === number);

const { server, url: origin } = await startFixtureServer(store, resolve(process.env.CANVAS_DIST ?? 'v2/canvas/dist'), 0,
  undefined, undefined, undefined, undefined, undefined, undefined, inbox);
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const pulls = page.locator('#task-pulls');
  const button = (name: string) => pulls.getByRole('button', { name, exact: true });
  const alert = (text: RegExp) => pulls.getByRole('alert').filter({ hasText: text });
  const row = (number: number) => pulls.locator('.pull-row').filter({ hasText: 'team/project#' + number });
  const mention = (number: number) => pulls.locator('.description-pulls').getByRole('link', { name: 'team/project#' + number });
  const unsaved = () => page.locator('[data-unsaved-pr=true]').count();
  const requests = '**/api/spaces/canvas/items/shared-layout/pr-links';
  async function open(id: string) {
    await page.goto('about:blank');
    await page.goto(origin + '/#' + spaceId + '?task=' + id);
    await pulls.waitFor({ state: 'attached' });
    await pulls.evaluate(element => {
      for (let p = element.parentElement; p; p = p.parentElement) if (p instanceof HTMLDetailsElement) p.open = true;
    });
  }

  // A failed read keeps the section usable and offers a retry.
  await page.route(requests, route => route.abort());
  await open(taskId);
  await alert(/Could not load PR requirements/).waitFor();
  assert.equal(await button('Add pull request').isDisabled(), true);
  await page.unroute(requests);
  await button('Retry').click();
  await alert(/Could not load/).waitFor({ state: 'detached' });

  // Unlinked mentions stay passive references, once each.
  await mention(9).waitFor();
  await mention(10).waitFor();
  assert.equal(await pulls.locator('.pull-row').count(), 0);
  assert.equal(await unsaved(), 0);

  // A new PR waits for the host. The observed target requires explicit confirmation.
  const host = '**/api/spaces/canvas/items/shared-layout/github';
  const attempts: Record<string, unknown>[] = [];
  await page.route(host, route => {
    const command = route.request().postDataJSON();
    attempts.push(command);
    return route.continue();
  });
  await button('Add pull request').click();
  const input = pulls.getByRole('textbox', { name: 'Pull request', exact: true });
  const submit = button('Link PR');
  await input.fill('nope');
  await alert(/Enter a GitHub pull request URL/).waitFor();
  assert.equal(await submit.isDisabled(), true);
  assert.equal(await unsaved(), 1);
  await input.fill(url(11));
  await submit.click();
  await pulls.locator('button:enabled').filter({ hasText: 'Retry' }).waitFor();
  const acquired = { ref: { ...nine, number: 11 }, observation: { ...follow.get(nine)!.observation, base: 'release' } };
  db.prepare('UPDATE pr_lookups SET result=? WHERE number=11').run(JSON.stringify(acquired));
  await button('Retry').click();
  await pulls.getByText(/Confirm delivery to/).waitFor();
  assert.deepEqual(attempts[1], attempts[0]);
  await button('Confirm delivery').click();
  await row(11).getByText('Waiting for review').waitFor();
  assert.equal(stored(11)?.base, 'release');
  assert.deepEqual(attempts[2], { ...attempts[0], base: 'release' });
  await page.unroute(host);
  await button('Remove team/project#11').click();
  await button('Confirm removal').click();
  await row(11).waitFor({ state: 'detached' });

  // An unconfirmed write is replayed with its original operation.
  await button('Add pull request').click();
  await button('Use team/project#10').click();
  assert.equal(await input.inputValue(), url(10));
  observe(ten);
  await pulls.getByRole('combobox', { name: 'Requirement', exact: true }).selectOption('tracking');
  const operations: string[] = [];
  await page.route(requests, route => {
    if (route.request().method() !== 'POST') return route.continue();
    operations.push(route.request().postDataJSON().operation);
    return operations.length === 1 ? route.abort() : route.continue();
  });
  await submit.click();
  await alert(/Not confirmed/).waitFor();
  assert.equal(stored(10), undefined);
  await submit.click();
  await row(10).getByText('Tracking only').waitFor();
  await page.unroute(requests);
  assert.equal(operations.length, 2);
  assert.equal(operations[0], operations[1]);
  assert.equal(stored(10)?.kind, 'tracking');
  await mention(10).waitFor({ state: 'detached' });
  assert.equal(await unsaved(), 0);

  // A passive mention converts to a delivery requirement, merge by default.
  await button('Add pull request').click();
  await button('Use team/project#9').click();
  await submit.click();
  await button('Confirm delivery').click();
  await row(9).getByText('Waiting for review').waitFor();
  await row(9).getByText('CI · passed').waitFor();
  await row(9).getByText('Ready for review').waitFor();
  await row(9).getByText('Improve release notes').waitFor();
  assert.equal(await row(9).getByText(/\d reviews?/).count(), 0);
  assert.equal(await pulls.getByRole('link', { name: 'team/project#9' }).count(), 1);
  assert.equal(await row(9).getByRole('link').getAttribute('href'), url(9));
  assert.equal(await pulls.locator('.description-pulls').count(), 0);
  const delivery = stored(9)!;
  assert.deepEqual([delivery.kind, delivery.condition, delivery.base, delivery.revision], ['delivery', 'merge', 'main', 1]);
  assert.equal(store.get(taskId)?.description?.pullRequest, url(9));

  // The handoff is its own explicit action.
  await button('Mark local work complete').click();
  await pulls.getByText('Local work marked complete').waitFor();
  assert.equal(store.readPrRequirements(spaceId, taskId).handoffs[0].localWorkComplete, true);
  await button('Reopen local work').waitFor();

  // Inline edit: a rejected condition keeps the draft, then tracking saves.
  await button('Edit requirement for team/project#9').click();
  const requirement = pulls.getByRole('combobox', { name: 'Requirement for team/project#9', exact: true });
  const save = button('Save');
  assert.equal(await save.isDisabled(), true);
  await requirement.selectOption('checks');
  assert.equal(await unsaved(), 1);
  await save.click();
  await alert(/check-required/).waitFor();
  assert.equal(stored(9)?.condition, 'merge');
  await requirement.selectOption('tracking');
  await save.click();
  await row(9).getByText('Tracking only').waitFor();
  assert.deepEqual([stored(9)?.kind, stored(9)?.revision], ['tracking', 2]);

  // Stale guard: a link changed elsewhere cannot be saved from an old draft.
  await button('Edit requirement for team/project#10').click();
  await pulls.getByRole('combobox', { name: 'Requirement for team/project#10', exact: true }).selectOption('merge');
  store.applyPrRequirement({ action: 'unlink-pr', operation: 'elsewhere', spaceId, taskId, revision: 1,
    pr: { forge: 'github.com', repoId: ten.repoId, number: 10 } });
  await save.click();
  await alert(/This PR link changed/).waitFor();
  assert.equal(await save.isDisabled(), true);
  assert.equal(stored(10)?.removed, true);
  await button('Cancel').click();
  await row(10).waitFor({ state: 'detached' });
  await mention(10).waitFor();

  // Removal needs an explicit confirmation and restores the passive mention.
  await button('Remove team/project#9').click();
  await pulls.getByText('Stop tracking team/project#9 for this task in every space?').waitFor();
  assert.equal(stored(9)?.removed, false);
  await button('Cancel').click();
  await row(9).waitFor();
  await button('Remove team/project#9').click();
  await button('Confirm removal').click();
  await row(9).waitFor({ state: 'detached' });
  await mention(9).waitFor();
  assert.equal(stored(9)?.removed, true);
  assert.equal(await unsaved(), 0);

  // A removed link is reattached from its tombstone revision.
  await button('Add pull request').click();
  await button('Use team/project#9').click();
  await submit.click();
  await button('Confirm delivery').click();
  await row(9).getByText('Waiting for review').waitFor();
  assert.deepEqual([stored(9)?.condition, stored(9)?.removed, stored(9)?.revision], ['merge', false, 4]);

  // An empty task can receive an add request before the initial link read completes.
  await page.setViewportSize({ width: 390, height: 820 });
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/spaces/canvas/items/keyboard/pr-links', async route => {
    await pending;
    await route.continue();
  });
  await page.goto('about:blank');
  await page.goto(origin + '/#canvas?task=keyboard');
  const add = page.getByRole('button', { name: 'Add relationship', exact: true });
  await add.click();
  await page.getByRole('button', { name: 'Add pull request', exact: true }).click();
  assert.equal(await pulls.count(), 0);
  release();
  await pulls.getByRole('textbox', { name: 'Pull request' }).waitFor();
  await button('Cancel').click();
  await pulls.waitFor({ state: 'detached' });

  // The fixture substitutes provider observations, leaving the host, SQLite
  // operation binding, sheet and graph refresh on the production paths.
  const taskBefore = store.get('keyboard');
  await add.click();
  await page.getByRole('button', { name: 'Add issue', exact: true }).click();
  const issues = page.locator('#task-issues');
  const issueButton = (name: string) => issues.getByRole('button', { name, exact: true });
  const field = issues.getByRole('textbox');
  await field.fill(url(12));
  assert.equal(await issueButton('Link issue').isDisabled(), true);
  await field.fill('https://github.com/team/project/issues/12');
  await issueButton('Link issue').click();
  await issues.getByText(/Waiting for GitHub/).waitFor();
  const observeIssue = (state: string, reason?: string) => db.prepare(
    'UPDATE issue_sources SET repoId=?, snapshot=?, generation=generation+1 WHERE number=12'
  ).run(nine.repoId, JSON.stringify({ title: 'Layout issue', state, reason, labels: ['ui'], assignees: [],
    at: Date.now(), comments: 'none' }));
  observeIssue('open');
  await issueButton('Retry').click();
  await issues.getByText('Open · Tracking only').waitFor();
  await page.locator('.issue-node').waitFor({ state: 'attached' });
  await issueButton('Refresh issue team/project#12').click();
  await issues.getByText(/Waiting for GitHub/).waitFor();
  observeIssue('closed', 'not_planned');
  await issueButton('Retry').click();
  await issues.getByText('Closed · not planned · Tracking only').waitFor();
  await issueButton('Remove issue team/project#12').click();
  await issueButton('Confirm removal').click();
  await issues.waitFor({ state: 'detached' });
  await page.locator('.issue-node').waitFor({ state: 'detached' });
  assert.deepEqual(store.get('keyboard'), taskBefore);

  // Ideas show passive references only.
  await open(ideaId);
  await mention(9).waitFor();
  assert.equal(await button('Add pull request').count(), 0);
  assert.equal(await pulls.locator('.pull-row').count(), 0);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  server.close();
  db.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
