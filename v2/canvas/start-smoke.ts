import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { chromium, type Page } from 'playwright';
import { acceptReport } from '../server/machines.js';
import type { Dispatcher } from '../server/dispatch.js';
import { openFixture } from '../server/fixture.js';
import { startFixtureServer } from '../server/server.js';

// LLP 0026 qualification on the canvas. Invented spaces, tasks and machines.
// No real machine is involved: dispatchers and attempts are seeded through the
// store. SHOTS=DIR also saves screenshots.
// @ref LLP 0026#qualification
const minute = 60_000;
const now = Date.now();
const directory = mkdtempSync(join(tmpdir(), 'ledger-start-smoke-'));
const store = openFixture(directory);
const db = new DatabaseSync(join(directory, 'planning.sqlite'));
const grants = join(directory, 'planning-grants.json');
writeFileSync(grants, JSON.stringify({
  studio: { access: 'machine-report', name: 'Studio Mac', publicKey: '', expiresAt: now + 1000 * minute },
  mini: { access: 'machine-report', name: 'Old Mini', publicKey: '', expiresAt: now + 1000 * minute },
}));
for (const key of ['studio', 'mini']) acceptReport(grants, { keyId: key, sentAt: now, report: { version: '1.0.0', runs: 0, profiles: [] } }, now);

let operation = 0;
const op = () => 'smoke-' + ++operation;
store.apply({ action: 'create-space', spaceId: 'shop', title: 'Shop', operation: op(), repositories: ['demo/shop'] });
const task = (id: string, title: string) => store.createAndPlace({ action: 'create', id, title, kind: 'task', operation: op() }, 'shop', op());
task('fresh', 'Add a size guide to the product page');
task('phone', 'Show prices in the local currency');
task('base', 'Move the catalogue to the new API');
task('ready', 'Show stock levels from the new API');
task('unknown', 'Resize the product photos');
task('mode', 'Translate the checkout');
task('failed', 'Add gift wrapping');
task('recent', 'Send a receipt by email');
store.apply({ action: 'add-dependency', taskId: 'ready', dependsOn: 'base', revision: 0, operation: op() });
store.report({ spaceId: 'shop', itemId: 'base', revision: 0, agent: 'Claude', stage: 'Verified', note: 'Done' });

const fresh = (at: number): Dispatcher => ({ installation: 'studio', name: 'Studio Mac', reachedAt: at,
  repositories: [{ repository: 'demo/shop', defaultBranch: 'main' }],
  adapters: [{ adapter: 'claude-cli', qualified: true, providers: [{ provider: 'anthropic', models: ['claude-opus-5-5'] }],
    modes: [{ mode: 'acceptEdits', allows: 'Edits files in its worktree. Asks before it runs commands.' },
      { mode: 'bypassPermissions', allows: 'Runs any command without asking.' }] }] });
const second: Dispatcher = { ...fresh(now), installation: 'build', name: 'Build box' };
let machines: Dispatcher[] = [fresh(Date.now())];
const dispatchers = () => machines;
const choice = { installation: 'studio', repository: 'demo/shop', base: 'main', adapter: 'claude-cli', provider: 'anthropic', model: 'claude-opus-5-5', mode: 'acceptEdits' };

// Attempts in past states, made at a time in the past through the store.
let sheets = 0;
function seed(id: string, at: number) {
  const sheet = 'smoke-sheet-' + String(++sheets).padStart(8, '0');
  const opened = store.openStartSheet('shop', id, sheet, undefined, at);
  store.dispatchStart({ space: 'shop', task: id, action: opened.action, sheet, prompt: opened.prompt.revision,
    press: 'smoke-press-' + String(sheets).padStart(8, '0'), choice, confirmations: [], by: 'operator' }, () => true, undefined, at);
  return opened.action;
}
const unknownAction = seed('unknown', now - 20 * minute);
store.claimStarts('studio', undefined, now - 20 * minute);
const modeAction = seed('mode', now - 30 * minute);
store.claimStarts('studio', undefined, now - 30 * minute + 1);
// Never picked up.
seed('failed', now - 30 * minute + 3);
store.recordStartResult('studio', { action: modeAction, attempt: 1, state: 'delivered',
  receipt: { thread: 'thread-41', mode: 'bypassPermissions', link: 'https://example.test/thread/41' } }, now - 30 * minute + 2);
