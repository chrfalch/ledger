import assert from 'node:assert/strict';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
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
const defaults = { auto: false, model: 'claude-opus-5-5', provider: 'claudeAgent', hosts: {}, heavyRepos: [], heavyLabels: [], heavyMinMemoryGb: 32 };
const config = { runtimeMode: 'approval-required' } as const;
/** Where record() names the checkout of the repo on `host`. */
const checkoutOn = (host: string): string => `/Users/${host}/ledger`;
const record = (host: string, fields: Partial<HostRecord> = {}): HostRecord =>
  ({ host, environment: host, claims: [], repos: { [repoKey]: checkoutOn(host) }, freeGb: 120, diskWarnGb: 99.5, writtenAt: now.toISOString(), ...fields });
/** The record of mini with a checkout of the repo of `main` alone. */
const miniWith = (main: string, fields: Partial<HostRecord> = {}): HostRecord => record('mini', { repos: { [repoKeyOf(main)]: `/Users/mini/${path.basename(main)}` }, ...fields });
/** The setup of the project at the checkout record() names on `host`, with no look to copy. */
const setupAt = (host: string) => ({ repoKey, repoKeys: [repoKey, oldKey], workspaceRoot: checkoutOn(host), clone: false, title: 'ledger' });
const environment = (busy: number | null, key: string | null = repoKey) =>
  ({ reachable: true, busy, projects: [{ id: 'project', repoKey: key }] });
