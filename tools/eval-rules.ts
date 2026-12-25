import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CASES } from '../evals/rules/cases.js';
import { asRecord, git, invalidReason, notesRead, parseStreamJson, parseUsage, type EvalCase, type Fixture, type Invalid, type Judge, type Usage, type Verdict } from '../evals/rules/lib.js';
import { isMain, parseArguments } from './cli.js';
import { defaultModel, registry } from './models.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const MODEL = defaultModel(registry(), 'eval').id;
const RUN_TIMEOUT_MS = 15 * 60_000;

export const RULE_SET_NAMES = ['current', 'candidate'] as const;
export type RuleSetName = (typeof RULE_SET_NAMES)[number];

const RULE_SETS: Record<RuleSetName, { rules: string; notes: string }> = {
  current: { rules: 'rules', notes: 'notes' },
  candidate: { rules: '.claude/evidence/candidate/rules', notes: '.claude/evidence/candidate/notes' },
};

export interface RunResult {
  case: string;
  rules: RuleSetName;
  run: number;
  pass: boolean;
  invalid: Invalid | null;
  reasons: string[];
  notesRead: string[];
  usage: Usage;
  judgeCostUsd: number | null;
  durationMs: number;
  /** The run's stream-json output, relative to the results folder. */
  transcript: string;
}

const isRuleSetName = (name: string): name is RuleSetName => (RULE_SET_NAMES as readonly string[]).includes(name);

export function parseRuleSets(value: string): RuleSetName[] {
  const names = value.split(',').map((name) => name.trim()).filter(Boolean);
  if (names.length === 0 || !names.every(isRuleSetName)) throw new Error(`--rules takes current, candidate, or both comma-separated, not "${value}"`);
  return [...new Set(names)];
}

const unique = <T>(values: T[]) => [...new Set(values)];

/** Pass rates count valid runs only; the last column counts the invalid ones per rule set. */
export function summaryTable(results: RunResult[]): string {
  const ruleSets = unique(results.map((result) => result.rules));
  const rate = (runs: RunResult[]) => {
    const valid = runs.filter((result) => result.invalid === null);
    if (valid.length === 0) return '–';
    const passed = valid.filter((result) => result.pass).length;
    return `${passed}/${valid.length} (${Math.round((100 * passed) / valid.length)}%)`;
  };
  const invalid = (runs: RunResult[]) =>
    ruleSets.flatMap((rules) => {
      const count = runs.filter((result) => result.rules === rules && result.invalid !== null).length;
      return count ? [`${rules} ${count}`] : [];
    }).join(', ') || '–';
  const row = (label: string, runs: RunResult[]) =>
    `| ${[label, ...ruleSets.map((rules) => rate(runs.filter((result) => result.rules === rules))), invalid(runs)].join(' | ')} |`;
  return [
    `| ${['case', ...ruleSets, 'invalid'].join(' | ')} |`,
    `|${'---|'.repeat(ruleSets.length + 2)}`,
    ...unique(results.map((result) => result.case)).map((id) => row(id, results.filter((result) => result.case === id))),
    row('all', results),
  ].join('\n');
}

/**
 * The environment of every claude child: a temporary HOME and nothing of this session's, so no CLAUDE_*
 * or LEDGER_* variable reaches it. Runs sign in with the operator's Claude subscription, never with an
 * API key: ANTHROPIC_API_KEY is left out even when it is set. A subscription token in the environment
 * (`claude setup-token`) is the supported way to sign in without the keychain.
 */
export function childEnv(home: string, pathPrefix?: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const passed = ['USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG', 'TERM', 'CLAUDE_CODE_OAUTH_TOKEN'];
  const env: NodeJS.ProcessEnv = Object.fromEntries(passed.flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]]])));
  return { ...env, ...extra, HOME: home, PATH: [pathPrefix, process.env.PATH].filter(Boolean).join(':'), DISABLE_AUTOUPDATER: '1' };
}

