// @ref LLP 0000#the-notes-commands — where each notes command writes today, and what check finds.
import path from 'node:path';
import { AUTONOMY_LEVEL_NAMES, isAutonomy, type Autonomy } from './autonomy.js';
import { knownSession } from './claims.js';
import { fail, Failure } from './failure.js';
import { exists } from './files.js';
import { reinstallShed, restoredSentence, type Reinstalled } from './install.js';
import { mainCheckout } from './git.js';
import { parseLedger } from './format.js';
import { FINISHED, isKind, KINDS, STAGES } from './kinds.js';
import { labelsOf } from './labels.js';
import { meterWarnings } from './meter.js';
import type { MeterEvent } from './meter-log.js';
import { CITATION_ADVICE, realPath, SESSION_CITATION } from './paths.js';
import { addOwnNotes, parseRecord, renderRecord, validateRecord, type Constraint, type Decision, type Question, type Step, type StepReport, type TaskRecord } from './record.js';
import { runClock } from './run-io.js';
import { checkTransition, stateOf } from './states.js';
import { notOnThisMachine, revivedCopy, type Task } from './tasks.js';
import { cascadeText, currentTask, liveTask, readLedger, registerLabels, relabelDescendants, today, updateActive, updateLedger, withLabels, type Context, type Linked } from './write.js';

export const TAGS = ['observed', 'confirmed', 'inferred'] as const;
export type Tag = (typeof TAGS)[number];

/**
 * The task `name` gives, else the one whose worktree holds the folder the command runs in. Never an archive copy, and
 * never a task of another machine: that fails before its text is read.
 */
function notesTarget(context: Context, name: string | undefined): Linked {
  const target = name === undefined ? worktreeTarget(context) : liveTask(context, name);
  return target.task.elsewhere ? fail(notOnThisMachine(target.task)) : target;
}

function worktreeTarget({ store, cwd }: Context): Linked {
  const task = currentTask(store, cwd) ?? fail('No task in this folder. Pass --task <slug>.');
  return { task, ref: { slug: task.slug, main: task.main ?? mainCheckout(cwd) ?? fail(`${cwd} is not inside a git repository.`) } };
}

const notesTask = (context: Context, name: string | undefined): Task => notesTarget(context, name).task;

/** `text`; a Failure when it cites a file in a Claude Code session folder, which macOS deletes. */
const uncited = (text: string): string => (SESSION_CITATION.test(text) ? fail(`${CITATION_ADVICE} Nothing was written; run the command again with that path.`) : text);

/** `text` without the white space around it; a Failure that names `what` when nothing is left, or when it cites a session file. */
function given(text: string, what: string): string {
  const trimmed = uncited(text.trim());
  return trimmed === '' ? fail(`${what} is empty.`) : trimmed;
}

/** `text` as a whole number from 1, such as a step or question number; a Failure that names `option` otherwise. */
export function positive(text: string, option: string): number {
  const trimmed = text.trim();
  return /^[1-9]\d*$/.test(trimmed) ? Number(trimmed) : fail(`${option} takes a whole number from 1, not "${text}".`);
}

/** The most characters of a rendered ledger: about 4k tokens, at 4 characters a token. */
export const LEDGER_SIZE_LIMIT = 16_000;

export const count = (n: number): string => n.toLocaleString('en-US');

function sizeProblem(record: TaskRecord): string[] {
  const markdown = renderRecord(record);
  if (markdown.length <= LEDGER_SIZE_LIMIT) return [];
  const { lines, sections } = parseLedger(markdown);
  const largest = sections
    .map(({ heading, start, end }) => ({ name: heading.replace(/ \(.*\)$/, ''), size: lines.slice(start, end).join('\n').length }))
    .sort((a, b) => b.size - a.size)
    .slice(0, 3)
    .map(({ name, size }) => `${name} (${count(size)})`);
  return [`The ledger is ${count(markdown.length)} characters, over the limit of ${count(LEDGER_SIZE_LIMIT)}. Shorten the largest sections: ${largest.join(', ')}.`];
}