// Delivered just under 10 minutes ago: the lead changes by itself. The steps
// before it take about 11 seconds, so the change must come well after that.
const early = 30_000;
const recentAction = seed('recent', now - 10 * minute + early);
store.claimStarts('studio', undefined, now - 10 * minute + early + 1);
store.recordStartResult('studio', { action: recentAction, attempt: 1, state: 'delivered', receipt: { thread: 'thread-42', mode: 'acceptEdits' } },
  now - 10 * minute + early + 2);

const { server, url } = await startFixtureServer(store, process.env.CANVAS_DIST ?? 'v2/canvas/dist', 0, undefined, undefined, undefined, undefined,
  undefined, undefined, undefined, undefined, undefined, grants, undefined, undefined, dispatchers);
const browser = await chromium.launch();
const errors: string[] = [];
const shots: string[] = [];
async function shoot(page: Page, name: string) {
  if (!process.env.SHOTS) return;
  mkdirSync(process.env.SHOTS, { recursive: true });
  const path = join(process.env.SHOTS, name + '.png');
  await page.screenshot({ path });
  shots.push(path);
}
async function open(options: Parameters<typeof browser.newPage>[0], hash: string) {
  const page = await browser.newPage({ deviceScaleFactor: 2, ...options });
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(url + '/#' + hash);
  await page.locator('.app[aria-busy=false]').waitFor();
  return page;
}
async function go(page: Page, hash: string) {
  await page.goto('about:blank');
  await page.goto(url + '/#' + hash);
  await page.locator('.app[aria-busy=false]').waitFor();
}
const actions = (id: string) => store.startActions({ space: 'shop', task: id });
const legends = (page: Page) => page.locator('.start-sheet legend').allTextContents();
const closedRequests = () => Number(db.prepare("SELECT count(*) AS n FROM dispatch_actions WHERE kind='request' AND closed IS NOT NULL").get()!.n);

