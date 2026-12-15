// @ref LLP 0004#reservation-and-store-sync — every start reserves before it launches, a parent run's launch of a child too.
import { fail } from './failure.js';
import { isReadableSlug, type StartParent } from './format.js';
import { parseThreadAt } from './parent-thread.js';
import { runClock } from './run-io.js';
import type { LedgerStore } from './store.js';
import { dropStart, markLaunching, parentRunCaller, recordOwnThread, reserveStartWithChange, withdrawReservation, type StartTask } from './start-reservation.js';
import { checkoutOf } from './start-task.js';
import { checkoutHere, checkoutsOf, findTasks, keyOf, notASlug, storedRepo, storedRepoOf, type Task } from './tasks.js';
import { isLaunchNoted, type Context } from './write.js';

/**
 * `ledger task reserve --host`: `reserved`, the start the caller launches the child's thread for; `starting`, a start
 * under way holds the child, on `host`, `own` when it is this parent run's own, or a parent of the child notes a launch
 * of it within the hour, `noted`; `refused`, why no thread may be launched.
 */
export type ChildReservation =
  | { status: 'reserved'; start: string; host: string }
  | { status: 'starting'; host: string; own?: true }
  | { status: 'starting'; noted: true }
  | { status: 'refused'; reason: string };

/**
 * `ledger task reserve --thread`: whether the caller's start holds the thread now, and the parent to note the launch in.
 * `reason` says why the caller's start did not take the thread; a caller that holds no start of the task gets none, as
 * there is nothing to record.
 */
export type ThreadRecorded = { recorded: boolean; reason?: string; parent?: string };

const refused = (reason: string): ChildReservation => ({ status: 'refused', reason });

const parsedFrom = (from: string) =>
  parseThreadAt(from) ?? fail(`--from ${from} is not <thread>@<environment>, such as --from T1@E1: a T3 thread id and its environment id, joined by @.`, 2);

/** The caller of the parent run in the thread `from` names, whatever thread or session this command runs in. */
const parentRunOf = (from: string): string => parentRunCaller(parsedFrom(from).thread);

/** The live task `<slug>@<key>` names, active before backlog; the key may be an alias. */
function liveTask(store: LedgerStore, tasks: Task[], name: string): Task {
  const at = name.indexOf('@');
  if (at <= 0 || at === name.length - 1) fail(`${name} is not <slug>@<key>: a launch names the task by its slug and the key of its repo.`, 2);
  const slug = name.slice(0, at);
  if (!isReadableSlug(slug)) fail(notASlug(slug), 2);
  const key = name.slice(at + 1);
  const current = store.aliases.read().get(key) ?? key;
  const live = tasks.filter((task) => task.slug === slug && task.place !== 'archive' && task.repoKeys.includes(current));
  return live.find(({ place }) => place === 'active') ?? live[0] ?? fail(`No live task ${slug} in ${key}.`);
}

/**
 * The parent of `task` as `ledger notes note --task` names it, `<slug>@<path>`, as `ledger dispatch pick` gives it. A
 * parent line with no path names a parent in the task's own repo, so it is named by this machine's checkout of that repo:
 * a bare slug would name a task of the repo this command runs in.
 */
function parentOf({ store, cwd }: Context, tasks: Task[], task: Task): { parent?: string } {
  const parent = task.ledger.location.parent;
  if (parent === undefined) return {};
  const main =
    parent.main ??
    checkoutHere(store, storedRepo(store, tasks, keyOf(task)), task.main, checkoutsOf(cwd)) ??
    fail(`The parent ${parent.slug} of ${task.slug} is a task of its repo ${keyOf(task)}, which this machine knows no checkout of, so that parent cannot be named.`);
  return { parent: `${parent.slug}@${main}` };
}

/** The link of the parent run in the thread `from` (`<thread>@<environment>`) to its child `task`. */
function parentRun(tasks: Task[], task: Task, thread: StartParent['thread'], environment: StartParent['environment']): StartParent {
  const parent = task.ledger.location.parent ?? fail(`${task.slug} has no parent, so no parent run launches it.`);
  const repoKey = parent.main === undefined ? keyOf(task) : (storedRepoOf(tasks)(parent.main) ?? keyOf(task));
  return { repoKey, slug: parent.slug, thread, environment };
}

/**
 * Whether a parent of `task` notes a launch of it within the hour, as `ledger tree run` and `ledger dispatch pick` read the
 * store now: a launch whose thread a go found after T3 gave it no answer may be noted while this run picks the child.
 */
