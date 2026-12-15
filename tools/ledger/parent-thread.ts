import type { ChildOf } from './dispatch.js';
import { isReadableSlug, isRepoKeyShape, parseLedger, type Ledger, type StartParent } from './format.js';
import type { HostRecord } from './hosts.js';
import { hostsBelow } from './mailbox-rollout.js';
import { samePath } from './paths.js';
import { repoKey } from './repo-key.js';
import { runEnv } from './run-io.js';
import { keyAndAliases, type LedgerStore } from './store.js';
import type { RepoOf, Task } from './tasks.js';

/** A T3 thread, with the T3 environment of the machine it runs on when known. */
export type T3Thread = { thread: string; environment?: string };

const THREAD_AT = /^([^\s@]+)@([^\s@]+)$/;

/** `<thread>@<environment>`, as `ledger go --from` takes it and the old form of a `- started by:` bullet keeps it; undefined for any other text. */
export function parseThreadAt(text: string): Required<T3Thread> | undefined {
  const [, thread, environment] = THREAD_AT.exec(text) ?? [];
  return thread === undefined || environment === undefined ? undefined : { thread, environment };
}

// @ref LLP 0004#parent-signal-started-by — one parent signal per child, which every message to the parent goes by.

/** A child's parent signal: the parent by slug, and by repo key when the line names one, and the thread of the parent run that started the child. */
type ParentSignal = { key?: string; slug: string } & Required<T3Thread>;

const STARTED_BY = /^(\S+)\/([^\s/]+) (\S+)$/;

/** Whether the new form of `- started by:` holds `key` and `slug` as the parent it names. */
const isParentName = (key: string, slug: string): boolean => !/\s/.test(key) && isRepoKeyShape(key) && isReadableSlug(slug);

/** A `- started by:` value as written: the parent it names in the new form, and the thread in either form; undefined for any other text. */
function readStartedBy(text: string): { parent?: { key: string; slug: string }; thread: Required<T3Thread> } | undefined {
  const [, key, slug, at] = STARTED_BY.exec(text) ?? [];
  if (key === undefined) {
    const thread = parseThreadAt(text);
    return thread === undefined ? undefined : { thread };
  }
  const thread = parseThreadAt(at);
  return thread !== undefined && isParentName(key, slug) ? { parent: { key, slug }, thread } : undefined;
}

/**
 * A `- started by:` value: `<repo key>/<parent slug> <thread>@<environment>`, or the old `<thread>@<environment>`, whose
 * parent is `parent`, the slug of the task's `- parent:` line. Undefined for any other text, and for the old form with
 * no parent.
 */
export function parseStartedBy(text: string, parent: string | undefined): ParentSignal | undefined {
  const read = readStartedBy(text);
  if (read?.parent !== undefined) return { ...read.parent, ...read.thread };
  return read === undefined || parent === undefined ? undefined : { slug: parent, ...read.thread };
}

/** The thread a `- started by:` value names, in either form, whatever parent it names; undefined for any other text. */
export const startedByThread = (text: string): Required<T3Thread> | undefined => readStartedBy(text)?.thread;

/** The `- started by:` value that names `parent` and its thread, in the new form. */
const startedByText = ({ repoKey: key, slug, thread, environment }: StartParent): string => `${key}/${slug} ${thread}@${environment}`;

/** The parent link of a start, when the new form of `- started by:` can hold it; undefined for one it cannot, which names no parent. */
export const readableParentLink = (link: StartParent): StartParent | undefined =>
  isParentName(link.repoKey, link.slug) && parseThreadAt(`${link.thread}@${link.environment}`) !== undefined ? link : undefined;

/**
 * The first ledger commit that reads the new form of `- started by:`. Unset until the parent run starts its children
 * through startTask, so every writer keeps the old form, which every reader takes (LLP 0004 "What parent-signal shipped").
 */
const STARTED_BY_FLOOR: string | undefined = undefined;

/** Whether `records` name a host, and each runs a ledger commit that contains `floor`. */
const allAtFloor = (floor: string, records: HostRecord[]): boolean => records.length > 0 && hostsBelow(floor, records).length === 0;

