import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { validateConfig, type Config } from './config.js';

export interface Sample {
  runningTasks: number | null;
  subscriptionRemaining: number | null;
  capabilities: string[];
}

export interface ReporterOptions {
  config: Config;
  database: string;
  signal: AbortSignal;
  sample?: () => Promise<Sample>;
  fetch?: typeof fetch;
  onFailure?: (reason: 'sample' | 'delivery' | 'conflict') => void;
}

function metrics({ runningTasks, subscriptionRemaining, capabilities }: Sample): Sample {
  if ((runningTasks !== null && (!Number.isInteger(runningTasks) || runningTasks < 0 || runningTasks > 10000)) ||
      (subscriptionRemaining !== null && (!Number.isFinite(subscriptionRemaining) ||
        subscriptionRemaining < 0 || subscriptionRemaining > 100)) ||
      !Array.isArray(capabilities) || capabilities.length > 16 ||
      new Set(capabilities).size !== capabilities.length ||
      [...capabilities].some(c => typeof c !== 'string' || !/^[a-z][a-z0-9._-]{0,47}$/.test(c))) {
    throw Error('Invalid sample');
  }
  return { runningTasks, subscriptionRemaining, capabilities: [...capabilities] };
}

async function pause(ms: number, signal: AbortSignal) {
  try {
    await sleep(ms, undefined, { signal });
  } catch (error) {
    if (!signal.aborted) throw error;
  }
}

async function deliver(options: ReporterOptions, config: Config, sequence: number, sample: Sample) {
  const { signal } = options;
  const { machine, installation, origin, token } = config;
  const sentAt = Date.now();
  const body = JSON.stringify({ machine, installation, sequence, sentAt, ...sample });
  for (const delay of [0, 500, 1500]) {
    if (delay) await pause(delay, signal);
    if (signal.aborted || Math.abs(Date.now() - sentAt) >= 25000) return;
    let status = 0;
    try {
      const response = await (options.fetch ?? fetch)(new URL('/fleet/heartbeat', origin), {
        method: 'POST', redirect: 'manual', credentials: 'omit',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body, signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]),
      });
      status = response.status;
      if (status === 200) {
        const ack = await response.json() as Record<string, unknown>;
        if (ack.machine === machine && ack.sequence === sequence && Number.isSafeInteger(ack.receivedAt)) return;
      } else {
        void response.body?.cancel().catch(() => {});
      }
    } catch {
      // A lost receipt can mean the hub already committed this exact body.
      if (signal.aborted) return;
    }
    if (status === 409) return options.onFailure?.('conflict');
    if (status && status !== 200 && status < 500 && status !== 408 && status !== 429) {
      throw Error(status === 401 || status === 403 ? 'Heartbeat unauthorized' : 'Heartbeat rejected');
    }
  }
  options.onFailure?.('delivery');
}

export async function runReporter(options: ReporterOptions): Promise<void> {
  const config = validateConfig(options.config);
  const { signal, sample } = options;
  const db = new DatabaseSync(options.database);
  try {
    db.exec(`PRAGMA busy_timeout=3000;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS counters (
        installation TEXT PRIMARY KEY, sequence INTEGER NOT NULL CHECK(sequence BETWEEN 1 AND 9007199254740991)
      ) STRICT`);
    // Each standalone statement commits before the network request, even across processes.
    const reserve = db.prepare(`INSERT INTO counters VALUES (?, 1)
      ON CONFLICT(installation) DO UPDATE SET sequence = sequence + 1 RETURNING sequence`);
    while (!signal.aborted) {
      const start = performance.now();
      let data: Sample | undefined;
      try {
        data = sample ? metrics(await sample()) :
          { runningTasks: null, subscriptionRemaining: null, capabilities: [] };
      } catch {
        options.onFailure?.('sample');
      }
      if (signal.aborted) break;
      if (data) {
        const sequence = reserve.all(config.installation)[0].sequence as number;
        await deliver(options, config, sequence, data);
      }
      await pause(Math.max(0, 15000 - (performance.now() - start)), signal);
    }
  } finally {
    db.close();
  }
}
