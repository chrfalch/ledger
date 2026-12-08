import { AUTONOMY_LEVEL_NAMES, AUTONOMY_RUNS, isAutonomy, type Autonomy, type AutonomyAction } from './autonomy.js';
import { fail } from './failure.js';
import type { TaskRef } from './format.js';
import { FINISHED, hasStage, isKind, STAGES } from './kinds.js';
import { ownNotes, parseRecord, type TaskRecord } from './record.js';
import { findTasks, taskRef, theTask, type Task } from './tasks.js';
import { currentTask, liveTask, readLedger, type Context } from './write.js';

// @ref LLP 0001#11-questions-to-the-operator — the widget rules, D33–D35.

/** One choice at a gate. The description says in plain words, on one line, what the choice changes. */
export type GateAction = { label: string; description: string };

/** An approval point in the lifecycle of a task. */
export type GateDefinition = {
  name: string;
  /** The widget's chip, 12 characters at most. */
  header: string;
  /** The question about `task`: the task's slug, or "this task" when none is known. */
  question: (task: string) => string;
  multiSelect: boolean;
  /** One to three actions, the recommended one first. Close is added after them, unless `close` is false. */
  actions: GateAction[];
  /** What Close does, when it is not the default of saving where the task stands; false leaves Close out. */
  close?: string | false;
};

export type GateQuestion = { question: string; header: string; multiSelect: boolean; options: GateAction[] };

const MAX_ACTIONS = 3;
const MAX_HEADER = 12;

const CLOSE = 'Save where the task stands and stop. Nothing else runs.';
const MULTI_SELECT_CLOSE = 'Save where the task stands and stop. Other ticked options run first; ticked alone, nothing else runs.';

/** The widget question of `gate` for the task `slug`. Throws when the definition breaks a widget rule (D33, D35). */
export function buildGate(gate: GateDefinition, slug?: string): GateQuestion {
  const refuse = (problem: string): never => {
    throw new Error(`The gate ${gate.name} ${problem}`);
  };
  if (gate.header.length === 0 || gate.header.length > MAX_HEADER) refuse(`needs a header of 1 to ${MAX_HEADER} characters, not "${gate.header}".`);
  if (gate.actions.length === 0) refuse('needs at least one action.');
  if (gate.close === false && gate.actions.length < 2) refuse('needs at least two actions when it has no Close.');
  if (gate.actions.length > MAX_ACTIONS) refuse(`has ${gate.actions.length} actions; a gate gives at most three actions, plus Close.`);
  for (const { label, description } of gate.actions) {
    if (label.trim() === '') refuse('has an action with an empty label.');
    if (description.trim() === '') refuse(`has an empty description for "${label}".`);
    if (/[\r\n]/.test(description)) refuse(`needs a one line description for "${label}".`);
  }
  const [recommended, ...others] = gate.actions;
  return {
    question: gate.question(slug ?? 'this task'),
    header: gate.header,
    multiSelect: gate.multiSelect,
    options: [
      { label: `${recommended.label} (Recommended)`, description: recommended.description },
      ...others.map(({ label, description }) => ({ label, description })),
      ...(gate.close === false ? [] : [{ label: 'Close', description: gate.close ?? (gate.multiSelect ? MULTI_SELECT_CLOSE : CLOSE) }]),
    ],
  };
}

/** The gate that approves the commit, push and pull request, which `prQuestion` narrows by the task's autonomy (D59). */
export const PR_GATE = 'pr';

const PR: GateDefinition = {
  name: PR_GATE,
  header: 'Pull request',
  question: (task) => `Every step of ${task} is done. Open its pull request?`,
  multiSelect: false,
  actions: [
    { label: 'Commit, push and open the PR', description: 'Commit the changes, push the branch and open a pull request for review.' },
    { label: 'Not yet', description: 'Nothing is committed or pushed. The session waits for what you say next.' },
  ],
};

