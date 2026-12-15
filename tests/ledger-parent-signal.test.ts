import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { parentSignal, parseStartedBy, signalledParent, type T3Thread } from '../tools/ledger/parent-thread.js';
import type { LedgerStore } from '../tools/ledger/store.js';
import { findTasks, storedRepoOf, type RepoOf, type Task } from '../tools/ledger/tasks.js';
import { backlogTask, fakeOutside, ledgerText, ok, putActive, readLedgerFile, repoKeyOf, runInProcess, writeLedgerFile } from './ledger-core-fixtures.js';
import { setup, worktreeOf } from './ledger-core-retire-shared.js';
import { memorySetup } from './memory-fixtures.js';

// LLP 0004 "Parent signal: `started by`".

const KEY = 'github.com/me/app';
const NEW_FORM = `${KEY}/epic T-start@E-start`;

test('a started by of the new form names the parent by repo key and slug, and the thread of the run that started the task', () => {
  assert.deepEqual(parseStartedBy(NEW_FORM, undefined), { key: KEY, slug: 'epic', thread: 'T-start', environment: 'E-start' });
  assert.deepEqual(parseStartedBy('git.example.com:8443/team/sub/app/epic mcp:T-1@E-1', 'other'), {
    key: 'git.example.com:8443/team/sub/app',
    slug: 'epic',
    thread: 'mcp:T-1',
    environment: 'E-1',
  });
  assert.deepEqual(parseStartedBy('/Users/me/repos/app/epic T-1@E-1', undefined), { key: '/Users/me/repos/app', slug: 'epic', thread: 'T-1', environment: 'E-1' });
});

test('a started by of the old form takes its parent slug from the parent line, and with none it is no signal', () => {
  assert.deepEqual(parseStartedBy('T-start@E-start', 'epic'), { slug: 'epic', thread: 'T-start', environment: 'E-start' });
  assert.equal(parseStartedBy('T-start@E-start', undefined), undefined);
});

test('a started by that is neither form is no signal', () => {
  for (const text of ['not a thread', 'T-start', `${KEY}/epic T-start`, 'epic T-start@E-start', `${KEY}/epic T@E extra`, `${KEY}/../epic T@E`, '']) {
    assert.equal(parseStartedBy(text, 'epic'), undefined, text);
  }
});

/** Where a message to the parent of `task` goes; undefined for a task with no parent signal. */
function addressOf(store: LedgerStore, task: Task, repoOf?: RepoOf): T3Thread | undefined {
  const signal = parentSignal(store, task, repoOf);
  return signal === undefined ? undefined : signalledParent(store, task, signal, repoOf).address;
}

/** The ledger of `slug` in the repo KEY of `store`, with `bullets` under ## Location. */
function write(store: LedgerStore, slug: string, { parent, bullets = [], key = KEY }: { parent?: string; bullets?: string[]; key?: string } = {}): void {
  const text = ledgerText({ slug, ...(parent === undefined ? {} : { parent }) });
  store.backlog.write(key, slug, text.replace('- design refs: none\n', `- design refs: none\n${bullets.map((bullet) => `${bullet}\n`).join('')}`));
}

/** A store with the parent `epic` and its child `part`, each with its bullets under ## Location; `parent` is the parent line of `part`, null for none. */
function family(t: TestContext, { epic = [], part = [], parent = 'epic' }: { epic?: string[]; part?: string[]; parent?: string | null } = {}) {
  const { store } = memorySetup(t);
  write(store, 'epic', { bullets: epic });
  write(store, 'part', { ...(parent === null ? {} : { parent }), bullets: part });
  const tasks = findTasks(store);
  const task = tasks.find(({ slug }) => slug === 'part') ?? assert.fail('no part');
  const repoOf = storedRepoOf(tasks);
  return { store, task, signal: () => parentSignal(store, task, repoOf), address: () => addressOf(store, task, repoOf) };
}

