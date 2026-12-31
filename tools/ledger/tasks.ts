import path from 'node:path';
import { fail, Failure, needsOperator } from './failure.js';
import { exists, isFolder, type TimedText } from './files.js';
import { isReadableSlug, parseLedger, serializeLedger, type Child, type Dependency, type Ledger, type Location, type StatusValue, type TaskRef } from './format.js';
import { mainCheckout, remoteUrls, worktrees, type Worktree } from './git.js';
import { checkoutNamedBy } from './hosts.js';
import { mainOfTaskWorktree, parseArchiveName, samePath } from './paths.js';
import { parseRecord } from './record.js';
import { repoKey } from './repo-key.js';
import { isFolderHere, isRepoPath, keysNamed, repoList } from './repo-name.js';
import { keyAndAliases, readable, type LedgerStore, type StoredLedger } from './store.js';

export type Place = 'active' | 'backlog' | 'archive';
export type TaskStatus = 'active' | StatusValue | 'lost' | 'backlog' | 'retired';

/** One task ledger. `main` is unknown for a backlog or archive ledger that does not name it. */
export type Task = {
  slug: string;
  /** The key the ledger is filed under. */
  repo: string;
  /** The key `repo` is an alias of, for a ledger still filed under an old key. */
  currentRepo?: string;
  /** Every key a checkout of the task's repo may have: its key now and each old key that is an alias of it. */
  repoKeys: readonly string[];
  main?: string;
  /** The store's location of the ledger. */
  file: string;
  /** The store's name of the ledger: the slug of an active or backlog ledger, the archive name of a copy. */
  name: string;
  /** The linked worktree of an active task. */
  worktree?: string;
  /** An active task whose worktree is not on this machine: one of another machine, or one whose worktree is gone. */
  elsewhere?: true;
  /** The machine an elsewhere task is on, when that is not this one: its record's host, or UNKNOWN_HOST for a record with none. */
  host?: string;
  place: Place;
  status: TaskStatus;
  /** The branch checked out in an active task's worktree; for a backlog or archive ledger, its Location branch. */
  branch?: string;
  /** The archive date from the file name. */
  archived?: string;
  ledger: Ledger;
  mtimeMs: number;
  birthtimeMs: number;
};

export type ChildStatus = TaskStatus | 'missing';
export type ChildView = { slug: string; main: string; status: ChildStatus; labels: readonly string[]; next: string; report: readonly string[] };

type Found = {
  file: string;
  name: string;
  place: Place;
  repo: string;
  aliases: ReadonlyMap<string, string>;
  fallbackSlug: string;
  mainOf: (ledger: Ledger) => string | undefined;
  branch?: string;
  worktree?: string;
  elsewhere?: boolean;
  host?: string;
};

/** The status of an active task with `ledger`. */
export const activeStatus = ({ location }: Ledger): TaskStatus => (location.lost ? 'lost' : (location.status?.value ?? 'active'));

export const taskStatus = (place: Place, ledger: Ledger): TaskStatus => (place === 'archive' ? 'retired' : place === 'backlog' ? 'backlog' : activeStatus(ledger));

function toTask({ file, name, place, repo, aliases, fallbackSlug, mainOf, branch, worktree, elsewhere, host }: Found, { text, mtimeMs, birthtimeMs }: TimedText): Task {
  const ledger = parseLedger(text);
  const currentRepo = aliases.get(repo);
  const status = taskStatus(place, ledger);
  const main = mainOf(ledger);
  const knownBranch = branch ?? ledger.location.branch;
  const archived = place === 'archive' ? parseArchiveName(name)?.date : undefined;
  return {
    slug: ledger.slug ?? fallbackSlug,
    repo,
    ...(currentRepo === undefined ? {} : { currentRepo }),
    repoKeys: keyAndAliases(aliases, currentRepo ?? repo),
    ...(main === undefined ? {} : { main }),
    file,
    name,
    ...(worktree === undefined ? {} : { worktree }),
    ...(elsewhere ? { elsewhere: true } : {}),
    ...(host === undefined ? {} : { host }),
    place,
    status,
    ...(knownBranch === undefined ? {} : { branch: knownBranch }),
    ...(archived === undefined ? {} : { archived }),
    ledger,
    mtimeMs,
    birthtimeMs,
  };
}

export function backlogTasks(store: LedgerStore): Task[] {
  const aliases = store.aliases.read();
  return store.backlog
    .repos()
    .flatMap((repo) => store.backlog.list(repo))
    .map((entry) =>
      toTask({ file: entry.location, name: entry.name, place: 'backlog', repo: entry.repo, aliases, fallbackSlug: entry.name, mainOf: ({ location }) => location.main }, entry),
    );
}

/** Archived ledgers, of one repo, those under its aliases included, or of all. The slug is the title's; old copies were named after the branch. */
export function archivedTasks(store: LedgerStore, repo?: string): Task[] {
  const aliases = store.aliases.read();
  const mainOf = ({ location: { main, worktree } }: Ledger): string | undefined => main ?? (worktree === undefined ? undefined : mainOfTaskWorktree(worktree));
  return (repo === undefined ? store.archive.repos() : keyAndAliases(aliases, repo))
    .flatMap((name) => store.archive.list(name))
    .map((entry) => {
      const fallbackSlug = parseArchiveName(entry.name)?.slug ?? entry.name;
      return toTask({ file: entry.location, name: entry.name, place: 'archive', repo: entry.repo, aliases, fallbackSlug, mainOf }, entry);
    });
}

