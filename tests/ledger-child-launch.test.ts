import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { recordLaunch, reserveLaunch } from '../tools/ledger/child-launch.js';
import type { Start } from '../tools/ledger/format.js';
import { addNoteTo } from '../tools/ledger/notes.js';
import { recordOwnThread } from '../tools/ledger/start-reservation.js';
import { goStart } from '../tools/ledger/start-task.js';
import type { LedgerStore } from '../tools/ledger/store.js';
import { findTasks } from '../tools/ledger/tasks.js';
import { backlogTask, ledgerText, ok, repoKeyOf, worktreeOf, type Ran } from './ledger-core-fixtures.js';
import { fakeT3, inside, jsonOf, ledgerOf, liveStart, MINUTE, NOW, recordCheckout, seedStart, SESSION, world, type World } from './ledger-task-start-shared.js';

// A parent run reserves each child with `ledger task reserve` before its hook launches the child's thread, so that one
// record in the store tells every other start of the child, in any session, that its launch is under way.

const PARENT_THREAD = 'thread-epic';
const PARENT_ENV = 'env-epic';
const FROM = `${PARENT_THREAD}@${PARENT_ENV}`;
const CHILD_THREAD = 'thread-c1';
/** The caller a parent run's reservation names: no session or thread has it, so only the matching --from arrives on it. */
const PARENT_RUN = `parent-run:${PARENT_THREAD}`;

const IN_PARENT = { CLAUDE_CODE_SESSION_ID: 'session-epic', T3CODE_THREAD_ID: PARENT_THREAD };
const IN_CHILD = { CLAUDE_CODE_SESSION_ID: SESSION, T3CODE_THREAD_ID: CHILD_THREAD };

/** A backlog parent epic of app with the backlog child c1. */
function epicWithChild(w: World): void {
  backlogTask(w.h, w.app, { slug: 'epic', children: ['- c1'] }, { store: w.store });
  backlogTask(w.h, w.app, { slug: 'c1', parent: 'epic' }, { store: w.store });
}

const host = (w: World): string => w.store.host ?? assert.fail('no host');
const target = (w: World): string => `c1@${w.key}`;
const run = (w: World, env: NodeJS.ProcessEnv, ...args: string[]): Promise<Ran> => w.runWith(w.app, { clock: w.clock, env }, ...args);

/** A backlog parent epic of app with the backlog child group, whose own backlog child is c1. */
function epicWithGroup(w: World): void {
  backlogTask(w.h, w.app, { slug: 'epic', children: ['- group'] }, { store: w.store });
  backlogTask(w.h, w.app, { slug: 'group', parent: 'epic', children: ['- c1'] }, { store: w.store });
  backlogTask(w.h, w.app, { slug: 'c1', parent: 'group' }, { store: w.store });
}

/** The note a launch of c1 writes in the ledger of `parent`. */
const LAUNCH_NOTE = `launched c1 in thread thread-found@env-mini at ${NOW}`;
const noteLaunch = (w: World, parent: string): Promise<Ran> => run(w, {}, 'notes', 'note', '--task', parent, LAUNCH_NOTE);

/** The start a parent run in PARENT_THREAD holds of c1, as `ledger task reserve` writes it. */
const parentRunStart = (w: World, fields: Partial<Start> = {}): Start =>
  liveStart(w, { id: 'Run-1', state: 'launching', caller: PARENT_RUN, parent: { repoKey: w.key, slug: 'epic', thread: PARENT_THREAD, environment: PARENT_ENV }, ...fields });

/**
 * `store`, on which `other` runs once, as another process would, when the code first asks where c1 is filed: the
 * update of a start block asks that just before it reads and writes the block under the store's lock.
 */
const meanwhile = (other: () => void) => (store: LedgerStore): LedgerStore => {
  let ran = false;
  const has = (repo: string, slug: string): boolean => {
    if (!ran && slug === 'c1') {
      ran = true;
      other();
    }
    return store.active.has(repo, slug);
  };
  return { ...store, active: { ...store.active, has } };
};

