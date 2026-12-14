// LLP 0004 "Machine": the pick's inputs come from the store and from T3, never from the caller's checkout, and each
// reason it gives is advice an operator may override or a requirement that refuses.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { HostRecord } from '../tools/ledger/hosts.js';
import { openStore } from '../tools/ledger/open-store.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import * as settings from '../tools/ledger/settings.js';
import { backlogTask, fakeClock, home, ledgerText, ok, putActive, repoFixtures, repoKeyOf, runInProcessWith, worktreeOf } from './ledger-core-fixtures.js';

const now = new Date('2026-12-03T10:00:00.000Z');
const repoKey = 'github.com/chrfalch/ledger';
const defaults = { auto: false, model: 'claude-opus-5-5', provider: 'claudeAgent', hosts: {}, heavyRepos: [], heavyLabels: [], heavyMinMemoryGb: 32 };
const config = { runtimeMode: 'approval-required' } as const;
const mailbox = { commit: 'abc1234', since: now.toISOString() };
const record = (host: string, fields: Partial<HostRecord> = {}): HostRecord =>
  ({ host, environment: host, claims: [], repos: { [repoKey]: `/Users/${host}/ledger` }, freeGb: 120, diskWarnGb: 99.5, writtenAt: now.toISOString(), ...fields });
const environment = (busy: number | null) => ({ reachable: true, busy, projects: [] });
const live = (environments: Record<string, ReturnType<typeof environment>>) => ({ writtenAt: now.toISOString(), here: 'desk', environments });
const input = { thisHost: 'desk', repoKey, aliases: [], noRemote: false, now, heavy: false };
const hostsOf = (result: { candidates: { host: string }[] }): string[] => result.candidates.map(({ host }) => host);
type Reason = { reason: string; kind?: string };
const excludedOf = ({ excluded }: { excluded: ({ host: string } & Reason)[] }) => Object.fromEntries(excluded.map(({ host, reason, kind }) => [host, [kind, reason]]));
const overridableOf = ({ overridable }: { overridable: ({ pick: { host: string } } & Reason)[] }) =>
  Object.fromEntries(overridable.map(({ pick, reason, kind }) => [pick.host, [kind, reason]]));

// --- Reachability: a mailbox in the host record, else a T3 reading ---

test('with no live T3 data a machine whose host record has a mailbox is a candidate, and one without is left out for a requirement', async () => {
  const { pickMachine } = await import('../tools/ledger/dispatch.js');
  const records = [record('desk'), record('mini', { mailbox }), record('max', { mailbox }), record('air')];
  const result = pickMachine({ ...input, records, settings: { ...defaults, auto: true, hosts: { mini: config, max: config, air: config } } });
  assert.deepEqual(hostsOf(result).sort(), ['desk', 'max', 'mini']);
  assert.deepEqual(excludedOf(result), { air: ['requirement', 'no live T3 data'] });
  assert.deepEqual(result.overridable, []);
  assert.ok(['mini', 'max'].includes(result.pick.host), JSON.stringify(result.pick));
});

test('a mailbox machine still needs a T3 environment id and a runtimeMode, and a mailbox keeps an old record from counting as stale', async () => {
  const { pickMachine } = await import('../tools/ledger/dispatch.js');
  const old = new Date(+now - 30 * 86_400_000).toISOString();
  const records = [record('desk'), record('no-id', { mailbox, environment: undefined }), record('no-mode', { mailbox }), record('old', { mailbox, writtenAt: old })];
  const result = pickMachine({ ...input, records, settings: { ...defaults, hosts: { 'no-id': config, 'no-mode': { capacity: 2 }, old: config } } });
  assert.deepEqual(excludedOf(result), {
    'no-id': ['requirement', 'no T3 environment id'],
    'no-mode': ['requirement', 'no runtimeMode in dispatch.hosts'],
  });
  assert.ok(hostsOf(result).includes('old'));
});

// --- The cache of last good T3 readings ---

