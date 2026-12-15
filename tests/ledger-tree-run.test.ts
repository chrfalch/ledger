import assert from 'node:assert/strict';
import { Console } from 'node:console';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { gitStore } from '../tools/ledger/git-store.js';
import { pushResult } from '../tools/ledger/mailbox-store.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import { Collected, inRun } from '../tools/ledger/run-io.js';
import { settingsFile } from '../tools/ledger/settings.js';
import { syncLedgers } from '../tools/ledger/sync.js';
import type { Clock } from '../tools/ledger/clock.js';
import { backlogTask, fakeClock, home, ledgerText, readLedgerFile, repoFixtures, repoKeyOf, runInProcessWith, worktreeOf, type Ran } from './ledger-core-fixtures.js';
import { APP_KEY, machine, quietEnv, remote, runHere, setUpHere } from './ledger-git-fixtures.js';
import { writeSettings } from './ledger-other-machines-shared.js';

/** A HOME with the repo ~/repos/app, and a T3 Code home whose environment-id file names E1. */
function setup(t: TestContext) {
  const h = home(t);
  const repos = repoFixtures(t, h);
  const app = repos.addRepo(path.join(h, 'repos/app'));
  const t3Home = path.join(h, 't3');
  mkdirSync(path.join(t3Home, 'userdata'), { recursive: true });
  writeFileSync(path.join(t3Home, 'userdata/environment-id'), 'E1\n');
  return { h, app, t3Home, addTask: (slug: string, fields: { parent?: string; children?: string[] } = {}) => repos.addTask(app, { slug, ...fields }) };
}

type Json = Record<string, unknown>;

function done(ran: Ran): Json {
  assert.equal(ran.status, 0, `${ran.stdout}\n${ran.stderr}`);
  const object = JSON.parse(ran.stdout) as Json;
  assert.equal(object.ok, true, ran.stdout);
  return object;
}

/** `ledger <args> --json` in `cwd`, in the T3 thread `thread` when given, with T3 Code's home at `t3Home`, by `clock` when given. */
const json = (h: string, cwd: string, { thread, t3Home, clock }: { thread?: string; t3Home?: string; clock?: Clock }, ...args: string[]): Promise<Ran> =>
  runInProcessWith(h, cwd, { clock, env: { ...(thread === undefined ? {} : { T3CODE_THREAD_ID: thread }), ...(t3Home === undefined ? {} : { T3CODE_HOME: t3Home }) } }, ...args, '--json');

const bullets = (file: string, name: string): string[] => readLedgerFile(file).match(new RegExp(`^- ${name}: .*$`, 'gm')) ?? [];

const setFleetParallel = (h: string, value: unknown): void => writeFileSync(settingsFile(h), JSON.stringify({ fleetParallel: value }));

/** A backlog parent `epic` of app with the backlog children `children`, by order. */
function backlogParent(h: string, app: string, children: string[]): string {
  const file = backlogTask(h, app, { slug: 'epic', children: children.map((child) => `- ${child}`) });
  for (const child of children) backlogTask(h, app, { slug: child, parent: 'epic' });
  return file;
}

const startOf = (app: string, ...slugs: string[]) => slugs.map((slug) => ({ slug, key: repoKeyOf(app), main: app }));

// A. ledger tree run

test('tree run --json records the T3 thread, its environment and the main checkout in the Location of a backlog parent that never had a worktree', async (t) => {
  const { h, app, t3Home } = setup(t);
  const epic = backlogParent(h, app, ['part']);

  done(await json(h, app, { thread: 'T1', t3Home }, 'tree', 'run', 'epic'));

  assert.deepEqual(bullets(epic, 'thread'), ['- thread: T1']);
  assert.deepEqual(bullets(epic, 'environment'), ['- environment: E1']);
  assert.deepEqual(bullets(epic, 'main'), [`- main: ${app}`]);
});