/** What is left to ask once a level's actions have run; level pr leaves nothing. */
const LEFT_TO_ASK: Readonly<Record<keyof typeof AUTONOMY_RUNS, GateDefinition | undefined>> = {
  commit: {
    ...PR,
    question: (task) => `The changes of ${task} are committed. Push the branch and open its pull request?`,
    actions: [
      { label: 'Push and open the PR', description: 'Push the branch and open a pull request for review.' },
      { label: 'Not yet', description: 'Nothing is pushed. The session waits for what you say next.' },
    ],
  },
  push: {
    ...PR,
    question: (task) => `The changes of ${task} are committed and pushed. Open its pull request?`,
    actions: [
      { label: 'Open the PR', description: 'Open a pull request for review.' },
      { label: 'Not yet', description: 'No pull request is opened. The session waits for what you say next.' },
    ],
  },
  pr: undefined,
};

const GATES: readonly GateDefinition[] = [
  PR,
  {
    name: 'merge',
    header: 'Merge',
    question: (task) => `The PR of ${task} passed its checks and review. Merge it now?`,
    multiSelect: false,
    actions: [
      { label: 'Merge now', description: 'Merge the pull request. The task becomes done and the finalize question follows.' },
      { label: 'Not yet', description: 'Nothing is merged. The PR stays open and the task stays waiting.' },
    ],
  },
  {
    name: 'goal',
    header: 'Goal',
    question: (task) => `Every stage of ${task} has passed. Is its goal met?`,
    multiSelect: false,
    actions: [
      { label: 'Goal met', description: 'Mark the task done. The finalize question follows.' },
      { label: 'Not yet', description: 'The task stays active. Say what is left to do.' },
    ],
  },
  {
    name: 'abandon',
    header: 'Abandon',
    question: (task) => `Abandon ${task}? Its ledger is archived and nothing is merged.`,
    multiSelect: false,
    actions: [
      { label: 'Abandon task', description: 'Archive the ledger with the reason and remove the worktree. An unmerged branch is kept.' },
      { label: 'Not yet', description: 'Nothing is archived or removed. The task stays as it is.' },
    ],
  },
];

/** The gates whose question is the same for every task, so `gateQuestion` builds it from the name alone. */
export const GATE_NAMES: readonly string[] = GATES.map(({ name }) => name);

/** The gate whose question names the plan's summary and step count, which `planQuestion` reads from the store. */
export const PLAN_GATE = 'plan';

/** The gate whose actions come from the task's tree and repo, which finalize.ts reads from the store. */
export const FINALIZE_GATE = 'finalize';

/** The gate whose actions are the lessons the agent proposes, which `retroQuestion` takes as "<label> — <description>". */
export const RETRO_GATE = 'retro';

/** Every gate `ledger task gate` asks. */
export const ALL_GATE_NAMES: readonly string[] = [PLAN_GATE, ...GATE_NAMES, RETRO_GATE, FINALIZE_GATE];

/** The task the gate `gate` asks about: `slug`, by default the task of the worktree `context.cwd` is in. */
export function gateTask(context: Context, gate: string, slug?: string): { task: Task; ref: Required<TaskRef>; tasks: Task[] } {
  const name = slug ?? currentTask(context.store, context.cwd)?.slug ?? fail(`No task has the worktree you are in, so name one: ledger task gate ${gate} <slug>`);
  const ref = taskRef(context.cwd, name, context.store);
  const tasks = findTasks(context.store);
  return { task: theTask(tasks, ref), ref, tasks };
}

/** The autonomy level of `record`, undefined when it has no line; fails for a line that names no level. */
function autonomyOf(record: TaskRecord, slug: string): Autonomy | undefined {
  const { autonomy } = record;
  if (autonomy === undefined || isAutonomy(autonomy)) return autonomy;
  return fail(`The autonomy of ${slug} is ${autonomy}, which is not one of ${AUTONOMY_LEVEL_NAMES}. Set it again: ledger notes autonomy <level>`);
}

const START_PLAN = 'Start the work as planned, with the failing tests first.';

/** The approvals of a task with no autonomy, each of which also picks its level (D59). */
const APPROVE_WITH_AUTONOMY: GateAction[] = [
  {
    label: 'Approve, open the PR',
    description: `${START_PLAN} Once verify and review pass, the agent commits, pushes and opens the PR without asking. Sets autonomy pr.`,
  },
  {
    label: 'Approve, push only',
    description: `${START_PLAN} Once verify and review pass, the agent commits and pushes without asking, then asks before it opens the PR. Sets autonomy push.`,
  },
];

