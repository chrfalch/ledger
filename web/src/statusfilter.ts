import type { TaskColumn } from '../../tools/ledger/board.ts';

/** The columns a viewer ticked; none ticked shows every column. */
export type StatusFilter = ReadonlySet<TaskColumn>;

export const COLUMNS: readonly TaskColumn[] = ['backlog', 'active', 'ready', 'review', 'parked', 'retired'];
export const isColumn = (value: unknown): value is TaskColumn => COLUMNS.includes(value as TaskColumn);

export const columnOfStatus = (status: string): TaskColumn =>
  status === 'done' ? 'retired' : status === 'backlog' || status === 'parked' || status === 'retired' ? status : 'active';

// A child row carries only its status; the board knows a same-repo child's PR, and so whether it is ready for review or in review.
export const childColumn = (child: { slug: string; status: string; repo: string | null }, board: readonly { slug: string; column: TaskColumn }[]): TaskColumn =>
  (child.repo === null ? board.find((t) => t.slug === child.slug)?.column : undefined) ?? columnOfStatus(child.status);

export const columnShown =(column: TaskColumn, filter: StatusFilter) => filter.size === 0 || filter.has(column);

export function toggleColumn(filter: StatusFilter, column: TaskColumn): StatusFilter {
  const next = new Set(filter);
  if (!next.delete(column)) next.add(column);
  return next;
}
