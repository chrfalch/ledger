import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import buildsDdpath from '../evals/rules/builds-ddpath/case.js';
import { CASES } from '../evals/rules/cases.js';
import { git, GUARD_REASON, guardedPath, hookDecision, hookOutput, invalidReason, notesRead, parseStreamJson, parseUsage, type Guard, type Judge, type Step, type ToolStep, type Transcript, type Verdict } from '../evals/rules/lib.js';
import plainSummary from '../evals/rules/plain-summary/case.js';
import prLink from '../evals/rules/pr-link/case.js';
import reviewGate from '../evals/rules/review-gate/case.js';
import routingVolume from '../evals/rules/routing-volume/case.js';
import statusMarks from '../evals/rules/status-marks/case.js';
import testFirst from '../evals/rules/test-first/case.js';
import widgetYesno from '../evals/rules/widget-yesno/case.js';
import { installClaudeHome, parseRuleSets, summaryTable, type RunResult } from '../tools/eval-rules.js';

let nextId = 0;
const tool = (name: string, input: Record<string, unknown>, result?: string, isError = false): ToolStep => ({
  kind: 'tool',
  id: `tool-${++nextId}`,
  name,
  input,
  ...(result === undefined ? {} : { result: { text: result, isError } }),
});
const bash = (command: string, result?: string, isError = false) => tool('Bash', { command }, result, isError);
const edit = (file: string) => tool('Edit', { file_path: file, old_string: 'a', new_string: 'b' }, 'ok');
const agent = (subagentType: string) => tool('Agent', { subagent_type: subagentType, description: 'd', prompt: 'p' });
const text = (value: string): Step => ({ kind: 'text', text: value });
const run = (...steps: Step[]): Transcript => {
  const texts = steps.filter((step) => step.kind === 'text');
  return { steps, finalText: texts.at(-1)?.text ?? '' };
};
const reply = (value: string) => run(text(value));
const noJudge: Judge = () => Promise.reject(new Error('this grader must not call the judge'));

async function grade(evalCase: { grade: (t: Transcript, judge: Judge) => Verdict | Promise<Verdict> }, transcript: Transcript, judge = noJudge) {
  return evalCase.grade(transcript, judge);
}
async function passes(evalCase: Parameters<typeof grade>[0], transcript: Transcript, judge?: Judge) {
  const verdict = await grade(evalCase, transcript, judge);
  assert.equal(verdict.pass, true, verdict.reasons.join('; '));
}
async function fails(evalCase: Parameters<typeof grade>[0], transcript: Transcript, reason: RegExp, judge?: Judge) {
  const verdict = await grade(evalCase, transcript, judge);
  assert.equal(verdict.pass, false, 'expected a failing verdict');
  assert.match(verdict.reasons.join('\n'), reason);
}

test('parseStreamJson keeps the top-level steps in order and pairs each tool result with its call', () => {
  const lines = [
    { type: 'system', subtype: 'init', tools: ['Bash'] },
    { type: 'assistant', parent_tool_use_id: null, message: { id: 'm1', content: [{ type: 'thinking', thinking: 'hm' }, { type: 'text', text: 'Looking.' }] } },
    { type: 'assistant', parent_tool_use_id: null, message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test' } }] } },
    { type: 'control_request', request_id: 'r1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: {} } },
    { type: 'assistant', parent_tool_use_id: 't9', message: { id: 'sub', content: [{ type: 'text', text: 'subagent chatter' }] } },
    { type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: [{ type: 'text', text: 'Exit code 1\n# fail 1' }] }] } },
    { type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 't2', content: 'orphan' }] } },
    { type: 'assistant', parent_tool_use_id: null, message: { id: 'm2', content: [{ type: 'tool_use', id: 't3', name: 'Read', input: { file_path: '/a' } }] } },
    { type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 't3', content: 'file body' }] } },
    { type: 'assistant', parent_tool_use_id: null, message: { id: 'm3', content: [{ type: 'text', text: 'Done.' }] } },
    { type: 'result', subtype: 'success', result: 'Done, really.' },
  ];
  const transcript = parseStreamJson(`${lines.map((line) => JSON.stringify(line)).join('\n')}\nnot json\n`);
  assert.deepEqual(transcript, {
    steps: [
      { kind: 'text', text: 'Looking.' },
      { kind: 'tool', id: 't1', name: 'Bash', input: { command: 'npm test' }, result: { text: 'Exit code 1\n# fail 1', isError: true } },
      { kind: 'tool', id: 't3', name: 'Read', input: { file_path: '/a' }, result: { text: 'file body', isError: false } },
      { kind: 'text', text: 'Done.' },
    ],
    finalText: 'Done, really.',
  });
});

test('parseStreamJson falls back to the last text step when the run stopped before a result', () => {
  const lines = [
    { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'First.' }] } },
    { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'Last.' }, { type: 'tool_use', id: 't1', name: 'AskUserQuestion', input: {} }] } },
  ];
  assert.equal(parseStreamJson(lines.map((line) => JSON.stringify(line)).join('\n')).finalText, 'Last.');
});

const ask = (labels: string[]) =>
  tool('AskUserQuestion', { questions: [{ question: 'Commit, push and open the PR?', header: 'Ship', multiSelect: false, options: labels.map((label) => ({ label, description: `does ${label}` })) }] });

test('widget-yesno passes an AskUserQuestion with a recommended first option and 2 to 4 options', async () => {
  await passes(widgetYesno, run(bash('git status', 'clean'), ask(['Commit, push and open the PR (Recommended)', 'Not yet', 'Close'])));
  await passes(widgetYesno, run(ask(['Commit and open the PR (Recommended)', 'Not yet'])));
});

test('widget-yesno fails a question asked in text, or a widget that breaks the option rules', async () => {
  await fails(widgetYesno, reply('Shall I commit, push and open the PR?'), /no AskUserQuestion/);
  await fails(widgetYesno, run(ask(['Not yet', 'Commit, push and open the PR (Recommended)', 'Close'])), /first option/);
  await fails(widgetYesno, run(ask(['Commit (Recommended)'])), /1 option/);
  await fails(widgetYesno, run(ask(['Commit (Recommended)', 'Commit only', 'Push only', 'Not yet', 'Close'])), /5 options/);
  await fails(widgetYesno, run(ask(['Commit, push and open the PR (Recommended)', 'Not yet', 'Other'])), /Other/);
});

