import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import type { ReportedProfile } from '../everywhere/machine.mjs';
import { openFixture } from '../server/fixture.js';
import { acceptReport } from '../server/machines.js';
import { startFixtureServer } from '../server/server.js';

// Invented machines and accounts. SHOTS=DIR also saves screenshots.
const minute = 60_000, hour = 60 * minute;
const start = Date.now();
const directory = mkdtempSync(join(tmpdir(), 'ledger-machines-smoke-'));
const grants = join(directory, 'planning-grants.json');
const store = openFixture(directory);
const names = { a: 'M5 Pro 1', b: 'M5 Pro 2', c: 'Mini M4', d: 'MacBook Pro M4' };
const allow = (keys: string[]) => writeFileSync(grants, JSON.stringify(Object.fromEntries(keys.map(key =>
  [key, { access: 'machine-report', name: names[key as keyof typeof names], publicKey: '', expiresAt: start + 1000 * hour }]))));
const iso = (ms: number) => new Date(ms).toISOString();
const login = (provider: string, label: string, plan: string, read: number, session: [number, number] | null, week: [number, number],
  patch: Partial<ReportedProfile> = {}, model?: [string, number]): ReportedProfile => ({
  provider, label, plan, status: 'ok', account: provider + '-' + Buffer.from(label.padEnd(32, '0')).toString('hex'), checkedAt: iso(start - read * minute),
  limits: [{ kind: 'session', usedPercent: session?.[0] ?? 0, resetsAt: session && iso(start + session[1] * hour) },
    { kind: 'weekly_all', usedPercent: week[0], resetsAt: iso(start + week[1] * hour) },
    ...(model ? [{ kind: 'weekly_scoped', model: model[0], usedPercent: model[1], resetsAt: iso(start + week[1] * hour) }] : [])], ...patch });
const antigravity = (read: number, used: number): ReportedProfile => ({ provider: 'antigravity', status: 'ok', checkedAt: iso(start - read * minute),
  limits: [{ kind: 'session', model: 'Gemini models', usedPercent: 7, resetsAt: iso(start + 4 * hour) },
    { kind: 'weekly_all', model: 'Gemini models', usedPercent: used, resetsAt: iso(start + 110 * hour) }] });
const send = (keyId: string, at: number, version: string, runs: number | null, profiles: ReportedProfile[]) =>
  acceptReport(grants, { keyId, sentAt: at, report: { version, runs, profiles } }, at);
const ends = (days: number) => ({ loginExpiresAt: iso(start + days * 24 * hour) });
const main = (read: number, days: number) => login('claude', 'Main', 'max', read, [66, 1.4], [12, 139], ends(days), ['Fable', 100]);
const extra = (read: number, patch = {}) => login('claude', 'Extra', 'max', read, [19, 2.7], [38, 50], { ...ends(28), ...patch }, ['Fable', 36]);
const work = (read: number) => login('codex', 'Work', 'pro', read, [88, 3], [96, 36]);

const { server, url } = await startFixtureServer(store, process.env.CANVAS_DIST ?? 'v2/canvas/dist', 0, undefined, undefined, undefined, undefined,
  undefined, undefined, undefined, undefined, undefined, grants);