function stageProblems({ kind = 'code', stage }: TaskRecord): string[] {
  if (!isKind(kind)) return [`The kind ${kind} is not one of ${KINDS}.`];
  const stages = STAGES[kind];
  return stage === undefined || stage === FINISHED || stages.includes(stage) ? [] : [`The stage ${stage} is neither ${FINISHED} nor a stage of a ${kind} task: ${stages.join(', ')}.`];
}

const autonomyProblems = ({ autonomy }: TaskRecord): string[] => (autonomy === undefined || isAutonomy(autonomy) ? [] : [`The autonomy ${autonomy} is not one of ${AUTONOMY_LEVEL_NAMES}.`]);

/** What `ledger notes check` finds beyond the record's shape. A resolved question blocks nothing. */
function problemsOf(record: TaskRecord): string[] {
  const steps = new Set(record.plan.steps.map(({ n }) => n));
  return [
    ...(record.goal.trim() === '' ? ['The goal is empty.'] : []),
    ...stageProblems(record),
    ...autonomyProblems(record),
    ...record.questions.flatMap(({ id, blocks, resolved }) =>
      blocks === undefined || resolved || steps.has(String(blocks)) ? [] : [`Question ${id} blocks step ${blocks}, which is not in the plan.`],
    ),
    ...record.stepReports.flatMap(({ step }) => (step === undefined || steps.has(step) ? [] : [`The report of step ${step} names a step that is not in the plan.`])),
    ...sizeProblem(record),
  ];
}

const REPORT_LINE_LIMIT = 160;
const isPastReview = (status: string): boolean => ['reviewed', 'done'].includes(status.trim().toLowerCase());

/** Shortens the report of each reviewed or done step to its first line: the full report is needed only until the review. */
function shortenReviewedReports({ plan, stepReports }: TaskRecord): void {
  const pastReview = new Set(plan.steps.filter(({ status }) => isPastReview(status)).map(({ n }) => n));
  for (const report of stepReports) {
    if (report.step === undefined || !pastReview.has(report.step)) continue;
    const first = report.text.split('\n').map((line) => line.trim()).find((line) => line !== '') ?? '';
    // By code point, so the cut never splits a character such as an emoji.
    const characters = [...first];
    report.text = characters.length > REPORT_LINE_LIMIT ? `${characters.slice(0, REPORT_LINE_LIMIT - 1).join('')}…` : first;
  }
}

/**
 * What a notes command does to a task's record, made once every check it can make without the record has passed. It
 * may still refuse with a Failure. It returns what it made.
 */
export type Change<T extends object> = (record: TaskRecord, task: Task) => T;

/** What the change that `P`, such as addStep, returns made, with the task's slug: what the command's text function reads. */
type Done<P extends (...args: never[]) => Change<object>> = ReturnType<ReturnType<P>> & { slug: string };

type Written<T> = T & { slug: string; ledger: string; warnings: string[] };

/**
 * Makes `change` to the record of a task and writes it when the result is a valid record; else nothing is written. The
 * warnings are what `ledger notes check` finds in the written record.
 */
export function writeChange<T extends object>(context: Context, name: string | undefined, change: Change<T>): Written<T> {
  return writeTask(context, notesTask(context, name), change);
}

/** writeChange for a task found already, as by a command that found it some other way than by its name. */
export function writeTaskChange<T extends object>(context: Context, task: Task, change: Change<T>): Written<T> {
  return writeTask(context, task.elsewhere ? fail(notOnThisMachine(task)) : task, change);
}

/** What writeChange would make and warn of, from the ledger as it is; nothing is written. */
export function previewChange<T extends object>(context: Context, name: string | undefined, change: Change<T>): Written<T> {
  const task = notesTask(context, name);
  const record = parseRecord(readLedger(context, task));
  return { ...change(record, task), slug: task.slug, ledger: task.file, warnings: problemsOf(record) };
}

/**
 * The record `apply` makes of `markdown`, the ledger of `task`, and what it gives; a Failure when that is no valid
 * record.
 */
function changed<T extends object>(markdown: string, task: Task, apply: Change<T>): { details: T; record: TaskRecord } {
  const record = parseRecord(markdown);
  const details = apply(record, task);
  shortenReviewedReports(record);
  try {
    validateRecord(record);
  } catch (error) {
    if (!(error instanceof Failure)) throw error;
    fail(`Did not write ${task.slug}: ${error.message}`);
  }
  return { details, record };
}

