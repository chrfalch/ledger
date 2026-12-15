import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { LiveProject } from '../tools/ledger/dispatch.js';
import { startTask, type StartResult } from '../tools/ledger/start-task.js';
import { backlogTask, ledgerText, type Ran } from './ledger-core-fixtures.js';
import { ENVIRONMENT, fakeT3, inside, jsonOf, MINUTE, NOW, recordCheckout, SESSION, world, type World } from './ledger-task-start-shared.js';

// @ref LLP 0004#repo-by-name — a new task's --repo also matches each T3 project title of a fresh live file.

const IN_SESSION = { CLAUDE_CODE_SESSION_ID: SESSION };
const TEAM_TOOLS = 'gitlab.com/team/tools';
const MINI = 'env-mini';

type Project = Pick<LiveProject, 'repoKey' | 'title'>;
type Environments = Record<string, { reachable: boolean; projects: Project[] }>;

/** The live file `ledger dispatch live` writes, `writtenAt` the world's clock unless given. */
function writeLive(w: World, environments: Environments, writtenAt = NOW): void {
  const live = Object.fromEntries(Object.entries(environments).map(([id, { reachable, projects }]) => [
    id,
    { reachable, busy: 0, projects: projects.map((project, n) => ({ id: `${id}-project-${n}`, ...project })) },
  ]));
  writeFileSync(path.join(w.h, '.claude/ledger-live.json'), JSON.stringify({ writtenAt, here: ENVIRONMENT, environments: live }));
}

/** This machine's T3 holds the project Shop of app, and its host record names its T3 environment. */
function shopWorld(t: test.TestContext): World {
  const w = world(t);
  recordCheckout(w, w.key, w.app);
  writeLive(w, { [ENVIRONMENT]: { reachable: true, projects: [{ repoKey: w.key, title: 'Shop' }] } });
  return w;
}

/** Gives the store a host record of the machine mini, whose T3 environment is env-mini. */
const withMini = (w: World): void => w.store.hosts.write({ host: 'mini', environment: MINI, claims: [], repos: {}, writtenAt: NOW });

const knownKeys = (w: World, ...keys: string[]): void => {
  for (const key of keys) w.store.backlog.create(key, 'old-task', ledgerText({ slug: 'old-task' }));
};

const output = ({ stdout, stderr }: Ran): string => `stdout:\n${stdout}\nstderr:\n${stderr}`;

const taskNew = (w: World, slug: string, repo: string): Promise<Ran> => w.runWith(w.h, { clock: w.clock }, 'task', 'new', slug, '--repo', repo, '--goal', 'Named.');

const startNew = (w: World, repo: string): Promise<Ran> =>
  w.runWith(w.h, { clock: w.clock, env: IN_SESSION }, 'task', 'start', '--new', '--slug', 'fix-login', '--goal', 'Users cannot log in.', '--repo', repo, '--json');

function refused(ran: Ran, ...named: string[]): void {
  assert.equal(ran.status, 1, output(ran));
  for (const each of named) assert.ok(ran.stderr.includes(each), `the refusal does not name ${each}:\n${output(ran)}`);
}

function as<S extends StartResult['status']>(result: StartResult, status: S): Extract<StartResult, { status: S }> {
  assert.equal(result.status, status, JSON.stringify(result));
  return result as Extract<StartResult, { status: S }>;
}

const nothingWritten = (w: World, slug: string): void => assert.deepEqual(w.store.backlog.repos().filter((key) => w.store.backlog.has(key, slug)), [], `${slug} was written`);

test('task new --repo <T3 project title>, ignoring case, files the task under the key of that project', async (t) => {
  const w = shopWorld(t);

  const ran = await taskNew(w, 'by-title', 'SHOP');

  assert.equal(ran.status, 0, output(ran));
  assert.ok(w.store.backlog.has(w.key, 'by-title'));
});

test('task new --repo matches a T3 project title only as a whole, and says titles were looked at when nothing matches', async (t) => {
  const w = shopWorld(t);

  for (const name of ['Sho', 'Shop app', 'Shops']) {
    const ran = await taskNew(w, 'part', name);
    refused(ran, 'T3 project title');
  }
  nothingWritten(w, 'part');
});