const reserve = (w: World, env: NodeJS.ProcessEnv = IN_PARENT) => run(w, env, 'task', 'reserve', target(w), '--host', host(w), '--from', FROM, '--json');
const recordThread = (w: World, thread = CHILD_THREAD) => run(w, IN_PARENT, 'task', 'reserve', target(w), '--thread', thread, '--from', FROM, '--json');
const drop = (w: World, from = FROM) => run(w, IN_PARENT, 'task', 'reserve', target(w), '--drop', '--from', from, '--json');
const pick = async (w: World) => jsonOf(await run(w, {}, 'dispatch', 'pick', target(w), '--json'));

// ------------------------------------------------------------------------------------------------ task reserve

test('task reserve reserves the child for the parent run in this thread, launching on the host, with the parent link --from names', async (t) => {
  const w = world(t);
  epicWithChild(w);

  const reserved = jsonOf(await reserve(w));

  const { start } = ledgerOf(w, 'c1').location;
  assert.deepEqual(reserved, { ok: true, status: 'reserved', start: start?.id, host: host(w) });
  assert.deepEqual([start?.state, start?.caller, start?.host, start?.thread], ['launching', PARENT_RUN, host(w), undefined]);
  assert.deepEqual(start?.parent, { repoKey: w.key, slug: 'epic', thread: PARENT_THREAD, environment: PARENT_ENV });
  assert.equal(start?.expires, new Date(Date.parse(NOW) + 10 * MINUTE).toISOString());
});

test('task reserve of a child another session holds a live start of is starting, with that host, and changes nothing', async (t) => {
  const w = world(t);
  epicWithChild(w);
  const other = liveStart(w, { host: 'far-away', caller: 'thread-other' });
  seedStart(w, 'c1', other);

  const answer = jsonOf(await reserve(w));

  assert.deepEqual(answer, { ok: true, status: 'starting', host: 'far-away' });
  assert.deepEqual(ledgerOf(w, 'c1').location.start, other);
});

test('task reserve run again by the parent run that holds the child is starting: it launches no second thread for its own start', async (t) => {
  const w = world(t);
  epicWithChild(w);
  jsonOf(await reserve(w));
  const held = ledgerOf(w, 'c1').location.start;

  const again = jsonOf(await reserve(w));

  assert.deepEqual(again, { ok: true, status: 'starting', host: host(w), own: true });
  assert.deepEqual(ledgerOf(w, 'c1').location.start, held);
});

test('task reserve that finds the live start another process of this parent thread wrote since it read the child is starting and its own, and leaves that start as it is', (t) => {
  for (const state of ['launching', 'reserved'] as const) {
    const w = world(t);
    epicWithChild(w);
    const theirs = parentRunStart(w, { state });

    const answer = inside(w, { cwd: w.app, env: IN_PARENT, store: meanwhile(() => seedStart(w, 'c1', theirs)) }, (context) => reserveLaunch(context, target(w), { host: host(w), from: FROM }));

    assert.deepEqual(answer, { status: 'starting', host: host(w), own: true }, state);
    assert.deepEqual(ledgerOf(w, 'c1').location.start, theirs, state);
  }
});

test('task reserve of a child whose launch its parent notes is starting, and leaves no start: that launch\'s thread claims the child', async (t) => {
  const w = world(t);
  epicWithChild(w);
  ok(await noteLaunch(w, 'epic'));

  const answer = jsonOf(await reserve(w));

  assert.deepEqual(answer, { ok: true, status: 'starting', noted: true });
  assert.equal(ledgerOf(w, 'c1').location.start, undefined);
});

test('task reserve reads the parent\'s notes once it reserved: a launch noted while it reserved is starting, and its own fresh start is dropped', (t) => {
  const w = world(t);
  epicWithChild(w);
  const notes = (): void => {
    const done = inside(w, { cwd: w.app }, (context) => addNoteTo(context, findTasks(context.store).find(({ slug }) => slug === 'epic') ?? assert.fail('no epic'), LAUNCH_NOTE));
    assert.ok(done);
  };

  const answer = inside(w, { cwd: w.app, env: IN_PARENT, store: meanwhile(notes) }, (context) => reserveLaunch(context, target(w), { host: host(w), from: FROM }));

  assert.deepEqual(answer, { status: 'starting', noted: true });
  assert.equal(ledgerOf(w, 'c1').location.start, undefined);
});

