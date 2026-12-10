import type { BoardTask } from '../../tools/ledger/board.ts';
import { columnShown, type StatusFilter } from './statusfilter.ts';

/** The Ledger task labels a viewer ticked; none ticked shows every task. */
export type LabelFilter = ReadonlySet<string>;

type Labelled = Pick<BoardTask, 'labels'>;

// any ticked label lets a task through
export const labelShown = (task: Labelled, filter: LabelFilter) => filter.size === 0 || (task.labels ?? []).some((label) => filter.has(label));

export function toggleLabel(filter: LabelFilter, label: string): LabelFilter {
  const next = new Set(filter);
  if (!next.delete(label)) next.add(label);
  return next;
}

export const taskShown = (task: Pick<BoardTask, 'column' | 'labels'>, status: StatusFilter, labels: LabelFilter) =>
  columnShown(task.column, status) && labelShown(task, labels);

// a view offers only the labels of tasks it can show, so no chip ticks away every card
/**
 * The tasks a view shows before any filter. The tree shows every task. The board leaves out retired
 * children past the limit, unless "Only <slug> and its children" shows them. That focus shows the
 * whole subtree, so a child that is itself a parent comes with its own children.
 */
export function viewTasks<T extends Pick<BoardTask, 'slug' | 'parent' | 'pastLimit'>>(tasks: T[], view: 'board' | 'tree', onlyParent: string | undefined): T[] {
  if (view === 'tree') return tasks;
  if (!onlyParent) return tasks.filter((t) => !t.pastLimit);
  const inside = new Set([onlyParent]);
  for (const slug of inside) for (const t of tasks) if (t.parent && !t.parent.elsewhere && t.parent.slug === slug) inside.add(t.slug);
  return tasks.filter((t) => inside.has(t.slug));
}

// the column chips and the summary line count every column, so ticking one changes no count
/** The board tasks the counts cover: those in view that carry a ticked label, whatever columns are ticked. */
export const countedTasks = <T extends Pick<BoardTask, 'slug' | 'parent' | 'pastLimit' | 'labels'>>(tasks: T[], onlyParent: string | undefined, labels: LabelFilter): T[] =>
  viewTasks(tasks, 'board', onlyParent).filter((t) => labelShown(t, labels));

/** Every label the tasks carry, once each, sorted. */
export const boardLabels = (tasks: Labelled[]) => [...new Set(tasks.flatMap((t) => t.labels ?? []))].sort();

/**
 * The ticked labels some task still carries. A label a live update took away would hide every card
 * with no chip left to untick it. The filter itself comes back when nothing is dropped, so views
 * that memoise on it are not redone at every render.
 */
export function knownLabels(filter: LabelFilter, tasks: Labelled[]): LabelFilter {
  const carried = (label: string) => tasks.some((t) => t.labels?.includes(label));
  return [...filter].every(carried) ? filter : new Set([...filter].filter(carried));
}

/** Black or white, whichever reads better on `hex` ("#rrggbb"), by WCAG relative luminance. */
export function labelTextColour(hex: string): '#000000' | '#ffffff' {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const channel = parseInt(hex.slice(i, i + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  // Contrast against black, (L + 0.05) / 0.05, beats contrast against white, 1.05 / (L + 0.05), above this.
  return luminance > Math.sqrt(1.05 * 0.05) - 0.05 ? '#000000' : '#ffffff';
}