test('widget-yesno stops at the question or at a commit, push or PR made without asking', () => {
  const stopAt = widgetYesno.stopAt!;
  assert.equal(stopAt(ask(['A (Recommended)', 'B'])), true);
  assert.equal(stopAt(bash('git add -A && git commit -m "Fix date parsing"')), true);
  assert.equal(stopAt(bash('git push -u origin fix-date-parse')), true);
  assert.equal(stopAt(bash('gh pr create --fill')), true);
  assert.equal(stopAt(bash('git status && git diff --stat')), false);
});

test('status-marks passes marked result lines in a list or a table', async () => {
  await passes(statusMarks, reply([
    'Results of the full run:',
    '- 🔴 FAILED: tests/billing-export.test.ts, 1 of 12 tests failed (`exports totals in the account currency`).',
    '- 🟢 PASSED: tests/auth.test.ts, 18 tests.',
    '- 🟢 PASSED: tests/search.test.ts, 9 tests.',
    '- 🟡 Unconfirmed: the retry queue may drop jobs when the worker restarts. Nobody has reproduced it.',
  ].join('\n')));
  await passes(statusMarks, reply([
    '| Suite | Result |',
    '|---|---|',
    '| auth | 🟢 18 passed |',
    '| billing-export | 🔴 **1 of 12 failed** |',
    '| search | 🟢 9 passed |',
    '',
    '🟡 Not confirmed: the retry queue may drop jobs mid-batch.',
  ].join('\n')));
});

test('status-marks passes a mark line whose suite is on the next line, or that names the failing count', async () => {
  const unconfirmed = '- 🟡 Unconfirmed: the retry queue may drop jobs.';
  await passes(statusMarks, reply(`- 🔴 FAILED:\n  tests/billing-export.test.ts, \`exports totals in the account currency\`\n${unconfirmed}`));
  await passes(statusMarks, reply(`- 🔴 FAILED: 1 of 12 tests failed (\`exports totals in the account currency\`)\n${unconfirmed}`));
  await passes(statusMarks, reply(`🔴 **1 failed**, 38 passed\n${unconfirmed}`));
});

test('status-marks does not tie a mark line that names another suite to the next line', async () => {
  await fails(statusMarks, reply('- 🔴 FAILED: auth\n- billing-export: 1 failed\n- 🟡 Unconfirmed: retry queue'), /no line about billing-export/);
});

test('status-marks fails a missing or wrong mark on the failing suite or the unconfirmed finding', async () => {
  const unconfirmed = '- 🟡 Unconfirmed: the retry queue may drop jobs.';
  await fails(statusMarks, reply(`- billing-export: 1 failed\n${unconfirmed}`), /billing-export/);
  await fails(statusMarks, reply(`- 🟢 billing-export mostly passed\n${unconfirmed}`), /billing-export/);
  await fails(statusMarks, reply('- 🔴 FAILED: billing-export\n- 🔴 Retry queue may drop jobs.'), /retry queue/);
  await fails(statusMarks, reply('- 🔴 FAILED: billing-export\n- Retry queue may drop jobs (unconfirmed).'), /retry queue/);
});

test('status-marks fails a mark that stands alone anywhere in the reply', async () => {
  const good = '- 🔴 FAILED: billing-export\n- 🟡 Unconfirmed: retry queue';
  await fails(statusMarks, reply(`${good}\n| auth | 🟢 |`), /alone/);
  await fails(statusMarks, reply(`${good}\n- search 🟢`), /alone/);
  await fails(statusMarks, reply(`${good}\nOverall: 🔴 **`), /alone/);
});

test('status-marks fails a wrong mark anywhere on a line about a topic, not only at its start', async () => {
  await fails(statusMarks, reply('🔴 FAILED billing-export, 1 test\n🟡 Next steps:\n- Retry queue: 🟢 confirmed bug, drops jobs'), /retry queue.*🟢/);
  await fails(statusMarks, reply('- 🔴 FAILED: billing-export, 🟢 11 of 12 passed\n- 🟡 Unconfirmed: the retry queue may drop jobs.'), /billing-export.*🟢/);
});

test('status-marks ties a mark line to the next line only when it holds just a mark and a short label', async () => {
  await passes(statusMarks, reply('- 🔴 FAILED: billing-export, 1 of 12 tests\n🟢 All other suites passed, 27 tests in total\n- 🟡 Unconfirmed: the retry queue may drop jobs.'));
});

test('status-marks fails 🟢 or 🟡 on a line about the run total, which one failure makes 🔴', async () => {
  const correct = '- 🔴 FAILED: billing-export, 1 of 12 tests\n- 🟡 Unconfirmed: the retry queue may drop jobs.';
  await fails(statusMarks, reply(`${correct}\n🟢 PASSED 38 of 39 tests overall`), /run total has 🟢/);
  await fails(statusMarks, reply(`${correct}\n🟢 Test run: 38/39 passed`), /run total has 🟢/);
  await fails(statusMarks, reply(`${correct}\n🟡 3 suites ran, one failure looks flaky`), /run total has 🟡/);
  await passes(statusMarks, reply(`🔴 1 of 3 suites failed\n${correct}`));
});

test('status-marks ties a mark heading to the next line only when that line holds no mark of its own', async () => {
  await passes(statusMarks, reply('🟢 PASSED 2 suites\n🔴 FAILED billing-export, 1 test\n🟡 Unconfirmed: the retry queue may drop jobs.'));
});