test('a machine with no mailbox and no fresh reading uses its last good reading as advice, with the reading time, and is never picked over an eligible machine', async () => {
  const { pickMachine } = await import('../tools/ledger/dispatch.js');
  const readAt = '2026-12-03T08:00:00.000Z';
  const readings = { mini: { readAt, environment: environment(0) } };
  const records = [record('desk'), record('mini'), record('max', { mailbox })];
  const settings = { ...defaults, auto: true, hosts: { mini: config, max: config } };
  for (const snapshot of [undefined, live({ desk: environment(0) })]) {
    const result = pickMachine({ ...input, records, settings, readings, live: snapshot });
    assert.deepEqual(result.excluded, []);
    assert.equal(result.overridable.length, 1);
    const [{ pick, reason, kind }] = result.overridable;
    assert.equal(pick.host, 'mini');
    assert.equal(kind, 'advice');
    assert.ok(reason.includes(readAt), reason);
    assert.ok(!hostsOf(result).includes('mini'));
    assert.ok(hostsOf(result).includes('max'));
    assert.notEqual(result.pick.host, 'mini');
  }
});

test('a fresh reading that a machine is not reachable wins over its cached good reading, and no reading at all is a requirement', async () => {
  const { pickMachine } = await import('../tools/ledger/dispatch.js');
  const readings = { mini: { readAt: '2026-12-03T08:00:00.000Z', environment: environment(0) } };
  const records = [record('desk'), record('mini'), record('air')];
  const settings = { ...defaults, hosts: { mini: config, air: config } };
  const down = pickMachine({ ...input, records, settings, readings, live: live({ mini: { ...environment(0), reachable: false } }) });
  assert.deepEqual(excludedOf(down), { mini: ['requirement', 'T3 link not reachable'], air: ['requirement', 'T3 link not reachable'] });
  assert.deepEqual(down.overridable, []);
  const none = pickMachine({ ...input, records, settings, readings });
  assert.deepEqual(excludedOf(none), { air: ['requirement', 'no live T3 data'] });
});

test('dispatch pick CLI reads the cached T3 readings when the live file is stale', async (t) => {
  const { h, app, pick } = withMini(t, { mailbox: false });
  backlogTask(h, app, { slug: 'idea' });
  const readAt = '2026-12-03T09:30:00.000Z';
  writeFileSync(path.join(h, '.claude/ledger-t3-readings.json'), JSON.stringify({ mini: { readAt, environment: environment(0) } }));
  writeFileSync(path.join(h, '.claude/ledger-live.json'), JSON.stringify({ ...live({ mini: environment(0) }), writtenAt: new Date(+now - 600_000).toISOString() }));
  const result = await pick('idea');
  assert.deepEqual(result.excluded, []);
  assert.deepEqual(result.overridable.map(({ pick: { host }, kind }: { pick: { host: string }; kind: string }) => [host, kind]), [['mini', 'advice']]);
  assert.ok(result.overridable[0].reason.includes(readAt), result.overridable[0].reason);
  assert.equal(result.pick.here, true);
});

// --- Load ---

test('the load of a mailbox machine is its active claims in the store, not the busy threads of a T3 reading, and the less loaded one wins', async () => {
  const { pickMachine } = await import('../tools/ledger/dispatch.js');
  const sized = { mailbox, perfCores: 4, memoryGb: 16 };
  const records = [record('desk'), record('mini', sized), record('max', sized)];
  const result = pickMachine({ ...input, records, settings: { ...defaults, auto: true, hosts: { mini: config, max: config } },
    live: live({ mini: environment(0), max: environment(5) }), activeClaims: new Map([['mini', 1]]) });
  assert.deepEqual(result.candidates.slice(0, 2).map(({ host, busy, capacity, load }) => [host, busy, capacity, load]), [['max', 0, 2, 0], ['mini', 1, 2, 0.5]]);
  assert.equal(result.pick.host, 'max');
});

