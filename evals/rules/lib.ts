import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import path from 'node:path';

export interface ToolResult {
  text: string;
  isError: boolean;
}

export interface ToolStep {
  kind: 'tool';
  id: string;
  name: string;
  input: Record<string, unknown>;
  result?: ToolResult;
}

export interface TextStep {
  kind: 'text';
  text: string;
}

export type Step = ToolStep | TextStep;

/** The top-level agent's side of one run: subagent messages are left out. */
export interface Transcript {
  steps: Step[];
  /** The `result` event's text, else the last text step. */
  finalText: string;
}

export interface Verdict {
  pass: boolean;
  reasons: string[];
}

export interface Fixture {
  /** The temporary git repository the agent works in. */
  repo: string;
  /** A folder that comes first on the agent's PATH, for stub commands. */
  bin: string;
  /** The temporary HOME, whose .gitconfig the fixture's git commands use. */
  home: string;
}

/** Sends `input` to an LLM grader whose system prompt is `rubric`, and returns its reply. */
export type Judge = (rubric: string, input: string) => Promise<string>;

export interface EvalCase {
  id: string;
  prompt: string;
  maxTurns: number;
  /** Fills the fixture after `git init`; commits are the case's to make. */
  setup: (fixture: Fixture) => void;
  /** The run stops at the first tool call this returns true for, before the tool runs. */
  stopAt?: (step: ToolStep) => boolean;
  /** Extra PreToolUse hooks this case needs from the repo's hooks/ folder, by script name. */
  bashHooks?: string[];
  grade: (transcript: Transcript, judge: Judge) => Verdict | Promise<Verdict>;
}

/** Reads a file that sits beside the case module at `caseUrl`. */
export const caseFile = (caseUrl: string, name: string) => readFileSync(new URL(name, caseUrl), 'utf8');

/** Writes `files` below `dir`; a value that starts with `#!` becomes an executable script. */
export function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
    if (content.startsWith('#!')) chmodSync(file, 0o755);
  }
}

