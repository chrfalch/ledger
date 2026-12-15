import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { parseAccountUsage, pickAccount, readAccountUsage, type AccountReadings, type Reading } from '../tools/ledger/accounts.js';

const now = new Date('2026-12-15T09:00:00Z');
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const limits = { block5h: 95, block7d: 98, soonMinutes: 20 };

const inMinutes = (minutes: number): Date => new Date(now.getTime() + minutes * MINUTE);
const reading = (usedPercentage: number, resetsInMinutes: number): Reading => ({ usedPercentage, resetsAt: inMinutes(resetsInMinutes) });
const known = (u5h: number, h5h: number, u7d: number, h7d: number): AccountReadings => ({ fiveHour: reading(u5h, h5h * 60), sevenDay: reading(u7d, h7d * 60) });
const readings = (entries: Record<string, AccountReadings>): ReadonlyMap<string, AccountReadings> => new Map(Object.entries(entries));
const pick = (pool: string[], entries: Record<string, AccountReadings>) => pickAccount(pool, readings(entries), now, limits);
const order = (result: ReturnType<typeof pickAccount>) => result.ranked.map(({ instanceId }) => instanceId);
const states = (result: ReturnType<typeof pickAccount>) => result.ranked.map(({ state }) => state);

test('no pool or a pool of one leaves the pick to dispatch.provider', () => {
  assert.deepEqual(pick([], {}), { instanceId: undefined, reason: 'no pool', ranked: [] });
  const single = pick(['work'], { work: known(10, 2, 10, 50) });
  assert.equal(single.instanceId, undefined);
  assert.deepEqual(single.ranked, []);
});

test('the account with more weekly quota per hour left wins, even with less quota left', () => {
  const result = pick(['roomy', 'urgent'], { roomy: known(0, 3, 30, 100), urgent: known(0, 3, 60, 20) });
  assert.equal(result.instanceId, 'urgent');
  assert.equal(result.reason, 'most weekly quota per hour left');
  assert.deepEqual(order(result), ['urgent', 'roomy']);
  assert.deepEqual(states(result), ['ok', 'ok']);
  assert.ok(Math.abs((result.ranked[0].score ?? 0) - 40 / 20) < 1e-9);
  assert.ok(Math.abs((result.ranked[1].score ?? 0) - 70 / 100) < 1e-9);
});

test('the score follows the formula, with the 5-hour factor and h7d of at least one hour', () => {
  const result = pick(['a', 'b'], { a: known(40, 3, 50, 10), b: known(40, 3, 50, 0.5) });
  const byId = new Map(result.ranked.map((entry) => [entry.instanceId, entry.score]));
  assert.ok(Math.abs((byId.get('a') ?? 0) - (50 / 10) * (0.25 + 0.75 * 0.6)) < 1e-9);
  assert.ok(Math.abs((byId.get('b') ?? 0) - 50 * (0.25 + 0.75 * 0.6)) < 1e-9);
});

test('a 5-hour window that resets within soonMinutes counts as free in the score', () => {
  const result = pick(['a', 'b'], { a: known(90, 4, 50, 10), b: { fiveHour: reading(90, 15), sevenDay: reading(50, 600) } });
  assert.equal(result.instanceId, 'b');
  assert.ok(Math.abs((result.ranked[0].score ?? 0) - 50 / 10) < 1e-9);
});

test('a 5-hour use at or above block5h blocks, unless the window resets within soonMinutes', () => {
  const blocked = pick(['full', 'other'], { full: known(95, 2, 0, 100), other: known(50, 2, 90, 100) });
  assert.equal(blocked.instanceId, 'other');
  assert.deepEqual(states(blocked), ['ok', 'blocked']);
  assert.equal(blocked.ranked[1].score, null);

  const soon = pick(['full', 'other'], { full: { fiveHour: reading(99, 20), sevenDay: reading(0, 6000) }, other: known(50, 2, 90, 100) });
  assert.equal(soon.instanceId, 'full');
  assert.deepEqual(states(soon), ['ok', 'ok']);

  const notSoon = pick(['full', 'other'], { full: { fiveHour: reading(99, 21), sevenDay: reading(0, 6000) }, other: known(50, 2, 90, 100) });
  assert.equal(notSoon.instanceId, 'other');
});