/** Archive copies, by the <date>-<name> they are named: by date, then by the -N a later copy of one day gets. */
export const newestCopyFirst = (a: Pick<Task, 'name'>, b: Pick<Task, 'name'>): number =>
  (parseArchiveName(b.name)?.date ?? '').localeCompare(parseArchiveName(a.name)?.date ?? '') || b.name.localeCompare(a.name, 'en', { numeric: true });

/** The archive copies of `slug` among `archived`, newest first. */
const copiesOf = (archived: Task[], slug: string): Task[] => [...withSlug(archived, slug)].sort(newestCopyFirst);

/** The archive copies of `slug` in the repo whose key or old key is `repo`, under every key of it, newest first. */
export const archiveCopiesOf = (store: LedgerStore, repo: string, slug: string): Task[] => copiesOf(archivedTasks(store, store.aliases.read().get(repo) ?? repo), slug);

const REVIVED = /^\d{4}-\d{2}-\d{2} revived (\S+)$/;

/** The note `ledger task new --revive` adds to the new task: the archive copy whose slug it takes up again. */
export const revivedNote = (date: string, copy: string): string => `${date} revived ${copy}`;

/** The archive copy a note that `revivedNote` wrote names. */
export const revivedCopy = (note: string): string | undefined => REVIVED.exec(note)?.[1];

/** Whether `ledger notes remove note` takes `note`: it refuses a copied heading and the note that a task revived an archive copy. */
export const removableNote = (note: string): boolean => !note.startsWith('#') && revivedCopy(note) === undefined;

/**
 * `newest`, the newest archive copy of a backlog ledger's slug in its repo, unless the ledger's `notes` say it revived
 * that copy. A backlog ledger of a retired slug is otherwise a copy that a stuck sync brought back, not a new task.
 */
export const leftoverOf = <Copy extends Pick<Task, 'name'>>(notes: readonly string[], newest: Copy | undefined): Copy | undefined =>
  newest !== undefined && !notes.some((note) => revivedCopy(note) === newest.name) ? newest : undefined;

const notesOf = ({ ledger }: Task): string[] => parseRecord(serializeLedger(ledger)).notes;

/** The archive copy whose slug `task` took up again, as the last note revivedNote wrote names it; undefined for a task that revived none. */
export const revivedFrom = (task: Task): string | undefined => notesOf(task).flatMap((note) => revivedCopy(note) ?? []).at(-1);

/** The archive copy the backlog task `task` is a leftover copy of, if it is one. */
export const retiredCopyOf = (store: LedgerStore, task: Task): Task | undefined => leftoverOf(notesOf(task), archiveCopiesOf(store, keyOf(task), task.slug)[0]);

/** `retiredCopyOf` of each backlog task of `tasks`, from the archive copies `tasks` holds. */
export function retiredCopies(tasks: Task[]): Map<Task, Task> {
  const archived = tasks.filter(({ place }) => place === 'archive');
  return new Map(
    tasks.flatMap((task) => {
      const copy = task.place === 'backlog' ? leftoverOf(notesOf(task), copiesOf(archived, task.slug).find((each) => keyOf(each) === keyOf(task))) : undefined;
      return copy === undefined ? [] : [[task, copy] as const];
    }),
  );
}

/** The checkout of a clone that is `folder`, with its branch; from one worktree listing per clone, however often asked. */
function checkoutFinder(): (main: string, folder: string) => Worktree | undefined {
  const listed = new Map<string, Worktree[]>();
  return (main, folder) => {
    const checkouts = listed.get(main) ?? worktrees(main);
    listed.set(main, checkouts);
    return checkouts.find(({ path: checkout }) => samePath(checkout, folder));
  };
}

/** How a task names the machine of an active record that names none, as one from before records named their host. */
export const UNKNOWN_HOST = 'unknown host';

/** Without `checkoutOf`, active records become tasks from the store and the file system alone, with no git call. */
type ActiveContext = { aliases: ReadonlyMap<string, string>; checkoutOf?: ReturnType<typeof checkoutFinder>; host: string | undefined; ownHosts: ReadonlySet<string> };

/**
 * Whether the move that `location` marks handed its task to this machine: its host is one of this machine's labels. A
 * machine with no host label is never the one a move names, as its ledger go would not take the task up.
 */
const isMovedHere = (location: Location, host: string | undefined, ownHosts: ReadonlySet<string> | undefined): boolean =>
  location.moved !== undefined && location.host !== undefined && host !== undefined && (location.host === host || (ownHosts?.has(location.host) ?? false));

const activeContext = (store: LedgerStore, { git = true } = {}): ActiveContext => ({
  aliases: store.aliases.read(),
  ...(git ? { checkoutOf: checkoutFinder() } : {}),
  host: store.host,
  ownHosts: store.ownHosts ?? new Set(store.host === undefined ? [] : [store.host]),
});