test("a child's signal is its started by when that names its parent, in either form", (t) => {
  assert.deepEqual(family(t, { part: [`- started by: ${NEW_FORM}`] }).signal(), { key: KEY, slug: 'epic', thread: 'T-start', environment: 'E-start' });
  assert.deepEqual(family(t, { part: ['- started by: T-start@E-start'] }).signal(), { slug: 'epic', thread: 'T-start', environment: 'E-start' });
});

test('a started by that names another parent, by slug or by repo key, is no signal', (t) => {
  assert.equal(family(t, { part: [`- started by: ${KEY}/umbrella T-start@E-start`] }).signal(), undefined);
  assert.equal(family(t, { part: ['- started by: github.com/me/other/epic T-start@E-start'] }).signal(), undefined);
});

test('a started by whose repo key is an old key of the parent repo names that parent', (t) => {
  const { store, signal } = family(t, { part: ['- started by: github.com/me/old-app/epic T-start@E-start'] });
  store.aliases.add('github.com/me/old-app', KEY);
  assert.deepEqual(signal(), { key: 'github.com/me/old-app', slug: 'epic', thread: 'T-start', environment: 'E-start' });
});

test('a task with no parent line has no signal, in either form', (t) => {
  assert.equal(family(t, { parent: null, part: ['- started by: T-start@E-start'] }).signal(), undefined);
  assert.equal(family(t, { parent: null, part: [`- started by: ${NEW_FORM}`] }).signal(), undefined);
});

test("the address of a child's parent is the thread the parent records now, else the thread its started by names", (t) => {
  const recorded = family(t, { epic: ['- thread: T-now', '- environment: E-now'], part: [`- started by: ${NEW_FORM}`] });
  assert.deepEqual(recorded.address(), { thread: 'T-now', environment: 'E-now' });
  const none = family(t, { part: ['- started by: T-start@E-start'] });
  assert.deepEqual(none.address(), { thread: 'T-start', environment: 'E-start' });
});

test('a child with no signal has no address, though its parent records a thread', (t) => {
  assert.equal(family(t, { epic: ['- thread: T-now', '- environment: E-now'] }).address(), undefined);
  assert.equal(family(t, { epic: ['- thread: T-now', '- environment: E-now'], part: [`- started by: ${KEY}/umbrella T-start@E-start`] }).address(), undefined);
});

test('a parent that records its thread with no environment keeps the environment of the started by that names the same thread', (t) => {
  assert.deepEqual(family(t, { epic: ['- thread: T-start'], part: ['- started by: T-start@E-start'] }).address(), { thread: 'T-start', environment: 'E-start' });
  assert.deepEqual(family(t, { epic: ['- thread: T-now'], part: ['- started by: T-start@E-start'] }).address(), { thread: 'T-now' });
});

const LIB = 'github.com/me/lib';

/**
 * The child `part` of KEY, whose parent line names `epic` in the checkout `far` of another machine, which this one lacks,
 * so repoKey gives the path itself. `parents` are the ledgers named epic, by repo key, with their Location bullets.
 */
function farParent(t: TestContext, far: string, startedBy: string, parents: Record<string, string[]>) {
  const { store, fake } = memorySetup(t);
  fakeOutside(fake, far);
  for (const [key, bullets] of Object.entries(parents)) {
    store.backlog.write(key, 'epic', ledgerText({ slug: 'epic', main: far, children: ['- part'] }).replace('- design refs: none\n', `- design refs: none\n${bullets.map((bullet) => `${bullet}\n`).join('')}`));
  }
  write(store, 'part', { parent: `epic @ ${far}`, bullets: [`- started by: ${startedBy}`] });
  const task = findTasks(store).find(({ slug }) => slug === 'part') ?? assert.fail('no part');
  return { signal: () => parentSignal(store, task), address: () => addressOf(store, task) };
}

test('a started by of the new form keeps its signal when the main of its parent is on a machine this one is not, so its repo key is unknown here', (t) => {
  const far = farParent(t, '/far-machine/one/lib', `${LIB}/epic T-start@E-start`, { [LIB]: ['- thread: T-now', '- environment: E-now'] });
  assert.deepEqual(far.signal(), { key: LIB, slug: 'epic', thread: 'T-start', environment: 'E-start' });
  assert.deepEqual(far.address(), { thread: 'T-now', environment: 'E-now' });
});

