import { knownSession, requiredSession } from './claims.js';
import { fail, Failure } from './failure.js';
import { checkedMeterEvents, meterEvents, type MeterEvent } from './meter-log.js';
import { messageOf } from './migrate-repo-ids.js';
import { runClock } from './run-io.js';
import type { LedgerStore } from './store.js';
import { revivedFrom, type Task } from './tasks.js';
import { currentTask, liveTask, type Context } from './write.js';

/** The task a meter event goes to, or why none resolves: `task` is null when the folder has no task, which a retry at once would not change. */
export type MeterTarget = { task: Task } | { task: null; problem: string } | { problem: string };

/** What appending an event to the meter log of the task `slug` did: `added` is false when the log told it already. */
export type Metered = { slug: string; added: boolean; event: MeterEvent };

/**
 * The live task `name` names, by default the task of the worktree the command runs in. Where none resolves it gives the
 * reason in place of a Failure, as hooks add meter events from any folder and must not fail for it.
 */
export function meterTarget(context: Context, name: string | undefined): MeterTarget {
  try {
    const task = name === undefined ? currentTask(context.store, context.cwd) : liveTask(context, name).task;
    return task === undefined ? { task: null, problem: 'No task in this folder.' } : { task };
  } catch (error) {
    if (!(error instanceof Failure)) throw error;
    return { problem: error.message };
  }
}

/**
 * The meter events of `task`: those of its slug under each key of its repo, its key now and each old key that is an
 * alias of it, but for those of another task of the slug, which revived another archive copy or none (revivedFrom).
 */
export function meterOf(store: LedgerStore, task: Task): MeterEvent[] {
  const revived = revivedFrom(task);
  return meterEvents(task.repoKeys.flatMap((repo) => store.meter.read(repo, task.slug))).filter((event) => event.revived === revived);
}

/**
 * Appends `event` to the meter log of `task`, under the repo's key now, with the archive copy the task revived, if any.
 * Any event but a stage is batched: the operator is asked many times a task, and a session moves between folders, so a
 * commit for each would fill the history of git storage.
 */
export function addMeterEvent(store: LedgerStore, task: Task, event: MeterEvent): Metered {
  const revived = revivedFrom(task);
  const [told] = checkedMeterEvents([revived === undefined ? event : { ...event, revived }]);
  const added = store.meter.append(task.currentRepo ?? task.repo, task.slug, [told], { batched: told.kind !== 'stage' });
  return { slug: task.slug, added: added.length > 0, event: told };
}

/**
 * addMeterEvent for the write `done` says is made, once the store has committed it, so git storage never keeps an event
 * of a write that a failed commit left out. A failure is a warning to print, not a reason to fail the write.
 */
export function meterWarnings(store: LedgerStore, task: Task, event: MeterEvent, done: string): string[] {
  try {
    store.commit?.();
    addMeterEvent(store, task, event);
    return [];
  } catch (error) {
    return [`${done}, but not added to the meter of ${task.slug}: ${messageOf(error)}`];
  }
}

const ZONED_TIME = /^(\d{4}-\d\d-\d\d)T\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/;

/** `text`, a time with its zone such as 2026-11-20T12:00:00Z, as toISOString writes it; a Failure that names `option` for anything else. */
export function meterTime(text: string, option: string): string {
  const date = ZONED_TIME.exec(text)?.[1];
  const time = new Date(text);
  // Date takes February 30 as March 2.
  const exists = date !== undefined && !Number.isNaN(time.getTime()) && new Date(`${date}T00:00:00Z`).toISOString().startsWith(date);
  return exists ? time.toISOString() : fail(`${option} takes a time such as 2026-11-20T12:00:00Z, not "${text}".`);
}

/** The options of ledger task meter question and clear-point that make the event. */
export type Asked = { asked: string; answered?: string; session?: string };

/** The `kind` event the options tell of: asked and answered at times with their zone, by the session named, else by the one the command runs in. */
export function askedEvent(kind: 'question' | 'clear-point', { asked, answered, session }: Asked): MeterEvent {
  const at = meterTime(asked, '--asked');
  const answeredAt = answered === undefined ? undefined : meterTime(answered, '--answered');
  if (answeredAt !== undefined && Date.parse(answeredAt) < Date.parse(at)) fail(`--answered ${answered} comes before --asked ${asked}.`);
  const by = knownSession(session);
  return { kind, at, ...(answeredAt === undefined ? {} : { answered: answeredAt }), ...(by === undefined ? {} : { session: requiredSession(by) }) };
}

/** The options of ledger task meter session that make the event. */
export type SessionOptions = { at?: string; session?: string };

/** The session event the options tell of: at the time given, else now, of the session named, else of the one the command runs in. */
export const sessionEvent = ({ at, session }: SessionOptions): MeterEvent => ({
  kind: 'session',
  at: at === undefined ? runClock().now().toISOString() : meterTime(at, '--at'),
  session: requiredSession(session),
});

const NAMED: Record<MeterEvent['kind'], string> = { stage: 'the stage', question: 'the question', 'clear-point': 'the clear point', session: 'the session' };

/** What ledger task meter says it did. */
export const meteredText = ({ slug, added, event }: Metered): string =>
  added ? `Added ${NAMED[event.kind]} to the meter of ${slug}.` : `The meter of ${slug} has ${NAMED[event.kind]} already.`;