test('task start --new --repo <T3 project title> starts the new task in the repo of that project', (t) => {
  const w = shopWorld(t);
  const t3 = fakeT3();

  const started = as(inside(w, { env: IN_SESSION }, (context) => startTask(context, { new: { slug: 'fix-login', repo: 'shop', goal: 'Users cannot log in.' } }, {}, t3)), 'started');

  assert.equal(started.repo, w.key);
  assert.ok(w.store.backlog.has(w.key, 'fix-login'));
});

test('a known key named exactly wins alone over a T3 project title of another repo', async (t) => {
  const w = shopWorld(t);
  knownKeys(w, 'shop');

  ok(await taskNew(w, 'by-key', 'Shop'));

  assert.ok(w.store.backlog.has('shop', 'by-key'));
  assert.equal(w.store.backlog.has(w.key, 'by-key'), false);
});

test('a T3 project title is merged with the last segments of other keys: task new refuses and task start --new asks, naming both', async (t) => {
  const w = shopWorld(t);
  writeLive(w, { [ENVIRONMENT]: { reachable: true, projects: [{ repoKey: w.key, title: 'Tools' }] } });
  knownKeys(w, TEAM_TOOLS);

  refused(await taskNew(w, 'which', 'tools'), w.key, TEAM_TOOLS);
  const asks = jsonOf(await startNew(w, 'TOOLS'));

  assert.equal(asks.status, 'asks', JSON.stringify(asks));
  assert.deepEqual(asks.options, [TEAM_TOOLS, w.key].sort());
  nothingWritten(w, 'which');
  nothingWritten(w, 'fix-login');
});

for (const { why, mini } of [
  { why: 'lists no T3 environment of a host record', mini: undefined },
  { why: 'lists the T3 environment of a host record as not reachable', mini: { reachable: false, projects: [] } },
]) {
  test(`a repo only a T3 project title names, while the live file ${why}, is confirmed: task new refuses naming it, task start --new asks with it alone`, async (t) => {
    const w = shopWorld(t);
    withMini(w);
    writeLive(w, { [ENVIRONMENT]: { reachable: true, projects: [{ repoKey: w.key, title: 'Shop' }] }, ...(mini === undefined ? {} : { [MINI]: mini }) });

    const ran = await taskNew(w, 'by-title', 'Shop');
    const asks = jsonOf(await startNew(w, 'Shop'));

    refused(ran, w.key);
    assert.match(ran.stderr, /T3 project title/);
    assert.match(ran.stderr, /T3 did not reach/);
    assert.equal(asks.status, 'asks', JSON.stringify(asks));
    assert.deepEqual(asks.options, [w.key]);
    assert.match(String(asks.question), /only the T3 project title/);
    assert.match(String(asks.question), /T3 did not reach/);
    nothingWritten(w, 'by-title');
    nothingWritten(w, 'fix-login');

    ok(await taskNew(w, 'by-title', w.key));
    assert.ok(w.store.backlog.has(w.key, 'by-title'), 'the key named exactly is used');
    const started = as(inside(w, { env: IN_SESSION }, (context) => startTask(context, { new: { slug: 'fix-login', repo: w.key, goal: 'Users cannot log in.' } }, {}, fakeT3())), 'started');
    assert.equal(started.repo, w.key, 'task start --new with the key named exactly starts it there');
  });
}

test('one repo that T3 project titles on two machines name is still confirmed while the live file lacks a third machine', async (t) => {
  const w = shopWorld(t);
  withMini(w);
  w.store.hosts.write({ host: 'lab', environment: 'env-lab', claims: [], repos: {}, writtenAt: NOW });
  writeLive(w, {
    [ENVIRONMENT]: { reachable: true, projects: [{ repoKey: w.key, title: 'Shop' }] },
    [MINI]: { reachable: true, projects: [{ repoKey: w.key, title: 'shop' }] },
  });

  refused(await taskNew(w, 'by-title', 'Shop'), w.key, 'T3 did not reach');
  const asks = jsonOf(await startNew(w, 'Shop'));

  assert.equal(asks.status, 'asks', JSON.stringify(asks));
  assert.deepEqual(asks.options, [w.key]);
  nothingWritten(w, 'by-title');
  nothingWritten(w, 'fix-login');
});