/**
 * `entry` as a task. Its clone comes from the worktree's path, else from the record's main, and only then from git. It
 * is `elsewhere` when its record names a host that is none of this machine's, and unless git lists its worktree folder
 * as a checkout of that clone, a clone of the record's repo. Two machines can see one disk, so a worktree folder that is
 * here proves no record this machine's; the host does. Without git, a folder there that holds a .git entry stands in for
 * git's listing, as a plain folder left at the path is no checkout.
 */
function activeOf(entry: StoredLedger, { aliases, checkoutOf, host: thisHost, ownHosts }: ActiveContext): Task {
  const { location } = parseLedger(entry.text);
  const { worktree } = location;
  const folder = worktree !== undefined && isFolder(worktree);
  const main = (worktree === undefined ? undefined : mainOfTaskWorktree(worktree)) ?? location.main ?? (folder && checkoutOf !== undefined ? mainCheckout(worktree) : undefined);
  const otherHost = location.host !== undefined && thisHost !== undefined && !ownHosts.has(location.host);
  const resolved = (key: string): string => aliases.get(key) ?? key;
  // A lost task's old path may hold another task's worktree now, which must never count as this task's. A moved task's
  // path is the worktree of the machine it left, which this one may see on a shared disk, until ledger go here makes its own.
  const here = !otherHost && folder && location.lost === undefined && location.moved === undefined && exists(path.join(worktree, '.git'));
  const checkout = here && checkoutOf !== undefined && main !== undefined && resolved(repoKey(main)) === resolved(entry.repo) ? checkoutOf(main, worktree) : undefined;
  const elsewhere = checkoutOf === undefined ? !here : checkout === undefined;
  // A machine with no host label is never the one a move hands the task to.
  const movedAway = location.moved !== undefined && location.host !== undefined && !isMovedHere(location, thisHost, ownHosts);
  const host = otherHost || movedAway ? location.host : elsewhere && location.host === undefined ? UNKNOWN_HOST : undefined;
  const found = { file: entry.location, name: entry.name, place: 'active', repo: entry.repo, aliases, fallbackSlug: entry.name, mainOf: () => main, branch: checkout?.branch, worktree, elsewhere, host } as const;
  return toTask(found, entry);
}

/** The active record `entry` as a task. */
export const asActiveTask = (store: LedgerStore, entry: StoredLedger): Task => activeOf(entry, activeContext(store));

/** The active task whose worktree is `folder`, by the store's lookup, which fails when two records name the folder. */
export function activeTask(store: LedgerStore, folder: string): Task | undefined {
  const key = store.active.byWorktree(folder);
  const entry = key && readable(() => store.active.read(key.repo, key.slug));
  return entry && activeOf(entry, activeContext(store));
}

/** The active tasks of every repo, or of the repo whose key or old key is `repo`, under every key of it, by their records in the store. */
export function activeTasks(store: LedgerStore, repo?: string): Task[] {
  const context = activeContext(store);
  return (repo === undefined ? store.active.repos() : keyAndAliases(context.aliases, context.aliases.get(repo) ?? repo))
    .flatMap((each) => store.active.list(each))
    .map((entry) => activeOf(entry, context));
}

/**
 * Whether `task` is an active task that `ledger task move` on another machine handed to this one: its record names this
 * machine and still has the moved mark, as its worktree is made only when ledger go runs here.
 */
export const movedHere = ({ host, ownHosts }: LedgerStore, { place, ledger: { location } }: Task): boolean => place === 'active' && isMovedHere(location, host, ownHosts);

/**
 * Why an elsewhere task is not written or gone to here; for one a move handed to this machine, that ledger go comes first.
 * activeOf names the host of each moved task that is not movedHere, so a moved mark with no host is one movedHere.
 */
export const notOnThisMachine = ({ slug, worktree, host, ledger }: Pick<Task, 'slug' | 'worktree' | 'host'> & Partial<Pick<Task, 'ledger'>>): string => {
  const moved = host === undefined ? ledger?.location.moved : undefined;
  if (moved !== undefined) return `${slug} was moved here from ${moved.from}, and its worktree on this machine is not made yet. Run ledger go ${slug} first.`;
  const where = `the worktree ${worktree ?? 'its ledger names'}`;
  return host === undefined
    ? `${slug} is active in ${where}, which is not on this machine. Work on it there.`
    : `${slug} is active in ${where} on ${host}, which is not on this machine, and this machine has only a read-only copy of its ledger. Continue the task on ${host}.`;
};

/**
 * Every task ledger: the active ones, the backlog and the archive, of every repo. A backlog ledger with the repo and slug
 * of an active task is left out: the task has started, here or on another machine.
 */
export function findTasks(store: LedgerStore): Task[] {
  return withStarted(store, activeTasks(store));
}

function withStarted(store: LedgerStore, active: Task[]): Task[] {
  return [...withBacklog(store, active), ...archivedTasks(store)];
}