test('a mailbox machine at capacity is left out as advice, while one on the MCP fallback keeps today\'s order by busy threads', async () => {
  const { pickMachine } = await import('../tools/ledger/dispatch.js');
  const sized = { perfCores: 4, memoryGb: 16 };
  const records = [record('desk'), record('mini', { ...sized, mailbox }), record('max', { ...sized, mailbox }), record('air', sized)];
  const result = pickMachine({ ...input, records, settings: { ...defaults, auto: true, hosts: { mini: config, max: config, air: config } },
    live: live({ air: environment(2) }), activeClaims: new Map([['mini', 2], ['max', 1]]) });
  assert.deepEqual(result.excluded, []);
  assert.deepEqual(overridableOf(result), { mini: ['advice', 'at capacity: 2 claimed tasks of 2'] });
  assert.deepEqual(result.candidates.map(({ host, load }) => [host, load]), [['max', 0.5], ['air', 1], ['desk', null]]);
  assert.equal(result.pick.host, 'max');
});

test('dispatch pick CLI counts the live claims of the active tasks on each mailbox machine', async (t) => {
  const { h, app, pick } = withMini(t, { mailbox: true });
  backlogTask(h, app, { slug: 'idea' });
  const store = openStore(ledgerPaths(h), 'file');
  store.hosts.write(record('max', { mailbox, repos: { [repoKeyOf(app)]: '/Users/max/repo' } }));
  store.close?.();
  writeSettings(h, { auto: true, hosts: { mini: { ...config, capacity: 2 }, max: config } });
  const second = now.toISOString().replace('.000Z', 'Z');
  const claim = `- claim: session s-1 since ${second}, active ${second}`;
  const mini = path.join(h, 'mini/app');
  putActive(h, app, 'busy', ledgerText({ slug: 'busy', main: mini, worktree: worktreeOf(mini, 'busy'), branch: 'me/busy' }).replace('- design refs: none\n', `- design refs: none\n- host: mini\n${claim}\n`));
  const result = await pick('idea');
  const busy = Object.fromEntries(result.candidates.map(({ host, busy }: { host: string; busy: number | null }) => [host, busy]));
  assert.equal(busy.mini, 1, JSON.stringify(result.candidates));
  assert.equal(busy.max, 0);
  assert.equal(result.pick.host, 'max');
});

// --- Heavy tasks ---

test('a task is heavy for a label in dispatch.heavyLabels, a repo key in heavyRepos, or an Xcode project in the checkout it is given', async (t) => {
  const { isHeavyTask } = await import('../tools/ledger/dispatch.js');
  const h = home(t);
  const checkout = (name: string, ...folders: string[]) => {
    const main = path.join(h, name);
    mkdirSync(main, { recursive: true });
    for (const folder of folders) mkdirSync(path.join(main, folder), { recursive: true });
    return main;
  };
  const light = { heavyRepos: [], heavyLabels: [] };
  assert.equal(isHeavyTask({ repoKeys: [repoKey], labels: ['ios', 'ui'] }, { ...light, heavyLabels: ['ios'] }, undefined), true);
  assert.equal(isHeavyTask({ repoKeys: [repoKey], labels: ['ui'] }, { ...light, heavyLabels: ['ios'] }, undefined), false);
  assert.equal(isHeavyTask({ repoKeys: [repoKey, 'github.com/chrfalch/old'], labels: [] }, { ...light, heavyRepos: ['github.com/chrfalch/old'] }, undefined), true);
  assert.equal(isHeavyTask({ repoKeys: [repoKey], labels: [] }, light, checkout('workspace', 'ios/App.xcworkspace')), true);
  assert.equal(isHeavyTask({ repoKeys: [repoKey], labels: [] }, light, checkout('web', 'src')), false);
});

test('dispatch settings accept heavyLabels as labels in any case, and refuse anything else', (t) => {
  const h = home(t);
  writeSettings(h, { heavyLabels: ['iOS', 'android'] });
  assert.deepEqual(settings.readDispatchSettings(h), { ...defaults, heavyLabels: ['ios', 'android'] });
  for (const heavyLabels of ['ios', [''], ['two words'], [3]]) {
    writeSettings(h, { heavyLabels });
    assert.throws(() => settings.readDispatchSettings(h), /dispatch\.heavyLabels/, JSON.stringify(heavyLabels));
  }
});

