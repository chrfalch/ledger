import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { firstAccountOf, pickAccountForHost, readT3Instances, type T3Instances } from '../tools/ledger/accounts.js';
import { parseDispatchSettings, settingsFile } from '../tools/ledger/settings.js';
import { backlogTask, fakeClock, home, ok, repoFixtures, runInProcessWith } from './ledger-core-fixtures.js';

const now = new Date('2026-12-15T09:00:00Z');
const HOUR_SECONDS = 3600;
const resetsIn = (hours: number): number => Math.round(now.getTime() / 1000 + hours * HOUR_SECONDS);
const window = (used: number, hours: number) => ({ used_percentage: used, resets_at: resetsIn(hours) });
/** `roomy` has more weekly quota per hour left than `tight`. */
const usage = {
  writtenAt: now.toISOString(),
  accounts: {
    tight: { five_hour: window(10, 3), seven_day: window(80, 100) },
    roomy: { five_hour: window(10, 3), seven_day: window(20, 100) },
  },
};
const claude = { driver: 'claudeAgent', enabled: true };
const instances = (entries: Record<string, { driver: string; enabled: boolean }>): T3Instances => new Map(Object.entries(entries));
const bothClaude = instances({ tight: claude, roomy: claude });
const settingsWith = (dispatch: Record<string, unknown>) => parseDispatchSettings({ model: 'claude-opus-5-5', ...dispatch }, 'the test');
const pooled = (pool: string[], dispatch: Record<string, unknown> = {}) => settingsWith({ accounts: { pool, usageFile: '~/usage.json' }, ...dispatch });

function usageHome(t: TestContext): string {
  const h = home(t);
  writeFileSync(path.join(h, 'usage.json'), JSON.stringify(usage));
  return h;
}

const here = { host: 'desk', here: true };
const source = (h: string, t3: T3Instances = bothClaude) => ({ home: h, now, t3Instances: () => t3 });
const unread = (h: string) => ({
  home: h,
  now,
  t3Instances: (): T3Instances => assert.fail('the T3 settings of this machine say nothing of another machine'),
});

test('with no pool the pick has no account, as before', (t) => {
  const h = usageHome(t);
  assert.equal(pickAccountForHost(settingsWith({}), here, source(h)), undefined);
  assert.equal(pickAccountForHost(pooled([]), here, source(h)), undefined);
  assert.equal(pickAccountForHost(pooled(['roomy']), here, source(h)), undefined);
});

test('a local pool of two picks the account with more usable quota, with the reason', (t) => {
  const h = usageHome(t);
  const account = pickAccountForHost(pooled(['tight', 'roomy']), here, source(h));
  assert.ok(account !== undefined && !('deferred' in account), JSON.stringify(account));
  assert.equal(account.instanceId, 'roomy');
  assert.equal(account.reason, 'most weekly quota per hour left');
  assert.deepEqual(account.ranked.map(({ instanceId }) => instanceId), ['roomy', 'tight']);
  assert.deepEqual(account.skipped, []);
});

test('a host of its own pool picks from that pool', (t) => {
  const h = usageHome(t);
  const settings = pooled(['elsewhere-a', 'elsewhere-b'], { hosts: { desk: { accounts: { pool: ['tight', 'roomy'] } } } });
  const account = pickAccountForHost(settings, here, source(h));
  assert.ok(account !== undefined && !('deferred' in account));
  assert.equal(account.instanceId, 'roomy');
});

test('entries that are no Claude instance of this machine are skipped, and the reason names each', (t) => {
  const h = usageHome(t);
  const t3 = instances({ tight: claude, roomy: claude, codex: { driver: 'codex', enabled: true }, off: { driver: 'claudeAgent', enabled: false } });
  const account = pickAccountForHost(pooled(['codex', 'tight', 'gone', 'off', 'roomy']), here, source(h, t3));
  assert.ok(account !== undefined && !('deferred' in account), JSON.stringify(account));
  assert.equal(account.instanceId, 'roomy');
  assert.deepEqual(account.skipped.map(({ instanceId }) => instanceId), ['codex', 'gone', 'off']);
  assert.deepEqual(account.ranked.map(({ instanceId }) => instanceId), ['roomy', 'tight']);
  for (const id of ['codex', 'gone', 'off']) assert.match(account.reason, new RegExp(`\\b${id}\\b`));
});