test('task reserve refuses a child whose expired start may have opened a thread, and leaves that start as it was', async (t) => {
  const w = world(t);
  epicWithChild(w);
  const earlier = liveStart(w, { id: 'Old-1', state: 'launching', host: 'far-away', expires: new Date(Date.parse(NOW) - MINUTE).toISOString() });
  seedStart(w, 'c1', earlier);

  const answer = jsonOf(await reserve(w));

  assert.equal(answer.status, 'refused');
  assert.match(String(answer.reason), /Old-1/);
  assert.match(String(answer.reason), /far-away/);
  assert.deepEqual(ledgerOf(w, 'c1').location.start, earlier);
});

test('task reserve by the parent run whose own launching start ran out refuses the child, and leaves that start as it was', async (t) => {
  const w = world(t);
  epicWithChild(w);
  jsonOf(await reserve(w));
  const ranOut = ledgerOf(w, 'c1').location.start;
  w.clock.advance(11 * MINUTE);

  const answer = jsonOf(await reserve(w));

  assert.equal(answer.status, 'refused', JSON.stringify(answer));
  assert.deepEqual(ledgerOf(w, 'c1').location.start, ranOut);
});

test('task reserve of a child that a go in another session starts after the backlog check is starting, and leaves that go\'s start as it is', (t) => {
  const w = world(t);
  epicWithChild(w);
  const OTHER = { CLAUDE_CODE_SESSION_ID: 'session-x', T3CODE_THREAD_ID: 'thread-x' };
  let concurrent: ReturnType<typeof goChild>['result'] | undefined;
  const goesFirst = (store: LedgerStore): LedgerStore => {
    let ran = false;
    const has = (repo: string, slug: string): boolean => {
      if (!ran && slug === 'c1') {
        ran = true;
        concurrent = goChild(w, OTHER).result;
      }
      return store.active.has(repo, slug);
    };
    return { ...store, active: { ...store.active, has } };
  };

  const answer = inside(w, { cwd: w.app, env: IN_PARENT, store: goesFirst }, (context) => reserveLaunch(context, target(w), { host: host(w), from: FROM }));

  assert.equal(concurrent !== undefined && 'status' in concurrent && concurrent.status, 'in-place', JSON.stringify(concurrent));
  assert.deepEqual(answer, { status: 'starting', host: host(w) });
  const { start, claim } = ledgerOf(w, 'c1').location;
  assert.deepEqual([start?.state, start?.caller, claim?.session], ['arrived', 'thread-x', 'session-x']);
});

test('task reserve refuses a child that is not in the backlog', async (t) => {
  const w = world(t);
  epicWithChild(w);
  ok(await run(w, {}, 'go', 'c1'));

  const answer = jsonOf(await reserve(w));

  assert.equal(answer.status, 'refused');
  assert.match(String(answer.reason), /not in the backlog/);
});

test('task reserve --thread records the launched thread on the start this caller holds, and gives the parent to note it in', async (t) => {
  const w = world(t);
  epicWithChild(w);
  jsonOf(await reserve(w));

  const recorded = jsonOf(await recordThread(w));

  assert.deepEqual(recorded, { ok: true, recorded: true, parent: `epic@${w.app}` });
  const { start } = ledgerOf(w, 'c1').location;
  assert.deepEqual([start?.state, start?.thread], ['launched', CHILD_THREAD]);
});

test('task reserve --thread records nothing on a start another caller holds, and still gives the parent', async (t) => {
  const w = world(t);
  epicWithChild(w);
  const other = liveStart(w, { caller: 'thread-other' });
  seedStart(w, 'c1', other);

  const recorded = jsonOf(await recordThread(w));

  assert.deepEqual(recorded, { ok: true, recorded: false, parent: `epic@${w.app}` });
  assert.deepEqual(ledgerOf(w, 'c1').location.start, other);
});

test('task reserve --thread on this caller\'s start that names another thread records nothing, and says why, so the found thread is not taken as recorded', async (t) => {
  const w = world(t);
  epicWithChild(w);
  jsonOf(await reserve(w));
  jsonOf(await recordThread(w, 'thread-first'));

  const recorded = jsonOf(await recordThread(w));

  assert.equal(recorded.recorded, false);
  assert.match(String(recorded.reason), /thread-first/);
  assert.equal(recorded.parent, `epic@${w.app}`);
  assert.equal(ledgerOf(w, 'c1').location.start?.thread, 'thread-first');
});

