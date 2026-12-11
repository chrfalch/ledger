import { isKind, STAGES } from '../../tools/ledger/kinds.ts';
import { isLabel } from '../../tools/ledger/labels.ts';
import type { Tag } from '../../tools/ledger/notes.ts';
import { readRequirement } from '../../tools/ledger/requires.ts';
import type { ApiFailure, NewTaskBody, TaskClient, TaskName, TaskRecord, TaskWrite, Unavailable, WritesRun } from './writeapi.ts';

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

/** The write of notes batch items: the note changes and the next step. */
export type NotesWrite = Extract<TaskWrite, { word: 'notes' }>;

const isNotes = (write: TaskWrite): write is NotesWrite => write.word === 'notes';
const isNextItem = ([word]: readonly string[]): boolean => word === 'next';
/** Whether `write` holds note changes, which name entries by number, and not only the next step. */
const holdsNoteChanges = (write: NotesWrite): boolean => !write.body.items.every(isNextItem);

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

/** goalText in tools/ledger/write.ts, a module the page cannot load: the ledger would not read such a goal back as the goal. */
function goalProblem(goal: string): string | undefined {
  const fence = /^(`{3,}|~{3,})(.*)$/.exec(goal);
  const opensFence = fence !== null && !(fence[1].startsWith('`') && fence[2].includes('`'));
  if (!goal.startsWith('#') && !/^<.*>$/.test(goal) && !opensFence) return undefined;
  return `A goal cannot start with #, \`\`\` or ~~~, or be a <placeholder>, as the ledger would not read it back as the goal: "${goal}".`;
}

const kindProblem = (kind: string): string | undefined => (isKind(kind) ? undefined : `"${kind}" is not a kind. A kind is ${either(KINDS)}.`);

// The CLI reads a task with no kind as code.
const kindOf = (record: TaskRecord): string => record.kind ?? 'code';

/**
 * Whether the person may park, block or release the task. tools/ledger/states.ts lets only an active task become parked
 * or blocked, and a parked or blocked one only active; it goes by the task's state, so a backlog task can be held too.
 */
export const canHold = ({ state }: TaskRecord): boolean => state === 'active' || state === 'parked' || state === 'blocked';

function holdOf({ state, parkedReason, blockedOn }: TaskRecord): Hold {
  if (state === 'parked') return { state, reason: parkedReason ?? '' };
  if (state === 'blocked') return { state, on: blockedOn ?? '' };
  return { state: 'none' };
}

export function draftOf(record: TaskRecord): TaskDraft {
  return {
    goal: record.goal ?? '',
    kind: kindOf(record),
    labels: [...record.labels],
    // Each once, as task requires stores them (requirementsOf in tools/ledger/requires.ts), so the form shows what a save sends.
    requires: requirementsOf(record.requires),
    next: record.next ?? '',
    hold: holdOf(record),
  };
}

const holdText = (hold: Hold): string => (hold.state === 'parked' ? oneLine(hold.reason) : hold.state === 'blocked' ? oneLine(hold.on) : '');

/** The notes write that sets the next step: notes next replaces it. */
const nextWrite = (next: string): NotesWrite => ({ word: 'notes', body: { items: [['next', '--', next]] } });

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
 * The writes that turn `record` into `draft`, in the order they run: none for an unchanged draft. A changed next step goes
 * last, in a notes write, which saveWrites joins with the note changes. A string says why the draft cannot be saved; then
 * nothing is written.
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

  // The draft holds each requirement once, so a stored list that holds one twice is no change until the person changes it.
  const requirements = requirementsOf(draft.requires);
  if (!same(requirements, requirementsOf(record.requires))) {
    const badRequirement = requirementProblem(requirements);
    if (badRequirement !== undefined) return badRequirement;
    writes.push({ word: 'requires', body: { requirements } });
  }

  const next = oneLine(draft.next);
  const nextChanged = next !== oneLine(record.next ?? '');
  // ledger notes next replaces the next step, and nothing clears it.
  if (nextChanged && next === '') return 'The next step can be changed, but not cleared.';

  const hold = holdWrites(holdOf(record), draft.hold);
  if (Array.isArray(hold) && hold.length > 0 && !canHold(record)) return `The task is ${record.state}, so it cannot be parked or blocked. Only an active task can.`;
  if (typeof hold === 'string') return hold;
  return [...writes, ...hold, ...(nextChanged ? [nextWrite(next)] : [])];
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** A draft moved onto the task as another writer left it, and the line that names the edit it could not keep, if any. */
export interface Rebased {
  draft: TaskDraft;
  dropped: string | undefined;
}

/** What a person reads when the form drops their park or block, as the task is `state` now. */
function droppedHold(hold: Exclude<Hold, { state: 'none' }>, state: string): string {
  const text = holdText(hold);
  const edit = hold.state === 'parked' ? `Your park${text === '' ? '' : ` with the reason "${text}"`}` : `Your block${text === '' ? '' : ` on "${text}"`}`;
  return `${edit} was dropped, as the task is ${state} now, and only an active task can be parked or blocked.`;
}

/**
 * `draft`, made from `opened`, moved onto `current`, the task as another writer left it: each field the person changed
 * keeps their value, and the rest is the task's now. Labels keep the person's adds and removes. A park or block the task
 * can no longer take is dropped, and `dropped` says so.
 */
export function rebaseDraft(opened: TaskRecord, draft: TaskDraft, current: TaskRecord): Rebased {
  const before = draftOf(opened);
  const now = draftOf(current);
  const mine = <K extends keyof TaskDraft>(key: K): TaskDraft[K] => (same(draft[key], before[key]) ? now[key] : draft[key]);
  const removed = before.labels.filter((label) => !draft.labels.includes(label));
  const added = draft.labels.filter((label) => !before.labels.includes(label) && !now.labels.includes(label));
  const hold = mine('hold');
  const lost = canHold(current) || hold.state === 'none' ? undefined : hold;
  return {
    draft: {
      goal: mine('goal'),
      kind: mine('kind'),
      labels: [...now.labels.filter((label) => !removed.includes(label)), ...added],
      requires: mine('requires'),
      next: mine('next'),
      hold: lost === undefined ? hold : now.hold,
    },
    dropped: lost === undefined ? undefined : droppedHold(lost, current.state),
  };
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
export function noteWrites(record: TaskRecord, changes: readonly NoteChange[]): NotesWrite[] | string {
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

/** `status` is where the task is kept, as the record and the board both give it. */
export function deleteAction({ status }: { status: string }, slug: string): DeleteAction {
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
  const badGoal = goalProblem(goal);
  if (badGoal !== undefined) return badGoal;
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

/** Why a discard did not go through, as a person reads it. One whose answer never came may still have deleted the task. */
export function discardProblem(failure: ApiFailure): string {
  const message = failureMessage(failure);
  return failure.outcome === 'failed' ? `${message} It is not known whether the task was deleted. Check the board.` : message;
}

/** What a write changes, as a person names it. */
export function writeName(write: TaskWrite): string {
  switch (write.word) {
    case 'edit':
      return write.body.goal !== undefined && write.body.kind !== undefined ? 'the goal and kind' : write.body.goal !== undefined ? 'the goal' : 'the kind';
    case 'labels':
      return 'the labels';
    case 'requires':
      return 'the requirements';
    case 'notes': {
      const next = write.body.items.some(isNextItem);
      return next && holdsNoteChanges(write) ? 'the notes and the next step' : next ? 'the next step' : 'the notes';
    }
    case 'park':
      return 'parking the task';
    case 'unpark':
      return 'unparking the task';
    case 'block':
      return 'blocking the task';
    case 'unblock':
      return 'unblocking the task';
    case 'discard':
      return 'deleting the task';
  }
}

const listed = (names: readonly string[]): string => (names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

/**
 * What a person reads when a save stopped: the write that stopped it and why, what that write may have done, then the
 * writes before it. A write is never called unsaved: one CLI command can change the task before it is refused, as
 * notes label add writes the labels before it registers them, and a write whose answer never came may have gone
 * through. A labels write refused after its add went through names the labels it added.
 */
export function stopLines({ applied, stopped }: WritesRun): string[] {
  if (stopped === undefined) return [];
  const { write, failure } = stopped;
  const before = applied.length === 0 ? 'No change was saved before it.' : `Saved before it: ${listed(applied.map(writeName))}.`;
  if (failure.outcome === 'failed') return [failureMessage(failure), `It is not known whether this was saved: ${writeName(write)}.`, before];
  const added = failure.added ?? [];
  const partly =
    added.length === 0 ? 'It may have changed part of the task before it was refused.' : `It saved the new ${added.length === 1 ? 'label' : 'labels'} ${added.join(', ')} before it was refused.`;
  return [`The ledger refused ${writeName(write)}: ${failureMessage(failure)}`, partly, before];
}

/**
 * The writes of one save: those of the fields, in the order they run, then one notes write with the note changes and the
 * next step. notes batch makes all its items or none, so a refused note change leaves the next step unsaved too.
 */
export interface SaveWrites {
  fields: TaskWrite[];
  notes: NotesWrite | undefined;
}

/** The writes that save `draft` and `changes` onto `record`, or why they cannot be saved. */
export function saveWrites(record: TaskRecord, draft: TaskDraft, changes: readonly NoteChange[]): SaveWrites | string {
  const writes = draftWrites(record, draft);
  if (typeof writes === 'string') return writes;
  const staged = noteWrites(record, changes);
  if (typeof staged === 'string') return staged;
  // notes batch makes its items in order, and the next step renumbers no entry, so it can follow the removes and adds.
  const items = [...staged, ...writes.filter(isNotes)].flatMap(({ body }) => body.items);
  if (items.length > MAX_NOTE_ITEMS) return `One save takes at most ${MAX_NOTE_ITEMS} note changes, counting the new next step, and this one has ${items.length}. Save them in parts.`;
  return { fields: writes.filter((write) => !isNotes(write)), notes: items.length === 0 ? undefined : { word: 'notes', body: { items } } };
}

/** Said when staged note changes are dropped, as another write may have moved the entries they name by number. */
export const NOTES_DROPPED = 'Your note changes were dropped, as the notes may have moved. Make them again.';

const noteSectionsOf = ({ decisions, constraints, questions, notes }: TaskRecord) => ({ decisions, constraints, questions, notes });
const sameNotes = (a: TaskRecord, b: TaskRecord): boolean => same(noteSectionsOf(a), noteSectionsOf(b));

/** `write` without its note changes: the next step alone, or no write. */
function nextStepOf(write: NotesWrite): NotesWrite | undefined {
  const items = write.body.items.filter(isNextItem);
  return items.length === 0 ? undefined : { word: 'notes', body: { items } };
}

/**
 * How the writes of a save went: what a person reads of them, none when every write went through, and whether the staged
 * note changes are still unsent and so could go in a later save.
 */
interface Sent {
  lines: string[];
  unsent: boolean;
}

/**
 * Runs the writes of `save`: the fields, then the notes write. A field write can move the notes, as task requires drops
 * each `- requires:` line a record keeps under a copy of ## Location in them, so after one the task is read again, and
 * the note changes go only while the note sections are as the form opened them. A changed next step goes either way.
 */
async function sendWrites(client: Pick<TaskClient, 'read' | 'writeAll'>, task: TaskName, opened: TaskRecord, { fields, notes }: SaveWrites): Promise<Sent> {
  const writeAll = async (writes: readonly TaskWrite[]): Promise<WritesRun> => (writes.length === 0 ? { applied: [], stopped: undefined } : client.writeAll(task, writes));
  const saved = (applied: readonly TaskWrite[]): string => `Saved: ${listed(applied.map(writeName))}.`;
  const staged = notes !== undefined && holdsNoteChanges(notes);
  const ran = await writeAll(fields);
  if (ran.stopped !== undefined || notes === undefined) return { lines: stopLines(ran), unsent: staged };
  const check = staged && fields.length > 0 ? await client.read(task) : undefined;
  if (check !== undefined && check.outcome !== 'ok') {
    const unchecked = `The page did not send ${writeName(notes)}, as it could not read the task again to check the note changes: ${failureMessage(check)}`;
    return { lines: [unchecked, saved(ran.applied)], unsent: true };
  }
  const moved = check !== undefined && !sameNotes(check.data, opened);
  const sending = moved ? nextStepOf(notes) : notes;
  const last = await writeAll(sending === undefined ? [] : [sending]);
  const run: WritesRun = { applied: [...ran.applied, ...last.applied], stopped: last.stopped };
  if (moved) return { lines: [...(run.stopped === undefined ? [saved(run.applied)] : stopLines(run)), NOTES_DROPPED], unsent: false };
  // A notes write whose answer never came may have gone through.
  return { lines: stopLines(run), unsent: staged && run.stopped !== undefined && run.stopped.failure.outcome !== 'failed' };
}

/**
 * How a save ended. `changed`: the task was not as the form opened it, so nothing was written. `stopped`: not every
 * change was saved, as a write did not go through or the note changes were held back; `lines` say what was and was not
 * saved, and `notesKept` whether the staged note changes are still unsent and still name the entries they named.
 * `lost`: the writes ran, but the task could not be read after them.
 */
export type SaveResult =
  | { outcome: 'saved'; record: TaskRecord }
  | { outcome: 'changed'; record: TaskRecord }
  | { outcome: 'stopped'; record: TaskRecord; lines: string[]; notesKept: boolean }
  | { outcome: 'unread'; message: string }
  | { outcome: 'lost'; message: string };

/**
 * Saves `save`, made from `opened`. The task is read first, as a note remove names its entry by number, and a change
 * since the form opened can move that number to another entry; it is read again after, so the next save starts from
 * what was written, writes that went through before a stop included.
 */
export async function saveTask(client: Pick<TaskClient, 'read' | 'writeAll'>, task: TaskName, opened: TaskRecord, save: SaveWrites): Promise<SaveResult> {
  const first = await client.read(task);
  if (first.outcome !== 'ok') return { outcome: 'unread', message: `Nothing was saved, as the page could not read the task first: ${failureMessage(first)}` };
  if (!same(first.data, opened)) return { outcome: 'changed', record: first.data };
  const { lines, unsent } = await sendWrites(client, task, opened, save);
  const after = await client.read(task);
  if (after.outcome !== 'ok') {
    const unread = `the page could not read the task again: ${failureMessage(after)}`;
    return { outcome: 'lost', message: lines.length === 0 ? `Saved, but ${unread}` : [...lines, `And ${unread}`].join(' ') };
  }
  if (lines.length === 0) return { outcome: 'saved', record: after.data };
  const moved = unsent && !sameNotes(after.data, opened);
  return { outcome: 'stopped', record: after.data, lines: moved ? [...lines, NOTES_DROPPED] : lines, notesKept: unsent && !moved };
}