test('a weekly use at or above block7d blocks', () => {
  const result = pick(['week', 'other'], { week: known(0, 2, 98, 1), other: known(50, 2, 90, 100) });
  assert.equal(result.instanceId, 'other');
  assert.deepEqual(order(result), ['other', 'week']);
  assert.deepEqual(states(result), ['ok', 'blocked']);
});

test('one known reading over its limit blocks while the other reading is unknown', () => {
  const result = pick(['fiveOnly', 'weekOnly', 'other'], {
    fiveOnly: { fiveHour: reading(96, 120) },
    weekOnly: { sevenDay: reading(99, 600) },
    other: known(50, 2, 90, 100),
  });
  assert.equal(result.instanceId, 'other');
  assert.deepEqual(states(result), ['ok', 'blocked', 'blocked']);
});

test('unknown accounts rank after known ones, in pool order', () => {
  const result = pick(['none', 'half', 'good', 'blocked', 'missing'], {
    none: {},
    half: { fiveHour: reading(10, 60) },
    good: known(50, 2, 90, 100),
    blocked: known(0, 2, 99, 10),
  });
  assert.deepEqual(order(result), ['good', 'none', 'half', 'missing', 'blocked']);
  assert.deepEqual(states(result), ['ok', 'unknown', 'unknown', 'unknown', 'blocked']);
  assert.equal(result.ranked[1].score, null);
});

test('with no known account free, the first unknown one in pool order is picked', () => {
  const result = pick(['blocked', 'first', 'second'], { blocked: known(99, 3, 0, 10) });
  assert.equal(result.instanceId, 'first');
  assert.equal(result.reason, 'others unknown or limited');
});

test('with no readings at all, the first account of the pool is picked', () => {
  const result = pick(['first', 'second'], {});
  assert.equal(result.instanceId, 'first');
  assert.deepEqual(states(result), ['unknown', 'unknown']);
});

test('equal scores keep pool order', () => {
  const same = known(20, 2, 50, 40);
  assert.deepEqual(order(pick(['c', 'a', 'b'], { a: same, b: same, c: same })), ['c', 'a', 'b']);
});

test('all blocked picks the earliest blocking reset, an account blocked by both windows counting the later one', () => {
  const result = pick(['both', 'week', 'five'], {
    both: { fiveHour: reading(99, 30), sevenDay: reading(99, 50) },
    week: { fiveHour: reading(10, 30), sevenDay: reading(99, 45) },
    five: { fiveHour: reading(99, 60), sevenDay: reading(10, 10) },
  });
  assert.equal(result.reason, 'all limited');
  assert.equal(result.instanceId, 'week');
  assert.deepEqual(order(result), ['week', 'both', 'five']);
  assert.deepEqual(states(result), ['blocked', 'blocked', 'blocked']);
});

const window = (used_percentage: unknown, resetsInMinutes: number) => ({ used_percentage, resets_at: inMinutes(resetsInMinutes).getTime() / 1000 });
const iso = (minutesAgo: number): string => inMinutes(-minutesAgo).toISOString();

test('the usage file is read into readings per instance id, resets_at from epoch seconds', () => {
  const usage = parseAccountUsage({ writtenAt: iso(5), accounts: { work: { five_hour: window(42, 100), seven_day: window(61, 3000) } } }, now);
  assert.deepEqual(usage.get('work'), { fiveHour: reading(42, 100), sevenDay: reading(61, 3000) });
});