/**
 * The `- started by:` value for `by`: the new form when `by` names its parent and every host of `records` runs a
 * ledger commit that contains STARTED_BY_FLOOR, as a host before it reads the new form as no signal; else the old form.
 * `records` is read only for the new form, so host records that cannot be read stop no start that writes the old one.
 */
export function startedByLine(by: StartParent | Required<T3Thread>, records: () => HostRecord[]): string {
  const floor = runEnv().LEDGER_TEST_STARTED_BY_FLOOR || STARTED_BY_FLOOR;
  const newForm = 'repoKey' in by && floor !== undefined && allAtFloor(floor, records());
  return newForm ? startedByText(by) : `${by.thread}@${by.environment}`;
}

/** Whether the store files ledgers under `key`, or has it as an alias or the key of one. */
function isKnownKey(store: LedgerStore, aliases: ReadonlyMap<string, string>, key: string): boolean {
  return aliases.has(key) || [...aliases.values()].includes(key) || [store.active, store.backlog, store.archive].some((place) => place.repos().includes(key));
}

/**
 * The parent signal of `task`: its `- started by:` line when that reads and names the parent of its `- parent:` line, by
 * slug, and by repo key, an alias of either resolved, when the line names one and the parent's repo is one the store
 * knows. That repo is the task's own for a line with no main, else the one `repoOf` gives the main, else the main
 * itself, as a repo with no remote goes by its main checkout's path. A parent's main on a machine this one is not gives
 * a key no store knows, such as the path itself, so only the slug counts then. Undefined for any other task, which
 * sends its parent nothing.
 */
export function parentSignal(store: LedgerStore, task: Task, repoOf: RepoOf = repoKey): ParentSignal | undefined {
  const { parent, startedBy } = task.ledger.location;
  if (parent === undefined || startedBy === undefined) return undefined;
  const signal = parseStartedBy(startedBy, parent.slug);
  if (signal?.slug !== parent.slug) return undefined;
  if (signal.key === undefined) return signal;
  const aliases = store.aliases.read();
  const current = (key: string): string => aliases.get(key) ?? key;
  const parentKey = current(parent.main === undefined ? task.repo : (repoOf(parent.main) ?? parent.main));
  if (!isKnownKey(store, aliases, parentKey)) return signal;
  return parentKey === current(signal.key) ? signal : undefined;
}

/**
 * The parent's own `- thread:` and `- environment:`, for a task with a parent signal: what a retire wakes until the wake
 * becomes a message (LLP 0004 "What parent-signal shipped"). Until then a signal of the old form finds the parent as the
 * wake did before parent-signal, a namesake in another repo that lists the task included. Undefined for a task with no
 * signal, or whose parent records no thread.
 */
export function signalledParentThread(store: LedgerStore, task: Task, repoOf: RepoOf = repoKey): T3Thread | undefined {
  const signal = parentSignal(store, task, repoOf);
  if (signal === undefined) return undefined;
  return signal.key === undefined ? parentThread(store, task, repoOf) : threadOf(parentLedgers(store, task, repoOf, signal));
}

/**
 * The parent that `signal`, the parent signal of `task`, names, as a message to it finds it when it is sent: the
 * `- thread:` and `- environment:` it records now, and the address, which is that thread, else the one `signal` names.
 * A recorded thread with no environment is the signal's thread on the signal's environment when it is that thread. One
 * lookup gives both, so the parent's thread a session shows is never another than its address.
 */
export function signalledParent(store: LedgerStore, task: Task, signal: ParentSignal, repoOf: RepoOf = repoKey): { thread?: T3Thread; address: T3Thread } {
  const thread = threadOf(parentLedgers(store, task, repoOf, signal));
  const named = { thread: signal.thread, environment: signal.environment };
  const address = thread === undefined || (thread.environment === undefined && thread.thread === signal.thread) ? named : thread;
  return { ...(thread === undefined ? {} : { thread }), address };
}