function isNotedNow(context: Context, task: Task): boolean {
  const tasks = findTasks(context.store);
  const main = checkoutOf(context.store, tasks, keyOf(task), task.main);
  return main !== undefined && isLaunchNoted(tasks, task, main, runClock().now());
}

/**
 * Reserves the backlog child `name` for the parent run in the thread `from`, launching on `host`, before the run's hook
 * launches its thread: so `ledger tree run`, `ledger dispatch pick` and any other start, in any session, find it under
 * way, and the thread's own `ledger go --from` arrives on it. The caller is the parent run (parentRunCaller), which no
 * go of the child is. Only a new start launches, as reserveStart's update finds the child (launchOnce): a start this run
 * holds already is under way, and a takeover of one that may have opened a thread, even one a merge made, is undone; a
 * go that made the child active after the backlog check keeps its start. A launch of the child that a parent notes, read
 * once the start is reserved, is under way too, and the new start is dropped.
 */
export function reserveLaunch(context: Context, name: string, { host, from }: { host: string; from: string }): ChildReservation {
  const { thread, environment } = parsedFrom(from);
  const caller = parentRunCaller(thread);
  const tasks = findTasks(context.store);
  const task = liveTask(context.store, tasks, name);
  if (task.status !== 'backlog') return refused(`${task.slug} is ${task.status}, not in the backlog`);
  const reserved: StartTask = { repo: task.repo, slug: task.slug };
  const reservation = reserveStartWithChange(context, reserved, { host, caller, parent: parentRun(tasks, task, thread, environment), inPlace: false, launchOnce: true });
  if (reservation.kind === 'refused') return refused(reservation.reason);
  if (reservation.kind === 'starting') return { status: 'starting', host: reservation.start.host, ...(reservation.own === true ? { own: true } : {}) };
  const { start, change } = reservation;
  if (start.state !== 'reserved') {
    withdrawReservation(context, reserved, start, change);
    return refused(
      `The start ${start.id} of ${task.slug} may have opened a thread on ${start.host}. A parent run's launch names no start id in its thread, so no start finds that thread by its id. Look for a thread of ${task.slug} on ${start.host}; when none runs it, ledger task start ${task.slug}@${keyOf(task)} there takes the start over.`,
    );
  }
  if (isNotedNow(context, task)) {
    withdrawReservation(context, reserved, start, change);
    return { status: 'starting', noted: true };
  }
  const launching = markLaunching(context, reserved, { id: start.id, caller });
  if (launching.kind === 'refused') return refused(launching.reason);
  if (launching.kind === 'lost') return refused(`Another start of ${task.slug} took its reservation over before its launch.`);
  return { status: 'reserved', start: start.id, host: start.host };
}

export function recordLaunch(context: Context, name: string, { thread, from }: { thread: string; from: string }): ThreadRecorded {
  const caller = parentRunOf(from);
  const tasks = findTasks(context.store);
  const task = liveTask(context.store, tasks, name);
  const parent = parentOf(context, tasks, task);
  const recorded = recordOwnThread(context, { repo: task.repo, slug: task.slug }, caller, thread);
  if (recorded.kind === 'refused') return { recorded: false, reason: recorded.reason, ...parent };
  return { recorded: recorded.kind === 'recorded', ...parent };
}

/** The parent to note a launch of `name` in, for a found thread T3 gave no id of, which no start can record. */
export function launchParent(context: Context, name: string): { parent?: string } {
  const tasks = findTasks(context.store);
  return parentOf(context, tasks, liveTask(context.store, tasks, name));
}

export function dropLaunch(context: Context, name: string, { from }: { from: string }): { dropped: boolean } {
  const caller = parentRunOf(from);
  const task = liveTask(context.store, findTasks(context.store), name);
  const { start } = task.ledger.location;
  if (start === undefined || start.caller !== caller || start.state === 'arrived' || start.thread !== undefined) return { dropped: false };
  dropStart(context, { repo: task.repo, slug: task.slug }, start);
  return { dropped: true };
}

export function childReservationText(result: ChildReservation): string {
  switch (result.status) {
    case 'reserved':
      return `reserved ${result.start} on ${result.host}`;
    case 'starting':
      if ('noted' in result) return 'starting a launch of it that its parent notes is under way';
      return `starting ${result.own === true ? "this parent run's own start" : 'another start'} of it is under way on ${result.host}`;
    case 'refused':
      return `refused  ${result.reason}`;
  }
}