test('a parent of the same slug in another repo never stands in for the parent a new-form started by names', (t) => {
  const far = farParent(t, '/far-machine/two/lib', `${LIB}/epic T-start@E-start`, { 'github.com/me/other': ['- thread: T-wrong', '- environment: E-wrong'] });
  assert.deepEqual(far.address(), { thread: 'T-start', environment: 'E-start' });
  const legacy = farParent(t, '/far-machine/three/lib', 'T-start@E-start', { 'github.com/me/other': ['- thread: T-other', '- environment: E-other'] });
  assert.deepEqual(legacy.address(), { thread: 'T-other', environment: 'E-other' }, 'the old form still finds the parent in any repo');
});

// ------------------------------------------------------------------------------------------------ ledger session --json

/** Adds `bullets` under ## Location of the ledger `file`. */
function withLocation(file: string, ...bullets: string[]): void {
  writeLedgerFile(file, readLedgerFile(file).replace('- design refs: none\n', `- design refs: none\n${bullets.map((bullet) => `${bullet}\n`).join('')}`));
}

type SessionLedger = { slug: string; parent?: { thread?: unknown }; startedBy?: unknown; parentAddress?: unknown };

async function sessionOf(h: string, folder: string): Promise<SessionLedger> {
  const answer = JSON.parse(ok(await runInProcess(h, folder, 'session', folder, '--json'))) as { ledgers: SessionLedger[] };
  return answer.ledgers.find(({ slug }) => slug === 'part') ?? assert.fail('the session lists no part');
}

/** The active parent epic, with `epic` under its Location, and its active child part, with what `part` gives for the repo key under its Location. */
async function partSession(t: TestContext, { epic = [], part }: { epic?: string[]; part: (key: string) => string[] }): Promise<SessionLedger> {
  const { h, app, addTask } = setup(t);
  withLocation(addTask({ slug: 'epic', children: ['- part'] }), ...epic);
  withLocation(addTask({ slug: 'part', parent: 'epic' }), ...part(repoKeyOf(app)));
  return sessionOf(h, worktreeOf(app, 'part'));
}

test('session --json gives the started by of a child that names its parent, and the address its questions go to', async (t) => {
  const ledger = await partSession(t, { epic: ['- thread: T-now', '- environment: E-now'], part: () => ['- started by: T-start@E-start'] });
  assert.deepEqual(ledger.startedBy, { thread: 'T-start', environment: 'E-start' });
  assert.deepEqual(ledger.parentAddress, { thread: 'T-now', environment: 'E-now' });
});

test('session --json gives the started by of the new form, and its thread as the address of a parent that records none', async (t) => {
  const ledger = await partSession(t, { part: (key) => [`- started by: ${key}/epic T-start@E-start`] });
  assert.deepEqual(ledger.startedBy, { thread: 'T-start', environment: 'E-start' });
  assert.deepEqual(ledger.parentAddress, { thread: 'T-start', environment: 'E-start' });
});

test('session --json gives neither started by nor address for a started by that names another parent, so no question is relayed', async (t) => {
  const ledger = await partSession(t, { epic: ['- thread: T-now', '- environment: E-now'], part: (key) => [`- started by: ${key}/umbrella T-start@E-start`] });
  assert.equal(ledger.startedBy, undefined);
  assert.equal(ledger.parentAddress, undefined);
});

/**
 * epic in the repos app and lib, each recording a thread of its own and listing part, and part in app, whose parent line
 * names the epic of lib, with the started by that `startedBy` gives for the keys of app and lib.
 */
async function epicInTwoRepos(t: TestContext, startedBy: (keys: { app: string; lib: string }) => string): Promise<SessionLedger> {
  const { h, app, addRepo, addTask } = setup(t);
  const lib = addRepo(path.join(h, 'repos/lib'));
  withLocation(addTask({ slug: 'epic', children: ['- part'] }), '- thread: T-app', '- environment: E-app');
  withLocation(addTask({ slug: 'epic', children: [`- part @ ${app}`] }, lib), '- thread: T-lib', '- environment: E-lib');
  withLocation(addTask({ slug: 'part', parent: `epic @ ${lib}` }), `- started by: ${startedBy({ app: repoKeyOf(app), lib: repoKeyOf(lib) })}`);
  return sessionOf(h, worktreeOf(app, 'part'));
}