function writeTask<T extends object>(context: Context, task: Task, apply: Change<T>): Written<T> {
  let done: { details: T; record: TaskRecord } | undefined;
  updateLedger(context, task, (markdown) => {
    done = changed(markdown, task, apply);
    return renderRecord(done.record);
  });
  if (done === undefined) return fail(`The ledger ${task.file} is gone.`);
  return { ...done.details, slug: task.slug, ledger: task.file, warnings: problemsOf(done.record) };
}

const highestStep = (steps: Step[]): number => Math.max(0, ...steps.map(({ n }) => (/^\d+$/.test(n) ? Number(n) : 0)));

export function addStep(text: string, owner: string, note?: string): Change<{ step: Step }> {
  const fields = { step: given(text, 'The step'), status: 'todo', owner: given(owner, '--owner'), note: note === undefined ? '' : given(note, '--note') };
  return ({ plan }) => {
    const step: Step = { n: String(highestStep(plan.steps) + 1), ...fields };
    plan.steps.push(step);
    // A plan with steps reads back with no exampleRow, so a kept false would fail the round trip.
    delete plan.exampleRow;
    return { step };
  };
}

export const addStepText = ({ slug, step }: Done<typeof addStep>): string => `Added step ${step.n} to ${slug}.`;

/** Sets the status of plan step `n`, or its note, or both; an empty note clears it. */
export function setStep(n: number, { status, note }: { status?: string; note?: string }): Change<{ step: Step }> {
  if (status === undefined && note === undefined) fail('ledger notes step needs --status <status>, --note <text>, or both.');
  const fields = { ...(status === undefined ? {} : { status: given(status, '--status') }), ...(note === undefined ? {} : { note: uncited(note.trim()) }) };
  return ({ plan }, task) => {
    const step = plan.steps.find((each) => each.n === String(n)) ?? fail(`${task.slug} has no step ${n} in its plan.`);
    Object.assign(step, fields);
    return { step };
  };
}

export const setStepText = ({ slug, step }: Done<typeof setStep>): string => `Updated step ${step.n} of ${slug}.`;

export const approvePlan =
  (): Change<{ approved: string }> =>
  ({ plan }) => {
    plan.approved = today();
    return { approved: plan.approved };
  };

export const approvePlanText = ({ slug, approved }: Done<typeof approvePlan>): string => `Approved the plan of ${slug} on ${approved}.`;

/** A text with no sentence end, such as a bare phrase, is one sentence. */
const sentences = (text: string): number => Math.max(1, text.match(/[.!?](?=\s|$)/g)?.length ?? 0);

/** Sets the summary the plan gate asks about, in place of any earlier one: one line of at most two sentences. */
export function setPlanSummary(text: string): Change<{ summary: string }> {
  const summary = given(text, 'The summary');
  if (/[\r\n]/.test(summary)) fail('The summary must be one line.');
  if (sentences(summary) > 2) fail('The summary has more than two sentences. Shorten it to at most two.');
  return ({ plan }) => {
    plan.summary = summary;
    return { summary };
  };
}

export const setPlanSummaryText = ({ slug }: Done<typeof setPlanSummary>): string => `Set the plan summary of ${slug}.`;

export function addDecision(text: string, because: string, tag: Tag): Change<{ number: number; decision: Decision }> {
  const decision: Decision = { text: given(text, 'The decision'), reason: given(because, '--because'), tag, date: today() };
  return ({ decisions }) => ({ number: decisions.push(decision), decision });
}

export const addDecisionText = ({ slug, number }: Done<typeof addDecision>): string => `Added decision ${number} to ${slug}.`;

export function addConstraint(text: string, source: string, tag?: Tag): Change<{ number: number; constraint: Constraint }> {
  const constraint: Constraint = { text: given(text, 'The constraint'), source: given(source, '--source'), ...(tag === undefined ? {} : { tag }) };
  return ({ constraints }) => ({ number: constraints.push(constraint), constraint });
}

