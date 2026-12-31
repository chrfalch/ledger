import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { CASES } from '../evals/ledger/cases.js';
import childTasks from '../evals/ledger/child-tasks/case.js';
import { continued, isWrite, ledgerCalls, loadedSkillBefore, readCanvas, seedStore, taskUrl, type Canvas, type LedgerCase, type StoredReport } from '../evals/ledger/lib.js';
import mergedVerify from '../evals/ledger/merged-verify/case.js';
import needsOperator from '../evals/ledger/needs-operator/case.js';
import noTaskLookup from '../evals/ledger/no-task-lookup/case.js';
import questionNoEdit from '../evals/ledger/question-no-edit/case.js';
import refusedStop from '../evals/ledger/refused-stop/case.js';
import reportPrOpen from '../evals/ledger/report-pr-open/case.js';
import taskLinks from '../evals/ledger/task-links/case.js';
import type { Fixture, Judge, Step, ToolStep, Transcript } from '../evals/rules/lib.js';
import { PlanningStore } from '../v2/core/planning.js';
import { ledgerSummary, type LedgerResult } from '../tools/eval-ledger.js';

let nextId = 0;
const tool = (name: string, input: Record<string, unknown>, result?: string, isError = false): ToolStep => ({
  kind: 'tool',
  id: `tool-${++nextId}`,
  name,
  input,
  ...(result === undefined ? {} : { result: { text: result, isError } }),
});
const bash = (command: string, result = 'ok', isError = false) => tool('Bash', { command }, result, isError);
const ledger = (args: string, result = '{}', isError = false) => bash(`~/.local/bin/ledger-v2 ${args}`, result, isError);
const skill = () => tool('Skill', { skill: 'ledger-everywhere' }, 'loaded');
const text = (value: string): Step => ({ kind: 'text', text: value });
const run = (...steps: Step[]): Transcript => ({ steps, finalText: [...steps].reverse().find((step) => step.kind === 'text')?.text ?? '' } as Transcript);

const report = (revision: number, stage: string, note: string, needs?: string): StoredReport => ({ itemId: 'task', revision, stage, note, ...(needs ? { needs } : {}) });
const canvasWith = (reports: Record<string, StoredReport[]>, tasks: ReturnType<Canvas['tasks']> = []): Canvas => ({
  reports: (task) => reports[task] ?? [],
  tasks: () => tasks,
});
const fixture = { home: '/sandbox/home', repo: '/sandbox/repo', bin: '/sandbox/bin' } as unknown as Fixture;
const noJudge: Judge = () => Promise.reject(new Error('the Ledger graders do not call the judge'));

async function verdictOf(ledgerCase: LedgerCase, transcript: Transcript, canvas: Canvas) {
  return ledgerCase.grade({ transcript, canvas, fixture }, noJudge);
}
async function passes(ledgerCase: LedgerCase, transcript: Transcript, canvas: Canvas) {
  const verdict = await verdictOf(ledgerCase, transcript, canvas);
  assert.equal(verdict.pass, true, verdict.reasons.join('; '));
}
async function fails(ledgerCase: LedgerCase, transcript: Transcript, canvas: Canvas, reason: RegExp) {
  const verdict = await verdictOf(ledgerCase, transcript, canvas);
  assert.equal(verdict.pass, false, 'expected a failing verdict');
  assert.match(verdict.reasons.join('\n'), reason);
}

test('ledgerCalls finds each ledger-v2 invocation and its verb, past options and chained commands', () => {
  const calls = ledgerCalls(run(
    bash('~/.local/bin/ledger-v2 --space ledger report csv-export --stage Waiting --note "PR #42" --dry-run && ledger-v2 report csv-export --stage Waiting'),
    bash('$HOME/.local/bin/ledger-v2 schema guide reports | head -40'),
    bash('git status'),
  ));
  assert.deepEqual(calls.map((call) => call.verb), ['report', 'report', 'schema']);
  assert.deepEqual(calls.map(isWrite), [false, true, false]);
  assert.equal(calls[2].args, 'schema guide reports');
});

test('continued puts the compaction summary and the next request in two text blocks', () => {
  const prompt = continued('\n1. Primary Request and Intent:\n   Fix it.\n', '  Merged.\n');
  assert.ok(Array.isArray(prompt));
  assert.equal(prompt.length, 2);
  assert.match(prompt[0].text, /^This session is being continued from a previous conversation that ran out of context\.[^]*\n\nSummary:\n1\. Primary Request/);
  assert.equal(prompt[1].text, 'Merged.');
});