test('a pool that the check leaves with fewer than two accounts is not used, and the reason names the skips', (t) => {
  const h = usageHome(t);
  const t3 = instances({ roomy: claude, codex: { driver: 'codex', enabled: true } });
  assert.deepEqual(pickAccountForHost(pooled(['codex', 'roomy']), here, source(h, t3)), {
    instanceId: undefined,
    reason: 'pool not used: skipped codex (a codex instance, not Claude)',
    skipped: [{ instanceId: 'codex', why: 'a codex instance, not Claude' }],
  });
  const none = pickAccountForHost(pooled(['tight', 'roomy']), here, source(h, new Map()));
  assert.ok(none !== undefined && !('deferred' in none));
  assert.equal(none.instanceId, undefined);
  assert.equal(none.reason, 'pool not used: skipped tight (no T3 instance here), roomy (no T3 instance here)');
});

test('the account of a pick of another machine is left to that machine', (t) => {
  const h = usageHome(t);
  const settings = pooled(['tight', 'roomy']);
  assert.deepEqual(pickAccountForHost(settings, { host: 'mini', here: false }, unread(h)), {
    deferred: true,
    host: 'mini',
    reason: 'picked on mini',
    fallback: { instanceId: 'tight', reason: 'no readings' },
  });
  assert.equal(pickAccountForHost(pooled(['solo'], { hosts: { mini: { accounts: { pool: ['solo'] } } } }), { host: 'mini', here: false }, unread(h)), undefined);
});

test('a dispatch model that is no Claude model has no account, here or on another machine', (t) => {
  const h = usageHome(t);
  const settings = pooled(['tight', 'roomy'], { model: 'gpt-6-luna' });
  assert.equal(pickAccountForHost(settings, here, source(h)), undefined);
  assert.equal(pickAccountForHost(settings, { host: 'mini', here: false }, unread(h)), undefined);
  assert.equal(firstAccountOf(settings, 'mini'), undefined);
});

test('a launch on another machine that no ledger there picks for takes the first account of its pool', () => {
  const settings = pooled(['tight', 'roomy'], { hosts: { mini: { accounts: { pool: ['mini-b', 'mini-a'] } } } });
  assert.deepEqual(firstAccountOf(settings, 'mini'), { instanceId: 'mini-b', reason: 'no readings' });
  assert.deepEqual(firstAccountOf(settings, 'other'), { instanceId: 'tight', reason: 'no readings' });
  assert.equal(firstAccountOf(pooled(['solo']), 'mini'), undefined);
  assert.equal(firstAccountOf(settingsWith({}), 'mini'), undefined);
});

test('the T3 instances of a machine are read from its settings, and none from a file that cannot be read', (t) => {
  const h = home(t);
  const file = path.join(h, 'settings.json');
  writeFileSync(file, JSON.stringify({
    providerInstances: {
      claudeAgent: { driver: 'claudeAgent', enabled: null },
      work: { driver: 'claudeAgent', enabled: false, displayName: 'Work' },
      codex: { driver: 'codex' },
      broken: { enabled: true },
    },
  }));
  assert.deepEqual([...readT3Instances(file)], [
    ['claudeAgent', { driver: 'claudeAgent', enabled: true }],
    ['work', { driver: 'claudeAgent', enabled: false }],
    ['codex', { driver: 'codex', enabled: true }],
  ]);
  assert.deepEqual(readT3Instances(path.join(h, 'missing.json')).size, 0);
  writeFileSync(file, '{ not json');
  assert.deepEqual(readT3Instances(file).size, 0);
});

/** A home where this machine, desk, is the only one, with a backlog task `idea`; `pick` runs `dispatch pick idea --json`. */
function deskAlone(t: TestContext, dispatch: Record<string, unknown>, providerInstances: Record<string, unknown> = { tight: claude, roomy: claude }) {
  const h = usageHome(t);
  const app = repoFixtures(t, h).addRepo(path.join(h, 'repo'));
  writeFileSync(settingsFile(h), JSON.stringify({ host: 'desk', dispatch }));
  const t3 = path.join(h, '.t3');
  mkdirSync(path.join(t3, 'userdata'), { recursive: true });
  writeFileSync(path.join(t3, 'userdata/settings.json'), JSON.stringify({ providerInstances }));
  backlogTask(h, app, { slug: 'idea' });
  const run = (...args: string[]) => runInProcessWith(h, app, { clock: fakeClock(now.toISOString()), env: { T3CODE_HOME: t3 } }, 'dispatch', 'pick', 'idea', ...args);
  return { pick: async () => JSON.parse(ok(await run('--json'))), text: async () => ok(await run()) };
}

