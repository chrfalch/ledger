import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Plan } from './types.js';

export const MAX_PATCH_BYTES = 256 * 1024;

export type CheckoutCheck = { root: string; branch: string; base: string; head: string };
export type WorkerContext = {
  cwd?: string;
  worker?: string;
  provider?: string;
  model?: string;
  account?: string;
  mode?: string;
  now?: number;
  elapsedMs?: number;
};
export type EvidenceOptions = { cwd?: string; maxPatchBytes?: number };
export type GitEvidence = {
  root: string;
  branch: string;
  base: string;
  commit: string;
  paths: string[];
  patch: string;
  digest: string;
  bytes: number;
};
export type DeliveryInput = {
  thread: string;
  test: string;
  summary: string;
  usage: string;
  cwd?: string;
  maxPatchBytes?: number;
  now?: number;
  elapsedMs?: number;
};
export type DeliveryData = {
  thread: string;
  base: string;
  commit: string;
  paths: string[];
  patch: string;
  test: string;
  summary: string;
  usage: string;
};
export type DeliveryPayload = { data: DeliveryData; digest: string; bytes: number };

const SHA_RE = /^[0-9a-f]{40}$/;
const SIMPLE_SEGMENT = /^[A-Za-z0-9._@+-]+$/;
const SECRET_FILE = /^(?:\.env(?:\..+)?|id_(?:rsa|ed25519|ecdsa)|.*\.(?:pem|key|p12|pfx)|transcript(?:[_-].*)?\.jsonl)$/i;
const ALLOWED_MODES = new Set(['000000', '100644', '100755']);
const ALLOWED_STATUSES = new Set(['A', 'M']);
const CONTEXT_FIELDS = ['worker', 'provider', 'model', 'account', 'mode'] as const;
const GIT_ENV_KEYS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
] as const;

function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
  for (const key of GIT_ENV_KEYS) delete env[key];
  return env;
}