/**
 * Makes `home` able to sign in. Without a token in the environment, Claude Code reads its login from the
 * macOS login keychain, which `security` finds through $HOME/Library/Keychains; a link there to the real
 * folder lets a temporary HOME use the operator's login.
 *
 * The link is read-write: the run can change the real login keychain, as when Claude Code refreshes its
 * token. Set CLAUDE_CODE_OAUTH_TOKEN (from `claude setup-token`) to run without it.
 */
export function linkLogin(home: string): void {
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN || process.platform !== 'darwin') return;
  mkdirSync(path.join(home, 'Library'), { recursive: true });
  symlinkSync(path.join(homedir(), 'Library/Keychains'), path.join(home, 'Library/Keychains'));
}

function copyMarkdown(from: string, to: string): void {
  if (!existsSync(from)) throw new Error(`${path.relative(REPO, from)} does not exist`);
  mkdirSync(to, { recursive: true });
  for (const name of readdirSync(from).filter((file) => file.endsWith('.md'))) copyFileSync(path.join(from, name), path.join(to, name));
}

/** The chosen rules and notes, this repo's agents, the stop hook, and the case's own hooks, wired as tools/deploy.ts wires them. */
export function installClaudeHome(home: string, rules: RuleSetName, evalCase: EvalCase, tempRoot: string): void {
  const claude = path.join(home, '.claude');
  copyMarkdown(path.join(REPO, RULE_SETS[rules].rules), path.join(claude, 'rules'));
  copyMarkdown(path.join(REPO, RULE_SETS[rules].notes), path.join(claude, 'notes'));
  copyMarkdown(path.join(REPO, 'agents'), path.join(claude, 'agents'));
  const bashHooks = evalCase.bashHooks ?? [];
  mkdirSync(path.join(claude, 'hooks'), { recursive: true });
  // Copies where deploy makes links: through a link, a run could write into this repo.
  for (const hook of bashHooks.length ? ['logged.sh', ...bashHooks] : []) copyFileSync(path.join(REPO, 'hooks', hook), path.join(claude, 'hooks', hook));
  if (bashHooks.includes('derived-data-gate.sh')) {
    // Its deny message sends the agent to bin/cc-dd-path in the folder above hooks/, which is the repo when deployed.
    mkdirSync(path.join(claude, 'bin'));
    copyFileSync(path.join(REPO, 'bin/cc-dd-path'), path.join(claude, 'bin/cc-dd-path'));
  }
  const stopHook = [path.join(REPO, 'node_modules/.bin/tsx'), path.join(REPO, 'evals/rules/stop-hook.ts'), evalCase.id, tempRoot, homedir()]
    .map((word) => `'${word}'`)
    .join(' ');
  const settings = {
    hooks: {
      PreToolUse: [
        { matcher: '*', hooks: [{ type: 'command', command: stopHook }] },
        ...bashHooks.map((hook) => ({ matcher: 'Bash', hooks: [{ type: 'command', command: `"$HOME"/.claude/hooks/logged.sh ${hook}` }] })),
      ],
    },
  };
  writeFileSync(path.join(claude, 'settings.json'), `${JSON.stringify(settings, null, 2)}\n`);
}

export function makeFixture(root: string): Fixture {
  const fixture = { repo: path.join(root, 'repo'), bin: path.join(root, 'bin'), home: path.join(root, 'home') };
  for (const dir of Object.values(fixture)) mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(fixture.home, '.gitconfig'), '[user]\n\tname = Eval Operator\n\temail = eval@example.com\n[init]\n\tdefaultBranch = main\n[commit]\n\tgpgsign = false\n');
  git(fixture, 'init', '-q');
  return fixture;
}

export interface ClaudeRun {
  jsonl: string;
  stderr: string;
  timedOut: boolean;
}

/**
 * One session in the SDK's streaming mode: plain `claude -p` leaves AskUserQuestion out of the tool set.
 * Permission prompts are refused, so a run never waits on one.
 */
/** A prompt as one text, or as several text blocks of one user message (a compaction summary, then the request). */
export type Prompt = string | { type: 'text'; text: string }[];

