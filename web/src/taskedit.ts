import { isKind, STAGES } from '../../tools/ledger/kinds.ts';
import { isLabel } from '../../tools/ledger/labels.ts';
import type { Tag } from '../../tools/ledger/notes.ts';
import { readRequirement } from '../../tools/ledger/requires.ts';
import type { ApiFailure, NewTaskBody, TaskRecord, TaskWrite, Unavailable } from './writeapi.ts';

export type { Tag };

/** How a decision is known. tools/ledger/notes.ts has the same list, in a module the page cannot load. */
export const TAGS = ['observed', 'confirmed', 'inferred'] as const satisfies readonly Tag[];

export const KINDS = Object.keys(STAGES);

/** At most this many notes items go in one write, as ledger serve refuses more (MAX_NOTES in tools/ledger/serve.ts). */
export const MAX_NOTE_ITEMS = 50;

/** A new slug, as `ledger task new` takes it: NEW_SLUG in tools/ledger/format.ts, a module the page cannot load. */
const NEW_SLUG = /^[a-z0-9][a-z0-9-]*$/;

/** Whether a task is held, and why: a task is parked or blocked, never both. */
export type Hold = { state: 'none' } | { state: 'parked'; reason: string } | { state: 'blocked'; on: string };

/** The fields of a task the editor changes, as the person has them now. */
export interface TaskDraft {
  goal: string;
  kind: string;
  labels: string[];
  requires: string[];
  next: string;
  hold: Hold;
}

/** Text as the ledger keeps a goal or a reason: one line. */
const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

const either = (words: readonly string[]): string => `${words.slice(0, -1).join(', ')} or ${words.at(-1)}`;

const sameSet = (a: readonly string[], b: readonly string[]): boolean => {
  const set = new Set(a);
  return set.size === new Set(b).size && b.every((each) => set.has(each));
};

/** `given` without blanks, each once, in the order given; labels are lowercased, as the CLI lowers them. */
const labelsOf = (given: readonly string[]): string[] => [...new Set(given.map((label) => label.trim().toLowerCase()).filter((label) => label !== ''))];
const requirementsOf = (given: readonly string[]): string[] => [...new Set(given.map((text) => text.trim()).filter((text) => text !== ''))];

function labelProblem(labels: readonly string[]): string | undefined {
  const bad = labels.find((label) => !isLabel(label));
  return bad && `"${bad}" is not a label. A label is 1 to 40 lowercase letters, digits, dots, underscores and hyphens, and starts with a letter or digit.`;
}

function requirementProblem(requires: readonly string[]): string | undefined {
  const bad = requires.find((text) => readRequirement(text) === undefined);
  return bad && `"${bad}" is not a requirement. Write it as xcode>=<version> or xcode=<version>, such as xcode>=27.3.`;
}

const kindProblem = (kind: string): string | undefined => (isKind(kind) ? undefined : `"${kind}" is not a kind. A kind is ${either(KINDS)}.`);

// The CLI reads a task with no kind as code.
const kindOf = (record: TaskRecord): string => record.kind ?? 'code';

// tools/ledger/states.ts lets only an active task become parked or blocked; it reads a backlog ledger as active.
const HOLDABLE = ['active', 'backlog'];

/** A parked line without a reason still parks the task, so the status says so too. */
function holdOf({ status, parkedReason, blockedOn }: TaskRecord): Hold {
  if (status === 'parked' || parkedReason !== null) return { state: 'parked', reason: parkedReason ?? '' };
  if (status === 'blocked' || blockedOn !== null) return { state: 'blocked', on: blockedOn ?? '' };
  return { state: 'none' };
}

export function draftOf(record: TaskRecord): TaskDraft {
  return {
    goal: record.goal ?? '',
    kind: kindOf(record),
    labels: [...record.labels],
    requires: [...record.requires],
    next: record.next ?? '',
    hold: holdOf(record),
  };
}

const holdText = (hold: Hold): string => (hold.state === 'parked' ? oneLine(hold.reason) : hold.state === 'blocked' ? oneLine(hold.on) : '');

/**
 * The writes that move a task from `before` to `after`. A parked or blocked task can only become active, so a task that
 * changes from one to the other is released first.
 */
