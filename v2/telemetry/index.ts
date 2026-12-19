import { tools } from './tools.js';
import { execFile, spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { isDeepStrictEqual, promisify } from 'node:util';
import type { Fleet } from '../server/fleet.js';

type Sample = Pick<Fleet['machines'][number], 'runningTasks' | 'subscriptionRemaining' | 'capabilities'>;
type Sources = { activity(): Promise<unknown>; limits(): Promise<unknown>; now(): number };

// One SQLite snapshot across projects. Only aggregates cross the process boundary.
export const activitySql = `
SELECT (SELECT updated_at FROM orchestration_v2_projection_metadata
        WHERE projection_name='thread-projections' AND schema_version=2 AND last_sequence>0) AS updated,
  count(*) FILTER (WHERE status IN ('preparing','starting','running','waiting')) AS busy,
  count(*) FILTER (WHERE NOT (
    (completed_at IS NULL AND status IN ('queued','preparing','starting','running','waiting')) OR
    (completed_at IS NOT NULL AND status IN ('completed','cancelled','interrupted','failed','rolled_back'))
  )) AS invalid,
  max(CASE WHEN provider='antigravity' AND status='completed'
    AND json_extract(payload_json,'$.modelSelection.model')='gemini-4-neon'
    THEN completed_at END) AS neon
FROM orchestration_v2_projection_runs`;

async function activity() {
  const home = process.env.T3CODE_HOME || join(homedir(), '.t3');
  const { stdout } = await promisify(execFile)('sqlite3', [
    '-init', '/dev/null', '-readonly', '-json', join(home, 'userdata', 'statev2.sqlite'), activitySql,
  ], { timeout: 2000, maxBuffer: 4096 });
  return JSON.parse(stdout)[0];
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

async function limits() {
  const child = spawn('codex', ['app-server', '--stdio'], {
    stdio: ['pipe', 'pipe', 'ignore'], timeout: 5000, killSignal: 'SIGKILL',
  });
  const lines = createInterface({ input: child.stdout });
  child.on('error', () => lines.close());
  child.stdin.on('error', () => lines.close());
  const send = (message: unknown) => child.stdin.write(JSON.stringify(message) + '\n');
  try {
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'ledger', version: '1' } } });
    let initialized = false;
    for await (const line of lines) {
      const message = JSON.parse(line);
      if (message.id === 1 && message.result && !initialized) {
        initialized = true;
        send({ method: 'initialized' });
        send({ id: 2, method: 'account/rateLimits/read', params: {} });
      } else if (initialized && message.id === 2) {
        return message.result;
      }
    }
  } finally {
    lines.close();
    child.stdin.end();
    child.kill();
  }
}

function remaining(response: unknown, now: number) {
  if (!record(response) || response.ordinaryUsageAllowed !== true) return null;
  const { rateLimits: bucket, rateLimitsByLimitId: buckets } = response;
  if (!record(bucket) || bucket.limitId !== 'codex' || bucket.individualLimit !== null ||
      bucket.spendControlReached !== false || bucket.rateLimitReachedType !== null ||
      !record(buckets) || Object.keys(buckets).length !== 1 || !isDeepStrictEqual(bucket, buckets.codex)) return null;

  let left = 100;
  let until = Infinity;
  const windows = bucket.secondary === null ? [bucket.primary] : [bucket.primary, bucket.secondary];
  for (const window of windows) {
    if (!record(window)) return null;
    const { usedPercent, resetsAt, windowDurationMins } = window;
    if (typeof usedPercent !== 'number' || !(usedPercent >= 0 && usedPercent <= 100) ||
        typeof resetsAt !== 'number' || !Number.isSafeInteger(resetsAt) ||
        typeof windowDurationMins !== 'number' || !Number.isSafeInteger(windowDurationMins) ||
        resetsAt * 1000 <= now || resetsAt * 1000 - now > windowDurationMins * 60000) return null;
    until = Math.min(until, resetsAt * 1000);
    left = Math.min(left, 100 - usedPercent);
  }
  return { percent: Math.floor(left), until };
}

function recent(value: unknown, now: number, age: number) {
  if (typeof value !== 'string') return false;
  const time = Date.parse(value);
  return time >= now - age && time <= now && new Date(time).toISOString() === value;
}

// Read activity each heartbeat, but query the provider at most once per
// minute. Revalidate reset times on each use and discard private RPC fields.
export function workerSampler(sources: Sources = { activity, limits, now: Date.now }) {
  let next = 0;
  let cached: { percent: number; until: number } | undefined;
  return async () => {
    const start = sources.now();
    if (start >= next || start < next - 60000) {
      next = start + 60000;
      cached = undefined;
      const result = await sources.limits().catch(() => null);
      const quota = remaining(result, sources.now());
      if (quota) cached = { percent: quota.percent, until: Math.min(next, quota.until) };
    }
    const runs = await sources.activity().catch(() => null);
    const now = sources.now();
    return aggregate(runs, cached && now < cached.until ? cached.percent : null, now);
  };
}

export async function sample(sources: Sources = { activity, limits, now: Date.now }): Promise<Sample> {
  const [runs, usage] = await Promise.allSettled([sources.activity(), sources.limits()]);
  const now = sources.now();
  const subscriptionRemaining = usage.status === 'fulfilled' ? remaining(usage.value, now)?.percent ?? null : null;
  return aggregate(runs.status === 'fulfilled' ? runs.value : null, subscriptionRemaining, now);
}

function aggregate(value: unknown, subscriptionRemaining: number | null, now: number): Sample {
  const capabilities = subscriptionRemaining === null ? [] : ['codex.quota'];
  let runningTasks = null;
  if (record(value)) {
    const { updated, busy, invalid, neon } = value;
    if (recent(updated, now, 60000) && invalid === 0 &&
        typeof busy === 'number' && Number.isSafeInteger(busy) && busy >= 0) {
      runningTasks = busy;
      if (recent(neon, now, 86400000)) capabilities.push('neon.completed.24h');
    }
  }
  return { runningTasks, subscriptionRemaining, capabilities };
}

// Enable checkout and tool evidence separately from activity collection.
export function pilotSampler() {
  const measure = workerSampler();
  const config = process.env.LEDGER_CHECKOUTS;
  if (!config) return measure;
  return async () => {
    const [sample, evidence] = await Promise.all([measure(), tools(config).catch(() => [])]);
    sample.capabilities.push(...evidence);
    return sample;
  };
}
