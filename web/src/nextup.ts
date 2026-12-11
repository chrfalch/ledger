import type { BoardTask } from '../../tools/ledger/board.ts';
import { cardState, type CardState } from './cardstate.ts';
import { unblocksCounter } from './taskgraph.ts';

export type NextUpTask = Pick<BoardTask, 'slug' | 'column' | 'status' | 'dependsOn' | 'children' | 'updated'>;

export interface NextUp<T extends NextUpTask> {
  ready: { task: T; unblocks: number }[];
  review: T[];
  readyForReview: T[];
  readyToClose: T[];
  working: T[];
}

const bySlug = (a: { slug: string }, b: { slug: string }) => a.slug.localeCompare(b.slug);
const newestFirst = (a: NextUpTask, b: NextUpTask) => Date.parse(b.updated) - Date.parse(a.updated) || bySlug(a, b);

// Next up: ready tasks by what they unblock, then in review, ready for review, ready to close and working, newest first; parked, blocked and done are left out
/** The tasks to pick up next, out of `tasks`, the ones the parent and label filters let through. */
export function nextUp<T extends NextUpTask>(tasks: readonly T[]): NextUp<T> {
  const inState = (state: CardState) => tasks.filter((t) => cardState(t) === state);
  const unblocks = unblocksCounter(tasks);
  return {
    ready: inState('ready')
      .map((task) => ({ task, unblocks: unblocks(task.slug) }))
      .sort((a, b) => b.unblocks - a.unblocks || bySlug(a.task, b.task)),
    review: inState('review').sort(newestFirst),
    readyForReview: inState('ready-for-review').sort(newestFirst),
    readyToClose: inState('ready-to-close').sort(newestFirst),
    working: inState('working').sort(newestFirst),
  };
}
