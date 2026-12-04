import type { BoardTask } from '../../tools/ledger/board.ts';
import { taskShown, type LabelFilter } from './labelfilter.ts';
import { columnOfStatus, type StatusFilter } from './statusfilter.ts';

export type TreeTask = Pick<BoardTask, 'slug' | 'status' | 'column' | 'updated' | 'parent' | 'children' | 'labels'>;

export interface TaskNode<T extends TreeTask> {
  kind: 'task';
  task: T;
  /** Kept only because a task under it matches the filter. */
  context: boolean;
  children: TreeEntry<T>[];
}

/** A child with no card on this board: a task of another repo (`repo` set), or one the board leaves out. */
export interface OtherChild {
  kind: 'other';
  slug: string;
  status: string;
  repo: string | null;
}

export type TreeEntry<T extends TreeTask> = TaskNode<T> | OtherChild;

const newestFirst = (a: TreeTask, b: TreeTask) => b.updated.localeCompare(a.updated) || a.slug.localeCompare(b.slug);
const liveFirst = (a: TreeTask, b: TreeTask) => Number(a.column === 'retired') - Number(b.column === 'retired') || newestFirst(a, b);

// every task once, under its parent; a task whose parent is not shown here starts a tree of its own
/**
 * The board's tasks as a forest. A node's children come in the order of its `children` list, then any
 * it does not list, updated last first. With a status `filter` or `labels`, a task that does not
 * pass both stays, as context, only when a task under it does.
 */
export function taskTree<T extends TreeTask>(
  tasks: T[],
  { filter = new Set(), labels = new Set() }: { filter?: StatusFilter; labels?: LabelFilter } = {},
): TaskNode<T>[] {
  const onBoard = new Set(tasks.map((t) => t.slug));
  const parentOf = (task: T) => (task.parent && !task.parent.elsewhere ? task.parent.slug : undefined);
  const kidsOf = new Map<string, T[]>();
  for (const task of tasks) {
    const parent = parentOf(task);
    if (parent) kidsOf.set(parent, [...(kidsOf.get(parent) ?? []), task]);
  }
  const placed = new Set<string>();

  const place = (task: T): TaskNode<T> => {
    placed.add(task.slug);
    const kids = kidsOf.get(task.slug) ?? [];
    const unplaced = (kid: T | undefined): kid is T => !!kid && !placed.has(kid.slug);
    const children: TreeEntry<T>[] = [];
    for (const child of task.children) {
      if (child.repo === null && onBoard.has(child.slug)) {
        const kid = kids.find((k) => k.slug === child.slug);
        if (unplaced(kid)) children.push(place(kid));
      } else {
        children.push({ kind: 'other', ...child });
      }
    }
    const listed = new Set(task.children.filter((c) => c.repo === null).map((c) => c.slug));
    for (const kid of kids.filter((k) => !listed.has(k.slug)).sort(newestFirst)) if (unplaced(kid)) children.push(place(kid));
    return { kind: 'task', task, context: false, children };
  };

  const isRoot = (task: T) => !onBoard.has(parentOf(task) ?? '');
  const forest = tasks.filter(isRoot).map(place);
  // Only a cycle of parents leaves a task unplaced; its newest live task then starts the tree.
  for (const task of [...tasks].sort(liveFirst)) if (!placed.has(task.slug)) forest.push(place(task));
  const matches = (task: Filtered) => taskShown(task, filter, labels);
  return forest.sort((a, b) => liveFirst(a.task, b.task)).flatMap((node) => keep(node, matches));
}

type Filtered = Pick<TreeTask, 'column' | 'labels'>;

// a leaf with no card here carries no labels, so a label filter drops it
function keep<T extends TreeTask>(node: TaskNode<T>, matches: (task: Filtered) => boolean): TaskNode<T>[] {
  const children = node.children.flatMap((child): TreeEntry<T>[] =>
    child.kind === 'task' ? keep(child, matches) : matches({ column: columnOfStatus(child.status) }) ? [child] : [],
  );
  const shown = matches(node.task);
  return shown || children.length > 0 ? [{ ...node, context: !shown, children }] : [];
}
