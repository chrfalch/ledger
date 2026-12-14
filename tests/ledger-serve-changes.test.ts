import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { get } from 'node:http';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { activityLogFile, type ActivityEntry } from '../tools/ledger/activity-log.js';
import { buildBoards, type BoardRow, type RepoSources } from '../tools/ledger/board.js';
import {
  startServer,
  storePaths,
  type ChangeOptions,
  type CliKind,
  type CliRun,
  type CliRunner,
  type GhRunner,
  type LedgerServer,
  type PathWatcher,
  type PrChange,
  type PrState,
  type Schedule,
} from '../tools/ledger/serve.js';
import { home } from './ledger-core-fixtures.js';

const LIST_ARGS = ['list', '--archived', '--json', '--no-pr-check'];
const PULL_ARGS = ['store', 'pull', '--json'];

const settle = async (): Promise<void> => {
  for (let round = 0; round < 3; round += 1) await new Promise((resolve) => setImmediate(resolve));
};

async function until(check: () => boolean, what: string, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void; reject: (reason: unknown) => void };

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => {};
  let reject: (reason: unknown) => void = () => {};
  const promise = new Promise<T>((yes, no) => ((resolve = yes), (reject = no)));
  return { promise, resolve, reject };
}

/** A clock whose time moves only through `advance`, which runs each timer that falls due, in order. */
function fakeClock() {
  let now = 0;
  let next = 0;
  const timers = new Map<number, { at: number; callback: () => void }>();
  const schedule: Schedule = (callback, ms) => {
    const id = next++;
    timers.set(id, { at: now + ms, callback });
    return () => timers.delete(id);
  };
  const advance = async (ms: number): Promise<void> => {
    const end = now + ms;
    for (;;) {
      const [due] = [...timers].filter(([, timer]) => timer.at <= end).sort(([a, one], [b, two]) => one.at - two.at || a - b);
      if (due === undefined) break;
      const [id, timer] = due;
      timers.delete(id);
      now = timer.at;
      timer.callback();
      await settle();
    }
    now = end;
    await settle();
  };
  return { schedule, advance, pending: () => timers.size };
}

/** A watcher that reports changes only when the test calls `change`; a target named in `failing` cannot be watched. */
function fakeWatcher(failing: string[] = []) {
  const watched = new Map<string, { onChange: (file?: string) => void; onError: (error: Error) => void; closed: boolean; recursive: boolean }>();
  const watchPath: PathWatcher = (target, onChange, onError, recursive = true) => {
    if (failing.includes(target)) throw new Error(`ENOENT: no such file or directory, watch '${target}'`);
    const entry = { onChange, onError, closed: false, recursive };
    watched.set(target, entry);
    return { close: () => void (entry.closed = true) };
  };
  return { watchPath, watched, change: (target: string, file?: string) => watched.get(target)?.onChange(file) };
}

const listing = (tasks: unknown[]): CliRun => ({ code: 0, stdout: JSON.stringify({ ok: true, tasks, labelColours: {} }), stderr: '' });

/** A runner whose answer to each command the test can change, or hold back with `hold`, and that counts what runs at once. */
function scriptedRunner() {
  const calls: string[][] = [];
  const kinds: CliKind[] = [];
  const signals: AbortSignal[] = [];
  let running = 0;
  let mostAtOnce = 0;
  const state = {
    list: listing([]),
    pull: { code: 0, stdout: '{"ok":true,"changed":false}', stderr: '' } as CliRun,
    hold: undefined as Deferred<void> | undefined,
    /** The answer to a command that is neither list nor store pull, when not {"ok":true}. */
    answer: undefined as ((args: string[]) => CliRun | undefined) | undefined,
  };
  const run: CliRunner = async (args, signal, kind) => {
    calls.push(args);
    kinds.push(kind);
    signals.push(signal);
    running += 1;
    mostAtOnce = Math.max(mostAtOnce, running);
    try {
      const held = state.hold;
      if (held !== undefined) {
        await Promise.race([
          held.promise,
          new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })),
        ]);
      }
      return args[0] === 'list' ? state.list : args[0] === 'store' ? state.pull : (state.answer?.(args) ?? { code: 0, stdout: '{"ok":true}', stderr: '' });
    } finally {
      running -= 1;
    }
  };
  return { run, calls, kinds, signals, state, running: () => running, mostAtOnce: () => mostAtOnce, count: (args: string[]) => calls.filter((call) => call.join(' ') === args.join(' ')).length };
}

/** A gh that answers from `states`, by PR, and counts what runs at once; `holds` holds back the answer for one PR. */
function scriptedGh() {
  const asked: string[] = [];
  const requests: Parameters<GhRunner>[0][] = [];
  const states = new Map<string, PrState | Error>();
  const holds = new Map<string, Deferred<void>>();
  let running = 0;
  let mostAtOnce = 0;
  const state = { hold: undefined as Deferred<void> | undefined };
  const gh: GhRunner = async (request) => {
    const { pr } = request;
    asked.push(pr);
    requests.push(request);
    running += 1;
    mostAtOnce = Math.max(mostAtOnce, running);
    try {
      if (state.hold !== undefined) await state.hold.promise;
      await holds.get(pr)?.promise;
      const answer = states.get(pr) ?? new Error(`no PR ${pr}`);
      if (answer instanceof Error) throw answer;
      return answer;
    } finally {
      running -= 1;
    }
  };
  return { gh, asked, requests, states, holds, state, running: () => running, mostAtOnce: () => mostAtOnce };
}

type Harness = {
  server: LedgerServer;
  runner: ReturnType<typeof scriptedRunner>;
  github: ReturnType<typeof scriptedGh>;
  clock: ReturnType<typeof fakeClock>;
  watcher: ReturnType<typeof fakeWatcher>;
  printed: string[];
  changes: PrChange[];
};

async function harness(t: TestContext, setUp: (runner: ReturnType<typeof scriptedRunner>) => void = () => {}, options: Partial<ChangeOptions> & { failing?: string[]; thisHost?: string } = {}): Promise<Harness> {
  const runner = scriptedRunner();
  setUp(runner);
  const github = scriptedGh();
  const clock = fakeClock();
  const watcher = fakeWatcher(options.failing);
  const printed: string[] = [];
  const changes: PrChange[] = [];
  const server = await startServer({
    port: 0,
    lockPath: path.join(home(t), '.claude', 'ledger-server.lock'),
    run: runner.run,
    thisHost: options.thisHost,
    changes: {
      storePaths: ['/store'],
      print: (text) => printed.push(text),
      gh: github.gh,
      onPrChange: (change) => changes.push(change),
      schedule: clock.schedule,
      watchPath: watcher.watchPath,
      ...options,
    },
  });
  t.after(() => server.close());
  await settle();
  return { server, runner, github, clock, watcher, printed, changes };
}

/** A store pull too rare for any test to reach, so that only what the test does reads the list again. */
const NO_PULL: Partial<ChangeOptions> = { pullEveryMs: 24 * 60 * 60_000 };

type EventStream = { received: () => string; events: (name: string) => unknown[]; close: () => void };

function openEvents(server: LedgerServer): Promise<EventStream> {
  return new Promise((resolve, reject) => {
    const request = get(`${server.url}/events`, (response) => {
      let text = '';
      response.setEncoding('utf8').on('data', (chunk: string) => (text += chunk));
      response.on('error', () => {});
      const events = (name: string): unknown[] =>
        text
          .split('\n\n')
          // The last part is an event still arriving, or nothing.
          .slice(0, -1)
          .filter((block) => block.startsWith(`event: ${name}\n`))
          .map((block) => JSON.parse(block.slice(block.indexOf('data: ') + 'data: '.length)) as unknown);
      resolve({ received: () => text, events, close: () => request.destroy() });
    });
    request.on('error', reject);
  });
}

async function helloOf(server: LedgerServer): Promise<Record<string, unknown>> {
  const stream = await openEvents(server);
  try {
    await until(() => stream.events('hello').length === 1, 'hello');
    return stream.events('hello')[0] as Record<string, unknown>;
  } finally {
    stream.close();
  }
}

const task = (slug: string, more: Record<string, unknown> = {}) => ({ slug, repo: 'github.com/me/app', status: 'active', place: 'active', main: '/repos/app', ...more });

test('a stream opened before the first load gets hello with version 1 and its tasks once it is loaded; an equal list sends nothing; a changed one sends snapshot with version 2', async (t) => {
  const first = deferred<void>();
  const { server, runner, clock, watcher } = await harness(t, (runner) => {
    runner.state.list = listing([task('fix-login', { stage: 'build', labels: ['ios'] })]);
    runner.state.hold = first;
  });
  const stream = await openEvents(server);
  t.after(() => stream.close());
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(stream.received(), '', 'no hello before the first load');

  runner.state.hold = undefined;
  first.resolve();
  await until(() => stream.events('hello').length === 1, 'hello');
  assert.deepEqual(stream.events('hello')[0], { pid: process.pid, startedAt: (stream.events('hello')[0] as { startedAt: unknown }).startedAt, version: 1, tasks: [task('fix-login', { stage: 'build', labels: ['ios'] })] });
  assert.equal(stream.events('snapshot').length, 0, 'hello already carries the first list');
  assert.equal((await helloOf(server)).version, 1);

  runner.state.list = { code: 0, stdout: JSON.stringify({ labelColours: {}, tasks: [{ labels: ['ios'], stage: 'build', ...task('fix-login') }], ok: true }), stderr: '' };
  watcher.change('/store', 'active/app/fix-login.md');
  await clock.advance(500);
  assert.equal(runner.count(LIST_ARGS), 2, 'the change was read');

  runner.state.list = listing([task('fix-login', { stage: 'review', labels: ['ios'] })]);
  watcher.change('/store', 'active/app/fix-login.md');
  await clock.advance(500);
  assert.equal(runner.count(LIST_ARGS), 3);
  await until(() => stream.events('snapshot').length === 1, 'the second version');
  assert.deepEqual(stream.events('snapshot')[0], { version: 2, tasks: [task('fix-login', { stage: 'review', labels: ['ios'] })] });
  assert.equal((await helloOf(server)).version, 2);
});

test('hello carries the task list the server holds, the same tasks GET /tasks gives', async (t) => {
  const tasks = [task('fix-login', { stage: 'build', labels: ['ios'] }), task('epic', { kind: 'parent', children: ['fix-login'] })];
  const { server } = await harness(t, (runner) => (runner.state.list = listing(tasks)));
  const hello = await helloOf(server);
  const listed = (await (await fetch(`${server.url}/tasks`)).json()) as { tasks: unknown };
  assert.equal(hello.version, 1);
  assert.deepEqual(hello.tasks, tasks);
  assert.deepEqual(hello.tasks, listed.tasks);
});