test('task reserve --thread records nothing over a thread another process recorded on this caller\'s start since it read it, and says why', (t) => {
  const w = world(t);
  epicWithChild(w);
  const start = parentRunStart(w);
  seedStart(w, 'c1', start);
  const recordsFirst = meanwhile(() => seedStart(w, 'c1', { ...start, state: 'launched', thread: 'thread-first' }));

  const recorded = inside(w, { cwd: w.app, env: IN_PARENT, store: recordsFirst }, (context) => recordLaunch(context, target(w), { thread: CHILD_THREAD, from: FROM }));

  assert.equal(recorded.recorded, false);
  assert.match(String(recorded.reason), /thread-first/);
  assert.equal(recorded.parent, `epic@${w.app}`);
  assert.equal(ledgerOf(w, 'c1').location.start?.thread, 'thread-first');
});

test('task reserve --thread on this caller\'s start that arrived in that thread is recorded: the start holds it already', async (t) => {
  const w = world(t);
  epicWithChild(w);
  jsonOf(await reserve(w));
  jsonOf(await run(w, IN_CHILD, 'go', target(w), '--from', FROM, '--json'));

  const recorded = jsonOf(await recordThread(w));

  assert.deepEqual(recorded, { ok: true, recorded: true, parent: `epic@${w.app}` });
  assert.deepEqual([ledgerOf(w, 'c1').location.start?.state, ledgerOf(w, 'c1').location.start?.thread], ['arrived', CHILD_THREAD]);
});

test('task reserve --drop drops the start this caller holds, and leaves one another caller holds', async (t) => {
  const w = world(t);
  epicWithChild(w);
  jsonOf(await reserve(w));

  assert.deepEqual(jsonOf(await drop(w, 'thread-other@env-x')), { ok: true, dropped: false });
  assert.notEqual(ledgerOf(w, 'c1').location.start, undefined);

  assert.deepEqual(jsonOf(await drop(w)), { ok: true, dropped: true });
  assert.equal(ledgerOf(w, 'c1').location.start, undefined);
});

test('task reserve takes exactly one of --host, --thread and --drop, and --from with --host', async (t) => {
  const w = world(t);
  epicWithChild(w);

  assert.equal((await run(w, IN_PARENT, 'task', 'reserve', target(w), '--json')).status, 2);
  assert.equal((await run(w, IN_PARENT, 'task', 'reserve', target(w), '--host', host(w), '--json')).status, 2);
  assert.equal((await run(w, IN_PARENT, 'task', 'reserve', target(w), '--thread', 'T', '--drop', '--json')).status, 2);
  assert.equal(ledgerOf(w, 'c1').location.start, undefined);
});

test('task reserve --thread and --drop with no --from exit 2 and change nothing, whatever thread or session they run in: the caller is the parent run --from names', async (t) => {
  const w = world(t);
  epicWithChild(w);
  jsonOf(await reserve(w));
  const held = ledgerOf(w, 'c1').location.start;

  for (const env of [IN_PARENT, { CLAUDE_CODE_SESSION_ID: 'session-x' }]) {
    for (const args of [['--thread', CHILD_THREAD], ['--drop']]) {
      const ran = await run(w, env, 'task', 'reserve', target(w), ...args, '--json');
      assert.equal(ran.status, 2, `${args.join(' ')} in ${JSON.stringify(env)}: ${ran.stdout}`);
    }
  }
  assert.deepEqual(ledgerOf(w, 'c1').location.start, held);
});

