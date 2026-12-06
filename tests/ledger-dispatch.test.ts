import assert from 'node:assert/strict';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { HostRecord } from '../tools/ledger/hosts.js';
import { openStore } from '../tools/ledger/open-store.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import { remoteKey } from '../tools/ledger/repo-key.js';
import * as settings from '../tools/ledger/settings.js';
import { archivedTask, backlogTask, fakeClock, git, home, ledgerText, ok, repoFixtures, repoKeyOf, repository, runInProcess, runInProcessWith } from './ledger-core-fixtures.js';
import { REPO } from './helpers.js';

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

test('a local pick carries the runtimeMode of dispatch.hosts for this host, and none when that is unset', async () => {
  const { pickMachine } = await import('../tools/ledger/dispatch.js');
  const pick = (hosts: Record<string, typeof config | { runtimeMode: 'full-access' }>) =>
    pickMachine({ ...input, records: [record('desk')], settings: { ...defaults, hosts }, live: live({ desk: environment(0) }) }).pick;
  assert.deepEqual(pick({ desk: { runtimeMode: 'full-access' }, mini: config }), { host: 'desk', here: true, runtimeMode: 'full-access', model: defaults.model, provider: defaults.provider });
  assert.deepEqual(pick({ mini: config }), { host: 'desk', here: true, model: defaults.model, provider: defaults.provider });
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

test('a live snapshot dated in the future is not fresh', async () => {
  const { parseLiveData } = await import('../tools/ledger/dispatch.js');
  const snapshot = live({ mini: environment(0) });
  assert.equal(parseLiveData(JSON.stringify({ ...snapshot, writtenAt: new Date(+now + 60_000).toISOString() }), now), undefined);
  assert.deepEqual(parseLiveData(JSON.stringify(snapshot), now), snapshot);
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

test('dispatch pick CLI picks no machine, with the reason, for a retired task and for a slug no task has', async (t) => {
  const h = home(t);
  const app = repoFixtures(t, h).addRepo(path.join(h, 'repo'));
  archivedTask(h, app, '2026-12-01', { slug: 'finished' });
  const run = (slug: string, ...args: string[]) => runInProcessWith(h, app, {}, 'dispatch', 'pick', slug, ...args);
  assert.deepEqual(JSON.parse(ok(await run('finished', '--json'))), { ok: true, pick: null, reason: 'finished is retired, not in the backlog' });
  assert.deepEqual(JSON.parse(ok(await run('missing', '--json'))), { ok: true, pick: null, reason: 'No task ledger has the slug missing.' });
  assert.equal(ok(await run('missing')).trim(), 'No task ledger has the slug missing.');
});

test('dispatch pick CLI picks no machine, with the reason, on a machine with no task ledgers at all', async (t) => {
  const h = home(t);
  const app = repoFixtures(t, h).addRepo(path.join(h, 'repo'));
  const run = (...args: string[]) => runInProcessWith(h, app, {}, 'dispatch', 'pick', 'missing', ...args);
  assert.deepEqual(JSON.parse(ok(await run('--json'))), { ok: true, pick: null, reason: 'No task ledger has the slug missing.' });
  assert.equal(ok(await run()).trim(), 'No task ledger has the slug missing.');
});

/** A home where mini is in dispatch.hosts; `pick` runs `dispatch pick <slug> --json` with a T3 project on mini for `projectRepo` alone. */
function withMini(t: TestContext) {
  const h = home(t);
  const fixtures = repoFixtures(t, h);
  const app = fixtures.addRepo(path.join(h, 'repo'));
  writeSettings(h, { auto: true, hosts: { mini: config } });
  const store = openStore(ledgerPaths(h), 'file');
  store.hosts.write(record('mini'));
  store.close?.();
  const pick = async (slug: string, projectRepo: string) => {
    writeFileSync(path.join(h, '.claude/ledger-live.json'), JSON.stringify(live({ mini: environment(0, repoKeyOf(projectRepo)) })));
    return JSON.parse(ok(await runInProcessWith(h, app, { clock: fakeClock(now.toISOString()) }, 'dispatch', 'pick', slug, '--json')));
  };
  return { h, app, fixtures, pick };
}

test('dispatch pick of a backlog parent picks for its first ready child, in the repo of that child', async (t) => {
  const { h, app, fixtures, pick } = withMini(t);
  const lib = fixtures.addRepo(path.join(h, 'repos/lib'));
  backlogTask(h, app, { slug: 'epic', children: [`- lib-part @ ${lib}`] });
  backlogTask(h, lib, { slug: 'lib-part', parent: `epic @ ${app}` });
  const result = await pick('epic', lib);
  assert.equal(result.pick?.host, 'mini', JSON.stringify(result));
});

test('dispatch pick --json names the task it picked for: a backlog task itself, a parent the child ledger go would start', async (t) => {
  const { h, app, fixtures, pick } = withMini(t);
  const lib = fixtures.addRepo(path.join(h, 'repos/lib'));
  backlogTask(h, app, { slug: 'idea' });
  backlogTask(h, app, { slug: 'epic', children: [`- lib-part @ ${lib}`] });
  backlogTask(h, lib, { slug: 'lib-part', parent: `epic @ ${app}` });

  assert.deepEqual((await pick('idea', app)).task, { slug: 'idea', main: app, key: repoKeyOf(app) });
  assert.deepEqual((await pick('epic', lib)).task, { slug: 'lib-part', main: lib, key: repoKeyOf(lib) });
});

const LIB_KEY = 'github.com/me/lib';

test('dispatch pick <slug>@<key> picks for the task of the repo of that key, not of a folder here named like the key', async (t) => {
  const h = home(t);
  copyFileSync(path.join(REPO, 'ledger.template.md'), path.join(h, '.claude/ledger.template.md'));
  const app = repository(h, path.join(h, 'repo'));
  const lib = repository(h, path.join(h, 'repos', 'lib'));
  git(h, lib, 'remote', 'set-url', 'origin', `https://${LIB_KEY}.git`);
  ok(await runInProcess(h, app, 'task', 'new', 'kid', '--goal', 'In app.'));
  ok(await runInProcess(h, lib, 'task', 'new', 'kid', '--goal', 'In lib.'));
  mkdirSync(path.join(h, path.dirname(LIB_KEY)), { recursive: true });
  symlinkSync(app, path.join(h, LIB_KEY));

  const picked = JSON.parse(ok(await runInProcess(h, h, 'dispatch', 'pick', `kid@${LIB_KEY}`, '--json')));

  assert.deepEqual(picked.task, { slug: 'kid', main: lib, key: LIB_KEY });
});

// The remote stands in for the key's address, so a pick that cloned would succeed here, as it would on a real machine.
test('dispatch pick <slug>@<key> of a repo with no checkout here clones nothing, names no checkout in the host record, and picks no machine, with the reason', async (t) => {
  const h = home(t);
  const origin = path.join(h, 'remotes', 'lib.git');
  mkdirSync(origin, { recursive: true });
  git(h, origin, 'init', '--quiet', '--bare', '-b', 'main');
  appendFileSync(path.join(h, '.gitconfig'), `[url "${origin}"]\n\tinsteadOf = https://${LIB_KEY}.git\n`);
  const store = openStore(ledgerPaths(h), 'file');
  store.backlog.write(LIB_KEY, 'kid', ledgerText({ slug: 'kid', main: '/elsewhere/lib', branch: 'kid' }));
  store.close?.();

  const ran = await runInProcess(h, h, 'dispatch', 'pick', `kid@${LIB_KEY}`, '--json');

  assert.deepEqual(JSON.parse(ok(ran)), { ok: true, pick: null, reason: `kid is a task of the repo ${LIB_KEY}, which has no checkout on this machine. ledger go kid@${LIB_KEY} clones it.` });
  assert.equal(existsSync(path.join(h, 'repos')), false, 'the pick made a folder to clone into');
  assert.deepEqual(openStore(ledgerPaths(h), 'file').hosts.list().filter(({ repos }) => Object.hasOwn(repos, LIB_KEY)), []);
});

test('dispatch pick of an active parent with a backlog child picks for the child', async (t) => {
  const { h, app, fixtures, pick } = withMini(t);
  fixtures.addTask(app, { slug: 'epic', children: ['- part'] });
  backlogTask(h, app, { slug: 'part', parent: 'epic' });
  const result = await pick('epic', app);
  assert.equal(result.pick?.host, 'mini', JSON.stringify(result));
});