test('a stream that opens while the list cannot be read gets hello with version 0 and no tasks, then the first snapshot', async (t) => {
  const { server, runner, clock, watcher } = await harness(t, (runner) => (runner.state.list = { code: 1, stdout: JSON.stringify({ ok: false, error: 'The store is locked.' }), stderr: '' }));
  const stream = await openEvents(server);
  t.after(() => stream.close());
  await until(() => stream.events('hello').length === 1, 'hello');
  const hello = stream.events('hello')[0] as Record<string, unknown>;
  assert.equal(hello.version, 0);
  assert.equal('tasks' in hello, false);

  runner.state.list = listing([task('fix-login')]);
  watcher.change('/store', 'active/app/fix-login.json');
  await clock.advance(500);
  await until(() => stream.events('snapshot').length === 1, 'the first snapshot');
  assert.deepEqual(stream.events('snapshot')[0], { version: 1, tasks: [task('fix-login')] });
});

test('a failed refresh is printed and keeps the snapshot', async (t) => {
  const { server, runner, clock, watcher, printed } = await harness(t, (runner) => (runner.state.list = listing([task('fix-login')])));
  assert.equal((await helloOf(server)).version, 1);

  runner.state.list = { code: 1, stdout: JSON.stringify({ ok: false, error: 'The store is locked.' }), stderr: '' };
  watcher.change('/store', 'active/app/fix-login.md');
  await clock.advance(500);
  runner.state.list = { code: 0, stdout: 'not json', stderr: '' };
  watcher.change('/store', 'active/app/fix-login.md');
  await clock.advance(500);

  assert.equal(printed.length, 2, printed.join('\n'));
  assert.match(printed[0] ?? '', /The store is locked\./);
  assert.equal((await helloOf(server)).version, 1);
});

test('watch events within the debounce give one refresh, and changes inside .git give none', async (t) => {
  const { runner, clock, watcher } = await harness(t);
  assert.equal(runner.count(LIST_ARGS), 1, 'the first load');
  assert.equal(watcher.watched.has('/store'), true);

  for (const file of ['active/app/a.md', 'active/app/b.md', undefined, 'labels/ios.json', 'active/app/c.md']) {
    watcher.change('/store', file);
    await clock.advance(100);
  }
  assert.equal(runner.count(LIST_ARGS), 1, 'still within the debounce');
  await clock.advance(500);
  assert.equal(runner.count(LIST_ARGS), 2, 'one refresh for the burst');

  watcher.change('/store', '.git/objects/ab/cdef');
  watcher.change('/store', path.join('.git', 'index'));
  await clock.advance(1_000);
  assert.equal(runner.count(LIST_ARGS), 2, 'no refresh for .git');
});

test('refresh requests while a refresh runs give one more run, not one each', async (t) => {
  const { runner, clock, watcher } = await harness(t);
  const held = deferred<void>();
  runner.state.hold = held;
  watcher.change('/store', 'active/app/a.md');
  await clock.advance(500);
  assert.equal(runner.count(LIST_ARGS), 2);

  for (let request = 0; request < 3; request += 1) {
    watcher.change('/store', 'active/app/a.md');
    await clock.advance(500);
  }
  assert.equal(runner.count(LIST_ARGS), 2, 'no refresh runs beside another');
  runner.state.hold = undefined;
  held.resolve();
  await settle();
  await clock.advance(1_000);
  assert.equal(runner.count(LIST_ARGS), 3, 'one run again for the three requests');
});

test('a store path that cannot be watched is printed, and the others are still watched', async (t) => {
  const { watcher, printed } = await harness(t, undefined, { storePaths: ['/missing', '/store'], failing: ['/missing'] });
  assert.equal(watcher.watched.has('/store'), true);
  assert.equal(printed.length, 1);
  assert.match(printed[0] ?? '', /\/missing/);
  assert.match(printed[0] ?? '', /ENOENT/);
});

test('a watcher that fails later is printed and closed', async (t) => {
  const { watcher, printed } = await harness(t);
  watcher.watched.get('/store')?.onError(new Error('EMFILE: too many open files'));
  assert.equal(watcher.watched.get('/store')?.closed, true);
  assert.match(printed.join('\n'), /\/store[\s\S]*EMFILE/);
});

test('every minute the server runs store pull and then reads the list again', async (t) => {
  const { runner, clock } = await harness(t);
  runner.calls.length = 0;
  await clock.advance(59_999);
  assert.deepEqual(runner.calls, []);
  await clock.advance(1);
  assert.deepEqual(runner.calls, [PULL_ARGS, LIST_ARGS]);
  await clock.advance(60_000);
  assert.deepEqual(runner.calls, [PULL_ARGS, LIST_ARGS, PULL_ARGS, LIST_ARGS]);
});

test('a failing pull is printed, and the next tick pulls again', async (t) => {
  const { runner, clock, printed } = await harness(t, (runner) => {
    runner.state.pull = { code: 1, stdout: JSON.stringify({ ok: false, error: 'Could not reach github.com.' }), stderr: '' };
  });
  await clock.advance(60_000);
  assert.equal(printed.length, 1);
  assert.match(printed[0] ?? '', /store pull/);
  assert.match(printed[0] ?? '', /Could not reach github\.com\./);

  runner.state.pull = { code: 0, stdout: '', stderr: '' };
  await clock.advance(60_000);
  assert.equal(runner.count(PULL_ARGS), 2);
  assert.equal(printed.length, 1, 'the second pull succeeded');
});

test('a pull that cannot be started is printed and does not stop the next tick', async (t) => {
  let pulls = 0;
  const printed: string[] = [];
  const clock = fakeClock();
  const server = await startServer({
    port: 0,
    lockPath: path.join(home(t), '.claude', 'ledger-server.lock'),
    run: async (args) => {
      if (args[0] !== 'store') return listing([]);
      pulls += 1;
      throw new Error('spawn ENOENT');
    },
    changes: { storePaths: [], print: (text) => printed.push(text), gh: async () => ({ state: 'OPEN', mergedAt: null }), schedule: clock.schedule, watchPath: fakeWatcher().watchPath },
  });
  t.after(() => server.close());
  await clock.advance(120_000);
  assert.equal(pulls, 2);
  assert.equal(printed.filter((line) => /ENOENT/.test(line)).length, 2);
});

test('a tick that finds the last pull still running skips', async (t) => {
  const { runner, clock } = await harness(t);
  const held = deferred<void>();
  runner.state.hold = held;
  await clock.advance(60_000);
  await clock.advance(60_000);
  await clock.advance(60_000);
  assert.equal(runner.count(PULL_ARGS), 1, 'one pull while it runs');
  runner.state.hold = undefined;
  held.resolve();
  await settle();
  await clock.advance(60_000);
  assert.equal(runner.count(PULL_ARGS), 2);
});

const URL_OPEN = 'https://github.com/me/app/pull/7';

test('PR states: the first answer sends nothing, a change sends pr with the previous state, calls onPrChange and reads the list again', async (t) => {
  const tasks = [
    task('active-one', { pr: URL_OPEN }),
    task('no-pr'),
    task('done-one', { status: 'done', pr: 'https://github.com/me/app/pull/8' }),
    task('retired-one', { status: 'retired', place: 'archive', archived: '2026-11-30', pr: 'https://github.com/me/app/pull/9' }),
  ];
  const { server, runner, github, clock, changes } = await harness(t, (runner) => (runner.state.list = listing(tasks)), NO_PULL);
  github.states.set(URL_OPEN, { state: 'OPEN', mergedAt: null });
  const stream = await openEvents(server);
  t.after(() => stream.close());

  await clock.advance(179_999);
  assert.deepEqual(github.asked, []);
  await clock.advance(1);
  assert.deepEqual(github.asked, [URL_OPEN], 'only the task with a PR that is not done or retired');
  const lists = runner.count(LIST_ARGS);

  await clock.advance(180_000);
  assert.deepEqual(github.asked, [URL_OPEN, URL_OPEN]);
  assert.deepEqual(changes, [], 'the same state twice is no change');
  assert.equal(runner.count(LIST_ARGS), lists, 'and reads no list');

  github.states.set(URL_OPEN, { state: 'MERGED', mergedAt: '2026-12-02T10:00:00Z' });
  await clock.advance(180_000);
  const change = { repo: 'github.com/me/app', slug: 'active-one', url: URL_OPEN, state: 'MERGED', previous: 'OPEN' };
  assert.equal(changes.length, 1);
  assert.deepEqual(changes[0], { ...change, mergedAt: '2026-12-02T10:00:00Z' });
  await until(() => stream.events('pr').length === 1, 'the pr event');
  assert.deepEqual(stream.events('pr')[0], { ...change, mergedAt: '2026-12-02T10:00:00Z' });
  assert.equal(runner.count(LIST_ARGS), lists + 1, 'the change reads the list again: no pull runs, and an active task gets no write');
});

test('PR states: at most two gh calls run at once, and one that fails is printed without stopping the others', async (t) => {
  const urls = Array.from({ length: 5 }, (_, n) => `https://github.com/me/app/pull/${n + 1}`);
  const { github, clock, printed } = await harness(t, (runner) => (runner.state.list = listing(urls.map((pr, n) => task(`task-${n}`, { status: 'waiting', pr })))));
  for (const pr of urls) github.states.set(pr, { state: 'OPEN', mergedAt: null });
  github.states.set(urls[1] ?? '', new Error('HTTP 502'));
  const held = deferred<void>();
  github.state.hold = held;

  await clock.advance(180_000);
  assert.equal(github.running(), 2);
  await clock.advance(180_000);
  assert.equal(github.asked.length, 2, 'the next poll waits for this one');
  github.state.hold = undefined;
  held.resolve();
  await settle();
  assert.equal(github.asked.length, 5);
  assert.equal(github.mostAtOnce(), 2);
  assert.equal(printed.length, 1);
  assert.match(printed[0] ?? '', /task-1[\s\S]*HTTP 502|HTTP 502[\s\S]*task-1/);
});

const MERGED: PrState = { state: 'MERGED', mergedAt: '2026-12-02T10:00:00Z' };
const writesOf = (runner: ReturnType<typeof scriptedRunner>): string[][] => runner.calls.filter(([command]) => command === 'notes' || command === 'task');
const stagePass = (slug: string): string[] => ['notes', 'stage', 'pr', 'pass', `--task=${slug}@/repos/app`, '--json'];
const markDone = (slug: string): string[] => ['task', 'done', '--json', '--', `${slug}@/repos/app`];