test('tree run --json records the main checkout in the Location of an active parent that names none', async (t) => {
  const { h, app, t3Home, addTask } = setup(t);
  const epic = addTask('epic', { children: ['- part'] });
  backlogTask(h, app, { slug: 'part', parent: 'epic' });
  assert.deepEqual(bullets(epic, 'main'), []);

  done(await json(h, app, { thread: 'T1', t3Home }, 'tree', 'run', 'epic'));

  assert.deepEqual(bullets(epic, 'thread'), ['- thread: T1']);
  assert.deepEqual(bullets(epic, 'environment'), ['- environment: E1']);
  assert.deepEqual(bullets(epic, 'main'), [`- main: ${app}`]);
});

test('tree run --json run again adds no second bullet, and a new thread replaces the old one', async (t) => {
  const { h, app, t3Home } = setup(t);
  const epic = backlogParent(h, app, ['part']);

  done(await json(h, app, { thread: 'T1', t3Home }, 'tree', 'run', 'epic'));
  done(await json(h, app, { thread: 'T1', t3Home }, 'tree', 'run', 'epic'));
  assert.deepEqual(bullets(epic, 'thread'), ['- thread: T1']);
  assert.deepEqual(bullets(epic, 'environment'), ['- environment: E1']);
  assert.deepEqual(bullets(epic, 'main'), [`- main: ${app}`]);

  done(await json(h, app, { thread: 'T2', t3Home }, 'tree', 'run', 'epic'));
  assert.deepEqual(bullets(epic, 'thread'), ['- thread: T2']);
  assert.deepEqual(bullets(epic, 'environment'), ['- environment: E1']);
});

test('tree run --json gives the limit, the children running and the ready children to start, as tree ready finds them', async (t) => {
  const { h, app, t3Home, addTask } = setup(t);
  backlogTask(h, app, { slug: 'epic', children: ['- running', '- first', '- waits', '- second'] });
  addTask('running', { parent: 'epic' });
  for (const child of ['first', 'waits', 'second']) backlogTask(h, app, { slug: child, parent: 'epic' });
  done(await json(h, app, {}, 'tree', 'depends', 'waits', 'running'));
  setFleetParallel(h, 3);

  const run = done(await json(h, app, { thread: 'T1', t3Home }, 'tree', 'run', 'epic'));

  assert.match(JSON.stringify(run.parent), /epic/);
  assert.equal(run.limit, 3);
  assert.deepEqual(run.running, ['running']);
  assert.deepEqual(run.start, startOf(app, 'first', 'second'));
});

test('tree run --json starts no more children than the limit leaves beside those running', async (t) => {
  const { h, app, t3Home, addTask } = setup(t);
  backlogTask(h, app, { slug: 'epic', children: ['- running', '- first', '- second', '- third'] });
  addTask('running', { parent: 'epic' });
  for (const child of ['first', 'second', 'third']) backlogTask(h, app, { slug: child, parent: 'epic' });

  const run = done(await json(h, app, { thread: 'T1', t3Home }, 'tree', 'run', 'epic'));

  assert.equal(run.limit, 2);
  assert.deepEqual(run.running, ['running']);
  assert.deepEqual(run.start, startOf(app, 'first'));
});

test('tree run --json starts nothing when more children run than the limit allows', async (t) => {
  const { h, app, t3Home, addTask } = setup(t);
  backlogTask(h, app, { slug: 'epic', children: ['- one', '- two', '- first'] });
  addTask('one', { parent: 'epic' });
  addTask('two', { parent: 'epic' });
  backlogTask(h, app, { slug: 'first', parent: 'epic' });
  setFleetParallel(h, 1);

  const run = done(await json(h, app, { thread: 'T1', t3Home }, 'tree', 'run', 'epic'));

  assert.equal(run.limit, 1);
  assert.deepEqual(run.running, ['one', 'two']);
  assert.deepEqual(run.start, []);
});