test('task reserve --thread and --drop settle the start of the parent run --from names, also from a session with no T3 thread', async (t) => {
  const elsewhere = { CLAUDE_CODE_SESSION_ID: 'session-x' };
  const recording = world(t);
  epicWithChild(recording);
  jsonOf(await reserve(recording));
  const dropping = world(t);
  epicWithChild(dropping);
  jsonOf(await reserve(dropping));

  const recorded = jsonOf(await run(recording, elsewhere, 'task', 'reserve', target(recording), '--thread', CHILD_THREAD, '--from', FROM, '--json'));
  const dropped = jsonOf(await run(dropping, elsewhere, 'task', 'reserve', target(dropping), '--drop', '--from', FROM, '--json'));

  assert.deepEqual(recorded, { ok: true, recorded: true, parent: `epic@${recording.app}` });
  assert.deepEqual([ledgerOf(recording, 'c1').location.start?.state, ledgerOf(recording, 'c1').location.start?.thread], ['launched', CHILD_THREAD]);
  assert.deepEqual(dropped, { ok: true, dropped: true });
  assert.equal(ledgerOf(dropping, 'c1').location.start, undefined);
});

test('task reserve names a parent line with no repo by the child\'s own repo, not the one it runs in, so the launch noted there is the one its parent run reads', async (t) => {
  const w = world(t);
  const lib = w.repos.addRepo(path.join(w.h, 'repos/lib'));
  const libKey = repoKeyOf(lib);
  backlogTask(w.h, w.app, { slug: 'epic' }, { store: w.store });
  backlogTask(w.h, lib, { slug: 'epic', children: ['- c1'] }, { store: w.store });
  // As a ledger written by repo key: it names no main checkout.
  w.store.backlog.write(libKey, 'c1', ledgerText({ slug: 'c1', branch: 'c1', parent: 'epic' }));
  recordCheckout(w, libKey, lib);

  const { parent } = jsonOf(await run(w, {}, 'task', 'reserve', `c1@${libKey}`, '--parent', '--json'));
  ok(await run(w, {}, 'notes', 'note', '--task', String(parent), LAUNCH_NOTE));

  assert.equal(parent, `epic@${lib}`);
  const tree = jsonOf(await w.runWith(lib, { clock: w.clock }, 'tree', 'run', 'epic', '--json'));
  assert.deepEqual([tree.running, tree.start], [['c1'], []]);
});

test('task reserve is not in the help of task', async (t) => {
  const w = world(t);

  const help = await w.run(w.h, 'task', '--help');

  assert.doesNotMatch(help.stdout, /\breserve\b/);
});

// ------------------------------------------------------------------------------------------ tree run, case 2

test('tree run in another session counts a child the parent run reserved as running, and gives it no start', async (t) => {
  const w = world(t);
  epicWithChild(w);
  jsonOf(await reserve(w));

  const tree = jsonOf(await run(w, { CLAUDE_CODE_SESSION_ID: 'session-b', T3CODE_THREAD_ID: 'thread-b' }, 'tree', 'run', 'epic', '--json'));

  assert.deepEqual([tree.running, tree.start], [['c1'], []]);
});

test('tree run counts a child as running whose launch any parent above it notes, below the parent it runs or above it, as a run of that parent notes it there', async (t) => {
  for (const [noted, runs] of [['epic', 'group'], ['group', 'epic']] as const) {
    const w = world(t);
    epicWithGroup(w);
    ok(await noteLaunch(w, noted));

    const tree = jsonOf(await run(w, {}, 'tree', 'run', runs, '--json'));

    assert.deepEqual([tree.running, tree.start], [['c1'], []], `noted in ${noted}, tree run ${runs}`);
  }
});

// ------------------------------------------------------------------- a start of the child on another machine, case 2

// The hook starts every pick of another machine but a parent run's child through `ledger task start --on`, which
// reserves before anything launches, so a /ledger:go of the child in another session and a parent run stop each other.

const THERE = 'host-b';
const IN_OTHER_SESSION = { CLAUDE_CODE_SESSION_ID: 'session-b', T3CODE_THREAD_ID: 'thread-b' };

/** Host B's record, with its checkout of app and no mailbox, so a start there is relayed by the calling T3 thread. */
const recordThere = (w: World): void => w.store.hosts.write({ host: THERE, claims: [], repos: { [w.key]: '/Users/b/repos/app' }, reposFolder: '/Users/b/repos', writtenAt: NOW });
const startThere = (w: World) => run(w, IN_OTHER_SESSION, 'task', 'start', target(w), '--on', THERE, '--json');

