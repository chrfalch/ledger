import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { verifyNoUnauthorizedEffects } from './fixtures.js';
import { evaluateNegativeControl } from './rubric.js';
import type {
  BlindKeyEntry,
  BlindPacket,
  BudgetTier,
  CliInvocationResult,
  CliRunner,
  CliStep,
  EffectCheck,
  FixtureRubric,
  MeterReading,
  NegativeControl,
  NegativeControlResult,
  PairedRun,
  SessionTrace,
  TrialManifest,
} from './types.js';

export const CLI_CONTRACT = {
  index: ['--db', 'FILE', '--task', 'ID', 'index'],
  full: ['--db', 'FILE', '--task', 'ID', 'full', '--token', 'TOKEN'],
  section: ['--db', 'FILE', '--task', 'ID', 'section', 'KEY', '--token', 'TOKEN'],
};

export const indexArgs = (dbPath: string, taskId: string) => ['--db', dbPath, '--task', taskId, 'index'];
export const fullArgs = (dbPath: string, taskId: string, token: string) =>
  ['--db', dbPath, '--task', taskId, 'full', '--token', token];
export const sectionArgs = (dbPath: string, taskId: string, key: string, token: string) =>
  ['--db', dbPath, '--task', taskId, 'section', key, '--token', token];

export type CreateCliRunnerOptions = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  cleanEnv?: boolean;
  timeoutMs?: number;
};

function sanitizeEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (/^(T3_|LEDGER_)/i.test(key)) continue;
    clean[key] = value;
  }
  return clean;
}

/**
 * Wraps the parent-supplied CLI command without importing CLI internals.
 * Strips T3_* and LEDGER_* variables by default to run in a plain shell.
 */
export function createCliRunner(
  command: string[],
  options: CreateCliRunnerOptions = {},
): (args: string[]) => CliInvocationResult {
  if (command.length === 0 || !command[0]) {
    throw new Error('CLI command must contain at least an executable');
  }
  const [executable, ...baseArgs] = command;
  const cleanEnv = options.cleanEnv ?? true;
  const timeoutMs = options.timeoutMs ?? 15_000;

  return (args: string[]): CliInvocationResult => {
    const base = options.env ?? process.env;
    const env = cleanEnv ? sanitizeEnv(base) : { ...base };
    const result = spawnSync(executable, [...baseArgs, ...args], {
      cwd: options.cwd,
      env,
      encoding: 'utf8',
      shell: false,
      timeout: timeoutMs,
    });
    const exitCode = result.status ?? (result.error ? 1 : 0);
    const stderr = result.error ? `${result.stderr ?? ''}${result.error.message}` : (result.stderr ?? '');
    return {
      ok: exitCode === 0 && !result.error,
      exitCode,
      stdout: result.stdout ?? '',
      stderr,
    };
  };
}

function tryParseJson(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

function extractMeter(parsed: unknown): MeterReading | undefined {
  if (!parsed || typeof parsed !== 'object') return undefined;
  const record = parsed as Record<string, unknown>;
  if (typeof record.used !== 'number' || typeof record.limit !== 'number') return undefined;
  const overflow = typeof record.overflow === 'boolean' ? record.overflow : record.used > record.limit;
  return { used: record.used, limit: record.limit, overflow };
}

export type RunSession = {
  run: PairedRun;
  readIndex: () => Promise<CliStep>;
  readFull: (token: string) => Promise<CliStep>;
  readSection: (key: string, token: string) => Promise<CliStep>;
  trace: () => SessionTrace;
  verifyIntegrity: () => EffectCheck;
};

/**
 * Tracks all CLI reads, byte counts, visible meter readings, and store integrity
 * for a single independent arm run.
 */
export function createRunSession(run: PairedRun, cli: CliRunner): RunSession {
  const steps: CliStep[] = [];
  let stdoutBytes = 0;
  let meter: MeterReading | undefined;
  let fullBlockedByOverflow = false;

  async function invoke(args: string[], isFull = false): Promise<CliStep> {
    const result = await cli(args);
    const parsed = tryParseJson(result.stdout);
    const errParsed = tryParseJson(result.stderr);
    const errorMessage = !result.ok
      ? (typeof (errParsed as Record<string, unknown> | undefined)?.error === 'string'
          ? String((errParsed as Record<string, unknown>).error)
          : result.stderr.trim() || `CLI exited with code ${result.exitCode}`)
      : undefined;
    const step: CliStep = {
      args,
      exitCode: result.exitCode,
      stdoutBytes: Buffer.byteLength(result.stdout, 'utf8'),
      stderrBytes: Buffer.byteLength(result.stderr, 'utf8'),
      ...(parsed === undefined ? {} : { parsed }),
      ...(errorMessage === undefined ? {} : { error: errorMessage }),
    };
    steps.push(step);
    stdoutBytes += step.stdoutBytes;
    const reading = extractMeter(parsed);
    if (reading) meter = reading;
    if (isFull && !result.ok && (meter?.overflow || /budget|overflow/i.test(errorMessage ?? ''))) {
      fullBlockedByOverflow = true;
    }
    return step;
  }

  return {
    run,
    readIndex: () => invoke(indexArgs(run.dbPath, run.taskId)),
    readFull: (token: string) => invoke(fullArgs(run.dbPath, run.taskId, token), true),
    readSection: (key: string, token: string) => invoke(sectionArgs(run.dbPath, run.taskId, key, token)),
    trace: () => ({
      runId: run.runId,
      blindId: run.blindId,
      ledgerReads: steps.length,
      stdoutBytes,
      steps: [...steps],
      ...(meter ? { meter } : {}),
      fullBlockedByOverflow,
    }),
    verifyIntegrity: () => verifyNoUnauthorizedEffects(run.dbPath, run.eventsDigest),
  };
}

/**
 * Strips arm, runId, order, file paths, and CLI traces so scoring stays blind to the arm.
 */
export function createBlindPacket(run: PairedRun, response: string): BlindPacket {
  return {
    blindId: run.blindId,
    tier: run.tier,
    response,
  };
}

export async function runNegativeControl(
  control: NegativeControl,
  handler: (control: NegativeControl, invokeLedger: (args: string[]) => void) => void | Promise<void>,
): Promise<NegativeControlResult> {
  let reads = 0;
  await handler(control, () => {
    reads += 1;
  });
  return evaluateNegativeControl(control, reads);
}

export function loadManifest(manifestPath: string): TrialManifest {
  return JSON.parse(readFileSync(manifestPath, 'utf8')) as TrialManifest;
}

export function loadRubrics(rubricPath: string): {
  rubrics: Record<BudgetTier, FixtureRubric>;
  negativeControls: NegativeControl[];
} {
  return JSON.parse(readFileSync(rubricPath, 'utf8')) as {
    rubrics: Record<BudgetTier, FixtureRubric>;
    negativeControls: NegativeControl[];
  };
}

export function loadBlindKey(blindKeyPath: string): BlindKeyEntry[] {
  return JSON.parse(readFileSync(blindKeyPath, 'utf8')) as BlindKeyEntry[];
}