/**
 * The plan question for the task `slug`, which states the plan's summary and step count, as the widget hides the text
 * above it. A task with no autonomy picks its level with the approval, unless it has no PR stage; a task with one names it.
 */
export function planQuestion(context: Context, slug?: string): GateQuestion {
  const { task } = gateTask(context, PLAN_GATE, slug);
  const record = parseRecord(readLedger(context, task));
  const { summary, steps } = record.plan;
  if (steps.length === 0) fail(`The plan of ${task.slug} has no steps. Add them first: ledger notes plan add "<step>" --owner <agent>`);
  if (summary === undefined) fail(`The plan of ${task.slug} has no summary. Set one first: ledger notes plan summary "<text>"`);
  const level = autonomyOf(record, task.slug);
  const picksAutonomy = level === undefined && hasStage(record.kind, PR_STAGE);
  const count = steps.length === 1 ? '1 step' : `${steps.length} steps`;
  return buildGate(
    {
      name: PLAN_GATE,
      header: 'Plan',
      question: (subject) => `Approve the plan for ${subject}? ${summary} (${count})${level === undefined ? '' : ` Autonomy: ${level}.`}`,
      multiSelect: false,
      actions: [
        ...(picksAutonomy ? APPROVE_WITH_AUTONOMY : [{ label: 'Approve plan', description: START_PLAN }]),
        { label: 'Change plan', description: 'Nothing starts yet. Say what to change; the new plan comes back for approval.' },
      ],
    },
    task.slug,
  );
}

/** The actions the agent runs, in order, before it asks the question that comes with them, if any. */
export type AutonomyRun = { level: keyof typeof AUTONOMY_RUNS; run: AutonomyAction[] };

/** The pr gate of a task: its question, with the actions to run first when its autonomy applies; at level pr, no question. */
export type PrGate = (GateQuestion & { autonomy?: AutonomyRun }) | { autonomy: AutonomyRun };

const PR_STAGE = 'pr';

/** A line that `ledger notes stage` adds to the notes: the stage, then `pass`, `skipped: <reason>`, `fail` or `fail, back to <stage>`. */
const STAGE_LINE = /^\d{4}-\d{2}-\d{2} stage (\S+) (pass$|skipped:|fail$|fail, back to )/;

type Outcome = 'passed' | 'skipped' | 'failed';

const outcomeOf = (written: string): Outcome => (written === 'pass' ? 'passed' : written === 'skipped:' ? 'skipped' : 'failed');

/**
 * The last outcome of each check in `notes`; a check with no line is missing. Only the last counts: a task that failed
 * back past a check reaches its pr stage again only by passing or skipping that check again, which adds a later line.
 */
function lastOutcomes(checks: readonly string[], notes: readonly string[]): Map<string, Outcome> {
  const outcomes = new Map<string, Outcome>();
  for (const line of notes) {
    const [, stage, written] = STAGE_LINE.exec(line) ?? [];
    if (stage !== undefined && checks.includes(stage)) outcomes.set(stage, outcomeOf(written));
  }
  return outcomes;
}

const listed = (checks: readonly string[], one: string, many: string): string =>
  checks.length === 1 ? `${checks[0]} ${one}` : `${checks.join(' and ')} ${many}`;

/**
 * Why the autonomy of `record` does not apply yet, or never will; undefined at stage pr once its checks have passed, and
 * before its PR is recorded. Only the task's own notes count: a section copied from a child holds the child's stage lines.
 */
function autonomyUnused(record: TaskRecord): string | undefined {
  const { kind = 'code', stage, pr } = record;
  const stages = isKind(kind) ? STAGES[kind] : [];
  const at = stages.indexOf(PR_STAGE);
  if (at === -1) return 'the task has no PR stage';
  if (pr !== undefined) return 'the PR is already open';
  if (stage === FINISHED) return 'the task is past its pr stage';
  const checks = stages.slice(stages.indexOf('build') + 1, at);
  if (stage !== PR_STAGE) return checks.length === 1 ? `${checks[0]} has not passed` : `${checks.join(' and ')} have not both passed`;
  const outcomes = lastOutcomes(checks, ownNotes(record));
  const failed = checks.filter((check) => outcomes.get(check) === 'failed');
  if (failed.length > 0) return listed(failed, 'failed', 'failed');
  const skipped = checks.filter((check) => outcomes.get(check) === 'skipped');
  if (skipped.length > 0) return listed(skipped, 'was skipped', 'were skipped');
  const unrecorded = checks.filter((check) => !outcomes.has(check));
  if (unrecorded.length > 0) return listed(unrecorded, 'has no recorded pass', 'have no recorded pass');
  return undefined;
}

