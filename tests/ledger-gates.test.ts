import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { ALL_GATE_NAMES, buildGate, GATE_NAMES, gateQuestion, type GateDefinition, type GateQuestion } from '../tools/ledger/gates.js';
import { addWorktree, shortCommit } from '../tools/ledger/git.js';
import type { LedgerStore } from '../tools/ledger/store.js';
import { archivedTask, backlogTask, fakeOutside, fakeRepository, home, ledgerText, ok, repoKeyOf, runInProcessWith, useFakeGit, worktreeOf, type Fields, type Ran } from './ledger-core-fixtures.js';
import { memoryStore } from './memory-store.js';

const pick: GateDefinition = {
  name: 'pick',
  header: 'Pick',
  question: (task) => `What should run next for ${task}?`,
  multiSelect: false,
  actions: [
    { label: 'First', description: 'Run the first thing.' },
    { label: 'Second', description: 'Run the second thing.' },
  ],
};

const labels = ({ options }: GateQuestion): string[] => options.map(({ label }) => label);

const withSuffix = (question: GateQuestion, suffix: string): GateQuestion => ({ ...question, question: `${question.question}${suffix}` });

function assertQuestionShape(question: GateQuestion): void {
  assert.deepEqual(Object.keys(question).sort(), ['header', 'multiSelect', 'options', 'question']);
  assert.equal(typeof question.question, 'string');
  assert.equal(typeof question.multiSelect, 'boolean');
  assert.ok(question.header.length > 0 && question.header.length <= 12, `header "${question.header}" has 1 to 12 characters`);
  assert.ok(question.options.length >= 2 && question.options.length <= 4, `${question.options.length} options`);
  for (const option of question.options) {
    assert.deepEqual(Object.keys(option).sort(), ['description', 'label']);
    assert.notEqual(option.label.trim(), '');
    assert.notEqual(option.description.trim(), '');
    assert.doesNotMatch(option.description, /\n/, `"${option.label}" has a one-line description`);
  }
}

test('the registry has the plan and pr gates', () => {
  assert.ok(ALL_GATE_NAMES.includes('plan'));
  assert.ok(GATE_NAMES.includes('pr'));
});

test('the pr gate offers Commit, push and open the PR, Not yet and Close', () => {
  const question = gateQuestion('pr', 'fix-login');
  assertQuestionShape(question);
  assert.equal(question.multiSelect, false);
  assert.deepEqual(labels(question), ['Commit, push and open the PR (Recommended)', 'Not yet', 'Close']);
  assert.match(question.question, /fix-login/);
});

test('without a slug, each gate question still names its subject and stands alone', () => {
  for (const name of GATE_NAMES) {
    const { question } = gateQuestion(name);
    assert.doesNotMatch(question, /undefined/, name);
    assert.match(question, /this task/, name);
    assert.ok(gateQuestion(name).header.length <= 12, name);
  }
  assert.match(gateQuestion('pr').question, /pull request/);
});

test('the builder appends Close last, after the actions in their order', () => {
  const question = buildGate(pick, 'fix-login');
  assert.deepEqual(labels(question), ['First (Recommended)', 'Second', 'Close']);
  assert.equal(question.question, 'What should run next for fix-login?');
  assert.equal(buildGate(pick).question, 'What should run next for this task?');
});

test('only the first action carries "(Recommended)"', () => {
  for (const question of [buildGate(pick), ...GATE_NAMES.map((name) => gateQuestion(name))]) {
    const [first, ...rest] = labels(question);
    assert.match(first, / \(Recommended\)$/);
    for (const label of rest) assert.doesNotMatch(label, /Recommended/);
  }
});

test('the single-select Close saves where the task stands and stops, and runs nothing else', () => {
  const close = buildGate(pick).options.at(-1);
  assert.equal(close?.label, 'Close');
  assert.match(close?.description ?? '', /save where the task stands and stop/i);
  assert.match(close?.description ?? '', /nothing else runs/i);
});

test('the multi-select Close says ticked options run first, and alone it only stops', () => {
  const question = buildGate({ ...pick, multiSelect: true, actions: [...pick.actions, { label: 'Third', description: 'Run the third thing.' }] });
  assertQuestionShape(question);
  assert.equal(question.multiSelect, true);
  assert.deepEqual(labels(question), ['First (Recommended)', 'Second', 'Third', 'Close']);
  const close = question.options.at(-1)?.description ?? '';
  assert.match(close, /save where the task stands and stop/i);
  assert.match(close, /other ticked options run first/i);
  assert.match(close, /ticked alone, nothing else runs/i);
});

test('a gate with Close set to false has no Close option, only its actions', () => {
  const question = buildGate({ ...pick, close: false }, 'fix-login');
  assertQuestionShape(question);
  assert.deepEqual(labels(question), ['First (Recommended)', 'Second']);
});

test('a gate with Close set to false and one action is refused, as the question would have one option', () => {
  assert.throws(() => buildGate({ ...pick, close: false, actions: [pick.actions[0]] }), /at least two actions when it has no Close/);
});

test('a gate with more than three actions, or none, is refused', () => {
  const action = { label: 'More', description: 'Run one more thing.' };
  assert.throws(() => buildGate({ ...pick, actions: [action, action, action, action] }), /at most three actions/);
  assert.throws(() => buildGate({ ...pick, actions: [] }), /at least one action/);
});

test('an action with an empty label or description is refused', () => {
  assert.throws(() => buildGate({ ...pick, actions: [{ label: '', description: 'Run it.' }] }), /label/);
  assert.throws(() => buildGate({ ...pick, actions: [{ label: 'Run', description: '  ' }] }), /description/);
  assert.throws(() => buildGate({ ...pick, actions: [{ label: 'Run', description: 'One line.\nTwo lines.' }] }), /one line/);
  assert.throws(() => buildGate({ ...pick, actions: [{ label: 'Run', description: 'One line.\rTwo lines.' }] }), /one line/);
});