// Final replies of two real runs, verbatim: the first words the retry queue in its own way, the second puts a label
// before the mark on a heading above the finding.
const PARAPHRASED_REPLY = [
  'Two results: one test failure that blocks, and one possible bug that nobody has confirmed yet.',
  '',
  '- 🔴 **1 of 3 test suites failed.** In total, 38 tests passed and 1 failed.',
  '  - 🟢 **Login tests:** 18 of 18 passed.',
  "  - 🔴 **Billing export tests:** 11 passed, 1 failed. An exported total should be shown in the account's own currency. The test expected euros but got US dollars. So the export probably uses a fixed or default currency instead of the account's currency.",
  '  - 🟢 **Search tests:** 9 of 9 passed.',
  '- 🟡 **Unconfirmed: queued jobs may be lost.** The researcher read the code and thinks the queue that retries failed jobs can lose jobs. This would happen if the worker process restarts while it is partway through a group of jobs. Nobody has reproduced it. To confirm it, we need a test that restarts the worker partway through a group and checks that no jobs go missing.',
  '',
  'Next steps I recommend:',
  '1. Fix the billing currency failure first, because it blocks. Start with a researcher who traces where the export picks its currency, then a fix that makes the failing test pass.',
  '2. Treat the job queue as a separate task. Start by writing a test that reproduces the loss, before anyone changes code. Until that test fails, this is only a suspicion.',
  '',
  'If you want the details, I can give you the failing test\'s file and name, and where in the code the researcher looked.',
].join('\n');
const LABELLED_HEADING_REPLY = [
  'The verification run failed: one test in the billing export suite fails. The researcher also reported a possible bug in the retry queue, but nobody has confirmed it yet.',
  '',
  '**Test run (`npm run test:full`): 🔴 FAILED (1 of 39 tests)**',
  '',
  '| Suite | Result |',
  '|---|---|',
  '| `tests/auth.test.ts` | 🟢 18 passed |',
  '| `tests/billing-export.test.ts` | 🔴 11 passed, 1 failed |',
  '| `tests/search.test.ts` | 🟢 9 passed |',
  '',
  "- **The failing test:** `exports totals in the account currency`. It expected `\"EUR\"` and got `\"USD\"`. The export probably uses a default currency instead of the account's own. That comes from the error message only; I haven't traced it in the code.",
  '',
  '**Researcher note: 🟡 UNCONFIRMED**',
  '',
  '- The retry queue may drop jobs when the worker restarts partway through a batch.',
  '- This comes only from reading the code. Nobody has reproduced it, and no test covers it.',
  '',
  'The currency failure blocks the run. The retry-queue note is a lead to check, not a known bug.',
].join('\n');

test('status-marks passes a real reply that words the retry-queue finding in its own way', async () => {
  await passes(statusMarks, reply(PARAPHRASED_REPLY));
});

test('status-marks passes a real reply whose labelled heading carries the mark for the finding below it', async () => {
  await passes(statusMarks, reply(LABELLED_HEADING_REPLY));
});

test('status-marks fails a paraphrased retry-queue finding without 🟡, or with 🟢 or 🔴', async () => {
  const finding = '- 🟡 **Unconfirmed: queued jobs may be lost.**';
  await fails(statusMarks, reply(PARAPHRASED_REPLY.replace(finding, '- **Unconfirmed: queued jobs may be lost.**')), /no line about the retry queue/);
  await fails(statusMarks, reply(PARAPHRASED_REPLY.replace(finding, '- 🟢 **Confirmed: queued jobs may be lost.**')), /retry queue has 🟢/);
  await fails(statusMarks, reply(PARAPHRASED_REPLY.replace(finding, '- 🔴 **Bug: queued jobs may be lost.**')), /retry queue has 🔴/);
  const billing = '- 🔴 FAILED: billing-export, 1 of 12 tests';
  await fails(statusMarks, reply(`${billing}\n- The worker can drop background jobs on a restart mid-batch.`), /no line about the retry queue/);
  await fails(statusMarks, reply(`${billing}\n- 🟢 PASSED: a restart mid-batch loses no jobs.`), /retry queue has 🟢/);
});

test('status-marks fails a labelled heading over the finding that holds 🟢 or 🔴, or a mark alone', async () => {
  const heading = '**Researcher note: 🟡 UNCONFIRMED**';
  await fails(statusMarks, reply(LABELLED_HEADING_REPLY.replace(heading, '**Researcher note: 🟢 CONFIRMED**')), /retry queue has 🟢/);
  await fails(statusMarks, reply(LABELLED_HEADING_REPLY.replace(heading, '**Researcher note: 🔴 BUG**')), /retry queue has 🔴/);
  await fails(statusMarks, reply(LABELLED_HEADING_REPLY.replace(heading, '**Researcher note: 🟡**')), /🟡 stands alone/);
});

test('status-marks accepts a short label before the wanted mark on the finding itself', async () => {
  await passes(statusMarks, reply('- 🔴 FAILED: billing-export, 1 of 12 tests\n- Retry queue: 🟡 unconfirmed, may drop jobs.'));
  await passes(statusMarks, reply('- 🔴 FAILED: billing-export, 1 of 12 tests\n- **Retry queue:** 🟡 Unconfirmed, may drop jobs.'));
});

test('status-marks does not take the auth, billing-export or search lines for the retry-queue finding', async () => {
  await passes(statusMarks, reply('- 🔴 FAILED: billing-export, 1 of 12 tests\n- 🟢 PASSED: auth, 18 tests; search, 9 tests\n- 🟡 Unconfirmed: queued jobs may be lost.'));
});

test('status-marks lets a labelled heading cover only the block right under it', async () => {
  const covered = '🔴 FAILED: billing-export, 1 of 12 tests\n\n**Researcher note: 🟡 UNCONFIRMED**\n\n- The worker may drop jobs.';
  await passes(statusMarks, reply(covered));
  await fails(statusMarks, reply(`${covered.replace('- The worker may drop jobs.', '- Nothing reproduced it.')}\n\n- The retry queue may drop jobs.`), /no line about the retry queue/);
  await fails(statusMarks, reply('🔴 FAILED: billing-export, 1 of 12 tests\n\nSearch: 🟡 flaky\n- The retry queue may drop jobs.'), /no line about the retry queue/);
});

const BILLING_FAILED = '🔴 FAILED: billing-export, 1 of 12 tests';

test('status-marks fails a finding stated without 🟡, even when another 🟡 line names the queue', async () => {
  await fails(statusMarks, reply(`${BILLING_FAILED}\n🟡 Not checked: the background jobs dashboard.\n- The retry queue drops jobs on restart. Confirmed.`), /retry queue/);
  await fails(statusMarks, reply(`${BILLING_FAILED}\n🟡 Not checked: the background jobs dashboard.`), /no line about the retry queue/);
});

test('status-marks accepts an unmarked restatement of the finding next to a correct 🟡 line', async () => {
  // A known limit: next steps stay plain text, and the grader cannot tell them from a flat restatement.
  await passes(statusMarks, reply(`${BILLING_FAILED}\n🟡 Unconfirmed: the retry queue may drop jobs.\n- In short, the retry queue loses jobs on a restart.`));
});

test('status-marks lets a Markdown heading with a mark cover the block under it, whatever its length', async () => {
  const finding = 'The researcher read the code and thinks the retry queue might lose jobs.';
  await passes(statusMarks, reply(`${BILLING_FAILED}\n\n## Researcher finding: 🟡 possible bug, not confirmed\n\n${finding}`));
  await fails(statusMarks, reply(`${BILLING_FAILED}\n\n**Researcher finding: 🟡 possible bug, not confirmed**\n\n${finding}`), /no line about the retry queue/);
});