test('tree run --json does not count a child that is done as running', async (t) => {
  const { h, app, t3Home, addTask } = setup(t);
  backlogTask(h, app, { slug: 'epic', children: ['- finished', '- first', '- second'] });
  addTask('finished', { parent: 'epic' });
  for (const child of ['first', 'second']) backlogTask(h, app, { slug: child, parent: 'epic' });
  done(await json(h, app, {}, 'task', 'done', 'finished'));

  const run = done(await json(h, app, { thread: 'T1', t3Home }, 'tree', 'run', 'epic'));

  assert.deepEqual(run.running, []);
  assert.deepEqual(run.start, startOf(app, 'first', 'second'));
});

// A. launched notes: a child the hook launched runs before it claims its task

/** Adds the note the hook writes on a launch, `at` a minute ago unless given. */
const launched = async (h: string, app: string, child: string, thread = 'T9@E9', at = new Date(Date.now() - 60_000).toISOString()): Promise<void> => {
  done(await json(h, app, {}, 'notes', 'note', '--task', 'epic', `launched ${child} in thread ${thread} at ${at}`));
};

const NOW = '2026-12-06T18:00:00Z';

for (const [age, at] of [
  ['59 minutes ago', '2026-12-06T17:01:00Z'],
  ['59 minutes ago, noted to the millisecond', '2026-12-06T17:01:00.250Z'],
] as const) {
  test(`tree run --json counts a child launched ${age} as running`, async (t) => {
    const { h, app, t3Home } = setup(t);
    backlogParent(h, app, ['first', 'second', 'third']);
    await launched(h, app, 'first', 'T9@E9', at);

    const run = done(await json(h, app, { thread: 'T1', t3Home, clock: fakeClock(NOW) }, 'tree', 'run', 'epic'));

    assert.deepEqual(run.running, ['first']);
    assert.deepEqual(run.start, startOf(app, 'second'));
  });
}

for (const [kind, note] of [
  ['launched 61 minutes ago', 'launched first in thread T9@E9 at 2026-12-06T16:59:00Z'],
  ['launched 60 minutes ago', 'launched first in thread T9@E9 at 2026-12-06T17:00:00.000Z'],
  ['noted with no time, as before', 'launched first in thread T9@E9'],
  ['noted with a time that is no time', 'launched first in thread T9@E9 at 2026-13-45T99:00:00Z'],
  ['noted with a time that is not UTC', 'launched first in thread T9@E9 at 2026-12-06T18:59:00+01:00'],
] as const) {
  test(`tree run --json does not count a child ${kind} as running, and starts it`, async (t) => {
    const { h, app, t3Home } = setup(t);
    backlogParent(h, app, ['first', 'second', 'third']);
    done(await json(h, app, {}, 'notes', 'note', '--task', 'epic', note));

    const run = done(await json(h, app, { thread: 'T1', t3Home, clock: fakeClock(NOW) }, 'tree', 'run', 'epic'));

    assert.deepEqual(run.running, []);
    assert.deepEqual(run.start, startOf(app, 'first', 'second'));
  });
}

test('tree run --json counts a child launched long ago once it claims its task', async (t) => {
  const { h, app, t3Home, addTask } = setup(t);
  backlogTask(h, app, { slug: 'epic', children: ['- claimed', '- first', '- second'] });
  addTask('claimed', { parent: 'epic' });
  for (const child of ['first', 'second']) backlogTask(h, app, { slug: child, parent: 'epic' });
  await launched(h, app, 'claimed', 'T9@E9', new Date(Date.now() - 24 * 60 * 60_000).toISOString());

  const run = done(await json(h, app, { thread: 'T1', t3Home }, 'tree', 'run', 'epic'));

  assert.deepEqual(run.running, ['claimed']);
  assert.deepEqual(run.start, startOf(app, 'first'));
});

