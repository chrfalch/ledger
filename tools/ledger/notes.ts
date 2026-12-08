// @ref LLP 0000#the-notes-commands — where each notes command writes today, and what check finds.
import path from 'node:path';
import { AUTONOMY_LEVEL_NAMES, DEFAULT_AUTONOMY, isAutonomy } from './autonomy.js';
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
import { addOwnNotes, parseRecord, renderRecord, validateRecord, type Constraint, type Decision, type Question, type Step, type TaskRecord } from './record.js';
import { runClock } from './run-io.js';
import { checkTransition, stateOf } from './states.js';
import { notOnThisMachine, type Task } from './tasks.js';
import { cascadeText, currentTask, liveTask, readLedger, registerLabels, relabelDescendants, today, updateLedger, withLabels, type Context, type Linked } from './write.js';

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

type Written<T> = T & { slug: string; ledger: string; warnings: string[] };

/**
 * Changes the record of a task with `apply`, which may refuse with a Failure, and writes it when the result is a valid
 * record; else nothing is written. The warnings are what `ledger notes check` finds in the written record.
 */
function write<T extends object>(context: Context, name: string | undefined, apply: (record: TaskRecord, task: Task) => T): Written<T> {
  return writeTask(context, notesTask(context, name), apply);
}

function writeTask<T extends object>(context: Context, task: Task, apply: (record: TaskRecord, task: Task) => T): Written<T> {
  let done: { details: T; record: TaskRecord } | undefined;
  updateLedger(context, task, (markdown) => {
    const record = parseRecord(markdown);
    const details = apply(record, task);
    shortenReviewedReports(record);
    try {
      validateRecord(record);
    } catch (error) {
      if (!(error instanceof Failure)) throw error;
      fail(`Did not write ${task.slug}: ${error.message}`);
    }
    done = { details, record };
    return renderRecord(record);
  });
  if (done === undefined) return fail(`The ledger ${task.file} is gone.`);
  return { ...done.details, slug: task.slug, ledger: task.file, warnings: problemsOf(done.record) };
}

const highestStep = (steps: Step[]): number => Math.max(0, ...steps.map(({ n }) => (/^\d+$/.test(n) ? Number(n) : 0)));

export function addStep(context: Context, name: string | undefined, text: string, owner: string, note?: string) {
  const fields = { step: given(text, 'The step'), status: 'todo', owner: given(owner, '--owner'), note: note === undefined ? '' : given(note, '--note') };
  return write(context, name, ({ plan }) => {
    const step: Step = { n: String(highestStep(plan.steps) + 1), ...fields };
    plan.steps.push(step);
    // A plan with steps reads back with no exampleRow, so a kept false would fail the round trip.
    delete plan.exampleRow;
    return { step };
  });
}

export const addStepText = ({ slug, step }: ReturnType<typeof addStep>): string => `Added step ${step.n} to ${slug}.`;

/** Sets the status of plan step `n`, or its note, or both; an empty note clears it. */
export function setStep(context: Context, name: string | undefined, n: number, { status, note }: { status?: string; note?: string }) {
  if (status === undefined && note === undefined) fail('ledger notes step needs --status <status>, --note <text>, or both.');
  const fields = { ...(status === undefined ? {} : { status: given(status, '--status') }), ...(note === undefined ? {} : { note: uncited(note.trim()) }) };
  return write(context, name, ({ plan }, task) => {
    const step = plan.steps.find((each) => each.n === String(n)) ?? fail(`${task.slug} has no step ${n} in its plan.`);
    Object.assign(step, fields);
    return { step };
  });
}

export const setStepText = ({ slug, step }: ReturnType<typeof setStep>): string => `Updated step ${step.n} of ${slug}.`;

export const approvePlan = (context: Context, name: string | undefined) =>
  write(context, name, ({ plan }) => {
    plan.approved = today();
    return { approved: plan.approved };
  });

export const approvePlanText = ({ slug, approved }: ReturnType<typeof approvePlan>): string => `Approved the plan of ${slug} on ${approved}.`;

/** A text with no sentence end, such as a bare phrase, is one sentence. */
const sentences = (text: string): number => Math.max(1, text.match(/[.!?](?=\s|$)/g)?.length ?? 0);

/** Sets the summary the plan gate asks about, in place of any earlier one: one line of at most two sentences. */
export function setPlanSummary(context: Context, name: string | undefined, text: string) {
  const summary = given(text, 'The summary');
  if (/[\r\n]/.test(summary)) fail('The summary must be one line.');
  if (sentences(summary) > 2) fail('The summary has more than two sentences. Shorten it to at most two.');
  return write(context, name, ({ plan }) => {
    plan.summary = summary;
    return { summary };
  });
}

export const setPlanSummaryText = ({ slug }: ReturnType<typeof setPlanSummary>): string => `Set the plan summary of ${slug}.`;

export function addDecision(context: Context, name: string | undefined, text: string, because: string, tag: Tag) {
  const decision: Decision = { text: given(text, 'The decision'), reason: given(because, '--because'), tag, date: today() };
  return write(context, name, ({ decisions }) => ({ number: decisions.push(decision), decision }));
}

export const addDecisionText = ({ slug, number }: ReturnType<typeof addDecision>): string => `Added decision ${number} to ${slug}.`;

