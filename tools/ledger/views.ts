import stringWidth from 'string-width';
import { plainLine } from './format.js';
import { withLabels, type PaintLabels } from './labels.js';
import { repoKey, repoLabel } from './repo-key.js';
import { plainName, type TaskNamer } from './task-link.js';
import { inRepo, keyOf, parentProgress, storedRepoOf, type ChildView, type RepoOf, type ParentProgress, type Task } from './tasks.js';

const TEXT_WIDTH = 80;

const pad = (text: string, width: number): string => text + ' '.repeat(Math.max(0, width - stringWidth(text)));

/** One line per row, header first, each column as wide as its widest cell. */
export function table(header: string[], rows: string[][]): string[] {
  const lines = [header, ...rows];
  const widths = header.map((_, column) => Math.max(...lines.map((row) => stringWidth(row[column] ?? ''))));
  return lines.map((row) => widths.map((width, column) => pad(row[column] ?? '', width)).join('  ').trimEnd());
}

function truncate(text: string, width = TEXT_WIDTH): string {
  if (stringWidth(text) <= width) return text;
  let kept = '';
  for (const { segment } of new Intl.Segmenter().segment(text)) {
    if (stringWidth(`${kept}${segment}…`) > width) break;
    kept += segment;
  }
  return `${kept}…`;
}

export const heading = (...parts: string[]): string => parts.join(' · ');

export const plural = (count: number, one: string, many = `${one}s`): string => `${count} ${count === 1 ? one : many}`;

export const progressText = ({ started, open }: ParentProgress): string => `in progress (${started} of ${plural(open, 'open child', 'open children')} started)`;

/**
 * A task below a parent that the parent's thread waits on: the task's thread, short; its slug; and what it is doing. It
 * is here, not in waiting.ts, so that the views can write one without importing what finds it, which imports them.
 */
export type Wait = { thread: string; task: string; reason: string };

/** What the views of a task are given to show its waits by; this one finds none. */
export type WaitsOf = (task: Task) => Wait[];
export const noWaits: WaitsOf = () => [];

export const formatWait = ({ thread, task, reason }: Wait): string => `⏳ waiting for ${thread}/${task} doing ${reason}`;

/** A task below a parent that the parent's thread started, and that has not claimed its task yet. */
export const formatStartWait = (task: string): string => `⏳ waiting for ${task} to start`;

export const waitsText = (waits: readonly Wait[]): string => waits.map(formatWait).join('; ');

/** The first wait and how many more, for a surface with room for one. */
export const firstWaitText = ([first, ...more]: readonly Wait[]): string =>
  first === undefined ? '' : `${formatWait(first)}${more.length === 0 ? '' : ` +${more.length}`}`;

