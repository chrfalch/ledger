import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileStore } from '../tools/ledger/file-store.js';
import { addWorktree } from '../tools/ledger/git.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import type { Archive } from '../tools/ledger/store.js';
import { commandEnv, fakeClock, fakeGitForFile, fakeInit, home, putActive, runInProcessWith, storeFolder, worktreeOf } from './ledger-core-fixtures.js';

// The wait of a parent task on a child its thread started, as each CLI surface shows it (tools/ledger/waiting.ts).

const NOW = '2026-11-24T10:05:00Z';
const LIVE_CLAIM = '- claim: session s1 since 2026-11-24T10:00:00Z, active 2026-11-24T10:00:00Z';
const STALE_CLAIM = '- claim: session s1 since 2026-11-24T07:00:00Z, active 2026-11-24T07:00:00Z';
const PARENT_THREAD = ['- thread: mcp:aaaabbbb-1111-2222-3333-444455556666', '- environment: E1'];
const BY_PARENT = '- started by: mcp:aaaabbbb-1111-2222-3333-444455556666@E1';
const CHILD_THREAD = '- thread: mcp:f7040ce6-9d1e-4c4a-8a57-0c3b1e2f9a10';
const WAIT_A = '⏳ waiting for f7040ce6/part-a doing Next step of part-a.';
const WAIT_B = '⏳ waiting for f7040ce6/part-b doing Next step of part-b.';

const { fake } = fakeGitForFile();

function ledgerMd(slug: string, location: string[], children?: string[]): string {
  return [
    `# Task ledger — ${slug}`,
    '',
    '## Goal',
    `Goal of ${slug}.`,
    '',
    '## Location',
    ...location,
    '',
    ...(children === undefined ? [] : ['## Children', ...children.map((child) => `- ${child}`), '']),
    '## Next step',
    `Next step of ${slug}.`,
    '',
  ].join('\n');
}

/** An active child of `parent` in a linked worktree of its own, started by `by`, with `claim`; gives the file of its record. */
function child(h: string, main: string, slug: string, claim: string, by: string, parent = 'epic'): string {
  const folder = worktreeOf(main, slug);
  assert.equal(addWorktree(main, folder, slug, 'HEAD'), undefined);
  return putActive(h, main, slug, ledgerMd(slug, [`- main: ${main}`, `- worktree: ${folder}`, `- parent: ${parent}`, claim, CHILD_THREAD, by]));
}

function putBacklog(h: string, main: string, slug: string, location: string[], children?: string[]): string {
  const file = path.join(storeFolder(h, 'ledger-backlog', main), `${slug}.md`);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, ledgerMd(slug, location, children));
  return file;
}

type World = { h: string; main: string; parent: string; records: Record<string, string>; run: (cwd: string, ...args: string[]) => Promise<string> };
type WorldSpec = { claim?: string; slugs?: string[]; by?: string; activeParent?: boolean; via?: string };

/**
 * A repo whose parent epic records its thread and lists the children `slugs`, each with `claim` and started by `by`;
 * with `via`, epic lists only that backlog task, which lists them. The parent is in the backlog, or with `activeParent`
 * active in a worktree of its own; `parent` is the folder it is in, and `records` the file of each task's record, by slug.
 */
function waitingWorld(t: TestContext, { claim = LIVE_CLAIM, slugs = ['part-a'], by = BY_PARENT, activeParent = false, via }: WorldSpec = {}): World {
  const h = home(t);
  const main = fakeInit(fake, path.join(h, 'app'));
  const records = Object.fromEntries(slugs.map((slug) => [slug, child(h, main, slug, claim, by, via)]));
  if (via !== undefined) records[via] = putBacklog(h, main, via, [`- main: ${main}`, '- parent: epic'], slugs);
  const listed = via === undefined ? slugs : [via];
  let parent = main;
  if (activeParent) {
    parent = worktreeOf(main, 'epic');
    assert.equal(addWorktree(main, parent, 'epic', 'HEAD'), undefined);
    records.epic = putActive(h, main, 'epic', ledgerMd('epic', [`- main: ${main}`, `- worktree: ${parent}`, ...PARENT_THREAD], listed));
  } else records.epic = putBacklog(h, main, 'epic', [`- main: ${main}`, ...PARENT_THREAD], listed);
  const run = async (cwd: string, ...args: string[]): Promise<string> => {
    const ran = await runInProcessWith(h, cwd, { clock: fakeClock(NOW), env: commandEnv(h) }, ...args);
    assert.equal(ran.status, 0, ran.stderr);
    return ran.stdout;
  };
  return { h, main, parent, records, run };
}