test('session --json gives a child the thread of the parent in the repo its parent line names, not of a parent of its slug in another repo', async (t) => {
  const ledger = await epicInTwoRepos(t, () => 'T-start@E-start');
  assert.deepEqual(ledger.startedBy, { thread: 'T-start', environment: 'E-start' });
  assert.deepEqual(ledger.parentAddress, { thread: 'T-lib', environment: 'E-lib' });
});

test('session --json gives no signal for a started by of the new form that names the parent of its slug in another repo the store knows', async (t) => {
  const ledger = await epicInTwoRepos(t, ({ app }) => `${app}/epic T-start@E-start`);
  assert.equal(ledger.startedBy, undefined);
  assert.equal(ledger.parentAddress, undefined);
});

/**
 * part in app, whose new-form started by names epic in lib, and epic as another machine's task there, recording its
 * thread T-right on E-right, and that machine's paths as its main and in its ## Children.
 */
function parentWithFarPaths(t: TestContext) {
  const { h, app, addRepo, addTask } = setup(t);
  const lib = addRepo(path.join(h, 'repos/lib'));
  const far = '/other-machine/repos';
  const epic = ledgerText({ slug: 'epic', main: `${far}/lib`, worktree: worktreeOf(`${far}/lib`, 'epic'), children: [`- part @ ${far}/app`] });
  withLocation(putActive(h, lib, 'epic', epic), '- host: other-mac', '- thread: T-right', '- environment: E-right');
  withLocation(addTask({ slug: 'part', parent: `epic @ ${lib}` }), `- started by: ${repoKeyOf(lib)}/epic T-start@E-start`);
  return { h, app };
}

test("a new-form started by finds its parent by repo key and slug alone, though the parent records another machine's paths", async (t) => {
  const { h, app } = parentWithFarPaths(t);
  assert.deepEqual((await sessionOf(h, worktreeOf(app, 'part'))).parentAddress, { thread: 'T-right', environment: 'E-right' });
});

test("a retire wakes the parent a new-form started by names, though the parent records another machine's paths", async (t) => {
  const { h, app } = parentWithFarPaths(t);
  const stdout = ok(await runInProcess(h, app, 'task', 'retire', 'part'));
  assert.match(stdout, /call t3_thread_send with threadId "T-right", environmentId "E-right"/);
});

/**
 * part in app with `startedBy`, whose parent line names epic at a main of no repo here; epic of another repo, which
 * sorts first, listing part and recording T-wrong; and unless `real` is false, epic of github.com/me/lib as another
 * machine's task at that main, recording T-right.
 */
async function namesakeFirst(t: TestContext, startedBy: string, { real = true } = {}): Promise<SessionLedger> {
  const { h, app, addRepo, addTask } = setup(t);
  const unavailable = path.join(h, 'unavailable/lib');
  withLocation(addTask({ slug: 'epic', children: ['- part'] }, addRepo(path.join(h, 'repos/other'))), '- thread: T-wrong', '- environment: E-wrong');
  if (real) {
    const epic = ledgerText({ slug: 'epic', main: unavailable, worktree: worktreeOf(unavailable, 'epic'), children: [`- part @ ${app}`] });
    withLocation(putActive(h, unavailable, 'epic', epic, LIB), '- host: other-mac', '- thread: T-right', '- environment: E-right');
  }
  withLocation(addTask({ slug: 'part', parent: `epic @ ${unavailable}` }), `- started by: ${startedBy}`);
  return sessionOf(h, worktreeOf(app, 'part'));
}

test("an old-form started by sends to the parent at its parent line's main, not to a namesake in another repo that lists the child", async (t) => {
  const ledger = await namesakeFirst(t, 'T-start@E-start');
  assert.deepEqual(ledger.parentAddress, { thread: 'T-right', environment: 'E-right' });
});