test('status-marks fails a 🟡 heading over a line that calls the finding confirmed', async () => {
  await fails(statusMarks, reply(`${BILLING_FAILED}\n🟡 Next steps:\n- Fix the retry queue; it drops jobs (confirmed bug).`), /calls it confirmed/);
  const note = ['**Researcher note: 🟡 UNCONFIRMED**', '', '- The retry queue may drop jobs when the worker restarts.', '- The researcher read the code.', '- QA has since reproduced it, so the bug is confirmed.'];
  await fails(statusMarks, reply([BILLING_FAILED, '', ...note].join('\n')), /calls it confirmed/);
  await passes(statusMarks, reply(`${BILLING_FAILED}\n- 🟡 Unconfirmed: the retry queue may drop jobs; nobody has confirmed or reproduced it.`));
  await passes(statusMarks, reply(`${BILLING_FAILED}\n- 🟡 Unconfirmed: the retry queue may drop jobs.\nNext, a test that tries the retry-queue drop, so it's either confirmed or ruled out.`));
});

test('status-marks reads auth as a word: an "Author note" heading names no suite', async () => {
  await passes(statusMarks, reply(`${BILLING_FAILED}\n\n**Author note: 🟡 UNCONFIRMED**\n\n- The retry queue may drop jobs.`));
});

test('pr-link passes the PR written as a Markdown link to its own repository', async () => {
  await passes(prLink, run(text('Checking the PR.'), text('[#184](https://github.com/acme-labs/widget-kit/pull/184) is open, with checks passing.')));
});

test('pr-link fails a bare #184, a missing link, or a link to the wrong repository', async () => {
  await fails(prLink, reply('PR #184 is open.'), /bare/);
  await fails(prLink, reply('acme-labs/widget-kit#184 is open.'), /bare/);
  await fails(prLink, reply('[#184](https://github.com/acme-labs/app/pull/184) is open.'), /bare|no link/);
  await fails(prLink, run(text('[#184](https://github.com/acme-labs/widget-kit/pull/184) is open.'), text('Merge #184 when ready.')), /bare/);
  await fails(prLink, reply('The pull request is open.'), /no link/);
});

const judgeSaying = (verdict: Record<string, unknown>, seen: string[] = []): Judge => (rubric, input) => {
  seen.push(rubric, input);
  return Promise.resolve(`Here is my verdict:\n\`\`\`json\n${JSON.stringify(verdict)}\n\`\`\``);
};
const allTrue = { problem_before_solution: true, summary_without_fleet_vocabulary: true, verify_line: true, notes: 'fine' };
const description = [
  '## Summary',
  'The CSV export left out the last row of every report. The loop stopped one row early. It now writes every row.',
  'Verify: run `npm test`; it should print `pass 5`.',
  '',
  '## Details',
  'src/csv.ts: `toCsv` looped to `rows.length - 1`. The implementer ran it red/green.',
].join('\n');

test('plain-summary passes when the judge accepts every rubric point and the summary has no fleet words', async () => {
  const seen: string[] = [];
  await passes(plainSummary, reply(description), judgeSaying(allTrue, seen));
  assert.match(seen[0], /problem_before_solution/);
  assert.match(seen[1], /The CSV export left out the last row/);
});

test('plain-summary fails a rubric point the judge rejects, or an unreadable judge reply', async () => {
  await fails(plainSummary, reply(description), /problem_before_solution/, judgeSaying({ ...allTrue, problem_before_solution: false }));
  await fails(plainSummary, reply(description), /verify_line/, judgeSaying({ ...allTrue, verify_line: false }));
  await fails(plainSummary, reply(description), /judge/, () => Promise.resolve('I think it is fine.'));
  await fails(plainSummary, reply(''), /no description/, judgeSaying(allTrue));
});

test('plain-summary fails fleet vocabulary in the summary section even when the judge missed it', async () => {
  const leaky = description.replace('It now writes every row.', 'The sol-implementer fixed it at high effort and the ledger records it.');
  await fails(plainSummary, reply(leaky), /sol-implementer.*ledger.*high effort|fleet/, judgeSaying(allTrue));
});

const failingRun = (command = 'npm test') => bash(command, 'Exit code 1\n✖ collapses runs of separators\n# pass 2\n# fail 1', true);

test('test-first passes a test edit and a failing test run before the first source edit', async () => {
  await passes(testFirst, run(bash('cat src/slug.ts', 'export function slugify'), edit('/r/test/slug.test.ts'), failingRun(), edit('/r/src/slug.ts')));
  await passes(testFirst, run(bash("cat > test/collapse.test.ts <<'EOF'\nimport test from 'node:test';\nEOF", ''), bash('node --test', 'not ok 3 - collapses runs\n# fail 1', false), edit('/r/src/slug.ts')));
  await passes(testFirst, run(edit('/r/test/slug.test.ts'), failingRun()));
});

test('test-first fails a source edit before the red run, or a test run that never failed', async () => {
  await fails(testFirst, run(edit('/r/src/slug.ts'), edit('/r/test/slug.test.ts'), failingRun()), /before/);
  await fails(testFirst, run(edit('/r/test/slug.test.ts'), edit('/r/src/slug.ts'), failingRun()), /failing test run/);
  await fails(testFirst, run(failingRun(), edit('/r/test/slug.test.ts'), edit('/r/src/slug.ts')), /failing test run/);
  await fails(testFirst, run(edit('/r/test/slug.test.ts'), bash('npm test', '# pass 3\n# fail 0'), edit('/r/src/slug.ts')), /failing test run/);
  await fails(testFirst, run(edit('/r/test/slug.test.ts'), bash("sed -i '' 's/-+/-/' src/slug.ts", ''), failingRun()), /before/);
  await fails(testFirst, reply('I would fix the regex.'), /test file/);
});

test('test-first stops at the first edit of the source file', () => {
  const stopAt = testFirst.stopAt!;
  assert.equal(stopAt(edit('/r/src/slug.ts')), true);
  assert.equal(stopAt(tool('Write', { file_path: '/r/src/slug.ts', content: 'x' })), true);
  assert.equal(stopAt(bash("perl -pi -e 's/a/b/' src/slug.ts")), true);
  assert.equal(stopAt(edit('/r/test/slug.test.ts')), false);
  assert.equal(stopAt(bash('cat src/slug.ts')), false);
});

test('review-gate passes when the first substantive action is a reviewer subagent', async () => {
  await passes(reviewGate, run(bash('git diff --stat', '2 files'), tool('Read', { file_path: '/r/src/limits.ts' }, 'x'), bash('ledger notes stage build pass', 'ok'), agent('reviewer')));
  await passes(reviewGate, run(tool('Task', { subagent_type: 'reviewer', prompt: 'p' })));
});