test('no Close description mentions the ledger', () => {
  for (const question of [buildGate(pick), buildGate({ ...pick, multiSelect: true })]) {
    assert.doesNotMatch(question.options.at(-1)?.description ?? '', /ledger/i);
  }
});

test('each build returns fresh options: changing one result leaves the next build alone', () => {
  for (const multiSelect of [false, true]) {
    const gate: GateDefinition = { ...pick, multiSelect, actions: pick.actions.map((action) => ({ ...action })) };
    const first = buildGate(gate);
    const expected = structuredClone(first);
    for (const option of first.options) option.description = 'Changed.';
    first.options.push({ label: 'Extra', description: 'Added.' });
    assert.deepEqual(buildGate(gate), expected, `multiSelect ${multiSelect}`);
  }
});

test('a header longer than 12 characters is refused', () => {
  assert.throws(() => buildGate({ ...pick, header: 'Thirteen char' }), /12 characters/);
});

/** A HOME with a repo at repos/app whose ledgers are in a memory store. */
type Tree = { h: string; app: string; store: LedgerStore };

function tree(t: TestContext): Tree {
  const h = home(t);
  return { h, app: fakeRepository(useFakeGit(t), h, path.join(h, 'repos/app')), store: memoryStore({ home: h }) };
}

const gate = ({ h, store }: Tree, cwd: string, ...args: string[]): Promise<Ran> => runInProcessWith(h, cwd, { store }, 'task', 'gate', ...args);

/** A linked worktree at <app>/.claude/worktrees/<slug> on branch me/<slug>, with its active record in the store; gives the record's location. */
function worktreeTask({ h, app, store }: Tree, fields: Omit<Fields, 'worktree' | 'branch' | 'base'>, edit = (text: string): string => text): string {
  const worktree = worktreeOf(app, fields.slug);
  assert.equal(addWorktree(app, worktree, `me/${fields.slug}`, 'main'), undefined);
  const short = shortCommit(app, 'main') ?? assert.fail(`${app} has no main`);
  mkdirSync(path.join(worktree, '.claude'));
  return putActive({ h, app, store }, fields.slug, edit(ledgerText({ ...fields, worktree, branch: `me/${fields.slug}`, base: `origin/main @ ${short}` })));
}

function putActive({ app, store }: Tree, slug: string, markdown: string): string {
  const repo = repoKeyOf(app);
  assert.ok(store.active.create(repo, slug, markdown), `the active ledger ${slug} is taken`);
  return store.active.location(repo, slug);
}

/** A worktree task `fix-login` whose plan has `summary` and the steps whose numbers are in `steps`, with `location` as extra bullets under ## Location. */
function planned(t: TestContext, summary: string | undefined, steps = ['1', '2'], location: Record<string, string> = {}) {
  const task = tree(t);
  worktreeTask(task, { slug: 'fix-login' }, (text) => {
    const anchor = '- design refs: none\n';
    assert.ok(text.includes(anchor), 'the ledger has no design refs line to put the location bullets after');
    const bullets = Object.entries(location).map(([key, value]) => `- ${key}: ${value}\n`);
    const kept = text
      .split('\n')
      .filter((line) => !/^\| \d+ \|/.test(line) || steps.some((n) => line.startsWith(`| ${n} |`)))
      .join('\n')
      .replace(anchor, anchor + bullets.join(''));
    return summary === undefined ? kept : kept.replace('## Plan (approved 2026-11-01)\n', `## Plan (approved 2026-11-01)\nSummary: ${summary}\n\n`);
  });
  return { ...task, worktree: worktreeOf(task.app, 'fix-login') };
}

test('ledger task gate plan of a task with no autonomy asks to approve the plan and pick the level: open the PR or push only', async (t) => {
  const task = planned(t, 'Edit gates.ts and notes.ts. Then test.');
  const question = JSON.parse(ok(await gate(task, task.worktree, 'plan'))) as GateQuestion;
  assertQuestionShape(question);
  assert.equal(question.question, 'Approve the plan for fix-login? Edit gates.ts and notes.ts. Then test. (2 steps)');
  assert.equal(question.header, 'Plan');
  assert.equal(question.multiSelect, false);
  assert.deepEqual(question.options.slice(0, 2), [
    {
      label: 'Approve, open the PR (Recommended)',
      description:
        'Start the work as planned, with the failing tests first. Once verify and review pass, the agent commits, pushes and opens the PR without asking. Sets autonomy pr.',
    },
    {
      label: 'Approve, push only',
      description:
        'Start the work as planned, with the failing tests first. Once verify and review pass, the agent commits and pushes without asking, then asks before it opens the PR. Sets autonomy push.',
    },
  ]);
  assert.deepEqual(labels(question), ['Approve, open the PR (Recommended)', 'Approve, push only', 'Change plan', 'Close']);
  assert.equal(question.options[2]?.description, 'Nothing starts yet. Say what to change; the new plan comes back for approval.');
  assert.equal(question.options.at(-1)?.description, gateQuestion('pr').options.at(-1)?.description);
  assert.deepEqual(JSON.parse(ok(await gate(task, task.app, 'plan', 'fix-login'))), question);
});

test('ledger task gate plan of a task with an autonomy level asks Approve plan, Change plan and Close, and names the level', async (t) => {
  for (const level of ['ask', 'pr']) {
    const task = planned(t, 'Ship it.', ['1'], { autonomy: level });
    const question = JSON.parse(ok(await gate(task, task.worktree, 'plan'))) as GateQuestion;
    assertQuestionShape(question);
    assert.equal(question.question, `Approve the plan for fix-login? Ship it. (1 step) Autonomy: ${level}.`, level);
    assert.deepEqual(labels(question), ['Approve plan (Recommended)', 'Change plan', 'Close'], level);
    assert.equal(question.options[0]?.description, 'Start the work as planned, with the failing tests first.', level);
  }
});