/**
 * The pr question for the task `slug`, by default the task of the worktree `context.cwd` is in; outside any task, the
 * question of `gateQuestion`. The question ends with the task's autonomy, and once that applies it asks only what is left.
 */
export function prQuestion(context: Context, slug?: string): PrGate {
  const name = slug ?? currentTask(context.store, context.cwd)?.slug;
  if (name === undefined) return gateQuestion(PR_GATE);
  // A live task only: an archive copy at stage pr would otherwise run its autonomy again.
  const { task } = liveTask(context, name);
  const record = parseRecord(readLedger(context, task));
  const level = autonomyOf(record, task.slug);
  const asking = (gate: GateDefinition, note: string): GateQuestion => buildGate({ ...gate, question: (subject) => `${gate.question(subject)} Autonomy: ${note}.` }, task.slug);
  if (level === undefined) return asking(PR, 'unset');
  if (level === 'ask') return asking(PR, level);
  const unused = autonomyUnused(record);
  if (unused !== undefined) return asking(PR, `${level}, not used: ${unused}`);
  const autonomy: AutonomyRun = { level, run: [...AUTONOMY_RUNS[level]] };
  const left = LEFT_TO_ASK[level];
  return left === undefined ? { autonomy } : { autonomy, ...asking(left, level) };
}

/** The widget question of the gate `name` for the task `slug`; fails for a name no gate has. */
export function gateQuestion(name: string, slug?: string): GateQuestion {
  const gate = GATES.find((candidate) => candidate.name === name) ?? fail(`No gate is named "${name}". Gates: ${ALL_GATE_NAMES.join(', ')}.`);
  return buildGate(gate, slug);
}

const LESSON_SEPARATOR = ' — ';

function lessonAction(lesson: string): GateAction {
  const at = lesson.indexOf(LESSON_SEPARATOR);
  const [label, description] = at < 0 ? ['', ''] : [lesson.slice(0, at).trim(), lesson.slice(at + LESSON_SEPARATOR.length).trim()];
  if (label === '' || description === '') fail(`The lesson "${lesson}" needs the form "<label> — <description>", with an em dash between spaces.`);
  if (/[\r\n]/.test(lesson)) fail(`The lesson "${label}" needs to be on one line.`);
  if (label.toLowerCase() === 'close') fail('A lesson cannot be labelled Close: the question adds its own Close.');
  return { label, description };
}

function uniqueLabels(actions: GateAction[]): GateAction[] {
  const twice = actions.find(({ label }, at) => actions.findIndex((other) => other.label === label) !== at);
  if (twice) fail(`A retro names the label "${twice.label}" twice. Give each lesson its own label.`);
  return actions;
}

/** The retro question for the task `slug`: a tick list of the lessons the agent proposes, each as "<label> — <description>" (D56). */
export function retroQuestion(lessons: string[], slug?: string): GateQuestion {
  if (lessons.length === 0) fail('No lesson to ask about. Saving nothing is a normal result: skip the retro and ask the finalize question.');
  if (lessons.length > MAX_ACTIONS) fail(`A retro proposes at most three lessons, not ${lessons.length}. Keep the three that matter most.`);
  return buildGate(
    {
      name: RETRO_GATE,
      header: 'Retro',
      question: (subject) => `${subject} is finished. Which lessons should be saved for later tasks? Each ticked lesson goes to auto memory or a rule file, never the ledger.`,
      multiSelect: true,
      actions: uniqueLabels(lessons.map(lessonAction)),
      close: 'Save only the ticked lessons; ticked alone, none. The finalize question follows.',
    },
    slug,
  );
}
