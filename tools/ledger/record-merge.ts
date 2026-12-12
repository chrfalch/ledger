import { isDeepStrictEqual } from 'node:util';
import { isLiveStart, mayHaveThread, START_STATES, takenOver, type Start } from './format.js';
import type { ChildLine, Question, Step, TaskRecord } from './record.js';
import { runClock } from './run-io.js';

/** The record both sides merge to, or the path of each field both changed in ways no rule settles. */
export type RecordMerge = { ok: true; record: TaskRecord } | { ok: false; fields: string[] };

/** A value as `base`, the copy both sides shared, and as each side holds it now; undefined where a side lacks it. */
type Sides<T> = { base: T; remote: T; local: T };

type Clash = (field: string) => void;

/** The value of a `field` both sides changed differently. */
type Rule<T> = (sides: Sides<T>, clash: Clash, field: string) => T;

type Rules<T> = { [K in keyof T]?: Rule<T[K]> };

const same = isDeepStrictEqual;

const startsWith = <T>(items: readonly T[], prefix: readonly T[]): boolean => same(items.slice(0, prefix.length), prefix);

/** The side that changed the value, or `bothChanged` when both did, each differently. */
function threeWay<T>(sides: Sides<T>, bothChanged: (sides: Sides<T>) => T): T {
  const { base, remote, local } = sides;
  if (same(base, local) || same(remote, local)) return remote;
  if (same(base, remote)) return local;
  return bothChanged(sides);
}

function contradiction<T>({ remote }: Sides<T>, clash: Clash, field: string): T {
  clash(field);
  return remote;
}

/** Each key of the object three ways, by its rule in `rules` or as a contradiction, in the remote's key order. */
function mergeObject<T extends object>({ base, remote, local }: { base?: Partial<T>; remote: T; local: T }, rules: Rules<T>, clash: Clash, at = ''): T {
  const keys = new Set([remote, local, base ?? {}].flatMap((side) => Object.keys(side))) as Set<keyof T & string>;
  const merged = <K extends keyof T & string>(key: K): T[K] => {
    const field = at === '' ? key : `${at}.${key}`;
    const rule = rules[key] ?? contradiction;
    return threeWay({ base: base?.[key] as T[K], remote: remote[key], local: local[key] }, (sides) => rule(sides, clash, field));
  };
  return Object.fromEntries([...keys].flatMap((key) => {
    const value = merged(key);
    return value === undefined ? [] : [[key, value]];
  })) as T;
}

/**
 * A list of items with a key each, merged item by item, in the remote's order, then the items only this side added. A
 * side with two items of one key is a contradiction. `nameOf` names an item, among all three sides hold, in the path of
 * a contradiction.
 */
function keyed<T>(keyOf: (item: T) => string, bothChanged: Rule<T | undefined>, nameOf: (item: T, all: readonly T[]) => string = keyOf): Rule<T[]> {
  return (sides, clash, field) => {
    const { base, remote, local } = sides;
    if ([base, remote, local].some((items) => new Set(items.map(keyOf)).size < items.length)) return contradiction(sides, clash, field);
    const find = (items: readonly T[], key: string): T | undefined => items.find((item) => keyOf(item) === key);
    const firsts = [...remote, ...local].filter((item, at, items) => items.findIndex((other) => keyOf(other) === keyOf(item)) === at);
    return firsts.flatMap((first) => {
      const key = keyOf(first);
      const item = threeWay({ base: find(base, key), remote: find(remote, key), local: find(local, key) }, (both) => bothChanged(both, clash, `${field}[${nameOf(first, [...base, ...remote, ...local])}]`));
      return item === undefined ? [] : [item];
    });
  };
}

const childKey = ({ slug, main }: ChildLine): string => JSON.stringify([slug, main ?? null]);

const childName = ({ slug, main }: ChildLine, all: readonly ChildLine[]): string => (main !== undefined && all.some((other) => other.slug === slug && other.main !== main) ? `${slug}@${main}` : slug);

const MARK_RANK = { started: 1, retired: 2 } as const;

const rank = (child: ChildLine): number => (child.mark === undefined ? 0 : MARK_RANK[child.mark.kind]);