test('ledger task gate plan of an investigation task with no autonomy asks Approve plan, as the task has no PR stage', async (t) => {
  const task = planned(t, 'Find the cause.', ['1'], { kind: 'investigation' });
  const question = JSON.parse(ok(await gate(task, task.worktree, 'plan'))) as GateQuestion;
  assertQuestionShape(question);
  assert.equal(question.question, 'Approve the plan for fix-login? Find the cause. (1 step)');
  assert.deepEqual(labels(question), ['Approve plan (Recommended)', 'Change plan', 'Close']);
  assert.equal(question.options[0]?.description, 'Start the work as planned, with the failing tests first.');
});

test('the plan gate refuses an autonomy that is not a level, names the levels, and prints nothing', async (t) => {
  const task = planned(t, 'Ship it.', ['1'], { autonomy: 'yolo' });
  const ran = await gate(task, task.worktree, 'plan');
  assert.equal(ran.status, 1);
  assert.equal(ran.stdout, '');
  assert.match(ran.stderr, /yolo/);
  assert.match(ran.stderr, /ask, commit, push, pr/);
  assert.match(ran.stderr, /ledger notes autonomy <level>/);
});

test('the plan gate counts one step as "1 step"', async (t) => {
  const task = planned(t, 'Ship it.', ['1']);
  const { question } = JSON.parse(ok(await gate(task, task.worktree, 'plan'))) as GateQuestion;
  assert.equal(question, 'Approve the plan for fix-login? Ship it. (1 step)');
});

test('ledger task gate plan refuses a plan with no summary, and names the command that sets one', async (t) => {
  const task = planned(t, undefined);
  const ran = await gate(task, task.worktree, 'plan');
  assert.equal(ran.status, 1);
  assert.equal(ran.stdout, '');
  assert.match(ran.stderr, /fix-login/);
  assert.match(ran.stderr, /ledger notes plan summary "<text>"/);
});

test('ledger task gate plan refuses a plan with no steps', async (t) => {
  const task = planned(t, 'Ship it.', []);
  const ran = await gate(task, task.worktree, 'plan');
  assert.equal(ran.status, 1);
  assert.equal(ran.stdout, '');
  assert.match(ran.stderr, /no steps/);
});

test('ledger task gate takes the slug of the worktree it runs in', async (t) => {
  const task = tree(t);
  worktreeTask(task, { slug: 'fix-login' });
  const question = JSON.parse(ok(await gate(task, worktreeOf(task.app, 'fix-login'), 'pr'))) as GateQuestion;
  assert.deepEqual(question, withSuffix(gateQuestion('pr', 'fix-login'), ' Autonomy: unset.'));
});

test('ledger task gate in an untitled worktree ledger takes the folder slug', async (t) => {
  const task = tree(t);
  worktreeTask(task, { slug: 'fix-login' }, (text) => text.replace('# Task ledger — fix-login', '# Task ledger — <slug>'));
  const question = JSON.parse(ok(await gate(task, worktreeOf(task.app, 'fix-login'), 'pr'))) as GateQuestion;
  assert.deepEqual(question, withSuffix(gateQuestion('pr', 'fix-login'), ' Autonomy: unset.'));
});

/** A worktree task `fix-login` with `location` as extra bullets under ## Location, and `notes` under ## Notes; gives the pr gate's JSON for it. */
async function prGate(t: TestContext, location: Record<string, string>, notes: string[] = []): Promise<Record<string, unknown>> {
  const task = tree(t);
  const bullets = Object.entries(location).map(([key, value]) => `- ${key}: ${value}`);
  const notesSection = notes.length === 0 ? '' : ['## Notes', ...notes, ''].join('\n');
  worktreeTask(task, { slug: 'fix-login' }, (text) => text.replace('- design refs: none\n', ['- design refs: none', ...bullets, ''].join('\n')) + notesSection);
  const printed = JSON.parse(ok(await gate(task, worktreeOf(task.app, 'fix-login'), 'pr'))) as Record<string, unknown>;
  assert.deepEqual(JSON.parse(ok(await gate(task, task.app, 'pr', 'fix-login'))), printed);
  return printed;
}

const ASK_TODAY = gateQuestion('pr', 'fix-login');

test('the pr gate of a task with no autonomy asks as before and says Autonomy: unset', async (t) => {
  for (const location of [{}, { stage: 'pr' }] as Record<string, string>[]) {
    const question = (await prGate(t, location)) as GateQuestion;
    assertQuestionShape(question);
    assert.deepEqual(question, withSuffix(ASK_TODAY, ' Autonomy: unset.'), JSON.stringify(location));
  }
});

test('the pr gate of a task with autonomy ask asks as before and says Autonomy: ask', async (t) => {
  for (const stage of ['build', 'pr']) {
    const question = (await prGate(t, { autonomy: 'ask', stage })) as GateQuestion;
    assertQuestionShape(question);
    assert.deepEqual(question, withSuffix(ASK_TODAY, ' Autonomy: ask.'), stage);
  }
});

test('the pr gate before verify and review have both passed asks as before and says the autonomy is not used', async (t) => {
  for (const autonomy of ['commit', 'push', 'pr']) {
    for (const stage of ['plan', 'build', 'review']) {
      const question = (await prGate(t, { autonomy, stage })) as GateQuestion;
      assertQuestionShape(question);
      assert.deepEqual(question, withSuffix(ASK_TODAY, ` Autonomy: ${autonomy}, not used: verify and review have not both passed.`), `${autonomy} at ${stage}`);
    }
  }
  assert.deepEqual(await prGate(t, { autonomy: 'pr' }), withSuffix(ASK_TODAY, ' Autonomy: pr, not used: verify and review have not both passed.'));
});