/** `a`, `a and b`, `a, b and c`. */
export const joined = (parts: string[]): string => (parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`);

const localDate = (ms: number): string => {
  const date = new Date(ms);
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((part) => String(part).padStart(2, '0')).join('-');
};

/** A parent in another repo is named with that repo's label. */
function parentCell(task: Task, name: TaskNamer): string {
  const parent = task.ledger.location.parent;
  if (parent === undefined) return '';
  if (parent.main === undefined) return name(parent.slug, keyOf(task));
  const key = repoKey(parent.main);
  return `${name(parent.slug, key)} (${repoLabel(key)})`;
}

/** The listed task that `task` names as its parent: a live one before an archive copy. */
function listedParent(task: Task, tasks: Task[], repoOf: RepoOf): Task | undefined {
  const parent = task.ledger.location.parent;
  if (parent === undefined) return undefined;
  const main = parent.main ?? task.main;
  const named = tasks.filter((other) => other !== task && other.slug === parent.slug && (main === undefined ? other.repo === task.repo : inRepo(other, main, repoOf)));
  return named.find(({ place }) => place !== 'archive') ?? named[0];
}

/**
 * `tasks` with each child task right after its parent, active children first, and `depth` levels below the top. A task
 * whose parent is not listed stays at the top, in the order of `tasks`; so does a task in a cycle.
 */
function familyOrder(tasks: Task[], repoOf: RepoOf): { task: Task; depth: number }[] {
  const parents = new Map(tasks.map((task) => [task, listedParent(task, tasks, repoOf)]));
  const isActive = (task: Task): number => Number(task.status === 'active');
  const rows: { task: Task; depth: number }[] = [];
  const placed = new Set<Task>();
  const place = (task: Task, depth: number): void => {
    if (placed.has(task)) return;
    placed.add(task);
    rows.push({ task, depth });
    const children = tasks.filter((child) => parents.get(child) === task).sort((a, b) => isActive(b) - isActive(a));
    for (const child of children) place(child, depth + 1);
  };
  for (const task of tasks) if (parents.get(task) === undefined) place(task, 0);
  for (const task of tasks) place(task, 0);
  return rows;
}

const nestedName = (slug: string, depth: number): string => (depth === 0 ? slug : `${'  '.repeat(depth - 1)}↳ ${slug}`);

/**
 * `tasks` as a table; `all` is every known task, retired ones too, which the children of a parent are found among. `copies`
 * gives the archive copy of each backlog task that is a leftover copy of a retired task. A task on one of the
 * `offlineHosts` adds host offline to its status, and one whose start ran out before it arrived, as `startExpired` tells
 * (isReleasedStart), adds start expired. A parent that waits on a task below it shows its waits in place of its next step,
 * which it cannot take while it waits.
 */
export function listView(
  tasks: Task[],
  all: Task[],
  paint: PaintLabels,
  startExpired: (task: Task) => boolean,
  copies: ReadonlyMap<Task, Task> = new Map(),
  offlineHosts: ReadonlySet<string> = new Set(),
  name: TaskNamer = plainName,
  waitsOf: WaitsOf = noWaits,
): string {
  if (tasks.length === 0) return 'No live tasks. Retired tasks are listed by: ledger task archive';
  const progress = new Map(
    tasks.flatMap((task) => {
      const found = parentProgress(task, task.main, all);
      return found === undefined ? [] : [[task, found] as const];
    }),
  );
  const count = (status: string): number => tasks.filter((task) => task.status === status && !progress.has(task)).length;
  const someHave = (['blocked', 'waiting', 'done', 'lost'] as const).flatMap((status) => (count(status) > 0 ? [`${count(status)} ${status}`] : []));
  const inProgress = progress.size === 0 ? [] : [`${progress.size} in progress`];
  const counts = [`${count('active')} active`, `${count('parked')} parked`, ...someHave, ...inProgress, `${count('backlog')} backlog`];
  // A task of another machine names that machine; one of this machine whose worktree is gone gets the footnote, unless it is marked lost.
  const isGone = ({ elsewhere, host, status }: Task): boolean => elsewhere === true && host === undefined && status !== 'lost';
  const placed = (task: Task): string => {
    const found = progress.get(task);
    const shown = found === undefined ? task.status : progressText(found);
    if (task.host !== undefined) return `${shown} on ${task.host}${offlineHosts.has(task.host) ? ` — host offline (${task.host})` : ''}`;
    return isGone(task) ? `${shown}*` : copies.has(task) ? `${shown}†` : shown;
  };
  const status = (task: Task): string => `${placed(task)}${startExpired(task) ? ' — start expired' : ''}`;
  // The store knows the mains of other machines; git still knows a main here that only retired tasks name.
  const stored = storedRepoOf(all);
  const nextCell = (task: Task): string => {
    const waits = waitsOf(task);
    return waits.length === 0 ? truncate(task.ledger.next) : waitsText(waits);
  };
  const rows = familyOrder(tasks, (main) => stored(main) ?? repoKey(main)).map(({ task, depth }) => [repoLabel(task.repo), withLabels(nestedName(name(task.slug, keyOf(task)), depth), task.ledger.location.labels, paint), status(task), parentCell(task, name), localDate(task.mtimeMs), nextCell(task)]);
  const leftovers = tasks.flatMap((task) => {
    const copy = copies.get(task);
    return copy === undefined ? [] : [`† ${name(task.slug, keyOf(task))} is a leftover copy of the retired task ${copy.name}. Delete it with: ledger task discard ${task.slug}`];
  });
  const note = [...(tasks.some(isGone) ? ['* its worktree is not on this machine'] : []), ...leftovers];
  return [heading('Task ledgers', `${plural(tasks.length, 'task')}: ${counts.join(', ')}`), '', ...table(['repo', 'task', 'status', 'parent', 'updated', 'next'], rows), ...(note.length === 0 ? [] : ['', ...note])].join('\n');
}

export type ArchiveRow = { task: Task; match?: string };

/** The first `- branch:` line as written, a placeholder included, as the old archive reader showed it. */
export const writtenBranch = (task: Task): string =>
  task.ledger.lines.map((line) => /^- branch:[ \t]*(.*)$/.exec(plainLine(line))?.[1].trim()).find((branch) => branch !== undefined) ?? '';

/** `repo` is undefined for the archive of every repo, which adds a repo column. */
export function archiveView(rows: ArchiveRow[], repo: string | undefined, term: string, folder: string, paint: PaintLabels): string {
  if (rows.length === 0) return term ? `No archived ledger in ${folder} contains "${term}".` : `No archived ledgers in ${folder}.`;
  const contains = term ? ` that contain${rows.length === 1 ? 's' : ''} "${term}"` : '';
  const count = `${plural(rows.length, 'ledger')}${contains}${rows.length === 1 ? '' : ', newest first'}`;
  const header = ['date', ...(repo === undefined ? ['repo'] : []), 'task', 'branch', 'goal', ...(term ? ['match'] : [])];
  const cells = rows.map(({ task, match }) => [
    task.archived ?? '',
    ...(repo === undefined ? [repoLabel(task.repo)] : []),
    withLabels(task.slug, task.ledger.location.labels, paint),
    writtenBranch(task),
    truncate(task.ledger.goal),
    ...(term ? [truncate(match ?? '')] : []),
  ]);
  return [heading('Archived ledgers', repo === undefined ? 'every repo' : repoLabel(repo), count), '', ...table(header, cells)].join('\n');
}

/** A child in another repo is named `<slug>@<main>`, the form `ledger tree` takes. */
const childName = (child: ChildView, parentMain: string): string => (child.main === parentMain ? child.slug : `${child.slug}@${child.main}`);

export function parentView(parent: Task, parentMain: string, children: ChildView[], paint: PaintLabels, progress?: ParentProgress, waits: readonly Wait[] = []): string {
  if (children.length === 0) return `${parent.slug} has no child tasks.`;
  const active = children.filter(({ status }) => status === 'active').length;
  const rows = children.flatMap((child) => [
    [withLabels(childName(child, parentMain), child.labels, paint), child.status, truncate(child.next)],
    ...child.report.map((line) => ['', '', line.trimEnd()]),
  ]);
  return [
    heading(`Parent task ${parent.slug}`, `${plural(children.length, 'child', 'children')}, ${active} active`, ...(progress === undefined ? [] : [progressText(progress)])),
    ...waits.map(formatWait),
    ...(parent.ledger.goal ? [parent.ledger.goal] : []),
    '',
    ...table(['task', 'status', 'next'], rows),
  ].join('\n');
}