const furtherMarked: Rule<ChildLine | undefined> = (sides, clash, field) => {
  const { remote, local } = sides;
  if (remote === undefined || local === undefined || rank(remote) === rank(local)) return contradiction(sides, clash, field);
  return rank(remote) > rank(local) ? remote : local;
};

const unresolved = ({ resolved, ...question }: Question): Omit<Question, 'resolved'> => question;

const resolvedEither: Rule<Question | undefined> = (sides, clash, field) => {
  const { remote, local } = sides;
  if (remote === undefined || local === undefined || !same(unresolved(remote), unresolved(local))) return contradiction(sides, clash, field);
  return remote.resolved ? remote : local;
};

const STEP_STATUSES = ['todo', 'red', 'green', 'reviewed', 'done'];

const furtherStatus: Rule<string> = (sides, clash, field) => {
  const [remote, local] = [sides.remote, sides.local].map((status) => STEP_STATUSES.indexOf(status));
  if (remote === -1 || local === -1) return contradiction(sides, clash, field);
  return remote > local ? sides.remote : sides.local;
};

const mergedStep: Rule<Step | undefined> = (sides, clash, field) => {
  const { base, remote, local } = sides;
  if (remote === undefined || local === undefined) return contradiction(sides, clash, field);
  return mergeObject({ base, remote, local }, { status: furtherStatus }, clash, field);
};

/** The items of `items` that are not `base`, when `items` keeps every item of `base` in order; undefined otherwise. */
function beyond<T>(items: readonly T[], base: readonly T[]): T[] | undefined {
  const rest: T[] = [];
  let kept = 0;
  for (const item of items) {
    if (kept < base.length && same(item, base[kept])) kept += 1;
    else rest.push(item);
  }
  return kept === base.length ? rest : undefined;
}

/**
 * What each side added to `base`, when the local side only appended to it and the remote keeps all of it in order;
 * undefined otherwise. The merge puts local additions after the remote's, so one made mid-list would land under another
 * heading.
 */
function additions<T>({ base, remote, local }: Sides<readonly T[]>): { theirs: T[]; ours: T[] } | undefined {
  const [theirs, ours] = [beyond(remote, base), beyond(local, base)];
  if (theirs === undefined || ours === undefined || !startsWith(local, base)) return undefined;
  return { theirs, ours };
}

/**
 * A block of appended text: a `### ` heading with the lines up to the next one, its blank last lines dropped, or a line
 * before the first heading. Blank lines at the start and at the end are no block.
 */
function blocks(lines: readonly string[]): string[][] {
  const found: string[][] = [];
  for (const line of lines) {
    const last = found.at(-1);
    if (line.startsWith('### ')) found.push([line]);
    else if (last?.[0].startsWith('### ')) last.push(line);
    else if (line !== '' || last !== undefined) found.push([line]);
  }
  for (const block of found) while (block.length > 1 && block.at(-1) === '') block.pop();
  while (found.at(-1)?.[0] === '') found.pop();
  return found;
}

/**
 * Text both sides only appended to: the remote's, then each block added here that the remote did not add too, a heading
 * after a blank line. A heading both added with a different text is a contradiction.
 */
function appendedText(sides: Sides<string[] | undefined>, clash: Clash, field: string): string[] {
  const { base = [], remote = [], local = [] } = sides;
  const added = additions({ base, remote, local });
  if (added === undefined) return contradiction({ base, remote, local }, clash, field);
  const theirs = blocks(added.theirs);
  const text = [...remote];
  for (const block of blocks(added.ours)) {
    if (block[0] !== '' && theirs.some((other) => same(other, block))) continue;
    const heading = block[0].startsWith('### ') ? block[0] : undefined;
    if (heading !== undefined && theirs.some((other) => other[0] === heading)) return contradiction({ base, remote, local }, clash, field);
    if (heading !== undefined && text.length > 0 && text.at(-1) !== '') text.push('');
    text.push(...block);
  }
  return text;
}