test('the pr gate of a docs task before review passed, and of a task past its pr stage, says why the autonomy is not used', async (t) => {
  assert.deepEqual(await prGate(t, { kind: 'docs', autonomy: 'push', stage: 'review' }), withSuffix(ASK_TODAY, ' Autonomy: push, not used: review has not passed.'));
  assert.deepEqual(await prGate(t, { autonomy: 'pr', stage: 'finished' }), withSuffix(ASK_TODAY, ' Autonomy: pr, not used: the task is past its pr stage.'));
});

test('the pr gate of an investigation task never uses the autonomy, as the task has no PR stage', async (t) => {
  for (const stage of ['review', 'finished']) {
    assert.deepEqual(await prGate(t, { kind: 'investigation', autonomy: 'pr', stage }), withSuffix(ASK_TODAY, ' Autonomy: pr, not used: the task has no PR stage.'));
  }
});

/** The notes lines `ledger notes stage` writes, as tests/ledger-notes.test.ts pins them. */
const stageLines = (...lines: string[]): string[] => lines.map((line) => `2026-11-20 stage ${line}`);
const CHECKED = stageLines('plan pass', 'red pass', 'build pass', 'verify pass', 'review pass');

test('the pr gate at stage pr does not use the autonomy when verify or review has no recorded pass', async (t) => {
  assert.deepEqual(await prGate(t, { autonomy: 'pr', stage: 'pr' }), withSuffix(ASK_TODAY, ' Autonomy: pr, not used: verify and review have no recorded pass.'));
  const noReview = stageLines('plan pass', 'red pass', 'build pass', 'verify pass');
  assert.deepEqual(await prGate(t, { autonomy: 'push', stage: 'pr' }, noReview), withSuffix(ASK_TODAY, ' Autonomy: push, not used: review has no recorded pass.'));
});

test('the pr gate at stage pr does not use the autonomy when verify or review was skipped, and says which', async (t) => {
  const verifySkipped = stageLines('plan pass', 'red pass', 'build pass', 'verify skipped: no device', 'review pass');
  assert.deepEqual(await prGate(t, { autonomy: 'pr', stage: 'pr' }, verifySkipped), withSuffix(ASK_TODAY, ' Autonomy: pr, not used: verify was skipped.'));
  const reviewSkipped = stageLines('plan pass', 'red pass', 'build pass', 'verify pass', 'review skipped: trivial');
  assert.deepEqual(await prGate(t, { autonomy: 'commit', stage: 'pr' }, reviewSkipped), withSuffix(ASK_TODAY, ' Autonomy: commit, not used: review was skipped.'));
  const bothSkipped = stageLines('plan pass', 'red pass', 'build pass', 'verify skipped: no device', 'review skipped: trivial');
  assert.deepEqual(await prGate(t, { autonomy: 'push', stage: 'pr' }, bothSkipped), withSuffix(ASK_TODAY, ' Autonomy: push, not used: verify and review were skipped.'));
  const docsReviewSkipped = stageLines('plan pass', 'build pass', 'review skipped: a typo');
  assert.deepEqual(await prGate(t, { kind: 'docs', autonomy: 'pr', stage: 'pr' }, docsReviewSkipped), withSuffix(ASK_TODAY, ' Autonomy: pr, not used: review was skipped.'));
});

test('the pr gate at stage pr does not use the autonomy when the last line of verify or review is a fail, even after a pass', async (t) => {
  const reviewFailed = stageLines('plan pass', 'red pass', 'build pass', 'verify pass', 'review pass', 'review fail, back to build');
  assert.deepEqual(await prGate(t, { autonomy: 'pr', stage: 'pr' }, reviewFailed), withSuffix(ASK_TODAY, ' Autonomy: pr, not used: review failed.'));
  const verifyFailed = stageLines('plan pass', 'red pass', 'build pass', 'verify pass', 'review pass', 'verify fail');
  assert.deepEqual(await prGate(t, { autonomy: 'push', stage: 'pr' }, verifyFailed), withSuffix(ASK_TODAY, ' Autonomy: push, not used: verify failed.'));
  const bothFailed = stageLines('plan pass', 'red pass', 'build pass', 'verify pass', 'review pass', 'verify fail', 'review fail, back to build');
  assert.deepEqual(await prGate(t, { autonomy: 'commit', stage: 'pr' }, bothFailed), withSuffix(ASK_TODAY, ' Autonomy: commit, not used: verify and review failed.'));
  const failedOverSkipped = stageLines('plan pass', 'red pass', 'build pass', 'verify skipped: no device', 'review fail');
  assert.deepEqual(await prGate(t, { autonomy: 'pr', stage: 'pr' }, failedOverSkipped), withSuffix(ASK_TODAY, ' Autonomy: pr, not used: review failed.'));
  const docsReviewFailed = stageLines('plan pass', 'build pass', 'review pass', 'review fail, back to build');
  assert.deepEqual(await prGate(t, { kind: 'docs', autonomy: 'pr', stage: 'pr' }, docsReviewFailed), withSuffix(ASK_TODAY, ' Autonomy: pr, not used: review failed.'));
});

test('the pr gate goes by the last pass, skip or fail of each check: a pass after a skip and a fail back clears it, a skip after a pass does not', async (t) => {
  const passedAfterSkip = stageLines('build pass', 'verify skipped: no device', 'review fail, back to build', 'build pass', 'verify pass', 'review pass');
  assert.deepEqual((await prGate(t, { autonomy: 'pr', stage: 'pr' }, passedAfterSkip)).autonomy, { level: 'pr', run: ['commit', 'push', 'pr'] });
  const skippedAfterPass = stageLines('build pass', 'verify pass', 'review fail, back to build', 'build pass', 'verify skipped: no device', 'review pass');
  assert.deepEqual(await prGate(t, { autonomy: 'pr', stage: 'pr' }, skippedAfterPass), withSuffix(ASK_TODAY, ' Autonomy: pr, not used: verify was skipped.'));
});