/** `active`, then each backlog task that has not started: none with the repo and slug of an active task. */
function withBacklog(store: LedgerStore, active: Task[]): Task[] {
  const key = (task: Task): string => `${task.currentRepo ?? task.repo}\n${task.slug}`;
  const started = new Set(active.map(key));
  return [...active, ...backlogTasks(store).filter((task) => !started.has(key(task)))];
}

const activeTasksIn = (store: LedgerStore, context: ActiveContext): Task[] =>
  store.active.repos().flatMap((repo) => store.active.list(repo).map((entry) => activeOf(entry, context)));

/** The live tasks of every repo, active and backlog, from the store and the file system alone, as storedTasks reads them: no git call, no archive. */
export const storedLiveTasks = (store: LedgerStore): Task[] => withBacklog(store, activeTasksIn(store, activeContext(store, { git: false })));

/**
 * findTasks from the store and the file system alone, with no git call, for the session start, which must not wait on
 * git once per task or in another repo. An active task is elsewhere when its record names another machine, or its folder
 * is gone, holds no .git entry, or is lost. Its main is its worktree's by path or its record's, else `main` for a task of
 * that repo, else the main another live task of its repo names.
 */
export function storedTasks(store: LedgerStore, main?: string): Task[] {
  const context = activeContext(store, { git: false });
  const tasks = withStarted(store, activeTasksIn(store, context));
  const mains = new Map(tasks.flatMap((task) => (task.main === undefined || task.place === 'archive' ? [] : [[keyOf(task), task.main] as const])));
  if (main !== undefined) {
    const key = repoKey(main);
    mains.set(context.aliases.get(key) ?? key, main);
  }
  return tasks.map((task) => {
    const known = task.place === 'active' && task.main === undefined ? mains.get(keyOf(task)) : undefined;
    return known === undefined ? task : { ...task, main: known };
  });
}

/**
 * Whether `task` is a task of the repo at `main`: a task of one repo key is one of each clone of the repo, by its key with
 * an alias of either resolved, never by the main it names, as that path may be a clone of another origin now.
 */
export function inRepo(task: Task, main: string, repoOf: RepoOf = repoKey): boolean {
  const key = repoOf(main);
  return key !== undefined && task.repoKeys.includes(key);
}

/** The repo key of the checkout at `main`, undefined when it is unknown: repoKey asks git, storedRepoOf only the store. */
export type RepoOf = (main: string) => string | undefined;

/**
 * repoKey from the store alone, for the session start, which must run no git in another repo: the key `known` has for
 * its main, else that of a live task whose main is `main`, by its ledger or by its parent's line for it, else undefined,
 * so a task there counts as not found.
 */
export function storedRepoOf(tasks: Task[], known?: { main: string; key: string }): RepoOf {
  const current = tasks.filter((task) => task.place !== 'archive');
  // A parent's child line can be stale, so a main a ledger names wins over one only a child line names.
  const live = [
    ...current.flatMap((task) => (task.main === undefined ? [] : [{ main: task.main, key: keyOf(task) }])),
    ...current.flatMap((task) => {
      const main = task.main === undefined ? mainNamedByParent(tasks, task) : undefined;
      return main === undefined ? [] : [{ main, key: keyOf(task) }];
    }),
  ];
  const keys = new Map<string, string | undefined>();
  const find = (main: string): string | undefined =>
    known !== undefined && samePath(main, known.main) ? known.key : live.find((each) => samePath(each.main, main))?.key;
  return (main) => {
    if (!keys.has(main)) keys.set(main, find(main));
    return keys.get(main);
  };
}

/** For a task whose ledger names no main: the main its parent in another repo names it by under ## Children, if any. */
export function mainNamedByParent(tasks: Task[], task: Task): string | undefined {
  const { slug, main } = task.ledger.location.parent ?? {};
  if (slug === undefined || main === undefined) return undefined;
  const parent = withSlug(tasks, slug).find((each) => each.place !== 'archive' && each.main !== undefined && samePath(each.main, main));
  return parent?.ledger.children.find((line) => line.slug === task.slug)?.main;
}

const slugIndexes = new WeakMap<readonly Task[], { size: number; bySlug: ReadonlyMap<string, readonly Task[]> }>();

/**
 * The tasks of `tasks` with `slug`, in the order of `tasks`. A walk over a task tree asks this once per child, so the
 * index is built once per list. A list that has grown or shrunk since is indexed again.
 */
function withSlug(tasks: readonly Task[], slug: string): readonly Task[] {
  let index = slugIndexes.get(tasks);
  if (index === undefined || index.size !== tasks.length) {
    const bySlug = new Map<string, Task[]>();
    for (const task of tasks) {
      const named = bySlug.get(task.slug);
      if (named === undefined) bySlug.set(task.slug, [task]);
      else named.push(task);
    }
    index = { size: tasks.length, bySlug };
    slugIndexes.set(tasks, index);
  }
  return index.bySlug.get(slug) ?? [];
}

const PRECEDENCE: Place[] = ['active', 'backlog', 'archive'];

/** A parent line without a main names a parent in the task's own repo. */
function namesParent(task: Task, parent: Required<TaskRef>, repoOf: RepoOf): boolean {
  const named = task.ledger.location.parent;
  if (named === undefined || named.slug !== parent.slug) return false;
  return named.main === undefined ? inRepo(task, parent.main, repoOf) : samePath(named.main, parent.main);
}