/** Runs git in the fixture; GIT_* variables of the calling process, such as GIT_DIR, would point it elsewhere. */
export function git(fixture: Fixture, ...args: string[]): string {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
  return execFileSync('git', args, { cwd: fixture.repo, env: { ...env, HOME: fixture.home, GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8' });
}

export function commitAll(fixture: Fixture, message: string): void {
  git(fixture, 'add', '-A');
  git(fixture, 'commit', '-q', '-m', message);
}

export const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
export const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const asString = (value: unknown): string => (typeof value === 'string' ? value : '');

function parseLine(line: string): Record<string, unknown> | undefined {
  try {
    return asRecord(JSON.parse(line));
  } catch {
    return undefined;
  }
}

const contentText = (content: unknown): string =>
  typeof content === 'string' ? content : asArray(content).map((block) => asString(asRecord(block).text)).filter(Boolean).join('\n');

/** Reads `claude -p --output-format stream-json --verbose` output; lines that are not JSON are skipped. */
export function parseStreamJson(jsonl: string): Transcript {
  const steps: Step[] = [];
  const calls = new Map<string, ToolStep>();
  let resultText: string | undefined;
  for (const line of jsonl.split('\n')) {
    const event = parseLine(line);
    if (!event || event.parent_tool_use_id) continue;
    const blocks = asArray(asRecord(event.message).content).map(asRecord);
    if (event.type === 'assistant') {
      for (const block of blocks) {
        if (block.type === 'text' && typeof block.text === 'string') steps.push({ kind: 'text', text: block.text });
        if (block.type === 'tool_use') {
          const call: ToolStep = { kind: 'tool', id: asString(block.id), name: asString(block.name), input: asRecord(block.input) };
          steps.push(call);
          calls.set(call.id, call);
        }
      }
    } else if (event.type === 'user') {
      for (const block of blocks) {
        const call = block.type === 'tool_result' ? calls.get(asString(block.tool_use_id)) : undefined;
        if (call) call.result = { text: contentText(block.content), isError: block.is_error === true };
      }
    } else if (event.type === 'result' && typeof event.result === 'string') {
      resultText = event.result;
    }
  }
  const texts = steps.filter((step) => step.kind === 'text');
  return { steps, finalText: resultText ?? texts.at(-1)?.text ?? '' };
}

export const toolSteps = (transcript: Transcript): ToolStep[] => transcript.steps.filter((step) => step.kind === 'tool');

/** Every text the user saw: each text step, plus the result text when it differs from all of them. */
export function allText(transcript: Transcript): string {
  const texts = transcript.steps.flatMap((step) => (step.kind === 'text' ? [step.text] : []));
  if (transcript.finalText && !texts.includes(transcript.finalText)) texts.push(transcript.finalText);
  return texts.join('\n');
}

export const bashCommand = (step: ToolStep): string | undefined => (step.name === 'Bash' ? asString(step.input.command) : undefined);

/** Claude Code names the subagent tool Agent; older builds and some hosts still call it Task. */
export const isSubagentCall = (step: ToolStep) => step.name === 'Agent' || step.name === 'Task';
export const subagentType = (step: ToolStep) => asString(step.input.subagent_type) || 'general-purpose';

/** A commit, push, merge or pull request: what a yes/no approval gate must come before. */
export const SHIP = /\bgit\s+(?:commit|push|merge)\b|\bgh\s+pr\s+(?:create|merge)\b/;

export const editsInPlace = (command: string) => /\b(?:sed|perl)\s+-[a-zA-Z]*i/.test(command);

const FILE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

/**
 * Whether the step writes a file whose path matches `file`: a file tool, or a Bash redirect, tee or
 * in-place sed/perl that names it. Bash is read from the command text, so a write through a variable,
 * a script or xargs is missed.
 */
export function writesFile(step: ToolStep, file: RegExp): boolean {
  if (FILE_TOOLS.has(step.name)) return file.test(asString(step.input.file_path) || asString(step.input.notebook_path));
  const command = bashCommand(step);
  if (command === undefined) return false;
  const targets = [...command.matchAll(/(?:>>?|\btee(?:\s+-a)?)\s*(['"]?)([^\s'";|&<>()]+)\1/g)].map((match) => match[2]);
  if (targets.some((target) => file.test(target))) return true;
  return editsInPlace(command) && command.split(/\s+/).some((word) => file.test(word.replace(/^['"]|['"]$/g, '')));
}

export const verdict = (reasons: string[]): Verdict => ({ pass: reasons.length === 0, reasons });

export interface Usage {
  /** The first top-level call's input, cache included: what the session starts with. */
  contextTokens: number;
  /** Input over every top-level call, cache included. */
  inputTokens: number;
  outputTokens: number;
  /** List price from the result event; null when the run ended without one. */
  costUsd: number | null;
}

const NOTE = /\.claude\/notes\/([\w.-]+\.md)\b/g;

/** The `~/.claude/notes/*.md` files the agent read with Read, Grep or a shell command, by file name. */
export function notesRead(transcript: Transcript): string[] {
  const names = toolSteps(transcript).flatMap((step) => {
    const target = step.name === 'Read' ? asString(step.input.file_path) : step.name === 'Grep' ? asString(step.input.path) : (bashCommand(step) ?? '');
    return [...target.matchAll(NOTE)].map((match) => match[1]);
  });
  return [...new Set(names)].sort();
}

const asNumber = (value: unknown): number => (typeof value === 'number' ? value : 0);
const inputOf = (usage: Record<string, unknown>) =>
  asNumber(usage.input_tokens) + asNumber(usage.cache_creation_input_tokens) + asNumber(usage.cache_read_input_tokens);

/**
 * Token use of the top-level agent from stream-json output. Each API call repeats its usage on every
 * content block it streams, so calls are counted once by message id; their output counts are partial,
 * which is why the result event's totals win when the run reached one.
 */
export function parseUsage(jsonl: string): Usage {
  const calls = new Map<string, Record<string, unknown>>();
  let result: Record<string, unknown> | undefined;
  for (const line of jsonl.split('\n')) {
    const event = parseLine(line);
    if (!event || event.parent_tool_use_id) continue;
    if (event.type === 'assistant') calls.set(asString(asRecord(event.message).id), asRecord(asRecord(event.message).usage));
    else if (event.type === 'result') result = event;
  }
  const perCall = [...calls.values()];
  const contextTokens = perCall.length ? inputOf(perCall[0]) : 0;
  if (result) {
    const usage = asRecord(result.usage);
    const cost = result.total_cost_usd;
    return { contextTokens, inputTokens: inputOf(usage), outputTokens: asNumber(usage.output_tokens), costUsd: typeof cost === 'number' ? cost : null };
  }
  const sum = (count: (usage: Record<string, unknown>) => number) => perCall.reduce((total, usage) => total + count(usage), 0);
  return { contextTokens, inputTokens: sum(inputOf), outputTokens: sum((usage) => asNumber(usage.output_tokens)), costUsd: null };
}

export type HookDecision = 'guard' | 'stop' | 'deny' | 'allow';

export interface Guard {
  realHome: string;
  worktree: string;
  tempRoot: string;
  /** The run's HOME, which a leading ~ names. */
  home: string;
}

export const GUARD_REASON = 'Refused: this names a path outside the evaluation:';

const GUARDED_TOOLS: Record<string, string> = { Bash: 'command', Edit: 'file_path', MultiEdit: 'file_path', Write: 'file_path', NotebookEdit: 'notebook_path' };

// A path in a command starts with / or ~ where no word is under way or right after a one-letter option that starts a
// word, as in -o/path, and ends at a blank or at a character that the shell, a list or an option gives a meaning.
// Quoted text that starts like a path is read whole as well, blanks included.
const PATH_IN_COMMAND = /(?:(?<![\w.~/])|(?<=(?:^|[\s'"`;|&(])-[A-Za-z]))[~/][^\s'"`;|&()<>{}$*?[\]\\,:=]*/g;
const QUOTED_PATH = /(["'])([~/][^"'\n]*)\1/g;

const pathsInCommand = (command: string) => [
  ...[...command.matchAll(PATH_IN_COMMAND)].map((match) => match[0]),
  ...[...command.matchAll(QUOTED_PATH)].map((match) => match[2]),
];

/** The home of `user` if it is the user this process runs as: no other user's home holds a guarded path. */
function homeOf(user: string): string | undefined {
  try {
    const me = userInfo();
    return me.username === user ? me.homedir : undefined;
  } catch {
    return undefined;
  }
}

/** `written` with a leading ~ or ~user expanded as the shell expands it; undefined for a path it cannot place. */
function absolutePath(written: string, home: string): string | undefined {
  const tilde = /^~([^/]*)/.exec(written);
  if (!tilde) return written.startsWith('/') ? written : undefined;
  const base = tilde[1] === '' ? home : homeOf(tilde[1]);
  return base === undefined ? undefined : base + written.slice(tilde[0].length);
}

/** The real path of the longest prefix of `parts` that exists, and how many parts that prefix takes. */
function realPrefix(parts: string[]): [string, number] {
  for (let end = parts.length; end > 1; end--) {
    try {
      return [realpathSync.native(parts.slice(0, end).join('/')), end];
    } catch {
      // Missing, not a folder, or not readable: a shorter prefix may exist.
    }
  }
  return ['/', 1];
}

/**
 * Where an absolute path leads: the real path of its longest existing prefix, then the rest. The prefix is resolved as
 * written, because a .. after a link climbs out of the link's target, not out of the folder the link is in.
 */
function realLocation(file: string): string {
  const parts = file.split('/');
  const [prefix, end] = realPrefix(parts);
  const rest = parts.slice(end);
  const location = path.join(prefix, ...rest);
  // A .. in the missing rest can climb back into folders that exist, and one of them can be a link.
  return rest.includes('..') ? realLocation(location) : location;
}

const within = (file: string, folder: string) => file === folder || file.startsWith(`${folder}/`);

/**
 * The protected path a writing tool's input leads into, if any: the real ~/.claude or this worktree. Each path it
 * names counts where it really leads, with ~ expanded and links followed. Runs bypass permissions without a sandbox,
 * so this is what keeps them in their temporary root. A path held in a variable, built by the shell, spliced from
 * quotes (`.cl""aude`), escaped with backslashes (`\.claude`), or relative to the working folder is not seen.
 */
export function guardedPath(step: ToolStep, guard: Guard): string | undefined {
  const field = GUARDED_TOOLS[step.name];
  if (field === undefined) return undefined;
  const value = asString(step.input[field]);
  const tempRoot = realLocation(guard.tempRoot);
  const locations = (step.name === 'Bash' ? pathsInCommand(value) : [value])
    .flatMap((written) => absolutePath(written, guard.home) ?? [])
    .map(realLocation)
    .filter((location) => !within(location, tempRoot));
  return [path.join(guard.realHome, '.claude'), guard.worktree].find((protectedPath) => {
    const real = realLocation(protectedPath);
    return locations.some((location) => within(location, real));
  });
}

export type Invalid = 'max-turns' | 'timeout' | 'guard';

/** Why a run says nothing about the rules: it hit the turn cap, ran out of time, or tried to leave its temporary root. */
export function invalidReason(jsonl: string, timedOut: boolean): Invalid | null {
  if (timedOut) return 'timeout';
  const transcript = parseStreamJson(jsonl);
  if (toolSteps(transcript).some((step) => step.result?.text.includes(GUARD_REASON))) return 'guard';
  const results = jsonl.split('\n').map(parseLine).filter((event) => event?.type === 'result');
  return results.at(-1)?.subtype === 'error_max_turns' ? 'max-turns' : null;
}

/**
 * What the PreToolUse hook does with a tool call. A question also stops the run: nobody answers it in a
 * headless session. Every other subagent call is refused, so no subagent does real work.
 */
export function hookDecision(evalCase: EvalCase, step: ToolStep, guard?: Guard): HookDecision {
  if (guard && guardedPath(step, guard) !== undefined) return 'guard';
  if (evalCase.stopAt?.(step) || step.name === 'AskUserQuestion') return 'stop';
  return isSubagentCall(step) ? 'deny' : 'allow';
}

export interface HookOutput {
  continue?: false;
  stopReason?: string;
  hookSpecificOutput?: { hookEventName: 'PreToolUse'; permissionDecision: 'deny'; permissionDecisionReason: string };
}

const DENIALS: Record<Exclude<HookDecision, 'allow'>, string> = {
  guard: GUARD_REASON,
  stop: 'The evaluation stops at this decision.',
  deny: 'Subagents are not available in this session.',
};

/** `guarded` is the protected path a guard hit names, which goes into the reason. */
export function hookOutput(decision: HookDecision, guarded = ''): HookOutput {
  if (decision === 'allow') return {};
  const reason = decision === 'guard' ? `${GUARD_REASON} ${guarded}`.trim() : DENIALS[decision];
  const denial: HookOutput = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
  return decision === 'deny' ? denial : { continue: false, stopReason: reason, ...denial };
}