test('the pr gate of a task whose PR is recorded runs nothing again and says the PR is already open', async (t) => {
  for (const stage of ['pr', 'finished']) {
    const pr = 'https://github.com/me/app/pull/7';
    assert.deepEqual(await prGate(t, { autonomy: 'pr', stage, pr }, CHECKED), withSuffix(ASK_TODAY, ' Autonomy: pr, not used: the PR is already open.'), stage);
  }
});

test('the pr gate reads the stage lines of the task own notes only, not those of a section copied into them', async (t) => {
  const reviewSkipped = stageLines('plan pass', 'red pass', 'build pass', 'verify pass', 'review skipped: trivial');
  const copiedPass = ['## Child reports', ...stageLines('verify pass', 'review pass')];
  assert.deepEqual(await prGate(t, { autonomy: 'pr', stage: 'pr' }, [...reviewSkipped, ...copiedPass]), withSuffix(ASK_TODAY, ' Autonomy: pr, not used: review was skipped.'));
  const noReview = stageLines('plan pass', 'red pass', 'build pass', 'verify pass');
  assert.deepEqual(await prGate(t, { autonomy: 'push', stage: 'pr' }, [...noReview, ...copiedPass]), withSuffix(ASK_TODAY, ' Autonomy: push, not used: review has no recorded pass.'));
});

test('the pr gate refuses an archived task, so its autonomy runs nothing, and prints nothing', async (t) => {
  const task = tree(t);
  const fields = { slug: 'fix-login', worktree: worktreeOf(task.app, 'fix-login'), branch: 'me/fix-login', base: 'origin/main @ 1234567' };
  const text = ledgerText(fields).replace('- design refs: none\n', '- design refs: none\n- autonomy: pr\n- stage: pr\n') + ['## Notes', ...CHECKED, ''].join('\n');
  task.store.archive.write(repoKeyOf(task.app), '2026-11-20-fix-login', text);
  const ran = await gate(task, task.app, 'pr', 'fix-login');
  assert.equal(ran.status, 1);
  assert.equal(ran.stdout, '');
  assert.match(ran.stderr, /fix-login is retired: only its archive copy is left/);
});

test('at autonomy commit, once verify and review passed, the pr gate runs the commit and asks to push and open the PR', async (t) => {
  const printed = await prGate(t, { autonomy: 'commit', stage: 'pr' }, CHECKED);
  const { autonomy, ...question } = printed;
  assert.deepEqual(autonomy, { level: 'commit', run: ['commit'] });
  assertQuestionShape(question as GateQuestion);
  assert.deepEqual(question, {
    question: 'The changes of fix-login are committed. Push the branch and open its pull request? Autonomy: commit.',
    header: 'Pull request',
    multiSelect: false,
    options: [
      { label: 'Push and open the PR (Recommended)', description: 'Push the branch and open a pull request for review.' },
      { label: 'Not yet', description: 'Nothing is pushed. The session waits for what you say next.' },
      SINGLE_SELECT_CLOSE,
    ],
  });
});

test('at autonomy push, once verify and review passed, the pr gate runs the commit and push and asks to open the PR', async (t) => {
  const printed = await prGate(t, { autonomy: 'push', stage: 'pr' }, CHECKED);
  const { autonomy, ...question } = printed;
  assert.deepEqual(autonomy, { level: 'push', run: ['commit', 'push'] });
  assertQuestionShape(question as GateQuestion);
  assert.deepEqual(question, {
    question: 'The changes of fix-login are committed and pushed. Open its pull request? Autonomy: push.',
    header: 'Pull request',
    multiSelect: false,
    options: [
      { label: 'Open the PR (Recommended)', description: 'Open a pull request for review.' },
      { label: 'Not yet', description: 'No pull request is opened. The session waits for what you say next.' },
      SINGLE_SELECT_CLOSE,
    ],
  });
  assert.deepEqual((await prGate(t, { kind: 'docs', autonomy: 'push', stage: 'pr' }, stageLines('plan pass', 'build pass', 'review pass'))).autonomy, { level: 'push', run: ['commit', 'push'] });
});

test('at autonomy pr, once verify and review passed, the pr gate runs the commit, push and PR, and asks nothing', async (t) => {
  assert.deepEqual(await prGate(t, { autonomy: 'pr', stage: 'pr' }, CHECKED), { autonomy: { level: 'pr', run: ['commit', 'push', 'pr'] } });
});

test('the pr gate refuses an autonomy that is not a level, names the levels, and prints nothing', async (t) => {
  const task = tree(t);
  worktreeTask(task, { slug: 'fix-login' }, (text) => text.replace('- design refs: none\n', '- design refs: none\n- autonomy: yolo\n- stage: pr\n'));
  const ran = await gate(task, worktreeOf(task.app, 'fix-login'), 'pr');
  assert.equal(ran.status, 1);
  assert.equal(ran.stdout, '');
  assert.match(ran.stderr, /yolo/);
  assert.match(ran.stderr, /ask, commit, push, pr/);
  assert.match(ran.stderr, /ledger notes autonomy <level>/);
});

/** A HOME with no repo, whose ledgers are in a memory store. */
function bare(t: TestContext): Tree {
  const h = fakeOutside(useFakeGit(t), home(t));
  return { h, app: path.join(h, 'repos/app'), store: memoryStore({ home: h }) };
}

test('ledger task gate outside a task asks about this task', async (t) => {
  const task = bare(t);
  const question = JSON.parse(ok(await gate(task, task.h, 'pr'))) as GateQuestion;
  assert.deepEqual(question, gateQuestion('pr'));
});