/**
 * The child `child` of `parent`: an active task beats a backlog ledger, which beats an archive copy, the same rule
 * `ledger list` follows. `ledger task new --revive` takes a retired slug up again, so an archive copy counts only when it
 * names this parent or no parent.
 */
export function locateChild(tasks: Task[], child: Required<TaskRef>, parent: Required<TaskRef>, repoOf: RepoOf = repoKey): Task | undefined {
  const named = withSlug(tasks, child.slug).filter((task) => inRepo(task, child.main, repoOf));
  const counts = (task: Task): boolean => task.place !== 'archive' || namesParent(task, parent, repoOf) || task.ledger.location.parent === undefined;
  for (const place of PRECEDENCE) {
    const found = named.filter((task) => task.place === place && counts(task)).sort((a, b) => b.mtimeMs - a.mtimeMs)[0];
    if (found !== undefined) return found;
  }
  return undefined;
}

/** An archive copy of `child` names `parent`: a new task with that slug would share the parent's line with the retired one. */
export const wasChildOf = (tasks: Task[], child: Required<TaskRef>, parent: Required<TaskRef>): boolean =>
  tasks.some((task) => task.place === 'archive' && task.slug === child.slug && inRepo(task, child.main) && namesParent(task, parent, repoKey));

export const notASlug = (slug: string): string => `"${slug}" is not a slug. A slug has only letters, digits, dots, underscores and hyphens. It does not start with a dot.`;

/** Whether the checkout `main` has no remote, by git; not when git does not answer. */
const hasNoRemote = (main: string): boolean => remoteUrls(main)?.size === 0;

/**
 * Whether the repo of `task` had no remote on the machine that wrote its ledger: the ledger names the path that is its key
 * as its main checkout, and only a repo with no remote has its path as its key (D10). A key that is a path proves nothing
 * alone, as a remote that is a folder or a file:// URL gives one too.
 */
const hadNoRemote = (task: Task): boolean => task.main !== undefined && samePath(task.main, keyOf(task));

/** Whether the checkout `main` has no remote and the folder name of `key`, the path of a checkout with no remote. */
const sharesFolderName = (main: string, key: string): boolean => !samePath(main, key) && path.basename(main) === path.basename(key) && hasNoRemote(main);

function isMainCheckout(folder: string): boolean {
  const main = mainCheckout(folder);
  return main !== undefined && samePath(main, folder);
}

/** Whether `main` is the main checkout here of a repo whose keys are `keys`; one under a folder this process may not enter is not. */
export const isCheckoutOf = (main: string | undefined, keys: readonly string[]): main is string =>
  main !== undefined && isFolderHere(main) && isMainCheckout(main) && keys.includes(repoKey(main));

/** A repo as the store knows it: its keys, and whether it had no remote where its ledgers were written, so that its key is the path of its checkout there. */
export type StoredRepo = { keys: readonly string[]; noRemote: boolean };

/** The repo whose key or old key is `key`, by the live ledgers of `tasks`. */
export function storedRepo(store: LedgerStore, tasks: Task[], key: string): StoredRepo {
  const aliases = store.aliases.read();
  const keys = keyAndAliases(aliases, aliases.get(key) ?? key);
  return { keys, noRemote: tasks.some((task) => task.place !== 'archive' && keys.includes(keyOf(task)) && hadNoRemote(task)) };
}

/** The checkout this machine's host record (D63) names for the repo whose keys are `keys`, when it is a checkout of it. */
export function recordedCheckout(store: LedgerStore, keys: readonly string[]): string | undefined {
  const record = store.host === undefined ? undefined : store.hosts.read(store.host);
  const main = record === undefined ? undefined : checkoutNamedBy(record, keys);
  return isCheckoutOf(main, keys) ? main : undefined;
}

/**
 * This machine's main checkout of `repo`, which a ledger names by `stored`, a path on the machine that wrote it (LLP 0001
 * D65). In order, the one order of ledger go, a start and an arrival (LLP 0004 "Project and checkout"): the checkout
 * this machine's host record names for the repo; `stored`, when it is a checkout of the repo here; one of `local`, the
 * checkouts the command runs in or names, that is a checkout of the repo; and, for a repo with no remote, one of `local`
 * with no remote and the folder name of the repo's path. No disk is searched.
 */
export function checkoutHere(store: LedgerStore, { keys, noRemote }: StoredRepo, stored: string | undefined, local: readonly string[]): string | undefined {
  const known = recordedCheckout(store, keys) ?? (isCheckoutOf(stored, keys) ? stored : undefined) ?? local.find((main) => isCheckoutOf(main, keys));
  if (known !== undefined || !noRemote) return known;
  return local.find((main) => keys.some((key) => sharesFolderName(main, key)));
}

/** The main checkouts that hold `folders`, each once. */
export const checkoutsOf = (...folders: string[]): string[] => [...new Set(folders.flatMap((folder) => mainCheckout(folder) ?? []))];