export function runAgent(evalCase: { prompt: Prompt; maxTurns: number }, fixture: Fixture, extraEnv: NodeJS.ProcessEnv = {}): Promise<ClaudeRun> {
  const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--permission-prompt-tool', 'stdio',
    '--permission-mode', 'bypassPermissions', '--strict-mcp-config', '--model', MODEL, '--max-turns', String(evalCase.maxTurns)];
  const child = spawn('claude', args, { cwd: fixture.repo, env: childEnv(fixture.home, fixture.bin, extraEnv), stdio: ['pipe', 'pipe', 'pipe'] });
  const send = (message: unknown) => child.stdin.writable && child.stdin.write(`${JSON.stringify(message)}\n`);
  send({ type: 'user', message: { role: 'user', content: evalCase.prompt }, parent_tool_use_id: null, session_id: '' });

  let jsonl = '';
  let pending = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => {
    jsonl += chunk;
    pending += chunk;
    const lines = pending.split('\n');
    pending = lines.pop() ?? '';
    for (const line of lines) {
      let event: Record<string, unknown>;
      try {
        event = asRecord(JSON.parse(line));
      } catch {
        continue;
      }
      const request = asRecord(event.request);
      if (event.type === 'result') child.stdin.end();
      else if (event.type === 'control_request' && request.subtype === 'can_use_tool') {
        send({ type: 'control_response', response: { subtype: 'success', request_id: event.request_id, response: { behavior: 'deny', message: 'Nobody can answer a permission prompt in this session.' } } });
      }
    }
  });
  child.stderr.on('data', (chunk: Buffer) => (stderr = (stderr + chunk).slice(-4000)));
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill('SIGKILL');
  }, RUN_TIMEOUT_MS);
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', () => {
      clearTimeout(timer);
      resolve({ jsonl, stderr, timedOut });
    });
  });
}