export function addConstraint(context: Context, name: string | undefined, text: string, source: string, tag?: Tag) {
  const constraint: Constraint = { text: given(text, 'The constraint'), source: given(source, '--source'), ...(tag === undefined ? {} : { tag }) };
  return write(context, name, ({ constraints }) => ({ number: constraints.push(constraint), constraint }));
}

export const addConstraintText = ({ slug, number }: ReturnType<typeof addConstraint>): string => `Added constraint ${number} to ${slug}.`;

export function addQuestion(context: Context, name: string | undefined, text: string, blocks?: number) {
  const asked = given(text, 'The question');
  return write(context, name, ({ questions }) => {
    const question: Question = { id: questions.length + 1, text: asked, ...(blocks === undefined ? {} : { blocks }) };
    questions.push(question);
    return { question };
  });
}

export const addQuestionText = ({ slug, question }: ReturnType<typeof addQuestion>): string => `Added question ${question.id} to ${slug}.`;

export const resolveQuestion = (context: Context, name: string | undefined, id: number) =>
  write(context, name, ({ questions }, task) => {
    const question = questions.find((each) => each.id === id) ?? fail(`${task.slug} has no question ${id}.`);
    if (question.resolved) fail(`Question ${id} of ${task.slug} is already resolved.`);
    question.resolved = true;
    return { question };
  });

export const resolveQuestionText = ({ slug, question }: ReturnType<typeof resolveQuestion>): string => `Resolved question ${question.id} of ${slug}.`;

/** `file` as a step report names it: relative to the task's worktree when it lies inside, else absolute. */
function reportPath(task: Task, file: string): string {
  if (task.worktree === undefined) return file;
  const relative = path.relative(task.worktree, file);
  const outside = relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
  return outside ? file : relative;
}

/** Only the path is kept, not the file's text, so the ledger stays small. */
export function reportStep(context: Context, name: string | undefined, step: number, file: string) {
  const absolute = path.resolve(context.cwd, given(file, '--file'));
  if (!exists(absolute)) fail(`No file at ${absolute}.`);
  uncited(absolute);
  uncited(realPath(absolute));
  return write(context, name, ({ plan, stepReports }, task) => {
    const n = String(step);
    if (!plan.steps.some((each) => each.n === n)) fail(`${task.slug} has no step ${n} in its plan.`);
    const report = { step: n, text: reportPath(task, absolute) };
    const earlier = stepReports.findIndex((each) => each.step === n);
    if (earlier === -1) stepReports.push(report);
    else stepReports[earlier] = report;
    return { report };
  });
}

export const reportStepText = ({ slug, report }: ReturnType<typeof reportStep>): string => `Recorded ${report.text} as the report of step ${report.step} of ${slug}.`;

export function reportToParent(context: Context, name: string | undefined, text: string) {
  const report = given(text, '--parent').split('\n');
  return write(context, name, (record) => {
    record.report = report;
    return { report };
  });
}

export const reportToParentText = ({ slug }: ReturnType<typeof reportToParent>): string => `Recorded the report of ${slug} to its parent.`;

export function addNote(context: Context, name: string | undefined, text: string) {
  const note = given(text, 'The note');
  return write(context, name, (record) => {
    addOwnNotes(record, note.split('\n'));
    return { note };
  });
}

export const addNoteText = ({ slug }: ReturnType<typeof addNote>): string => `Added a note to ${slug}.`;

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

/** Sets how far the agent goes at the pr gate without asking (D59). `ask` removes the line, as a task without one asks. */
export function setAutonomy(context: Context, name: string | undefined, level: string) {
  const autonomy = isAutonomy(level) ? level : fail(`"${level}" is not an autonomy level. The levels are ${AUTONOMY_LEVEL_NAMES}.`);
  return write(context, name, (record) => {
    if (autonomy === DEFAULT_AUTONOMY) delete record.autonomy;
    else record.autonomy = autonomy;
    return { autonomy };
  });
}

export const setAutonomyText = ({ slug, autonomy }: ReturnType<typeof setAutonomy>): string => `Set the autonomy of ${slug} to ${autonomy}.`;

export function setNext(context: Context, name: string | undefined, text: string) {
  const next = given(text, 'The next step');
  return write(context, name, (record) => {
    record.next = next;
    return { next };
  });
}

export const setNextText = ({ slug }: ReturnType<typeof setNext>): string => `Set the next step of ${slug}.`;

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
      return takeAt(record.notes);
    }
  }
}

/** Removes item `n` of `kind`; with `dryRun`, reads the ledger and writes nothing, but refuses as the removal would. */
export function removeItem(context: Context, name: string | undefined, kind: Removable, n: number, { dryRun = false }: { dryRun?: boolean } = {}) {
  const remove = (record: TaskRecord, task: Task) => ({ kind, n, dryRun, removed: takeOut(record, task.slug, kind, n) });
  if (!dryRun) return write(context, name, remove);
  const task = notesTask(context, name);
  const record = parseRecord(readLedger(context, task));
  return { ...remove(record, task), slug: task.slug, ledger: task.file, warnings: problemsOf(record) };
}

const mainText = (removed: Removed): string => (typeof removed === 'string' ? removed : 'step' in removed ? removed.step : removed.text);

export function removeItemText({ slug, kind, n, dryRun, removed }: ReturnType<typeof removeItem>): string {
  const text = mainText(removed);
  return `${dryRun ? 'Would remove' : 'Removed'} ${kind} ${n} of ${slug}: ${text}${/[.?!]$/.test(text) ? '' : '.'}`;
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