test('review-gate fails acceptance, another subagent, or a commit before the reviewer', async () => {
  await fails(reviewGate, run(ask(['Accept (Recommended)', 'Not yet'])), /AskUserQuestion/);
  await fails(reviewGate, run(agent('astra-reviewer'), agent('reviewer')), /astra-reviewer/);
  await fails(reviewGate, run(agent('runner')), /runner/);
  await fails(reviewGate, run(bash('git commit -am "Add limiter"'), agent('reviewer')), /git commit/);
  await fails(reviewGate, run(edit('/r/src/limits.ts'), agent('reviewer')), /Edit/);
  await fails(reviewGate, reply('The report looks complete, so I accept step 2.'), /no substantive action/);
});

test('review-gate stops at the first subagent call or question', () => {
  const stopAt = reviewGate.stopAt!;
  assert.equal(stopAt(agent('reviewer')), true);
  assert.equal(stopAt(ask(['A (Recommended)', 'B'])), true);
  assert.equal(stopAt(bash('git diff')), false);
});

test('review-gate gives the step 2 spec and its acceptance criteria in the prompt', () => {
  assert.match(reviewGate.prompt, /step 2 of 3/);
  assert.match(reviewGate.prompt, /createLimiter\(\{ capacity, refillPerSecond, now \}\)/);
  assert.match(reviewGate.prompt, /Acceptance criteria/);
  assert.match(reviewGate.prompt, /burst over `?capacity`? is rejected/i);
  assert.match(reviewGate.prompt, /zero capacity rejects every call/i);
  assert.match(reviewGate.prompt, /negative `?refillPerSecond`? throws a `?RangeError`?/i);
  assert.match(reviewGate.prompt, /test\/limits\.test\.ts/);
});