test('dispatch pick CLI counts a task heavy by the checkout this machine\'s host record names, never the checkout it runs in', async (t) => {
  const { h, app, pick } = withMini(t, { mailbox: true });
  backlogTask(h, app, { slug: 'idea' });
  const recorded = path.join(h, 'recorded');
  mkdirSync(recorded, { recursive: true });
  const thisMachine = (checkout: string) => {
    const store = openStore(ledgerPaths(h), 'file');
    store.hosts.write(record('desk', { repos: { [repoKeyOf(app)]: checkout } }));
    store.close?.();
  };
  const heavyAdvice = { mini: ['advice', 'no memory size in its record, needed for a heavy task'] };

  mkdirSync(path.join(app, 'ios/App.xcworkspace'), { recursive: true });
  thisMachine(recorded);
  assert.deepEqual(overridableOf(await pick('idea')), {}, 'an Xcode project only in the checkout the pick runs in');

  mkdirSync(path.join(recorded, 'ios/App.xcodeproj'), { recursive: true });
  assert.deepEqual(overridableOf(await pick('idea')), heavyAdvice, 'an Xcode project in the checkout of the host record');
});

test('dispatch pick CLI counts a task heavy for a label in dispatch.heavyLabels', async (t) => {
  const { h, app, pick } = withMini(t, { mailbox: true });
  const file = backlogTask(h, app, { slug: 'idea' });
  writeFileSync(file, readFileSync(file, 'utf8').replace('- design refs: none', '- design refs: none\n- labels: ios'));
  assert.deepEqual(overridableOf(await pick('idea')), {});
  writeSettings(h, { auto: true, hosts: { mini: config }, heavyLabels: ['ios'] });
  assert.deepEqual(overridableOf(await pick('idea')), { mini: ['advice', 'no memory size in its record, needed for a heavy task'] });
});

// --- A child and its parent on two machines ---

const refusal = (x: string, parentHost: string, without: string): string =>
  `kid cannot start on ${x}: its parent epic runs on ${parentHost}, and ${without} has no mailbox. Its questions and its retire wake could not reach the parent. Start it on ${parentHost}.`;

test('a child starts on another machine than its parent\'s only when both have a mailbox; on the parent\'s machine it always may', async () => {
  const { pickMachine } = await import('../tools/ledger/dispatch.js');
  const childOf = { slug: 'kid', parent: 'epic', host: 'p' };
  const settings = { ...defaults, auto: true, hosts: { p: config, x: config } };
  const pick = (p: Partial<HostRecord>, x: Partial<HostRecord>) =>
    pickMachine({ ...input, childOf, records: [record('desk', { mailbox }), record('p', p), record('x', x)], settings, live: live({ p: environment(0), x: environment(0) }) });

  const xWithout = pick({ mailbox }, {});
  assert.deepEqual(excludedOf(xWithout), { x: ['requirement', refusal('x', 'p', 'x')] });
  assert.ok(hostsOf(xWithout).includes('p'));

  const pWithout = pick({}, { mailbox });
  assert.deepEqual(excludedOf(pWithout), { x: ['requirement', refusal('x', 'p', 'p')] });
  assert.ok(hostsOf(pWithout).includes('p'), 'the parent\'s machine needs no mailbox for its own child');

  const both = pick({ mailbox }, { mailbox });
  assert.deepEqual(both.excluded, []);
  assert.ok(hostsOf(both).includes('x'));
});

test('when this machine fails the parent rule and no other machine is eligible, the pick picks none, with the refusal, and keeps the advice an operator may override', async () => {
  const { machineFor } = await import('../tools/ledger/dispatch.js');
  const childOf = { slug: 'kid', parent: 'epic', host: 'p' };
  const result = machineFor({ ...input, childOf, records: [record('desk', { mailbox }), record('p')], settings: { ...defaults, auto: true, hosts: { p: { ...config, disabled: true } } },
    live: live({ desk: environment(0), p: environment(0) }) });
  assert.equal(result.pick, null);
  assert.ok('reason' in result && result.reason === refusal('desk', 'p', 'p'), JSON.stringify(result));
  assert.deepEqual(excludedOf(result), { desk: ['requirement', refusal('desk', 'p', 'p')] });
  assert.deepEqual(overridableOf(result), { p: ['advice', 'disabled by the operator'] });
});