export const addConstraintText = ({ slug, number }: Done<typeof addConstraint>): string => `Added constraint ${number} to ${slug}.`;

export function addQuestion(text: string, blocks?: number): Change<{ question: Question }> {
  const asked = given(text, 'The question');
  return ({ questions }) => {
    const question: Question = { id: questions.length + 1, text: asked, ...(blocks === undefined ? {} : { blocks }) };
    questions.push(question);
    return { question };
  };
}

export const addQuestionText = ({ slug, question }: Done<typeof addQuestion>): string => `Added question ${question.id} to ${slug}.`;

export const resolveQuestion =
  (id: number): Change<{ question: Question }> =>
  ({ questions }, task) => {
    const question = questions.find((each) => each.id === id) ?? fail(`${task.slug} has no question ${id}.`);
    if (question.resolved) fail(`Question ${id} of ${task.slug} is already resolved.`);
    question.resolved = true;
    return { question };
  };

export const resolveQuestionText = ({ slug, question }: Done<typeof resolveQuestion>): string => `Resolved question ${question.id} of ${slug}.`;

/** `file` as a step report names it: relative to the task's worktree when it lies inside, else absolute. */
function reportPath(task: Task, file: string): string {
  if (task.worktree === undefined) return file;
  const relative = path.relative(task.worktree, file);
  const outside = relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
  return outside ? file : relative;
}

/** Only the path is kept, not the file's text, so the ledger stays small. A relative `file` is from `cwd`. */
export function reportStep(cwd: string, step: number, file: string): Change<{ report: Required<StepReport> }> {
  const absolute = path.resolve(cwd, given(file, '--file'));
  if (!exists(absolute)) fail(`No file at ${absolute}.`);
  uncited(absolute);
  uncited(realPath(absolute));
  return ({ plan, stepReports }, task) => {
    const n = String(step);
    if (!plan.steps.some((each) => each.n === n)) fail(`${task.slug} has no step ${n} in its plan.`);
    const report = { step: n, text: reportPath(task, absolute) };
    const earlier = stepReports.findIndex((each) => each.step === n);
    if (earlier === -1) stepReports.push(report);
    else stepReports[earlier] = report;
    return { report };
  };
}

export const reportStepText = ({ slug, report }: Done<typeof reportStep>): string => `Recorded ${report.text} as the report of step ${report.step} of ${slug}.`;

export function reportToParent(text: string): Change<{ report: string[] }> {
  const report = given(text, '--parent').split('\n');
  return (record) => {
    record.report = report;
    return { report };
  };
}

export const reportToParentText = ({ slug }: Done<typeof reportToParent>): string => `Recorded the report of ${slug} to its parent.`;

export function addNote(text: string): Change<{ note: string }> {
  const note = given(text, 'The note');
  return (record) => {
    addOwnNotes(record, note.split('\n'));
    return { note };
  };
}

export const addNoteText = ({ slug }: Done<typeof addNote>): string => `Added a note to ${slug}.`;

/**
 * Adds `text` as a note to the active or backlog record of `task`, as addNote does, for a caller that works on the
 * store alone, such as ledger serve: an active record whose worktree is on no machine here is written too, and only
 * one another host owns is refused (updateActive). False when the ledger is gone.
 */
export function addNoteTo(context: Context, task: Task, text: string): boolean {
  const write = (markdown: string): string => renderRecord(changed(markdown, task, addNote(text)).record);
  if (task.place === 'active') return updateActive(context, task, write);
  if (task.place === 'backlog') return context.store.backlog.update(task.repo, task.name, write);
  return fail(`An archive copy is never changed: ${task.file}`);
}

const withoutLabels = (had: string[], unwanted: string[]): string[] => had.filter((label) => !unwanted.includes(label));

/**
 * Adds each of `given` the task lacks, after its labels, and so for each of its live descendants, and gives each label
 * the registry lacks its colour (D53).
 */
export function addLabels(context: Context, name: string | undefined, given: string[]) {
  const wanted = labelsOf(given);
  const target = notesTarget(context, name);
  const written = writeTask(context, target.task, (record) => {
    const had = record.labels ?? [];
    record.labels = withLabels(had, wanted);
    return { labels: record.labels, added: wanted.filter((label) => !had.includes(label)) };
  });
  registerLabels(context.store, wanted);
  const cascade = relabelDescendants(context, target, (had) => withLabels(had, wanted));
  return { ...written, ...cascade };
}

