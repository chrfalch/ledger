import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { BoardTask } from '../../tools/ledger/board.ts';
import { cardState } from '../../web/src/cardstate.ts';
import { demoTimeline, PARENT, REPO_KEY, TERMINAL_COLUMNS, TERMINAL_ROWS, terminalRows } from './timeline.ts';

const { frames, durationMs, log } = demoTimeline();
const tasksOf = (frame: (typeof frames)[number]): BoardTask[] => frame.boards[REPO_KEY].tasks;
const children = (tasks: BoardTask[]) => tasks.filter((t) => t.slug !== PARENT);
const isDone = (task: BoardTask) => cardState(task) === 'done';
const isStarted = (task: BoardTask) => task.column !== 'backlog';
const isInProgress = (task: BoardTask) => isStarted(task) && !isDone(task);

describe('demoTimeline', () => {
  test('frames are in time order and start at 0', () => {
    assert.ok(frames.length > 1);
    assert.equal(frames[0].atMs, 0);
    for (let i = 1; i < frames.length; i++) assert.ok(frames[i].atMs > frames[i - 1].atMs, `frame ${i} is not after frame ${i - 1}`);
  });

  test('the first frame already has the parent, so a link that focuses on it resolves', () => {
    assert.ok(tasksOf(frames[0]).some((t) => t.slug === PARENT));
  });

  test('the tree grows one child at a time while planning', () => {
    for (let i = 1; i < frames.length; i++) assert.ok(tasksOf(frames[i]).length - tasksOf(frames[i - 1]).length <= 1, `frame ${i} adds more than one task`);
  });

  test('the final frame has every child and the parent done', () => {
    const tasks = tasksOf(frames.at(-1)!);
    const kids = children(tasks);
    assert.ok(kids.length >= 6, `only ${kids.length} children`);
    for (const task of tasks) assert.ok(isDone(task), `${task.slug} is not done`);
  });

  test('no child starts before every task it depends on is done', () => {
    for (const [i, frame] of frames.entries()) {
      const bySlug = new Map(tasksOf(frame).map((t) => [t.slug, t]));
      for (const task of children(tasksOf(frame)).filter(isStarted))
        for (const dependency of task.dependsOn) assert.ok(isDone(bySlug.get(dependency.slug)!), `frame ${i}: ${task.slug} started before ${dependency.slug} was done`);
    }
  });

  test('each dependsOn names a task on the board, and its done flag matches that task in the same frame', () => {
    for (const [i, frame] of frames.entries()) {
      const bySlug = new Map(tasksOf(frame).map((t) => [t.slug, t]));
      for (const task of tasksOf(frame))
        for (const dependency of task.dependsOn) {
          const named = bySlug.get(dependency.slug);
          assert.ok(named, `frame ${i}: ${task.slug} depends on ${dependency.slug}, which is not on the board`);
          assert.equal(dependency.done, isDone(named), `frame ${i}: ${task.slug} says ${dependency.slug} done is ${dependency.done}`);
        }
    }
  });

  test('the parent lists each child with the status the child has in the same frame', () => {
    for (const [i, frame] of frames.entries()) {
      const tasks = tasksOf(frame);
      const parent = tasks.find((t) => t.slug === PARENT)!;
      const listed = parent.children.map((c) => `${c.slug}:${c.status}`).sort();
      const actual = children(tasks).map((t) => `${t.slug}:${t.status}`).sort();
      assert.deepEqual(listed, actual, `frame ${i}`);
    }
  });

  test('at some frame at least two children are in progress at once', () => {
    assert.ok(frames.some((frame) => children(tasksOf(frame)).filter(isInProgress).length >= 2));
  });

  test('a child opens its PR before it is done, and is done with the PR merged', () => {
    const final = children(tasksOf(frames.at(-1)!));
    for (const task of final) {
      assert.equal(task.pr?.state, 'MERGED', `${task.slug}`);
      assert.ok(
        frames.some((frame) => tasksOf(frame).some((t) => t.slug === task.slug && t.pr?.state === 'OPEN' && !isDone(t))),
        `${task.slug} never shows an open PR`,
      );
    }
  });

  test('asOf is the newest updated of the board in every frame', () => {
    for (const frame of frames) {
      const board = frame.boards[REPO_KEY];
      assert.equal(board.asOf, board.tasks.map((t) => t.updated).sort().at(-1));
    }
  });

  test('the whole run, with the final hold, lasts 25 to 35 seconds', () => {
    assert.ok(durationMs >= 25_000 && durationMs <= 35_000, `${durationMs} ms`);
    assert.ok(durationMs - frames.at(-1)!.atMs >= 3_000, 'the final frame is held under 3 s');
  });
});

/** Each ledger command the terminal may show, checked against `bin/ledger <command> --help`, with the flags it takes. */
const LEDGER_COMMANDS: Record<string, string[]> = {
  go: [],
  'task new': ['--goal'],
  'task pr': ['--task'],
  'task done': [],
  'task retire': [],
  'tree add': [],
  'tree depends': [],
  'tree ready': [],
  'notes step': ['--status', '--task'],
};