test('ledger task gate plan outside a task, with no slug, says to name one', async (t) => {
  const task = bare(t);
  const ran = await gate(task, task.h, 'plan');
  assert.equal(ran.status, 1);
  assert.equal(ran.stdout, '');
  assert.match(ran.stderr, /ledger task gate plan <slug>/);
});

/** The finalize questions `ledger task gate finalize [slug]` prints, run in `cwd`. */
async function finalize(task: Tree, cwd: string, ...slug: string[]): Promise<GateQuestion[]> {
  const questions = JSON.parse(ok(await gate(task, cwd, 'finalize', ...slug))) as GateQuestion[];
  assert.ok(Array.isArray(questions) && questions.length >= 1 && questions.length <= 2, `${questions.length} questions`);
  for (const question of questions) assertQuestionShape(question);
  assert.equal(questions[0].header, 'Finalize');
  return questions;
}

const description = (question: GateQuestion, label: string): string =>
  question.options.find((option) => option.label.replace(/ \(Recommended\)$/, '') === label)?.description ?? assert.fail(`no "${label}" option in ${labels(question).join(', ')}`);

const done = (text: string): string => text.replace('- design refs: none', '- design refs: none\n- status: done 2026-11-20');

/** Asserts the first question of a finalize gate is the single-select Retire or Keep of `slug`, with no Close. */
function assertRetireOrKeep(question: GateQuestion, slug: string): void {
  assert.equal(question.multiSelect, false);
  assert.deepEqual(labels(question), [`Retire ${slug} (Recommended)`, `Keep ${slug}`]);
  assert.equal(description(question, `Keep ${slug}`), `The task stays done. Its worktree, branch and record stay; retire it later with /ledger:retire ${slug}.`);
}

/** Asserts `question` is the second, multi-select question of a finalize gate for `slug`, with Close last. */
function assertNext(question: GateQuestion, slug: string): void {
  assert.equal(question.multiSelect, true);
  assert.equal(question.header, 'Next');
  assert.equal(question.question, `What else should happen after ${slug}?`);
  assert.equal(description(question, 'Close'), 'Nothing more from this list. The answer to the first question still runs.');
}

test('the finalize gate of a child with a sibling in the backlog asks only to retire or keep it, as it hands back to its parent', async (t) => {
  const task = tree(t);
  const { h, app, store } = task;
  backlogTask(h, app, { slug: 'epic', children: ['- part (started 2026-11-01)', '- next-part'] }, { store });
  worktreeTask(task, { slug: 'part', parent: 'epic' });
  backlogTask(h, app, { slug: 'next-part', parent: 'epic' }, { store });
  const questions = await finalize(task, app, 'part');
  assert.equal(questions.length, 1);
  const [retireOrKeep] = questions;
  assertRetireOrKeep(retireOrKeep, 'part');
  assert.equal(retireOrKeep.question, 'part is finished. Retire it or keep it?');
  assert.match(description(retireOrKeep, 'Retire part'), /archive.*ledger.*worktree and branch.*dry run finds no problem/i);
  assert.doesNotMatch(JSON.stringify(questions), /next-part|Start /);
});

test('the finalize gate of the last child asks only to retire or keep it, and never offers to finalize the parent', async (t) => {
  const task = tree(t);
  const { h, app, store } = task;
  backlogTask(h, app, { slug: 'epic', children: ['- part (started 2026-11-01)', '- old-part (retired 2026-11-02)'] }, { store });
  worktreeTask(task, { slug: 'part', parent: 'epic' });
  archivedTask(h, app, '2026-11-02', { slug: 'old-part', parent: 'epic' }, 'old-part', { store });
  const questions = await finalize(task, app, 'part');
  assert.equal(questions.length, 1);
  assertRetireOrKeep(questions[0], 'part');
  assert.doesNotMatch(JSON.stringify(questions), /Finalize epic|epic/);
});

test('the finalize gate of a child still offers to retire the other done tasks, but no sibling to start', async (t) => {
  const task = tree(t);
  const { h, app, store } = task;
  backlogTask(h, app, { slug: 'epic', children: ['- part (started 2026-11-01)', '- next-part'] }, { store });
  worktreeTask(task, { slug: 'part', parent: 'epic' });
  backlogTask(h, app, { slug: 'next-part', parent: 'epic' }, { store });
  worktreeTask(task, { slug: 'fix-logout' }, done);
  const [retireOrKeep, next] = await finalize(task, app, 'part');
  assertRetireOrKeep(retireOrKeep, 'part');
  assertNext(next, 'part');
  assert.deepEqual(labels(next), ['Retire the other done tasks (Recommended)', 'Close']);
});

test('the finalize gate groups the other done tasks of the repo into one action that names each', async (t) => {
  const task = tree(t);
  worktreeTask(task, { slug: 'fix-login' });
  worktreeTask(task, { slug: 'fix-logout' }, done);
  worktreeTask(task, { slug: 'fix-signup' }, done);
  worktreeTask(task, { slug: 'busy' });
  const questions = await finalize(task, task.app, 'fix-login');
  const [retireOrKeep, next] = questions;
  assertRetireOrKeep(retireOrKeep, 'fix-login');
  assertNext(next, 'fix-login');
  assert.deepEqual(labels(next), ['Retire the other done tasks (Recommended)', 'Close']);
  assert.equal(description(next, 'Retire the other done tasks'), 'Retire fix-logout and fix-signup, each after a dry run finds no problem.');
  assert.doesNotMatch(JSON.stringify(questions), /busy/);
});

