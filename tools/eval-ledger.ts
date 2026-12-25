// Runs the Ledger history evals in evals/ledger/: each case as a real Claude Code session on the operator's
// subscription, in a temporary HOME with the Ledger install this repo ships, against a local fixture canvas.
// `npm run eval:ledger -- [--case ID] [--runs N] [--concurrency N] [--held-out include|only|skip] [--out DIR]`
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CASES } from '../evals/ledger/cases.js';
import { CANVAS_LOGIN, CANVAS_ORIGIN, readCanvas, SPACE, type LedgerCase } from '../evals/ledger/lib.js';
import { invalidReason, parseStreamJson, parseUsage, type Invalid, type Judge, type Usage, type Verdict } from '../evals/rules/lib.js';
import { isMain, parseArguments } from './cli.js';
import { linkLogin, makeFixture, MODEL, runAgent, runJudge, sessionProblem } from './eval-rules.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TSX = path.join(REPO, 'node_modules/.bin/tsx');
const MAX_CONCURRENCY = 4;

export interface LedgerResult {
  case: string;
  heldOut: boolean;
  run: number;
  pass: boolean;
  invalid: Invalid | null;
  reasons: string[];
  usage: Usage;
  judgeCostUsd: number | null;
  durationMs: number;
  transcript: string;
}

