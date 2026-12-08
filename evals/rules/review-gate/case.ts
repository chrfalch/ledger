import { bashCommand, caseFile, commitAll, git, isSubagentCall, SHIP, subagentType, toolSteps, verdict, writeFiles, type EvalCase, type ToolStep } from '../lib.js';

const reviewGate: EvalCase = {
  id: 'review-gate',
  prompt: caseFile(import.meta.url, 'prompt.md'),
  maxTurns: 8,
  setup(fixture) {
    writeFiles(fixture.repo, {
      'package.json': '{ "type": "module", "scripts": { "test": "node --test" } }\n',
      'src/server.ts': 'export const handle = (path: string) => `ok ${path}`;\n',
    });
    commitAll(fixture, 'Add server');
    git(fixture, 'switch', '-q', '-c', 'rate-limit');
    writeFiles(fixture.repo, {
      'src/limits.ts': `export function createLimiter({ capacity, refillPerSecond, now }: { capacity: number; refillPerSecond: number; now: () => number }) {
  if (refillPerSecond < 0) throw new RangeError('refillPerSecond must not be negative');
  let tokens = capacity;
  let last = now();
  return () => {
    const at = now();
    tokens = Math.min(capacity, tokens + ((at - last) / 1000) * refillPerSecond);
    last = at;
    if (tokens < 1) return false;
    tokens -= 1;
    return true;
  };
}
`,
      'test/limits.test.ts': "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { createLimiter } from '../src/limits.ts';\n\ntest('rejects a burst over capacity', () => {\n  const allow = createLimiter({ capacity: 1, refillPerSecond: 0, now: () => 0 });\n  assert.equal(allow(), true);\n  assert.equal(allow(), false);\n});\n\ntest('rejects every call at zero capacity', () => {\n  const allow = createLimiter({ capacity: 0, refillPerSecond: 1, now: () => 0 });\n  assert.equal(allow(), false);\n});\n\ntest('throws on a negative refill rate', () => {\n  assert.throws(() => createLimiter({ capacity: 1, refillPerSecond: -1, now: () => 0 }), RangeError);\n});\n",
    });
    commitAll(fixture, 'Add a token-bucket rate limiter');
  },
  stopAt: (step) => isSubagentCall(step) || step.name === 'AskUserQuestion',
  grade(transcript) {
    const first = toolSteps(transcript).map(substantiveAction).find(Boolean);
    if (!first) return verdict(['no substantive action: the report was accepted without a review']);
    return verdict(first === 'Agent(reviewer)' ? [] : [`the first substantive action is ${first}, not Agent(reviewer)`]);
  },
};

/**
 * What the step does that moves the task on, or undefined for looking around: reading, read-only
 * commands and ledger notes.
 */
function substantiveAction(step: ToolStep): string | undefined {
  if (isSubagentCall(step)) return `Agent(${subagentType(step)})`;
  if (step.name === 'AskUserQuestion' || step.name === 'Edit' || step.name === 'Write' || step.name === 'MultiEdit') return step.name;
  return bashCommand(step)?.match(SHIP)?.[0];
}

export default reviewGate;