/** Whether the ledger of `task` names `main` as its main checkout, or its parent's line for it does. */
function namesMain(tasks: Task[], task: Task, main: string): boolean {
  const named = task.main ?? mainNamedByParent(tasks, task);
  return named !== undefined && samePath(named, main);
}

/** How to name the repo of `slug` when a path given for it is no help here. */
const nameTheRepo = (slug: string): string => `Name a checkout here, ${slug}@<path>, or the repo: ledger go ${slug} --repo <repo>.`;

/**
 * This machine's checkout of the repo of the task `slug` that a ledger names by `stored`, a path that may be another
 * machine's (D65). The repo is that of the live ledgers of `slug` whose main is `stored`, and checkoutHere finds its
 * checkout, with `local` the checkouts the command runs in or names. With no such ledger, a checkout at `stored` stays.
 * Undefined when this machine knows no checkout of the repo; exit 6 when ledgers of several repos name `stored`.
 */
export function storedCheckout(store: LedgerStore, tasks: Task[], { slug, main: stored }: Required<TaskRef>, local: readonly string[]): string | undefined {
  const keys = new Set(tasks.filter((task) => task.place !== 'archive' && task.slug === slug && namesMain(tasks, task, stored)).map(keyOf));
  if (keys.size > 1) needsOperator(`${keys.size} repos have a task ${slug} whose ledger names the path given for it, so which one is meant is unclear. ${nameTheRepo(slug)}`);
  const [key] = keys;
  return key === undefined ? mainCheckout(stored) : checkoutHere(store, storedRepo(store, tasks, key), stored, local);
}

/** storedCheckout, with exit 6 when this machine knows no checkout of the repo. The path is not repeated: it may be another machine's. */
export const storedMainHere = (store: LedgerStore, tasks: Task[], ref: Required<TaskRef>, local: readonly string[]): string =>
  storedCheckout(store, tasks, ref, local) ??
  needsOperator(`The path given for ${ref.slug} is no checkout of its repo on this machine, and this machine has no known checkout of that repo. ${nameTheRepo(ref.slug)}`);

/**
 * `<slug>`, a task in the repo that holds `cwd`, or `<slug>@<path>`, a task in the repo that holds `<path>`. With `store`,
 * the path names this machine's checkout of its repo, as storedMainHere finds it.
 */
export function taskRef(cwd: string, name: string, store?: LedgerStore): Required<TaskRef> {
  const at = name.indexOf('@');
  const slug = at === -1 ? name : name.slice(0, at);
  if (!isReadableSlug(slug)) fail(notASlug(slug));
  if (at === -1) return { slug, main: mainCheckout(cwd) ?? fail(`${cwd} is not inside a git repository. Name the repo of the task: ${slug}@<path>`) };
  const folder = path.resolve(cwd, name.slice(at + 1));
  if (store === undefined) return { slug, main: mainCheckout(folder) ?? fail(`${folder} is not inside a git repository.`) };
  return { slug, main: storedMainHere(store, findTasks(store), { slug, main: folder }, checkoutsOf(cwd)) };
}

/**
 * This machine's checkout of the repo whose current key is `key`: the one its host record names, else one a live ledger
 * of the repo names, that of `slug` first, then any other, as a task written by repo name names none.
 */
function checkoutOfKey(store: LedgerStore, tasks: Task[], slug: string, key: string): string | undefined {
  const keys = keyAndAliases(store.aliases.read(), key);
  const recorded = recordedCheckout(store, keys);
  if (recorded !== undefined) return recorded;
  const live = tasks.filter((task) => task.place !== 'archive' && task.repoKeys.includes(key));
  return [...live.filter((task) => task.slug === slug), ...live].map(({ main }) => main).find((main) => isCheckoutOf(main, keys));
}

/**
 * taskRef, where `<slug>@<key>` also names a task by the key of its repo, as task.md names each task of a tree (LLP 0004
 * "Repo by name"). A path after the @, a folder of the cwd, and text that is no known key read as taskRef reads them.
 * Text that is one known key, ignoring case, names a task of that repo in this machine's checkout of it (checkoutOfKey),
 * never one of a folder. Exit 6 when this machine knows no checkout of that repo, or when the text is several keys that
 * differ only in case; a slug no ledger of that repo has fails with the code no-such-task, as tree run fails for one.
 */
export function taskRefByKey({ cwd, store }: { cwd: string; store: LedgerStore }, name: string): Required<TaskRef> {
  const at = name.indexOf('@');
  if (at === -1) return taskRef(cwd, name, store);
  const [slug, repo] = [name.slice(0, at), name.slice(at + 1)];
  if (isRepoPath(repo) || isFolderHere(path.resolve(cwd, repo))) return taskRef(cwd, name, store);
  if (!isReadableSlug(slug)) fail(notASlug(slug));
  const keys = keysNamed(store, repo);
  if (keys.length > 1) needsOperator(`${name} names ${keys.length} repos, whose keys differ only in case: ${repoList(keys)}. Name a checkout of the one you mean: ${slug}@<path>.`);
  const [key] = keys;
  if (key === undefined) return taskRef(cwd, name, store);
  const tasks = findTasks(store);
  const main = checkoutOfKey(store, tasks, slug, key) ?? needsOperator(`${name} names the repo ${key}, which this machine has no known checkout of. Name a checkout of it: ${slug}@<path>.`);
  // A lookup in a checkout with no remote that has no ledger of the slug goes on to tasks of other repos by folder name (namedTasks).
  if (!tasks.some((task) => task.slug === slug && task.repoKeys.includes(key))) throw new Failure(`No task ledger has the slug ${slug} in the repo ${key}.`, 1, 'no-such-task');
  return { slug, main };
}