/**
 * The live ledgers of the parent of `task`, active, also as the read-only copy of another machine's task, then backlog,
 * as `ledger show` finds them: in the repo of the parent's line, else in any repo. A copy counts only when it is this
 * task's parent: the line names no main, or the copy's own main is that one, or its ## Children lists `task`; so a task
 * of the same slug in another repo never stands in for it (D65). The session hook runs this on every question, so it reads
 * no git per task and no archive; `repoOf` tells the repo of the parent's main, and a caller that must run no git at all
 * passes one that reads the store alone. A `signal` of the new form names the parent's repo, so only that repo and its
 * aliases count, never any other, and a ledger there of the parent's slug is the parent, whatever main and children it
 * records: they may be another machine's paths. A `signal` of the old form names no repo, so beyond the repo of the
 * parent's line only a ledger at the line's main counts: a namesake elsewhere that lists a child of `task`'s slug may be
 * the parent of another tree.
 */
function parentLedgers(store: LedgerStore, task: Task, repoOf: RepoOf, signal?: ParentSignal): Ledger[] {
  const parent = task.ledger.location.parent;
  if (parent === undefined) return [];
  const listsTask = (ledger: Ledger): boolean =>
    ledger.children.some(({ slug, main }) => slug === task.slug && (main === undefined || task.main === undefined || samePath(main, task.main)));
  const atLineMain = (ledger: Ledger): boolean => parent.main !== undefined && ledger.location.main !== undefined && samePath(ledger.location.main, parent.main);
  const isParent = (ledger: Ledger): boolean => parent.main === undefined || atLineMain(ledger) || listsTask(ledger);
  const live = (repos: readonly string[], counts = isParent): Ledger[] =>
    [store.active, store.backlog].flatMap((place) =>
      repos.flatMap((each) =>
        place
          .list(each)
          .filter((stored) => stored.name === parent.slug || stored.text.includes(parent.slug))
          .flatMap((stored) => {
            const ledger = parseLedger(stored.text);
            return (ledger.slug ?? stored.name) === parent.slug && counts(ledger) ? [ledger] : [];
          }),
      ),
    );
  const aliases = store.aliases.read();
  if (signal?.key !== undefined) return live(keyAndAliases(aliases, aliases.get(signal.key) ?? signal.key), () => true);
  const repo = parent.main === undefined ? task.repo : repoOf(parent.main);
  const inRepo = repo === undefined ? [] : live(keyAndAliases(aliases, aliases.get(repo) ?? repo));
  if (inRepo.length > 0 || parent.main === undefined) return inRepo;
  return live([...new Set([...store.active.repos(), ...store.backlog.repos()])], signal === undefined ? isParent : atLineMain);
}

/**
 * `task` as the child of a parent that runs on a known host: the one whose record names the T3 environment of the
 * parent's thread, as a `thread@environment` address names its host (LLP 0004 "Parent signal"). Undefined for a task
 * with no parent, or one whose parent runs in no thread a host record names.
 */
export function childOf(store: LedgerStore, task: Task, repoOf: RepoOf = repoKey): ChildOf | undefined {
  const parent = task.ledger.location.parent;
  const environment = parent === undefined ? undefined : parentThread(store, task, repoOf)?.environment;
  const host = environment === undefined ? undefined : store.hosts.list().find((record) => record.environment === environment)?.host;
  return parent === undefined || host === undefined ? undefined : { slug: task.slug, parent: parent.slug, host };
}

/** The `- thread:` and `- environment:` Location bullets of the first of `ledgers` that names a thread. */
function threadOf(ledgers: Ledger[]): T3Thread | undefined {
  for (const { location } of ledgers) {
    const { thread, environment } = location;
    if (thread !== undefined) return environment === undefined ? { thread } : { thread, environment };
  }
  return undefined;
}

/** The `- thread:` and `- environment:` Location bullets of the parent of `task`, from the first of its live ledgers that names a thread. */
export function parentThread(store: LedgerStore, task: Task, repoOf: RepoOf = repoKey): T3Thread | undefined {
  return threadOf(parentLedgers(store, task, repoOf));
}