test('dispatch pick --json has no account field without a pool', async (t) => {
  const { pick } = deskAlone(t, {});
  const result = await pick();
  assert.equal(result.pick.host, 'desk');
  assert.equal(Object.hasOwn(result, 'account'), false, JSON.stringify(result));
});

test('dispatch pick --json carries the account of a local pick', async (t) => {
  const { pick, text } = deskAlone(t, { accounts: { pool: ['tight', 'roomy'], usageFile: '~/usage.json' } });
  const result = await pick();
  assert.equal(result.pick.host, 'desk');
  assert.equal(result.account.instanceId, 'roomy', JSON.stringify(result));
  assert.equal(result.account.reason, 'most weekly quota per hour left');
  assert.match(await text(), /^Account: roomy \(most weekly quota per hour left\)$/m);
});

test('dispatch pick --json says why a pool the check leaves with one account is not used', async (t) => {
  const { pick, text } = deskAlone(t, { accounts: { pool: ['tight', 'roomy'], usageFile: '~/usage.json' } }, { roomy: claude });
  const result = await pick();
  assert.deepEqual(result.account, { reason: 'pool not used: skipped tight (no T3 instance here)', skipped: [{ instanceId: 'tight', why: 'no T3 instance here' }] });
  assert.match(await text(), /^Account: pool not used: skipped tight \(no T3 instance here\)$/m);
});

/** `dispatch account [host]` on desk, the one machine, with `dispatch` and the T3 provider instances `providerInstances`. */
function accountOn(t: TestContext, dispatch: Record<string, unknown>, providerInstances: Record<string, unknown> = { tight: claude, roomy: claude }) {
  const h = usageHome(t);
  writeFileSync(settingsFile(h), JSON.stringify({ host: 'desk', dispatch }));
  const t3 = path.join(h, '.t3');
  mkdirSync(path.join(t3, 'userdata'), { recursive: true });
  writeFileSync(path.join(t3, 'userdata/settings.json'), JSON.stringify({ providerInstances }));
  const run = (...args: string[]) => runInProcessWith(h, h, { clock: fakeClock(now.toISOString()), env: { T3CODE_HOME: t3 } }, 'dispatch', 'account', ...args);
  return { json: async (...args: string[]) => JSON.parse(ok(await run(...args, '--json'))), text: async (...args: string[]) => ok(await run(...args)).trimEnd() };
}

const POOL = { accounts: { pool: ['tight', 'roomy'], usageFile: '~/usage.json' } };

test('dispatch account picks the account of a launch on this machine when it names none, and on the machine it names', async (t) => {
  const { json, text } = accountOn(t, POOL);
  for (const args of [[], ['desk']]) {
    const result = await json(...args);
    assert.equal(result.host, 'desk');
    assert.equal(result.account.instanceId, 'roomy', JSON.stringify(result));
    assert.equal(result.account.reason, 'most weekly quota per hour left');
  }
  assert.equal(await text(), 'Account: roomy (most weekly quota per hour left)');
});

test('dispatch account of another machine leaves the pick to it, with the first of its pool for a launch there no ledger picks for', async (t) => {
  const { json, text } = accountOn(t, { ...POOL, hosts: { mini: { accounts: { pool: ['mini-b', 'mini-a'] } } } });
  assert.deepEqual((await json('mini')).account, { deferred: true, host: 'mini', reason: 'picked on mini', fallback: { instanceId: 'mini-b', reason: 'no readings' } });
  assert.equal(await text('mini'), 'Account: picked on mini; a launch there that no ledger picks for runs on mini-b (no readings)');
});

test('dispatch account with no pool names no account, and says the launch runs on dispatch.provider', async (t) => {
  const { json, text } = accountOn(t, { provider: 'work' });
  const result = await json();
  assert.deepEqual(result, { ok: true, host: 'desk' });
  assert.equal(await text(), 'No pool of Claude accounts for desk: a launch there runs on work.');
});

test('dispatch account says why a pool this machine cannot use is not used', async (t) => {
  const { json } = accountOn(t, POOL, { roomy: claude });
  assert.deepEqual((await json()).account, { reason: 'pool not used: skipped tight (no T3 instance here)', skipped: [{ instanceId: 'tight', why: 'no T3 instance here' }] });
});
