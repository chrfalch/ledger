import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { HostRecord } from '../tools/ledger/hosts.js';
import { openStore } from '../tools/ledger/open-store.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import { remoteKey } from '../tools/ledger/repo-key.js';
import * as settings from '../tools/ledger/settings.js';
import { archivedTask, backlogTask, fakeClock, home, ok, repoFixtures, repoKeyOf, runInProcessWith } from './ledger-core-fixtures.js';

const now = new Date('2026-12-03T10:00:00.000Z');
const repoKey = 'github.com/chrfalch/ledger';
const oldKey = 'github.com/chrfalch/old';
const defaults = { auto: false, model: 'claude-opus-5-5', provider: 'claudeAgent', hosts: {} };
const config = { runtimeMode: 'approval-required' } as const;
const record = (host: string, fields: Partial<HostRecord> = {}): HostRecord =>
  ({ host, environment: host, claims: [], repos: {}, freeGb: 120, diskWarnGb: 99.5, writtenAt: now.toISOString(), ...fields });
const environment = (busy: number | null, key: string | null = repoKey) =>
  ({ reachable: true, busy, projects: [{ id: 'project', repoKey: key }] });
const live = (environments: Record<string, ReturnType<typeof environment>>) => ({ writtenAt: now.toISOString(), here: 'desk', environments });
const input = { thisHost: 'desk', repoKey, aliases: [oldKey], now };
const writeSettings = (h: string, dispatch: unknown) =>
  writeFileSync(settings.settingsFile(h), JSON.stringify({ host: 'desk', dispatch }));

test('dispatch settings default each field and validate host runtime modes', (t) => {
  const h = home(t);
  assert.deepEqual(settings.readDispatchSettings(h), defaults);
  for (const runtimeMode of ['approval-required', 'auto-accept-edits', 'auto', 'full-access']) {
    const hosts = { mini: { runtimeMode } };
    writeSettings(h, { hosts });
    assert.deepEqual(settings.readDispatchSettings(h), { ...defaults, hosts });
  }
  for (const [dispatch, message] of [
    [null, /dispatch.*object/i],
    [{ auto: 'yes' }, /dispatch\.auto.*true.*false/i],
    [{ model: '' }, /dispatch\.model.*string/i],
    [{ provider: 42 }, /dispatch\.provider.*string/i],
    [{ hosts: [] }, /dispatch\.hosts.*object/i],
    [{ hosts: { mini: { runtimeMode: 'yes' } } }, /dispatch\.hosts\.mini\.runtimeMode.*approval-required.*auto-accept-edits.*auto.*full-access/i],
  ] as const) {
    writeSettings(h, dispatch);
    assert.throws(() => settings.readDispatchSettings(h), message);
  }
});

test('remote exclusions give the first failing check', async () => {
  const { pickMachine } = await import('../tools/ledger/dispatch.js');
  const records = [
    record('no-id', { environment: undefined }), record('unlisted'), record('unknown'), record('offline'),
    record('wrong-project', { freeGb: 0 }), record('no-level', { diskWarnGb: undefined }),
    record('no-free', { freeGb: undefined }), record('low', { freeGb: 80 }), record('equal', { freeGb: 50, diskWarnGb: 50 }),
  ];
  const hosts = Object.fromEntries(records.slice(2).map(({ host }) => [host, config]));
  const result = pickMachine({ ...input, records, settings: { ...defaults, hosts }, live: live({
    offline: { ...environment(0), reachable: false }, 'wrong-project': environment(0, null),
    'no-level': environment(0), 'no-free': environment(0), low: environment(0), equal: environment(0),
  }) });
  assert.deepEqual(Object.fromEntries(result.excluded.map(({ host, reason }) => [host, reason])), {
    'no-id': 'no T3 environment id', unlisted: 'not in dispatch.hosts', unknown: 'T3 link not reachable', offline: 'T3 link not reachable',
    'wrong-project': 'no T3 project for ' + repoKey, 'no-level': 'no disk level in its record', 'no-free': 'no disk level in its record',
    low: 'low disk: 80 GB free, warning level 99.5 GB', equal: 'low disk: 50 GB free, warning level 50 GB',
  });
  assert.deepEqual(result.candidates.map(({ host }) => host), ['desk']);
  assert.equal(result.ask, true);
});

