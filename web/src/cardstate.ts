import type { BoardTask, TaskColumn } from '../../tools/ledger/board.ts';
import { blockedBy, childStarted } from './taskgraph.ts';

export type CardState = 'done' | 'review' | 'ready-for-review' | 'working' | 'parked' | 'blocked' | 'ready';

const STATE_OF_COLUMN: Record<Exclude<TaskColumn, 'backlog'>, CardState> = {
  retired: 'done',
  review: 'review',
  ready: 'ready-for-review',
  active: 'working',
  parked: 'parked',
};

// a card's state, and so its colour, follows its column; a backlog task is working once a child has started, as its graph band is, else blocked while it waits for unfinished work, else ready
export const cardState = (task: Pick<BoardTask, 'slug' | 'column' | 'dependsOn' | 'children'>): CardState => {
  if (task.column !== 'backlog') return STATE_OF_COLUMN[task.column];
  if (childStarted(task)) return 'working';
  return blockedBy(task).length ? 'blocked' : 'ready';
};

type Stateful = Parameters<typeof cardState>[0];

/** The states in the summary line's order. */
export const CARD_STATES: readonly CardState[] = ['done', 'review', 'ready-for-review', 'working', 'parked', 'ready', 'blocked'];
export const isCardState = (value: unknown): value is CardState => CARD_STATES.includes(value as CardState);

/** The card states a viewer ticked; none ticked shows every state. */
export type StateFilter = ReadonlySet<CardState>;

export const stateShown = (task: Stateful, filter: StateFilter) => filter.size === 0 || filter.has(cardState(task));

export function toggleState(filter: StateFilter, state: CardState): StateFilter {
  const next = new Set(filter);
  if (!next.delete(state)) next.add(state);
  return next;
}

/** How many of the tasks are in each state, and in all. */
export function stateCounts(tasks: readonly Stateful[]): Record<CardState, number> & { total: number } {
  const counts = { done: 0, review: 0, 'ready-for-review': 0, working: 0, parked: 0, ready: 0, blocked: 0, total: tasks.length };
  for (const task of tasks) counts[cardState(task)]++;
  return counts;
}

// a task waited for takes its card's state when it is on the board; else Ledger's done, or working, as its graph ghost
export const waitState = (wait: BoardTask['dependsOn'][number], tasks: readonly Stateful[]): CardState => {
  const task = wait.repo === null ? tasks.find((t) => t.slug === wait.slug) : undefined;
  return task ? cardState(task) : wait.done ? 'done' : 'working';
};
