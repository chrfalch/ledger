import type { BoardTask, TaskColumn } from '../../tools/ledger/board.ts';
import { columnOfStatus } from './statusfilter.ts';
import { blockedBy } from './taskgraph.ts';

export type CardState = 'done' | 'review' | 'ready-for-review' | 'ready-to-close' | 'working' | 'parked' | 'blocked' | 'ready';

const STATE_OF_COLUMN: Record<Exclude<TaskColumn, 'backlog'>, CardState> = {
  retired: 'done',
  review: 'review',
  ready: 'ready-for-review',
  active: 'working',
  parked: 'parked',
};

const isFinished = (status: string) => status === 'done' || status === 'retired';

// a backlog parent's state comes from its children, as it has no work of its own
export const cardState = (task: Pick<BoardTask, 'slug' | 'status' | 'column' | 'dependsOn' | 'children'>): CardState => {
  if (task.column === 'retired' || task.status === 'done') return 'done';
  if (task.column !== 'backlog') return STATE_OF_COLUMN[task.column];
  const unfinished = task.children.filter((c) => !isFinished(c.status));
  if (task.children.length && !unfinished.length) return 'ready-to-close';
  if (unfinished.some((c) => c.status !== 'backlog' && c.status !== 'parked')) return 'working';
  if (unfinished.length && unfinished.every((c) => c.status === 'parked')) return 'parked';
  return blockedBy(task).length ? 'blocked' : 'ready';
};

type Stateful = Parameters<typeof cardState>[0];

// a child row carries only its status; a same-repo child on the board is a task whose state also knows its PR
export const childState = (child: BoardTask['children'][number], tasks: readonly Stateful[]): CardState => {
  const task = child.repo === null ? tasks.find((t) => t.slug === child.slug) : undefined;
  return cardState(task ?? { slug: child.slug, status: child.status, column: columnOfStatus(child.status), dependsOn: [], children: [] });
};

/** The states in the summary line's order. */
export const CARD_STATES: readonly CardState[] = ['done', 'review', 'ready-for-review', 'ready-to-close', 'working', 'parked', 'ready', 'blocked'];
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
  const counts = { done: 0, review: 0, 'ready-for-review': 0, 'ready-to-close': 0, working: 0, parked: 0, ready: 0, blocked: 0, total: tasks.length };
  for (const task of tasks) counts[cardState(task)]++;
  return counts;
}

// a task waited for takes its card's state when it is on the board; else Ledger's done, or working, as its graph ghost
export const waitState = (wait: BoardTask['dependsOn'][number], tasks: readonly Stateful[]): CardState => {
  const task = wait.repo === null ? tasks.find((t) => t.slug === wait.slug) : undefined;
  return task ? cardState(task) : wait.done ? 'done' : 'working';
};