function holdWrites(before: Hold, after: Hold): TaskWrite[] | string {
  if (before.state === after.state && holdText(before) === holdText(after)) return [];
  const release: TaskWrite[] = before.state === after.state || before.state === 'none' ? [] : [{ word: before.state === 'parked' ? 'unpark' : 'unblock', body: {} }];
  if (after.state === 'none') return release;
  const text = holdText(after);
  if (after.state === 'parked') return text === '' ? 'A parked task needs a reason.' : [...release, { word: 'park', body: { reason: text } }];
  return text === '' ? 'Say what the task is blocked on.' : [...release, { word: 'block', body: { on: text } }];
}

/**
 * The writes that turn `record` into `draft`, in the order they run: none for an unchanged draft. A string says why the
 * draft cannot be saved; then nothing is written.
 */
export function draftWrites(record: TaskRecord, draft: TaskDraft): TaskWrite[] | string {
  const writes: TaskWrite[] = [];

  const goal = oneLine(draft.goal);
  const goalChanged = goal !== oneLine(record.goal ?? '');
  if (goalChanged && goal === '') return 'The goal cannot be empty.';
  const kind = draft.kind.trim();
  const kindChanged = kind !== kindOf(record);
  const badKind = kindChanged ? kindProblem(kind) : undefined;
  if (badKind !== undefined) return badKind;
  if (goalChanged || kindChanged) writes.push({ word: 'edit', body: { ...(goalChanged && { goal }), ...(kindChanged && { kind }) } });

  const labels = labelsOf(draft.labels);
  const add = labels.filter((label) => !record.labels.includes(label));
  const remove = record.labels.filter((label) => !labels.includes(label));
  const badLabel = labelProblem(add);
  if (badLabel !== undefined) return badLabel;
  if (add.length > 0 || remove.length > 0) writes.push({ word: 'labels', body: { add, remove } });

  const requirements = requirementsOf(draft.requires);
  if (!sameSet(requirements, record.requires)) {
    const badRequirement = requirementProblem(requirements);
    if (badRequirement !== undefined) return badRequirement;
    writes.push({ word: 'requires', body: { requirements } });
  }

  const next = oneLine(draft.next);
  if (next !== oneLine(record.next ?? '')) {
    // ledger notes next replaces the next step, and nothing clears it.
    if (next === '') return 'The next step can be changed, but not cleared.';
    writes.push({ word: 'notes', body: { items: [['next', '--', next]] } });
  }

  const before = holdOf(record);
  const hold = holdWrites(before, draft.hold);
  if (Array.isArray(hold) && hold.some(({ word }) => word === 'park' || word === 'block') && before.state === 'none' && !HOLDABLE.includes(record.status)) {
    return `The task is ${record.status}, so it cannot be parked or blocked. Only an active task can.`;
  }
  return typeof hold === 'string' ? hold : [...writes, ...hold];
}

export type NoteSection = 'decision' | 'constraint' | 'question' | 'note';

export type NoteChange =
  | { add: 'decision'; text: string; because: string; tag: Tag }
  | { add: 'constraint'; text: string; source: string }
  | { add: 'question'; text: string }
  | { add: 'note'; text: string }
  | { remove: NoteSection; number: number };

type NoteAdd = Extract<NoteChange, { add: NoteSection }>;
type NoteRemove = Extract<NoteChange, { remove: NoteSection }>;

const entriesOf = (record: TaskRecord, section: NoteSection) =>
  ({ decision: record.decisions, constraint: record.constraints, question: record.questions, note: record.notes })[section];

/** A user's text goes only after -- or in --option=value, so notes batch never reads it as an option. */
function addItem(change: NoteAdd): string[] | string {
  const text = change.text.trim();
  if (text === '') return `The ${change.add} is empty.`;
  switch (change.add) {
    case 'decision': {
      const because = change.because.trim();
      if (because === '') return 'Say why the decision was made.';
      if (!TAGS.includes(change.tag)) return `A decision is known as ${either(TAGS)}, not "${String(change.tag)}".`;
      return ['decide', `--because=${because}`, `--tag=${change.tag}`, '--', text];
    }
    case 'constraint': {
      const source = change.source.trim();
      return source === '' ? 'Say where the constraint comes from.' : ['constraint', `--source=${source}`, '--', text];
    }
    case 'question':
      return ['question', '--', text];
    case 'note':
      return ['note', '--', text];
  }
}