test('merged PRs: a PR that turns MERGED at stage pr passes the stage, then marks the task done, and sends and prints each write', async (t) => {
  const { server, runner, github, clock, printed, changes } = await harness(t, (runner) => (runner.state.list = listing([task('merged-one', { status: 'waiting', stage: 'pr', pr: URL_OPEN })])));
  github.states.set(URL_OPEN, { state: 'OPEN', mergedAt: null });
  const stream = await openEvents(server);
  t.after(() => stream.close());
  await clock.advance(180_000);
  assert.deepEqual(writesOf(runner), [], 'nothing is written for an open PR');

  github.states.set(URL_OPEN, MERGED);
  const lists = runner.count(LIST_ARGS);
  await clock.advance(180_000);
  assert.deepEqual(writesOf(runner), [stagePass('merged-one'), markDone('merged-one')]);
  assert.equal(changes.length, 1, 'onPrChange still sees the change');
  await until(() => stream.events('write').length === 2, 'two write events');
  assert.deepEqual(stream.events('write'), [
    { repo: 'github.com/me/app', slug: 'merged-one', command: stagePass('merged-one'), ok: true },
    { repo: 'github.com/me/app', slug: 'merged-one', command: markDone('merged-one'), ok: true },
  ]);
  assert.equal(stream.events('pr').length, 1, 'the pr event is still sent');
  assert.equal(printed.length, 2, printed.join('\n'));
  assert.match(printed[0] ?? '', /merged-one[\s\S]*notes stage pr pass[\s\S]*ok/);
  assert.match(printed[1] ?? '', /merged-one[\s\S]*task done[\s\S]*ok/);
  assert.ok(runner.count(LIST_ARGS) > lists, 'the list is read again after the writes');

  await clock.advance(180_000);
  assert.equal(writesOf(runner).length, 2, 'a task the list still shows as not done is written once per run');
});

test('merged PRs: a PR already MERGED at the first poll marks the task done, and passes the stage only at stage pr', async (t) => {
  const tasks = [
    task('at-pr', { status: 'waiting', stage: 'pr', pr: 'https://github.com/me/app/pull/1' }),
    task('at-merge', { status: 'waiting', stage: 'merge', pr: 'https://github.com/me/app/pull/2' }),
    task('no-stage', { status: 'waiting', pr: 'https://github.com/me/app/pull/3' }),
  ];
  const { runner, github, clock, changes } = await harness(t, (runner) => (runner.state.list = listing(tasks)));
  for (const n of [1, 2, 3]) github.states.set(`https://github.com/me/app/pull/${n}`, MERGED);
  await clock.advance(180_000);
  const writes = writesOf(runner).map((args) => args.join(' '));
  assert.equal(writes.length, 4, writes.join('\n'));
  assert.ok(writes.indexOf(stagePass('at-pr').join(' ')) < writes.indexOf(markDone('at-pr').join(' ')) && writes.includes(stagePass('at-pr').join(' ')), 'the stage first');
  assert.ok(writes.includes(markDone('at-merge').join(' ')));
  assert.ok(writes.includes(markDone('no-stage').join(' ')));
  assert.deepEqual(changes, [], 'a first answer is no change');
});

test('merged PRs: nothing is written for an OPEN or CLOSED PR, also when it changes between them', async (t) => {
  const { runner, github, clock, changes } = await harness(t, (runner) =>
    (runner.state.list = listing([task('open-one', { status: 'waiting', stage: 'pr', pr: URL_OPEN }), task('closed-one', { status: 'waiting', stage: 'pr', pr: 'https://github.com/me/app/pull/8' })])),
  );
  github.states.set(URL_OPEN, { state: 'OPEN', mergedAt: null });
  github.states.set('https://github.com/me/app/pull/8', { state: 'CLOSED', mergedAt: null });
  await clock.advance(180_000);
  github.states.set(URL_OPEN, { state: 'CLOSED', mergedAt: null });
  github.states.set('https://github.com/me/app/pull/8', { state: 'OPEN', mergedAt: null });
  await clock.advance(180_000);
  assert.equal(changes.length, 2);
  assert.deepEqual(writesOf(runner), []);
});

test('merged PRs: a failed write is printed and sent with ok false, the done write still runs, and both are tried again until done goes through', async (t) => {
  const notAtPr: CliRun = { code: 1, stdout: JSON.stringify({ ok: false, error: 'stuck is at the merge stage, not pr.' }), stderr: '' };
  const { server, runner, github, clock, printed } = await harness(t, (runner) => {
    runner.state.list = listing([task('stuck', { status: 'waiting', stage: 'pr', pr: URL_OPEN })]);
    runner.state.answer = (args) => (args[0] === 'notes' ? notAtPr : { code: 1, stdout: '', stderr: 'The store is locked.\n' });
  });
  github.states.set(URL_OPEN, MERGED);
  const stream = await openEvents(server);
  t.after(() => stream.close());
  await clock.advance(180_000);

  assert.deepEqual(writesOf(runner), [stagePass('stuck'), markDone('stuck')]);
  await until(() => stream.events('write').length === 2, 'two write events');
  const [stage, done] = stream.events('write') as { command: string[]; ok: boolean; error?: string }[];
  assert.deepEqual({ ...stage, error: undefined }, { repo: 'github.com/me/app', slug: 'stuck', command: stagePass('stuck'), ok: false, error: undefined });
  assert.match(stage?.error ?? '', /stuck is at the merge stage, not pr\./);
  assert.equal(done?.ok, false);
  assert.match(done?.error ?? '', /The store is locked\./);
  assert.equal(printed.length, 2, printed.join('\n'));
  assert.match(printed[0] ?? '', /stuck[\s\S]*notes stage pr pass[\s\S]*merge stage/);
  assert.match(printed[1] ?? '', /stuck[\s\S]*task done[\s\S]*store is locked/);

  runner.state.answer = (args) => (args[0] === 'notes' ? notAtPr : undefined);
  await clock.advance(180_000);
  assert.deepEqual(writesOf(runner).slice(2), [stagePass('stuck'), markDone('stuck')], 'the next poll tries both, as the list still shows the task at pr');
  await clock.advance(360_000);
  assert.equal(writesOf(runner).length, 4, 'done went through, so nothing is tried again, though the stage write failed');
});

test('merged PRs: a done write that failed is tried again on the next poll, and not again once it went through', async (t) => {
  const { runner, github, clock, printed } = await harness(t, (runner) => {
    runner.state.list = listing([task('flaky', { status: 'waiting', stage: 'finished', pr: URL_OPEN })]);
    runner.state.answer = () => ({ code: 1, stdout: JSON.stringify({ ok: false, error: 'The store is locked.' }), stderr: '' });
  });
  github.states.set(URL_OPEN, MERGED);
  await clock.advance(180_000);
  assert.deepEqual(writesOf(runner), [markDone('flaky')]);

  runner.state.answer = undefined;
  await clock.advance(180_000);
  assert.deepEqual(writesOf(runner), [markDone('flaky'), markDone('flaky')], 'the next poll tries done again');
  await clock.advance(360_000);
  assert.equal(writesOf(runner).length, 2, 'once done went through, it is not tried again');
  assert.equal(printed.length, 2, printed.join('\n'));
  assert.match(printed[0] ?? '', /flaky[\s\S]*task done[\s\S]*failed[\s\S]*The store is locked\./);
  assert.match(printed[1] ?? '', /flaky[\s\S]*task done[\s\S]*ok$/);
});

test('merged PRs: after a stage write that went through and a done write that failed, the next poll tries only done again', async (t) => {
  const { runner, github, clock } = await harness(t, (runner) => {
    runner.state.list = listing([task('half', { status: 'waiting', stage: 'pr', pr: URL_OPEN })]);
    runner.state.answer = (args) => {
      if (args[0] !== 'notes') return { code: 1, stdout: JSON.stringify({ ok: false, error: 'The store is locked.' }), stderr: '' };
      runner.state.list = listing([task('half', { status: 'waiting', stage: 'finished', pr: URL_OPEN })]);
      return undefined;
    };
  });
  github.states.set(URL_OPEN, MERGED);
  await clock.advance(180_000);
  assert.deepEqual(writesOf(runner), [stagePass('half'), markDone('half')]);

  runner.state.answer = undefined;
  await clock.advance(180_000);
  assert.deepEqual(writesOf(runner).slice(2), [markDone('half')], 'the list shows the stage passed, so only done is tried again');
  await clock.advance(360_000);
  assert.equal(writesOf(runner).length, 3, 'once done went through, nothing is tried again');
});

test('merged PRs: a write that cannot be started is printed and sent with ok false', async (t) => {
  const printed: string[] = [];
  const clock = fakeClock();
  const server = await startServer({
    port: 0,
    lockPath: path.join(home(t), '.claude', 'ledger-server.lock'),
    run: async (args) => {
      if (args[0] === 'list') return listing([task('a', { status: 'waiting', stage: 'review', pr: URL_OPEN })]);
      throw new Error('spawn ENOENT');
    },
    changes: { storePaths: [], print: (text) => printed.push(text), gh: async () => MERGED, schedule: clock.schedule, watchPath: fakeWatcher().watchPath },
  });
  t.after(() => server.close());
  const stream = await openEvents(server);
  t.after(() => stream.close());
  await clock.advance(180_000);
  await until(() => stream.events('write').length === 1, 'the write event');
  assert.equal((stream.events('write')[0] as { ok: boolean }).ok, false);
  assert.match((stream.events('write')[0] as { error: string }).error, /ENOENT/);
  assert.equal(printed.filter((line) => /task done[\s\S]*ENOENT/.test(line)).length, 1, printed.join('\n'));
});

test('merged PRs: a task whose checkout the list does not give is printed once and not written', async (t) => {
  const { runner, github, clock, printed } = await harness(t, (runner) => (runner.state.list = listing([{ ...task('far', { status: 'waiting', pr: URL_OPEN }), main: undefined }])));
  github.states.set(URL_OPEN, MERGED);
  await clock.advance(360_000);
  assert.deepEqual(writesOf(runner), []);
  assert.equal(printed.length, 1, printed.join('\n'));
  assert.match(printed[0] ?? '', /far/);
});

test('merged PRs: a task with no checkout is tried again on each poll but printed once, and is written once the list gives its checkout', async (t) => {
  const { runner, github, clock, watcher, printed } = await harness(t, (runner) => (runner.state.list = listing([{ ...task('far', { status: 'waiting', stage: 'pr', pr: URL_OPEN }), main: undefined }])));
  github.states.set(URL_OPEN, MERGED);
  await clock.advance(540_000);
  assert.deepEqual(writesOf(runner), []);
  assert.equal(printed.length, 1, printed.join('\n'));

  runner.state.list = listing([task('far', { status: 'waiting', stage: 'pr', pr: URL_OPEN })]);
  watcher.change('/store', 'active/app/far.json');
  await clock.advance(180_000);
  assert.deepEqual(writesOf(runner), [stagePass('far'), markDone('far')]);
  await clock.advance(180_000);
  assert.equal(writesOf(runner).length, 2, 'written once per run');
});