/** The checkout this machine has for the path of a parent or child line, which may be another machine's. */
export type MainHere = (link: Required<TaskRef>) => string;

export const asWritten: MainHere = ({ main }) => main;

/** The MainHere of storedCheckout, with `local` as its local checkouts; a path that maps to no checkout stays, so its task shows as missing. */
export function mainsHere(store: LedgerStore, tasks: Task[], local: readonly string[]): MainHere {
  const known = new Map<string, string>();
  return (link) => {
    const id = `${link.slug}\n${link.main}`;
    let main = known.get(id);
    if (main === undefined) {
      main = storedCheckout(store, tasks, link, local) ?? link.main;
      known.set(id, main);
    }
    return main;
  };
}

/** repoKey, but `key` for the checkout `main`, which stands in for the repo of that key here (D65). */
export const standInRepoOf =
  (main: string, key: string): RepoOf =>
  (other) =>
    samePath(other, main) ? key : repoKey(other);

/**
 * findNamed for a command that acts on one task. Exit 6 when the ledgers were found by folder name and are of several
 * repos with no remote: which one is meant is unclear.
 */
export function findNamedOfOneRepo(tasks: Task[], ref: Required<TaskRef>, repoOf: RepoOf = repoKey): Task[] {
  const { named, byFolderName } = namedTasks(tasks, ref, repoOf);
  const repos = new Set(named.map(keyOf)).size;
  if (byFolderName && repos > 1) {
    needsOperator(`${repos} repos with no remote and the folder name ${path.basename(ref.main)} have a task ${ref.slug}. Name the one you mean by its key: ledger go ${ref.slug} --repo <key>.`);
  }
  return liveOrNewest(named);
}

/** The one ledger of `ref`; with `live`, an archive copy does not count. */
export function theTask(tasks: Task[], ref: Required<TaskRef>, { live = false } = {}): Task {
  const named = findNamedOfOneRepo(tasks, ref);
  const found = live ? named.filter(({ place }) => place !== 'archive') : named;
  if (found.length > 1) needsOperator(`${found.length} ledgers in the repo at ${ref.main} have the slug ${ref.slug}: ${found.map(({ file }) => file).join(', ')}`);
  if (found.length === 0) fail(named.length > 0 ? `${ref.slug} is retired: only its archive copy is left, ${named[0].file}.` : `No task ledger has the slug ${ref.slug} in the repo at ${ref.main}.`);
  return found[0];
}

/**
 * Whether `a` and `b` name one task: a slug is one task per repo key, so a slug named from each clone of a repo is one.
 * Two checkouts whose key `repoOf` does not know are not one repo.
 */
export function sameTask(a: Required<TaskRef>, b: Required<TaskRef>, repoOf: RepoOf = repoKey): boolean {
  if (a.slug !== b.slug) return false;
  if (samePath(a.main, b.main)) return true;
  const key = repoOf(a.main);
  return key !== undefined && key === repoOf(b.main);
}

/**
 * The ledgers of `ref`. A checkout with no remote that files no ledger of the slug under its key finds, by folder name,
 * those of each repo that had no remote and has its folder name, whose path is no checkout here: another machine's.
 */
function namedTasks(tasks: Task[], { slug, main }: Required<TaskRef>, repoOf: RepoOf): { named: Task[]; byFolderName: boolean } {
  const ofSlug = withSlug(tasks, slug);
  const own = ofSlug.filter((task) => inRepo(task, main, repoOf));
  if (own.length > 0 || repoOf(main) !== main) return { named: own, byFolderName: false };
  return { named: ofSlug.filter((task) => hadNoRemote(task) && !exists(path.join(keyOf(task), '.git')) && sharesFolderName(main, keyOf(task))), byFolderName: true };
}

function liveOrNewest(named: Task[]): Task[] {
  const live = named.filter((task) => task.place !== 'archive');
  return live.length > 0 ? live : named.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, 1);
}

/**
 * The live ledgers of `ref` (active or backlog), else its newest archive copy, as namedTasks finds them. Ledgers of
 * several repos found by folder name are all returned; findNamedOfOneRepo refuses them.
 */
export const findNamed = (tasks: Task[], ref: Required<TaskRef>, repoOf: RepoOf = repoKey): Task[] => liveOrNewest(namedTasks(tasks, ref, repoOf).named);

/**
 * The ## Children bullets that name a child: `<slug>@<path>`, a slug marked started, as only a child's line gets one, or
 * a slug some known ledger has. Any other bullet is prose.
 */