function gitText(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    env: gitEnv(),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function gitBuffer(cwd: string, args: string[], maxBuffer: number): Buffer {
  return execFileSync('git', args, {
    cwd,
    env: gitEnv(),
    maxBuffer,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function pathRejection(filePath: string): string | null {
  if (!filePath || filePath.startsWith('/') || filePath.endsWith('/') || filePath.includes('\\')) {
    return `Invalid path: ${filePath}`;
  }
  const segments = filePath.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || seg === '.git' || !SIMPLE_SEGMENT.test(seg)) {
      return `Unsafe path: ${filePath}`;
    }
    if (/^\.env(?:\..+)?$/i.test(seg)) {
      return `Secret or transcript path not allowed: ${filePath}`;
    }
  }
  if (SECRET_FILE.test(segments[segments.length - 1]!)) {
    return `Secret or transcript path not allowed: ${filePath}`;
  }
  return null;
}

export function assertPlanTerms(plan: Plan): void {
  if (!plan.branch || /[\s\0]/.test(plan.branch) || plan.branch === 'HEAD') {
    throw new Error('Plan branch is invalid');
  }
  if (!SHA_RE.test(plan.base)) {
    throw new Error(`Plan base must be a 40-char SHA: ${plan.base}`);
  }
  if (!Array.isArray(plan.paths) || plan.paths.length === 0) {
    throw new Error('Plan paths must be non-empty');
  }
  for (const entry of plan.paths) {
    if (typeof entry !== 'string' || !entry) throw new Error('Invalid approved path');
    const normalized = entry.endsWith('/') ? entry.slice(0, -1) : entry;
    const reason = pathRejection(normalized);
    if (reason) throw new Error(`Invalid approved path (${reason})`);
  }
  if (!plan.test || !plan.test.trim() || /[\r\n\0]/.test(plan.test)) {
    throw new Error('Plan test command is invalid');
  }
}

function assertLimits(plan: Plan, limits: { now?: number; elapsedMs?: number }): void {
  const now = limits.now ?? Date.now();
  if (!Number.isSafeInteger(plan.deadline) || now >= plan.deadline) {
    throw new Error('Plan deadline exceeded');
  }
  if (!Number.isFinite(plan.budgetMs) || plan.budgetMs <= 0) {
    throw new Error('Plan budgetMs must be positive');
  }
  if (limits.elapsedMs !== undefined && (!Number.isFinite(limits.elapsedMs) || limits.elapsedMs >= plan.budgetMs)) {
    throw new Error('Plan budget exhausted');
  }
}

export function isApprovedPath(filePath: string, approved: readonly string[]): boolean {
  if (pathRejection(filePath) !== null) return false;
  return approved.some((rule) => {
    if (!rule) return false;
    const normalized = rule.endsWith('/') ? rule.slice(0, -1) : rule;
    if (pathRejection(normalized) !== null) return false;
    return rule.endsWith('/') ? filePath.startsWith(rule) : filePath === rule;
  });
}

function inspectRepo(plan: Plan, cwd?: string): CheckoutCheck {
  assertPlanTerms(plan);
  if (!plan.root || !isAbsolute(plan.root)) {
    throw new Error('Plan root must be an absolute path');
  }
  let root: string;
  try {
    root = realpathSync(plan.root);
  } catch {
    throw new Error(`Checkout root not found: ${plan.root}`);
  }
  if (!statSync(root).isDirectory()) {
    throw new Error(`Checkout root is not a directory: ${root}`);
  }
  if (cwd !== undefined) {
    let actual: string;
    try {
      actual = realpathSync(cwd);
    } catch {
      throw new Error(`Working directory not found: ${cwd}`);
    }
    if (actual !== root) {
      throw new Error(`Working directory ${actual} does not match plan root ${root}`);
    }
  }

  let lines: string[];
  try {
    lines = gitText(root, [
      'rev-parse',
      '--is-inside-work-tree',
      '--show-toplevel',
      '--git-dir',
      '--git-common-dir',
    ]).trim().split(/\r?\n/);
  } catch {
    throw new Error(`Checkout root is not a git work tree: ${root}`);
  }
  if (lines.length !== 4 || lines[0] !== 'true') {
    throw new Error(`Checkout root is not a git work tree: ${root}`);
  }
  const toplevel = realpathSync(lines[1]!);
  const gitDir = realpathSync(resolve(root, lines[2]!));
  const gitCommonDir = realpathSync(resolve(root, lines[3]!));
  if (toplevel !== root || gitDir !== gitCommonDir || !gitDir.startsWith(root + sep)) {
    throw new Error(`Checkout root is not a standalone disposable repository root: ${root}`);
  }

  const remotes = gitText(root, ['remote']).trim();
  if (remotes) {
    throw new Error(`Checkout must have no remotes: ${remotes.split(/\r?\n/).join(', ')}`);
  }
  try {
    const localRemoteCfg = gitText(root, [
      'config',
      '--local',
      '--get-regexp',
      '^(remote\\.|branch\\..*\\.(remote|pushremote))',
    ]).trim();
    if (localRemoteCfg) {
      throw new Error('Checkout has local remote or push configuration');
    }
  } catch (err) {
    const e = err as { status?: number; stdout?: string | Buffer };
    if (e.status !== 1 || String(e.stdout ?? '').trim() !== '') throw err;
  }

  let branch: string;
  try {
    branch = gitText(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']).trim();
  } catch {
    throw new Error(`Detached HEAD; expected branch ${plan.branch}`);
  }
  if (branch !== plan.branch) {
    throw new Error(`Branch mismatch: expected ${plan.branch}, got ${branch}`);
  }

  const status = gitText(root, ['status', '--porcelain=v1', '--untracked-files=all']);
  if (status.length > 0) {
    throw new Error('Working tree is not clean');
  }

  let base: string;
  try {
    base = gitText(root, ['rev-parse', '--verify', '--end-of-options', `${plan.base}^{commit}`]).trim();
  } catch {
    throw new Error(`Pinned base commit not found: ${plan.base}`);
  }
  if (base !== plan.base) {
    throw new Error(`Pinned base mismatch: expected ${plan.base}, got ${base}`);
  }

  let head: string;
  try {
    head = gitText(root, ['rev-parse', '--verify', 'HEAD']).trim();
  } catch {
    throw new Error('Failed to resolve HEAD commit');
  }
  return { root, branch, base, head };
}

export function checkCheckout(plan: Plan, context: WorkerContext = {}): CheckoutCheck {
  assertLimits(plan, context);
  for (const field of CONTEXT_FIELDS) {
    if (context[field] !== undefined && context[field] !== plan[field]) {
      throw new Error(`Context mismatch for ${field}: expected ${plan[field]}, got ${context[field]}`);
    }
  }
  const repo = inspectRepo(plan, context.cwd);
  if (repo.head !== plan.base) {
    throw new Error(`HEAD ${repo.head} does not match pinned base ${plan.base}`);
  }
  return repo;
}

export function collectEvidence(plan: Plan, options: EvidenceOptions = {}): GitEvidence {
  const maxPatchBytes = options.maxPatchBytes ?? MAX_PATCH_BYTES;
  if (!Number.isInteger(maxPatchBytes) || maxPatchBytes <= 0 || maxPatchBytes > MAX_PATCH_BYTES) {
    throw new Error(`maxPatchBytes must be between 1 and ${MAX_PATCH_BYTES}`);
  }

  const repo = inspectRepo(plan, options.cwd);
  const commit = repo.head;
  if (commit === plan.base) {
    throw new Error('HEAD is still at base; expected one commit directly on base');
  }
  const parents = gitText(repo.root, ['rev-list', '--parents', '-n', '1', commit]).trim().split(' ').slice(1);
  if (parents.length !== 1 || parents[0] !== plan.base) {
    throw new Error(`HEAD ${commit} must have single parent ${plan.base}`);
  }

  const raw = gitText(repo.root, [
    '-c', 'core.quotepath=false',
    'diff', '--no-color', '--no-ext-diff', '--no-renames', '--raw', '--no-abbrev', '-z',
    plan.base, commit,
  ]);
  if (!raw) throw new Error('Commit has no changed files');
  const rawParts = raw.split('\0');
  if (rawParts[rawParts.length - 1] === '') rawParts.pop();
  if (rawParts.length % 2 !== 0) throw new Error('Unexpected git diff --raw output');

  const paths: string[] = [];
  for (let i = 0; i < rawParts.length; i += 2) {
    const meta = rawParts[i]!;
    const filePath = rawParts[i + 1]!;
    const match = /^:(\d{6}) (\d{6}) [0-9a-f]{40} [0-9a-f]{40} ([A-Z])$/.exec(meta);
    if (!match) throw new Error(`Unsupported diff entry: ${meta}`);
    const [, oldMode, newMode, status] = match;
    if (!ALLOWED_STATUSES.has(status!) || !ALLOWED_MODES.has(oldMode!) || !ALLOWED_MODES.has(newMode!)) {
      throw new Error(`Unsupported file type or change (${status} ${oldMode}->${newMode}): ${filePath}`);
    }
    const rejection = pathRejection(filePath);
    if (rejection) throw new Error(rejection);
    if (!isApprovedPath(filePath, plan.paths)) {
      throw new Error(`Path outside approved scope: ${filePath}`);
    }
    paths.push(filePath);
  }

  const numstat = gitText(repo.root, [
    '-c', 'core.quotepath=false',
    'diff', '--no-color', '--no-ext-diff', '--no-renames', '--numstat', '-z',
    plan.base, commit,
  ]);
  const statParts = numstat.split('\0');
  if (statParts[statParts.length - 1] === '') statParts.pop();
  for (const entry of statParts) {
    const [added, deleted, filePath] = entry.split('\t');
    if (added === '-' || deleted === '-') {
      throw new Error(`Binary file not allowed: ${filePath ?? ''}`);
    }
  }

  let patchBuf: Buffer;
  try {
    patchBuf = gitBuffer(
      repo.root,
      [
        '-c', 'diff.noprefix=false',
        '-c', 'diff.mnemonicPrefix=false',
        '-c', 'core.quotepath=false',
        'diff', '--no-color', '--no-ext-diff', '--no-renames',
        plan.base, commit,
      ],
      maxPatchBytes + 1024,
    );
  } catch (err) {
    const e = err as { code?: string };
    if (e.code === 'ENOBUFS') throw new Error(`Patch exceeds ${maxPatchBytes} bytes`);
    throw err;
  }
  if (patchBuf.byteLength === 0) throw new Error('Patch is empty');
  if (patchBuf.byteLength > maxPatchBytes) {
    throw new Error(`Patch exceeds ${maxPatchBytes} bytes (${patchBuf.byteLength})`);
  }
  if (patchBuf.includes(0)) throw new Error('Patch contains NUL bytes');

  let patch: string;
  try {
    patch = new TextDecoder('utf-8', { fatal: true }).decode(patchBuf);
  } catch {
    throw new Error('Patch is not valid UTF-8');
  }
  const digest = createHash('sha256').update(patchBuf).digest('hex');

  return {
    root: repo.root,
    branch: repo.branch,
    base: plan.base,
    commit,
    paths,
    patch,
    digest,
    bytes: patchBuf.byteLength,
  };
}

export function buildDelivery(plan: Plan, input: DeliveryInput): DeliveryPayload {
  assertLimits(plan, input);
  assertPlanTerms(plan);
  if (!input.thread || !input.thread.trim()) throw new Error('Delivery thread is required');
  if (input.test !== plan.test) {
    throw new Error(`Test command does not match approved plan test: ${plan.test}`);
  }
  if (!input.summary || !input.summary.trim()) throw new Error('Delivery summary is required');
  if (!input.usage || !input.usage.trim()) throw new Error('Delivery usage is required');

  const evidence = collectEvidence(plan, { cwd: input.cwd, maxPatchBytes: input.maxPatchBytes });
  return {
    data: {
      thread: input.thread,
      base: evidence.base,
      commit: evidence.commit,
      paths: evidence.paths,
      patch: evidence.patch,
      test: input.test,
      summary: input.summary,
      usage: input.usage,
    },
    digest: evidence.digest,
    bytes: evidence.bytes,
  };
}

function readPlanFile(filePath: string): Plan {
  const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as { plan?: Plan } & Partial<Plan>;
  const plan = parsed.plan ?? parsed;
  if (!plan || typeof plan !== 'object' || typeof plan.base !== 'string') {
    throw new Error(`Invalid plan file: ${filePath}`);
  }
  return plan as Plan;
}

function parseFlags(argv: string[]): Record<string, string> {
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith('--') || i + 1 >= argv.length) throw new Error(`Invalid option: ${arg}`);
    flags[arg.slice(2)] = argv[++i]!;
  }
  return flags;
}

function parseNonNegativeNumber(value: string | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined;
  if (!value.trim() || !Number.isFinite(Number(value)) || Number(value) < 0) {
    throw new Error(`--${flag} must be a non-negative number`);
  }
  return Number(value);
}

function runCli(argv: string[]): void {
  const [cmd, planFile, ...rest] = argv;
  if (!cmd || !planFile || (cmd !== 'check' && cmd !== 'deliver')) {
    throw new Error('Usage: worker.ts <check|deliver> <plan-or-run.json> [--flags]');
  }
  const plan = readPlanFile(planFile);
  const flags = parseFlags(rest);
  if (cmd === 'check') {
    const result = checkCheckout(plan, {
      cwd: flags.cwd,
      worker: flags.worker,
      provider: flags.provider,
      model: flags.model,
      account: flags.account,
      mode: flags.mode,
      elapsedMs: parseNonNegativeNumber(flags['elapsed-ms'], 'elapsed-ms'),
    });
    process.stdout.write(JSON.stringify(result) + '\n');
    return;
  }
  if (flags.expected === undefined || !/^\d+$/.test(flags.expected)) {
    throw new Error('--expected must be a non-negative integer');
  }
  const expected = Number(flags.expected);
  const delivery = buildDelivery(plan, {
    thread: flags.thread ?? '',
    test: flags.test ?? '',
    summary: flags.summary ?? '',
    usage: flags.usage ?? '',
    cwd: flags.cwd,
    elapsedMs: parseNonNegativeNumber(flags['elapsed-ms'], 'elapsed-ms'),
  });
  const payload = { expected, request: flags.request ?? randomUUID(), data: delivery.data };
  if (flags.out) {
    writeFileSync(flags.out, JSON.stringify(payload) + '\n', { mode: 0o600, flag: 'wx' });
    process.stdout.write(JSON.stringify({
      out: flags.out,
      request: payload.request,
      commit: delivery.data.commit,
      paths: delivery.data.paths,
      digest: delivery.digest,
      bytes: delivery.bytes,
    }) + '\n');
    return;
  }
  process.stdout.write(JSON.stringify(payload) + '\n');
}

const mainArg = process.argv[1];
if (mainArg) {
  let isMain = false;
  try {
    isMain = realpathSync(mainArg) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    isMain = false;
  }
  if (isMain) {
    try {
      runCli(process.argv.slice(2));
    } catch (err) {
      process.stderr.write(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }) + '\n');
      process.exit(1);
    }
  }
}
