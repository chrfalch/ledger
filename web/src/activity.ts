import type { ActivityEntry } from '../../tools/ledger/activity-log.ts';
import type { BoardTask, TaskBoard } from '../../tools/ledger/board.ts';
import { stateShown, type StateFilter } from './cardstate.ts';
import { taskShown, viewTasks, type LabelFilter } from './labelfilter.ts';
import type { Machine } from './machines.ts';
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

const identityOf = ({ v, at, repo, slug, source, command, exit, result, host }: ActivityEntry) => JSON.stringify([v, at, repo, slug, source, command, exit, result, host]);

/**
 * The list after `event`. A reconnect's hello holds the server's last entries only, so the entries held from before its
 * oldest are kept ahead of it; one of the same time as its oldest is kept unless the hello holds it too, as a run's
 * entries share a time and the hello may start among them.
 */
export function activityAfter(entries: readonly ActivityEntry[], event: ActivityEvent): readonly ActivityEntry[] {
  if (event.type === 'entry') return isActivityEntry(event.entry) ? [...entries, event.entry].slice(-ACTIVITY_CAP) : entries;
  if (!Array.isArray(event.entries)) return [];
  const hello = event.entries.filter(isActivityEntry);
  const oldest = hello[0]?.at;
  if (oldest === undefined) return [];
  const resent = new Set(hello.map(identityOf));
  const earlier = entries.filter((e) => e.at <= oldest && !resent.has(identityOf(e)));
  return [...earlier, ...hello].slice(-ACTIVITY_CAP);
}

/** The key of the board that lists the tasks of a repo key; see `boardRepoOf`. */
export type RepoOf = (repo: string) => string;

/**
 * The key of the board that lists the tasks of `repo`: `repo` itself, or the board's key where `repo` is an old key that
 * some of the board's tasks are still filed under, as an entry of such a task names it. A key no board knows stays.
 */
export function boardRepoOf(boards: Record<string, Pick<TaskBoard, 'aliases'>>): RepoOf {
  const current = new Map(Object.entries(boards).flatMap(([key, { aliases = [] }]) => aliases.map((alias) => [alias, key] as const)));
  return (repo) => (Object.hasOwn(boards, repo) ? repo : (current.get(repo) ?? repo));
}

/** The entries of the selected task of this repo, while the filter is on and a task is selected; else all of them. */
export function shownActivity(
  entries: readonly ActivityEntry[],
  { repo, selected, onlySelected, repoOf }: { repo: string; selected: string | undefined; onlySelected: boolean; repoOf: RepoOf },
) {
  if (!onlySelected || selected === undefined) return entries;
  return entries.filter((e) => e.slug === selected && repoOf(e.repo) === repo);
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

/** The name the console calls a machine by, from its host label; see `machineNames`. */
export type MachineName = (host: string) => string;

/** A machine goes by its short name; one without, or not in `machines`, by its host label. */
export function machineNames(machines: readonly Pick<Machine, 'host' | 'shortName'>[] = []): MachineName {
  const short = new Map(machines.flatMap(({ host, shortName }) => (shortName ? [[host, shortName] as const] : [])));
  return (host) => short.get(host) ?? host;
}

export interface EntryLine {
  time: string;
  /** Set only when the entry is of another repo than the one shown. */
  repo: string | undefined;
  slug: string;
  /** The machine that ran the command, where the entry names it; a sync names its machine in `action` instead. */
  machine?: string;
  action: string;
  sync: boolean;
  failed: boolean;
  result: string;
}

export function entryLine(entry: ActivityEntry, repo: string, repoOf: RepoOf, nameOf: MachineName = machineNames()): EntryLine {
  const sync = entry.source === 'sync';
  const entryRepo = repoOf(entry.repo);
  const machine = entry.host ? nameOf(entry.host) : undefined;
  return {
    time: clockTime(entry.at),
    repo: entryRepo === repo ? undefined : entryRepo,
    slug: entry.slug,
    ...(sync || machine === undefined ? {} : { machine }),
    action: sync ? (machine ? `⇣ sync from ${machine}` : '⇣ sync') : entry.command,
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
export const onBoard = (entry: ActivityEntry, keys: ReadonlySet<string>, repoOf: RepoOf) => keys.has(taskKey(repoOf(entry.repo), entry.slug));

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