try {
  const page = await open({ viewport: { width: 1280, height: 900 } }, 'shop?task=fresh');
  const sheet = page.locator('.item-sheet[open]');
  const lead = sheet.locator('.lead-box');
  await lead.getByRole('heading', { name: 'Not started' }).waitFor();
  // Who gets Start: a new task's one button opens the sheet, and nothing is dispatched.
  await lead.getByRole('button', { name: 'Start…' }).click();
  const start = page.locator('dialog.start-sheet[open]');
  await start.getByText('Studio Mac').waitFor();
  assert.deepEqual(await legends(page), ['1 · Machine', '2 · What it will use', '3 · Base', '4 · Prompt']);
  assert.deepEqual(actions('fresh'), []);
  assert.ok(await start.getByRole('radio', { name: /Studio Mac/ }).isChecked(), 'the only machine is suggested');
  assert.ok(await start.getByText('Edits files in its worktree. Asks before it runs commands.').isVisible());
  assert.ok(await start.getByRole('radio', { name: /acceptEdits/ }).isChecked(), 'the narrowest mode is the default');
  await start.getByRole('textbox', { name: 'Your note' }).fill('Use the sizes from the spreadsheet.');
  await start.getByText(/revision 2/).waitFor();
  await shoot(page, 'start-sheet-desktop');
  // The machine goes quiet before the press: the refusal names check 4, and nothing starts.
  machines = [fresh(Date.now() - 5 * minute)];
  await start.getByRole('button', { name: 'Start', exact: true }).click();
  await start.getByRole('alert').getByText(/^Nothing was started\. Check 4 failed, the machine still offers this choice: The machine no longer offers this choice\./).waitFor();
  assert.deepEqual(actions('fresh'), []);
  await shoot(page, 'start-sheet-refused');
  // Cancel sends the close request.
  const closed = closedRequests();
  await start.getByRole('button', { name: 'Cancel' }).click();
  await start.waitFor({ state: 'detached' });
  await page.waitForFunction(() => true);
  for (let i = 0; i < 20 && closedRequests() === closed; i++) await page.waitForTimeout(100);
  assert.equal(closedRequests(), closed + 1);

  // Two machines and no suggestion: Start asks for a machine first.
  machines = [fresh(Date.now()), { ...second, reachedAt: Date.now() }];
  await sheet.getByRole('button', { name: 'More task actions' }).click();
  await sheet.locator('.task-menu').getByRole('button', { name: 'Start…' }).click();
  await start.getByText('No machine is suggested. Choose one.').waitFor();
  await start.getByRole('button', { name: 'Start', exact: true }).click();
  await start.getByText('Choose a machine first.').waitFor();
  assert.deepEqual(actions('fresh'), []);
  await start.getByRole('radio', { name: /Studio Mac/ }).check();
  // A note changed and changed back before it is saved leaves nothing to wait for.
  const noteBox = start.getByRole('textbox', { name: 'Your note' });
  const savedNote = await noteBox.inputValue();
  await noteBox.fill(savedNote + ' Also the colours.');
  await noteBox.fill(savedNote);
  const settled = (has: string, lacks?: string) => page.waitForFunction(([has, lacks]) => {
    const summary = document.querySelector('.start-sheet summary')?.textContent ?? '';
    const prompt = document.querySelector('.start-sheet pre')?.textContent ?? '';
    return !summary.includes('saving') && prompt.includes(has) && !(lacks && prompt.includes(lacks));
  }, [has, lacks] as const);
  await page.waitForTimeout(700);
  await settled(savedNote);
  const startButton = start.getByRole('button', { name: 'Start', exact: true });
  const ask = start.locator('.start-status');
  const noteSteps = '**/items/fresh/start';
  const isNote = (route: import('playwright').Route) => route.request().postDataJSON()?.step === 'note';
  // A note changed back while its save is in flight still waits for that save.
  let release!: () => void;
  const sent = new Promise<void>(resolve => void page.route(noteSteps, async route => {
    if (!isNote(route)) return route.fallback();
    resolve();
    await new Promise<void>(go => release = go);
    await route.fallback();
  }));
  await noteBox.fill(savedNote + ' Hold this.');
  await sent;
  await noteBox.fill(savedNote);
  await page.waitForTimeout(700);
  await startButton.click();
  await ask.getByText('Wait until the note is saved.').waitFor();
  assert.deepEqual(actions('fresh'), []);
  release();
  await page.unroute(noteSteps);
  await settled(savedNote, 'Hold this.');
  assert.equal(await ask.textContent(), '', 'the wait message goes once the save is done');
  // A save that fails: Start is refused, the box keeps the text, and Retry saves it.
  await page.route(noteSteps, route => isNote(route) ? route.abort() : route.fallback());
  const unsavedNote = savedNote + ' Not saved yet.';
  await noteBox.fill(unsavedNote);
  await page.waitForTimeout(700);
  await page.waitForFunction(() => !document.querySelector('.start-sheet summary')?.textContent?.includes('saving'));
  await startButton.click();
  await page.waitForTimeout(500);
  assert.deepEqual(actions('fresh'), [], 'Start is refused while the note is not saved');
  await ask.getByText('The note is not saved. Retry, or change it back.').waitFor();
  assert.equal(await noteBox.inputValue(), unsavedNote);
  const problem = start.locator('.start-note-problem');
  await problem.getByText(/^Not saved\./).waitFor();
  await page.unroute(noteSteps);
  await problem.getByRole('button', { name: 'Retry' }).click();
  await problem.waitFor({ state: 'detached' });
  assert.ok(await noteBox.evaluate(box => document.activeElement === box), 'Retry leaves focus in the note box');
  await settled(unsavedNote);
  assert.equal(await noteBox.inputValue(), unsavedNote);
  const revision = async () => Number((await start.locator('summary').textContent())!.match(/revision (\d+)/)![1]);
  const hostRevision = () => Number(db.prepare('SELECT max(revision) AS n FROM dispatch_prompts WHERE action = (SELECT action FROM dispatch_prompts ORDER BY rowid DESC LIMIT 1)').get()!.n);
  const idle = () => page.waitForFunction(() => !document.querySelector('.start-sheet summary')?.textContent?.includes('saving'));
  // A save the host made whose answer was lost: the sheet catches up, and the next edit saves.
  await page.route(noteSteps, async route => {
    if (!isNote(route)) return route.fallback();
    await route.fetch();
    await route.abort();
  });
  const lostNote = unsavedNote + ' Answer lost.';
  await noteBox.fill(lostNote);
  await page.waitForTimeout(700);
  await idle();
  await page.unroute(noteSteps);
  await page.waitForTimeout(300);
  assert.equal(await problem.count(), 0, 'a save the host made is not reported as not saved');
  assert.equal(await revision(), hostRevision(), 'the sheet uses the revision the host has');
  const afterLost = lostNote + ' Then more.';
  await noteBox.fill(afterLost);
  await page.waitForTimeout(700);
  await idle();
  assert.equal(await problem.count(), 0, 'the next edit saves');
  await settled(afterLost);
  // Changed back during a save that then fails: nothing is unsaved.
  let drop!: () => void;
  const held = new Promise<void>(resolve => void page.route(noteSteps, async route => {
    if (!isNote(route)) return route.fallback();
    resolve();
    await new Promise<void>(go => drop = go);
    await route.abort();
  }));
  await noteBox.fill(afterLost + ' Dropped.');
  await held;
  await noteBox.fill(afterLost);
  drop();
  await idle();
  await page.unroute(noteSteps);
  await page.waitForTimeout(300);
  assert.equal(await problem.count(), 0, 'a failed save of text no longer in the box is not reported');
  // A slow save and a newer edit: the newer text is saved after it, and nothing is reported.
  let slow!: () => void;
  let first = true;
  const slowSent = new Promise<void>(resolve => void page.route(noteSteps, async route => {
    if (!isNote(route) || !first) return route.fallback();
    first = false;
    resolve();
    await new Promise<void>(go => slow = go);
    await route.fallback();
  }));
  await noteBox.fill(afterLost + ' Slow.');
  await slowSent;
  const finalNote = afterLost + ' Newest.';
  await noteBox.fill(finalNote);
  await page.waitForTimeout(1000);
  slow();
  await idle();
  await page.unroute(noteSteps);
  await page.waitForTimeout(300);
  assert.equal(await problem.count(), 0, 'an older save never reports over a newer one');
  await settled(finalNote);
  assert.equal(await ask.textContent(), '');
  // Two presses while the start is in flight send one start, with the saved note.
  // The second submit lands before the button can be disabled, as a quick Enter can.
  let starts = 0;
  const countStarts = (request: import('playwright').Request) => {
    if (request.url().endsWith('/items/fresh/start') && request.postDataJSON()?.step === 'start') starts++;
  };
  page.on('request', countStarts);
  await start.locator('form').evaluate(form => { (form as HTMLFormElement).requestSubmit(); (form as HTMLFormElement).requestSubmit(); });
  await start.waitFor({ state: 'detached' });
  assert.equal(actions('fresh').length, 1);
  page.off('request', countStarts);
  assert.equal(starts, 1, 'a double press sends one start');
  assert.equal(actions('fresh')[0].attempts.length, 1, 'a double press starts once');
  const used = actions('fresh')[0].attempts[0].prompt.revision;
  assert.equal(db.prepare('SELECT note FROM dispatch_prompts WHERE action = ? AND revision = ?').get(actions('fresh')[0].id, used)!.note, finalNote);
  // The panel stays on the task, now on the attempt row.
  await lead.getByRole('heading', { name: 'Starting on Studio Mac' }).waitFor();
  assert.equal(actions('fresh')[0].attempts[0].state, 'dispatched');
  assert.equal(await sheet.getByRole('button', { name: 'More task actions' }).count(), 1);
  await sheet.getByRole('button', { name: 'More task actions' }).click();
  assert.equal(await sheet.locator('.task-menu').getByRole('button', { name: 'Start…' }).count(), 0, 'no Start while an attempt is open');
  await page.keyboard.press('Escape');
  await shoot(page, 'lead-dispatched');

  // Lead words of each state, and Open the attempt.
  await go(page, 'shop?task=failed');
  await lead.getByRole('heading', { name: 'The start failed' }).waitFor();
  await lead.getByText('Studio Mac did not pick up the start in time.').waitFor();
  assert.ok(await lead.getByRole('button', { name: 'Start…' }).isVisible());
  await go(page, 'shop?task=unknown');
  await lead.getByRole('heading', { name: 'Did the agent start?' }).waitFor();
  await lead.getByRole('button', { name: 'Started or not…' }).click();
  await page.waitForFunction(() => document.activeElement?.id.startsWith('attempt-act-'));
  assert.ok(await sheet.locator('details[data-details="run"]').evaluate(el => (el as HTMLDetailsElement).open));
  await sheet.getByRole('radio', { name: 'Started', exact: true }).waitFor();
  await shoot(page, 'run-details-unknown');
  await go(page, 'shop?task=mode');
  await lead.getByRole('heading', { name: "Check the agent's mode" }).waitFor();
  await lead.getByText(/Also: No first report from the agent\./).waitFor();
  await lead.getByRole('button', { name: 'Open the attempt' }).click();
  const attempt = sheet.locator('li.attempt').first();
  await attempt.getByText('Thread thread-41').first().waitFor();
  await attempt.getByText('Asked for acceptEdits, runs in bypassPermissions').waitFor();
  await attempt.getByText('Studio Mac started the agent').waitFor();
  await shoot(page, 'run-details-mode');
  // At ten minutes the lead changes without a reload.
  await go(page, 'shop?task=recent');
  assert.ok(Date.now() < now + early - 2000, `the recent task is shown before its lead changes (${Date.now() - now} ms in)`);
  await lead.getByRole('heading', { name: "Waiting for the agent's first report" }).waitFor();
  await lead.getByRole('heading', { name: 'No first report from the agent' }).waitFor({ timeout: 40_000 });

  // The inbox: each task once, with "and n more", answers with undo.
  await page.goto(url + '/#shop');
  await page.locator('.app[aria-busy=false]').waitFor();
  await page.getByRole('button', { name: /^Inbox/ }).click();
  const inbox = page.getByRole('complementary', { name: 'Inbox' });
  const needs = inbox.getByRole('region', { name: /^Needs you/ });
  await needs.getByText("Check the agent's mode and 1 more").waitFor();
  assert.equal(await needs.locator('.inbox-title', { hasText: 'Translate the checkout' }).count(), 1);
  await needs.getByText('Did the agent start?').waitFor();
  assert.match(await needs.locator('li', { hasText: 'Translate the checkout' }).innerText(), /Studio Mac · /);
  assert.equal(await needs.getByRole('link', { name: 'Open thread: Translate the checkout' }).getAttribute('href'), 'https://example.test/thread/41');
  await shoot(page, 'inbox-needs');
  await needs.getByRole('button', { name: 'Accept the mode: Translate the checkout' }).click();
  await needs.getByText('No first report from the agent, 10 minutes after the start').first().waitFor();
  const kinds = (action: string) => store.startActions({ space: 'shop' }).find(a => a.id === action)!.attempts[0].events.map(e => e.kind);
  assert.ok(kinds(modeAction).includes('accepted mode'));
  await needs.getByRole('button', { name: 'Done: Translate the checkout' }).click();
  await needs.locator('li', { hasText: 'Translate the checkout' }).waitFor({ state: 'detached' });
  assert.equal(kinds(modeAction).at(-1), 'no arrival done');
  await page.locator('.undo-notice').getByRole('button', { name: 'Undo' }).click();
  await needs.locator('li', { hasText: 'Translate the checkout' }).waitFor();
  assert.equal(kinds(modeAction).at(-1), 'no arrival undone');
  // Unknown rows open the attempt instead of answering.
  await needs.getByRole('button', { name: 'Open the attempt: Resize the product photos' }).click();
  await page.waitForFunction(id => document.activeElement?.id === id, `attempt-${unknownAction}-1`);
  await page.keyboard.press('Escape');
  await inbox.waitFor();

  // A ready row: Start opens the sheet over the task; Cancel returns focus to the row.
  const ready = inbox.getByRole('region', { name: /^Ready to start/ });
  // The copy control records a copy event that the sheet warns about, also through its fallback box.
  await ready.getByRole('button', { name: 'Copy for agent: Show stock levels from the new API' }).click();
  await ready.getByRole('button', { name: 'Start: Show stock levels from the new API' }).click();
  await start.getByText(/This task's reference was copied in the last hour \(copy for agent in the inbox\)/).waitFor();
  assert.deepEqual(await legends(page), ['1 · Machine', '2 · What it will use', '3 · Base', '4 · Prompt', '5 · Warnings']);
  assert.ok(await page.locator('.item-sheet[open]').getByRole('heading', { name: /Show stock levels/ }).count() >= 0);
  await shoot(page, 'start-sheet-from-inbox');
  await start.getByRole('button', { name: 'Cancel' }).click();
  await inbox.waitFor();
  await page.waitForFunction(() => (document.activeElement as HTMLElement | null)?.dataset.inboxRow === 'ready');
  await page.keyboard.press('Escape');

  // Activity: one entry per event, none folded.
  await page.getByRole('button', { name: 'Activity' }).click();
  const activity = page.getByRole('complementary', { name: 'Activity' });
  await activity.getByText('picked up the start').first().waitFor();
  await activity.getByText('You accepted the agent’s mode').or(activity.getByText("accepted the agent's mode")).first().waitFor();
  assert.equal(await activity.locator('details summary', { hasText: 'earlier' }).count(), 0);
  await shoot(page, 'activity');
  await page.keyboard.press('Escape');

  // Machines: the dispatcher facts, and a machine without a dispatcher says so.
  await page.getByRole('button', { name: 'Machines' }).click();
  const panel = page.getByRole('complementary', { name: 'Machines' });
  await panel.getByText('Studio Mac').first().click();
  await panel.getByText('Old Mini').first().click();
  await panel.getByText(/^Installed · reached Ledger/).first().waitFor();
  await panel.getByText('demo/shop').first().waitFor();
  await panel.getByText('claude-cli').first().waitFor();
  await panel.getByText('No dispatcher is installed, so Start cannot use this machine').waitFor();
  await shoot(page, 'machines');

  // Not started: the lookup request, its answer, and the refusals. The
  // dispatcher's replies are seeded through the store's signed poll.
  // @ref LLP 0026#machines-and-run--details
  const attemptOf = () => actions('unknown')[0].attempts[0];
  const lookups = () => attemptOf().events.filter(e => e.kind === 'lookup requested').length;
  let sentAt = Date.now();
  const reply = (inFlight: boolean, findings: string[]) => store.pollStarts('smoke-poll', sentAt = Math.max(sentAt + 1, Date.now()), 'studio', { lookups: [{ action: unknownAction,
    attempt: 1, request: attemptOf().lookup!.request, inFlight, findings: [{ attempt: 1, findings }] }] }, undefined, sentAt);
  const notStartedBox = sheet.locator('.attempt-not-started');
  async function openUnknown(target: Page) {
    await target.locator('.item-sheet[open] .lead-box').getByRole('button', { name: 'Started or not…' }).click();
    const radio = target.locator('.item-sheet[open]').getByRole('radio', { name: 'Not started' });
    if (!await radio.isChecked()) await radio.check();
  }
  async function phoneShot(name: string, text: string | RegExp) {
    const phone = await open({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }, 'shop?task=unknown');
    await openUnknown(phone);
    const box = phone.locator('.item-sheet[open] .attempt-not-started');
    await box.getByText(text).waitFor();
    await box.scrollIntoViewIfNeeded();
    assert.ok(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no sideways scroll at 390');
    await shoot(phone, name + '-390');
    await phone.close();
  }
  await go(page, 'shop?task=unknown');
  await openUnknown(page);
  await notStartedBox.getByText('Ledger first asks Studio Mac whether the start is still running, and to look for the agent again.').waitFor();
  assert.equal(await sheet.getByRole('button', { name: 'Record the answer' }).count(), 0);
  assert.equal(lookups(), 0);
  await shoot(page, 'not-started-ask');
  await phoneShot('not-started-ask', /^Ledger first asks Studio Mac/);
  // A question sent elsewhere that the machine never answered.
  store.requestStartLookup(unknownAction, 1, 'operator', Date.now() - 3 * minute);
  await go(page, 'shop?task=unknown');
  await openUnknown(page);
  await notStartedBox.getByText('Studio Mac has not answered in 2 minutes. It may be asleep or offline. You can ask again.').waitFor();
  await shoot(page, 'not-started-silent');
  await phoneShot('not-started-silent', /has not answered in 2 minutes/);
  await notStartedBox.getByRole('button', { name: 'Ask again' }).click();
  await notStartedBox.getByText(/^Waiting for Studio Mac to answer\./).waitFor();
  assert.equal(lookups(), 2);
  await shoot(page, 'not-started-waiting');
  await phoneShot('not-started-waiting', /^Waiting for Studio Mac to answer\./);
  // A call still in flight: refused, and the operator can ask again later.
  reply(true, []);
  await notStartedBox.getByText('Studio Mac is still starting the agent, so Not started cannot be recorded. Wait for its result, or ask again later.').waitFor();
  assert.equal(await notStartedBox.getByRole('button', { name: 'Record Not started' }).count(), 0);
  await shoot(page, 'not-started-in-flight');
  await phoneShot('not-started-in-flight', /is still starting the agent/);
  await notStartedBox.getByRole('button', { name: 'Ask again' }).click();
  await notStartedBox.getByText(/^Waiting for Studio Mac to answer\./).waitFor();
  // Nothing in flight: the findings, the warning, and a confirmation first.
  reply(false, ['no thread with the marker']);
  await notStartedBox.getByText(/^Studio Mac answered .*\. Nothing is still running\. What it found:$/).waitFor();
  await notStartedBox.getByText('Attempt 1: no thread with the marker').waitFor();
  await notStartedBox.getByText('A lookup that finds nothing is not proof that nothing started. Check the machine yourself if you can.').waitFor();
  const record = notStartedBox.getByRole('button', { name: 'Record Not started' });
  assert.ok(await record.isDisabled(), 'Record waits for the confirmation');
  await shoot(page, 'not-started-confirm');
  await phoneShot('not-started-confirm', 'Attempt 1: no thread with the marker');
  // A newer question from elsewhere makes the answer stale.
  const confirm = notStartedBox.getByRole('checkbox', { name: 'I checked, and the agent did not start' });
  await confirm.check();
  store.requestStartLookup(unknownAction, 1, 'operator');
  await notStartedBox.getByRole('alert').getByText('A newer question was sent to the machine, so this answer is out of date. Wait for the answer to the newer one.').waitFor();
  await notStartedBox.getByText(/^Waiting for Studio Mac to answer\./).waitFor();
  await shoot(page, 'not-started-stale');
  reply(false, []);
  await notStartedBox.getByText('Attempt 1: found nothing').waitFor();
  assert.ok(!await confirm.isChecked(), 'the confirmation was for the stale answer');
  // The host refuses a confirmation of an answer that a newer request made stale.
  await confirm.check();
  await page.route('**/actions', route => route.abort());
  store.requestStartLookup(unknownAction, 1, 'operator');
  await record.click();
  await sheet.locator('li.attempt').first().getByRole('alert').getByText('A newer question was sent to the machine, so this answer is out of date.', { exact: false }).last().waitFor();
  assert.equal(attemptOf().state, 'unknown');
  await shoot(page, 'not-started-refused');
  await page.unroute('**/actions');
  await notStartedBox.getByText(/^Waiting for Studio Mac to answer\./).waitFor();
  reply(false, []);
  await notStartedBox.getByText('Attempt 1: found nothing').waitFor();
  await confirm.check();
  await record.click();
  await lead.getByRole('heading', { name: 'You said it did not start' }).waitFor();
  assert.equal(attemptOf().state, 'failed');
  assert.deepEqual(attemptOf().reason, { kind: 'not started' });
  assert.deepEqual(attemptOf().evidence.find(e => e.kind === 'findings')?.findings, []);
  await sheet.locator('li.attempt').first().getByText('said the agent did not start').waitFor();
  await shoot(page, 'not-started-recorded');
  await page.close();

  // The Start sheet on a phone and at 680 px, in the same order, without sideways scrolling.
  machines = [fresh(Date.now())];
  for (const width of [390, 680]) {
    const phone = await open({ viewport: { width, height: 844 }, hasTouch: true, isMobile: width < 680 }, 'shop?task=phone');
    const phoneSheet = phone.locator('.item-sheet[open]');
    await phoneSheet.locator('.lead-box').getByRole('button', { name: 'Start…' }).click();
    const sheetBox = phone.locator('dialog.start-sheet[open]');
    await sheetBox.getByText('Studio Mac').waitFor();
    assert.deepEqual(await legends(phone), ['1 · Machine', '2 · What it will use', '3 · Base', '4 · Prompt']);
    const fits = await sheetBox.evaluate(el => {
      const body = el.querySelector('.start-body')!;
      return el.getBoundingClientRect().left >= 0 && el.getBoundingClientRect().right <= innerWidth + 0.5 && body.scrollWidth <= body.clientWidth;
    });
    assert.ok(fits, 'the sheet fits at ' + width);
    await shoot(phone, 'start-sheet-' + width);
    await sheetBox.getByRole('button', { name: 'Cancel' }).click();
    await sheetBox.waitFor({ state: 'detached' });
    if (width === 390) {
      const board = await open({ viewport: { width, height: 844 }, hasTouch: true, isMobile: true }, 'shop');
      await board.getByRole('button', { name: /^Inbox/ }).first().tap();
      const phoneInbox = board.getByRole('complementary', { name: 'Inbox' });
      assert.equal(await phoneInbox.getByRole('button', { name: 'Start: Show stock levels from the new API' }).innerText(), 'Start');
      await shoot(board, 'inbox-phone');
      await board.close();
    }
    await phone.close();
  }
  assert.deepEqual(errors, []);
  console.log('Start smoke passed' + (shots.length ? ':\n' + shots.join('\n') : '.'));
} finally {
  await browser.close();
  server.close();
  store.close();
  db.close();
  rmSync(directory, { recursive: true, force: true });
}