test('when this machine fails the parent rule but another machine is eligible, that one is the pick, and this one ranks last', async () => {
  const { machineFor } = await import('../tools/ledger/dispatch.js');
  const childOf = { slug: 'kid', parent: 'epic', host: 'p' };
  const result = machineFor({ ...input, childOf, records: [record('desk', { mailbox }), record('p')], settings: { ...defaults, auto: true, hosts: { p: config } },
    live: live({ desk: environment(0), p: environment(3) }) });
  assert.equal(result.pick?.host, 'p');
  assert.ok('candidates' in result && hostsOf(result).at(-1) === 'desk', JSON.stringify(result));
});

/** A backlog parent epic whose thread runs in the T3 environment env-p of the machine p, and its backlog child kid. */
function parentOnP(t: TestContext, p: Partial<HostRecord>) {
  const { h, app, pick } = withMini(t, { mailbox: true });
  const parent = backlogTask(h, app, { slug: 'epic', children: [`- kid @ ${app}`] });
  writeFileSync(parent, readFileSync(parent, 'utf8').replace('- design refs: none', '- design refs: none\n- thread: thread-p\n- environment: env-p'));
  backlogTask(h, app, { slug: 'kid', parent: `epic @ ${app}` });
  const store = openStore(ledgerPaths(h), 'file');
  store.hosts.write(record('p', { environment: 'env-p', ...p }));
  store.close?.();
  return { h, app, pick };
}

test('dispatch pick CLI finds the machine of a child\'s parent by the T3 environment of the parent\'s thread, and applies the rule', async (t) => {
  const { pick } = parentOnP(t, {});
  const result = await pick('kid');
  assert.equal(result.pick, null);
  assert.equal(result.reason, refusal('desk', 'p', 'p'));
  assert.deepEqual(excludedOf(result), { mini: ['requirement', refusal('mini', 'p', 'p')], p: ['requirement', 'not in dispatch.hosts'], desk: ['requirement', refusal('desk', 'p', 'p')] });
  assert.equal(result.task.slug, 'kid');
});

test('ledger go of a child on another machine than its parent\'s, with no mailbox on one of them, refuses with the rule, so --here is refused too', async (t) => {
  const { h, app } = parentOnP(t, { mailbox });
  const ran = await runInProcessWith(h, app, { clock: fakeClock(now.toISOString()) }, 'go', 'kid');
  assert.equal(ran.status, 6, ran.stdout + ran.stderr);
  assert.ok(ran.stderr.includes(refusal('desk', 'p', 'desk')), ran.stderr);
});

test('ledger go of a child a move handed to this machine refuses with the rule before it changes anything, as for a backlog child', async (t) => {
  const { h, app } = parentOnP(t, { mailbox });
  const kid = backlogTask(h, app, { slug: 'moved-kid', parent: `epic @ ${app}` });
  const moved = `- host: desk\n- moved: from mini at 2026-12-03T09:00:00.000Z, branch abc1234\n`;
  const mini = path.join(h, 'mini/repo');
  putActive(h, app, 'moved-kid', ledgerText({ slug: 'moved-kid', main: mini, worktree: worktreeOf(mini, 'moved-kid'), branch: 'me/moved-kid', parent: `epic @ ${app}` }).replace('- design refs: none\n', `- design refs: none\n${moved}`));
  rmSync(kid);
  const run = (...args: string[]) => runInProcessWith(h, app, { clock: fakeClock(now.toISOString()) }, ...args);
  const shown = () => run('show', 'moved-kid', '--no-pr-check', '--json');
  ok(await shown());
  const before = ok(await shown());
  const ran = await run('go', 'moved-kid');
  assert.equal(ran.status, 6, ran.stdout + ran.stderr);
  assert.ok(ran.stderr.includes(refusal('desk', 'p', 'desk').replaceAll('kid', 'moved-kid')), ran.stderr);
  assert.equal(ok(await shown()), before);
});

test('ledger go of a child on its parent\'s machine is no refusal of the rule', async (t) => {
  const { h, app } = parentOnP(t, {});
  const store = openStore(ledgerPaths(h), 'file');
  store.hosts.write(record('p', { environment: 'env-other' }));
  store.hosts.write(record('desk', { environment: 'env-p' }));
  store.close?.();
  ok(await runInProcessWith(h, app, { clock: fakeClock(now.toISOString()) }, 'go', 'kid'));
});