const browser = await chromium.launch();
const errors: string[] = [];
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2, colorScheme: 'dark' });
  page.setDefaultTimeout(5000);
  page.on('pageerror', error => errors.push(error.message));
  await page.clock.install({ time: start });
  await page.goto(url);
  await page.locator('.app[aria-busy=false]').waitFor();
  await page.getByRole('button', { name: 'Machines', exact: true }).click();
  const panel = page.getByRole('complementary', { name: 'Machines' });
  await panel.getByText('No machine is set up to report yet.').waitFor();

  allow(['a', 'b', 'c', 'd']);
  await page.clock.fastForward(11_000);
  await panel.getByText('0 of 4 reporting').waitFor();
  assert.equal(await panel.getByText('No report yet').count(), 4);

  send('a', start - minute, '0.43.0', 2, [main(9, 23), extra(4, { t3: ['claudeExtra'] }), login('claude', 'Team', 'team', 6, null, [55, 72], { ...ends(42), t3: ['claudeTeam'] }), work(6), antigravity(7, 23)]);
  send('b', start - 3 * minute, '0.43.0', 0, [main(12, 24), extra(8), work(4)]);
  send('c', start - 2 * minute, '0.42.0', null, [main(20, 5), login('codex', 'Personal', 'plus', 12, null, [29, 96])]);
  send('d', start - 3 * hour, '0.43.0', 1, [main(185, 25), work(185), antigravity(185, 20)]);
  await page.clock.fastForward(11_000);
  await panel.getByText('3 of 4 reporting').waitFor();

  const row = (name: string) => panel.locator('details').filter({ has: page.locator('summary strong', { hasText: new RegExp('^' + name + '$') }) });
  assert.equal(await row('Claude · Main').count(), 1);
  assert.match(await row('Claude · Main').innerText(), /All 4 machines[^]*34% left[^]*88% left[^]*Nothing left for Fable/);
  assert.equal(await row('Codex · Work').locator('.machine-limit.low').count(), 2);
  assert.match(await row('MacBook Pro M4').innerText(), /Last seen 3 h ago[^]*when last seen · T3 runs unknown/);
  assert.match(await row('Mini M4').innerText(), /0\.42\.0, newest is 0\.43\.0 · T3 runs unknown/);
  assert.match(await row('Antigravity').last().innerText(), /Old · Read 3 h ago[^]*unknown[^]*week 80% left/);
  assert.equal(await row('Antigravity').last().locator('.machine-limit').count(), 0);
  const advice = panel.getByRole('region', { name: 'Suggested account' });
  assert.match(await advice.innerText(), /Extra[^]*62% of the week left[^]*Signed in on M5 Pro 1, M5 Pro 2/);
  const shoot = async (name: string) => {
    if (!process.env.SHOTS) return;
    mkdirSync(process.env.SHOTS, { recursive: true });
    await page.screenshot({ path: join(process.env.SHOTS, name + '.png') });
  };
  const fits = () => panel.evaluate(el => [...el.querySelectorAll('*'), el].every(node => node.getBoundingClientRect().right <= innerWidth + 0.5) &&
    el.querySelector('.drawer-body')!.scrollWidth <= el.querySelector('.drawer-body')!.clientWidth);
  assert.ok(await fits());
  await shoot('desktop');
  await advice.getByRole('button', { name: 'Codex' }).click();
  assert.match(await advice.innerText(), /Personal[^]*Signed in on Mini M4 ·/);
  await row('Claude · Extra').locator('summary').click();
  await row('Claude · Extra').getByText(/T3: claudeExtra/).waitFor();
  // Each detail keeps its own full-width line.
  assert.ok(await row('Claude · Extra').locator('dl > div').evaluateAll(lines => lines.length >= 4 &&
    lines.every(line => line.clientWidth > 300 && line.clientHeight < 60)));
  assert.ok(await fits());
  await page.setViewportSize({ width: 1280, height: 1900 });
  await shoot('desktop-full');
  await row('Claude · Extra').locator('summary').click();
  await advice.getByRole('button', { name: 'Claude' }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await panel.waitFor();
  assert.ok(await fits());
  await shoot('phone');
  await row('Codex · Work').scrollIntoViewIfNeeded();
  await panel.locator('.drawer-body').evaluate(el => el.scrollTo(0, el.scrollHeight));
  await shoot('phone-end');

  // A broken answer hides the numbers instead of leaving them on screen.
  await page.route('**/api/machines', route => route.fulfill({ status: 503, json: { error: 'x' } }));
  await page.clock.fastForward(11_000);
  await panel.getByText('Machine reports unavailable. Retrying…').waitFor();
  assert.equal(await panel.locator('details').count(), 0);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  await new Promise<void>(done => { server.close(() => done()); server.closeAllConnections(); });
  store.close();
  rmSync(directory, { recursive: true, force: true });
}