test('tree run --json counts a backlog child the parent notes as launched as running, and does not start it again', async (t) => {
  const { h, app, t3Home } = setup(t);
  backlogParent(h, app, ['first', 'second', 'third']);
  await launched(h, app, 'first');

  const run = done(await json(h, app, { thread: 'T1', t3Home }, 'tree', 'run', 'epic'));

  assert.deepEqual(run.running, ['first']);
  assert.deepEqual(run.start, startOf(app, 'second'));
});

const reserved = (h: string, app: string, child: string, expires: string): void => {
  const file = backlogTask(h, app, { slug: child, parent: 'epic' });
  const start = `- start: s1 reserved on desk by session-1 since 2026-12-06T17:58:00.000Z, expires ${expires}`;
  writeFileSync(file, readLedgerFile(file).replace('- design refs: none', `- design refs: none\n${start}`));
};

test('tree run --json counts a backlog child with a live start reservation as running, and does not start it again', async (t) => {
  const { h, app, t3Home } = setup(t);
  backlogParent(h, app, ['first', 'second', 'third']);
  reserved(h, app, 'first', '2026-12-06T18:08:00.000Z');

  const run = done(await json(h, app, { thread: 'T1', t3Home, clock: fakeClock(NOW) }, 'tree', 'run', 'epic'));

  assert.deepEqual(run.running, ['first']);
  assert.deepEqual(run.start, startOf(app, 'second'));
});

test('tree run --json starts a backlog child whose start reservation expired', async (t) => {
  const { h, app, t3Home } = setup(t);
  backlogParent(h, app, ['first', 'second', 'third']);
  reserved(h, app, 'first', '2026-12-06T17:59:00.000Z');

  const run = done(await json(h, app, { thread: 'T1', t3Home, clock: fakeClock(NOW) }, 'tree', 'run', 'epic'));

  assert.deepEqual(run.running, []);
  assert.deepEqual(run.start, startOf(app, 'first', 'second'));
});

test('tree run --json starts a backlog child whose start is live by its time, but whose target released it with an expired result', async (t) => {
  const m = machine(t, remote(t));
  await setUpHere(m);
  writeSettings(m, { storage: 'git', host: 'host-a', mailboxWriters: true });
  const now = Date.now();
  const start = `- start: st-1 reserved on host-a by session-1 since ${new Date(now - 60_000).toISOString()}, expires ${new Date(now + 9 * 60_000).toISOString()}`;
  const child = (slug: string) => ledgerText({ slug, main: m.app, parent: 'epic' });
  inRun({ env: quietEnv(m), console: new Console(new Collected()), clock: fakeClock(new Date(now).toISOString()) }, () => {
    const paths = ledgerPaths(m.h);
    const store = gitStore(paths, { backgroundSync: false });
    try {
      store.backlog.write(APP_KEY, 'epic', ledgerText({ slug: 'epic', main: m.app, children: ['- first', '- second'] }));
      store.backlog.write(APP_KEY, 'first', child('first').replace('- design refs: none', `- design refs: none\n${start}`));
      store.backlog.write(APP_KEY, 'second', child('second'));
      syncLedgers(paths, () => {}, { quiet: true });
      const pushed = pushResult({ paths, store }, { version: 1, id: 'st-1', kind: 'start', host: 'host-a', at: new Date(now).toISOString(), state: 'expired' }, 'none');
      assert.equal(pushed.kind, 'pushed', JSON.stringify(pushed));
    } finally {
      store.close?.();
    }
  });

  const run = done(await runHere(m, ['tree', 'run', 'epic', '--json']));

  assert.deepEqual(run.running, []);
  assert.deepEqual((run.start as { slug: string }[]).map(({ slug }) => slug), ['first', 'second']);
});

test('tree run --json gives the running children by order, those claimed and those only launched alike', async (t) => {
  const { h, app, t3Home, addTask } = setup(t);
  backlogTask(h, app, { slug: 'epic', children: ['- launched', '- claimed', '- first'] });
  addTask('claimed', { parent: 'epic' });
  for (const child of ['launched', 'first']) backlogTask(h, app, { slug: child, parent: 'epic' });
  await launched(h, app, 'launched');
  await launched(h, app, 'claimed');
  setFleetParallel(h, 3);

  const run = done(await json(h, app, { thread: 'T1', t3Home }, 'tree', 'run', 'epic'));

  assert.deepEqual(run.running, ['launched', 'claimed']);
  assert.deepEqual(run.start, startOf(app, 'first'));
});

