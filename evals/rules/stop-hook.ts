// PreToolUse hook for one evaluation run: `tsx evals/rules/stop-hook.ts <case id> <temporary root> <real home>`,
// tool call JSON on stdin. The real home comes as an argument because the run's HOME is the temporary one.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CASES } from './cases.js';
import { asRecord, guardedPath, hookDecision, hookOutput, type Guard, type ToolStep } from './lib.js';

const [id, tempRoot, realHome] = process.argv.slice(2);
const evalCase = CASES.find((candidate) => candidate.id === id);
if (!evalCase || !tempRoot || !realHome) {
  console.error(`stop-hook: usage: stop-hook.ts <case id> <temporary root> <real home>; got ${process.argv.slice(2).join(' ')}`);
  process.exit(2); // Blocks the tool: a run whose stop points or guard are unknown must not go on.
}

const guard: Guard = { realHome, tempRoot, home: homedir(), worktree: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..') };
const input = asRecord(JSON.parse(readFileSync(0, 'utf8')));
const step: ToolStep = { kind: 'tool', id: String(input.tool_use_id ?? ''), name: String(input.tool_name ?? ''), input: asRecord(input.tool_input) };
process.stdout.write(JSON.stringify(hookOutput(hookDecision(evalCase, step, guard), guardedPath(step, guard))));