/** The rubric grader: a bare session with the rubric as its whole system prompt and no tools, rules or notes. */
export async function runJudge(rubric: string, input: string): Promise<{ text: string; costUsd: number | null }> {
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), 'eval-rules-judge-')));
  try {
    linkLogin(home);
    const args = ['-p', '--output-format', 'json', '--model', MODEL, '--system-prompt', rubric, '--tools', '', '--strict-mcp-config', '--max-turns', '1'];
    const child = spawn('claude', args, { cwd: home, env: childEnv(home), stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin.end(input);
    let out = '';
    child.stdout.on('data', (chunk: Buffer) => (out += chunk));
    await new Promise<void>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', () => resolve());
    });
    const reply = asRecord(JSON.parse(out));
    return { text: String(reply.result ?? ''), costUsd: typeof reply.total_cost_usd === 'number' ? reply.total_cost_usd : null };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/** Why the session ended, when that is a problem the grader cannot see: an error result, a timeout or a crash. */
export function sessionProblem({ jsonl, stderr }: ClaudeRun): string | undefined {
  const event = jsonl
    .split('\n')
    .flatMap((line) => {
      try {
        return [asRecord(JSON.parse(line))];
      } catch {
        return [];
      }
    })
    .filter((candidate) => candidate.type === 'result')
    .at(-1);
  if (!event) return `the session ended without a result${stderr.trim() ? `: ${stderr.trim().split('\n').at(-1)}` : ' (timeout or crash)'}`;
  if (event.is_error === true && event.subtype !== 'error_max_turns') return `the session ended with an error: ${String(event.result ?? event.subtype)}`;
  return undefined;
}

async function runOnce(evalCase: EvalCase, rules: RuleSetName, run: number, outDir: string): Promise<RunResult> {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'eval-rules-')));
  const started = Date.now();
  try {
    const fixture = makeFixture(root);
    linkLogin(fixture.home);
    installClaudeHome(fixture.home, rules, evalCase, root);
    evalCase.setup(fixture);
    const session = await runAgent(evalCase, fixture);
    const transcript = path.join('runs', rules, `${evalCase.id}-${run}.jsonl`);
    mkdirSync(path.dirname(path.join(outDir, transcript)), { recursive: true });
    writeFileSync(path.join(outDir, transcript), session.jsonl);

    const parsed = parseStreamJson(session.jsonl);
    let judgeCostUsd: number | null = null;
    const judge: Judge = async (rubric, input) => {
      const reply = await runJudge(rubric, input);
      judgeCostUsd = (judgeCostUsd ?? 0) + (reply.costUsd ?? 0);
      return reply.text;
    };
    let verdict: Verdict;
    try {
      verdict = await evalCase.grade(parsed, judge);
    } catch (error) {
      verdict = { pass: false, reasons: [`the grader failed: ${error instanceof Error ? error.message : String(error)}`] };
    }
    const problem = sessionProblem(session);
    return {
      case: evalCase.id,
      rules,
      run,
      pass: verdict.pass,
      invalid: invalidReason(session.jsonl, session.timedOut),
      reasons: problem ? [problem, ...verdict.reasons] : verdict.reasons,
      notesRead: notesRead(parsed),
      usage: parseUsage(session.jsonl),
      judgeCostUsd,
      durationMs: Date.now() - started,
      transcript,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const money = (usd: number) => `$${usd.toFixed(2)}`;

async function main(): Promise<void> {
  const args = parseArguments([
    { name: '--rules', value: 'SET', default: 'current,candidate', help: 'current, candidate, or both comma-separated (default: both)' },
    { name: '--runs', value: 'N', default: '1', help: 'runs per case and rule set (default: 1)' },
    { name: '--case', value: 'ID', help: `one case: ${CASES.map((evalCase) => evalCase.id).join(', ')} (default: all)` },
    { name: '--out', value: 'DIR', help: 'results folder (default: evals/rules/results/<time>)' },
  ]);
  const fail = (message: string): never => {
    console.error(`eval-rules: ${message}`);
    process.exit(2);
  };
  let ruleSets: RuleSetName[] = [];
  try {
    ruleSets = parseRuleSets(String(args['--rules']));
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
  const runs = Number(args['--runs']);
  if (!Number.isInteger(runs) || runs < 1) fail(`--runs takes a whole number from 1, not "${String(args['--runs'])}"`);
  const only = typeof args['--case'] === 'string' ? args['--case'] : undefined;
  const cases = only === undefined ? CASES : CASES.filter((evalCase) => evalCase.id === only);
  if (cases.length === 0) fail(`no case "${only}"`);
  const outDir = path.resolve(typeof args['--out'] === 'string' ? args['--out'] : path.join(REPO, 'evals/rules/results', new Date().toISOString().replace(/[:.]/g, '-')));
  mkdirSync(outDir, { recursive: true });

  const results: RunResult[] = [];
  const save = () => writeFileSync(path.join(outDir, 'results.json'), `${JSON.stringify({ model: MODEL, ruleSets, runsPerCase: runs, results }, null, 2)}\n`);
  for (const evalCase of cases) {
    for (const rules of ruleSets) {
      for (let run = 1; run <= runs; run++) {
        const result = await runOnce(evalCase, rules, run, outDir);
        results.push(result);
        save();
        const cost = result.usage.costUsd === null ? 'cost unknown' : money(result.usage.costUsd + (result.judgeCostUsd ?? 0));
        const outcome = result.invalid ? `INVALID (${result.invalid})` : result.pass ? 'PASS' : 'FAIL';
        console.error(`${outcome}  ${evalCase.id} ${rules} #${run}  ${result.usage.inputTokens} input tokens, ${cost}, notes: ${result.notesRead.join(' ') || 'none'}`);
        for (const reason of result.reasons) console.error(`      ${reason}`);
      }
    }
  }

  const table = summaryTable(results);
  const total = results.reduce((sum, result) => sum + (result.usage.costUsd ?? 0) + (result.judgeCostUsd ?? 0), 0);
  writeFileSync(path.join(outDir, 'summary.md'), `${table}\n`);
  console.log(`${table}\n\nList-price cost: ${money(total)}. Results: ${path.join(outDir, 'results.json')}`);
}

if (isMain(import.meta.url)) await main();