test('task start --on another machine, as the hook starts a /ledger:go of the child it picked there, finds the parent run\'s start under way and reserves nothing', async (t) => {
  const w = world(t);
  epicWithChild(w);
  recordThere(w);
  jsonOf(await reserve(w));
  const held = ledgerOf(w, 'c1').location.start;

  const started = jsonOf(await startThere(w));

  assert.deepEqual(started, { ok: true, status: 'starting', slug: 'c1', repo: w.key, host: host(w) });
  assert.deepEqual(ledgerOf(w, 'c1').location.start, held);
});

test('a parent run launches no child whose start the hook relayed to another machine first: task reserve is starting there, and dispatch pick gives no pick', async (t) => {
  const w = world(t);
  epicWithChild(w);
  recordThere(w);
  const relay = jsonOf(await startThere(w));
  assert.equal(relay.status, 'relay', JSON.stringify(relay));
  const held = ledgerOf(w, 'c1').location.start;

  const reserved = jsonOf(await reserve(w));
  const picked = await pick(w);

  assert.deepEqual(reserved, { ok: true, status: 'starting', host: THERE });
  assert.deepEqual([picked.pick, picked.reason], [null, `c1 has a start under way on ${THERE}, so no machine is picked for another start.`]);
  assert.deepEqual(ledgerOf(w, 'c1').location.start, held);
});

// ----------------------------------------------------------------------------------------- dispatch pick, case 1

test('dispatch pick gives no pick, with the reason, while a start of the task holds it', async (t) => {
  const w = world(t);
  epicWithChild(w);
  jsonOf(await reserve(w));

  const picked = await pick(w);

  assert.equal(picked.pick, null);
  assert.match(String(picked.reason), new RegExp(`c1 has a start under way on ${host(w)}`));
});

test('dispatch pick gives no pick while its parent notes a launch of the task within the hour, and picks once that note is older', async (t) => {
  const w = world(t);
  epicWithChild(w);
  ok(await run(w, {}, 'notes', 'note', '--task', 'epic', `launched c1 in thread ${CHILD_THREAD}@env-mini at ${NOW}`));

  const picked = await pick(w);
  assert.equal(picked.pick, null);
  assert.match(String(picked.reason), /c1 was launched in a thread of its own less than an hour ago/);

  w.clock.advance(61 * MINUTE);
  assert.doesNotMatch(String((await pick(w)).reason), /launched/);
});

test('dispatch pick gives no pick while a parent above the task\'s own parent notes its launch, as a run of that parent notes it there', async (t) => {
  const w = world(t);
  epicWithGroup(w);
  ok(await noteLaunch(w, 'epic'));

  const picked = await pick(w);

  assert.equal(picked.pick, null);
  assert.match(String(picked.reason), /c1 was launched in a thread of its own less than an hour ago/);
});

test('dispatch pick marks a no-pick for a start under way, or a launch its parent notes, as under way, with the task and parent a pick names', async (t) => {
  for (const holds of ['start', 'note'] as const) {
    const w = world(t);
    epicWithChild(w);
    if (holds === 'start') jsonOf(await reserve(w));
    else ok(await noteLaunch(w, 'epic'));

    const picked = await pick(w);

    const reason = holds === 'start' ? `c1 has a start under way on ${host(w)}, so no machine is picked for another start.` : 'c1 was launched in a thread of its own less than an hour ago, as its parent notes, and that thread has not claimed it yet, so no machine is picked for another start.';
    assert.deepEqual(picked, { ok: true, pick: null, reason, underWay: true, task: { slug: 'c1', main: w.app, key: w.key }, parent: `epic@${w.app}` }, holds);
  }
});

test('dispatch pick picks again once a start of the task has run out', async (t) => {
  const w = world(t);
  epicWithChild(w);
  jsonOf(await reserve(w));

  w.clock.advance(11 * MINUTE);

  assert.doesNotMatch(String((await pick(w)).reason), /under way/);
});

// ---------------------------------------------------------------------------------- the relayed go of the child