test('a 5-hour reading older than 15 minutes and a weekly one older than 12 hours are unknown', () => {
  const accounts = { a: { five_hour: window(42, 100), seven_day: window(61, 3000) } };
  assert.deepEqual(parseAccountUsage({ writtenAt: iso(15), accounts }, now).get('a'), { fiveHour: reading(42, 100), sevenDay: reading(61, 3000) });
  assert.deepEqual(parseAccountUsage({ writtenAt: iso(16), accounts }, now).get('a'), { sevenDay: reading(61, 3000) });
  assert.deepEqual(parseAccountUsage({ writtenAt: iso(12 * 60), accounts }, now).get('a'), { sevenDay: reading(61, 3000) });
  assert.deepEqual(parseAccountUsage({ writtenAt: iso(12 * 60 + 1), accounts }, now).get('a') ?? {}, {});
});

test("an account's own writtenAt wins over the file's", () => {
  const usage = parseAccountUsage({
    writtenAt: iso(60),
    accounts: {
      fresh: { writtenAt: iso(1), five_hour: window(10, 100), seven_day: window(20, 3000) },
      stale: { five_hour: window(10, 100), seven_day: window(20, 3000) },
      older: { writtenAt: iso(13 * 60), five_hour: window(10, 100), seven_day: window(20, 3000) },
    },
  }, now);
  assert.deepEqual(usage.get('fresh'), { fiveHour: reading(10, 100), sevenDay: reading(20, 3000) });
  assert.deepEqual(usage.get('stale'), { sevenDay: reading(20, 3000) });
  assert.deepEqual(usage.get('older') ?? {}, {});
});

test('a reading whose resets_at has passed is unknown', () => {
  const usage = parseAccountUsage({ writtenAt: iso(1), accounts: { a: { five_hour: window(10, -1), seven_day: window(20, 0) } } }, now);
  assert.deepEqual(usage.get('a') ?? {}, {});
});

test('a resets_at more than 8 days ahead, as one in epoch milliseconds is, is malformed, so unknown', () => {
  const DAY_MINUTES = 24 * 60;
  const inMillis = (used_percentage: number, resetsInMinutes: number) => ({ used_percentage, resets_at: inMinutes(resetsInMinutes).getTime() });
  const usage = parseAccountUsage({
    writtenAt: iso(1),
    accounts: {
      millis: { five_hour: inMillis(10, 100), seven_day: inMillis(20, 3000) },
      beyond: { five_hour: window(10, 100), seven_day: window(20, 8 * DAY_MINUTES + 1) },
      edge: { five_hour: window(10, 100), seven_day: window(20, 8 * DAY_MINUTES) },
    },
  }, now);
  assert.deepEqual(usage.get('millis') ?? {}, {});
  assert.deepEqual(usage.get('beyond'), { fiveHour: reading(10, 100) });
  assert.deepEqual(usage.get('edge'), { fiveHour: reading(10, 100), sevenDay: reading(20, 8 * DAY_MINUTES) });
});

test('pickAccount takes a reading whose reset has passed as unknown, even when its caller passes one', () => {
  const result = pick(['passed', 'other'], { passed: { fiveHour: reading(99, -5), sevenDay: reading(20, 0) }, other: known(10, 2, 50, 100) });
  assert.equal(result.instanceId, 'other');
  assert.deepEqual(result.ranked[1], { instanceId: 'passed', score: null, state: 'unknown', why: 'no readings' });
});

test('wrong shapes make the account or window unknown, and never throw', () => {
  const good = window(10, 100);
  for (const json of [null, 'text', 3, [], {}, { writtenAt: iso(1) }, { writtenAt: iso(1), accounts: [] }, { writtenAt: 'soon', accounts: { a: { five_hour: good } } }, { accounts: { a: { five_hour: good } } }]) {
    assert.equal(parseAccountUsage(json, now).get('a'), undefined, JSON.stringify(json));
  }
  const usage = parseAccountUsage({
    writtenAt: iso(1),
    accounts: {
      text: 'full',
      list: [good],
      badPercent: { five_hour: window(101, 100), seven_day: window('61', 3000) },
      negative: { five_hour: window(-1, 100), seven_day: window(Number.NaN, 3000) },
      badReset: { five_hour: { used_percentage: 10, resets_at: '1797336000' }, seven_day: { used_percentage: 10 } },
      badWindow: { five_hour: 'full', seven_day: null },
      badWrittenAt: { writtenAt: 7, five_hour: good },
      halfGood: { five_hour: good, seven_day: window(true, 3000) },
    },
  }, now);
  for (const id of ['text', 'list', 'badPercent', 'negative', 'badReset', 'badWindow', 'badWrittenAt']) assert.deepEqual(usage.get(id) ?? {}, {}, id);
  assert.deepEqual(usage.get('halfGood'), { fiveHour: reading(10, 100) });
});