const commands = log.flatMap((entry) => (entry.kind === 'cmd' ? entry.text.split(/\n| && /).map((command) => ({ atMs: entry.atMs, command })) : []));
const frameAt = (atMs: number) => frames.findLast((frame) => frame.atMs <= atMs)!;
const firstFrameWhere = (shows: (tasks: BoardTask[]) => boolean) => frames.find((frame) => shows(tasksOf(frame)));
const rowText = (row: ReturnType<typeof terminalRows>[number]) => row.spans.map(({ text }) => text).join('');

describe('the terminal under the graph', () => {
  test('its log is in time order, opens with the operator asking for the app, and ends before the run does', () => {
    assert.ok(log.length > 10, `only ${log.length} lines`);
    assert.equal(log[0].atMs, 0);
    assert.equal(log[0].kind, 'prompt');
    for (let i = 1; i < log.length; i++) assert.ok(log[i].atMs >= log[i - 1].atMs, `line ${i} is before line ${i - 1}`);
    assert.ok(log.at(-1)!.atMs <= durationMs - 2_000, 'the last line has under 2 s on screen');
  });

  test('every ledger command is one ledger has, with only flags that command takes', () => {
    const ledger = commands.filter(({ command }) => command.startsWith('ledger '));
    assert.ok(ledger.length >= 20, `only ${ledger.length} ledger commands`);
    for (const { command } of ledger) {
      const words = command.split(' ');
      const name = [3, 2, 1].map((n) => words.slice(1, 1 + n).join(' ')).find((candidate) => candidate in LEDGER_COMMANDS);
      assert.ok(name, `${command}: no such ledger command`);
      for (const flag of command.replace(/"[^"]*"/g, '""').match(/--[a-z-]+/g) ?? []) assert.ok(LEDGER_COMMANDS[name].includes(flag), `${command}: ledger ${name} takes no ${flag}`);
    }
  });

  test('a command that changes a task shows when the graph changes, or up to 1 s after it, once a task', () => {
    const changes: [RegExp, (slug: string, url?: string) => (tasks: BoardTask[]) => boolean][] = [
      [/^ledger tree add \S+ (\S+)$/, (slug) => (tasks) => tasks.some((t) => t.slug === slug)],
      [/^ledger go (\S+)$/, (slug) => (tasks) => tasks.some((t) => t.slug === slug && isStarted(t))],
      [/^ledger task pr (\S+) --task (\S+)$/, (slug, url) => (tasks) => tasks.some((t) => t.slug === slug && t.pr?.url === url)],
      [/^ledger task retire (\S+)$/, (slug) => (tasks) => tasks.some((t) => t.slug === slug && isDone(t))],
    ];
    const slugs = children(tasksOf(frames.at(-1)!)).map((t) => t.slug);
    for (const [pattern, shows] of changes) {
      const matched = commands.flatMap(({ atMs, command }) => {
        const match = command.match(pattern);
        return match ? [{ atMs, command, slug: match.at(-1)!, url: match.length > 2 ? match[1] : undefined }] : [];
      });
      assert.deepEqual(matched.map(({ slug }) => slug).filter((slug) => slug !== PARENT).sort(), [...slugs].sort(), `${pattern}: not once a child`);
      for (const { atMs, command, slug, url } of matched) {
        const changed = firstFrameWhere(shows(slug, url));
        assert.ok(changed, `${command}: the graph never shows it`);
        assert.ok(shows(slug, url)(tasksOf(frameAt(atMs))), `${command} at ${atMs} ms shows before the graph does, at ${changed.atMs} ms`);
        assert.ok(atMs - changed.atMs <= 1_000, `${command} at ${atMs} ms lags the graph, at ${changed.atMs} ms`);
      }
    }
  });

  test('every row fits the width of the terminal', () => {
    assert.ok(log.some((entry) => terminalRows(entry).length > 0), 'no rows');
    for (const entry of log) for (const row of terminalRows(entry)) assert.ok(rowText(row).length <= TERMINAL_COLUMNS, `${rowText(row).length} columns: ${rowText(row)}`);
  });

  test('every row stays on screen at least 5 s before newer rows push it out', () => {
    const shownAt = log.flatMap((entry) => terminalRows(entry).map(() => entry.atMs));
    assert.ok(TERMINAL_ROWS >= 8 && shownAt.length > TERMINAL_ROWS, `${shownAt.length} rows in a terminal of ${TERMINAL_ROWS}`);
    for (let i = 0; i + TERMINAL_ROWS < shownAt.length; i++)
      assert.ok(shownAt[i + TERMINAL_ROWS] - shownAt[i] >= 5_000, `row ${i}, at ${shownAt[i]} ms, is gone at ${shownAt[i + TERMINAL_ROWS]} ms`);
  });
});