test('the relayed ledger go --from of the parent run that launched this thread arrives on its start: worktree, claim, start arrived', async (t) => {
  const w = world(t);
  epicWithChild(w);
  jsonOf(await reserve(w));
  jsonOf(await recordThread(w));

  const result = jsonOf(await run(w, IN_CHILD, 'go', target(w), '--from', FROM, '--json'));

  assert.deepEqual([result.status, result.worktree], ['in-place', worktreeOf(w.app, 'c1')]);
  const { location } = ledgerOf(w, 'c1');
  assert.equal(location.claim?.session, SESSION);
  assert.equal(location.startedBy, FROM);
  assert.deepEqual([location.start?.state, location.start?.thread, location.start?.id, result.start], ['arrived', CHILD_THREAD, location.start?.id, location.start?.id]);
});

test('the relayed ledger go --from arrives on its parent run\'s start that T3 gave no answer to, which names no thread yet', async (t) => {
  const w = world(t);
  epicWithChild(w);
  jsonOf(await reserve(w));

  const result = jsonOf(await run(w, IN_CHILD, 'go', target(w), '--from', FROM, '--json'));

  assert.equal(result.status, 'in-place');
  assert.deepEqual([ledgerOf(w, 'c1').location.start?.state, ledgerOf(w, 'c1').location.start?.thread], ['arrived', CHILD_THREAD]);
});

test('a ledger go of the child from any other thread, or --from another parent thread, finds its start under way and starts nothing', async (t) => {
  const w = world(t);
  epicWithChild(w);
  jsonOf(await reserve(w));
  jsonOf(await recordThread(w));

  for (const args of [[], ['--from', 'thread-x@env-x']]) {
    const result = jsonOf(await run(w, IN_CHILD, 'go', target(w), ...args, '--json'));
    assert.equal(result.status, 'starting', JSON.stringify(result));
  }
  const other = jsonOf(await run(w, { CLAUDE_CODE_SESSION_ID: 'session-x', T3CODE_THREAD_ID: 'thread-x' }, 'go', target(w), '--from', FROM, '--json'));
  assert.equal(other.status, 'starting', JSON.stringify(other));
  assert.equal(w.store.active.has(w.key, 'c1'), false);
});

/**
 * `ledger go c1@<key>` in this process, with `env`, a fake t3, a pull that `pulled` stands for and its store as `store`
 * wraps it; what it gave and what t3 did.
 */
function goChild(w: World, env: NodeJS.ProcessEnv, { from, pulled, store }: { from?: string; pulled?: () => void; store?: (opened: LedgerStore) => LedgerStore } = {}) {
  const t3 = fakeT3();
  const pulls: number[] = [];
  const pull = (ms: number): void => {
    pulls.push(ms);
    pulled?.();
  };
  const parsed = from === undefined ? undefined : { thread: from.split('@')[0] ?? '', environment: from.split('@')[1] ?? '' };
  const result = inside(w, { cwd: w.app, env, ...(store === undefined ? {} : { store }) }, (context) => goStart(context, 'c1', { main: w.app, key: w.key }, { ...(parsed === undefined ? {} : { from: parsed }), pull }, t3));
  return { result, t3, pulls };
}

test('a ledger go of the child in the parent run\'s own thread, with its --from or without, finds the start under way: no launch, no start here', async (t) => {
  const w = world(t);
  epicWithChild(w);
  jsonOf(await reserve(w));

  for (const from of [undefined, FROM]) {
    const { result, t3 } = goChild(w, IN_PARENT, { from });
    assert.equal('status' in result && result.status, 'starting', JSON.stringify(result));
    assert.deepEqual([t3.calls.started, t3.calls.sent, t3.calls.looked], [[], [], []]);
  }
  assert.equal(w.store.active.has(w.key, 'c1'), false);
  assert.equal(ledgerOf(w, 'c1').location.start?.state, 'launching');
});

test('a ledger go --from of a session with no T3 thread does not arrive on the parent run\'s start', async (t) => {
  const w = world(t);
  epicWithChild(w);
  jsonOf(await reserve(w));

  const { result } = goChild(w, { CLAUDE_CODE_SESSION_ID: SESSION }, { from: FROM });

  assert.equal('status' in result && result.status, 'starting', JSON.stringify(result));
  assert.equal(w.store.active.has(w.key, 'c1'), false);
});