test('merged PRs: a task that is not waiting is not written, and is written once it waits', async (t) => {
  const { runner, github, clock, watcher, printed } = await harness(t, (runner) => (runner.state.list = listing([task('early', { status: 'active', stage: 'pr', pr: URL_OPEN })])));
  github.states.set(URL_OPEN, MERGED);
  await clock.advance(360_000);
  assert.deepEqual(writesOf(runner), [], 'an active task is not marked done');
  assert.deepEqual(printed, []);

  runner.state.list = listing([task('early', { status: 'waiting', stage: 'pr', pr: URL_OPEN })]);
  watcher.change('/store', 'active/app/early.json');
  await clock.advance(180_000);
  assert.deepEqual(writesOf(runner), [stagePass('early'), markDone('early')]);
  await clock.advance(180_000);
  assert.equal(writesOf(runner).length, 2, 'written once per run');
});

test('PR states: a task elsewhere, whose worktree is not on this machine, gets no write', async (t) => {
  const near = 'https://github.com/me/app/pull/8';
  const { runner, github, clock } = await harness(t, (runner) =>
    (runner.state.list = listing([task('far', { status: 'waiting', stage: 'pr', pr: URL_OPEN, elsewhere: true }), task('near', { status: 'waiting', stage: 'pr', pr: near })])),
  );
  github.states.set(URL_OPEN, MERGED);
  github.states.set(near, { state: 'OPEN', mergedAt: null });
  await clock.advance(360_000);
  assert.deepEqual(writesOf(runner), []);
});

test('merged PRs: a waiting task elsewhere whose PR turns MERGED sends pr, but no write runs, is sent or is printed', async (t) => {
  const { server, runner, github, clock, printed, changes } = await harness(
    t,
    (runner) => (runner.state.list = listing([task('far', { status: 'waiting', stage: 'pr', pr: URL_OPEN, elsewhere: true })])),
    NO_PULL,
  );
  github.states.set(URL_OPEN, { state: 'OPEN', mergedAt: null });
  const stream = await openEvents(server);
  t.after(() => stream.close());
  await clock.advance(180_000);
  github.states.set(URL_OPEN, MERGED);
  await clock.advance(360_000);
  assert.ok(github.asked.includes(URL_OPEN), 'its PR is asked about');
  assert.equal(changes.length, 1, 'the change is seen');
  await until(() => stream.events('pr').length === 1, 'the pr event');
  assert.deepEqual(writesOf(runner), []);
  assert.deepEqual(stream.events('write'), []);
  assert.deepEqual(printed, []);
});

test('the list is read as a read, and the writes for a merged PR and for a label edit run as writes', async (t) => {
  const { server, runner, github, clock } = await harness(
    t,
    (runner) => {
      runner.state.list = listing([task('merged-one', { status: 'waiting', stage: 'pr', pr: URL_OPEN })]);
      runner.state.answer = (args) => (args[0] === 'show' ? { code: 0, stdout: JSON.stringify({ ok: true, repo: 'github.com/me/app' }), stderr: '' } : undefined);
    },
    NO_PULL,
  );
  github.states.set(URL_OPEN, MERGED);
  await clock.advance(180_000);
  const labelled = await fetch(`${server.url}/tasks/${encodeURIComponent('github.com/me/app')}/merged-one/labels`, {
    method: 'POST',
    headers: { 'X-Ledger-Request': '1', 'Content-Type': 'application/json' },
    body: JSON.stringify({ add: ['ios'] }),
  });
  assert.equal(labelled.status, 200, await labelled.text());
  assert.deepEqual(
    runner.calls.map((args, n) => ({ kind: runner.kinds[n], args })),
    [
      { kind: 'read', args: LIST_ARGS },
      { kind: 'write', args: stagePass('merged-one') },
      { kind: 'write', args: markDone('merged-one') },
      { kind: 'read', args: LIST_ARGS },
      { kind: 'read', args: ['show', '--repo=github.com/me/app', '--no-pr-check', '--json', '--', 'merged-one'] },
      { kind: 'read', args: LIST_ARGS },
      { kind: 'write', args: ['notes', 'label', 'add', '--task=merged-one@/repos/app', '--json', '--', 'ios'] },
    ],
  );
});

test('PR states: a task that leaves the polled tasks is forgotten, so it counts as new when it comes back', async (t) => {
  const polled = listing([task('back', { status: 'waiting', stage: 'pr', pr: URL_OPEN })]);
  const { runner, github, clock, watcher, changes } = await harness(t, (runner) => (runner.state.list = polled));
  github.states.set(URL_OPEN, { state: 'OPEN', mergedAt: null });
  await clock.advance(180_000);

  runner.state.list = listing([task('back', { status: 'waiting', stage: 'pr' })]);
  watcher.change('/store', 'active/app/back.md');
  await clock.advance(180_000);
  runner.state.list = polled;
  watcher.change('/store', 'active/app/back.md');
  github.states.set(URL_OPEN, MERGED);
  await clock.advance(180_000);
  assert.deepEqual(changes, [], 'no change from a state the server forgot');
  assert.equal(writesOf(runner).length, 2, 'written as a first answer');

  runner.state.list = listing([task('back', { status: 'done', stage: 'finished', pr: URL_OPEN })]);
  watcher.change('/store', 'active/app/back.md');
  await clock.advance(180_000);
  runner.state.list = polled;
  watcher.change('/store', 'active/app/back.md');
  await clock.advance(180_000);
  assert.equal(writesOf(runner).length, 4, 'the once-per-run mark went with the task');
});

test('merged PRs: after close no write starts and nothing is printed', async (t) => {
  const { server, runner, github, clock, printed } = await harness(t, (runner) => (runner.state.list = listing([task('late', { status: 'waiting', stage: 'pr', pr: URL_OPEN })])));
  github.states.set(URL_OPEN, MERGED);
  const answer = deferred<void>();
  github.state.hold = answer;
  await clock.advance(180_000);
  assert.equal(github.running(), 1);
  await server.close();
  github.state.hold = undefined;
  answer.resolve();
  await settle();
  assert.deepEqual(writesOf(runner), []);
  assert.deepEqual(printed, []);
});

test('merged PRs: close between the two writes stops the second, and the first is not printed as failed', async (t) => {
  const { server, runner, github, clock, printed } = await harness(t, (runner) => (runner.state.list = listing([task('late', { status: 'waiting', stage: 'pr', pr: URL_OPEN })])));
  github.states.set(URL_OPEN, MERGED);
  runner.state.hold = deferred<void>();
  await clock.advance(180_000);
  assert.deepEqual(writesOf(runner), [stagePass('late')]);
  await server.close();
  await settle();
  assert.deepEqual(writesOf(runner), [stagePass('late')]);
  assert.deepEqual(printed, []);
});

test('at most four CLI commands run at once; the rest wait in order', async (t) => {
  const runner = scriptedRunner();
  const held = deferred<void>();
  runner.state.hold = held;
  const server = await startServer({ port: 0, lockPath: path.join(home(t), '.claude', 'ledger-server.lock'), run: runner.run });
  t.after(() => server.close());
  const slugs = ['a', 'b', 'c', 'd', 'e', 'f'];
  const responses = slugs.map((slug) => fetch(`${server.url}/trees/${slug}`));
  await until(() => runner.calls.length === 4, 'four commands');
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(runner.calls.length, 4, 'the fifth waits');
  runner.state.hold = undefined;
  held.resolve();
  assert.deepEqual((await Promise.all(responses)).map(({ status }) => status), [200, 200, 200, 200, 200, 200]);
  assert.equal(runner.mostAtOnce(), 4);
  assert.deepEqual(runner.calls.slice(4).map((args) => args.at(-1)), ['e', 'f'], 'in the order they came');
});

test('close stops running commands through their signal, refuses the waiting ones, and returns at once', async (t) => {
  const runner = scriptedRunner();
  runner.state.hold = deferred<void>();
  const server = await startServer({ port: 0, lockPath: path.join(home(t), '.claude', 'ledger-server.lock'), run: runner.run });
  t.after(() => server.close());
  const responses = ['a', 'b', 'c', 'd', 'e', 'f'].map((slug) => fetch(`${server.url}/trees/${slug}`).catch(() => undefined));
  await until(() => runner.calls.length === 4, 'four commands');

  const started = Date.now();
  await server.close();
  assert.ok(Date.now() - started < 1_000, `close took ${Date.now() - started} ms`);
  assert.equal(runner.signals.every((signal) => signal.aborted), true, 'every running command was told to stop');
  await settle();
  assert.equal(runner.running(), 0);
  assert.equal(runner.calls.length, 4, 'no waiting command started');
  await Promise.all(responses);
});

test('after close no timer or watcher is left, and time running on starts nothing', async (t) => {
  const { server, runner, github, clock, watcher } = await harness(t, (runner) => (runner.state.list = listing([task('a', { status: 'waiting', pr: URL_OPEN })])));
  github.states.set(URL_OPEN, { state: 'OPEN', mergedAt: null });
  watcher.change('/store', 'active/app/a.md');
  assert.ok(clock.pending() > 0);
  await server.close();
  assert.equal(clock.pending(), 0);
  assert.equal(watcher.watched.get('/store')?.closed, true);
  const calls = runner.calls.length;
  await clock.advance(600_000);
  assert.equal(runner.calls.length, calls);
  assert.deepEqual(github.asked, []);
});