function removeProblem(record: TaskRecord, { remove, number }: NoteRemove): string | undefined {
  const entry = Number.isInteger(number) ? entriesOf(record, remove).find((each) => each.number === number) : undefined;
  if (entry === undefined) return `There is no ${remove} ${number}.`;
  if ('removable' in entry && !entry.removable) return `Note ${number} cannot be removed: it is a copied heading, or the line that says the task was revived.`;
  return undefined;
}

/**
 * The write that makes `changes` to the notes of `record`: none for no change, else one notes write. Removes go first,
 * highest number first, as each remove renumbers the entries after it in its section. A string says why the changes
 * cannot be saved; then nothing is written.
 */
export function noteWrites(record: TaskRecord, changes: readonly NoteChange[]): TaskWrite[] | string {
  const removes = new Map<string, NoteRemove>();
  const adds: string[][] = [];
  for (const change of changes) {
    if ('remove' in change) {
      const problem = removeProblem(record, change);
      if (problem !== undefined) return problem;
      removes.set(`${change.remove} ${change.number}`, change);
    } else {
      const item = addItem(change);
      if (typeof item === 'string') return item;
      adds.push(item);
    }
  }
  const removeItems = [...removes.values()].sort((a, b) => b.number - a.number).map(({ remove, number }) => ['remove', remove, String(number)]);
  const items = [...removeItems, ...adds];
  if (items.length > MAX_NOTE_ITEMS) return `One save takes at most ${MAX_NOTE_ITEMS} note changes, and this one has ${items.length}. Save them in parts.`;
  return items.length === 0 ? [] : [{ word: 'notes', body: { items } }];
}

/**
 * What deleting a task does from the page. Only a backlog task is discarded here; retire and abandon stay in the CLI,
 * as they archive the task and settle its worktree and PR.
 */
export type DeleteAction = { action: 'discard'; write: TaskWrite; confirm: string } | { action: 'command'; reason: string; command: string };

export function deleteAction({ status }: TaskRecord, slug: string): DeleteAction {
  if (status !== 'backlog') return { action: 'command', reason: 'Only a backlog task can be deleted here. To retire this one, run:', command: `/ledger:retire ${slug}` };
  // LLP 0003: task discard keeps no archive copy, so what the ledger held is gone.
  return { action: 'discard', write: { word: 'discard', body: {} }, confirm: `Delete ${slug}? Its ledger is deleted, with no copy in the archive, so its goal and notes are lost.` };
}

export interface NewTask {
  slug: string;
  goal: string;
  kind?: string;
  labels?: string[];
  requires?: string[];
}

/** The body that makes `task`, checked as `ledger task new` checks it; a string says why it cannot be made. */
export function newTaskBody(task: NewTask): NewTaskBody | string {
  const slug = task.slug.trim();
  if (!NEW_SLUG.test(slug)) {
    return slug === ''
      ? 'A new task needs a slug.'
      : `"${slug}" cannot name a new task. A slug starts with a lowercase letter or digit and has only lowercase letters, digits and hyphens.`;
  }
  const goal = oneLine(task.goal);
  if (goal === '') return 'A new task needs a goal.';
  const kind = task.kind?.trim() ?? '';
  const badKind = kind === '' ? undefined : kindProblem(kind);
  if (badKind !== undefined) return badKind;
  const labels = labelsOf(task.labels ?? []);
  const requires = requirementsOf(task.requires ?? []);
  const problem = labelProblem(labels) ?? requirementProblem(requires);
  if (problem !== undefined) return problem;
  return { slug, goal, ...(kind !== '' && { kind }), ...(labels.length > 0 && { labels }), ...(requires.length > 0 && { requires }) };
}

/** The one line the page shows for a request that did not go through. */
export function failureMessage(failure: ApiFailure | Unavailable): string {
  const error = oneLine(failure.error);
  return failure.outcome === 'needsOperator' ? `${error} The operator needs to settle this at the command line.` : error;
}