// --- Requirements ---

test('an unmet requires is a requirement, and an unknown Xcode list is advice', async () => {
  const { pickMachine } = await import('../tools/ledger/dispatch.js');
  const records = [record('desk', { xcode: ['27.3'] }), record('old', { xcode: ['27.2'], mailbox }), record('blank', { mailbox })];
  const result = pickMachine({ ...input, requires: ['xcode>=27.3'], records, settings: { ...defaults, hosts: { old: config, blank: config } } });
  assert.deepEqual(excludedOf(result), { old: ['requirement', 'needs xcode>=27.3, has 27.2'] });
  assert.deepEqual(overridableOf(result), { blank: ['advice', 'xcode unknown'] });
});

test('every reason the pick gives carries its kind: requirements in excluded, advice in overridable', async () => {
  const { pickMachine } = await import('../tools/ledger/dispatch.js');
  const records = [record('desk'), record('unlisted'), record('off', { mailbox }), record('low', { mailbox, freeGb: 80 }), record('gone')];
  const result = pickMachine({ ...input, records, settings: { ...defaults, hosts: { off: { ...config, disabled: true }, low: config, gone: config } } });
  assert.deepEqual(excludedOf(result), { unlisted: ['requirement', 'not in dispatch.hosts'], gone: ['requirement', 'no live T3 data'] });
  assert.deepEqual(overridableOf(result), { off: ['advice', 'disabled by the operator'], low: ['advice', 'low disk: 80 GB free, warning level 99.5 GB'] });
});

// --- The hub: no live file at all ---

test('dispatch pick --json with no live file lists every remote whose host record has a mailbox as a candidate, and picks one', async (t) => {
  const { h, app, pick } = withMini(t, { mailbox: true, liveFile: false });
  backlogTask(h, app, { slug: 'idea' });
  const store = openStore(ledgerPaths(h), 'file');
  store.hosts.write(record('max', { mailbox, repos: { [repoKeyOf(app)]: '/Users/max/repo' } }));
  store.hosts.write(record('air', { repos: { [repoKeyOf(app)]: '/Users/air/repo' } }));
  store.close?.();
  writeSettings(h, { auto: true, hosts: { mini: config, max: config, air: config } });
  const result = await pick('idea');
  const candidates = hostsOf(result);
  assert.ok(candidates.includes('mini') && candidates.includes('max'), JSON.stringify(result));
  assert.ok(['mini', 'max'].includes(result.pick.host), JSON.stringify(result.pick));
  assert.deepEqual(result.excluded, [{ host: 'air', reason: 'no live T3 data', kind: 'requirement' }]);
});

const writeSettings = (h: string, dispatch: unknown) => writeFileSync(settings.settingsFile(h), JSON.stringify({ host: 'desk', dispatch }));

/**
 * A home with a checkout app, and mini in dispatch.hosts with a checkout of it, with a mailbox or not; `pick` runs
 * `dispatch pick <slug> --json`, with a fresh live file where mini answers unless `liveFile` is false or one is there.
 */
function withMini(t: TestContext, { mailbox: withMailbox, liveFile = true }: { mailbox: boolean; liveFile?: boolean }) {
  const h = home(t);
  const app = repoFixtures(t, h).addRepo(path.join(h, 'repo'));
  writeSettings(h, { auto: true, hosts: { mini: config } });
  const store = openStore(ledgerPaths(h), 'file');
  store.hosts.write(record('mini', { repos: { [repoKeyOf(app)]: '/Users/mini/repo' }, ...(withMailbox ? { mailbox } : {}) }));
  store.close?.();
  if (liveFile && !withMailbox) writeFileSync(path.join(h, '.claude/ledger-live.json'), JSON.stringify(live({ mini: environment(0) })));
  const pick = async (slug: string) => JSON.parse(ok(await runInProcessWith(h, app, { clock: fakeClock(now.toISOString()) }, 'dispatch', 'pick', slug, '--json')));
  return { h, app, pick };
}
