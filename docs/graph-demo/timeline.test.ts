import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { BoardTask } from '../../tools/ledger/board.ts';
import { cardState } from '../../web/src/cardstate.ts';
import { demoTimeline, PARENT, REPO_KEY } from './timeline.ts';

const { frames, durationMs } = demoTimeline();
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