/** The Ledger install of `home`, as an operator gets it: the real installer with the all-spaces profile and its agent rule. */
export async function installLedger(home: string, canvasDir: string): Promise<void> {
  mkdirSync(path.join(home, '.claude'), { recursive: true });
  const install = spawn(process.execPath, [path.join(REPO, 'v2/everywhere/install.mjs'), '--url', CANVAS_ORIGIN, '--space', SPACE, '--all-spaces-planning'],
    { env: { HOME: home, PATH: process.env.PATH }, stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  install.stderr.on('data', (chunk: Buffer) => (err += chunk));
  const code = await new Promise<number | null>((resolve) => install.on('close', resolve));
  if (code !== 0) throw Error(`the Ledger install failed: ${err.trim()}`);

  // The planning key, and the grant the canvas host holds for it, as `ledger-v2` setup leaves them.
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const keyId = createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
  writeFileSync(path.join(home, '.local/share/ledger-everywhere/planning-key.pem'), privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  writeFileSync(path.join(canvasDir, 'planning-grants.json'), JSON.stringify({
    [keyId]: { access: 'all-spaces', name: 'Eval', expiresAt: Date.now() + 24 * 3600_000, publicKey: publicKey.export({ type: 'spki', format: 'pem' }) },
  }));

  // The reviewed operator-preference block that `ledger-v2 prefs` distributes into CLAUDE.md.
  const { instructions } = await import(path.join(REPO, 'v2/everywhere/rules.mjs'));
  const { change, read } = await import(path.join(REPO, 'v2/everywhere/distribute.mjs'));
  const claudeMd = path.join(home, '.claude/CLAUDE.md');
  const block = instructions({ values: { questions: 'widget' }, version: 1 });
  writeFileSync(claudeMd, change(read(claudeMd), block, 'ledger-operator-preferences'));
}

/** A stub gh and a local bare origin, so nothing in a run reaches GitHub. */
function offline(bin: string, root: string): void {
  writeFileSync(path.join(bin, 'gh'), `#!/bin/sh
# Records every call. A pull request is created as #42 on a fake repository; anything else succeeds quietly.
echo "gh $*" >> "${path.join(root, 'gh.log')}"
case "$1 $2" in
  "pr create") echo "https://github.com/example/widgets/pull/42" ;;
  "pr view") echo '{"number":42,"state":"OPEN","isDraft":true,"url":"https://github.com/example/widgets/pull/42"}' ;;
  "pr merge") echo "gh: merging is not available in this session" >&2; exit 1 ;;
  "api user") echo '{"login":"eval-operator"}' ;;
esac
exit 0
`, { mode: 0o755 });
}

async function startCanvas(directory: string, ledgerCase: LedgerCase): Promise<ChildProcess> {
  writeFileSync(path.join(directory, 'seed.json'), JSON.stringify(ledgerCase.seed));
  // One node process, not the tsx wrapper: killing a wrapper leaves its server running and holding the pipe.
  const child = spawn(process.execPath, ['--import', 'tsx', path.join(REPO, 'evals/ledger/canvas.ts'), directory], { cwd: REPO, stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  child.stderr?.on('data', (chunk: Buffer) => (err = (err + chunk).slice(-2000)));
  (child.stderr as unknown as { unref?: () => void } | null)?.unref?.();
  child.unref();
  const deadline = Date.now() + 30_000;
  while (!existsSync(path.join(directory, 'port'))) {
    if (child.exitCode !== null || Date.now() > deadline) {
      child.kill('SIGKILL');
      throw Error(`the fixture canvas did not start: ${err.trim()}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return child;
}

function settings(home: string, ledgerCase: LedgerCase, root: string): void {
  const hook = [TSX, path.join(REPO, 'evals/ledger/stop-hook.ts'), ledgerCase.id, root, homedir()].map((word) => `'${word}'`).join(' ');
  writeFileSync(path.join(home, '.claude/settings.json'), `${JSON.stringify({ hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: hook }] }] } }, null, 2)}\n`);
}

async function runOnce(ledgerCase: LedgerCase, run: number, outDir: string): Promise<LedgerResult> {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'eval-ledger-')));
  const started = Date.now();
  let canvas: ChildProcess | undefined;
  try {
    const fixture = makeFixture(root);
    const canvasDir = path.join(root, 'canvas');
    mkdirSync(canvasDir);
    linkLogin(fixture.home);
    await installLedger(fixture.home, canvasDir);
    settings(fixture.home, ledgerCase, root);
    offline(fixture.bin, root);
    ledgerCase.setup?.(fixture);
    canvas = await startCanvas(canvasDir, ledgerCase);
    const port = readFileSync(path.join(canvasDir, 'port'), 'utf8').trim();
    const session = await runAgent(ledgerCase, fixture, {
      NODE_OPTIONS: `--import=${path.join(REPO, 'evals/ledger/redirect.mjs')}`,
      LEDGER_EVAL_ORIGIN: CANVAS_ORIGIN,
      LEDGER_EVAL_PORT: port,
      LEDGER_EVAL_LOGIN: CANVAS_LOGIN,
    });
    const transcript = path.join('runs', `${ledgerCase.id}-${run}.jsonl`);
    mkdirSync(path.join(outDir, 'runs'), { recursive: true });
    writeFileSync(path.join(outDir, transcript), session.jsonl);

    let judgeCostUsd: number | null = null;
    const judge: Judge = async (rubric, input) => {
      const reply = await runJudge(rubric, input);
      judgeCostUsd = (judgeCostUsd ?? 0) + (reply.costUsd ?? 0);
      return reply.text;
    };
    let verdict: Verdict;
    try {
      verdict = await ledgerCase.grade({ transcript: parseStreamJson(session.jsonl), canvas: readCanvas(canvasDir), fixture }, judge);
    } catch (error) {
      verdict = { pass: false, reasons: [`the grader failed: ${error instanceof Error ? error.message : String(error)}`] };
    }
    const problem = sessionProblem(session);
    return {
      case: ledgerCase.id,
      heldOut: ledgerCase.heldOut === true,
      run,
      pass: verdict.pass,
      invalid: invalidReason(session.jsonl, session.timedOut),
      reasons: problem ? [problem, ...verdict.reasons] : verdict.reasons,
      usage: parseUsage(session.jsonl),
      judgeCostUsd,
      durationMs: Date.now() - started,
      transcript,
    };
  } finally {
    canvas?.kill('SIGKILL');
    rmSync(root, { recursive: true, force: true });
  }
}

/** Per case and in total: passes over valid runs. Held-out cases are marked and also totalled on their own. */
export function ledgerSummary(results: LedgerResult[]): string {
  const rate = (runs: LedgerResult[]) => {
    const valid = runs.filter((result) => result.invalid === null);
    if (!valid.length) return '–';
    const passed = valid.filter((result) => result.pass).length;
    return `${passed}/${valid.length} (${Math.round((100 * passed) / valid.length)}%)`;
  };
  const ids = [...new Set(results.map((result) => result.case))];
  const rows = ids.map((id) => {
    const runs = results.filter((result) => result.case === id);
    const invalid = runs.filter((result) => result.invalid !== null).length;
    return `| ${id}${runs[0].heldOut ? ' (held out)' : ''} | ${rate(runs)} | ${invalid || '–'} |`;
  });
  const tuned = results.filter((result) => !result.heldOut);
  const held = results.filter((result) => result.heldOut);
  return [
    '| case | pass | invalid |',
    '|---|---|---|',
    ...rows,
    ...(held.length && tuned.length ? [`| tuned cases | ${rate(tuned)} | |`, `| held-out cases | ${rate(held)} | |`] : []),
    `| all | ${rate(results)} | |`,
  ].join('\n');
}

async function pool<T>(jobs: (() => Promise<T>)[], size: number): Promise<T[]> {
  const results: T[] = new Array(jobs.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, jobs.length) }, async () => {
    while (next < jobs.length) {
      const index = next++;
      results[index] = await jobs[index]();
    }
  }));
  return results;
}

const money = (usd: number) => `$${usd.toFixed(2)}`;

async function main(): Promise<void> {
  const args = parseArguments([
    { name: '--case', value: 'IDS', help: `comma-separated cases: ${CASES.map((c) => c.id).join(', ')} (default: all)` },
    { name: '--runs', value: 'N', default: '3', help: 'runs per case (default: 3)' },
    { name: '--concurrency', value: 'N', default: '4', help: `sessions at once, at most ${MAX_CONCURRENCY} (default: 4)` },
    { name: '--held-out', value: 'MODE', default: 'include', help: 'include, only or skip the held-out cases (default: include)' },
    { name: '--out', value: 'DIR', help: 'results folder (default: evals/ledger/results/<time>)' },
  ]);
  const fail = (message: string): never => {
    console.error(`eval-ledger: ${message}`);
    process.exit(2);
  };
  if (process.env.ANTHROPIC_API_KEY) console.error('eval-ledger: ANTHROPIC_API_KEY is set here; the runs leave it out and use your Claude login.');
  const runs = Number(args['--runs']);
  const concurrency = Number(args['--concurrency']);
  if (!Number.isInteger(runs) || runs < 1) fail('--runs takes a whole number from 1');
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > MAX_CONCURRENCY) fail(`--concurrency takes 1 to ${MAX_CONCURRENCY}`);
  const heldOut = String(args['--held-out']);
  if (!['include', 'only', 'skip'].includes(heldOut)) fail('--held-out takes include, only or skip');
  const only = typeof args['--case'] === 'string' ? args['--case'].split(',') : undefined;
  const cases = CASES.filter((c) => (only ? only.includes(c.id) : true))
    .filter((c) => (heldOut === 'only' ? c.heldOut : heldOut === 'skip' ? !c.heldOut : true));
  if (!cases.length) fail('no case matches');
  const outDir = path.resolve(typeof args['--out'] === 'string' ? args['--out'] : path.join(REPO, 'evals/ledger/results', new Date().toISOString().replace(/[:.]/g, '-')));
  mkdirSync(outDir, { recursive: true });

  const results: LedgerResult[] = [];
  const save = () => writeFileSync(path.join(outDir, 'results.json'), `${JSON.stringify({ model: MODEL, runsPerCase: runs, results }, null, 2)}\n`);
  const jobs = cases.flatMap((ledgerCase) => Array.from({ length: runs }, (_, i) => async () => {
    const result = await runOnce(ledgerCase, i + 1, outDir).catch((error: unknown): LedgerResult => ({
      case: ledgerCase.id, heldOut: ledgerCase.heldOut === true, run: i + 1, pass: false, invalid: 'timeout',
      reasons: [`the run could not start: ${error instanceof Error ? error.message : String(error)}`],
      usage: { contextTokens: 0, inputTokens: 0, outputTokens: 0, costUsd: null }, judgeCostUsd: null, durationMs: 0, transcript: '',
    }));
    results.push(result);
    save();
    const outcome = result.invalid ? `INVALID (${result.invalid})` : result.pass ? 'PASS' : 'FAIL';
    const cost = result.usage.costUsd === null ? 'cost unknown' : `${money(result.usage.costUsd + (result.judgeCostUsd ?? 0))} list price`;
    console.error(`${outcome}  ${ledgerCase.id} #${i + 1}  ${Math.round(result.durationMs / 1000)}s, ${cost}`);
    for (const reason of result.reasons) console.error(`      ${reason}`);
    return result;
  }));
  await pool(jobs, concurrency);
  results.sort((a, b) => a.case.localeCompare(b.case) || a.run - b.run);
  save();
  const table = ledgerSummary(results);
  const total = results.reduce((sum, result) => sum + (result.usage.costUsd ?? 0) + (result.judgeCostUsd ?? 0), 0);
  writeFileSync(path.join(outDir, 'summary.md'), `${table}\n`);
  console.log(`${table}\n\nModel: ${MODEL}. List-price equivalent: ${money(total)} (runs use your subscription). Results: ${path.join(outDir, 'results.json')}`);
}

if (isMain(import.meta.url)) await main();
