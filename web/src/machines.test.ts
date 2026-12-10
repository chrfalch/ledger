import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { commonCommit, lowDisk, machineDetails, machinesAfter, parseMachines, recordAge, type Machine } from './machines.ts';

const local = (day: number, hours: number, minutes = 0) => new Date(2026, 11, day, hours, minutes);
const NOW = local(10, 12).getTime();
const HOUR = 3600 * 1000;
const hoursAgo = (hours: number) => new Date(NOW - hours * HOUR).toISOString();

const machine = (overrides: Partial<Machine> = {}): Machine => ({ host: 'mac-mini', claims: [], repos: {}, writtenAt: hoursAgo(1), ...overrides });

const FULL: Machine = {
  host: 'studio',
  kind: 'agent',
  environment: 'env-7f3a',
  freeGb: 12,
  diskWarnGb: 20,
  chip: 'Apple M4 Pro',
  perfCores: 10,
  memoryGb: 64,
  claims: ['fix-login', 'add-search'],
  repos: { 'github.com/acme/app': '/Users/me/app', 'github.com/acme/web': '/Users/me/web' },
  serveHub: 'https://studio.tail1234.ts.net',
  ledgerCommit: 'a1b2c3d',
  writtenAt: local(10, 11, 56).toISOString(),
};

describe('parseMachines', () => {
  test('keeps a valid entry with every field', () => assert.deepEqual(parseMachines([FULL]), [FULL]));

  test('keeps a valid entry with only the required fields', () => {
    const bare = machine();
    assert.deepEqual(parseMachines([bare]), [bare]);
  });

  test('keeps a record without an environment that says why', () => {
    const missing = machine({ environmentMissing: 'no-t3' });
    assert.deepEqual(parseMachines([missing]), [missing]);
  });

  test('drops entries that are no host record', () => {
    const { host: _, ...hostless } = FULL;
    const bad: unknown[] = [
      null,
      'studio',
      [FULL],
      hostless,
      { ...FULL, host: '' },
      { ...FULL, host: 7 },
      { ...FULL, writtenAt: 'yesterday' },
      { ...FULL, writtenAt: undefined },
      { ...FULL, claims: 'fix-login' },
      { ...FULL, claims: [1] },
      { ...FULL, repos: ['/Users/me/app'] },
      { ...FULL, repos: { app: 1 } },
      { ...FULL, freeGb: '12' },
      { ...FULL, diskWarnGb: Number.NaN },
      { ...FULL, perfCores: '10' },
      { ...FULL, memoryGb: null },
      { ...FULL, kind: 3 },
      { ...FULL, chip: false },
      { ...FULL, environment: 42 },
      { ...FULL, environmentMissing: 'gone' },
      { ...FULL, serveHub: {} },
      { ...FULL, serveHub: 'javascript:alert(1)' },
      { ...FULL, serveHub: 'http://studio.tail1234.ts.net' },
      { ...FULL, ledgerCommit: 1234567 },
    ];
    assert.deepEqual(parseMachines([...bad, FULL]), [FULL]);
  });

  test('keeps the short name of a machine', () => {
    const named = machine({ shortName: 'MiniM5-1' });
    assert.deepEqual(parseMachines([named]), [named]);
  });

  test('drops an entry whose short name is no text', () => {
    for (const shortName of [7, null, true, ['MBPM4']]) assert.deepEqual(parseMachines([{ ...machine(), shortName }]), [], JSON.stringify(shortName));
  });

  test('reads anything but a list as no machines', () => {
    for (const value of [undefined, null, {}, 'studio', 3, { machines: [FULL] }]) assert.deepEqual(parseMachines(value), []);
  });

  test('sorts by host name', () => {
    const hosts = ['studio', 'air', 'mac-mini-2', 'mac-mini'];
    assert.deepEqual(
      parseMachines(hosts.map((host) => machine({ host }))).map((m) => m.host),
      ['air', 'mac-mini', 'mac-mini-2', 'studio'],
    );
  });
});

describe('machinesAfter', () => {
  const held = [machine({ host: 'air' }), machine({ host: 'studio' })];

  test('takes the list an event sends', () => assert.deepEqual(machinesAfter(undefined, [FULL]), [FULL]));

  test('keeps the held list when an event sends none', () => assert.equal(machinesAfter(held, undefined), held));

  test('keeps the held list itself when an event sends the same machines', () => {
    assert.equal(machinesAfter(held, structuredClone(held).reverse()), held);
  });

  test('replaces the held list when the machines change', () => {
    assert.deepEqual(machinesAfter(held, [FULL]), [FULL]);
    assert.deepEqual(machinesAfter(held, []), []);
  });
});

describe('recordAge', () => {
  test('says minutes', () => assert.deepEqual(pick(recordAge(new Date(NOW - 4 * 60 * 1000).toISOString(), NOW)), { ago: '4 min ago', stale: false }));
  test('says hours', () => assert.deepEqual(pick(recordAge(hoursAgo(3), NOW)), { ago: '3 h ago', stale: false }));
  test('says days', () => assert.deepEqual(pick(recordAge(hoursAgo(50), NOW)), { ago: '2 d ago', stale: true }));
  test('says just now under a minute, and for a clock that runs ahead', () => {
    assert.equal(recordAge(new Date(NOW - 20 * 1000).toISOString(), NOW).ago, 'just now');
    assert.equal(recordAge(new Date(NOW + 90 * 1000).toISOString(), NOW).ago, 'just now');
  });

  test('is stale only past 24 h', () => {
    assert.equal(recordAge(hoursAgo(24), NOW).stale, false);
    assert.equal(recordAge(hoursAgo(25), NOW).stale, true);
  });

  test('says how long the machine has had no session once stale', () => {
    assert.match(recordAge(hoursAgo(50), NOW).note, /no session for 2 d/i);
    assert.doesNotMatch(recordAge(hoursAgo(3), NOW).note, /no session/i);
  });

  const pick = ({ ago, stale }: { ago: string; stale: boolean }) => ({ ago, stale });
});