export const addLabelsText = ({ cwd }: Context, { slug, added, labels, ...cascade }: ReturnType<typeof addLabels>): string =>
  (added.length === 0 ? `${slug} has those labels already: ${labels.join(', ')}.` : `Added ${added.join(', ')} to ${slug}, which now has the labels ${labels.join(', ')}.`) +
  cascadeText(cwd, 'added to', cascade);

/**
 * Removes each of `given` from the task's labels, and from each of its live descendants that has it; a label the task
 * lacks fails, and nothing is written. Its colour stays registered.
 */
export function removeLabels(context: Context, name: string | undefined, given: string[]) {
  const unwanted = labelsOf(given);
  const target = notesTarget(context, name);
  const written = writeTask(context, target.task, (record, task) => {
    const had = record.labels ?? [];
    const missing = unwanted.filter((label) => !had.includes(label));
    if (missing.length > 0) fail(`${task.slug} has no label ${missing.join(', ')}, so no label was removed. Its labels: ${had.join(', ') || 'none'}.`);
    const labels = withoutLabels(had, unwanted);
    if (labels.length === 0) delete record.labels;
    else record.labels = labels;
    return { labels, removed: unwanted };
  });
  return { ...written, ...relabelDescendants(context, target, (had) => withoutLabels(had, unwanted)) };
}

export const removeLabelsText = ({ cwd }: Context, { slug, removed, labels, ...cascade }: ReturnType<typeof removeLabels>): string =>
  `Removed ${removed.join(', ')} from ${slug}, which now has ${labels.length === 0 ? 'no labels' : `the labels ${labels.join(', ')}`}.` +
  cascadeText(cwd, 'removed from', cascade);

/** Sets how far the agent goes at the pr gate without asking (D59). Every level is written, `ask` too, so it is told apart from none. */
export function setAutonomy(level: string): Change<{ autonomy: Autonomy }> {
  const autonomy = isAutonomy(level) ? level : fail(`"${level}" is not an autonomy level. The levels are ${AUTONOMY_LEVEL_NAMES}.`);
  return (record) => {
    record.autonomy = autonomy;
    return { autonomy };
  };
}

export const setAutonomyText = ({ slug, autonomy }: Done<typeof setAutonomy>): string => `Set the autonomy of ${slug} to ${autonomy}.`;

export function setNext(text: string): Change<{ next: string }> {
  const next = given(text, 'The next step');
  return (record) => {
    record.next = next;
    return { next };
  };
}

export const setNextText = ({ slug }: Done<typeof setNext>): string => `Set the next step of ${slug}.`;

export const REMOVABLE = ['step', 'decision', 'constraint', 'question', 'note'] as const;
export type Removable = (typeof REMOVABLE)[number];

type Removed = Step | Decision | Constraint | Question | string;

/** Takes item `n` of `kind` out of `record`, as ledger show numbers it; a Failure when there is none, or when it may not go. */
function takeOut(record: TaskRecord, slug: string, kind: Removable, n: number): Removed {
  const takeAt = <T>(list: T[]): T => (n <= list.length ? list.splice(n - 1, 1)[0] : fail(`${slug} has no ${kind} ${n}.`));
  switch (kind) {
    case 'step': {
      const { plan, stepReports, questions } = record;
      const index = plan.steps.findIndex((each) => each.n === String(n));
      if (index === -1) fail(`${slug} has no step ${n} in its plan.`);
      if (stepReports.some(({ step }) => step === String(n))) fail(`Step ${n} of ${slug} has a report, so it stays in the plan.`);
      const blocking = questions.find(({ blocks, resolved }) => blocks === n && !resolved);
      if (blocking !== undefined) fail(`Open question ${blocking.id} of ${slug} blocks step ${n}. Resolve the question first.`);
      const [step] = plan.steps.splice(index, 1);
      // A plan with no steps reads back with exampleRow false, so the record must say so to round-trip.
      if (plan.steps.length === 0) plan.exampleRow = false;
      return step;
    }
    case 'decision':
      return takeAt(record.decisions);
    case 'constraint':
      return takeAt(record.constraints);
    case 'question': {
      const question = takeAt(record.questions);
      record.questions.forEach((each, index) => (each.id = index + 1));
      return question;
    }
    case 'note': {
      if (record.notes[n - 1]?.startsWith('#')) fail(`Note ${n} of ${slug} is a copied heading, "${record.notes[n - 1]}"; remove it by editing the ledger's notes.`);
      const revived = revivedCopy(record.notes[n - 1] ?? '');
      if (revived !== undefined) fail(`Note ${n} of ${slug} says it revived ${revived}; it stays, as the meter of ${slug} tells its events from those of ${revived} by it.`);
      return takeAt(record.notes);
    }
  }
}