export function namedChildren(parent: Task, tasks: Task[]): Child[] {
  // Any repo on purpose: a bare bullet may name a child whose ledger is elsewhere; it then shows as missing, not vanishes.
  // A retired mark with no ledger left is a child whose archive copy was deleted: done, so it must not block the parent.
  return parent.ledger.children.filter(
    (line) => line.main !== undefined || line.mark?.kind === 'started' || withSlug(tasks, line.slug).length > 0,
  );
}

/** `items` by the order `orderOf` gives each, lowest first, then those without one; each tie keeps its place. */
export function inOrder<T>(items: readonly T[], orderOf: (item: T) => number | undefined): T[] {
  const rank = (item: T): number => orderOf(item) ?? Number.POSITIVE_INFINITY;
  return [...items].sort((a, b) => (rank(a) === rank(b) ? 0 : rank(a) < rank(b) ? -1 : 1));
}

/** A ## Children line that names a task, with the task by disk; `task` is undefined for a child no ledger has. */
export type ListedChild = { line: Child; ref: Required<TaskRef>; task?: Task };

/**
 * The children `parent` names, in the order of their lines. A line without a main is in the parent's repo, `parentMain`;
 * a line with one is in the checkout `mainHere` gives for it.
 */
export function listedChildren(parent: Task, parentMain: string, tasks: Task[], repoOf: RepoOf = repoKey, mainHere = asWritten): ListedChild[] {
  return namedChildren(parent, tasks).map((line) => {
    const ref = { slug: line.slug, main: line.main === undefined ? parentMain : mainHere({ slug: line.slug, main: line.main }) };
    return { line, ref, task: locateChild(tasks, ref, { slug: parent.slug, main: parentMain }, repoOf) };
  });
}

/** How far a backlog parent is: `started` of its `open` children, those neither retired nor lost, are past the backlog. */
export type ParentProgress = { state: 'in-progress'; started: number; open: number };

/**
 * The progress of `parent`, at `parentMain`, when it is in the backlog and an open child has started; else undefined. A
 * parent stays in the backlog by design, as it has no worktree, so this is for display only and changes no status.
 * Repos are told by the store, not by git: a parent or child may name the checkout of another machine.
 */
export function parentProgress(parent: Task, parentMain: string | undefined, tasks: Task[]): ParentProgress | undefined {
  if (parent.status !== 'backlog' || parentMain === undefined || parent.ledger.children.length === 0) return undefined;
  const repoOf = storedRepoOf(tasks, { main: parentMain, key: keyOf(parent) });
  const open = listedChildren(parent, parentMain, tasks, repoOf).flatMap(({ task }) => (task === undefined || task.place === 'archive' || task.status === 'lost' ? [] : [task]));
  const started = open.filter(({ status }) => status !== 'backlog').length;
  return started === 0 ? undefined : { state: 'in-progress', started, open: open.length };
}

/** listedChildren by the order of each child: its own `- order:`, or what `orderOf` gives, for an order `tasks` predates. */
export const orderedChildren = (
  parent: Task,
  parentMain: string,
  tasks: Task[],
  orderOf = (task: Task): number | undefined => task.ledger.location.order,
  repoOf: RepoOf = repoKey,
  mainHere = asWritten,
): ListedChild[] => inOrder(listedChildren(parent, parentMain, tasks, repoOf, mainHere), ({ task }) => task && orderOf(task));

/** The children `parent` lists, each with its status from disk, by order. */
export function childrenOf(parent: Task, parentMain: string, tasks: Task[], repoOf: RepoOf = repoKey, mainHere = asWritten): ChildView[] {
  return orderedChildren(parent, parentMain, tasks, undefined, repoOf, mainHere).map(({ ref, task }) => ({
    slug: ref.slug,
    main: ref.main,
    status: task?.status ?? 'missing',
    labels: task?.ledger.location.labels ?? [],
    next: task === undefined || task.status === 'retired' ? '' : task.ledger.next,
    report: task?.ledger.report ?? [],
  }));
}

/** The key of the repo of `task`, with an old key it is still filed under resolved. */
export const keyOf = (task: Task): string => task.currentRepo ?? task.repo;

/** The tasks `task` waits for, each with the key of its repo. */
export const dependenciesOf = (task: Task): Required<Dependency>[] => (task.ledger.location.dependencies ?? []).map(({ slug, repo }) => ({ slug, repo: repo ?? keyOf(task) }));

/**
 * The ledger `dependency` names, by the rule of locateChild: an active task, then the backlog, then the archive; the newest
 * of each. A dependency written before its repo was renamed names the old key, an alias of the task's repo now.
 */
export function dependencyTask(tasks: Task[], { slug, repo }: Required<Dependency>): Task | undefined {
  const named = withSlug(tasks, slug).filter((task) => task.repoKeys.includes(repo)).sort((a, b) => b.mtimeMs - a.mtimeMs);
  return PRECEDENCE.map((place) => named.find((task) => task.place === place)).find((task) => task !== undefined);
}

/** A task no ledger names is not done: it may not be made yet. */
export const isDone = (task: Task | undefined): boolean => task !== undefined && (task.status === 'retired' || task.ledger.location.status?.value === 'done');