const live = (environments: Record<string, ReturnType<typeof environment>>) => ({ writtenAt: now.toISOString(), here: 'desk', environments });
const input = { thisHost: 'desk', repoKey, aliases: [oldKey], noRemote: false, now, heavy: false };
const unknownReposFolder = `no T3 project for ${repoKey}, and its repos folder is unknown (its ledger is older than this check, or its reposFolder setting is invalid)`;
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
    record('wrong-project', { freeGb: 0, repos: {} }), record('no-level', { diskWarnGb: undefined }),
    record('no-free', { freeGb: undefined }), record('low', { freeGb: 80 }), record('equal', { freeGb: 50, diskWarnGb: 50 }),
  ];
  const hosts = Object.fromEntries(records.slice(2).map(({ host }) => [host, config]));
  const result = pickMachine({ ...input, records, settings: { ...defaults, hosts }, live: live({
    offline: { ...environment(0), reachable: false }, 'wrong-project': environment(0, null),
    'no-level': environment(0), 'no-free': environment(0), low: environment(0), equal: environment(0),
  }) });
  assert.deepEqual(Object.fromEntries(result.excluded.map(({ host, reason, kind }) => [host, [kind, reason]])), {
    'no-id': ['requirement', 'no T3 environment id'], unlisted: ['requirement', 'not in dispatch.hosts'], unknown: ['requirement', 'T3 link not reachable'],
    offline: ['requirement', 'T3 link not reachable'], 'wrong-project': ['requirement', unknownReposFolder],
  });
  assert.deepEqual(Object.fromEntries(result.overridable.map(({ pick, reason, kind }) => [pick.host, [kind, reason]])), {
    'no-level': ['advice', 'no disk level in its record'], 'no-free': ['advice', 'no disk level in its record'],
    low: ['advice', 'low disk: 80 GB free, warning level 99.5 GB'], equal: ['advice', 'low disk: 50 GB free, warning level 50 GB'],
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
  assert.deepEqual(result.candidates[0], { host: 'idle', here: false, busy: 0, capacity: 1, load: 0, freeGb: 120, lowDisk: false });
  assert.deepEqual(result.pick, { host: 'idle', here: false, environmentId: 'idle', setup: setupAt('idle'), runtimeMode: config.runtimeMode, model: settings.model, provider: settings.provider });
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
  assert.deepEqual(pick({ desk: { runtimeMode: 'full-access' }, mini: config }), { host: 'desk', here: true, runtimeMode: 'full-access', model: defaults.model, provider: defaults.provider, setup: setupAt('desk') });
  assert.deepEqual(pick({ mini: config }), { host: 'desk', here: true, model: defaults.model, provider: defaults.provider, setup: setupAt('desk') });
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
    assert.deepEqual(result.candidates, [{ host: 'desk', here: true, busy: null, capacity: 1, load: null, freeGb: null, lowDisk: false }]);
    assert.deepEqual(result.excluded, [{ host: 'mini', reason: 'no live T3 data', kind: 'requirement' }, { host: 'unlisted', reason: 'not in dispatch.hosts', kind: 'requirement' }]);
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
  store.hosts.write(miniWith(app));
  store.hosts.write(record('other'));
  store.close?.();
  writeFileSync(path.join(h, '.claude/ledger-live.json'), JSON.stringify(live({ mini: environment(0, repoKeyOf(app)) })));
  const run = (...args: string[]) => runInProcessWith(h, h, { clock: fakeClock(now.toISOString()) }, 'dispatch', 'pick', 'idea', '--repo', app, ...args);
  const result = JSON.parse(ok(await run('--json')));
  assert.equal(result.ok, true);
  assert.equal(result.ask, false);
  const setup = { repoKey: repoKeyOf(app), repoKeys: [repoKeyOf(app).toLowerCase()], workspaceRoot: '/Users/mini/repo', clone: false, title: path.basename(repoKeyOf(app)) };
  assert.deepEqual(result.pick, { host: 'mini', here: false, environmentId: 'mini', setup, runtimeMode: config.runtimeMode, model: defaults.model, provider: defaults.provider });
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

/** A home where mini is in dispatch.hosts, with a checkout of app; `pick` runs `dispatch pick <slug> --json` with a checkout and a T3 project on mini for `projectRepo` alone. */
function withMini(t: TestContext) {
  const h = home(t);
  const fixtures = repoFixtures(t, h);
  const app = fixtures.addRepo(path.join(h, 'repo'));
  writeSettings(h, { auto: true, hosts: { mini: config } });
  const writeMini = (main: string): void => {
    const store = openStore(ledgerPaths(h), 'file');
    store.hosts.write(miniWith(main));
    store.close?.();
  };
  writeMini(app);
  const pick = async (slug: string, projectRepo: string) => {
    writeMini(projectRepo);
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

test('dispatch pick --json names the parent of a child as ledger notes note --task takes it, also of a parent in another repo, and none for a task with no parent', async (t) => {
  const { h, app, fixtures, pick } = withMini(t);
  const lib = fixtures.addRepo(path.join(h, 'repos/lib'));
  backlogTask(h, app, { slug: 'idea' });
  backlogTask(h, app, { slug: 'epic', children: ['- part', `- lib-part @ ${lib}`] });
  backlogTask(h, app, { slug: 'part', parent: 'epic' });
  backlogTask(h, lib, { slug: 'lib-part', parent: `epic @ ${app}` });

  assert.equal((await pick('idea', app)).parent, undefined);
  assert.equal((await pick('part', app)).parent, `epic@${app}`);
  const libPart = await pick(`lib-part@${lib}`, lib);
  assert.equal(libPart.task.slug, 'lib-part');
  assert.equal(libPart.parent, `epic@${app}`);
});

test('dispatch pick --json lists every eligible machine, this one too, as an alternative, the pick first', async (t) => {
  const { h, app, pick } = withMini(t);
  backlogTask(h, app, { slug: 'idea' });

  const result = await pick('idea', app);
  assert.equal(result.alternatives.length, 2);
  assert.deepEqual(result.alternatives[0], result.pick);
  assert.ok(result.alternatives.some(({ host }: { host: string }) => host === 'mini'));
});

test('dispatch pick --quick picks for the repo of the checkout, with no task', async (t) => {
  const { h, app } = withMini(t);
  writeFileSync(path.join(h, '.claude/ledger-live.json'), JSON.stringify(live({ mini: environment(0, repoKeyOf(app)) })));
  const quick = async (cwd: string, ...args: string[]) =>
    JSON.parse(ok(await runInProcessWith(h, cwd, { clock: fakeClock(now.toISOString()) }, 'dispatch', 'pick', '--quick', '--json', ...args)));

  const result = await quick(app);
  assert.deepEqual(result.quick, { main: app, key: repoKeyOf(app) });
  assert.equal('task' in result, false);
  assert.equal(result.pick.host, 'mini');
  assert.equal(result.ask, false);
  assert.deepEqual(result.alternatives[0], result.pick);

  const nested = path.join(app, 'src');
  mkdirSync(nested);
  assert.deepEqual((await quick(h, '--repo', nested)).quick, { main: app, key: repoKeyOf(app) });

  writeSettings(h, { auto: false, hosts: { mini: config } });
  assert.equal((await quick(app)).ask, true);
});

test('dispatch pick --quick picks no machine, with the reason, in a folder outside any checkout', async (t) => {
  const { h } = withMini(t);
  const loose = path.join(h, 'loose');
  mkdirSync(loose);
  const result = JSON.parse(ok(await runInProcessWith(h, loose, {}, 'dispatch', 'pick', '--quick', '--json')));
  assert.equal(result.ok, true);
  assert.equal(result.pick, null);
  assert.match(result.reason, /not in a git repository/);
});

test('dispatch pick takes a slug or --quick, not both and not neither', async (t) => {
  const { h, app } = withMini(t);
  backlogTask(h, app, { slug: 'idea' });
  for (const args of [['idea', '--quick'], []]) {
    const ran = await runInProcessWith(h, app, {}, 'dispatch', 'pick', ...args, '--json');
    assert.equal(ran.status, 2, JSON.stringify(ran));
    assert.match(ran.stdout + ran.stderr, /slug.*--quick|--quick.*slug/, JSON.stringify(ran));
  }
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

test('dispatch settings come from the fleet settings in the store, else the local dispatch key, else the defaults', (t) => {
  const h = home(t);
  const store = openStore(ledgerPaths(h), 'file');
  try {
    assert.deepEqual(settings.readDispatchSettings(h, store.fleet), defaults);
    writeSettings(h, { auto: true, model: 'local-model' });
    assert.deepEqual(settings.readDispatchSettings(h, store.fleet), { ...defaults, auto: true, model: 'local-model' });
    store.fleet.write({ provider: 'codex' }, now);
    assert.deepEqual(settings.readDispatchSettings(h, store.fleet), { ...defaults, provider: 'codex' }, 'the store copy replaces the local key whole');
    writeFileSync(settings.settingsFile(h), '{ broken');
    assert.deepEqual(settings.readDispatchSettings(h, store.fleet), { ...defaults, provider: 'codex' }, 'a store copy needs no local file');
  } finally {
    store.close?.();
  }
});

test('a dispatch rule broken in the store copy names the store, and one broken in the local key names the settings file', (t) => {
  const h = home(t);
  const store = openStore(ledgerPaths(h), 'file');
  try {
    writeSettings(h, { auto: 'yes' });
    assert.throws(() => settings.readDispatchSettings(h, store.fleet), /dispatch\.auto.*ledger-settings\.json/);
    // By hand, as a pull would bring it: no store writes settings that break the dispatch rules.
    writeFileSync(store.fleet.location(), JSON.stringify({ writtenAt: now.toISOString(), dispatch: { auto: 'yes' } }));
    assert.throws(() => settings.readDispatchSettings(h, store.fleet), (error: Error) => /dispatch\.auto/.test(error.message) && error.message.includes(store.fleet.location()));
    assert.throws(() => settings.parseDispatchSettings({ hosts: [] }, 'the place'), /"dispatch\.hosts" in the place must be/);
  } finally {
    store.close?.();
  }
});

test('dispatch pick takes the hosts from the fleet settings in the store over the local dispatch key', async (t) => {
  const { h, app, pick } = withMini(t);
  backlogTask(h, app, { slug: 'idea' });
  assert.equal((await pick('idea', app)).pick?.host, 'mini');
  const store = openStore(ledgerPaths(h), 'file');
  store.fleet.write({ auto: true, hosts: {} }, now);
  store.close?.();
  const result = await pick('idea', app);
  assert.equal(result.pick?.host, 'desk', JSON.stringify(result));
  assert.deepEqual(result.excluded, [{ host: 'mini', reason: 'not in dispatch.hosts', kind: 'requirement' }]);
});

test('dispatch pick of an active parent with a backlog child picks for the child', async (t) => {
  const { h, app, fixtures, pick } = withMini(t);
  fixtures.addTask(app, { slug: 'epic', children: ['- part'] });
  backlogTask(h, app, { slug: 'part', parent: 'epic' });
  const result = await pick('epic', app);
  assert.equal(result.pick?.host, 'mini', JSON.stringify(result));
});

// --- Capacity, stale records and heavy tasks ---

test('dispatch settings accept a capacity per host, heavy repos in any case, and a heavy memory level', (t) => {
  const h = home(t);
  const hosts = { mini: { capacity: 2 }, max: { runtimeMode: 'auto', capacity: 6 }, air: { runtimeMode: 'auto' } };
  writeSettings(h, { hosts, heavyRepos: ['GitHub.com/Me/App'], heavyMinMemoryGb: 48 });
  assert.deepEqual(settings.readDispatchSettings(h), { ...defaults, hosts, heavyRepos: ['github.com/me/app'], heavyMinMemoryGb: 48 });
  for (const [dispatch, message] of [
    [{ hosts: { mini: {} } }, /dispatch\.hosts\.mini.*runtimeMode.*capacity/i],
    [{ hosts: { mini: { capacity: 0 } } }, /dispatch\.hosts\.mini\.capacity.*whole number/i],
    [{ hosts: { mini: { capacity: 1.5 } } }, /dispatch\.hosts\.mini\.capacity.*whole number/i],
    [{ hosts: { mini: { capacity: '2' } } }, /dispatch\.hosts\.mini\.capacity.*whole number/i],
    [{ heavyRepos: 'github.com/me/app' }, /dispatch\.heavyRepos.*array/i],
    [{ heavyRepos: [''] }, /dispatch\.heavyRepos.*array/i],
    [{ heavyMinMemoryGb: 0 }, /dispatch\.heavyMinMemoryGb.*above 0/i],
    [{ heavyMinMemoryGb: '32' }, /dispatch\.heavyMinMemoryGb.*above 0/i],
  ] as const) {
    writeSettings(h, dispatch);
    assert.throws(() => settings.readDispatchSettings(h), message, JSON.stringify(dispatch));
  }
});

test('capacity is the override, else half the performance cores or one per 8 GB of memory, whichever is less, at least 1', async () => {
  const { capacityOf } = await import('../tools/ledger/dispatch.js');
  assert.equal(capacityOf(undefined), 1);
  assert.equal(capacityOf(record('mini', { perfCores: 4, memoryGb: 16 })), 2);
  assert.equal(capacityOf(record('max', { perfCores: 12, memoryGb: 64 })), 6);
  assert.equal(capacityOf(record('studio', { perfCores: 16, memoryGb: 32 })), 4);
  assert.equal(capacityOf(record('tiny', { perfCores: 1, memoryGb: 4 })), 1);
  assert.equal(capacityOf(record('half', { perfCores: 12 })), 1);
  assert.equal(capacityOf(record('half', { memoryGb: 64 })), 1);
  assert.equal(capacityOf(record('max', { perfCores: 12, memoryGb: 64 }), 3), 3);
  assert.equal(capacityOf(undefined, 5), 5);
});

test('a host with only a capacity in dispatch.hosts is no remote candidate', async () => {
  const { pickMachine } = await import('../tools/ledger/dispatch.js');
  const result = pickMachine({ ...input, records: [record('mini')], settings: { ...defaults, hosts: { mini: { capacity: 4 } } }, live: live({ mini: environment(0) }) });
  assert.deepEqual(result.excluded, [{ host: 'mini', reason: 'no runtimeMode in dispatch.hosts', kind: 'requirement' }]);
  assert.deepEqual(result.candidates.map(({ host }) => host), ['desk']);
});

test('a host with only an accounts pool in dispatch.hosts is no remote candidate, and one with a runtimeMode too is', async () => {
  const { pickMachine } = await import('../tools/ledger/dispatch.js');
  const accounts = { pool: ['claude-work', 'claude-home'] };
  const records = [record('mini'), record('max')];
  const result = pickMachine({ ...input, records, settings: { ...defaults, hosts: { mini: { accounts }, max: { ...config, accounts } } }, live: live({ mini: environment(0), max: environment(0) }) });
  assert.deepEqual(result.excluded, [{ host: 'mini', reason: 'no runtimeMode in dispatch.hosts', kind: 'requirement' }]);
  assert.deepEqual(result.candidates.map(({ host }) => host).sort(), ['desk', 'max']);
});

test('machines order by load, busy threads over capacity, before free disk', async () => {
  const { pickMachine } = await import('../tools/ledger/dispatch.js');
  const records = [
    record('desk', { perfCores: 2, memoryGb: 8 }),
    record('mini', { perfCores: 4, memoryGb: 16 }),
    record('max', { perfCores: 12, memoryGb: 64, freeGb: 200 }),
  ];
  const busy = live({ desk: environment(1), mini: environment(1), max: environment(2) });
  const result = pickMachine({ ...input, records, settings: { ...defaults, hosts: { mini: config, max: config } }, live: busy });
  assert.deepEqual(result.candidates.map(({ host, busy, capacity, load }) => [host, busy, capacity, load]), [['max', 2, 6, 2 / 6], ['mini', 1, 2, 0.5], ['desk', 1, 1, 1]]);
  assert.equal(result.pick.host, 'max');

  const overridden = pickMachine({ ...input, records, settings: { ...defaults, hosts: { mini: { ...config, capacity: 8 }, max: config, desk: { capacity: 4 } } }, live: busy });
  assert.deepEqual(overridden.candidates.map(({ host, capacity }) => [host, capacity]), [['mini', 8], ['desk', 4], ['max', 6]]);
});

test('at equal load more free disk wins, an unknown free disk ranks last, and then this machine', async () => {
  const { pickMachine } = await import('../tools/ledger/dispatch.js');
  const records = [record('desk', { freeGb: undefined }), record('roomy', { freeGb: 300 }), record('tight', { freeGb: 110 }), record('same', { freeGb: 110 })];
  const result = pickMachine({ ...input, records, settings: { ...defaults, hosts: { roomy: config, tight: config, same: config } },
    live: live({ desk: environment(0), roomy: environment(0), tight: environment(0), same: environment(0) }) });
  assert.deepEqual(result.candidates.map(({ host }) => host), ['roomy', 'same', 'tight', 'desk']);
  const local = pickMachine({ ...input, records: [record('desk', { freeGb: 110 }), record('tight', { freeGb: 110 })], settings: { ...defaults, hosts: { tight: config } },
    live: live({ desk: environment(0), tight: environment(0) }) });
  assert.deepEqual(local.candidates.map(({ host }) => host), ['desk', 'tight']);
});

test('a remote record older than 48 hours is stale and excluded; the record of this machine never is', async () => {
  const { pickMachine } = await import('../tools/ledger/dispatch.js');
  const old = (ms: number) => new Date(+now - ms).toISOString();
  const records = [record('desk', { writtenAt: old(30 * 86_400_000) }), record('gone', { writtenAt: old(48 * 3_600_000 + 1000) }), record('edge', { writtenAt: old(48 * 3_600_000) })];
  const result = pickMachine({ ...input, records, settings: { ...defaults, hosts: { gone: config, edge: config } },
    live: live({ desk: environment(5), edge: environment(1) }) });
  assert.deepEqual(result.excluded.map(({ host }) => host), ['gone']);
  assert.match(result.excluded[0].reason, /^stale/);
  assert.deepEqual(result.candidates.map(({ host }) => host), ['edge', 'desk']);
});

test('a stale remote record is no reason to exclude a machine that the live snapshot lists as reachable', async () => {
  const { pickMachine } = await import('../tools/ledger/dispatch.js');
  const old = new Date(+now - 30 * 86_400_000).toISOString();
  const records = [record('desk'), record('quiet', { writtenAt: old }), record('down', { writtenAt: old })];
  const result = pickMachine({ ...input, records, settings: { ...defaults, hosts: { quiet: config, down: config } },
    live: live({ desk: environment(5), quiet: environment(0), down: { ...environment(0), reachable: false } }) });
  assert.deepEqual(result.candidates.map(({ host }) => host), ['quiet', 'desk']);
  assert.deepEqual(result.excluded.map(({ host }) => host), ['down']);
  assert.match(result.excluded[0].reason, /^stale/);
});

test('a task is heavy when a repo key or alias is in dispatch.heavyRepos, or when its main checkout has an Xcode project', async (t) => {
  const { isHeavyTask } = await import('../tools/ledger/dispatch.js');
  const heavyIf = (repoKeys: string[], heavyRepos: string[], checkout: string | undefined) => isHeavyTask({ repoKeys, labels: [] }, { heavyRepos, heavyLabels: [] }, checkout);
  assert.equal(heavyIf([repoKey, oldKey], ['github.com/chrfalch/old'], undefined), true);
  assert.equal(heavyIf([repoKey], ['github.com/chrfalch/old'], undefined), false);
  const h = home(t);
  const checkout = (name: string, ...folders: string[]) => {
    const main = path.join(h, name);
    mkdirSync(main, { recursive: true });
    for (const folder of folders) mkdirSync(path.join(main, folder), { recursive: true });
    return main;
  };
  assert.equal(heavyIf([repoKey], [], checkout('workspace', 'ios/App.xcworkspace')), true);
  assert.equal(heavyIf([repoKey], [], checkout('project', 'ios/App.xcodeproj')), true);
  assert.equal(heavyIf([repoKey], [], checkout('mac', 'App.xcodeproj')), true);
  assert.equal(heavyIf([repoKey], [], checkout('web', 'src', 'ios/notes')), false);
  assert.equal(heavyIf([repoKey], [], checkout('deep', 'apps/ios/App.xcodeproj')), false);
  assert.equal(heavyIf([repoKey], [], path.join(h, 'missing')), false);
});

test('a heavy task excludes remote machines with too little or unknown memory, and ranks a small machine here after one that qualifies', async () => {
  const { pickMachine } = await import('../tools/ledger/dispatch.js');
  const records = [record('desk', { memoryGb: 16, perfCores: 8 }), record('mini', { memoryGb: 16 }), record('blank'), record('max', { memoryGb: 64, perfCores: 12 })];
  const result = pickMachine({ ...input, heavy: true, records, settings: { ...defaults, auto: true, hosts: { mini: config, blank: config, max: config } },
    live: live({ desk: environment(0), mini: environment(0), blank: environment(0), max: environment(3) }) });
  assert.deepEqual(result.excluded, []);
  assert.deepEqual(Object.fromEntries(result.overridable.map(({ pick, reason, kind }) => [pick.host, [kind, reason]])), {
    mini: ['advice', 'too little memory for a heavy task: 16 GB, needs 32 GB'],
    blank: ['advice', 'no memory size in its record, needed for a heavy task'],
  });
  assert.deepEqual(result.candidates.map(({ host }) => host), ['max', 'desk']);
  assert.equal(result.pick.host, 'max');
  assert.equal(result.ask, false);
  assert.equal(result.askReason, undefined);
});

test('a heavy task stays here when this machine has the memory', async () => {
  const { pickMachine } = await import('../tools/ledger/dispatch.js');
  const records = [record('desk', { memoryGb: 32, perfCores: 12 }), record('max', { memoryGb: 64, perfCores: 12 })];
  const result = pickMachine({ ...input, heavy: true, records, settings: { ...defaults, auto: true, hosts: { max: config } },
    live: live({ desk: environment(0), max: environment(1) }) });
  assert.deepEqual(result.candidates.map(({ host }) => host), ['desk', 'max']);
  assert.equal(result.pick.here, true);
  assert.equal(result.ask, false);
});

test('when no machine has the memory for a heavy task, this machine is the pick, and the pick asks with a reason', async () => {
  const { pickMachine } = await import('../tools/ledger/dispatch.js');
  const records = [record('desk', { memoryGb: 16 }), record('mini', { memoryGb: 24 })];
  const result = pickMachine({ ...input, heavy: true, records, settings: { ...defaults, auto: true, heavyMinMemoryGb: 48, hosts: { mini: config } },
    live: live({ desk: environment(4), mini: environment(0) }) });
  assert.deepEqual(result.excluded, []);
  assert.deepEqual(result.overridable.map(({ pick, reason, kind }) => [pick.host, kind, reason]), [['mini', 'advice', 'too little memory for a heavy task: 24 GB, needs 48 GB']]);
  assert.equal(result.pick.here, true);
  assert.equal(result.ask, true);
  assert.match(result.askReason ?? '', /heavy task.*48 GB/);
});

test('dispatch pick CLI counts a task heavy for an Xcode project in the checkout this machine\'s host record names, or for its repo in dispatch.heavyRepos', async (t) => {
  const { h, app, pick } = withMini(t);
  backlogTask(h, app, { slug: 'idea' });
  const store = openStore(ledgerPaths(h), 'file');
  store.hosts.write(record('desk', { repos: { [repoKeyOf(app)]: app } }));
  store.close?.();
  assert.equal((await pick('idea', app)).pick.host, 'mini');

  writeSettings(h, { auto: true, hosts: { mini: config }, heavyRepos: [repoKeyOf(app).toUpperCase()] });
  const listed = await pick('idea', app);
  assert.deepEqual(listed.excluded, []);
  assert.deepEqual(listed.overridable.map(({ pick, reason, kind }: { pick: { host: string }; reason: string; kind: string }) => [pick.host, kind, reason]), [['mini', 'advice', 'no memory size in its record, needed for a heavy task']]);
  assert.equal(listed.pick.here, true);
  assert.equal(listed.ask, true);
  assert.equal(typeof listed.askReason, 'string');

  writeSettings(h, { auto: true, hosts: { mini: config } });
  mkdirSync(path.join(app, 'ios/App.xcworkspace'), { recursive: true });
  const xcode = await pick('idea', app);
  assert.equal(xcode.pick.here, true);
  assert.equal(xcode.ask, true);
  const text = ok(await runInProcessWith(h, app, { clock: fakeClock(now.toISOString()) }, 'dispatch', 'pick', 'idea'));
  assert.ok(text.includes(xcode.askReason), text);
});

// --- Away schedules ---

const awayWindow = (days: settings.Weekday[], from: string, to: string): settings.AwayWindow => ({ days, from, to });

test('dispatch settings accept away windows and timeZone, allow a host with only away, and reject invalid values', (t) => {
  const h = home(t);
  const hosts = {
    mini: { runtimeMode: 'auto', timeZone: 'Europe/Oslo', away: [awayWindow(['mon', 'tue', 'thu', 'fri'], '07:00', '17:00')] },
    desk: { away: [awayWindow(['sat', 'sun'], '00:00', '23:59')] },
  };
  writeSettings(h, { hosts });
  const parsed = settings.readDispatchSettings(h);
  assert.deepEqual(parsed, { ...defaults, hosts });
  assert.equal('runtimeMode' in parsed.hosts.desk, false);
  assert.equal('capacity' in parsed.hosts.desk, false);
  assert.equal('timeZone' in parsed.hosts.desk, false);

  for (const [dispatch, message] of [
    [{ hosts: { mini: { timeZone: 'UTC' } } }, /dispatch\.hosts\.mini.*runtimeMode.*capacity.*away/i],
    [{ hosts: { mini: { away: 'mon' } } }, /dispatch\.hosts\.mini\.away/i],
    [{ hosts: { mini: { away: [] } } }, /dispatch\.hosts\.mini\.away/i],
    [{ hosts: { mini: { away: [null] } } }, /dispatch\.hosts\.mini\.away\[0\]/i],
    [{ hosts: { mini: { away: [{ days: [], from: '07:00', to: '17:00' }] } } }, /dispatch\.hosts\.mini\.away\[0\]\.days/i],
    [{ hosts: { mini: { away: [{ days: ['monday'], from: '07:00', to: '17:00' }] } } }, /dispatch\.hosts\.mini\.away\[0\]\.days/i],
    [{ hosts: { mini: { away: [{ days: ['Mon'], from: '07:00', to: '17:00' }] } } }, /dispatch\.hosts\.mini\.away\[0\]\.days/i],
    [{ hosts: { mini: { away: [{ days: ['mon', 'mon'], from: '07:00', to: '17:00' }] } } }, /dispatch\.hosts\.mini\.away\[0\]\.days/i],
    [{ hosts: { mini: { away: [{ days: ['mon'], from: '7:00', to: '17:00' }] } } }, /dispatch\.hosts\.mini\.away\[0\]\.from/i],
    [{ hosts: { mini: { away: [{ days: ['mon'], from: '24:00', to: '23:59' }] } } }, /dispatch\.hosts\.mini\.away\[0\]\.from/i],
    [{ hosts: { mini: { away: [{ days: ['mon'], from: '12:60', to: '17:00' }] } } }, /dispatch\.hosts\.mini\.away\[0\]\.from/i],
    [{ hosts: { mini: { away: [{ days: ['mon'], from: '07:00', to: '24:00' }] } } }, /dispatch\.hosts\.mini\.away\[0\]\.to/i],
    [{ hosts: { mini: { away: [{ days: ['mon'], from: '07:00', to: '17:99' }] } } }, /dispatch\.hosts\.mini\.away\[0\]\.to/i],
    [{ hosts: { mini: { away: [{ days: ['mon'], from: '17:00', to: '17:00' }] } } }, /dispatch\.hosts\.mini\.away\[0\]\.to.*later than from/i],
    [{ hosts: { mini: { away: [{ days: ['mon'], from: '18:00', to: '07:00' }] } } }, /dispatch\.hosts\.mini\.away\[0\]\.to.*later than from/i],
    [{ hosts: { mini: { runtimeMode: 'auto', timeZone: 'Mars/Olympus' } } }, /dispatch\.hosts\.mini\.timeZone/i],
    [{ hosts: { mini: { runtimeMode: 'auto', timeZone: '' } } }, /dispatch\.hosts\.mini\.timeZone/i],
    [{ hosts: { mini: { runtimeMode: 'auto', timeZone: 123 } } }, /dispatch\.hosts\.mini\.timeZone/i],
  ] as const) {
    writeSettings(h, dispatch);
    assert.throws(() => settings.readDispatchSettings(h), message, JSON.stringify(dispatch));
  }
});

test('awayUntil checks weekday, inclusive from / exclusive to boundaries, and timeZone conversion', async () => {
  const { awayUntil } = await import('../tools/ledger/dispatch.js');
  assert.equal(awayUntil(undefined, now), undefined);
  assert.equal(awayUntil({ runtimeMode: 'auto' }, now), undefined);
  assert.equal(awayUntil({ timeZone: 'UTC', away: [awayWindow(['thu'], '07:00', '17:00')] }, now), '17:00');
  assert.equal(
    awayUntil({
      timeZone: 'UTC',
      away: [awayWindow(['mon'], '07:00', '12:00'), awayWindow(['thu'], '09:00', '11:00'), awayWindow(['thu'], '08:00', '18:00')],
    }, now),
    '11:00',
  );
  assert.equal(awayUntil({ timeZone: 'UTC', away: [awayWindow(['mon', 'tue', 'wed', 'fri'], '07:00', '17:00')] }, now), undefined);
  assert.equal(awayUntil({ timeZone: 'UTC', away: [awayWindow(['thu'], '10:00', '17:00')] }, now), '17:00');
  assert.equal(awayUntil({ timeZone: 'UTC', away: [awayWindow(['thu'], '07:00', '10:00')] }, now), undefined);
  assert.equal(awayUntil({ timeZone: 'UTC', away: [awayWindow(['thu'], '10:01', '17:00')] }, now), undefined);
  assert.equal(awayUntil({ timeZone: 'UTC', away: [awayWindow(['thu'], '07:00', '10:01')] }, now), '10:01');
  assert.equal(awayUntil({ timeZone: 'Europe/Oslo', away: [awayWindow(['thu'], '11:00', '17:00')] }, now), '17:00');
  assert.equal(awayUntil({ timeZone: 'Europe/Oslo', away: [awayWindow(['thu'], '07:00', '11:00')] }, now), undefined);
  assert.equal(awayUntil({ timeZone: 'UTC', away: [awayWindow(['thu'], '11:00', '17:00')] }, now), undefined);
});

test('pickMachine excludes an away remote and keeps a remote outside its away window eligible', async () => {
  const { pickMachine } = await import('../tools/ledger/dispatch.js');
  const records = [record('desk'), record('mini'), record('open')];
  const result = pickMachine({
    ...input,
    records,
    settings: {
      ...defaults,
      auto: true,
      hosts: {
        mini: { ...config, timeZone: 'UTC', away: [awayWindow(['thu'], '07:00', '17:00')] },
        open: { ...config, timeZone: 'UTC', away: [awayWindow(['thu'], '11:00', '17:00')] },
      },
    },
    live: live({ desk: environment(2), mini: environment(0), open: environment(1) }),
  });
  assert.deepEqual(result.excluded, []);
  assert.deepEqual(result.overridable.map(({ pick, reason, kind }) => [pick.host, kind, reason]), [['mini', 'advice', 'away until 17:00']]);
  assert.deepEqual(result.candidates.map(({ host }) => host), ['open', 'desk']);
  assert.equal(result.pick.host, 'open');
  assert.equal(result.ask, false);
});

test('when this machine is away, pickMachine picks an eligible remote even when busier and ranks this machine last', async () => {
  const { pickMachine } = await import('../tools/ledger/dispatch.js');
  const records = [record('desk'), record('mini'), record('other')];
  const result = pickMachine({
    ...input,
    records,
    settings: {
      ...defaults,
      auto: true,
      hosts: {
        desk: { timeZone: 'UTC', away: [awayWindow(['thu'], '07:00', '17:00')] },
        mini: { ...config, timeZone: 'UTC', away: [awayWindow(['thu'], '07:00', '17:00')] },
        other: config,
      },
    },
    live: live({ desk: environment(0), mini: environment(0), other: environment(3) }),
  });
  assert.deepEqual(result.excluded, []);
  assert.deepEqual(result.overridable.map(({ pick, reason, kind }) => [pick.host, kind, reason]), [['mini', 'advice', 'away until 17:00']]);
  assert.deepEqual(result.candidates.map(({ host }) => host), ['other', 'desk']);
  assert.equal(result.pick.host, 'other');
  assert.equal(result.ask, false);
  assert.equal(result.askReason, undefined);
});

test('when this machine is away and no remote is eligible, this machine stays the pick and asks with the away reason', async () => {
  const { pickMachine } = await import('../tools/ledger/dispatch.js');
  const records = [record('desk', { memoryGb: 16 }), record('mini', { memoryGb: 64 })];
  const hosts = {
    desk: { timeZone: 'UTC', away: [awayWindow(['thu'], '07:00', '17:00')] },
    mini: { ...config, timeZone: 'UTC', away: [awayWindow(['thu'], '07:00', '17:00')] },
  };
  const result = pickMachine({
    ...input,
    records,
    settings: { ...defaults, auto: true, hosts },
    live: live({ desk: environment(0), mini: environment(0) }),
  });
  assert.equal(result.pick.here, true);
  assert.equal(result.ask, true);
  assert.equal(result.askReason, 'This machine is away until 17:00 by its dispatch.hosts schedule, and no other machine can take the task.');

  const both = pickMachine({
    ...input,
    heavy: true,
    records,
    settings: { ...defaults, auto: true, hosts },
    live: live({ desk: environment(0), mini: environment(0) }),
  });
  assert.equal(both.pick.here, true);
  assert.equal(both.ask, true);
  assert.equal(
    both.askReason,
    'A heavy task needs 32 GB of memory, and no machine that can take it has that much: this machine has 16 GB. This machine is away until 17:00 by its dispatch.hosts schedule, and no other machine can take the task.',
  );
});

test('a machine left out only for a soft reason is overridable, with the full pick a launch there needs', async () => {
  const { pickMachine } = await import('../tools/ledger/dispatch.js');
  const away = { ...config, timeZone: 'UTC', away: [awayWindow(['thu'], '07:00', '17:00')] };
  const records = [record('desk'), record('away'), record('low', { freeGb: 80 }), record('no-level', { diskWarnGb: undefined }), record('open')];
  const result = pickMachine({ ...input, records, settings: { ...defaults, auto: true, hosts: { away, low: config, 'no-level': config, open: config } },
    live: live({ desk: environment(2), away: environment(0), low: environment(0), 'no-level': environment(0), open: environment(1) }) });
  const remotePick = (host: string) => ({ host, here: false, environmentId: host, setup: setupAt(host), runtimeMode: config.runtimeMode, model: defaults.model, provider: defaults.provider });
  assert.deepEqual(result.overridable, [
    { pick: remotePick('away'), reason: 'away until 17:00', kind: 'advice' },
    { pick: remotePick('low'), reason: 'low disk: 80 GB free, warning level 99.5 GB', kind: 'advice' },
    { pick: remotePick('no-level'), reason: 'no disk level in its record', kind: 'advice' },
  ]);
  assert.deepEqual(result.excluded, []);
  assert.equal(result.pick.host, 'open');
  assert.deepEqual(result.alternatives.map(({ host }) => host), ['open', 'desk']);
  assert.equal(result.ask, false);
});

test('a heavy task lists a remote with too little or unknown memory as overridable', async () => {
  const { pickMachine } = await import('../tools/ledger/dispatch.js');
  const records = [record('desk', { memoryGb: 64 }), record('mini', { memoryGb: 16 }), record('blank')];
  const result = pickMachine({ ...input, heavy: true, records, settings: { ...defaults, hosts: { mini: config, blank: config } },
    live: live({ desk: environment(0), mini: environment(0), blank: environment(0) }) });
  assert.deepEqual(result.overridable.map(({ pick, reason }) => [pick.host, pick.setup.workspaceRoot, reason]), [
    ['mini', checkoutOn('mini'), 'too little memory for a heavy task: 16 GB, needs 32 GB'],
    ['blank', checkoutOn('blank'), 'no memory size in its record, needed for a heavy task'],
  ]);
});

test('a machine that also fails a hard check is not overridable, and excluded gives the hard reason', async () => {
  const { pickMachine } = await import('../tools/ledger/dispatch.js');
  const away = { ...config, timeZone: 'UTC', away: [awayWindow(['thu'], '07:00', '17:00')] };
  const old = new Date(+now - 30 * 86_400_000).toISOString();
  const records = [
    record('no-id', { environment: undefined, freeGb: 1 }), record('unlisted', { freeGb: 1 }), record('no-mode'), record('offline', { freeGb: 1 }),
    record('wrong-project', { freeGb: 1, repos: {} }), record('away-offline'), record('stale', { writtenAt: old }), record('stale-low', { writtenAt: old, freeGb: 1 }),
  ];
  const hosts = { 'no-mode': { capacity: 2 }, offline: config, 'wrong-project': config, 'away-offline': away, stale: config, 'stale-low': config };
  const result = pickMachine({ ...input, records, settings: { ...defaults, hosts },
    live: live({ offline: { ...environment(0), reachable: false }, 'wrong-project': environment(0, null), 'away-offline': { ...environment(0), reachable: false } }) });
  assert.deepEqual(result.overridable, []);
  assert.deepEqual(Object.fromEntries(result.excluded.map(({ host, reason }) => [host, reason.replace(/\d+ h ago$/, 'n h ago')])), {
    'no-id': 'no T3 environment id', unlisted: 'not in dispatch.hosts', 'no-mode': 'no runtimeMode in dispatch.hosts', offline: 'T3 link not reachable',
    'wrong-project': unknownReposFolder, 'away-offline': 'T3 link not reachable', stale: 'stale record: written n h ago', 'stale-low': 'stale record: written n h ago',
  });
});

test('with no live T3 data no machine is overridable', async () => {
  const { pickMachine } = await import('../tools/ledger/dispatch.js');
  const result = pickMachine({ ...input, records: [record('mini', { freeGb: 1 })], settings: { ...defaults, hosts: { mini: config } } });
  assert.deepEqual(result.excluded, [{ host: 'mini', reason: 'no live T3 data', kind: 'requirement' }]);
  assert.deepEqual(result.overridable, []);
});

test('dispatch pick --json lists the overridable machines with their picks and reasons', async (t) => {
  const h = home(t);
  const app = repoFixtures(t, h).addRepo(path.join(h, 'repo'));
  backlogTask(h, app, { slug: 'idea' });
  writeSettings(h, { hosts: { mini: config } });
  const store = openStore(ledgerPaths(h), 'file');
  store.hosts.write(miniWith(app, { freeGb: 80 }));
  store.close?.();
  writeFileSync(path.join(h, '.claude/ledger-live.json'), JSON.stringify(live({ mini: environment(0, repoKeyOf(app)) })));
  const result = JSON.parse(ok(await runInProcessWith(h, app, { clock: fakeClock(now.toISOString()) }, 'dispatch', 'pick', 'idea', '--json')));
  assert.deepEqual(result.overridable, [{
    pick: { host: 'mini', here: false, environmentId: 'mini', setup: { repoKey: repoKeyOf(app), repoKeys: [repoKeyOf(app).toLowerCase()], workspaceRoot: '/Users/mini/repo', clone: false, title: path.basename(repoKeyOf(app)) }, runtimeMode: config.runtimeMode, model: defaults.model, provider: defaults.provider },
    reason: 'low disk: 80 GB free, warning level 99.5 GB',
    kind: 'advice',
  }]);
  assert.deepEqual(result.excluded, []);
});

// --- Setting up a T3 project on a machine that has none for the repo ---

const MINI_REPOS = '/Users/mini/repos';
const project = (id: string, key: string | null, fields: object = {}) => ({ id, repoKey: key, ...fields });
const envWith = (busy: number | null, ...projects: ReturnType<typeof project>[]) => ({ reachable: true, busy, projects });
const remoteFields = (host: string) => ({ host, here: false, environmentId: host, runtimeMode: config.runtimeMode, model: defaults.model, provider: defaults.provider });
const cloned = { repoKey, repoKeys: [repoKey, oldKey], cloneUrl: `https://${repoKey}.git`, workspaceRoot: `${MINI_REPOS}/chrfalch/ledger`, clone: true, title: 'ledger' };
const { cloneUrl: _cloneUrl, ...inCheckout } = cloned;

test('a machine with no T3 project for the repo is eligible, with a setup that clones the repo into its repos folder', async () => {
  const { pickMachine } = await import('../tools/ledger/dispatch.js');
  const icon = { kind: 'lucide', name: 'book', color: '#336699' } as const;
  const result = pickMachine({ ...input, settings: { ...defaults, auto: true, hosts: { mini: config } },
    records: [record('desk'), record('mini', { reposFolder: MINI_REPOS, repos: {} })],
    live: live({
      desk: envWith(1, project('p-desk', repoKey, { title: 'Ledger', projectIcon: icon, faviconPath: 'web/favicon.svg' })),
      mini: envWith(0),
    }) });
  assert.deepEqual(result.pick, { ...remoteFields('mini'), setup: { ...cloned, title: 'Ledger', projectIcon: icon, faviconPath: 'web/favicon.svg' } });
  assert.ok(!('projectId' in result.pick));
  assert.deepEqual(result.candidates.map(({ host }) => host), ['mini', 'desk'], 'a setup pick ranks as one with a project');
  assert.deepEqual(result.excluded, []);
});

test('a setup on a machine whose host record names a checkout of the repo, or of an alias, uses that checkout and clones nothing', async () => {
  const { pickMachine } = await import('../tools/ledger/dispatch.js');
  const setupOf = (fields: Partial<HostRecord>) => {
    const { pick } = pickMachine({ ...input, settings: { ...defaults, hosts: { mini: config } }, records: [record('desk'), record('mini', fields)],
      live: live({ desk: environment(3, null), mini: envWith(0, project('other', 'github.com/me/else')) }) });
    return 'setup' in pick ? pick.setup : undefined;
  };
  assert.deepEqual(setupOf({ reposFolder: MINI_REPOS, repos: { [oldKey]: '/Users/mini/src/old' } }), { ...inCheckout, workspaceRoot: '/Users/mini/src/old', clone: false }, 'no clone address with no clone');
  assert.equal(setupOf({ repos: { [repoKey.toUpperCase()]: '/Users/mini/code/ledger' } })?.workspaceRoot, '/Users/mini/code/ledger', 'no reposFolder needed beside a checkout');
});

test('a setup copies the title and icon of a project for the repo in another environment: this machine first, then the others by id', async () => {
  const { pickMachine } = await import('../tools/ledger/dispatch.js');
  const setupOf = (environments: Record<string, ReturnType<typeof envWith>>) => {
    const { pick } = pickMachine({ ...input, settings: { ...defaults, hosts: { mini: config } }, records: [record('desk', { freeGb: 1 }), record('mini', { reposFolder: MINI_REPOS, repos: {} })],
      live: live({ mini: envWith(0), ...environments }) });
    return 'setup' in pick ? pick.setup : undefined;
  };
  const alpha = envWith(0, project('p-alpha', oldKey.toUpperCase(), { title: 'Alpha title', projectIcon: { kind: 'monogram', text: 'A' } }));
  const zed = envWith(0, project('p-zed', repoKey, { title: 'Zed title' }));
  const desk = envWith(0, project('p-desk', repoKey, { title: 'Here title', projectIcon: { kind: 'emoji', emoji: 'x' } }));
  assert.deepEqual(setupOf({ zed, alpha, desk }), { ...cloned, title: 'Here title', projectIcon: { kind: 'emoji', emoji: 'x' } });
  assert.deepEqual(setupOf({ zed, alpha }), { ...cloned, title: 'Alpha title', projectIcon: { kind: 'monogram', text: 'A' } });
  assert.deepEqual(setupOf({ zed: envWith(0, project('p-zed', repoKey)) }), cloned, 'a source project with no title gives the name of the repo');
  assert.deepEqual(setupOf({}), cloned, 'no source project gives the name of the repo');
});

test('a setup copies the favicon path of the source project only when it is relative', async () => {
  const { pickMachine } = await import('../tools/ledger/dispatch.js');
  const setupOf = (faviconPath: string) => {
    const { pick } = pickMachine({ ...input, settings: { ...defaults, hosts: { mini: config } }, records: [record('desk', { freeGb: 1 }), record('mini', { reposFolder: MINI_REPOS, repos: {} })],
      live: live({ desk: envWith(0, project('p-desk', repoKey, { faviconPath })), mini: envWith(0) }) });
    return 'setup' in pick ? pick.setup : undefined;
  };
  assert.deepEqual(setupOf('public/icon.png'), { ...cloned, faviconPath: 'public/icon.png' });
  assert.deepEqual(setupOf('public/../web/icon.png'), { ...cloned, faviconPath: 'public/../web/icon.png' });
  assert.deepEqual(setupOf('/Users/desk/repos/ledger/public/icon.png'), cloned);
  for (const outside of ['../icon.png', '..', 'public/../../icon.png', './../icon.png']) assert.deepEqual(setupOf(outside), cloned, `${outside} leaves the repo`);
});

test('a machine that cannot get a T3 project for the repo stays excluded, and the reason says why', async () => {
  const { pickMachine } = await import('../tools/ledger/dispatch.js');
  const pickFor = (key: string, fields: Partial<HostRecord>, noRemote: boolean) =>
    pickMachine({ ...input, repoKey: key, aliases: [], noRemote, settings: { ...defaults, hosts: { mini: config } }, records: [record('mini', { repos: {}, ...fields })], live: live({ mini: envWith(0) }) });
  const reasonFor = (key: string, fields: Partial<HostRecord>, noRemote = false) => {
    const result = pickFor(key, fields, noRemote);
    assert.deepEqual(result.overridable, []);
    return result.excluded.find(({ host }) => host === 'mini')?.reason;
  };
  assert.equal(reasonFor('ledger', { reposFolder: MINI_REPOS }), 'no T3 project for ledger, and ledger has no remote to clone');
  assert.equal(reasonFor('/Users/desk/ledger', { reposFolder: MINI_REPOS }, true), 'no T3 project for /Users/desk/ledger, and /Users/desk/ledger has no remote to clone');
  assert.equal(reasonFor('/Users/desk/ledger', { reposFolder: MINI_REPOS }), 'no T3 project for /Users/desk/ledger, and /Users/desk/ledger has no remote to clone', 'a remote that is a local path exists only on its machine');
  assert.equal(reasonFor(repoKey, {}), unknownReposFolder);
  assert.equal(reasonFor('github.com/', { reposFolder: MINI_REPOS }), `no T3 project for github.com/, and github.com/ names no folder inside its repos folder ${MINI_REPOS}`);

  for (const [key, noRemote] of [['ledger', false], ['/Users/desk/ledger', true]] as const) {
    const { pick } = pickFor(key, { repos: { [key]: '/Users/mini/ledger' } }, noRemote);
    assert.equal('setup' in pick && pick.setup.workspaceRoot, '/Users/mini/ledger', `${key}: a checkout there needs no remote`);
    assert.equal('setup' in pick && 'cloneUrl' in pick.setup, false);
  }
});

test('a machine left out only for a soft reason is overridable with its setup pick', async () => {
  const { pickMachine } = await import('../tools/ledger/dispatch.js');
  const result = pickMachine({ ...input, settings: { ...defaults, hosts: { low: config } }, records: [record('desk'), record('low', { freeGb: 80, reposFolder: MINI_REPOS, repos: {} })],
    live: live({ desk: environment(0), low: envWith(0) }) });
  assert.deepEqual(result.overridable, [{ pick: { ...remoteFields('low'), setup: cloned }, reason: 'low disk: 80 GB free, warning level 99.5 GB', kind: 'advice' }]);
});

test('dispatch pick names the root of the T3 project it launches in, and whether it clones there first, and --json carries the setup', async (t) => {
  const h = home(t);
  copyFileSync(path.join(REPO, 'ledger.template.md'), path.join(h, '.claude/ledger.template.md'));
  const app = repository(h, path.join(h, 'repo'));
  const key = 'github.com/me/app';
  git(h, app, 'remote', 'set-url', 'origin', `https://${key}.git`);
  ok(await runInProcess(h, app, 'task', 'new', 'idea', '--goal', 'In app.'));
  writeSettings(h, { auto: true, hosts: { mini: config } });
  const writeMini = (fields: Partial<HostRecord>): void => {
    const store = openStore(ledgerPaths(h), 'file');
    store.hosts.write(record('mini', { reposFolder: MINI_REPOS, ...fields }));
    store.close?.();
  };
  writeMini({ repos: { [key]: '/Users/mini/app' } });
  writeFileSync(path.join(h, '.claude/ledger-live.json'), JSON.stringify(live({ desk: envWith(2, project('p-desk', key, { title: 'App' })), mini: envWith(0) })));
  const run = (...args: string[]) => runInProcessWith(h, app, { clock: fakeClock(now.toISOString()) }, 'dispatch', 'pick', 'idea', ...args);

  const result = JSON.parse(ok(await run('--json')));
  assert.deepEqual(result.pick, { ...remoteFields('mini'), setup: { repoKey: key, repoKeys: [key], workspaceRoot: '/Users/mini/app', clone: false, title: 'App' } });
  assert.equal(ok(await run()).trim(), 'Pick: mini (in the T3 project at /Users/mini/app)');

  writeMini({ repos: {} });
  const { setup } = JSON.parse(ok(await run('--json'))).pick as { setup: { workspaceRoot: string; clone: boolean } };
  assert.equal(setup.clone, true, JSON.stringify(setup));
  assert.equal(ok(await run()).trim(), `Pick: mini (in the T3 project at ${setup.workspaceRoot}, cloned there first)`);
});

// --- Launch by the root of the checkout the host record names ---

test('a remote pick sets up the project at the checkout its host record names, never a project of the repo T3 lists at another folder', async () => {
  const { pickMachine } = await import('../tools/ledger/dispatch.js');
  const result = pickMachine({ ...input, settings: { ...defaults, auto: true, hosts: { mini: config } },
    records: [record('desk', { freeGb: 1 }), record('mini', { repos: { [repoKey]: '/Users/mini/ledger' } })],
    live: live({ mini: envWith(0, project('p-second', repoKey, { workspaceRoot: '/Users/mini/second/ledger' })) }) });
  assert.deepEqual(result.pick, { ...remoteFields('mini'), setup: { ...inCheckout, workspaceRoot: '/Users/mini/ledger', clone: false } });
});

test('the local pick carries the setup of the project at this machine’s checkout from its host record, else why it has none', async () => {
  const { pickMachine } = await import('../tools/ledger/dispatch.js');
  const localPick = (records: HostRecord[], noRemote = false) =>
    pickMachine({ ...input, noRemote, settings: defaults, records, live: live({ desk: envWith(0, project('p-second', repoKey, { workspaceRoot: '/Users/desk/second/ledger' })) }) }).pick;
  const here = { host: 'desk', here: true, model: defaults.model, provider: defaults.provider };
  assert.deepEqual(localPick([record('desk', { repos: { [oldKey]: '/Users/desk/ledger' } })]), { ...here, setup: { ...inCheckout, workspaceRoot: '/Users/desk/ledger', clone: false } });
  assert.deepEqual(localPick([record('desk', { reposFolder: '/Users/desk/repos', repos: {} })]), { ...here, setup: { ...cloned, workspaceRoot: '/Users/desk/repos/chrfalch/ledger' } });
  assert.deepEqual(localPick([record('desk', { repos: {} })]), { ...here, problem: 'its repos folder is unknown (its ledger is older than this check, or its reposFolder setting is invalid)' });
  assert.deepEqual(localPick([record('desk', { reposFolder: '/Users/desk/repos', repos: {} })], true), { ...here, problem: `${repoKey} has no remote to clone` });
  assert.deepEqual(localPick([]), { ...here, problem: 'this machine has no host record' });
});

test('a host record that lists an alias of the repo before its current key gives the checkout of the current key', async () => {
  const { pickMachine } = await import('../tools/ledger/dispatch.js');
  const result = pickMachine({ ...input, settings: { ...defaults, auto: true, hosts: { mini: config } },
    records: [record('desk', { freeGb: 1 }), record('mini', { repos: { [oldKey]: '/Users/mini/old-ledger', [repoKey]: '/Users/mini/ledger' } })],
    live: live({ mini: envWith(0) }) });
  assert.deepEqual(result.pick, { ...remoteFields('mini'), setup: { ...inCheckout, workspaceRoot: '/Users/mini/ledger', clone: false } });
});

test('repo keys that are paths match a host record only in the same case, as two folders apart', async () => {
  const { pickMachine } = await import('../tools/ledger/dispatch.js');
  const rootOf = (repos: Record<string, string>): string | undefined => {
    const { pick } = pickMachine({ ...input, repoKey: '/Users/desk/App', aliases: [], noRemote: true, settings: defaults, records: [record('desk', { repos })], live: live({ desk: envWith(0) }) });
    return 'setup' in pick ? pick.setup.workspaceRoot : undefined;
  };
  assert.equal(rootOf({ '/Users/desk/app': '/Users/desk/app', '/Users/desk/App': '/Users/desk/App' }), '/Users/desk/App');
  assert.equal(rootOf({ '/Users/desk/app': '/Users/desk/app' }), undefined, 'another folder’s checkout was taken');
});

// --- Disabled machines ---

test('dispatch settings allow a host with only disabled, and refuse a disabled that is no boolean', (t) => {
  const h = home(t);
  const hosts = { mini: { disabled: true }, desk: { ...config, disabled: false } };
  writeSettings(h, { hosts });
  assert.deepEqual(settings.readDispatchSettings(h), { ...defaults, hosts });
  for (const [dispatch, message] of [
    [{ hosts: { mini: { disabled: 'yes' } } }, /dispatch\.hosts\.mini\.disabled.*true or false/],
    [{ hosts: { mini: { disabled: 1 } } }, /dispatch\.hosts\.mini\.disabled.*true or false/],
    [{ hosts: { mini: {} } }, /dispatch\.hosts\.mini.*runtimeMode, capacity, away, disabled or accounts/],
  ] as const) {
    writeSettings(h, dispatch);
    assert.throws(() => settings.readDispatchSettings(h), message, JSON.stringify(dispatch));
  }
});

test('a disabled remote is left out as overridable, before an away window or low disk, and only after every hard check', async () => {
  const { pickMachine } = await import('../tools/ledger/dispatch.js');
  const away = [awayWindow(['thu'], '07:00', '17:00')];
  const records = [record('desk'), record('off', { freeGb: 1 }), record('off-offline'), record('off-no-mode'), record('open')];
  const hosts = {
    off: { ...config, timeZone: 'UTC', away, disabled: true },
    'off-offline': { ...config, disabled: true },
    'off-no-mode': { disabled: true },
    open: { ...config, disabled: false },
  };
  const result = pickMachine({ ...input, records, settings: { ...defaults, auto: true, hosts },
    live: live({ desk: environment(2), off: environment(0), 'off-offline': { ...environment(0), reachable: false }, 'off-no-mode': environment(0), open: environment(1) }) });
  assert.deepEqual(result.excluded, [
    { host: 'off-offline', reason: 'T3 link not reachable', kind: 'requirement' },
    { host: 'off-no-mode', reason: 'no runtimeMode in dispatch.hosts', kind: 'requirement' },
  ]);
  assert.deepEqual(result.overridable, [{
    pick: { host: 'off', here: false, environmentId: 'off', setup: setupAt('off'), runtimeMode: config.runtimeMode, model: defaults.model, provider: defaults.provider },
    reason: 'disabled by the operator',
    kind: 'advice',
  }]);
  assert.equal(result.pick.host, 'open');
  assert.equal(result.ask, false);
});

test('when this machine is disabled, pickMachine picks an eligible remote even when busier and ranks this machine last', async () => {
  const { pickMachine } = await import('../tools/ledger/dispatch.js');
  const result = pickMachine({ ...input, records: [record('desk'), record('other')], settings: { ...defaults, auto: true, hosts: { desk: { disabled: true }, other: config } },
    live: live({ desk: environment(0), other: environment(3) }) });
  assert.deepEqual(result.candidates.map(({ host }) => host), ['other', 'desk']);
  assert.equal(result.pick.host, 'other');
  assert.equal(result.ask, false);
  assert.equal(result.askReason, undefined);
});

test('when this machine is disabled and no remote is eligible, this machine stays the pick and asks with the disabled reason', async () => {
  const { pickMachine } = await import('../tools/ledger/dispatch.js');
  const reason = 'This machine is disabled by the operator (ledger hosts enable desk turns it back on), and no other machine can take the task.';
  const hosts = { desk: { timeZone: 'UTC', away: [awayWindow(['thu'], '07:00', '17:00')], disabled: true }, mini: { ...config, disabled: true } };
  const result = pickMachine({ ...input, records: [record('desk'), record('mini')], settings: { ...defaults, auto: true, hosts }, live: live({ desk: environment(0), mini: environment(0) }) });
  assert.equal(result.pick.here, true);
  assert.equal(result.ask, true);
  assert.equal(result.askReason, reason, 'disabled stands in for the away window, as it does for a remote');
  assert.deepEqual(result.overridable.map(({ pick, reason }) => [pick.host, reason]), [['mini', 'disabled by the operator']]);
});

// --- Requirements ---

test('a task that requires an Xcode excludes a remote that fails it for good, and leaves out one with no Xcode list as overridable', async () => {
  const { pickMachine } = await import('../tools/ledger/dispatch.js');
  const records = [record('desk', { xcode: ['27.3'] }), record('old', { xcode: ['27.2.0'] }), record('none', { xcode: [] }), record('blank'), record('new', { xcode: ['27.3.0'] })];
  const hosts = { old: config, none: config, blank: config, new: config };
  const result = pickMachine({ ...input, requires: ['xcode>=27.3'], records, settings: { ...defaults, auto: true, hosts },
    live: live({ desk: environment(1), old: environment(0), none: environment(0), blank: environment(0), new: environment(0) }) });
  assert.deepEqual(Object.fromEntries(result.excluded.map(({ host, reason, kind }) => [host, [kind, reason]])), {
    old: ['requirement', 'needs xcode>=27.3, has 27.2.0'], none: ['requirement', 'needs xcode>=27.3, has none'],
  });
  assert.deepEqual(result.overridable.map(({ pick, reason, kind }) => [pick.host, kind, reason]), [['blank', 'advice', 'xcode unknown']]);
  assert.deepEqual(result.candidates.map(({ host }) => host), ['new', 'desk']);
  assert.equal(result.ask, false);
});

test('when this machine fails a requirement it ranks after each remote that meets it, and when none does the pick picks no machine, with the reason', async () => {
  const { pickMachine, machineFor } = await import('../tools/ledger/dispatch.js');
  const settings = { ...defaults, auto: true, hosts: { mini: config } };
  const machines = (mini: Partial<HostRecord>) =>
    ({ ...input, requires: ['xcode>=27.3'], records: [record('desk', { xcode: ['27.2'] }), record('mini', mini)], settings, live: live({ desk: environment(0), mini: environment(3) }) });

  const elsewhere = pickMachine(machines({ xcode: ['27.3'] }));
  assert.deepEqual(elsewhere.candidates.map(({ host }) => host), ['mini', 'desk']);
  assert.equal(elsewhere.pick.host, 'mini');
  assert.equal(elsewhere.ask, false);
  assert.equal(elsewhere.askReason, undefined);
  assert.deepEqual(machineFor(machines({ xcode: ['27.3'] })), elsewhere);

  const nowhere = machineFor(machines({ xcode: ['27.2'] }));
  assert.equal(nowhere.pick, null);
  assert.match('reason' in nowhere ? nowhere.reason : '', /needs xcode>=27\.3, has 27\.2/);
  assert.deepEqual(nowhere.excluded.map(({ host, kind }) => [host, kind]), [['mini', 'requirement'], ['desk', 'requirement']]);
});

test('a pick of no machine, as this machine fails a requirement, does not say no other machine meets it when one is left out only for advice', async () => {
  const { machineFor } = await import('../tools/ledger/dispatch.js');
  const settings = { ...defaults, auto: true, hosts: { mini: { ...config, disabled: true } } };
  const result = machineFor({ ...input, requires: ['xcode>=27.3'], records: [record('desk', { xcode: ['27.2'] }), record('mini', { xcode: ['27.3'] })], settings,
    live: live({ desk: environment(0), mini: environment(0) }) });
  assert.equal(result.pick, null);
  assert.ok('reason' in result, JSON.stringify(result));
  assert.match(result.reason, /needs xcode>=27\.3, has 27\.2/);
  assert.doesNotMatch(result.reason, /no other machine/);
  assert.deepEqual(result.overridable.map(({ pick, reason }) => [pick.host, reason]), [['mini', 'disabled by the operator']]);
});

test('this machine with no Xcode list ranks last for a task with requirements, and the question says its Xcode is unknown', async () => {
  const { pickMachine } = await import('../tools/ledger/dispatch.js');
  const result = pickMachine({ ...input, requires: ['xcode>=27.3'], records: [record('desk'), record('mini', { xcode: ['27.2'] })],
    settings: { ...defaults, auto: true, hosts: { mini: config } }, live: live({ desk: environment(0), mini: environment(0) }) });
  assert.equal(result.pick.here, true);
  assert.equal(result.ask, true);
  assert.match(result.askReason ?? '', /Xcode versions .*cannot be checked/);
  assert.doesNotMatch(result.askReason ?? '', /does not meet/);
});

test('a task whose - requires: line does not read excludes no remote, ranks this machine last, and always asks, naming the line', async () => {
  const { pickMachine } = await import('../tools/ledger/dispatch.js');
  const records = [record('desk', { xcode: ['27.3'] }), record('mini', { xcode: ['27.3'] })];
  const settings = { ...defaults, auto: true, hosts: { mini: config } };
  const result = pickMachine({ ...input, badRequires: 'xcode >= 27.3', records, settings, live: live({ desk: environment(0), mini: environment(3) }) });
  assert.deepEqual(result.excluded, []);
  assert.deepEqual(result.candidates.map(({ host }) => host), ['mini', 'desk']);
  assert.equal(result.ask, true);
  assert.match(result.askReason ?? '', /- requires: xcode >= 27\.3/);
  assert.match(result.askReason ?? '', /ledger task requires/);

  const alone = pickMachine({ ...input, badRequires: 'xcode >= 27.3', records: [record('desk')], settings, live: live({ desk: environment(0) }) });
  assert.equal(alone.pick.here, true);
  assert.equal(alone.ask, true);
  assert.match(alone.askReason ?? '', /- requires: xcode >= 27\.3/);
});

test('a task with no requirements picks as before, whatever Xcode each machine has', async () => {
  const { pickMachine } = await import('../tools/ledger/dispatch.js');
  const records = [record('desk', { xcode: [] }), record('mini', { xcode: ['26.0'] }), record('blank')];
  const args = { ...input, records, settings: { ...defaults, auto: true, hosts: { mini: config, blank: config } }, live: live({ desk: environment(2), mini: environment(0), blank: environment(1) }) };
  const before = pickMachine(args);
  assert.deepEqual(pickMachine({ ...args, requires: [] }), before);
  assert.deepEqual(before.candidates.map(({ host }) => host), ['mini', 'blank', 'desk']);
  assert.deepEqual(before.excluded, []);
});

test('dispatch pick CLI reads the requirements of the task', async (t) => {
  const { h, app, pick } = withMini(t);
  const file = backlogTask(h, app, { slug: 'idea' });
  writeFileSync(file, readFileSync(file, 'utf8').replace('- worktree: <path>', '- worktree: <path>\n- requires: xcode>=27.3'));
  const result = await pick('idea', app);
  assert.deepEqual(result.excluded, []);
  assert.deepEqual(result.overridable.map(({ pick, reason, kind }: { pick: { host: string }; reason: string; kind: string }) => [pick.host, kind, reason]), [['mini', 'advice', 'xcode unknown']]);
  assert.equal(result.pick.here, true);
  assert.equal(result.ask, true);

  writeFileSync(file, readFileSync(file, 'utf8').replace('- requires: xcode>=27.3', '- requires: Xcode>=27.3'));
  const unreadable = await pick('idea', app);
  assert.equal(unreadable.ask, true);
  assert.match(unreadable.askReason, /- requires: Xcode>=27\.3/);
});

test('dispatch pick --move CLI reads the requirements of the task, so it does not pick a machine that fails them', async (t) => {
  const { h, app, fixtures } = withMini(t);
  const store = openStore(ledgerPaths(h), 'file');
  store.hosts.write(miniWith(app, { xcode: ['27.2'] }));
  store.close?.();
  fixtures.addTask(app, { slug: 'busy' });
  const requires = (line: string): void => {
    const active = openStore(ledgerPaths(h), 'file');
    assert.ok(active.active.update(repoKeyOf(app), 'busy', (text) => text.replace(/\n- requires: .*/, '').replace('- worktree: ', `- requires: ${line}\n- worktree: `)));
    active.close?.();
  };
  const movePick = async () => {
    writeFileSync(path.join(h, '.claude/ledger-live.json'), JSON.stringify(live({ mini: environment(0, repoKeyOf(app)) })));
    return JSON.parse(ok(await runInProcessWith(h, app, { clock: fakeClock(now.toISOString()) }, 'dispatch', 'pick', 'busy', '--move', '--json')));
  };

  requires('xcode>=27.3');
  const result = await movePick();
  assert.deepEqual(result.excluded, [{ host: 'mini', reason: 'needs xcode>=27.3, has 27.2', kind: 'requirement' }], JSON.stringify(result));
  assert.notEqual(result.pick.host, 'mini');

  requires('Xcode>=27.3');
  const unreadable = await movePick();
  assert.equal(unreadable.ask, true, JSON.stringify(unreadable));
  assert.match(unreadable.askReason, /- requires: Xcode>=27\.3/);
});