/** Removes item `n` of `kind`. `dryRun` only says so in what it returns: a dry run is made with previewChange. */
export const removeItem =
  (kind: Removable, n: number, { dryRun = false }: { dryRun?: boolean } = {}): Change<{ kind: Removable; n: number; dryRun: boolean; removed: Removed }> =>
  (record, task) => ({ kind, n, dryRun, removed: takeOut(record, task.slug, kind, n) });

const mainText = (removed: Removed): string => (typeof removed === 'string' ? removed : 'step' in removed ? removed.step : removed.text);

export function removeItemText({ slug, kind, n, dryRun, removed }: Done<typeof removeItem>): string {
  const text = mainText(removed);
  return `${dryRun ? 'Would remove' : 'Removed'} ${kind} ${n} of ${slug}: ${text}${/[.?!]$/.test(text) ? '' : '.'}`;
}

export type Said = { details: object; line: string };

/** An item of a batch: the words of its notes command, such as plan add, and how its change is prepared. */
export type BatchItem = { command: string; prepare: () => Change<Said> };

/**
 * `change` as a batch makes it: what it made is copied at once, so a later item that changes the same step or question
 * does not change it, and `view` says it in one line.
 */
export const saidChange =
  <T extends object>(change: Change<T>, view: (done: T & { slug: string }) => string): Change<Said> =>
  (record, task) => {
    const details = structuredClone(change(record, task));
    return { details, line: view({ ...details, slug: task.slug }) };
  };

const BATCH_INPUT = 'ledger notes batch reads a JSON array of notes commands on stdin, each an array of its words, such as [["next", "Review step 2"]]';

const isWords = (item: unknown): item is string[] => Array.isArray(item) && item.length > 0 && item.every((word) => typeof word === 'string');

function batchInput(input: string, commandOf: (words: string[]) => string): string[][] {
  let items: unknown;
  try {
    items = JSON.parse(input);
  } catch {
    return fail(`${BATCH_INPUT}; this is not JSON.`, 2);
  }
  if (!Array.isArray(items)) return fail(`${BATCH_INPUT}; this is not an array.`, 2);
  if (items.length === 0) return fail(`${BATCH_INPUT}; this array is empty.`, 2);
  const bad = items.findIndex((item) => !isWords(item) || item[0].startsWith('-'));
  if (bad === -1) return items;
  const item: unknown = items[bad];
  const words: unknown[] = Array.isArray(item) ? item : [];
  const first = words[0];
  if (isWords(item)) return fail(`${BATCH_INPUT}; item ${bad + 1} starts with ${first}, not with its command.`, 2);
  const named = typeof first === 'string' && !first.startsWith('-') ? ` (${commandOf(words.filter((word) => typeof word === 'string'))})` : '';
  return fail(`${BATCH_INPUT}; item ${bad + 1}${named} is not an array of strings with at least one.`, 2);
}

/**
 * Makes the change of each item of `input` in order on one record, each after the ones before, and writes the record
 * once. `item` turns the words of an item into its command and change. Every item is parsed and prepared before the task
 * is looked up, so a batch with a bad item leaves the store unopened. Nothing is written when an item is refused, when
 * its change fails, or when the record they make is not valid.
 */
