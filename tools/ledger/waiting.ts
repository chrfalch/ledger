import { recordOf, stageOf } from './awareness.js';
import { liveClaim, type ClaimClock } from './claims.js';
import { isLiveStart, planProgress } from './format.js';
import { startedByThread } from './parent-thread.js';
import { samePath } from './paths.js';
import { byCodeUnit, keyAndAliases, type LedgerCollection, type LedgerStore } from './store.js';
import { keyOf, locateChild, storedRepoOf, type RepoOf, type Task } from './tasks.js';
import type { Wait } from './views.js';

export { formatWait, type Wait } from './views.js';

const REASON_LENGTH = 80;

const shortThread = (thread: string): string => thread.replace(/^mcp:/, '').slice(0, 8);

function clipped(text: string): string {
  // By code point, so the cut never splits an emoji.
  const points = Array.from(text.replace(/\s+/g, ' ').trim());
  return points.length <= REASON_LENGTH ? points.join('') : `${points.slice(0, REASON_LENGTH - 1).join('').trimEnd()}…`;
}

function reasonOf(task: Task): string {
  const { ledger } = task;
  if (ledger.location.questionOpen !== undefined) return 'asking a question';
  const { current } = planProgress(ledger);
  if (current !== null && current.step.trim() !== '') return clipped(`step ${current.number}: ${current.step}`);
  return clipped(ledger.next) || stageOf(recordOf(task)).stage;
}

/**
 * A slug that a line under ## Children names below a parent: the key of its repo, when the store knows it, and its task,
 * when one is found.
 */
type Below = { slug: string; key: string | undefined; task: Task | undefined };

/**
 * What walks the tree below a parent among `tasks`: each line under ## Children of the parent, then of each task a line
 * names, at any depth and each task once, as `ledger tree run` starts the leaves below a backlog child from the parent's
 * thread. Repos are told by the store, not by git, as a task may run on another machine; that lookup is built once, at
 * the first parent with children, for every parent walked.
 */
function belowFinder(tasks: Task[]): (parent: Task) => Below[] {
  let stored: RepoOf | undefined;
  return (parent) => {
    const { main } = parent;
    if (main === undefined || parent.ledger.children.length === 0) return [];
    const shared = (stored ??= storedRepoOf(tasks));
    const key = keyOf(parent);
    const repoOf: RepoOf = (each) => (samePath(each, main) ? key : shared(each));
    const walked = new Set([parent.file]);
    const below: Below[] = [];
    const walk = (task: Task, at: string): void => {
      for (const line of task.ledger.children) {
        const ref = { slug: line.slug, main: line.main ?? at };
        const found = locateChild(tasks, ref, { slug: task.slug, main: at }, repoOf);
        if (found !== undefined && walked.has(found.file)) continue;
        below.push({ slug: line.slug, key: found === undefined ? repoOf(ref.main) : keyOf(found), task: found });
        if (found === undefined) continue;
        walked.add(found.file);
        walk(found, ref.main);
      }
    };
    walk(parent, main);
    return below;
  };
}

/** The thread and environment of `parent`, which may wait on the tasks below it; none for a retired copy of a parent. */
function waitingThread({ place, ledger: { location } }: Task): { thread: string; environment: string } | undefined {
  const { thread, environment } = location;
  return place === 'archive' || thread === undefined || environment === undefined ? undefined : { thread, environment };
}

/** The tasks among `below` that the thread `thread` on `environment` waits on, by slug. */
function waitsAmong(below: Below[], { thread, environment }: { thread: string; environment: string }, clock: ClaimClock): Wait[] {
  return below
    .flatMap(({ task }) => {
      if (task === undefined || task.place !== 'active' || task.status !== 'active') return [];
      const { thread: own, startedBy, claim } = task.ledger.location;
      const by = startedBy === undefined ? undefined : startedByThread(startedBy);
      if (own === undefined || own === thread || by?.thread !== thread || by.environment !== environment || liveClaim(claim, clock) === undefined) return [];
      return [{ thread: shortThread(own), task: task.slug, reason: reasonOf(task) }];
    })
    .sort((a, b) => byCodeUnit(a.task, b.task));
}

/**
 * What finds the tasks a parent's thread waits on among `tasks`, by slug: each task below the parent that is active with
 * a live claim, runs in a thread of its own, and was started by the parent's thread on the parent's environment. A
 * retired copy of a parent waits on none. Derived on every call, never stored.
 */
