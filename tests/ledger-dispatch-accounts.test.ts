import assert from 'node:assert/strict';
import test from 'node:test';
import { parseDispatchSettings, poolFor } from '../tools/ledger/settings.js';

const where = 'the place';
const parse = (dispatch: unknown) => parseDispatchSettings(dispatch, where);
const withAccounts = (accounts: unknown) => parse({ accounts });
const failsNaming = (dispatch: unknown, key: string) =>
  assert.throws(() => parse(dispatch), (error: Error) => error.message.startsWith(`"${key}" in ${where} `), `fails naming ${key}`);

const defaults = { pool: [], usageFile: '~/.claude/state/account-usage.json', block5h: 95, block7d: 98, soonMinutes: 20, switchAtClearPoint: true, configDirs: {} };

test('dispatch settings without accounts parse as before, with no accounts', () => {
  const parsed = parse({ auto: true, hosts: { mini: { capacity: 2 } } });
  assert.equal(Object.hasOwn(parsed, 'accounts'), false);
  assert.deepEqual(parsed.hosts, { mini: { capacity: 2 } });
});

test('a full accounts block parses with its values', () => {
  const accounts = {
    pool: ['claude-work', 'claude_home2'],
    usageFile: '/var/usage.json',
    block5h: 90,
    block7d: 99.5,
    soonMinutes: 0,
    switchAtClearPoint: false,
    configDirs: { 'claude-work': '~/.claude-work', claude_home2: '/opt/claude-home' },
  };
  assert.deepEqual(withAccounts(accounts).accounts, accounts);
});

test('a partial accounts block is filled in with defaults', () => {
  assert.deepEqual(withAccounts({}).accounts, defaults);
  assert.deepEqual(withAccounts({ pool: ['a'] }).accounts, { ...defaults, pool: ['a'] });
  assert.deepEqual(withAccounts({ pool: ['a', 'b'], block5h: 0, block7d: 100 }).accounts, { ...defaults, pool: ['a', 'b'], block5h: 0, block7d: 100 });
});

test('each bad accounts value fails naming its key', () => {
  const cases: [unknown, string][] = [
    ['all', 'dispatch.accounts'],
    [{ pool: 'a' }, 'dispatch.accounts.pool'],
    [{ pool: ['ok', '9lives'] }, 'dispatch.accounts.pool[1]'],
    [{ pool: [''] }, 'dispatch.accounts.pool[0]'],
    [{ pool: ['a b'] }, 'dispatch.accounts.pool[0]'],
    [{ pool: [7] }, 'dispatch.accounts.pool[0]'],
    [{ pool: ['a', 'b', 'a'] }, 'dispatch.accounts.pool[2]'],
    [{ usageFile: '' }, 'dispatch.accounts.usageFile'],
    [{ usageFile: 'usage.json' }, 'dispatch.accounts.usageFile'],
    [{ usageFile: 3 }, 'dispatch.accounts.usageFile'],
    [{ block5h: 101 }, 'dispatch.accounts.block5h'],
    [{ block5h: '95' }, 'dispatch.accounts.block5h'],
    [{ block7d: -1 }, 'dispatch.accounts.block7d'],
    [{ block7d: Number.NaN }, 'dispatch.accounts.block7d'],
    [{ soonMinutes: -5 }, 'dispatch.accounts.soonMinutes'],
    [{ soonMinutes: Number.POSITIVE_INFINITY }, 'dispatch.accounts.soonMinutes'],
    [{ switchAtClearPoint: 'yes' }, 'dispatch.accounts.switchAtClearPoint'],
    [{ configDirs: ['~/.claude'] }, 'dispatch.accounts.configDirs'],
    [{ configDirs: { a: '' } }, 'dispatch.accounts.configDirs.a'],
    [{ configDirs: { a: 1 } }, 'dispatch.accounts.configDirs.a'],
    [{ configDirs: { '-a': '~/.claude' } }, 'dispatch.accounts.configDirs.-a'],
    [{ blockFiveHours: 90 }, 'dispatch.accounts.blockFiveHours'],
  ];
  for (const [accounts, key] of cases) failsNaming({ accounts }, key);
});

test('a host may override the pool alone', () => {
  const parsed = parse({ accounts: { pool: ['a', 'b'] }, hosts: { mini: { accounts: { pool: ['c', 'd'] } }, desk: { capacity: 2 } } });
  assert.deepEqual(parsed.hosts.mini, { accounts: { pool: ['c', 'd'] } });
  assert.deepEqual(poolFor(parsed, 'mini'), ['c', 'd']);
  assert.deepEqual(poolFor(parsed, 'desk'), ['a', 'b']);
  assert.deepEqual(poolFor(parsed, 'elsewhere'), ['a', 'b']);
});

test('a host override wins even without a shared pool, and an empty override empties the pool', () => {
  assert.deepEqual(poolFor(parse({ hosts: { mini: { accounts: { pool: ['c'] } } } }), 'mini'), ['c']);
  assert.deepEqual(poolFor(parse({ accounts: { pool: ['a', 'b'] }, hosts: { mini: { accounts: { pool: [] } } } }), 'mini'), []);
});

test('with no pool anywhere the pool is empty', () => {
  assert.deepEqual(poolFor(parse({}), 'mini'), []);
  assert.deepEqual(poolFor(parse({ accounts: { block5h: 90 } }), 'mini'), []);
});

test('a host override fails for a bad pool or any other key', () => {
  failsNaming({ hosts: { mini: { accounts: [] } } }, 'dispatch.hosts.mini.accounts');
  failsNaming({ hosts: { mini: { accounts: {} } } }, 'dispatch.hosts.mini.accounts.pool');
  failsNaming({ hosts: { mini: { accounts: { pool: 'a' } } } }, 'dispatch.hosts.mini.accounts.pool');
  failsNaming({ hosts: { mini: { accounts: { pool: ['a', 'a'] } } } }, 'dispatch.hosts.mini.accounts.pool[1]');
  failsNaming({ hosts: { mini: { accounts: { pool: ['a'], block5h: 90 } } } }, 'dispatch.hosts.mini.accounts.block5h');
});