test('tree run --json counts a child launched twice once, by its latest note', async (t) => {
  const { h, app, t3Home } = setup(t);
  backlogParent(h, app, ['first', 'second', 'third']);
  await launched(h, app, 'first', 'T8@E8');
  await launched(h, app, 'first', 'T9@E9');
  setFleetParallel(h, 3);

  const run = done(await json(h, app, { thread: 'T1', t3Home }, 'tree', 'run', 'epic'));

  assert.deepEqual(run.running, ['first']);
  assert.deepEqual(run.start, startOf(app, 'second', 'third'));
});

test('tree run --json does not count a launched child that is done or retired as running', async (t) => {
  const { h, app, t3Home, addTask } = setup(t);
  backlogTask(h, app, { slug: 'epic', children: ['- finished', '- retired', '- first', '- second'] });
  addTask('finished', { parent: 'epic' });
  for (const child of ['retired', 'first', 'second']) backlogTask(h, app, { slug: child, parent: 'epic' });
  done(await json(h, app, {}, 'task', 'done', 'finished'));
  done(await json(h, app, {}, 'task', 'retire', 'retired'));
  await launched(h, app, 'finished');
  await launched(h, app, 'retired');

  const run = done(await json(h, app, { thread: 'T1', t3Home }, 'tree', 'run', 'epic'));

  assert.deepEqual(run.running, []);
  assert.deepEqual(run.start, startOf(app, 'first', 'second'));
});

test('tree run --json of a task with no child fails with the code not-a-parent', async (t) => {
  const { h, app, t3Home } = setup(t);
  backlogTask(h, app, { slug: 'alone' });

  const ran = await json(h, app, { thread: 'T1', t3Home }, 'tree', 'run', 'alone');

  assert.notEqual(ran.status, 0);
  assert.deepEqual(JSON.parse(ran.stdout), { ok: false, error: 'alone has no child tasks, so it is not a parent.', code: 'not-a-parent' });
});

test('tree run --json of a slug that names no task fails with exit 1 and the code no-such-task', async (t) => {
  const { h, app, t3Home } = setup(t);

  const ran = await json(h, app, { thread: 'T1', t3Home }, 'tree', 'run', 'nowhere');

  assert.equal(ran.status, 1);
  assert.deepEqual(JSON.parse(ran.stdout), { ok: false, error: `No task ledger has the slug nowhere in the repo at ${app}.`, code: 'no-such-task' });
});

test('tree show --json of a slug that names no task fails with exit 1 and the code no-such-task, as tree run does', async (t) => {
  const { h, app } = setup(t);

  const ran = await json(h, app, {}, 'tree', 'show', 'nowhere');

  assert.equal(ran.status, 1);
  assert.deepEqual(JSON.parse(ran.stdout), { ok: false, error: `No task ledger has the slug nowhere in the repo at ${app}.`, code: 'no-such-task' });
});

test('tree run --json of a retired task fails with no code, as the slug still names a task', async (t) => {
  const { h, app, t3Home } = setup(t);
  backlogParent(h, app, ['part']);
  done(await json(h, app, {}, 'task', 'retire', 'part'));
  done(await json(h, app, {}, 'task', 'retire', 'epic'));

  const ran = await json(h, app, { thread: 'T1', t3Home }, 'tree', 'run', 'epic');

  assert.notEqual(ran.status, 0);
  const failed = JSON.parse(ran.stdout) as Json;
  assert.equal(failed.ok, false);
  assert.equal(failed.code, undefined);
});

// B. fleetParallel