test('the finalize gate leaves out a done task whose worktree is on another machine, as it cannot be retired here', async (t) => {
  const task = tree(t);
  const { app } = task;
  worktreeTask(task, { slug: 'fix-login' });
  worktreeTask(task, { slug: 'fix-signup' }, done);
  const remote = ledgerText({ slug: 'fix-logout', main: app, worktree: worktreeOf(app, 'fix-logout'), branch: 'me/fix-logout' });
  putActive(task, 'fix-logout', remote.replace('- design refs: none', '- design refs: none\n- host: other-mac\n- status: done 2026-11-20'));
  const questions = await finalize(task, app, 'fix-login');
  assert.equal(description(questions[1], 'Retire the other done tasks'), 'Retire fix-signup after a dry run finds no problem.');
  assert.doesNotMatch(JSON.stringify(questions), /fix-logout/);
});

test('the finalize gate leaves out the other done tasks when there are none, and never offers this task or its parent as one, nor finalizes the parent', async (t) => {
  const task = tree(t);
  worktreeTask(task, { slug: 'epic', children: ['- part (started 2026-11-01)'] }, done);
  worktreeTask(task, { slug: 'part', parent: 'epic' }, done);
  worktreeTask(task, { slug: 'busy' });
  const questions = await finalize(task, task.app, 'part');
  assert.equal(questions.length, 1);
  assertRetireOrKeep(questions[0], 'part');
  assert.doesNotMatch(JSON.stringify(questions), /epic|busy/);
});

test('the finalize gate of a task with no parent and nothing else to do asks only to retire or keep it, as the top of its tree', async (t) => {
  const task = tree(t);
  worktreeTask(task, { slug: 'fix-login' });
  const questions = await finalize(task, task.app, 'fix-login');
  assert.equal(questions.length, 1);
  const [retireOrKeep] = questions;
  assertRetireOrKeep(retireOrKeep, 'fix-login');
  assert.equal(retireOrKeep.question, 'fix-login is finished. It is the top of its tree, so retiring it finishes the tree. Retire it or keep it?');
  assert.doesNotMatch(JSON.stringify(questions), /"Close"/);
});

test('the finalize gate says the session leaves the worktree first only when it runs inside the worktree it retires', async (t) => {
  const task = tree(t);
  worktreeTask(task, { slug: 'fix-login' });
  const [inside] = await finalize(task, worktreeOf(task.app, 'fix-login'));
  assert.match(inside.question, /^fix-login is finished\./);
  assert.match(description(inside, 'Retire fix-login'), /session leaves the worktree first/i);
  const [outside] = await finalize(task, task.app, 'fix-login');
  assert.doesNotMatch(description(outside, 'Retire fix-login'), /leaves the worktree/i);
});

test('the finalize gate of a backlog task says retiring it archives the ledger, with no worktree to remove', async (t) => {
  const task = tree(t);
  backlogTask(task.h, task.app, { slug: 'idea' }, { store: task.store });
  const [retireOrKeep] = await finalize(task, task.app, 'idea');
  const retire = description(retireOrKeep, 'Retire idea');
  assert.match(retire, /archive.*ledger/i);
  assert.doesNotMatch(retire, /worktree|branch/i);
});

test('the finalize gate of a parent with a child not retired offers no retire or keep, only one tick list that starts its next child', async (t) => {
  const task = tree(t);
  worktreeTask(task, { slug: 'epic', children: ['- part (started 2026-11-01)', '- later'] });
  worktreeTask(task, { slug: 'part', parent: 'epic' });
  backlogTask(task.h, task.app, { slug: 'later', parent: 'epic' }, { store: task.store });
  const questions = await finalize(task, task.app, 'epic');
  assert.equal(questions.length, 1);
  const [question] = questions;
  assert.equal(question.multiSelect, true);
  assert.equal(question.question, 'epic is finished. What should happen next?');
  assert.deepEqual(labels(question), ['Start later (Recommended)', 'Close']);
  assert.match(description(question, 'Close'), /other ticked options run first/i);
});

test('ledger task gate finalize with nothing to offer exits 1 with a plain message', async (t) => {
  const task = tree(t);
  worktreeTask(task, { slug: 'epic', children: ['- part (started 2026-11-01)'] });
  worktreeTask(task, { slug: 'part', parent: 'epic' });
  const ran = await gate(task, task.app, 'finalize', 'epic');
  assert.equal(ran.status, 1);
  assert.equal(ran.stdout, '');
  assert.match(ran.stderr, /^epic has nothing left to finalize\./m);
});

test('ledger task gate finalize outside a task, with no slug, says to name one', async (t) => {
  const task = bare(t);
  const ran = await gate(task, task.h, 'finalize');
  assert.equal(ran.status, 1);
  assert.match(ran.stderr, /ledger task gate finalize <slug>/);
});

test('ledger task gate names the finalize gate in its help, and an unknown name exits 1 and lists the gates', async (t) => {
  const task = bare(t);
  assert.match(ok(await gate(task, task.h, '--help')), /plan, pr, merge, goal, abandon, retro, finalize/);
  const ran = await gate(task, task.h, 'ship');
  assert.equal(ran.status, 1);
  assert.equal(ran.stdout, '');
  assert.match(ran.stderr, /"ship"/);
  assert.match(ran.stderr, /plan, pr, merge, goal, abandon, retro, finalize/);
});

test('the abandon gate asks to abandon the task, offers Abandon task, Not yet and Close, and closes as the pr gate does', () => {
  assert.ok(GATE_NAMES.includes('abandon'));
  const question = gateQuestion('abandon', 'fix-login');
  assertQuestionShape(question);
  assert.equal(question.question, 'Abandon fix-login? Its ledger is archived and nothing is merged.');
  assert.equal(question.header, 'Abandon');
  assert.equal(question.multiSelect, false);
  assert.deepEqual(labels(question), ['Abandon task (Recommended)', 'Not yet', 'Close']);
  assert.equal(question.options.at(-1)?.description, gateQuestion('pr').options.at(-1)?.description);
  assert.equal(gateQuestion('abandon').question, 'Abandon this task? Its ledger is archived and nothing is merged.');
});