test('with real timers, close leaves no timer behind', async (t) => {
  const timeouts = (): number => process.getActiveResourcesInfo().filter((kind) => kind === 'Timeout').length;
  const before = timeouts();
  const server = await startServer({
    port: 0,
    lockPath: path.join(home(t), '.claude', 'ledger-server.lock'),
    run: async () => listing([]),
    changes: { storePaths: [], print: () => {}, gh: async () => ({ state: 'OPEN', mergedAt: null }), pullEveryMs: 5, prEveryMs: 5, debounceMs: 5 },
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  await server.close();
  assert.equal(timeouts(), before);
});

test('the store paths are those of the storage the settings name', (t) => {
  const h = home(t);
  const claude = path.join(h, '.claude');
  assert.deepEqual(storePaths(h), ['ledger-backlog', 'ledger-active', 'ledger-archive', 'ledger-labels'].map((name) => path.join(claude, name)));
  mkdirSync(claude, { recursive: true });
  writeFileSync(path.join(claude, 'ledger-settings.json'), JSON.stringify({ storage: 'git' }));
  assert.deepEqual(storePaths(h), [path.join(claude, 'ledger-data')]);
  writeFileSync(path.join(claude, 'ledger-settings.json'), JSON.stringify({ storage: 'sqlite' }));
  assert.deepEqual(storePaths(h), [path.join(claude, 'ledgers.db')]);
});

const reviewed = (unresolvedThreads: number | undefined, more: Partial<PrState> = {}): PrState => ({ state: 'OPEN', mergedAt: null, isDraft: false, unresolvedThreads, ...more });

/** A harness whose one task, at `stage`, has the PR URL_OPEN, which GitHub first says is `first`; with an event stream past hello. */
async function reviewHarness(t: TestContext, stage: string, first: PrState) {
  const row = task('reviewing', { stage, pr: URL_OPEN });
  const harnessed = await harness(t, (runner) => (runner.state.list = listing([row])), NO_PULL);
  harnessed.github.states.set(URL_OPEN, first);
  const stream = await openEvents(harnessed.server);
  t.after(() => stream.close());
  await until(() => stream.events('hello').length === 1, 'hello');
  return { ...harnessed, row, stream };
}

test('review states: an open PR past review is ready while a thread is unresolved, in review once none is, and ready again on a new thread; each change is a snapshot', async (t) => {
  const { row, github, clock, stream } = await reviewHarness(t, 'pr', reviewed(1));
  assert.deepEqual((stream.events('hello')[0] as { tasks: unknown }).tasks, [row], 'no review state before GitHub answered');

  await clock.advance(180_000);
  await until(() => stream.events('snapshot').length === 1, 'ready');
  assert.deepEqual(stream.events('snapshot')[0], { version: 2, tasks: [{ ...row, reviewState: 'ready' }] });

  github.states.set(URL_OPEN, reviewed(0));
  await clock.advance(180_000);
  await until(() => stream.events('snapshot').length === 2, 'in-review');
  assert.deepEqual(stream.events('snapshot')[1], { version: 3, tasks: [{ ...row, reviewState: 'in-review' }] });

  github.states.set(URL_OPEN, reviewed(1));
  await clock.advance(180_000);
  await until(() => stream.events('snapshot').length === 3, 'ready again');
  assert.deepEqual(stream.events('snapshot')[2], { version: 4, tasks: [{ ...row, reviewState: 'ready' }] });
});

test('review states: polls that change no row send no snapshot, also when the thread count changes but not the state', async (t) => {
  const { github, clock, stream } = await reviewHarness(t, 'pr', reviewed(2));
  await clock.advance(180_000);
  await until(() => stream.events('snapshot').length === 1, 'ready');
  await clock.advance(180_000);
  github.states.set(URL_OPEN, reviewed(3));
  await clock.advance(180_000);
  github.states.set(URL_OPEN, reviewed(undefined));
  await clock.advance(180_000);
  await settle();
  assert.equal(stream.events('snapshot').length, 1);
});

test('review states: a stage that passes review, read from the store, puts the task in review', async (t) => {
  const { row, runner, clock, watcher, stream } = await reviewHarness(t, 'review', reviewed(0));
  await clock.advance(180_000);
  await until(() => stream.events('snapshot').length === 1, 'ready');
  assert.deepEqual(stream.events('snapshot')[0], { version: 2, tasks: [{ ...row, reviewState: 'ready' }] });

  runner.state.list = listing([{ ...row, stage: 'pr' }]);
  watcher.change('/store', 'active/app/reviewing.md');
  await clock.advance(500);
  await until(() => stream.events('snapshot').length === 2, 'in-review');
  assert.deepEqual(stream.events('snapshot')[1], { version: 3, tasks: [{ ...row, stage: 'pr', reviewState: 'in-review' }] });
});

test('review states: a draft has none until it is ready for review, and a closed PR has none', async (t) => {
  const { row, github, clock, stream } = await reviewHarness(t, 'pr', reviewed(0, { isDraft: true }));
  await clock.advance(180_000);
  await settle();
  assert.equal(stream.events('snapshot').length, 0, 'a draft changes no row');

  github.states.set(URL_OPEN, reviewed(0));
  await clock.advance(180_000);
  await until(() => stream.events('snapshot').length === 1, 'in-review');
  assert.deepEqual(stream.events('snapshot')[0], { version: 2, tasks: [{ ...row, reviewState: 'in-review' }] });

  github.states.set(URL_OPEN, reviewed(0, { state: 'CLOSED' }));
  await clock.advance(180_000);
  await until(() => stream.events('snapshot').length === 2, 'closed');
  assert.deepEqual(stream.events('snapshot')[1], { version: 3, tasks: [row] });
});

test('review states: hello and GET /tasks carry the review state the last poll gave', async (t) => {
  const { server, row, clock, stream } = await reviewHarness(t, 'pr', reviewed(0));
  const unpolled = (await (await fetch(`${server.url}/tasks`)).json()) as { tasks: unknown };
  assert.deepEqual(unpolled.tasks, [row]);

  await clock.advance(180_000);
  await until(() => stream.events('snapshot').length === 1, 'in-review');
  const listed: unknown = await (await fetch(`${server.url}/tasks`)).json();
  assert.deepEqual(listed, { ok: true, tasks: [{ ...row, reviewState: 'in-review' }], labelColours: {} });
  assert.deepEqual((await helloOf(server)).tasks, [{ ...row, reviewState: 'in-review' }]);
});

const URL_OTHER = 'https://github.com/me/app/pull/8';
const listedTasks = async (server: LedgerServer): Promise<unknown> => ((await (await fetch(`${server.url}/tasks`)).json()) as { tasks: unknown }).tasks;

test('review states: a PR that two tasks name is asked once a poll, and both rows get its review state', async (t) => {
  const rows = [task('first', { stage: 'pr', pr: URL_OPEN }), task('second', { stage: 'build', pr: URL_OPEN })];
  const { server, github, clock } = await harness(t, (runner) => (runner.state.list = listing(rows)), NO_PULL);
  github.states.set(URL_OPEN, reviewed(0));
  await clock.advance(180_000);
  assert.deepEqual(github.asked, [URL_OPEN]);
  assert.deepEqual(await listedTasks(server), [
    { ...rows[0], reviewState: 'in-review' },
    { ...rows[1], reviewState: 'ready' },
  ]);
});

test('review states: two rows with the same repo and slug but different PRs each get the review state of their own PR', async (t) => {
  const rows = [task('twin', { stage: 'pr', pr: URL_OPEN }), task('twin', { place: 'backlog', stage: 'pr', pr: URL_OTHER })];
  const { server, github, clock } = await harness(t, (runner) => (runner.state.list = listing(rows)), NO_PULL);
  github.states.set(URL_OPEN, reviewed(0));
  github.states.set(URL_OTHER, reviewed(2));
  await clock.advance(180_000);
  const expected = [
    { ...rows[0], reviewState: 'in-review' },
    { ...rows[1], reviewState: 'ready' },
  ];
  assert.deepEqual((await helloOf(server)).tasks, expected);
  assert.deepEqual(await listedTasks(server), expected);
});

test('review states: a bare PR number of a task with no checkout is not asked about and gets no review state', async (t) => {
  const row = { slug: 'numbered', repo: 'github.com/me/app', status: 'active', place: 'backlog', stage: 'pr', pr: '7' };
  const { server, github, clock } = await harness(t, (runner) => (runner.state.list = listing([row])), NO_PULL);
  github.states.set('7', reviewed(0));
  await clock.advance(180_000);
  assert.deepEqual(github.asked, []);
  assert.deepEqual(await listedTasks(server), [row]);
});

test('review states: GET /tasks and hello agree while a poll is still waiting for one answer, and both change once it ends', async (t) => {
  const rows = [task('first', { stage: 'pr', pr: URL_OPEN }), task('second', { stage: 'pr', pr: URL_OTHER })];
  const { server, github, clock } = await harness(t, (runner) => (runner.state.list = listing(rows)), NO_PULL);
  github.states.set(URL_OPEN, reviewed(1));
  github.states.set(URL_OTHER, reviewed(1));
  await clock.advance(180_000);
  const ready = rows.map((row) => ({ ...row, reviewState: 'ready' }));
  assert.deepEqual(await listedTasks(server), ready);

  github.states.set(URL_OPEN, reviewed(0));
  github.states.set(URL_OTHER, reviewed(0));
  const held = deferred<void>();
  github.holds.set(URL_OTHER, held);
  await clock.advance(180_000);
  await settle();
  assert.deepEqual(await listedTasks(server), ready, 'the answer for the first PR waits for the poll to end');
  assert.deepEqual((await helloOf(server)).tasks, ready);

  held.resolve();
  await settle();
  const inReview = rows.map((row) => ({ ...row, reviewState: 'in-review' }));
  await until(() => github.running() === 0, 'the poll');
  await settle();
  assert.deepEqual(await listedTasks(server), inReview);
  assert.deepEqual((await helloOf(server)).tasks, inReview);
});

test('review states: a later poll that fails keeps the review state the poll before gave', async (t) => {
  const { server, row, github, clock, stream, printed } = await reviewHarness(t, 'pr', reviewed(0));
  await clock.advance(180_000);
  await until(() => stream.events('snapshot').length === 1, 'in-review');

  github.states.set(URL_OPEN, new Error('HTTP 502'));
  await clock.advance(180_000);
  await settle();
  assert.match(printed.join('\n'), /HTTP 502/);
  assert.equal(stream.events('snapshot').length, 1, 'no snapshot');
  assert.deepEqual(await listedTasks(server), [{ ...row, reviewState: 'in-review' }]);
  assert.deepEqual((await helloOf(server)).tasks, [{ ...row, reviewState: 'in-review' }]);
});

test('review states: a PR that a link and a bare number name, in any case, is asked once a poll, by its address, and every row gets its review state', async (t) => {
  const cased = 'https://github.com/Me/App/pull/7';
  const rows = [task('numbered', { stage: 'pr', pr: '7' }), task('cased', { stage: 'build', pr: cased }), task('linked', { stage: 'pr', pr: URL_OPEN })];
  const { server, github, clock } = await harness(t, (runner) => (runner.state.list = listing(rows)), NO_PULL);
  for (const pr of ['7', cased, URL_OPEN]) github.states.set(pr, reviewed(0));
  await clock.advance(180_000);
  assert.deepEqual(github.asked, [cased]);
  assert.deepEqual(await listedTasks(server), [
    { ...rows[0], reviewState: 'in-review' },
    { ...rows[1], reviewState: 'ready' },
    { ...rows[2], reviewState: 'in-review' },
  ]);
});

test('merged PRs: a waiting task whose PR link ends in a slash, or is on GitHub Enterprise, is marked done once the PR merges; only the github.com one has a review state', async (t) => {
  const slashed = 'https://github.com/me/app/pull/7/';
  const enterprise = 'https://github.example.com/me/app/pull/8';
  const rows = [task('slashed', { status: 'waiting', stage: 'pr', pr: slashed }), task('enterprise', { status: 'waiting', stage: 'pr', pr: enterprise })];
  const { server, runner, github, clock } = await harness(t, (runner) => (runner.state.list = listing(rows)), NO_PULL);
  github.states.set(slashed, reviewed(0));
  github.states.set(enterprise, reviewed(0));
  await clock.advance(180_000);
  assert.deepEqual(github.requests, [
    { pr: slashed, main: '/repos/app', stateOnly: false },
    { pr: enterprise, main: '/repos/app', stateOnly: true },
  ]);
  assert.deepEqual(await listedTasks(server), [{ ...rows[0], reviewState: 'in-review' }, rows[1]]);
  assert.deepEqual(writesOf(runner), [], 'nothing is written for an open PR');

  github.states.set(slashed, MERGED);
  github.states.set(enterprise, MERGED);
  await clock.advance(180_000);
  const writes = writesOf(runner).map((args) => args.join(' '));
  assert.equal(writes.length, 4, writes.join('\n'));
  for (const slug of ['slashed', 'enterprise']) {
    const [pass, done] = [stagePass(slug), markDone(slug)].map((args) => writes.indexOf(args.join(' ')));
    assert.ok(pass !== -1 && pass < done, `${slug}: the stage, then done\n${writes.join('\n')}`);
  }
});

test('boards: hello and each later snapshot carry, beside the tasks, the task board of each repo the tasks are in', async (t) => {
  const APP = 'github.com/me/app';
  const LIB = 'github.com/me/lib';
  const boardRow = (slug: string, more: Partial<BoardRow> = {}): BoardRow & { place: string } => ({
    ...task(slug),
    branch: '',
    labels: [],
    updated: '2026-11-24T10:00:00.000Z',
    goal: `Ship ${slug}.`,
    next: '',
    current: null,
    ...more,
  });
  const sources: Record<string, RepoSources> = { [APP]: { defaultBranch: 'main' }, [LIB]: { defaultBranch: 'trunk' } };
  const asked: string[] = [];
  const first = [boardRow('fix-login'), boardRow('add-cache', { repo: LIB, main: '/repos/lib' })];
  const { server, runner, clock, watcher } = await harness(t, (runner) => (runner.state.list = listing(first)), {
    ...NO_PULL,
    boardSources: async (repo: string) => {
      asked.push(repo);
      return sources[repo];
    },
  });
  const stream = await openEvents(server);
  t.after(() => stream.close());
  await until(() => stream.events('hello').length === 1, 'hello');
  const hello = stream.events('hello')[0] as Record<string, unknown>;
  assert.deepEqual(hello.tasks, first);
  assert.deepEqual(hello.boards, buildBoards({ tasks: first, labelColours: {}, repos: sources }));
  assert.deepEqual([...new Set(asked)].sort(), [APP, LIB]);

  const second = [...first, boardRow('add-search', { updated: '2026-11-25T10:00:00.000Z' })];
  runner.state.list = listing(second);
  watcher.change('/store', 'active/app/add-search.md');
  await clock.advance(500);
  await until(() => stream.events('snapshot').length === 1, 'the second version');
  assert.deepEqual(stream.events('snapshot')[0], { version: 2, tasks: second, boards: buildBoards({ tasks: second, labelColours: {}, repos: sources }) });
});

test('boards: the GitHub PR list of each repo is refreshed on the PR timer only, not on a store change', async (t) => {
  const rows = [{ ...task('fix-login'), branch: '', labels: [], updated: '2026-11-24T10:00:00.000Z', goal: 'Ship it.', next: '', current: null }];
  const refreshes: boolean[] = [];
  const { runner, clock, watcher } = await harness(t, (runner) => (runner.state.list = listing(rows)), {
    ...NO_PULL,
    boardSources: async (_repo, _rows, { refreshPrList }) => {
      refreshes.push(refreshPrList);
      return { defaultBranch: 'main' };
    },
  });
  await until(() => refreshes.length === 1, 'the first read');
  runner.state.list = listing([...rows]);
  watcher.change('/store', 'active/app/fix-login.md');
  await clock.advance(500);
  await until(() => refreshes.length === 2, 'the read after the store change');
  await clock.advance(180_000);
  await until(() => refreshes.length === 3, 'the read on the PR timer');
  assert.deepEqual(refreshes, [false, false, true]);
});

const LIB = 'github.com/me/lib';
const prRow = (slug: string, more: Record<string, unknown>) => ({ ...task(slug, more), branch: '', labels: [], updated: '2026-11-24T10:00:00.000Z', goal: 'Ship it.', next: '', current: null });
type PrCards = Record<string, { tasks: { slug: string; pr: { number: number; state: string | null } | null }[] }>;
const prCardsOf = (boards: PrCards, repo: string) => boards[repo]?.tasks.map(({ slug, pr }) => ({ slug, pr: pr && { number: pr.number, state: pr.state } }));

test('boards: a running task on this machine is named by the host label the server is given, one elsewhere by its own host', async (t) => {
  const rows = [prRow('here', { status: 'active', worktree: '/wt/here' }), prRow('there', { status: 'active', elsewhere: true, host: 'studio' })];
  const { server } = await harness(t, (runner) => (runner.state.list = listing(rows)), { ...NO_PULL, boardSources: async () => ({ defaultBranch: 'main' }), thisHost: 'mini' });
  const boards = (await helloOf(server)).boards as Record<string, { tasks: { slug: string; machine?: string }[] }>;
  assert.deepEqual(boards['github.com/me/app']?.tasks.map(({ slug, machine }) => ({ slug, machine })).sort((a, b) => a.slug.localeCompare(b.slug)), [
    { slug: 'here', machine: 'mini' },
    { slug: 'there', machine: 'studio' },
  ]);
});

test('boards: two repos that both record PR 7 each show the state the poll gave for their own PR', async (t) => {
  const rows = [prRow('fix-login', { pr: '7' }), prRow('add-cache', { repo: LIB, main: '/repos/lib', pr: '7' })];
  const { server, clock } = await harness(t, (runner) => (runner.state.list = listing(rows)), {
    ...NO_PULL,
    boardSources: async () => ({ defaultBranch: 'main' }),
    gh: async ({ main }) => (main === '/repos/lib' ? MERGED : reviewed(0)),
  });
  await clock.advance(180_000);
  await settle();
  const boards = (await helloOf(server)).boards as PrCards;
  assert.deepEqual(prCardsOf(boards, 'github.com/me/app'), [{ slug: 'fix-login', pr: { number: 7, state: 'OPEN' } }]);
  assert.deepEqual(prCardsOf(boards, LIB), [{ slug: 'add-cache', pr: { number: 7, state: 'MERGED' } }]);
});

test('boards: a PR recorded as #7 is asked by the poll like 7, and its board shows the state the poll gave', async (t) => {
  const rows = [prRow('fix-login', { pr: '#7' })];
  const { server, github, clock } = await harness(t, (runner) => (runner.state.list = listing(rows)), { ...NO_PULL, boardSources: async () => ({ defaultBranch: 'main' }) });
  github.states.set('#7', MERGED);
  await clock.advance(180_000);
  await settle();
  assert.deepEqual(github.requests, [{ pr: '#7', main: '/repos/app', stateOnly: false }]);
  assert.deepEqual(prCardsOf((await helloOf(server)).boards as PrCards, 'github.com/me/app'), [{ slug: 'fix-login', pr: { number: 7, state: 'MERGED' } }]);
});

test('review states: a task elsewhere with an open github.com PR gets its review state, and its board puts it in review', async (t) => {
  const row = prRow('far', { stage: 'pr', pr: URL_OPEN, elsewhere: true });
  const { server, github, clock } = await harness(t, (runner) => (runner.state.list = listing([row])), { ...NO_PULL, boardSources: async () => ({ defaultBranch: 'main' }) });
  github.states.set(URL_OPEN, reviewed(0));
  await clock.advance(180_000);
  await settle();
  assert.deepEqual(await listedTasks(server), [{ ...row, reviewState: 'in-review' }]);
  const boards = (await helloOf(server)).boards as Record<string, { tasks: { slug: string; column: string }[] }>;
  assert.deepEqual(boards['github.com/me/app']?.tasks.map(({ slug, column }) => ({ slug, column })), [{ slug: 'far', column: 'review' }]);
});

test('review states: a task elsewhere is not asked about by a bare PR number with no checkout here, nor by a PR on GitHub Enterprise', async (t) => {
  const { main: _, ...numbered } = task('numbered', { stage: 'pr', pr: '7', elsewhere: true });
  const rows = [numbered, task('enterprise', { status: 'waiting', stage: 'pr', pr: 'https://github.example.com/me/app/pull/8', elsewhere: true })];
  const { server, github, clock } = await harness(t, (runner) => (runner.state.list = listing(rows)), NO_PULL);
  await clock.advance(180_000);
  assert.deepEqual(github.asked, []);
  assert.deepEqual(await listedTasks(server), rows);
});

test('review states: the first PR poll runs once the first list is loaded, and the next every 3 minutes, skipping a turn while one runs', async (t) => {
  const row = task('early', { stage: 'pr', pr: URL_OPEN });
  const asked: string[] = [];
  let hold: Promise<void> | undefined;
  const gh: GhRunner = async ({ pr }) => {
    asked.push(pr);
    await hold;
    return reviewed(0);
  };
  const { server, clock } = await harness(t, (runner) => (runner.state.list = listing([row])), { ...NO_PULL, gh, firstPrPollMs: 0 });
  await until(() => asked.length === 1, 'the first poll');
  await settle();
  assert.deepEqual(await listedTasks(server), [{ ...row, reviewState: 'in-review' }]);
  await clock.advance(179_999);
  assert.equal(asked.length, 1);

  const held = deferred<void>();
  hold = held.promise;
  await clock.advance(1);
  assert.equal(asked.length, 2);
  await clock.advance(180_000);
  assert.equal(asked.length, 2, 'the turn while a poll runs is skipped');
  held.resolve();
  await settle();
  await clock.advance(180_000);
  assert.equal(asked.length, 3);
});

const activity = (slug: string, more: Partial<ActivityEntry> = {}): ActivityEntry => ({
  v: 1,
  at: '2026-12-01T10:00:00.000Z',
  repo: 'github.com/me/app',
  slug,
  source: 'command',
  command: 'notes note',
  exit: 0,
  result: 'ok',
  ...more,
});

const lines = (...entries: ActivityEntry[]): string => entries.map((entry) => `${JSON.stringify(entry)}\n`).join('');

/** A home whose activity log holds `log` and whose ledger-activity.jsonl.1 holds `rotated`; either is left out when not given. */
function activityHome(t: TestContext, { log, rotated }: { log?: ActivityEntry[]; rotated?: ActivityEntry[] } = {}): string {
  const h = home(t);
  if (rotated !== undefined) writeFileSync(`${activityLogFile(h)}.1`, lines(...rotated));
  if (log !== undefined) writeFileSync(activityLogFile(h), lines(...log));
  return h;
}

const logFolder = (h: string): string => path.dirname(activityLogFile(h));

/** Past the short delay with which the server reads the log after it changes. */
const LOG_READ_MS = 200;

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function streamOf(t: TestContext, server: LedgerServer): Promise<EventStream> {
  const stream = await openEvents(server);
  t.after(() => stream.close());
  await until(() => stream.events('hello').length === 1, 'hello');
  return stream;
}

test('activity: hello carries the last 200 entries of the log, oldest first, across ledger-activity.jsonl.1 and the log', async (t) => {
  const all = Array.from({ length: 250 }, (_, index) => activity(`task-${index}`));
  const h = activityHome(t, { rotated: all.slice(0, 150), log: all.slice(150) });
  const { server } = await harness(t, undefined, { activityHome: h });
  assert.deepEqual((await helloOf(server)).activity, all.slice(50));
});

test('activity: hello carries every entry of a short log and none without a log; a server not given the home carries no activity', async (t) => {
  const few = [activity('one'), activity('two', { exit: 1, result: 'failed' })];
  const { server } = await harness(t, undefined, { activityHome: activityHome(t, { log: few }) });
  assert.deepEqual((await helloOf(server)).activity, few);

  const { server: empty } = await harness(t, undefined, { activityHome: activityHome(t) });
  assert.deepEqual((await helloOf(empty)).activity, []);

  const { server: without } = await harness(t);
  assert.equal('activity' in (await helloOf(without)), false);
});

test('activity: entries appended to the log go to open streams as activity events, each once and in order, and read no task list', async (t) => {
  const h = activityHome(t, { log: [activity('one')] });
  const { server, runner, clock, watcher } = await harness(t, undefined, { ...NO_PULL, activityHome: h });
  const stream = await streamOf(t, server);
  assert.equal(watcher.watched.get(logFolder(h))?.recursive, false, 'the log folder alone, not what is under it');

  const two = activity('two');
  const three = activity('three', { source: 'sync', command: 'store pull', host: 'other-mac' });
  appendFileSync(activityLogFile(h), lines(two, three));
  watcher.change(logFolder(h), 'ledger-activity.jsonl');
  watcher.change(logFolder(h), 'ledger-activity.jsonl');
  await clock.advance(LOG_READ_MS);
  await until(() => stream.events('activity').length === 2, 'the two entries');

  await clock.advance(1_000);
  await pause(50);
  assert.deepEqual(stream.events('activity'), [two, three]);
  assert.equal(runner.count(LIST_ARGS), 1, 'the first load alone');
  assert.equal(stream.events('snapshot').length, 0);
  assert.deepEqual((await helloOf(server)).activity, [activity('one'), two, three]);
});

test('activity: a change to another file in the folder of the log reads nothing, and one the platform names no file for reads the log', async (t) => {
  const h = activityHome(t, { log: [activity('one')] });
  const { server, clock, watcher } = await harness(t, undefined, { ...NO_PULL, activityHome: h });
  const stream = await streamOf(t, server);

  appendFileSync(activityLogFile(h), lines(activity('two')));
  watcher.change(logFolder(h), 'settings.json');
  watcher.change(logFolder(h), 'ledger-data');
  await clock.advance(1_000);
  await pause(50);
  assert.equal(stream.events('activity').length, 0);

  watcher.change(logFolder(h));
  await clock.advance(LOG_READ_MS);
  await until(() => stream.events('activity').length === 1, 'the entry');
  assert.deepEqual(stream.events('activity'), [activity('two')]);
});

test('activity: a log made after the server starts is sent from its first entry', async (t) => {
  const h = activityHome(t);
  const { server, clock, watcher } = await harness(t, undefined, { ...NO_PULL, activityHome: h });
  const stream = await streamOf(t, server);
  assert.deepEqual((stream.events('hello')[0] as Record<string, unknown>).activity, []);

  writeFileSync(activityLogFile(h), lines(activity('one'), activity('two')));
  watcher.change(logFolder(h), 'ledger-activity.jsonl');
  await clock.advance(LOG_READ_MS);
  await until(() => stream.events('activity').length === 2, 'the entries');
  assert.deepEqual(stream.events('activity'), [activity('one'), activity('two')]);
});

test('activity: a rotation between two reads sends the rest of the rotated log and then the new log, each entry once', async (t) => {
  const h = activityHome(t, { log: [activity('one')] });
  const file = activityLogFile(h);
  const { server, clock, watcher } = await harness(t, undefined, { ...NO_PULL, activityHome: h });
  const stream = await streamOf(t, server);

  appendFileSync(file, lines(activity('two')));
  renameSync(file, `${file}.1`);
  // Longer than the rotated log, so a reader that went by size alone would read on from the old offset.
  writeFileSync(file, lines(activity('three'), activity('four'), activity('five')));
  watcher.change(logFolder(h), 'ledger-activity.jsonl.1');
  watcher.change(logFolder(h), 'ledger-activity.jsonl');
  await clock.advance(LOG_READ_MS);
  await until(() => stream.events('activity').length === 4, 'the entries');
  await pause(50);
  assert.deepEqual(
    stream.events('activity'),
    ['two', 'three', 'four', 'five'].map((slug) => activity(slug)),
  );
  assert.deepEqual(
    ((await helloOf(server)).activity as ActivityEntry[]).map(({ slug }) => slug),
    ['one', 'two', 'three', 'four', 'five'],
  );
});

test('activity: lines that are no entry are skipped, and a log that cannot be read breaks neither the server nor the stream', async (t) => {
  const h = activityHome(t, { log: [activity('one')] });
  const file = activityLogFile(h);
  const { server, clock, watcher } = await harness(t, undefined, { ...NO_PULL, activityHome: h });
  const stream = await streamOf(t, server);
  const changed = async (): Promise<void> => {
    watcher.change(logFolder(h), 'ledger-activity.jsonl');
    await clock.advance(LOG_READ_MS);
  };

  appendFileSync(file, `not json\n${JSON.stringify({ v: 1, slug: 'partial' })}\n${lines(activity('two'))}`);
  await changed();
  await until(() => stream.events('activity').length === 1, 'the entry');

  rmSync(file);
  mkdirSync(file);
  await changed();
  assert.equal((await fetch(`${server.url}/health`)).status, 200);

  rmSync(file, { recursive: true });
  writeFileSync(file, lines(activity('three')));
  await changed();
  await until(() => stream.events('activity').length === 2, 'the entry of the new log');
  assert.deepEqual(stream.events('activity'), [activity('two'), activity('three')]);
});

test('activity: a log folder that cannot be watched is printed, and hello still carries the log', async (t) => {
  const h = activityHome(t, { log: [activity('one')] });
  const { server, printed } = await harness(t, undefined, { activityHome: h, failing: [logFolder(h)] });
  assert.deepEqual((await helloOf(server)).activity, [activity('one')]);
  assert.ok(
    printed.some((line) => line.startsWith(`Not watching ${logFolder(h)}: ENOENT`)),
    printed.join('\n'),
  );
});

// --- Machines ---

const HOSTS_ARGS = ['hosts', '--json'];

const machine = (host: string, more: Record<string, unknown> = {}) => ({ host, claims: [], repos: {}, writtenAt: '2026-12-03T10:00:00.000Z', ...more });

/** What `ledger hosts --json` prints for `hosts`, each with the age `ageSeconds`. */
const hostsListing = (hosts: object[], ageSeconds = 60): CliRun => ({ code: 0, stdout: JSON.stringify({ ok: true, hosts: hosts.map((host) => ({ ...host, ageSeconds })) }), stderr: '' });

/** Sets up a runner that lists one task, and answers ledger hosts --json with what `hosts` gives at the time. */
const withHosts =
  (hosts: () => CliRun) =>
  (runner: ReturnType<typeof scriptedRunner>): void => {
    runner.state.list = listing([task('fix-login')]);
    runner.state.answer = (args) => (args.join(' ') === HOSTS_ARGS.join(' ') ? hosts() : undefined);
  };

test('machines: hello carries each record ledger hosts --json lists, rebuilt from its known fields, beside the tasks', async (t) => {
  const air = machine('air', { chip: 'Apple M4', serveHub: 'https://air.tail1234.ts.net', ledgerCommit: 'a1b2c3d' });
  const listed = { code: 0, stdout: JSON.stringify({ ok: true, hosts: [{ ...air, ageSeconds: 90, token: 'held back' }, { ...machine('Not A Label'), ageSeconds: 5 }, 'mini'] }), stderr: '' };
  const { server, runner } = await harness(t, withHosts(() => listed), { machines: true });
  const hello = await helloOf(server);
  assert.deepEqual(hello.tasks, [task('fix-login')]);
  assert.deepEqual(hello.machines, [air]);
  assert.deepEqual(
    runner.calls.flatMap((args, at) => (args.join(' ') === HOSTS_ARGS.join(' ') ? [runner.kinds[at]] : [])),
    ['read'],
    'one read of ledger hosts for the first load',
  );
});

test('machines: a record keeps its short name, and a short name that breaks the rules is dropped from it', async (t) => {
  const named = machine('air', { shortName: 'MBPM4' });
  const listed = hostsListing([named, machine('mini', { shortName: 'Mini M4' })]);
  const { server } = await harness(t, withHosts(() => listed), { machines: true });
  assert.deepEqual((await helloOf(server)).machines, [named, machine('mini')]);
});

test('machines: without the option the server runs no ledger hosts, and hello carries no machines', async (t) => {
  const { server, runner } = await harness(t, withHosts(() => hostsListing([machine('air')])));
  const hello = await helloOf(server);
  assert.equal('machines' in hello, false);
  assert.equal(runner.count(HOSTS_ARGS), 0);
});

test('machines: each load of the list reads them again; a changed record alone sends a snapshot, and a changed age alone sends none', async (t) => {
  let hosts = hostsListing([machine('air', { freeGb: 100 })]);
  const { server, runner, clock, watcher } = await harness(t, withHosts(() => hosts), { ...NO_PULL, machines: true });
  const stream = await openEvents(server);
  t.after(() => stream.close());
  await until(() => stream.events('hello').length === 1, 'hello');
  assert.deepEqual((stream.events('hello')[0] as Record<string, unknown>).machines, [machine('air', { freeGb: 100 })]);

  hosts = hostsListing([machine('air', { freeGb: 40 }), machine('mini')]);
  watcher.change('/store', 'hosts/air.json');
  await clock.advance(500);
  await until(() => stream.events('snapshot').length === 1, 'the snapshot');
  assert.deepEqual(stream.events('snapshot')[0], { version: 2, tasks: [task('fix-login')], machines: [machine('air', { freeGb: 40 }), machine('mini')] });

  hosts = hostsListing([machine('air', { freeGb: 40 }), machine('mini')], 3_600);
  watcher.change('/store', 'active/app/fix-login.md');
  await clock.advance(500);
  await until(() => runner.count(HOSTS_ARGS) === 3, 'the third read');
  await settle();
  assert.equal(stream.events('snapshot').length, 1, 'no snapshot for an age alone');
  assert.equal((await helloOf(server)).version, 2);
});

test('machines: when ledger hosts fails or prints no host list, hello carries none, the tasks still arrive, and the failure is printed', async (t) => {
  const answers: [CliRun, RegExp][] = [
    [{ code: 1, stdout: JSON.stringify({ ok: false, error: 'The store is locked.' }), stderr: '' }, /^Could not read the machines: ledger hosts exited 1: The store is locked\.$/],
    [{ code: 0, stdout: 'not json', stderr: '' }, /^Could not read the machines: ledger hosts printed no JSON\.$/],
    [{ code: 0, stdout: '{"ok":true}', stderr: '' }, /^Could not read the machines: ledger hosts printed no host list\.$/],
  ];
  for (const [answer, said] of answers) {
    const { server, printed } = await harness(t, withHosts(() => answer), { machines: true });
    const hello = await helloOf(server);
    assert.deepEqual([hello.version, hello.tasks, hello.machines], [1, [task('fix-login')], []], answer.stdout);
    assert.equal(printed.length, 1, printed.join('\n'));
    assert.match(printed[0] ?? '', said);
  }
});

test('machines: a failed read after a good one sends a snapshot with none', async (t) => {
  let hosts = hostsListing([machine('air')]);
  const { server, clock, watcher } = await harness(t, withHosts(() => hosts), { ...NO_PULL, machines: true });
  const stream = await openEvents(server);
  t.after(() => stream.close());
  await until(() => stream.events('hello').length === 1, 'hello');
  hosts = { code: 1, stdout: '', stderr: 'error: the store is locked' };
  watcher.change('/store', 'hosts/air.json');
  await clock.advance(500);
  await until(() => stream.events('snapshot').length === 1, 'the snapshot');
  assert.deepEqual(stream.events('snapshot')[0], { version: 2, tasks: [task('fix-login')], machines: [] });
});

// LLP 0004 "Pickup": with git storage and the mailbox writers on, serve picks up start requests after each pull.

const PICKUP_ARGS = ['mailbox', 'pickup', '--json'];
const PICKING_UP: Partial<ChangeOptions> = { mailboxOn: () => true };

test('pickup: serve picks up start requests once at its start and after each pull that works, never after a failed one', async (t) => {
  const { runner, clock, printed } = await harness(t, () => {}, PICKING_UP);
  assert.equal(runner.count(PICKUP_ARGS), 1, 'once at the start');
  assert.equal(runner.kinds[runner.calls.findIndex((call) => call.join(' ') === PICKUP_ARGS.join(' '))], 'write');

  await clock.advance(60_000);
  assert.equal(runner.count(PICKUP_ARGS), 2, 'after a pull that worked');

  runner.state.pull = { code: 1, stdout: JSON.stringify({ ok: false, error: 'Could not reach github.com.' }), stderr: '' };
  await clock.advance(60_000);
  assert.equal(runner.count(PICKUP_ARGS), 2, 'none after a failed pull');
  assert.equal(printed.length, 1, printed.join('\n'));
});

test('pickup: without the option, serve never picks up', async (t) => {
  const { runner, clock } = await harness(t);
  await clock.advance(120_000);
  assert.equal(runner.count(PICKUP_ARGS), 0);
});

test('pickup: serve asks whether the mailbox is on before each pickup, and runs no pickup or report until it is', async (t) => {
  let on = false;
  let asked = 0;
  const { runner, clock } = await harness(t, () => {}, {
    mailboxOn: () => {
      asked += 1;
      return on;
    },
  });
  assert.equal(asked, 1, 'asked at the start');

  await clock.advance(60_000);
  assert.equal(asked, 2, 'asked again after a pull that worked');
  assert.deepEqual([runner.count(PICKUP_ARGS), runner.count(REPORT_ARGS)], [0, 0]);

  on = true;
  await clock.advance(60_000);
  await until(() => runner.count(REPORT_ARGS) === 1, 'the report after the first pickup');
  assert.equal(runner.count(PICKUP_ARGS), 1);
});

test('pickup: a pickup that still runs is not started again; the next pull after it ends starts one', async (t) => {
  const held = deferred<void>();
  const { runner, clock } = await harness(t, (scripted) => {
    const { run } = scripted;
    scripted.run = async (args, signal, kind) => {
      const ran = run(args, signal, kind);
      if (args[0] === 'mailbox') await held.promise;
      return ran;
    };
  }, PICKING_UP);
  await clock.advance(60_000);
  await clock.advance(60_000);
  assert.equal(runner.count(PICKUP_ARGS), 1, 'the first pickup still runs');

  held.resolve();
  await settle();
  await clock.advance(60_000);
  assert.equal(runner.count(PICKUP_ARGS), 2);
});

test('pickup: what a pickup prints is printed, and a pickup that fails or cannot run is printed and stops nothing', async (t) => {
  const picked = [{ id: 'st-1', from: 'host-a', wrote: 'launched', published: 'pushed', text: 'start st-1 from host-a: launched, thread thread-1' }];
  let answer: CliRun | Error = { code: 0, stdout: JSON.stringify({ ok: true, picked }), stderr: '' };
  const { runner, clock, printed } = await harness(t, (scripted) => {
    const { run } = scripted;
    scripted.run = async (args, signal, kind) => {
      if (args[0] !== 'mailbox') return run(args, signal, kind);
      if (answer instanceof Error) throw answer;
      return answer;
    };
  }, PICKING_UP);
  assert.deepEqual(printed, ['start st-1 from host-a: launched, thread thread-1']);

  answer = { code: 1, stdout: JSON.stringify({ ok: false, error: 'Git storage is not set up.' }), stderr: '' };
  await clock.advance(60_000);
  assert.match(printed[1] ?? '', /^Could not pick up the start requests: ledger mailbox pickup exited 1: .*Git storage is not set up/);

  answer = new Error('spawn ENOENT');
  await clock.advance(60_000);
  assert.match(printed[2] ?? '', /ENOENT/);
  await clock.advance(60_000);
  assert.equal(runner.count(PULL_ARGS), 3, 'the pulls go on');
});

test('pickup: a watched change of the store, as another process\'s pull makes, starts a pickup after the debounce', async (t) => {
  const { runner, clock, watcher } = await harness(t, () => {}, { ...PICKING_UP, ...NO_PULL });
  assert.equal(runner.count(PICKUP_ARGS), 1, 'once at the start');

  watcher.change('/store', 'requests/host-a/st-1.json');
  watcher.change('/store', 'active/app/fix-login.md');
  await clock.advance(500);
  assert.equal(runner.count(PICKUP_ARGS), 2, 'one pickup for the burst');

  watcher.change('/store', '.git/FETCH_HEAD');
  await clock.advance(1_000);
  assert.equal(runner.count(PICKUP_ARGS), 2, 'none for a change inside .git');
});

// LLP 0004 "Deadlines and reports": the requester's serve reports right after each pickup.

const REPORT_ARGS = ['mailbox', 'report', '--json'];

test('report: serve runs ledger mailbox report right after each pickup, one at a time, and prints its lines', async (t) => {
  const order: string[] = [];
  let [running, mostAtOnce] = [0, 0];
  const { runner, clock, printed } = await harness(t, (scripted) => {
    scripted.state.answer = (args) => {
      order.push(args.slice(0, 2).join(' '));
      return args[1] === 'report' ? { code: 0, stdout: JSON.stringify({ ok: true, lines: ['sent the report of the start request st-1 to thread-a'] }), stderr: '' } : undefined;
    };
    const { run } = scripted;
    scripted.run = async (args, signal, kind) => {
      if (args[0] !== 'mailbox') return run(args, signal, kind);
      mostAtOnce = Math.max(mostAtOnce, ++running);
      try {
        await settle();
        return await run(args, signal, kind);
      } finally {
        running -= 1;
      }
    };
  }, PICKING_UP);
  await until(() => order.length === 2 && printed.length === 1, 'the first report');
  assert.deepEqual(order, ['mailbox pickup', 'mailbox report'], 'at the start, the report after the pickup');
  assert.equal(runner.kinds[runner.calls.findIndex((call) => call.join(' ') === REPORT_ARGS.join(' '))], 'write');
  assert.deepEqual(printed, ['sent the report of the start request st-1 to thread-a']);

  await clock.advance(60_000);
  await until(() => order.length === 4, 'the report after the pull');
  assert.deepEqual(order.slice(2), ['mailbox pickup', 'mailbox report'], 'after a pull that worked');
  assert.equal(mostAtOnce, 1, 'never two mailbox commands at once');
});

test('report: without the option, serve never reports, and a report that fails is printed and stops nothing', async (t) => {
  const off = await harness(t);
  await off.clock.advance(60_000);
  assert.equal(off.runner.count(REPORT_ARGS), 0);

  const { runner, clock, printed } = await harness(t, (scripted) => {
    scripted.state.answer = (args) => (args[1] === 'report' ? { code: 1, stdout: JSON.stringify({ ok: false, error: 'Git storage is not set up.' }), stderr: '' } : undefined);
  }, PICKING_UP);
  await until(() => printed.length === 1, 'the failed report');
  assert.match(printed[0], /^Could not report on this machine's mailbox requests: ledger mailbox report exited 1: .*Git storage is not set up/);
  await clock.advance(60_000);
  await until(() => runner.count(REPORT_ARGS) === 2, 'the report after the pull');
});