export function notesBatch(context: Context, name: string | undefined, input: string, item: (words: string[]) => BatchItem) {
  const items = batchInput(input, (words) => item(words).command).map(item);
  const inItem = <T>(written: string, index: number, run: () => T): T => {
    try {
      return run();
    } catch (error) {
      if (!(error instanceof Failure)) throw error;
      throw new Failure(`Did not write ${written}: item ${index + 1} (${items[index].command}): ${error.message}`, error.exitCode, error.code);
    }
  };
  const changes = items.map(({ prepare }, index) => inItem('the batch', index, prepare));
  const task = notesTask(context, name);
  const { made, ...written } = writeTask(context, task, (record) => ({ made: changes.map((change, index) => inItem(task.slug, index, () => change(record, task))) }));
  return { ...written, items: made.map(({ details }, index) => ({ command: items[index].command, ...details })), lines: made.map(({ line }) => line) };
}

export type StageCall = { outcome?: string; back?: string; skip?: string; step?: number; runs?: number; split?: boolean };

const STEP_STATUS_AFTER: Readonly<Record<string, string>> = { red: 'red', build: 'green', review: 'reviewed' };

/** The rejected review round that blocks the task until the operator decides (D22). */
const BLOCKING_ROUNDS = 3;

/**
 * Records the outcome of the stage the task is at, which must be `stage`, and moves the task on: to the next stage on
 * pass or skip, to `back` on fail with it. A record with no kind is code; one with no stage is at the first.
 */
export function recordStage(context: Context, name: string | undefined, stage: string, { outcome, back, skip, step, runs, split }: StageCall) {
  const task = notesTask(context, name);
  const recorded = writeTask(context, task, (record) => {
    const kind = record.kind ?? 'code';
    if (!isKind(kind)) fail(`${task.slug} has the kind ${kind}, which is not one of ${KINDS}.`);
    const stages = STAGES[kind];
    const current = record.stage ?? stages[0];
    const refuse = (problem: string): never =>
      fail(`${problem} ${current === FINISHED ? `${task.slug} is ${FINISHED}` : `${task.slug} is at stage ${current}`}; the stages of a ${kind} task are ${stages.join(', ')}.`);

    if (outcome !== undefined && skip !== undefined) refuse('Give pass or fail, or --skip, not both.');
    if (outcome === undefined && skip === undefined) refuse('Give pass or fail, or --skip "<reason>".');
    if (outcome !== undefined && outcome !== 'pass' && outcome !== 'fail') refuse(`The outcome is pass or fail, not "${outcome}".`);
    if (back !== undefined && outcome !== 'fail') refuse('--back goes only with fail.');
    if (step !== undefined && outcome === 'fail') refuse('--step goes only with pass or --skip.');
    const reviewCounts = runs !== undefined || split === true;
    if (reviewCounts && stage !== 'review') refuse('--runs and --split go only with the review stage.');
    if (reviewCounts && skip !== undefined) refuse('--runs and --split go only with pass or fail, as a skipped review is not logged.');
    const reason = skip?.trim();
    if (reason === '') refuse('The reason for --skip is empty.');
    if (reason?.includes('\n')) refuse('The reason for --skip must be one line.');

    if (!stages.includes(stage)) refuse(`${stage} is not a stage of a ${kind} task.`);
    if (current === FINISHED) refuse('Every stage has passed.');
    const at = stages.indexOf(current);
    if (at === -1) refuse(`The ledger's stage is not a stage of a ${kind} task.`);
    const asked = stages.indexOf(stage);
    if (asked > at) refuse(`Stage ${stage} comes after ${current}; skipping needs --skip at the current stage.`);
    if (asked < at) refuse(`Stage ${stage} has passed; to go back to it, use fail --back ${stage} at the current stage.`);
    if (back !== undefined && !stages.slice(0, at).includes(back)) refuse(`--back takes a stage before ${stage}, not ${back}.`);

    const planStep = step === undefined ? undefined : (record.plan.steps.find(({ n }) => n === String(step)) ?? refuse(`${task.slug} has no step ${step} in its plan.`));
    if (planStep !== undefined) planStep.status = STEP_STATUS_AFTER[stage] ?? 'done';

    const result = reason !== undefined ? 'skipped' : outcome === 'pass' ? 'passed' : 'failed';
    const next = result === 'failed' ? (back ?? stage) : (stages[at + 1] ?? FINISHED);
    record.stage = next;
    const note = reason !== undefined ? `skipped: ${reason}` : back !== undefined ? `fail, back to ${back}` : outcome;
    addOwnNotes(record, [`${today()} stage ${stage} ${note}`]);
    if (stage === 'review' && result !== 'skipped') {
      const verdict = result === 'passed' ? 'approve' : 'changes-required';
      record.reviews = [...(record.reviews ?? []), { at: runClock().now().toISOString(), verdict, runs: runs ?? 1, split: split ?? false }];
    }
    if (stage !== 'review' || result !== 'failed') return { stage, result, next };

    const reviewRounds = (record.reviewRounds ?? 0) + 1;
    record.reviewRounds = reviewRounds;
    // Only an active task can be blocked: a backlog task stays backlog, whatever status line its ledger has (D7).
    const blocked = reviewRounds >= BLOCKING_ROUNDS && task.place !== 'backlog';
    if (blocked && record.status?.value !== 'blocked') {
      checkTransition(task.slug, stateOf(record), 'blocked');
      record.status = { value: 'blocked', date: today(), detail: 'review rejected three times' };
    }
    return { stage, result, next, reviewRounds, blocked };
  });
  const session = knownSession(undefined);
  const event: MeterEvent = { kind: 'stage', at: runClock().now().toISOString(), stage, outcome: outcome ?? 'skip', ...(session === undefined ? {} : { session }) };
  const metered = meterWarnings(context.store, task, event, 'The stage was recorded');
  const { restored, warnings }: Partial<Reinstalled> = back !== undefined && BACK_TO_WORK.has(back) && task.worktree !== undefined ? reinstallShed(task.worktree, recorded.slug) : {};
  return { ...recorded, ...(restored === undefined ? {} : { packages: restored }), warnings: [...recorded.warnings, ...metered, ...(warnings ?? [])] };
}

