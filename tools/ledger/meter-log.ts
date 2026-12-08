import { fail } from './failure.js';
import { isIsoTime } from './record.js';

/**
 * One dated event of a task's meter, from which a report counts the task's time, cost and operator questions: a stage
 * call recorded an outcome, the operator was asked a question or offered a clear point, or a session worked in the
 * task's folder, which names that session as one of the task's. `at` and `answered` are times as toISOString writes them.
 * `session` is the session that acted. `revived` is the archive copy whose slug the task took up again with ledger task
 * new --revive, which keeps its events apart from those of the tasks of that slug before it.
 */
export type MeterEvent =
  | { kind: 'stage'; at: string; stage: string; outcome: string; session?: string; revived?: string }
  | { kind: 'question'; at: string; answered?: string; session?: string; revived?: string }
  | { kind: 'clear-point'; at: string; answered?: string; session?: string; revived?: string }
  | { kind: 'session'; at: string; session: string; revived?: string };

const isText = (value: unknown): value is string => typeof value === 'string' && value !== '';
const isWord = (value: unknown): value is string => typeof value === 'string' && /^\S+$/.test(value);
const isTime = (value: unknown): value is string => typeof value === 'string' && isIsoTime(value);

/** `value` as a meter event with its fields in a fixed order, so one event has one JSON text; undefined for anything else. */
export function meterEventIn(value: unknown): MeterEvent | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const { kind, at, session, revived, ...rest } = value as Record<string, unknown>;
  if (!isTime(at) || (session !== undefined && !isWord(session)) || (revived !== undefined && !isWord(revived))) return undefined;
  const tags = { ...(session === undefined ? {} : { session }), ...(revived === undefined ? {} : { revived }) };
  const hasOnly = (...keys: string[]): boolean => Object.keys(rest).every((key) => keys.includes(key));
  if (kind === 'stage') {
    const { stage, outcome } = rest;
    if (!hasOnly('stage', 'outcome') || !isText(stage) || !isText(outcome)) return undefined;
    return { kind, at, stage, outcome, ...tags };
  }
  if (kind === 'question' || kind === 'clear-point') {
    const { answered } = rest;
    if (!hasOnly('answered') || (answered !== undefined && !(isTime(answered) && Date.parse(answered) >= Date.parse(at)))) return undefined;
    return { kind, at, ...(answered === undefined ? {} : { answered }), ...tags };
  }
  if (kind === 'session') {
    if (!hasOnly() || session === undefined) return undefined;
    return { kind, at, session, ...(revived === undefined ? {} : { revived }) };
  }
  return undefined;
}

/**
 * What makes two events one: a question or clear point is one by all its fields but its answer, a session event by all
 * its fields but its time, as it only names the session, and a stage by all its fields.
 */
function identity(event: MeterEvent): string {
  if (event.kind === 'stage') return JSON.stringify(event);
  if (event.kind === 'session') return JSON.stringify({ ...event, at: undefined });
  return JSON.stringify({ ...event, answered: undefined });
}

/** When `event` tells its question was answered, in milliseconds; Infinity for a stage or session event, and for a question not yet answered. */
const answerTime = (event: MeterEvent): number =>
  (event.kind === 'question' || event.kind === 'clear-point') && event.answered !== undefined ? Date.parse(event.answered) : Infinity;

/** The earliest answer `events` tell of each identity. */
function earliestAnswers(events: readonly MeterEvent[]): Map<string, number> {
  const answers = new Map<string, number>();
  for (const event of events) answers.set(identity(event), Math.min(answers.get(identity(event)) ?? Infinity, answerTime(event)));
  return answers;
}

/**
 * Each of `events` that tells what neither `kept` nor an event before it in `events` tells: an event none of them is, or
 * the answer to a question or clear point that they tell no answer to, or only a later one.
 */
export function unseenMeterEvents(kept: readonly MeterEvent[], events: readonly MeterEvent[]): MeterEvent[] {
  const answers = earliestAnswers(kept);
  return events.filter((event) => {
    const known = answers.get(identity(event));
    if (known !== undefined && known <= answerTime(event)) return false;
    answers.set(identity(event), answerTime(event));
    return true;
  });
}

/** Whether `events` hold an event: one of them is it, or tells its question answered as early or earlier. */
export function heldBy(events: readonly MeterEvent[]): (event: MeterEvent) => boolean {
  const answers = earliestAnswers(events);
  return (event) => {
    const known = answers.get(identity(event));
    return known !== undefined && known <= answerTime(event);
  };
}

/**
 * Each meter event among `values` once, with the earliest answer told of it, sorted by the time it holds; events of one
 * time keep the order in which each was first told. Anything else is left out.
 */
export function meterEvents(values: Iterable<unknown>): MeterEvent[] {
  const events = new Map<string, MeterEvent>();
  for (const value of values) {
    const event = meterEventIn(value);
    if (event === undefined) continue;
    const told = events.get(identity(event));
    // A Map keeps the place of a key it sets again, so an answer told later leaves its question where it was first told.
    if (told === undefined || answerTime(event) < answerTime(told)) events.set(identity(event), event);
  }
  return [...events.values()].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

/** `events` with their fields in a fixed order, for a store to append; a Failure for the first that is no meter event. */
export const checkedMeterEvents = (events: readonly unknown[]): MeterEvent[] =>
  events.map(
    (event) =>
      meterEventIn(event) ??
      fail(`${JSON.stringify(event)} is no meter event: a stage, question, clear point or session, at a time such as 2026-11-20T12:00:00.000Z, with only the fields of its kind.`),
  );

export const meterLine = (event: MeterEvent): string => `${JSON.stringify(event)}\n`;

/** The meter event a line of a meter log of JSON Lines holds; undefined for anything else, as a line a write cut short. */
export function lineEvent(line: string): MeterEvent | undefined {
  try {
    return meterEventIn(JSON.parse(line));
  } catch {
    return undefined;
  }
}

export const meterLogEvents = (lines: Iterable<string>): MeterEvent[] => meterEvents([...lines].map(lineEvent));