/** The status line of an active parent epic, in its worktree, whose children `slugs` each have `claim`. */
async function parentStatusLine(t: TestContext, claim: string, slugs: string[]): Promise<string> {
  const { h, parent, run } = waitingWorld(t, { claim, slugs, activeParent: true });
  return run(h, 'statusline', parent);
}

const rowOf = (listed: string, slug: string): string => listed.split('\n').find((line) => line.includes(` ${slug} `)) ?? assert.fail(`no row for ${slug} in\n${listed}`);

type JsonRow = { slug: string; waiting: unknown };
const jsonRows = (out: string): JsonRow[] => (JSON.parse(out) as { tasks: JsonRow[] }).tasks;

async function sessionStart(h: string, cwd: string): Promise<string> {
  const input = JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', cwd, session_id: 'this-session' });
  const env = { ...commandEnv(h), GIT_CONFIG_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: path.dirname(h) };
  const ran = await runInProcessWith(h, h, { clock: fakeClock(NOW), env, input }, 'hook', 'session-start');
  assert.equal(ran.status, 0, ran.stderr);
  return (JSON.parse(ran.stdout) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
}

test('ledger list shows the wait of a waiting parent in its row, and nothing for its child', async (t) => {
  const { main, run } = waitingWorld(t);
  const listed = await run(main, 'list', '--no-pr-check');
  assert.ok(rowOf(listed, 'epic').includes(WAIT_A), listed);
  assert.ok(!rowOf(listed, 'part-a').includes('⏳'), listed);
});

test('ledger list joins two waits with a semicolon', async (t) => {
  const { main, run } = waitingWorld(t, { slugs: ['part-a', 'part-b'] });
  assert.ok(rowOf(await run(main, 'list', '--no-pr-check'), 'epic').includes(`${WAIT_A}; ${WAIT_B}`));
});

test('ledger list --json gives each row its waits, an empty list when it waits on none', async (t) => {
  const { main, run } = waitingWorld(t);
  const rows = jsonRows(await run(main, 'list', '--json', '--no-pr-check'));
  assert.deepEqual(rows.find(({ slug }) => slug === 'epic')?.waiting, [{ thread: 'f7040ce6', task: 'part-a', reason: 'Next step of part-a.' }]);
  assert.deepEqual(rows.find(({ slug }) => slug === 'part-a')?.waiting, []);
});

test('ledger tree show prints the wait under the heading of the parent', async (t) => {
  const { main, run } = waitingWorld(t);
  const lines = (await run(main, 'tree', 'show', 'epic')).split('\n');
  assert.match(lines[0], /^Parent task epic/);
  assert.equal(lines[1], WAIT_A);
});

test('ledger show prints one wait line each after the title line, and --section is unchanged', async (t) => {
  const { main, run } = waitingWorld(t, { slugs: ['part-a', 'part-b'] });
  const lines = (await run(main, 'show', 'epic', '--no-pr-check')).split('\n');
  assert.deepEqual(lines.slice(0, 4), ['# Task ledger — epic', WAIT_A, WAIT_B, '']);
  assert.equal(await run(main, 'show', 'epic', '--no-pr-check', '--section', 'goal'), '## Goal\nGoal of epic.\n');
});

test('the open trees of a session start name the waits of a waiting parent', async (t) => {
  const { h, main } = waitingWorld(t, { slugs: ['part-a', 'part-b'] });
  const line = (await sessionStart(h, main)).split('\n').find((each) => each.startsWith('- epic')) ?? assert.fail('no epic line');
  assert.ok(line.endsWith(` — ${WAIT_A}; ${WAIT_B}`), line);
});

test('the status line of a waiting parent names its first wait and how many more', async (t) => {
  assert.equal(await parentStatusLine(t, LIVE_CLAIM, ['part-a', 'part-b']), `epic · plan · ${WAIT_A} +1\n`);
  assert.equal(await parentStatusLine(t, LIVE_CLAIM, ['part-a']), `epic · plan · ${WAIT_A}\n`);
});

test('no surface shows a wait once the claim of the child is stale', async (t) => {
  const { h, main, run } = waitingWorld(t, { claim: STALE_CLAIM });
  assert.ok(!(await run(main, 'list', '--no-pr-check')).includes('⏳'));
  assert.deepEqual(jsonRows(await run(main, 'list', '--json', '--no-pr-check')).find(({ slug }) => slug === 'epic')?.waiting, []);
  assert.ok(!(await run(main, 'tree', 'show', 'epic')).includes('⏳'));
  assert.ok((await run(main, 'show', 'epic', '--no-pr-check')).startsWith('# Task ledger — epic\n\nRead this first'));
  assert.ok(!(await sessionStart(h, main)).includes('⏳'));
});

test('the status line of a parent whose child is stale is as before', async (t) => {
  assert.equal(await parentStatusLine(t, STALE_CLAIM, ['part-a']), 'epic · plan\n');
});

test('ledger show of an active parent, from its own worktree or by slug, prints its waits after the title line', async (t) => {
  const { main, parent, run } = waitingWorld(t, { activeParent: true });
  for (const shown of [await run(parent, 'show', '--no-pr-check'), await run(main, 'show', 'epic', '--no-pr-check')]) {
    assert.deepEqual(shown.split('\n').slice(0, 3), ['# Task ledger — epic', WAIT_A, '']);
  }
});

test('no surface shows a wait on a child another thread started', async (t) => {
  const { h, main, run } = waitingWorld(t, { by: '- started by: mcp:other-thread@E1' });
  assert.ok(!(await run(main, 'list', '--no-pr-check')).includes('⏳'));
  assert.deepEqual(jsonRows(await run(main, 'list', '--json', '--no-pr-check')).find(({ slug }) => slug === 'epic')?.waiting, []);
  assert.ok(!(await run(main, 'tree', 'show', 'epic')).includes('⏳'));
  assert.ok(!(await run(main, 'show', 'epic', '--no-pr-check')).includes('⏳'));
  assert.ok(!(await sessionStart(h, main)).includes('⏳'));
});

// The title ledger-t3 gives the parent's T3 thread, which `ledger task title` reads by the thread and its environment: its
// plain slug, as the parent's own reply names what it waits on.

const PARENT_AT = ['--thread', 'mcp:aaaabbbb-1111-2222-3333-444455556666', '--environment', 'E1'];
const WAITS_A = [{ thread: 'f7040ce6', task: 'part-a', reason: 'Next step of part-a.' }];

const titleOf = async ({ main, run }: World, at: string[] = PARENT_AT): Promise<unknown> => JSON.parse(await run(main, 'task', 'title', ...at, '--json'));

test('ledger task title gives the backlog parent in the main checkout whose ledger records the thread and environment, titled by its slug, with the child it waits on', async (t) => {
  assert.deepEqual(await titleOf(waitingWorld(t)), { ok: true, slug: 'epic', title: 'epic', waits: WAITS_A });
});

test('ledger task title of a parent that waits on two children is its slug, and gives both waits', async (t) => {
  const titled = await titleOf(waitingWorld(t, { slugs: ['part-a', 'part-b'] }));
  assert.deepEqual(titled, { ok: true, slug: 'epic', title: 'epic', waits: [...WAITS_A, { thread: 'f7040ce6', task: 'part-b', reason: 'Next step of part-b.' }] });
});

test('ledger task title of a parent whose child is stale is its slug, and gives no wait', async (t) => {
  assert.deepEqual(await titleOf(waitingWorld(t, { claim: STALE_CLAIM })), { ok: true, slug: 'epic', title: 'epic', waits: [] });
});

test('ledger task title finds an active parent in its own worktree too', async (t) => {
  assert.deepEqual(await titleOf(waitingWorld(t, { activeParent: true })), { ok: true, slug: 'epic', title: 'epic', waits: WAITS_A });
});

test('ledger task title gives no task for the thread on another environment, or for a thread no task records', async (t) => {
  const world = waitingWorld(t);
  assert.deepEqual(await titleOf(world, ['--thread', 'mcp:aaaabbbb-1111-2222-3333-444455556666', '--environment', 'E2']), { ok: true, slug: null });
  assert.deepEqual(await titleOf(world, ['--thread', 'mcp:other-thread', '--environment', 'E1']), { ok: true, slug: null });
});

test('ledger task title gives no task for a thread that two live tasks record, as the thread then holds no one task', async (t) => {
  const world = waitingWorld(t);
  putBacklog(world.h, world.main, 'other', [`- main: ${world.main}`, ...PARENT_THREAD]);
  assert.deepEqual(await titleOf(world), { ok: true, slug: null });
});

test('ledger task title prints the title alone without --json, and nothing for a thread no task records', async (t) => {
  const { main, run } = waitingWorld(t);
  assert.equal(await run(main, 'task', 'title', ...PARENT_AT), 'epic\n');
  assert.equal(await run(main, 'task', 'title', '--thread', 'mcp:other-thread', '--environment', 'E1'), '');
});

/** Throws at any use, as a store part that must not be read. */
const unread = <T extends object>(part: string): T =>
  new Proxy({} as T, {
    get: () => {
      throw new Error(`ledger task title read the ${part}.`);
    },
  });

test('ledger task title reads neither the archive nor git', async (t) => {
  const { h, main } = waitingWorld(t);
  const store = { ...fileStore(ledgerPaths(h)), archive: unread<Archive>('archive') };
  const gitCalls = fake.calls.length;
  const ran = await runInProcessWith(h, main, { clock: fakeClock(NOW), env: commandEnv(h), store }, 'task', 'title', ...PARENT_AT, '--json');
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal((JSON.parse(ran.stdout) as { title: string }).title, 'epic');
  assert.deepEqual(fake.calls.slice(gitCalls), []);
});

// A parent's tree runs its leaves from the parent's thread through any backlog child between them, so each surface shows a
// wait on a leaf below one.

test('the CLI surfaces of a backlog parent show its wait on a leaf below a backlog child, named by the leaf', async (t) => {
  const world = waitingWorld(t, { via: 'sub' });
  const { h, main, run } = world;
  assert.ok(rowOf(await run(main, 'list', '--no-pr-check'), 'epic').includes(WAIT_A));
  assert.deepEqual(jsonRows(await run(main, 'list', '--json', '--no-pr-check')).find(({ slug }) => slug === 'epic')?.waiting, WAITS_A);
  assert.equal((await run(main, 'tree', 'show', 'epic')).split('\n')[1], WAIT_A);
  assert.deepEqual((await run(main, 'show', 'epic', '--no-pr-check')).split('\n').slice(0, 3), ['# Task ledger — epic', WAIT_A, '']);
  const line = (await sessionStart(h, main)).split('\n').find((each) => each.startsWith('- epic')) ?? assert.fail('no epic line');
  assert.ok(line.endsWith(` — ${WAIT_A}`), line);
  assert.deepEqual(await titleOf(world), { ok: true, slug: 'epic', title: 'epic', waits: WAITS_A });
});

test('the status line and ledger show of an active parent show its wait on a leaf below a backlog child', async (t) => {
  const { h, parent, run } = waitingWorld(t, { via: 'sub', activeParent: true });
  assert.equal(await run(h, 'statusline', parent), `epic · plan · ${WAIT_A}\n`);
  assert.deepEqual((await run(parent, 'show', '--no-pr-check')).split('\n').slice(0, 3), ['# Task ledger — epic', WAIT_A, '']);
});

// A record the store cannot read is left out of every list, so a wait it holds would drop out of `waits` with no change.

const titleRun = ({ h, main }: World) => runInProcessWith(h, main, { clock: fakeClock(NOW), env: commandEnv(h) }, 'task', 'title', ...PARENT_AT, '--json');

for (const [name, spec] of [
  ['a child', {}],
  ['a leaf below a backlog child', { via: 'sub' }],
] as const) {
  test(`ledger task title fails, and so gives no title, when the record of ${name} of the parent cannot be read`, async (t) => {
    const world = waitingWorld(t, spec);
    const record = world.records['part-a'] ?? assert.fail('no record');
    writeFileSync(record, '{"not": "a record"');
    const ran = await titleRun(world);
    assert.equal(ran.status, 1, ran.stdout);
    const answer = JSON.parse(ran.stdout) as { ok: boolean; error: string };
    assert.equal(answer.ok, false);
    assert.ok(answer.error.includes(ledgerPaths(world.h).tilde(record)), answer.error);
  });
}

const notARecord = (file: string): void => writeFileSync(file, '{"not": "a record"');
const unopenable = (file: string): void => chmodSync(file, 0o000);

for (const [name, spec, slug, unreadable] of [
  ['a child of the parent cannot be opened', {}, 'part-a', unopenable],
  ['an active parent is no record', { activeParent: true }, 'epic', notARecord],
  ['a backlog parent cannot be opened', {}, 'epic', unopenable],
] as const) {
  test(`ledger task title fails, and so gives no title, when the record of ${name}`, async (t) => {
    if (unreadable === unopenable && process.getuid?.() === 0) return t.skip('root opens any file');
    const world = waitingWorld(t, spec);
    const record = world.records[slug] ?? assert.fail(`no record of ${slug}`);
    unreadable(record);
    const ran = await titleRun(world);
    assert.equal(ran.status, 1, ran.stdout);
    const answer = JSON.parse(ran.stdout) as { ok: boolean; error: string };
    assert.equal(answer.ok, false);
    assert.ok(answer.error.includes(ledgerPaths(world.h).tilde(record)), answer.error);
  });
}

test('ledger task title still gives the title when a record outside the parent\'s tree cannot be read', async (t) => {
  const world = waitingWorld(t);
  const other = child(world.h, world.main, 'other', LIVE_CLAIM, '- started by: mcp:other-thread@E1', 'nobody');
  writeFileSync(other, '{"not": "a record"');
  const ran = await titleRun(world);
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(JSON.parse(ran.stdout), { ok: true, slug: 'epic', title: 'epic', waits: WAITS_A });
});

// `ledger task waiting`: the lines a parent's agent ends each turn with while a child is open, one per open child.

const TO_START_C = '⏳ waiting for part-c to start';

/** Adds the backlog task part-c below epic, with `location` added to its Location, and the notes `notes` to epic. */
async function withPartC({ h, main, records, run }: World, { location = [], notes = [] }: { location?: readonly string[]; notes?: readonly string[] } = {}): Promise<void> {
  const listed = Object.keys(records).filter((slug) => slug !== 'epic');
  records['part-c'] = putBacklog(h, main, 'part-c', [`- main: ${main}`, '- parent: epic', ...location]);
  writeFileSync(records.epic, ledgerMd('epic', [`- main: ${main}`, ...PARENT_THREAD], [...listed, 'part-c']));
  for (const note of notes) await run(main, 'notes', 'note', '--task', 'epic', note);
}

/** The note ledger-t3 writes in the parent's ledger when it launches part-c's thread, which claims part-c later. */
const launchedC = (at: string): string => `launched part-c in thread mcp:c0c0c0c0@E1 at ${at}`;

/** A start of part-c that the parent's thread reserved, as the Location line `- start:` holds it. */
const startOfC = (state: string, expires: string): string =>
  `- start: s1 ${state} on desk by ${PARENT_AT[1]} since 2026-11-24T10:00:00.000Z, expires ${expires}, parent local/app/epic ${PARENT_AT[1]}@E1`;

test('ledger task waiting prints a line for each child the parent waits on', async (t) => {
  const { main, run } = waitingWorld(t, { slugs: ['part-a', 'part-b'] });
  assert.equal(await run(main, 'task', 'waiting', 'epic'), `${WAIT_A}\n${WAIT_B}\n`);
});

for (const [name, args] of [
  ['done', ['task', 'done', 'part-b']],
  ['parked', ['task', 'park', 'part-b', '--reason', 'later']],
] as const) {
  test(`ledger task waiting leaves out a child that is ${name}`, async (t) => {
    const { main, run } = waitingWorld(t, { slugs: ['part-a', 'part-b'] });
    await run(main, ...args);
    assert.equal(await run(main, 'task', 'waiting', 'epic'), `${WAIT_A}\n`);
  });
}

test('ledger task waiting says a child the parent launched, and that has not claimed its task yet, is to start', async (t) => {
  const world = waitingWorld(t, { slugs: ['part-a'] });
  await withPartC(world, { notes: [launchedC('2026-11-24T10:00:00Z')] });
  assert.equal(await world.run(world.main, 'task', 'waiting', 'epic'), `${WAIT_A}\n${TO_START_C}\n`);
});

test("ledger task waiting says a child whose live start the parent's thread reserved is to start", async (t) => {
  const world = waitingWorld(t, { claim: STALE_CLAIM });
  await withPartC(world, { location: [startOfC('launched', '2026-11-24T10:10:00.000Z')] });
  assert.equal(await world.run(world.main, 'task', 'waiting', 'epic'), `${TO_START_C}\n`);
});

for (const [name, spec] of [
  ['is still in the backlog, never started', {}],
  ['was launched over an hour ago and never claimed its task', { notes: [launchedC('2026-11-24T09:00:00Z')] }],
  ['has a start that expired', { location: [startOfC('launched', '2026-11-24T10:04:00.000Z')] }],
  ['has a start another thread reserved', { location: [startOfC('launched', '2026-11-24T10:10:00.000Z').replace('@E1', '@E2')] }],
] as const) {
  test(`ledger task waiting leaves out a child that ${name}`, async (t) => {
    const world = waitingWorld(t, { slugs: ['part-a'] });
    await withPartC(world, spec);
    assert.equal(await world.run(world.main, 'task', 'waiting', 'epic'), `${WAIT_A}\n`);
  });
}

test('ledger task waiting prints nothing, and exits 0, when no child is open', async (t) => {
  const { main, run } = waitingWorld(t, { claim: STALE_CLAIM });
  assert.equal(await run(main, 'task', 'waiting', 'epic'), '');
});

test('ledger task waiting --json gives the waits and the children to start', async (t) => {
  const world = waitingWorld(t, { slugs: ['part-a'] });
  await withPartC(world, { notes: [launchedC('2026-11-24T10:00:00Z')] });
  assert.deepEqual(JSON.parse(await world.run(world.main, 'task', 'waiting', 'epic', '--json')), { ok: true, slug: 'epic', waits: WAITS_A, starting: ['part-c'] });
});

test('ledger task waiting, with no slug, is about the task of the worktree it runs in', async (t) => {
  const { parent, run } = waitingWorld(t, { slugs: ['part-a', 'part-b'], activeParent: true });
  assert.equal(await run(parent, 'task', 'waiting'), `${WAIT_A}\n${WAIT_B}\n`);
});

test('ledger task waiting, with no slug in a main checkout, fails and names the slug to give', async (t) => {
  const { h, main } = waitingWorld(t);
  const ran = await runInProcessWith(h, main, { clock: fakeClock(NOW), env: commandEnv(h) }, 'task', 'waiting');
  assert.equal(ran.status, 1, ran.stdout);
  assert.match(ran.stderr, /ledger task waiting <parent>/);
});

test('ledger task waiting gives one line for a child the parent launched that now waits as its claim holds', async (t) => {
  const { main, run } = waitingWorld(t, { slugs: ['part-a'] });
  await run(main, 'notes', 'note', '--task', 'epic', 'launched part-a in thread mcp:f7040ce6@E1 at 2026-11-24T10:00:00Z');
  assert.equal(await run(main, 'task', 'waiting', 'epic'), `${WAIT_A}\n`);
});

test('ledger task waiting leaves out a child the parent launched that is active with a stale claim', async (t) => {
  const { main, run } = waitingWorld(t, { slugs: ['part-a'], claim: STALE_CLAIM });
  await run(main, 'notes', 'note', '--task', 'epic', 'launched part-a in thread mcp:f7040ce6@E1 at 2026-11-24T10:00:00Z');
  assert.equal(await run(main, 'task', 'waiting', 'epic'), '');
});

const nextOfEpic = async ({ main, run }: World): Promise<string> => run(main, 'show', 'epic', '--no-pr-check', '--section', 'next');

test('ledger task waiting --save makes its lines, joined by "; ", the next step of the parent, then prints them', async (t) => {
  const world = waitingWorld(t, { slugs: ['part-a'] });
  await withPartC(world, { notes: [launchedC('2026-11-24T10:00:00Z')] });
  assert.equal(await world.run(world.main, 'task', 'waiting', 'epic', '--save'), `${WAIT_A}\n${TO_START_C}\n`);
  assert.equal(await nextOfEpic(world), `## Next step\n${WAIT_A}; ${TO_START_C}\n`);
});

test('ledger task waiting --save with no open child prints nothing and leaves the next step as it is', async (t) => {
  const world = waitingWorld(t, { claim: STALE_CLAIM });
  const before = await nextOfEpic(world);
  assert.equal(await world.run(world.main, 'task', 'waiting', 'epic', '--save'), '');
  assert.equal(await nextOfEpic(world), before);
  assert.equal(before, '## Next step\nNext step of epic.\n');
});