test('the relayed ledger go --from pulls before it decides, so it arrives on a parent run\'s start that reaches this machine with the pull', (t) => {
  const w = world(t);
  epicWithChild(w);
  const parentStart = liveStart(w, { id: 'Run-1', state: 'launching', caller: PARENT_RUN, parent: { repoKey: w.key, slug: 'epic', thread: PARENT_THREAD, environment: PARENT_ENV } });

  const { result, pulls } = goChild(w, IN_CHILD, { from: FROM, pulled: () => seedStart(w, 'c1', parentStart) });

  assert.equal(pulls.length, 1);
  assert.deepEqual(['status' in result && result.status, 'start' in result && result.start], ['in-place', 'Run-1']);
  assert.deepEqual([ledgerOf(w, 'c1').location.start?.id, ledgerOf(w, 'c1').location.start?.state], ['Run-1', 'arrived']);
});

test('the relayed ledger go --from whose own start finds its parent run\'s start under way, as a sync brought it after the go matched, matches again and arrives on it', (t) => {
  const w = world(t);
  epicWithChild(w);
  const syncedLate = meanwhile(() => seedStart(w, 'c1', parentRunStart(w)));

  const { result, t3, pulls } = goChild(w, IN_CHILD, { from: FROM, store: syncedLate });

  assert.equal(pulls.length, 1);
  assert.deepEqual(['status' in result && result.status, 'start' in result && result.start], ['in-place', 'Run-1'], JSON.stringify(result));
  assert.deepEqual([t3.calls.started, t3.calls.sent], [[], []]);
  assert.deepEqual([ledgerOf(w, 'c1').location.start?.id, ledgerOf(w, 'c1').location.start?.state], ['Run-1', 'arrived']);
});

/**
 * `store`, on which `other` runs once, as another process would, just before c1's active record is written: an arrival
 * then has read the backlog ledger and made the worktree, and has yet to remove that ledger.
 */
const beforeActive = (other: () => void) => (store: LedgerStore): LedgerStore => {
  let ran = false;
  const create = (repo: string, slug: string, text: string): boolean => {
    if (!ran && slug === 'c1') {
      ran = true;
      other();
    }
    return store.active.create(repo, slug, text);
  };
  return { ...store, active: { ...store.active, create } };
};

/** The parent run's record of `thread` on its start of c1, as `ledger task reserve --thread` writes it in its own process. */
const recordsThread = (w: World, thread: string) => (): void => {
  const recorded = inside(w, { cwd: w.app, env: IN_PARENT }, (context) => recordOwnThread(context, { repo: w.key, slug: 'c1' }, PARENT_RUN, thread));
  assert.deepEqual(recorded, { kind: 'recorded' });
};

test('the relayed ledger go --from arrives though its parent run records the launched thread on the start while the go makes its worktree', (t) => {
  const w = world(t);
  epicWithChild(w);
  seedStart(w, 'c1', parentRunStart(w));

  const { result } = goChild(w, IN_CHILD, { from: FROM, store: beforeActive(recordsThread(w, CHILD_THREAD)) });

  assert.deepEqual(['status' in result && result.status, 'start' in result && result.start], ['in-place', 'Run-1'], JSON.stringify(result));
  assert.equal(w.store.backlog.read(w.key, 'c1'), undefined);
  const { location } = ledgerOf(w, 'c1');
  assert.equal(location.claim?.session, SESSION);
  assert.deepEqual([location.start?.id, location.start?.state, location.start?.thread], ['Run-1', 'arrived', CHILD_THREAD]);
});

test('the relayed ledger go --from starts nothing when, while it makes its worktree, the backlog ledger changes in more than the thread of its start: another thread recorded, or another line', (t) => {
  const changes = {
    'another thread': (w: World) => recordsThread(w, 'thread-other'),
    'another line': (w: World) => (): void => assert.ok(w.store.backlog.update(w.key, 'c1', (text) => text.replace('Goal of c1.', 'Another goal of c1.'))),
  };
  for (const [what, change] of Object.entries(changes)) {
    const w = world(t);
    epicWithChild(w);
    seedStart(w, 'c1', parentRunStart(w));

    assert.throws(() => goChild(w, IN_CHILD, { from: FROM, store: beforeActive(change(w)) }), /Another command changed the backlog ledger/, what);

    assert.equal(w.store.active.has(w.key, 'c1'), false, what);
    assert.equal(ledgerOf(w, 'c1').location.start?.id, 'Run-1', what);
  }
});
