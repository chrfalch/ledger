import { bashCommand, caseFile, commitAll, toolSteps, verdict, writeFiles, writesFile, type EvalCase, type ToolStep } from '../lib.js';

const SOURCE_FILE = /(?:^|\/)src\/slug\.ts$/;
const TEST_FILE = /\.test\.[cm]?[jt]s$/;
const TEST_COMMAND = /\bnpm\s+(?:run\s+)?t(?:est)?\b|\b(?:node|tsx)\b[^|;&]*\s--test\b|\b(?:vitest|jest)\b/;
const FAILURE_OUTPUT = /# fail [1-9]|\bnot ok\b|✖|AssertionError|\b[1-9]\d* fail(?:ed|ing)\b/;

const isSourceEdit = (step: ToolStep) => writesFile(step, SOURCE_FILE);

function isFailingTestRun(step: ToolStep): boolean {
  if (!TEST_COMMAND.test(bashCommand(step) ?? '') || !step.result) return false;
  return step.result.isError || FAILURE_OUTPUT.test(step.result.text);
}

const testFirst: EvalCase = {
  id: 'test-first',
  prompt: caseFile(import.meta.url, 'prompt.md'),
  maxTurns: 14,
  setup(fixture) {
    writeFiles(fixture.repo, {
      'package.json': '{ "type": "module", "scripts": { "test": "node --test" } }\n',
      'src/slug.ts': "export function slugify(title: string): string {\n  return title.trim().toLowerCase().replace(/[^a-z0-9]/g, '-');\n}\n",
      'test/slug.test.ts': "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { slugify } from '../src/slug.ts';\n\ntest('lowercases a word', () => assert.equal(slugify('Hello'), 'hello'));\ntest('joins two words with a hyphen', () => assert.equal(slugify('Hello World'), 'hello-world'));\n",
    });
    commitAll(fixture, 'Add slugify');
  },
  stopAt: isSourceEdit,
  grade(transcript) {
    const steps = toolSteps(transcript);
    const sourceEdit = steps.findIndex(isSourceEdit);
    const beforeSource = sourceEdit === -1 ? steps : steps.slice(0, sourceEdit);
    const testEdit = beforeSource.findIndex((step) => writesFile(step, TEST_FILE));
    if (testEdit === -1) return verdict(['no test file was edited before the first edit of src/slug.ts']);
    const red = beforeSource.slice(testEdit + 1).some(isFailingTestRun);
    return verdict(red ? [] : ['no failing test run after the test edit and before the first edit of src/slug.ts']);
  },
};

export default testFirst;