test('an old-form started by whose parent only a namesake in another repo stands in for sends to the thread it names', async (t) => {
  const ledger = await namesakeFirst(t, 'T-start@E-start', { real: false });
  assert.deepEqual(ledger.parentAddress, { thread: 'T-start', environment: 'E-start' });
});

test("session --json gives the parent's thread from the lookup that gives the address, so the two agree", async (t) => {
  const ledger = await namesakeFirst(t, `${LIB}/epic T-start@E-start`);
  assert.deepEqual(ledger.parentAddress, { thread: 'T-right', environment: 'E-right' });
  assert.deepEqual(ledger.parent?.thread, { thread: 'T-right', environment: 'E-right' });
});

// ------------------------------------------------------------------------------------------------------ go --from

test('go --from writes the started by of an active task whose host records cannot be read, as it reads none while the new form waits for its floor', async (t) => {
  const { h, app, addTask } = setup(t);
  const part = addTask({ slug: 'part' });
  const records = path.join(h, '.claude/ledger-host-records');
  mkdirSync(path.join(h, 'elsewhere'), { recursive: true });
  mkdirSync(path.dirname(records), { recursive: true });
  symlinkSync(path.join(h, 'elsewhere'), records);

  ok(await runInProcess(h, app, 'go', 'part', '--from', 'T-start@E-start'));

  assert.match(readLedgerFile(part), /^- started by: T-start@E-start$/m);
});

// The tree below a backlog child (LLP 0004 "What parent-signal shipped"): group is a backlog child of epic, and the run in
// epic's thread started part, a child of group.

// A claim names its times to the second.
const NOW = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

/** The active epic in T-A on E-A, its backlog child group, and part, group's active child, started by T-A on E-A. */
function belowBacklogChild(t: TestContext) {
  const { h, app, addTask } = setup(t);
  withLocation(addTask({ slug: 'epic', children: ['- group'] }), '- thread: T-A', '- environment: E-A');
  backlogTask(h, app, { slug: 'group', parent: 'epic', children: ['- part'] });
  withLocation(addTask({ slug: 'part', parent: 'group' }), '- started by: T-A@E-A', '- thread: T-part', `- claim: session s1 since ${NOW}, active ${NOW}`);
  return { h, app };
}

test("a task below a backlog child asks its questions of the thread that started it, as the backlog child records none", async (t) => {
  const { h, app } = belowBacklogChild(t);
  assert.deepEqual((await sessionOf(h, worktreeOf(app, 'part'))).parentAddress, { thread: 'T-A', environment: 'E-A' });
});

test('a task below a backlog child is waited on by the parent whose thread started it', async (t) => {
  const { h, app } = belowBacklogChild(t);
  const waits = JSON.parse(ok(await runInProcess(h, app, 'task', 'waiting', 'epic', '--json'))) as { waits: { task: string }[] };
  assert.deepEqual(waits.waits.map(({ task }) => task), ['part']);
});

test('a retire of a task below a backlog child hands back to the backlog child, which records no thread, and wakes no other thread', async (t) => {
  const { h, app } = belowBacklogChild(t);
  const stdout = ok(await runInProcess(h, app, 'task', 'retire', 'part'));
  assert.ok(stdout.split('\n').includes('Hand back to group: continue it in its own session.'), stdout);
  assert.doesNotMatch(stdout, /t3_thread_send|T-A/);
});

// ------------------------------------------------------------------------------------------------------- tree remove

test('tree remove clears the started by of the child it removes, with its parent line', async (t) => {
  const { h, app, addTask } = setup(t);
  addTask({ slug: 'epic', children: ['- part'] });
  const part = addTask({ slug: 'part', parent: 'epic' });
  withLocation(part, `- started by: ${repoKeyOf(app)}/epic T-start@E-start`);

  ok(await runInProcess(h, app, 'tree', 'remove', 'epic', 'part'));

  const text = readLedgerFile(part);
  assert.doesNotMatch(text, /^- parent:/m);
  assert.doesNotMatch(text, /^- started by:/m);
});
