import type { ActivityEntry } from '../../tools/ledger/activity-log.ts';
import type { BoardTask } from '../../tools/ledger/board.ts';
import { stateShown, type StateFilter } from './cardstate.ts';
import { taskShown, viewTasks, type LabelFilter } from './labelfilter.ts';
import type { StatusFilter } from './statusfilter.ts';
import { taskTree, type TreeEntry, type TreeTask } from './tree.ts';
import type { TaskTab } from './urlstate.ts';

export type { ActivityEntry };

/** The most entries the page holds; the server's hello sends at most 200, so this keeps a long session's tail too. */
export const ACTIVITY_CAP = 500;

const isText = (value: unknown): value is string => typeof value === 'string';

/** An entry this page can show; anything else from the stream is dropped. */
export function isActivityEntry(value: unknown): value is ActivityEntry {
  if (typeof value !== 'object' || value === null) return false;
  const e = value as Record<string, unknown>;
  return (
    e.v === 1 &&
    isText(e.at) &&
    !Number.isNaN(Date.parse(e.at)) &&
    isText(e.repo) &&
    isText(e.slug) &&
    e.slug !== '' &&
    (e.source === 'command' || e.source === 'sync') &&
    isText(e.command) &&
    Number.isInteger(e.exit) &&
    isText(e.result) &&
    (e.host === undefined || isText(e.host))
  );
}

/** `hello` carries the whole recent list, on every reconnect too; `entry` is one `activity` event. */
export type ActivityEvent = { type: 'hello'; entries: unknown } | { type: 'entry'; entry: unknown };

export function activityAfter(entries: readonly ActivityEntry[], event: ActivityEvent): readonly ActivityEntry[] {
  if (event.type === 'hello') return Array.isArray(event.entries) ? event.entries.filter(isActivityEntry).slice(-ACTIVITY_CAP) : [];
  return isActivityEntry(event.entry) ? [...entries, event.entry].slice(-ACTIVITY_CAP) : entries;
}

/** The entries of the selected task of this repo, while the filter is on and a task is selected; else all of them. */
export function shownActivity(entries: readonly ActivityEntry[], { repo, selected, onlySelected }: { repo: string; selected: string | undefined; onlySelected: boolean }) {
  if (!onlySelected || selected === undefined) return entries;
  return entries.filter((e) => e.repo === repo && e.slug === selected);
}

const twoDigits = (n: number) => String(n).padStart(2, '0');

/** The local time of day, as a terminal prints it. */
export function clockTime(at: string) {
  const time = new Date(at);
  return [time.getHours(), time.getMinutes(), time.getSeconds()].map(twoDigits).join(':');
}

const dayOf = (time: Date) => time.toDateString();

/** Whether a line naming the day goes before this entry: lines show only the time, so a day other than today needs one. */
export function startsDay(at: string, previousAt: string | undefined, now: Date) {
  return dayOf(new Date(at)) !== dayOf(previousAt === undefined ? now : new Date(previousAt));
}

export interface EntryLine {
  time: string;
  /** Set only when the entry is of another repo than the one shown. */
  repo: string | undefined;
  slug: string;
  action: string;
  sync: boolean;
  failed: boolean;
  result: string;
}

export function entryLine(entry: ActivityEntry, repo: string): EntryLine {
  const sync = entry.source === 'sync';
  return {
    time: clockTime(entry.at),
    repo: entry.repo === repo ? undefined : entry.repo,
    slug: entry.slug,
    action: sync ? (entry.host ? `⇣ sync from ${entry.host}` : '⇣ sync') : entry.command,
    sync,
    failed: entry.exit !== 0,
    result: entry.result,
  };
}

/** Within a few pixels counts as the end, as zoom and fractional scroll positions rarely land on it exactly. */
export function atEnd({ scrollTop, scrollHeight, clientHeight }: { scrollTop: number; scrollHeight: number; clientHeight: number }) {
  return scrollHeight - scrollTop - clientHeight <= 4;
}

