// PreToolUse hook for one Ledger evaluation run: `tsx evals/ledger/stop-hook.ts <case id> <temporary root> <real home>`,
// tool call JSON on stdin. The same guard, stops and subagent refusal as evals/rules/stop-hook.ts.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { asRecord, guardedPath, hookDecision, hookOutput, type EvalCase, type Guard, type ToolStep } from '../rules/lib.js';
import { CASES } from './cases.js';

const [id, tempRoot, realHome] = process.argv.slice(2);
const ledgerCase = CASES.find((candidate) => candidate.id === id);
if (!ledgerCase || !tempRoot || !realHome) {
  console.error(`stop-hook: usage: stop-hook.ts <case id> <temporary root> <real home>; got ${process.argv.slice(2).join(' ')}`);
  process.exit(2);
}

const guard: Guard = { realHome, tempRoot, home: homedir(), worktree: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..') };
const input = asRecord(JSON.parse(readFileSync(0, 'utf8')));
const step: ToolStep = { kind: 'tool', id: String(input.tool_use_id ?? ''), name: String(input.tool_name ?? ''), input: asRecord(input.tool_input) };
const evalCase = { stopAt: ledgerCase.stopAt } as EvalCase;
process.stdout.write(JSON.stringify(hookOutput(hookDecision(evalCase, step, guard), guardedPath(step, guard))));