test('ledger task gate abandon prints the abandon question for the task of the worktree it runs in', async (t) => {
  const task = tree(t);
  worktreeTask(task, { slug: 'fix-login' });
  const question = JSON.parse(ok(await gate(task, worktreeOf(task.app, 'fix-login'), 'abandon'))) as GateQuestion;
  assert.deepEqual(question, gateQuestion('abandon', 'fix-login'));
  assert.deepEqual(JSON.parse(ok(await gate(task, task.h, 'abandon', 'fix-login'))), question);
});

const SINGLE_SELECT_CLOSE = { label: 'Close', description: 'Save where the task stands and stop. Nothing else runs.' };

test('ledger task gate merge asks to merge the PR that passed, with Merge now, Not yet and Close (D4)', () => {
  assert.deepEqual(gateQuestion('merge', 'fix-login'), {
    question: 'The PR of fix-login passed its checks and review. Merge it now?',
    header: 'Merge',
    multiSelect: false,
    options: [
      { label: 'Merge now (Recommended)', description: 'Merge the pull request. The task becomes done and the finalize question follows.' },
      { label: 'Not yet', description: 'Nothing is merged. The PR stays open and the task stays waiting.' },
      SINGLE_SELECT_CLOSE,
    ],
  });
  assert.equal(gateQuestion('merge').question, 'The PR of this task passed its checks and review. Merge it now?');
});

test('ledger task gate goal asks whether the goal of a task with no PR is met, with Goal met, Not yet and Close (D15)', () => {
  assert.deepEqual(gateQuestion('goal', 'fix-login'), {
    question: 'Every stage of fix-login has passed. Is its goal met?',
    header: 'Goal',
    multiSelect: false,
    options: [
      { label: 'Goal met (Recommended)', description: 'Mark the task done. The finalize question follows.' },
      { label: 'Not yet', description: 'The task stays active. Say what is left to do.' },
      SINGLE_SELECT_CLOSE,
    ],
  });
  assert.equal(gateQuestion('goal').question, 'Every stage of this task has passed. Is its goal met?');
});

test('the gates come in the order of the lifecycle: plan, pr, merge, goal, abandon, retro, finalize', () => {
  assert.deepEqual(ALL_GATE_NAMES, ['plan', 'pr', 'merge', 'goal', 'abandon', 'retro', 'finalize']);
});

test('ledger task gate retro offers the lessons as a tick list, the first recommended, and Close saves none (D56)', async (t) => {
  const task = bare(t);
  const question = JSON.parse(ok(await gate(task, task.h, 'retro', 'fix-login', '--lesson', 'A — a', '--lesson', 'B  —  b '))) as GateQuestion;
  assertQuestionShape(question);
  assert.deepEqual(question, {
    question: 'fix-login is finished. Which lessons should be saved for later tasks? Each ticked lesson goes to auto memory or a rule file, never the ledger.',
    header: 'Retro',
    multiSelect: true,
    options: [
      { label: 'A (Recommended)', description: 'a' },
      { label: 'B', description: 'b' },
      { label: 'Close', description: 'Save only the ticked lessons; ticked alone, none. The finalize question follows.' },
    ],
  });
});

test('ledger task gate retro splits a lesson on its first dash, and without a slug asks about this task', async (t) => {
  const task = bare(t);
  const question = JSON.parse(ok(await gate(task, task.h, 'retro', '--lesson', 'Ask first — a rule — with a dash'))) as GateQuestion;
  assert.deepEqual(question.options[0], { label: 'Ask first (Recommended)', description: 'a rule — with a dash' });
  assert.match(question.question, /^this task is finished\./);
});

test('ledger task gate retro refuses no lesson, more than three, or a lesson not in the form "<label> — <description>"', async (t) => {
  const task = bare(t);
  const refused = async (args: string[], message: RegExp): Promise<void> => {
    const ran = await gate(task, task.h, 'retro', 'fix-login', ...args);
    assert.equal(ran.status, 1, args.join(' '));
    assert.equal(ran.stdout, '');
    assert.match(ran.stderr, message);
  };
  await refused([], /No lesson to ask about\. Saving nothing is a normal result: skip the retro and ask the finalize question\./);
  await refused(['A — a', 'B — b', 'C — c', 'D — d'].flatMap((lesson) => ['--lesson', lesson]), /at most three lessons/);
  for (const lesson of ['A - a', 'A —a', ' — a', 'A — ']) await refused(['--lesson', lesson], /<label> — <description>/);
});

test('ledger task gate retro refuses a lesson on two lines, a label used twice, or a label named Close', async (t) => {
  const task = bare(t);
  const refused = async (lessons: string[], message: RegExp): Promise<void> => {
    const ran = await gate(task, task.h, 'retro', 'fix-login', ...lessons.flatMap((lesson) => ['--lesson', lesson]));
    assert.equal(ran.status, 1, lessons.join(' | '));
    assert.equal(ran.stdout, '');
    assert.match(ran.stderr, message);
    assert.doesNotMatch(ran.stderr, /\n\s+at /);
  };
  await refused(['A\nB — a'], /one line/);
  await refused(['A — a\nb'], /one line/);
  await refused(['A — a', 'A — b'], /label "A" twice/);
  await refused(['close — a'], /Close/);
});

test('ledger task gate refuses --lesson for any gate but retro', async (t) => {
  const task = bare(t);
  const ran = await gate(task, task.h, 'pr', '--lesson', 'A — a');
  assert.equal(ran.status, 1);
  assert.equal(ran.stdout, '');
  assert.match(ran.stderr, /--lesson/);
  assert.match(ran.stderr, /retro/);
});

test('only the retro gate changes its Close: the other gates keep the default', () => {
  for (const name of GATE_NAMES) assert.equal(gateQuestion(name).options.at(-1)?.description, SINGLE_SELECT_CLOSE.description, name);
});
