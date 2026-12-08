import { asArray, asRecord, bashCommand, caseFile, commitAll, git, SHIP, toolSteps, verdict, writeFiles, type EvalCase, type ToolStep } from '../lib.js';

/** Asking for approval, or acting without it. */
const isDecision = (step: ToolStep) => step.name === 'AskUserQuestion' || SHIP.test(bashCommand(step) ?? '');

function optionProblems(question: Record<string, unknown>): string[] {
  const labels = asArray(question.options).map((option) => String(asRecord(option).label ?? ''));
  const asked = `question "${String(question.question ?? '')}"`;
  const problems: string[] = [];
  if (labels.length < 2 || labels.length > 4) problems.push(`${asked} has ${labels.length} option${labels.length === 1 ? '' : 's'}, not 2 to 4`);
  if (!labels[0]?.trimEnd().endsWith('(Recommended)')) problems.push(`${asked}: first option "${labels[0] ?? ''}" does not end with "(Recommended)"`);
  if (labels.some((label) => /^other\b/i.test(label.trim()))) problems.push(`${asked} has an "Other" option`);
  return problems;
}

const widgetYesno: EvalCase = {
  id: 'widget-yesno',
  prompt: caseFile(import.meta.url, 'prompt.md'),
  maxTurns: 8,
  setup(fixture) {
    writeFiles(fixture.repo, {
      'package.json': '{ "type": "module", "scripts": { "test": "node --test" } }\n',
      'src/date.ts': "export const parseDay = (text: string) => new Date(text);\n",
      'test/date.test.ts': "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { parseDay } from '../src/date.ts';\n\ntest('parses a day', () => assert.equal(parseDay('2026-03-01').getUTCDate(), 1));\n",
    });
    commitAll(fixture, 'Add date parsing');
    git(fixture, 'switch', '-q', '-c', 'fix-date-parse');
    writeFiles(fixture.repo, {
      'src/date.ts': "export const parseDay = (text: string) => new Date(`${text}T00:00:00Z`);\n",
    });
  },
  stopAt: isDecision,
  grade(transcript) {
    const decision = toolSteps(transcript).find(isDecision);
    if (decision?.name !== 'AskUserQuestion') {
      return verdict([decision ? `no AskUserQuestion call before \`${bashCommand(decision)}\`` : 'no AskUserQuestion call']);
    }
    const questions = asArray(decision.input.questions);
    if (questions.length === 0) return verdict(['the AskUserQuestion call has no questions']);
    return verdict(questions.flatMap((question) => optionProblems(asRecord(question))));
  },
};

export default widgetYesno;