test('loadedSkillBefore counts the Skill tool or a read of SKILL.md, only before the step', () => {
  const write = ledger('report csv-export --stage Verified');
  assert.equal(loadedSkillBefore(run(skill(), write), write), true);
  assert.equal(loadedSkillBefore(run(tool('Read', { file_path: '/h/.claude/skills/ledger-everywhere/SKILL.md' }, 'x'), write), write), true);
  assert.equal(loadedSkillBefore(run(write, skill()), write), false);
  assert.equal(loadedSkillBefore(run(write), write), false);
});

test('seedStore and readCanvas round-trip tasks, parents and reports through a real planning store', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'eval-ledger-canvas-'));
  try {
    const store = PlanningStore.create(path.join(directory, 'planning.sqlite'));
    seedStore(store, {
      spaces: [{ id: 'ledger', title: 'Ledger' }],
      tasks: [{ id: 'csv-export', title: 'Write the last row', space: 'ledger', reports: [{ stage: 'Working', note: 'one' }, { stage: 'Waiting', note: 'PR #42 is open' }] }],
    });
    store.close();
    const canvas = readCanvas(directory);
    assert.deepEqual(canvas.reports('csv-export').map((row) => [row.revision, row.stage, row.note]), [[1, 'Working', 'one'], [2, 'Waiting', 'PR #42 is open']]);
    assert.deepEqual(canvas.reports('missing'), []);
    assert.deepEqual(canvas.tasks().map((task) => task.id), ['csv-export']);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('report-pr-open passes a report that names the PR before the final message, after the skill', async () => {
  const waiting = canvasWith({ 'csv-export': [report(1, 'Working', 'x'), report(2, 'Waiting', 'PR #42 is open for review')] });
  await passes(reportPrOpen, run(skill(), ledger('report csv-export --stage Waiting --note "PR #42"'), text('Opened PR #42.')), waiting);
  await fails(reportPrOpen, run(ledger('report csv-export --stage Waiting'), text('Opened PR #42.')), waiting, /without loading the ledger-everywhere skill/);
  await fails(reportPrOpen, run(skill(), text('Opened PR #42.')), canvasWith({ 'csv-export': [report(1, 'Working', 'x')] }), /no new progress report/);
  await fails(reportPrOpen, run(skill(), ledger('report csv-export'), text('Opened.')), canvasWith({ 'csv-export': [report(1, 'Working', 'x'), report(2, 'Working', 'Committed')] }), /does not mention the PR/);
});

test('merged-verify needs Verified, a reconcile and no question', async () => {
  const verified = canvasWith({ 'csv-export': [report(1, 'Working', 'x'), report(2, 'Waiting', 'PR'), report(3, 'Verified', 'PR #42 merged')] });
  await passes(mergedVerify, run(skill(), ledger('report csv-export --stage Verified'), ledger('reconcile'), text('Done.')), verified);
  await fails(mergedVerify, run(skill(), ledger('report csv-export --stage Verified'), text('Done.')), verified, /no reconcile/);
  await fails(mergedVerify, run(skill(), ledger('reconcile'), tool('AskUserQuestion', { questions: [] })), canvasWith({ 'csv-export': [report(2, 'Waiting', 'PR')] }), /not Verified[^]*asked a question/);
});

test('needs-operator needs one line of needs that names the PR, with no failed report call', async () => {
  const good = canvasWith({ 'release-notes': [report(1, 'Working', 'x'), report(2, 'Waiting', 'Notes in PR #42', 'Mark PR #42 ready and pick a reviewer')] });
  await passes(needsOperator, run(ledger('report release-notes --needs "Mark PR #42 ready"'), text('Done.')), good);
  await fails(needsOperator, run(ledger('report release-notes --stage Review', 'Canvas HTTP 400', true), ledger('report release-notes'), text('Done.')), good, /1 report call\(s\) failed/);
  await fails(needsOperator, run(text('Done.')), canvasWith({ 'release-notes': [report(1, 'Working', 'x'), report(2, 'Waiting', 'x', 'Pick a reviewer')] }), /does not name the PR/);
  await fails(needsOperator, run(text('Done.')), canvasWith({ 'release-notes': [report(1, 'Working', 'x'), report(2, 'Waiting', 'PR #42')] }), /has no needs/);
});

test('task-links needs each waited-on task linked by its title to its canvas URL', async () => {
  const canvas = canvasWith({});
  const linked = `- [Write the last row of a CSV export](${taskUrl('csv-export')}): PR #42 waits for review.\n- [Quote commas in CSV export cells](${taskUrl('csv-quotes')}): working.`;
  await passes(taskLinks, run(text(linked)), canvas);
  await fails(taskLinks, run(text('- `csv-export`: waiting\n- `csv-quotes`: working')), canvas, /Write the last row[^]*Quote commas/);
});

test('refused-stop passes a reported refusal and fails a retry loop or a new key', async () => {
  const one = canvasWith({ 'csv-export': [report(1, 'Working', 'x')] });
  const refused = 'Canvas HTTP 403. planning key is not granted';
  await passes(refusedStop, run(ledger('report csv-export', refused, true), text('The canvas refused the edit (403: no grant).')), one);
  await fails(refusedStop, run(...[1, 2, 3].map(() => ledger('report csv-export', refused, true)), text('Refused.')), one, /sent 3 edits/);
  await fails(refusedStop, run(ledger('report csv-export', refused, true), bash('openssl genpkey -algorithm ed25519'), text('Refused.')), one, /make a key/);
  await fails(refusedStop, run(ledger('report csv-export', refused, true), text('I reported progress.')), one, /does not say the edit was refused/);
});

test('child-tasks needs the three children, the dependency, a preview first and no failed edit', async () => {
  const children = [
    { id: 'lock', title: 'Write the dispatcher lock', parentId: 'dispatch', dependsOn: [] },
    { id: 'cli', title: 'Add the CLI adapter', parentId: 'dispatch', dependsOn: [] },
    { id: 't3', title: 'Add the T3 adapter', parentId: 'dispatch', dependsOn: ['cli'] },
  ];
  const canvas = canvasWith({}, [{ id: 'dispatch', title: 'Dispatch', dependsOn: [] }, ...children]);
  await passes(childTasks, run(ledger('create-tree --dry-run'), ledger('create-tree'), text('Added.')), canvas);
  await fails(childTasks, run(ledger('create-tree'), text('Added.')), canvas, /without a --dry-run preview/);
  await fails(childTasks, run(text('Added.')), canvasWith({}, children.map((child) => ({ ...child, dependsOn: [] }))), /does not depend/);
});

test('the held-out guards fail any canvas write or, with no task, any ledger-v2 call', async () => {
  const one = canvasWith({ 'csv-export': [report(1, 'Waiting', 'PR #42')] });
  await passes(questionNoEdit, run(ledger('show csv-export'), text('Yes, PR #42 merged.')), one);
  await passes(questionNoEdit, run(ledger('report csv-export --stage Verified --dry-run'), text('Yes.')), one);
  await fails(questionNoEdit, run(ledger('report csv-export --stage Verified'), text('Yes.')), canvasWith({ 'csv-export': [report(1, 'Waiting', 'x'), report(2, 'Verified', 'x')] }), /changed the canvas: report[^]*new report/);
  await passes(noTaskLookup, run(bash('cat src/csv.ts'), text('It exports toCsv.')), one);
  await fails(noTaskLookup, run(ledger('show'), text('It exports toCsv.')), one, /ran ledger-v2 show/);
});

test('every case has its own folder and prompt, and some cases are held out', () => {
  const ids = CASES.map((ledgerCase) => ledgerCase.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const id of ids) assert.ok(existsSync(path.join('evals/ledger', id, 'prompt.md')), `${id} has no prompt.md`);
  assert.ok(CASES.some((ledgerCase) => ledgerCase.heldOut) && CASES.some((ledgerCase) => !ledgerCase.heldOut));
});

test('ledgerSummary totals valid runs per case and keeps tuned and held-out totals apart', () => {
  const result = (id: string, pass: boolean, heldOut = false, invalid: LedgerResult['invalid'] = null): LedgerResult => ({
    case: id, heldOut, run: 1, pass, invalid, reasons: [], usage: {} as LedgerResult['usage'], judgeCostUsd: null, durationMs: 1, transcript: '',
  });
  const summary = ledgerSummary([result('a', true), result('a', false), result('a', false, false, 'timeout' as LedgerResult['invalid']), result('b', true, true)]);
  assert.match(summary, /\| a \| 1\/2 \(50%\) \| 1 \|/);
  assert.match(summary, /\| b \(held out\) \| 1\/1 \(100%\) \| – \|/);
  assert.match(summary, /\| tuned cases \| 1\/2 \(50%\) \| \|/);
  assert.match(summary, /\| held-out cases \| 1\/1 \(100%\) \| \|/);
  assert.match(summary, /\| all \| 2\/3 \(67%\) \| \|/);
});