for (const [kind, value] of [
  ['missing', undefined],
  ['0', 0],
  ['negative', -1],
  ['not whole', 1.5],
  ['a string', '3'],
  ['null', null],
] as const) {
  test(`tree run --json takes a limit of 2 when fleetParallel is ${kind}`, async (t) => {
    const { h, app, t3Home } = setup(t);
    backlogParent(h, app, ['first', 'second', 'third']);
    if (value !== undefined) setFleetParallel(h, value);

    const run = done(await json(h, app, { thread: 'T1', t3Home }, 'tree', 'run', 'epic'));

    assert.equal(run.limit, 2);
    assert.deepEqual(run.start, startOf(app, 'first', 'second'));
  });
}

test('tree run --json takes fleetParallel 1 as the limit', async (t) => {
  const { h, app, t3Home } = setup(t);
  backlogParent(h, app, ['first', 'second']);
  setFleetParallel(h, 1);

  const run = done(await json(h, app, { thread: 'T1', t3Home }, 'tree', 'run', 'epic'));

  assert.equal(run.limit, 1);
  assert.deepEqual(run.start, startOf(app, 'first'));
});

// C. go --from

const startedByOf = async (h: string, worktree: string): Promise<unknown> => ((done(await json(h, worktree, {}, 'session')).ledgers as Json[])[0] ?? {}).startedBy;

for (const [kind, target] of [
  ['<child>@<key>', (app: string) => `part@${repoKeyOf(app)}`],
  ['<child>', () => 'part'],
] as const) {
  test(`go ${kind} --from <thread>@<environment> records who started the child, and session --json gives it as startedBy`, async (t) => {
    const { h, app } = setup(t);
    backlogParent(h, app, ['part']);

    const started = done(await json(h, app, {}, 'go', target(app), '--from', 'T1@E1'));

    const record = readLedgerFile(String(started.ledger));
    assert.deepEqual(record.match(/^- started by: .*$/gm), ['- started by: T1@E1']);
    assert.match(record, /## Location\n(?:- .*\n)*- started by: T1@E1\n/);
    assert.deepEqual(await startedByOf(h, worktreeOf(app, 'part')), { thread: 'T1', environment: 'E1' });
  });
}

test('go with no --from records nothing of who started the child, and session --json gives no startedBy', async (t) => {
  const { h, app } = setup(t);
  backlogParent(h, app, ['part']);

  const started = done(await json(h, app, {}, 'go', 'part'));

  assert.doesNotMatch(readLedgerFile(String(started.ledger)), /^- started by:/m);
  assert.equal(await startedByOf(h, worktreeOf(app, 'part')), undefined);
});

// LLP 0004, "Parent signal": started by is written once, when the child has none; resumes and re-runs keep it.
test('go with no --from keeps the started by of an earlier go --from, and session --json gives it', async (t) => {
  const { h, app } = setup(t);
  backlogParent(h, app, ['part']);
  done(await json(h, app, {}, 'go', 'part', '--from', 'T1@E1'));

  const started = done(await json(h, app, {}, 'go', 'part'));

  assert.deepEqual(readLedgerFile(String(started.ledger)).match(/^- started by: .*$/gm), ['- started by: T1@E1']);
  assert.deepEqual(await startedByOf(h, worktreeOf(app, 'part')), { thread: 'T1', environment: 'E1' });
});

test('go --from again keeps the started by of an earlier go --from', async (t) => {
  const { h, app } = setup(t);
  backlogParent(h, app, ['part']);
  done(await json(h, app, {}, 'go', 'part', '--from', 'T1@E1'));

  const started = done(await json(h, app, {}, 'go', 'part', '--from', 'T2@E2'));

  assert.deepEqual(readLedgerFile(String(started.ledger)).match(/^- started by: .*$/gm), ['- started by: T1@E1']);
  assert.deepEqual(await startedByOf(h, worktreeOf(app, 'part')), { thread: 'T1', environment: 'E1' });
});