/** Items both sides only added to: the remote's, then each item added here that the remote did not add too. */
function appendedItems<T>(sides: Sides<T[]>, clash: Clash, field: string): T[] {
  const added = additions(sides);
  if (added === undefined) return contradiction(sides, clash, field);
  return [...sides.remote, ...added.ours.filter((item) => !added.theirs.some((other) => same(other, item)))];
}

/** The labels each side kept or added, as sets; a merge that keeps none is a contradiction. */
const mergedLabels: Rule<string[] | undefined> = (sides, clash, field) => {
  const { base = [], remote = [], local = [] } = sides;
  const dropped = (label: string): boolean => base.includes(label) && !(remote.includes(label) && local.includes(label));
  const labels = [...new Set([...remote, ...local])].filter((label) => !dropped(label));
  return labels.length === 0 ? contradiction(sides, clash, field) : labels;
};

/**
 * One start id: its later state, with the thread either side recorded; in one state, as after two takeovers, the
 * upstream side's. Two starts, one live: the live one. A live start still `reserved`, which cannot have opened a thread,
 * over an expired one that may have, takes that one over, as a start on a clone that had seen it would have, so its id,
 * and the lookup of its thread, survive. Two starts both live, or neither: one that may have opened a thread over one
 * that cannot have, else the upstream side's, which is pushed already, so the loser of a push race sees the winner once
 * its rebase is done. So no merge replaces a start that may have opened a thread with one that cannot have.
 */
const mergedStart =
  (now: Date): Rule<Start | undefined> =>
  ({ remote, local }) => {
    if (remote !== undefined && local !== undefined && remote.id === local.id) {
      const [later, other] = START_STATES.indexOf(local.state) > START_STATES.indexOf(remote.state) ? [local, remote] : [remote, local];
      const thread = later.thread ?? other.thread;
      return thread === undefined ? later : { ...later, thread };
    }
    const [remoteLive, localLive] = [isLiveStart(remote, now), isLiveStart(local, now)];
    if (remoteLive === localLive) return mayHaveThread(local) && !mayHaveThread(remote) ? local : remote;
    const [live, other] = (localLive ? [local, remote] : [remote, local]) as [Start, Start | undefined];
    return live.state === 'reserved' && mayHaveThread(other) ? takenOver(other, live) : live;
  };

const RECORD_RULES: Rules<TaskRecord> = {
  labels: mergedLabels,
  reviewRounds: ({ remote, local }) => Math.max(remote ?? 0, local ?? 0),
  reviews: ({ base = [], remote = [], local = [] }, clash, field) => appendedItems({ base, remote, local }, clash, field),
  plan: (sides, clash, field) => mergeObject(sides, { steps: keyed((step) => step.n, mergedStep) }, clash, field),
  decisions: appendedItems,
  constraints: appendedItems,
  questions: keyed((question) => String(question.id), resolvedEither),
  stepReports: appendedItems,
  report: appendedText,
  children: keyed(childKey, furtherMarked, childName),
  childNotes: appendedText,
  notes: appendedText,
};

/**
 * `remote` and `local`, two edits of the task record `base`, merged field by field: a field one side changed takes that
 * change, and a field both changed takes the merge its rule gives. Where the remote's order and the local's differ, the
 * remote's comes first, then what only the local added. `remote` is the upstream side, as in a rebase; `now` tells a
 * live start from an expired one.
 */
export function mergeRecords(base: TaskRecord, remote: TaskRecord, local: TaskRecord, now: Date = runClock().now()): RecordMerge {
  const fields: string[] = [];
  const record = mergeObject({ base, remote, local }, { ...RECORD_RULES, start: mergedStart(now) }, (field) => void fields.push(field));
  return fields.length === 0 ? { ok: true, record } : { ok: false, fields };
}

/**
 * The `created` time, as toISOString writes it, of a record `remote` and `local` edited from `base`: the one a side
 * changed, or the earlier when both changed it, as a task is created only once.
 */
export function mergeCreated(base: string | undefined, remote: string | undefined, local: string | undefined): string | undefined {
  return threeWay({ base, remote, local }, () => (remote === undefined || (local !== undefined && local < remote) ? local : remote));
}