test('a repo only a T3 project title names is used without a confirm when T3 reaches every machine of a host record', async (t) => {
  const w = shopWorld(t);
  withMini(w);
  writeLive(w, { [ENVIRONMENT]: { reachable: true, projects: [{ repoKey: w.key, title: 'Shop' }] }, [MINI]: { reachable: true, projects: [] } });

  ok(await taskNew(w, 'by-title', 'Shop'));

  assert.ok(w.store.backlog.has(w.key, 'by-title'));
});

test('a title that names the same one repo as its last segment needs no confirm, though the live file lacks a machine', async (t) => {
  const w = shopWorld(t);
  withMini(w);
  const segment = path.basename(w.key);
  writeLive(w, { [ENVIRONMENT]: { reachable: true, projects: [{ repoKey: w.key, title: segment }] } });

  ok(await taskNew(w, 'by-segment', segment));

  assert.ok(w.store.backlog.has(w.key, 'by-segment'));
});

for (const { why, live } of [
  { why: 'no live file', live: undefined },
  { why: 'a stale live file', live: new Date(Date.parse(NOW) - 10 * MINUTE).toISOString() },
]) {
  test(`with ${why}, no T3 project title names a repo`, async (t) => {
    const w = world(t);
    recordCheckout(w, w.key, w.app);
    if (live !== undefined) writeLive(w, { [ENVIRONMENT]: { reachable: true, projects: [{ repoKey: w.key, title: 'Shop' }] } }, live);

    refused(await taskNew(w, 'by-title', 'Shop'));
    const asks = jsonOf(await startNew(w, 'Shop'));

    assert.equal(asks.status, 'asks', JSON.stringify(asks));
    assert.match(String(asks.question), /names no repo the ledger knows/);
    nothingWritten(w, 'by-title');
  });
}

test('a T3 project of an old key names the repo that key is an alias of; one with no repo or no title names nothing', async (t) => {
  const w = shopWorld(t);
  w.store.aliases.add('github.com/me/old-app', w.key);
  writeLive(w, { [ENVIRONMENT]: { reachable: true, projects: [{ repoKey: 'github.com/me/old-app', title: 'Old Shop' }, { repoKey: null, title: 'Loose' }, { repoKey: TEAM_TOOLS }] } });

  ok(await taskNew(w, 'by-old', 'old shop'));
  refused(await taskNew(w, 'loose', 'Loose'));

  assert.ok(w.store.backlog.has(w.key, 'by-old'));
  nothingWritten(w, 'loose');
});

for (const { why, mini } of [
  { why: 'a machine is missing from the live file', mini: undefined },
  { why: 'T3 reaches every machine', mini: { reachable: true, projects: [] } },
]) {
  test(`a T3 project title of a repo the ledger does not know names nothing, as that key typed would not, when ${why}`, async (t) => {
    const w = shopWorld(t);
    withMini(w);
    writeLive(w, { [ENVIRONMENT]: { reachable: true, projects: [{ repoKey: 'github.com/other/thing', title: 'Thing' }] }, ...(mini === undefined ? {} : { [MINI]: mini }) });

    const ran = await taskNew(w, 'by-title', 'Thing');
    const asks = jsonOf(await startNew(w, 'Thing'));

    refused(ran, 'names no repo');
    assert.equal(asks.status, 'asks', JSON.stringify(asks));
    assert.match(String(asks.question), /names no repo the ledger knows/);
    assert.deepEqual(asks.options, [w.key]);
    nothingWritten(w, 'by-title');
    assert.equal(w.store.backlog.has('github.com/other/thing', 'fix-login'), false);
  });
}

test('task start <slug>@<T3 project title> does not read the title, as no name after an @ does', (t) => {
  const w = shopWorld(t);
  backlogTask(w.h, w.app, { slug: 'fix-login' }, { store: w.store });

  const result = as(inside(w, { env: IN_SESSION }, (context) => startTask(context, { name: 'fix-login@Shop' }, {}, fakeT3())), 'refused');

  assert.match(result.reason, /names no repo/);
});

function ok(ran: Ran): string {
  assert.equal(ran.status, 0, output(ran));
  return ran.stdout;
}