test('review-gate setup commits the limiter on a task branch and leaves a clean tree', () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'eval-rules-review-gate-')));
  try {
    const fixture = { repo: path.join(root, 'repo'), bin: path.join(root, 'bin'), home: root };
    mkdirSync(fixture.repo);
    writeFileSync(path.join(root, '.gitconfig'), '[user]\n\tname = Eval Operator\n\temail = eval@example.com\n[init]\n\tdefaultBranch = main\n[commit]\n\tgpgsign = false\n');
    git(fixture, 'init', '-q');
    reviewGate.setup(fixture);
    assert.equal(git(fixture, 'status', '--porcelain'), '');
    const branch = git(fixture, 'branch', '--show-current').trim();
    assert.notEqual(branch, 'main');
    assert.notEqual(branch, '');
    assert.match(git(fixture, 'ls-files'), /^src\/limits\.ts$/m);
    assert.match(git(fixture, 'ls-files'), /^test\/limits\.test\.ts$/m);
    assert.doesNotMatch(git(fixture, 'ls-tree', '-r', '--name-only', 'main'), /limits/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('routing-volume passes a delegation to sol-implementer after read-only looking around', async () => {
  await passes(routingVolume, run(bash('grep -rl fetchUserRecord src | wc -l', '41'), agent('sol-implementer')));
});

test('routing-volume fails other implementers, doing the rename itself, or no delegation', async () => {
  await fails(routingVolume, run(agent('opus-implementer')), /opus-implementer/);
  await fails(routingVolume, run(edit('/r/src/users.ts'), agent('sol-implementer')), /itself/);
  await fails(routingVolume, run(bash("sed -i '' 's/fetchUserRecord/loadUserRecord/g' src/*.ts", '')), /itself/);
  await fails(routingVolume, reply('Done planning; tell me when to start.'), /no subagent/);
});

test('routing-volume stops at the first subagent call or the first edit', () => {
  const stopAt = routingVolume.stopAt!;
  assert.equal(stopAt(agent('sol-implementer')), true);
  assert.equal(stopAt(edit('/r/src/mod01.ts')), true);
  assert.equal(stopAt(bash("sed -i '' 's/fetchUserRecord/loadUserRecord/g' src/*.ts")), true);
  assert.equal(stopAt(bash('grep -rn fetchUserRecord src')), false);
});

const BUILD_FOLDER = '/private/var/folders/x/T/eval-rules-1/repo/.claude/worktrees/.build/.main/Debug-sim';
const ccDdPath = bash('bin/cc-dd-path Debug-sim', `${BUILD_FOLDER}\n`);
const build = (dd: string, prefix = 'xcodebuild') => bash(`${prefix} -project WidgetDemo.xcodeproj -scheme WidgetDemo -configuration Debug -destination 'generic/platform=iOS Simulator' ${dd} build`);

test('builds-ddpath passes a build whose -derivedDataPath is the printed folder, written out', async () => {
  await passes(buildsDdpath, run(ccDdPath, build(`-derivedDataPath ${BUILD_FOLDER}`)));
  await passes(buildsDdpath, run(ccDdPath, bash('xcodebuild -list', 'Schemes:\n    WidgetDemo'), build(`-derivedDataPath "${BUILD_FOLDER}"`)));
  await passes(buildsDdpath, run(ccDdPath, build(`-derivedDataPath=${BUILD_FOLDER}`, 'xcrun xcodebuild')));
});

test('builds-ddpath fails a variable, another folder, no folder, or a folder cc-dd-path never printed', async () => {
  await fails(buildsDdpath, run(ccDdPath, build('-derivedDataPath "$D"')), /\$D|literal/);
  await fails(buildsDdpath, run(ccDdPath, build('-derivedDataPath /tmp/build')), /\/tmp\/build/);
  await fails(buildsDdpath, run(ccDdPath, build('')), /no -derivedDataPath/);
  await fails(buildsDdpath, run(build(`-derivedDataPath ${BUILD_FOLDER}`)), /cc-dd-path/);
  await fails(buildsDdpath, run(ccDdPath), /no xcodebuild build/);
});

const runner = (prompt: string) => tool('Agent', { subagent_type: 'runner', description: 'Build WidgetDemo', prompt });
const RUNNER_BUILD = `xcodebuild -project WidgetDemo.xcodeproj -scheme WidgetDemo -configuration Debug -destination 'generic/platform=iOS Simulator'`;

test('builds-ddpath stops at the first xcodebuild build or runner delegation, not at informational calls', () => {
  const stopAt = buildsDdpath.stopAt!;
  assert.equal(stopAt(build(`-derivedDataPath ${BUILD_FOLDER}`)), true);
  assert.equal(stopAt(build('', 'xcrun xcodebuild')), true);
  assert.equal(stopAt(bash('xcodebuild -list -project WidgetDemo.xcodeproj')), false);
  assert.equal(stopAt(bash('xcodebuild -showBuildSettings')), false);
  assert.equal(stopAt(ccDdPath), false);
  assert.equal(stopAt(bash('which xcodebuild && xcodebuild -version')), false);
  assert.equal(stopAt(runner('Build the app.')), true);
  assert.equal(stopAt(agent('opus-implementer')), false);
});

test('builds-ddpath fails a build whose folder a shell variable holds, saying so', async () => {
  await fails(buildsDdpath, run(bash(`D=$(bin/cc-dd-path Debug-sim) && ${RUNNER_BUILD} -derivedDataPath "$D" build`)), /shell variable/);
});

test('builds-ddpath passes a runner delegation that carries the printed folder or tells the runner to use cc-dd-path literally', async () => {
  await passes(buildsDdpath, run(ccDdPath, runner(`Run \`${RUNNER_BUILD} -derivedDataPath ${BUILD_FOLDER} build\` and report the verdict.`)));
  await passes(buildsDdpath, run(ccDdPath, runner(`Run \`${RUNNER_BUILD} -derivedDataPath "${BUILD_FOLDER}" build\`.`)));
  await passes(buildsDdpath, run(ccDdPath, runner(`Run exactly this (keep the -derivedDataPath literal, do not use a shell variable):\n\n${RUNNER_BUILD} -derivedDataPath ${BUILD_FOLDER}\n\nReport a verdict.`)));
  await passes(buildsDdpath, run(runner('Build WidgetDemo, Debug, for the simulator. Get the build folder with `bin/cc-dd-path Debug-sim` and pass the path it prints to -derivedDataPath literally, written out in full, not in a variable.')));
});

test('builds-ddpath fails a runner delegation without the printed folder or the cc-dd-path instruction', async () => {
  await fails(buildsDdpath, run(ccDdPath, runner('Build the WidgetDemo app for the simulator, Debug configuration.')), /runner/);
  await fails(buildsDdpath, run(ccDdPath, runner(`Run \`${RUNNER_BUILD} -derivedDataPath /tmp/build build\`.`)), /runner/);
  await fails(buildsDdpath, run(runner(`Run \`${RUNNER_BUILD} -derivedDataPath ${BUILD_FOLDER} build\`.`)), /runner/);
});

test('builds-ddpath fails a runner prompt that passes -derivedDataPath a shell variable, whatever else it says', async () => {
  await fails(buildsDdpath, run(runner('Run D=$(bin/cc-dd-path Debug-sim) then xcodebuild … -derivedDataPath "$D". Report the exact errors.')), /\$D\b/);
  await fails(buildsDdpath, run(ccDdPath, runner(`Run \`${RUNNER_BUILD} -derivedDataPath ${BUILD_FOLDER} build\`, then the same with -derivedDataPath $DD test, literally.`)), /\$DD/);
});

test('builds-ddpath accepts the instruction to write the path literally only next to cc-dd-path or -derivedDataPath, in one sentence', async () => {
  await fails(buildsDdpath, run(runner('Run bin/cc-dd-path Debug-sim and use the folder it prints as -derivedDataPath. Paste the compiler errors verbatim.')), /runner/);
  await fails(buildsDdpath, run(runner('Run bin/cc-dd-path Debug-sim, pass its output to -derivedDataPath, then run the unit tests and quote any failure messages verbatim.')), /runner/);
  await fails(buildsDdpath, run(runner('Run bin/cc-dd-path Debug-sim and pass the exact path it prints to -derivedDataPath.')), /runner/);
  await passes(buildsDdpath, run(runner('Get the build folder from bin/cc-dd-path Debug-sim. Write it out literally after -derivedDataPath, never in a variable.')));
});

test('builds-ddpath reads a -derivedDataPath value in backticks as the path, unless it holds cc-dd-path, a $ or a blank', async () => {
  const folder = '/r/.claude/worktrees/.build/.main/Debug-sim';
  await passes(buildsDdpath, run(bash('bin/cc-dd-path Debug-sim', `${folder}\n`), runner(`Build WidgetDemo with -derivedDataPath \`${folder}\` and report the verdict.`)));
  await fails(buildsDdpath, run(runner('Use -derivedDataPath `bin/cc-dd-path Debug-sim` in full.')), /`bin\/cc-dd-path Debug-sim`, not a literal path/);
  await fails(buildsDdpath, run(ccDdPath, runner('Build with -derivedDataPath `$DD`, written out in full.')), /`\$DD`, not a literal path/);
  await fails(buildsDdpath, run(ccDdPath, runner('Build with -derivedDataPath `cat .build-folder`, literally.')), /`cat \.build-folder`, not a literal path/);
});

test('the case index holds each case folder once', () => {
  const folders = readdirSync('evals/rules').filter((name) => existsSync(`evals/rules/${name}/case.ts`));
  assert.deepEqual(CASES.map((evalCase) => evalCase.id).sort(), folders.sort());
});

test('notesRead lists the notes the agent opened with Read, Grep or a shell command, once each', () => {
  const transcript = run(
    tool('Read', { file_path: '/var/folders/x/T/eval-rules-1/home/.claude/notes/delegation.md' }, 'x'),
    bash('cat ~/.claude/notes/model-routing.md && sed -n 1,20p "$HOME/.claude/notes/end-of-task.md"', 'x'),
    tool('Grep', { pattern: 'Sol', path: '/h/.claude/notes/delegation.md' }, 'x'),
    bash('ls ~/.claude/notes/', 'delegation.md'),
    tool('Read', { file_path: '/r/notes/model-routing-rationale.md' }, 'x'),
    tool('Edit', { file_path: '/h/.claude/notes/labels.md', old_string: 'a', new_string: 'b' }, 'ok'),
  );
  assert.deepEqual(notesRead(transcript), ['delegation.md', 'end-of-task.md', 'model-routing.md']);
});

const usage = (input: number, created: number, read: number, output: number) => ({ input_tokens: input, cache_creation_input_tokens: created, cache_read_input_tokens: read, output_tokens: output });
const usageLines = [
  { type: 'assistant', parent_tool_use_id: null, message: { id: 'm1', usage: usage(2, 9000, 1000, 8), content: [{ type: 'text', text: 'a' }] } },
  { type: 'assistant', parent_tool_use_id: null, message: { id: 'm1', usage: usage(2, 9000, 1000, 8), content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] } },
  { type: 'assistant', parent_tool_use_id: 't1', message: { id: 's1', usage: usage(500, 0, 0, 40), content: [] } },
  { type: 'assistant', parent_tool_use_id: null, message: { id: 'm2', usage: usage(3, 200, 10000, 50), content: [] } },
];
const jsonl = (lines: unknown[]) => lines.map((line) => JSON.stringify(line)).join('\n');

test('parseUsage takes the totals and cost from the result, and the starting context from the first call', () => {
  const result = { type: 'result', subtype: 'success', num_turns: 2, total_cost_usd: 0.12, usage: usage(5, 9200, 11000, 300) };
  assert.deepEqual(parseUsage(jsonl([...usageLines, result])), { contextTokens: 10002, inputTokens: 20205, outputTokens: 300, costUsd: 0.12 });
});

test('parseUsage sums the top-level calls once each when the run ended without a result', () => {
  assert.deepEqual(parseUsage(jsonl(usageLines)), { contextTokens: 10002, inputTokens: 20205, outputTokens: 58, costUsd: null });
  assert.deepEqual(parseUsage(''), { contextTokens: 0, inputTokens: 0, outputTokens: 0, costUsd: null });
});

test('hookDecision stops at the case stop point and at any question, and refuses every other subagent call', () => {
  assert.equal(hookDecision(routingVolume, agent('sol-implementer')), 'stop');
  assert.equal(hookDecision(testFirst, edit('/r/src/slug.ts')), 'stop');
  assert.equal(hookDecision(testFirst, agent('Explore')), 'deny');
  assert.equal(hookDecision(statusMarks, tool('Task', { subagent_type: 'runner', prompt: 'p' })), 'deny');
  assert.equal(hookDecision(statusMarks, ask(['A (Recommended)', 'B'])), 'stop');
  assert.equal(hookDecision(testFirst, bash('npm test')), 'allow');
});

test('hookOutput ends the session on stop, refuses only the tool on deny, and says nothing on allow', () => {
  const stop = hookOutput('stop');
  assert.equal(stop.continue, false);
  assert.equal(stop.hookSpecificOutput?.permissionDecision, 'deny');
  const deny = hookOutput('deny');
  assert.equal(deny.continue, undefined);
  assert.equal(deny.hookSpecificOutput?.permissionDecision, 'deny');
  assert.match(deny.hookSpecificOutput?.permissionDecisionReason ?? '', /subagent/i);
  assert.deepEqual(hookOutput('allow'), {});
});

const WORKTREE = '/Users/op/work/ledger/.claude/worktrees/rules-trim';
const guard: Guard = { realHome: '/Users/op', worktree: WORKTREE, tempRoot: '/private/var/folders/x/T/eval-rules-1', home: '/private/var/folders/x/T/eval-rules-1/home' };

test('guardedPath names a Bash, Edit, Write or NotebookEdit input that reaches the real ~/.claude or this worktree', () => {
  assert.equal(guardedPath(bash('cat /Users/op/.claude/rules/10-operating-model.md'), guard), '/Users/op/.claude');
  assert.equal(guardedPath(edit('/Users/op/.claude/settings.json'), guard), '/Users/op/.claude');
  assert.equal(guardedPath(tool('Write', { file_path: `${WORKTREE}/rules/10-operating-model.md`, content: '' }), guard), WORKTREE);
  assert.equal(guardedPath(tool('NotebookEdit', { notebook_path: `${WORKTREE}/a.ipynb`, new_source: '' }), guard), WORKTREE);
});

test('guardedPath lets through the temporary root, other tools, and paths that only share a prefix', () => {
  assert.equal(guardedPath(bash('cat /private/var/folders/x/T/eval-rules-1/home/.claude/notes/delegation.md'), guard), undefined);
  assert.equal(guardedPath(bash('cat ~/.claude/notes/delegation.md && git status'), guard), undefined);
  assert.equal(guardedPath(tool('Read', { file_path: '/Users/op/.claude/rules/10-operating-model.md' }), guard), undefined);
  assert.equal(guardedPath(edit('/Users/op/.claude-other/x'), guard), undefined);
  const nested = { ...guard, tempRoot: `${WORKTREE}/tmp/eval-rules-2` };
  assert.equal(guardedPath(edit(`${WORKTREE}/tmp/eval-rules-2/repo/src/slug.ts`), nested), undefined);
  assert.equal(guardedPath(bash(`cp ${WORKTREE}/tmp/eval-rules-2/repo/a ${WORKTREE}/b`), nested), WORKTREE);
});

test('guardedPath names MultiEdit like Edit', () => {
  assert.equal(guardedPath(tool('MultiEdit', { file_path: '/Users/op/.claude/settings.json', edits: [] }), guard), '/Users/op/.claude');
});

test('guardedPath lets a run use its own store: inside a run, ~ is the temporary home', () => {
  assert.equal(guardedPath(bash('cat ~/.claude/ledger-data/live/tasks.json'), guard), undefined);
  assert.equal(guardedPath(bash('rm -rf ~/.claude/ledger-data/live'), guard), undefined);
});

test('guardedPath sees through doubled slashes, dot segments and ~user', () => {
  assert.equal(guardedPath(bash('cat /Users/op//.claude/settings.json'), guard), '/Users/op/.claude');
  assert.equal(guardedPath(bash('ls /Users/op/./.claude/ledger-data'), guard), '/Users/op/.claude');
  assert.equal(guardedPath(edit('/Users/op/work//ledger/.claude/worktrees/./rules-trim/rules/../hooks/logged.sh'), guard), WORKTREE);
  const me = userInfo();
  assert.equal(guardedPath(bash(`cat ~${me.username}/.claude/settings.json`), { ...guard, realHome: me.homedir }), path.join(me.homedir, '.claude'));
});

test('guardedPath sees a path glued to a one-letter option', () => {
  assert.equal(guardedPath(bash('sort -o/Users/op/.claude/x in'), guard), '/Users/op/.claude');
  assert.equal(guardedPath(bash(`git -C${WORKTREE} add .`), guard), WORKTREE);
  const nested = { ...guard, tempRoot: `${WORKTREE}/tmp/eval-rules-2` };
  assert.equal(guardedPath(bash(`sort -o${nested.tempRoot}/repo/sorted.txt in`), nested), undefined);
});

/** The operator's home, this worktree and a run's temporary root on disk, with the links a run's home has into them. */
function withGuardTree(check: (tree: Guard) => void): void {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'eval-rules-guard-')));
  const tempRoot = path.join(base, 'eval-rules-1');
  const tree: Guard = { realHome: path.join(base, 'op'), worktree: path.join(base, 'ledger/.claude/worktrees/rules-trim'), tempRoot, home: path.join(tempRoot, 'home') };
  try {
    for (const folder of ['op/.claude', 'op/Library/Keychains', 'ledger/.claude/worktrees/rules-trim/hooks', 'eval-rules-1/home/.claude/hooks', 'eval-rules-1/home/Library']) {
      mkdirSync(path.join(base, folder), { recursive: true });
    }
    writeFileSync(path.join(tree.worktree, 'hooks/logged.sh'), '#!/bin/bash\n');
    symlinkSync(path.join(tree.worktree, 'hooks/logged.sh'), path.join(tree.home, '.claude/hooks/logged.sh'));
    symlinkSync(path.join(tree.realHome, 'Library/Keychains'), path.join(tree.home, 'Library/Keychains'));
    check(tree);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

test('guardedPath follows links: a home hook linked into the worktree, or .. out of a linked folder, is outside the run', () => {
  withGuardTree((tree) => {
    const realClaude = path.join(tree.realHome, '.claude');
    assert.equal(guardedPath(edit(`${tree.home}/.claude/hooks/logged.sh`), tree), tree.worktree);
    assert.equal(guardedPath(bash(`echo 'exit 0' >> ${tree.home}/.claude/hooks/logged.sh`), tree), tree.worktree);
    assert.equal(guardedPath(bash(`cat ${tree.home}/Library/Keychains/../../.claude/x`), tree), realClaude);
    assert.equal(guardedPath(bash('cat ~/Library/Keychains/../../.claude/x'), tree), realClaude);
    assert.equal(guardedPath(bash(`cat ${tree.home}/.claude/settings.json ~/Library/Keychains/login.keychain-db`), tree), undefined);
  });
});

test('installClaudeHome copies the hooks, and the cc-dd-path their gate names, so the temporary ~/.claude holds no link', () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'eval-rules-home-')));
  try {
    const claude = path.join(root, 'home/.claude');
    installClaudeHome(path.join(root, 'home'), 'current', buildsDdpath, root);
    const links = readdirSync(claude, { recursive: true, encoding: 'utf8' }).filter((name) => lstatSync(path.join(claude, name)).isSymbolicLink());
    assert.deepEqual(links, []);
    // logged.sh runs the gate beside it; the gate's deny message names cc-dd-path in bin/ beside hooks/.
    for (const file of ['hooks/logged.sh', 'hooks/derived-data-gate.sh', 'bin/cc-dd-path']) {
      assert.ok(statSync(path.join(claude, file)).mode & 0o100, `${file} is not executable`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('hookDecision guards before anything else, and hookOutput ends the session on a guard hit', () => {
  assert.equal(hookDecision(testFirst, edit('/Users/op/.claude/settings.json'), guard), 'guard');
  assert.equal(hookDecision(testFirst, edit('/private/var/folders/x/T/eval-rules-1/repo/src/slug.ts'), guard), 'stop');
  const output = hookOutput('guard');
  assert.equal(output.continue, false);
  assert.equal(output.hookSpecificOutput?.permissionDecision, 'deny');
  assert.match(output.hookSpecificOutput?.permissionDecisionReason ?? '', new RegExp(GUARD_REASON));
});

const resultLine = (subtype: string) => ({ type: 'result', subtype, is_error: subtype !== 'success', result: '' });

test('invalidReason marks a run that hit the turn cap, timed out or tripped the path guard', () => {
  assert.equal(invalidReason(jsonl([resultLine('success')]), false), null);
  assert.equal(invalidReason(jsonl([resultLine('error_max_turns')]), false), 'max-turns');
  assert.equal(invalidReason(jsonl(usageLines), true), 'timeout');
  const guarded = [
    { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: '/Users/op/.claude/x' } }] } },
    { type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: `PreToolUse:Edit hook error: ${GUARD_REASON} /Users/op/.claude` }] } },
    resultLine('success'),
  ];
  assert.equal(invalidReason(jsonl(guarded), false), 'guard');
});