const dir = mkdtempSync(path.join(tmpdir(), 'ledger-accounts-'));
after(() => rmSync(dir, { recursive: true, force: true }));

test('readAccountUsage reads a path under ~ from the home folder', () => {
  const home = path.join(dir, 'home');
  mkdirSync(path.join(home, '.claude', 'state'), { recursive: true });
  writeFileSync(path.join(home, '.claude', 'state', 'account-usage.json'), JSON.stringify({ writtenAt: iso(1), accounts: { work: { five_hour: window(42, 100) } } }));
  assert.deepEqual(readAccountUsage('~/.claude/state/account-usage.json', now, home).get('work'), { fiveHour: reading(42, 100) });
});

test('readAccountUsage of a missing, unreadable or malformed file makes every account unknown', () => {
  const home = path.join(dir, 'empty-home');
  mkdirSync(home);
  writeFileSync(path.join(home, 'bad.json'), '{"writtenAt": ');
  mkdirSync(path.join(home, 'folder.json'));
  for (const file of ['~/missing.json', '~/bad.json', path.join(home, 'folder.json')]) {
    assert.equal(readAccountUsage(file, now, home).size, 0, file);
  }
});

test('a writtenAt more than 5 minutes ahead makes the readings unknown; up to 5 minutes ahead is fresh', () => {
  const accounts = { a: { five_hour: window(42, 100), seven_day: window(61, 3000) } };
  assert.deepEqual(parseAccountUsage({ writtenAt: iso(-5), accounts }, now).get('a'), { fiveHour: reading(42, 100), sevenDay: reading(61, 3000) });
  assert.equal(parseAccountUsage({ writtenAt: iso(-6), accounts }, now).get('a'), undefined);
  assert.equal(parseAccountUsage({ writtenAt: iso(1), accounts: { a: { ...accounts.a, writtenAt: iso(-6) } } }, now).get('a'), undefined);
});

test('a weekly use over block7d blocks even when the 5-hour window resets soon, until the weekly reset', () => {
  const result = pick(['soonFive', 'later'], {
    soonFive: { fiveHour: reading(99, 10), sevenDay: reading(99, 50) },
    later: { fiveHour: reading(99, 60), sevenDay: reading(10, 6000) },
  });
  assert.deepEqual(states(result), ['blocked', 'blocked']);
  assert.deepEqual(order(result), ['soonFive', 'later']);
  assert.equal(result.reason, 'all limited');
  assert.equal(result.ranked[0].why, 'weekly 99% used, resets in 50m');
});

test('why shows minutes, hours and minutes, or days from 48 hours', () => {
  const result = pick(['a', 'b'], { a: { fiveHour: reading(99, 89), sevenDay: reading(10, 6000) }, b: { fiveHour: reading(10, 30), sevenDay: reading(40, 47 * 60) } });
  assert.equal(result.ranked.find(({ instanceId }) => instanceId === 'a')?.why, '5h 99% used, resets in 1h29m');
  assert.equal(result.ranked.find(({ instanceId }) => instanceId === 'b')?.why, 'weekly 60% left for 47h; 5h 10% used');
  const days = pick(['c', 'd'], { c: { fiveHour: reading(10, 30), sevenDay: reading(40, 48 * 60 + 30) }, d: {} });
  assert.equal(days.ranked[0].why, 'weekly 60% left for 2d; 5h 10% used');
});