describe('lowDisk', () => {
  test('is low below the warning level', () => assert.equal(lowDisk(machine({ freeGb: 12, diskWarnGb: 20 })), true));
  test('is not low at or above it', () => {
    assert.equal(lowDisk(machine({ freeGb: 20, diskWarnGb: 20 })), false);
    assert.equal(lowDisk(machine({ freeGb: 200, diskWarnGb: 20 })), false);
  });
  test('is not low when either value is missing', () => {
    assert.equal(lowDisk(machine({ freeGb: 2 })), false);
    assert.equal(lowDisk(machine({ diskWarnGb: 20 })), false);
    assert.equal(lowDisk(machine()), false);
  });
});

describe('commonCommit', () => {
  const at = (...commits: (string | undefined)[]) => commits.map((ledgerCommit, i) => machine({ host: `host-${i}`, ledgerCommit }));

  test('marks the machines whose commit differs from the most common one', () => {
    const { commit, count, differs } = commonCommit(at('a1b2c3d', 'a1b2c3d', '9f8e7d6', undefined, 'a1b2c3d'));
    assert.equal(commit, 'a1b2c3d');
    assert.equal(count, 3);
    assert.deepEqual([...differs], ['host-2']);
  });

  test('marks none when every commit matches', () => {
    const { commit, count, differs } = commonCommit(at('a1b2c3d', 'a1b2c3d', undefined));
    assert.equal(commit, 'a1b2c3d');
    assert.equal(count, 2);
    assert.equal(differs.size, 0);
  });

  test('marks none when fewer than two machines have a commit', () => {
    for (const machines of [[], at(undefined, undefined), at('a1b2c3d', undefined)]) {
      const { commit, differs } = commonCommit(machines);
      assert.equal(commit, undefined);
      assert.equal(differs.size, 0);
    }
  });

  test('marks every machine with a commit when no commit is the most common', () => {
    const { commit, differs } = commonCommit(at('a1b2c3d', '9f8e7d6', undefined));
    assert.equal(commit, undefined);
    assert.deepEqual([...differs].sort(), ['host-0', 'host-1']);
  });
});

describe('machineDetails', () => {
  test('lists every field in a fixed order', () => {
    const details = machineDetails(FULL, NOW);
    assert.deepEqual(
      details.map((d) => d.label),
      ['Kind', 'Environment', 'Ledger commit', 'Chip', 'Performance cores', 'Memory', 'Free disk', 'Serve address', 'Repos', 'Claims', 'Record written'],
    );
    const lines = Object.fromEntries(details.map((d) => [d.label, d.lines]));
    assert.deepEqual(lines['Kind'], ['agent']);
    assert.deepEqual(lines['Environment'], ['env-7f3a']);
    assert.deepEqual(lines['Ledger commit'], ['a1b2c3d']);
    assert.deepEqual(lines['Chip'], ['Apple M4 Pro']);
    assert.deepEqual(lines['Performance cores'], ['10']);
    assert.deepEqual(lines['Memory'], ['64 GB']);
    assert.deepEqual(lines['Free disk'], ['12 GB, warns below 20 GB']);
    assert.deepEqual(lines['Serve address'], ['https://studio.tail1234.ts.net']);
    assert.deepEqual(lines['Repos'], ['github.com/acme/app → /Users/me/app', 'github.com/acme/web → /Users/me/web']);
    assert.deepEqual(lines['Claims'], ['fix-login', 'add-search']);
    assert.deepEqual(lines['Record written'], ['2026-12-10 11:56 · 4 min ago']);
  });

  test('formats ids, paths and commits as code, and the serve address as a link', () => {
    const format = Object.fromEntries(machineDetails(FULL, NOW).map((d) => [d.label, d.format]));
    assert.deepEqual(format, {
      Kind: 'text',
      Environment: 'code',
      'Ledger commit': 'code',
      Chip: 'text',
      'Performance cores': 'text',
      Memory: 'text',
      'Free disk': 'text',
      'Serve address': 'link',
      Repos: 'code',
      Claims: 'code',
      'Record written': 'text',
    });
  });

  test('leaves out the fields a record lacks', () => {
    assert.deepEqual(
      machineDetails(machine({ writtenAt: hoursAgo(3) }), NOW).map((d) => d.label),
      ['Record written'],
    );
  });

  test('says why a record has no environment', () => {
    const environment = (environmentMissing: Machine['environmentMissing']) => machineDetails(machine({ environmentMissing }), NOW).find((d) => d.label === 'Environment');
    assert.deepEqual(environment('no-t3')?.format, 'text');
    assert.match(environment('no-t3')?.lines[0] ?? '', /no T3/);
    assert.match(environment('unreadable')?.lines[0] ?? '', /could not be read/);
  });

  test('shows free disk without a warning level, and a warning level without free disk', () => {
    const disk = (m: Partial<Machine>) => machineDetails(machine(m), NOW).find((d) => d.label === 'Free disk')?.lines;
    assert.deepEqual(disk({ freeGb: 120 }), ['120 GB']);
    assert.deepEqual(disk({ diskWarnGb: 20 }), ['unknown, warns below 20 GB']);
  });

  test('says a stale record means no session since', () => {
    const written = machineDetails(machine({ writtenAt: local(8, 10).toISOString() }), NOW).find((d) => d.label === 'Record written');
    assert.deepEqual(written?.lines, ['2026-12-08 10:00 · 2 d ago, no session since']);
  });
});