/** The stages a task goes back to for more work, which needs the packages a shed deleted while its PR waited. */
const BACK_TO_WORK: ReadonlySet<string> = new Set(['red', 'build']);

/** What a rejected review round asks of the agent (D22): nothing after the first, more effort after the second, the operator after that. */
function reviewEscalation(slug: string, rounds: number | undefined, blocked: boolean | undefined): string {
  if (rounds === undefined || rounds < BLOCKING_ROUNDS - 1) return '';
  const rejected = `Review rejected ${rounds} times:`;
  if (rounds < BLOCKING_ROUNDS) return ` ${rejected} run the next round at higher effort and tell the operator.`;
  return ` ${rejected} ${blocked ? `${slug} is blocked; ask` : 'ask'} the operator what to do.`;
}

export function recordStageText(recorded: ReturnType<typeof recordStage>): string {
  const line = stageLine(recorded);
  const restored = recorded.packages && restoredSentence(recorded.packages);
  return restored === undefined ? line : `${line}\n${restored}`;
}

function stageLine({ slug, stage, result, next, reviewRounds, blocked }: ReturnType<typeof recordStage>): string {
  const onward = next === FINISHED ? `${slug} is ${FINISHED}` : `next is ${next}`;
  if (result === 'skipped') return `Skipped stage ${stage} of ${slug}; ${onward}.`;
  if (result === 'passed') return `Stage ${stage} of ${slug} passed; ${onward}.`;
  return `Stage ${stage} of ${slug} failed; ${next === stage ? `it stays at ${stage}` : `back to ${next}`}.${reviewEscalation(slug, reviewRounds, blocked)}`;
}

export type CheckResult = { slug: string; ledger: string; problems: string[] };

/** Reads the task and changes nothing. */
export function checkTask(context: Context, name: string | undefined): CheckResult {
  const task = notesTask(context, name);
  const record = parseRecord(readLedger(context, task));
  let invalid: string[] = [];
  try {
    validateRecord(record);
  } catch (error) {
    if (!(error instanceof Failure)) throw error;
    invalid = [error.message];
  }
  return { slug: task.slug, ledger: task.file, problems: [...invalid, ...problemsOf(record)] };
}