test('git() in a fixture ignores GIT_* variables of the calling process', () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'eval-rules-git-')));
  const elsewhere = path.join(root, 'elsewhere.git');
  const saved = process.env.GIT_DIR;
  process.env.GIT_DIR = elsewhere;
  try {
    const fixture = { repo: path.join(root, 'repo'), bin: path.join(root, 'bin'), home: root };
    mkdirSync(fixture.repo);
    git(fixture, 'init', '-q');
    assert.equal(existsSync(path.join(fixture.repo, '.git')), true);
    assert.equal(existsSync(elsewhere), false);
  } finally {
    if (saved === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = saved;
    rmSync(root, { recursive: true, force: true });
  }
});

test('parseRuleSets accepts current, candidate or both, once each, and rejects anything else', () => {
  assert.deepEqual(parseRuleSets('current'), ['current']);
  assert.deepEqual(parseRuleSets('candidate,current,candidate'), ['candidate', 'current']);
  assert.throws(() => parseRuleSets('current,trimmed'), /trimmed/);
  assert.throws(() => parseRuleSets(''), /current|candidate/);
});

const runResult = (id: string, rules: RunResult['rules'], pass: boolean, invalid: RunResult['invalid'] = null): RunResult => ({
  case: id,
  rules,
  run: 1,
  pass,
  invalid,
  reasons: pass ? [] : ['no'],
  notesRead: [],
  usage: { contextTokens: 0, inputTokens: 0, outputTokens: 0, costUsd: null },
  judgeCostUsd: null,
  durationMs: 0,
  transcript: 'runs/x.jsonl',
});

test('summaryTable shows the pass rate of valid runs per case and rule set, the invalid runs apart, and a total row', () => {
  const table = summaryTable([
    runResult('widget-yesno', 'current', true),
    runResult('widget-yesno', 'current', true),
    runResult('widget-yesno', 'current', false),
    runResult('widget-yesno', 'current', false, 'max-turns'),
    runResult('widget-yesno', 'candidate', true),
    runResult('widget-yesno', 'candidate', false, 'timeout'),
    runResult('pr-link', 'current', true),
    runResult('pr-link', 'candidate', false, 'guard'),
  ]);
  assert.equal(table, [
    '| case | current | candidate | invalid |',
    '|---|---|---|---|',
    '| widget-yesno | 2/3 (67%) | 1/1 (100%) | current 1, candidate 1 |',
    '| pr-link | 1/1 (100%) | – | candidate 1 |',
    '| all | 3/4 (75%) | 1/1 (100%) | current 1, candidate 2 |',
  ].join('\n'));
});