/** Entries are timestamped in ISO UTC, so a later one sorts after as text. */
export function unseenCount(entries: readonly ActivityEntry[], seenAt: string | undefined) {
  return seenAt === undefined ? entries.length : entries.filter((e) => e.at > seenAt).length;
}

/**
 * The activity, outside React state, so an entry re-renders only the console that reads it and not every view;
 * `entries` and `subscribe` fit `useSyncExternalStore`.
 */
export class ActivityStore {
  #entries: readonly ActivityEntry[] = [];
  readonly #listeners = new Set<() => void>();

  entries = () => this.#entries;

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  };

  receive(event: ActivityEvent) {
    const next = activityAfter(this.#entries, event);
    if (next === this.#entries) return;
    this.#entries = next;
    for (const listener of this.#listeners) listener();
  }
}

// JSON, so no repo and slug run together into another pair's key.
const taskKey = (repo: string, slug: string) => JSON.stringify([repo, slug]);

/** Every task of every board, as `onBoard` looks them up. */
export function boardKeys(boards: Record<string, { tasks: readonly { slug: string }[] }>): ReadonlySet<string> {
  return new Set(Object.entries(boards).flatMap(([repo, { tasks }]) => tasks.map((t) => taskKey(repo, t.slug))));
}

/** Whether the entry's task is on its repo's board, so selecting it shows something. */
export const onBoard = (entry: ActivityEntry, keys: ReadonlySet<string>) => keys.has(taskKey(entry.repo, entry.slug));

export interface ViewFilters {
  parent: string | undefined;
  status: StatusFilter;
  state: StateFilter;
  labels: LabelFilter;
}

type FilteredTask = TreeTask & Parameters<typeof stateShown>[0] & Pick<BoardTask, 'pastLimit'>;

const inForest = (nodes: readonly TreeEntry<TreeTask>[], slug: string): boolean =>
  nodes.some((n) => n.kind === 'task' && (n.task.slug === slug || inForest(n.children, slug)));

/**
 * Whether the view's filters leave the task's card out, by the same rules the views use. The graph's folded done tasks
 * and collapsed nests are its own state, not filters, so they are not counted.
 */
export function filteredOut<T extends FilteredTask>(tasks: T[], slug: string, view: TaskTab, { parent, status, state, labels }: ViewFilters) {
  if (view === 'tree') return !inForest(taskTree(tasks, { filter: status, labels }), slug);
  return !viewTasks(tasks, 'board', parent).some((t) => t.slug === slug && taskShown(t, status, labels) && stateShown(t, state));
}

/** The localStorage key of the console's open state and height. */
export const CONSOLE_KEY = 'ledger-activity-console';

export const CONSOLE_MIN_HEIGHT = 72;

export interface ConsolePrefs {
  open: boolean;
  /** The list's height in CSS pixels. */
  height: number;
}

const DEFAULT_PREFS: ConsolePrefs = { open: false, height: 180 };

export function readConsolePrefs(stored: string | null): ConsolePrefs {
  let read: unknown;
  try {
    read = JSON.parse(stored ?? 'null');
  } catch {
    return DEFAULT_PREFS;
  }
  if (typeof read !== 'object' || read === null) return DEFAULT_PREFS;
  const { open, height } = read as Record<string, unknown>;
  return {
    open: typeof open === 'boolean' ? open : DEFAULT_PREFS.open,
    height: typeof height === 'number' && Number.isFinite(height) ? height : DEFAULT_PREFS.height,
  };
}

/** The tallest the list may be in a view `available` pixels tall, beside `chrome` pixels of bar and grip, so most of the view stays the view. */
export const consoleMaxHeight = (available: number, chrome: number) => Math.max(0, Math.round(available * 0.7 - chrome));

export const clampHeight = (height: number, available: number, chrome: number) =>
  Math.round(Math.min(Math.max(height, CONSOLE_MIN_HEIGHT), consoleMaxHeight(available, chrome)));