test('known busy counts, local ties, names and unknown busy counts order eligible machines', async () => {
  const { pickMachine } = await import('../tools/ledger/dispatch.js');
  const records = ['unknown', 'zed', 'desk', 'alpha', 'idle'].map(host => record(host));
  const hosts = Object.fromEntries(records.filter(({ host }) => host !== 'desk').map(({ host }) => [host, config]));
  const settings = { ...defaults, hosts, auto: true, model: 'other-model', provider: 'other-provider' };
  const result = pickMachine({ ...input, records, settings, live: live({
    unknown: environment(null), zed: environment(1), desk: environment(1, null), alpha: environment(1), idle: environment(0, oldKey),
  }) });
  assert.deepEqual(result.candidates.map(({ host }) => host), ['idle', 'desk', 'alpha', 'zed', 'unknown']);
  assert.deepEqual(result.candidates[0], { host: 'idle', here: false, busy: 0, freeGb: 120, lowDisk: false });
  assert.deepEqual(result.pick, { host: 'idle', here: false, environmentId: 'idle', projectId: 'project', runtimeMode: config.runtimeMode, model: settings.model, provider: settings.provider });
  assert.equal(result.ask, false);
  assert.equal(remoteKey('git@GitHub.com:ChrFalch/Ledger.git', '/tmp'), repoKey);
});

test('local low disk ranks after an eligible remote even when local has fewer busy sessions', async () => {
  const { pickMachine } = await import('../tools/ledger/dispatch.js');
  const result = pickMachine({ ...input, records: [record('desk', { freeGb: 80, diskWarnGb: 80 }), record('mini')],
    settings: { ...defaults, hosts: { mini: config } }, live: live({ desk: environment(0), mini: environment(null) }) });
  assert.deepEqual(result.candidates.map(({ host, lowDisk }) => [host, lowDisk]), [['mini', false], ['desk', true]]);
});

test('missing, malformed and stale live snapshots leave only this machine', async (t) => {
  const { pickMachine, readLiveData, parseLiveData } = await import('../tools/ledger/dispatch.js');
  const h = home(t);
  const file = path.join(h, '.claude/ledger-live.json');
  const snapshot = live({ mini: environment(0) });
  for (const text of [undefined, '{', 'null', JSON.stringify({ ...snapshot, writtenAt: new Date(+now - 300001).toISOString() })]) {
    if (text !== undefined) writeFileSync(file, text);
    const data = readLiveData(h, now);
    assert.equal(data, undefined);
    const result = pickMachine({ ...input, records: [record('mini'), record('unlisted')], live: data, settings: { ...defaults, hosts: { mini: config } } });
    assert.deepEqual(result.candidates, [{ host: 'desk', here: true, busy: null, freeGb: null, lowDisk: false }]);
    assert.deepEqual(result.excluded, [{ host: 'mini', reason: 'no live T3 data' }, { host: 'unlisted', reason: 'not in dispatch.hosts' }]);
    assert.equal(result.pick.here, true);
    assert.ok(!('projectId' in result.pick) && !('runtimeMode' in result.pick));
  }
  const boundary = { ...snapshot, writtenAt: new Date(+now - 300000).toISOString() };
  assert.deepEqual(parseLiveData(JSON.stringify(boundary), now), boundary);
});

test('dispatch pick CLI gathers remote settings, live projects and host records for a backlog task', async (t) => {
  const h = home(t);
  const app = repoFixtures(t, h).addRepo(path.join(h, 'repo'));
  backlogTask(h, app, { slug: 'idea' });
  writeSettings(h, { auto: true, hosts: { mini: config } });
  const store = openStore(ledgerPaths(h), 'file');
  store.hosts.write(record('mini'));
  store.hosts.write(record('other'));
  store.close?.();
  writeFileSync(path.join(h, '.claude/ledger-live.json'), JSON.stringify(live({ mini: environment(0, repoKeyOf(app)) })));
  const run = (...args: string[]) => runInProcessWith(h, h, { clock: fakeClock(now.toISOString()) }, 'dispatch', 'pick', 'idea', '--repo', app, ...args);
  const result = JSON.parse(ok(await run('--json')));
  assert.equal(result.ok, true);
  assert.equal(result.ask, false);
  assert.deepEqual(result.pick, { host: 'mini', here: false, environmentId: 'mini', projectId: 'project', runtimeMode: config.runtimeMode, model: defaults.model, provider: defaults.provider });
  const lines = ok(await run()).trim().split('\n');
  assert.equal(lines.length, 2);
  assert.match(lines[0], /mini/);
  assert.match(lines[1], /other.*not in dispatch\.hosts/);
});

test('dispatch pick CLI returns the exact retired result and a JSON failure for a missing task', async (t) => {
  const h = home(t);
  const app = repoFixtures(t, h).addRepo(path.join(h, 'repo'));
  archivedTask(h, app, '2026-12-01', { slug: 'finished' });
  const run = (slug: string) => runInProcessWith(h, app, {}, 'dispatch', 'pick', slug, '--json');
  assert.deepEqual(JSON.parse(ok(await run('finished'))), { ok: true, pick: null, reason: 'finished is retired, not in the backlog' });
  const missing = await run('missing');
  assert.notEqual(missing.status, 0);
  const error = JSON.parse(missing.stdout);
  assert.equal(error.ok, false);
  assert.match(error.error, /missing/);
});