export function waitsFinder(tasks: Task[], clock: ClaimClock): (parent: Task) => Wait[] {
  const below = belowFinder(tasks);
  return (parent) => {
    const waiting = waitingThread(parent);
    return waiting === undefined ? [] : waitsAmong(below(parent), waiting, clock);
  };
}

/** The tasks `parent` waits on, as waitsFinder finds them, for a caller that asks about one parent. */
export const waitingOn = (parent: Task, tasks: Task[], clock: ClaimClock): Wait[] => waitsFinder(tasks, clock)(parent);

/** The names of the records of a repo that `records` cannot read, each repo read once. */
function unreadableNames(records: LedgerCollection): (repo: string) => Set<string> {
  const read = new Map<string, Set<string>>();
  return (repo) => {
    let names = read.get(repo);
    if (names === undefined) read.set(repo, (names = new Set(records.unreadable(repo))));
    return names;
  };
}

/**
 * The tasks below `parent`, as belowFinder finds them; or else where the store keeps a record below it that it cannot read
 * and no active task stands for, as such a record may hold a wait: one that a line under ## Children names, by its slug,
 * in the active or backlog records of its repo.
 */
function readableBelow(store: LedgerStore, parent: Task, tasks: Task[]): { below: Below[] } | { unreadable: string } {
  const below = belowFinder(tasks)(parent);
  const aliases = store.aliases.read();
  const collections = [store.active, store.backlog].map((records) => ({ records, unreadable: unreadableNames(records) }));
  for (const { slug, key, task } of below) {
    if (key === undefined || task?.place === 'active') continue;
    for (const repo of keyAndAliases(aliases, key)) {
      for (const { records, unreadable } of collections) if (unreadable(repo).has(slug)) return { unreadable: records.location(repo, slug) };
    }
  }
  return { below };
}

/** The tasks `parent` waits on, as waitingOn finds them; or else where the store keeps a record below it that it cannot read (readableBelow). */
export function knownWaits(store: LedgerStore, parent: Task, tasks: Task[], clock: ClaimClock): { waits: Wait[] } | { unreadable: string } {
  const waiting = waitingThread(parent);
  if (waiting === undefined) return { waits: [] };
  const read = readableBelow(store, parent, tasks);
  return 'unreadable' in read ? read : { waits: waitsAmong(read.below, waiting, clock) };
}

/** The children of a parent still open: the tasks its thread waits on, and those it started that have not claimed their task yet, by slug. */
export type OpenChildren = { waits: Wait[]; starting: string[] };

/**
 * The tasks among `below`, but those in `waits`, that the thread `thread` on `environment` started and that have not
 * claimed their task yet, by slug: each a launch the parent noted, in `launched`, that is still in the backlog, and each
 * whose start that thread reserved and that has neither arrived nor expired.
 */
function startingAmong(below: Below[], { thread, environment }: { thread: string; environment: string }, waits: Wait[], launched: ReadonlySet<string>, now: Date): string[] {
  const waited = new Set(waits.map(({ task }) => task));
  return below
    .flatMap(({ task }) => {
      if (task === undefined || waited.has(task.slug)) return [];
      const { start } = task.ledger.location;
      const reserved = start?.parent?.thread === thread && start.parent.environment === environment && isLiveStart(start, now);
      return reserved || (task.place === 'backlog' && launched.has(task.slug)) ? [task.slug] : [];
    })
    .sort(byCodeUnit);
}

/**
 * The open children of `parent`, as `ledger task waiting` gives them, with `launched` the children its launch notes name;
 * or where the store keeps a record below it that it cannot read (readableBelow). A retired copy of a parent has none.
 */
export function knownOpenChildren(store: LedgerStore, parent: Task, tasks: Task[], clock: ClaimClock, launched: ReadonlySet<string>): OpenChildren | { unreadable: string } {
  const waiting = waitingThread(parent);
  if (waiting === undefined) return { waits: [], starting: [] };
  const read = readableBelow(store, parent, tasks);
  if ('unreadable' in read) return read;
  const waits = waitsAmong(read.below, waiting, clock);
  return { waits, starting: startingAmong(read.below, waiting, waits, launched, clock.now) };
}
