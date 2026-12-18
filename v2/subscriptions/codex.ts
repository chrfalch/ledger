// Standalone for a read-only probe on machines without a Ledger checkout.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import type { Binding } from './pick.js';

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function label(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value);
}
function account(value: unknown) {
  if (!object(value) || !object(value.account) || value.account.type !== 'chatgpt' ||
      !label(value.userId) || !object(value.workspaceRouting) || !label(value.workspaceRouting.chatgptAccountId) ||
      !label(value.account.planType) || value.account.planType === 'unknown') return null;
  return { user: value.userId, workspace: value.workspaceRouting.chatgptAccountId, plan: value.account.planType };
}

export function codexObservation(machine: string, at: number, before: unknown, limits: unknown, after: unknown) {
  const identity = account(before);
  if (!label(machine) || !Number.isSafeInteger(at) || at < 0 || !identity ||
      !isDeepStrictEqual(identity, account(after)) || !object(limits) || limits.accountId !== identity.workspace ||
      typeof limits.ordinaryUsageAllowed !== 'boolean') return null;
  const bucket = limits.rateLimits;
  if (!object(bucket) || bucket.limitId !== 'codex' || bucket.planType !== identity.plan ||
      !isDeepStrictEqual(limits.rateLimitsByLimitId, { codex: bucket }) ||
      bucket.individualLimit !== null || typeof bucket.spendControlReached !== 'boolean') return null;

  // Only accept a reading that remains within the same windows for the
  // entire placement freshness interval, including transport time.
  const validUntil = at + 60_000;
  let remaining = limits.ordinaryUsageAllowed && !bucket.spendControlReached &&
    bucket.rateLimitReachedType === null ? 100 : 0;
  for (const window of bucket.secondary === null ? [bucket.primary] : [bucket.primary, bucket.secondary]) {
    if (!object(window)) return null;
    const { usedPercent, resetsAt, windowDurationMins } = window;
    if (typeof usedPercent !== 'number' || !(usedPercent >= 0 && usedPercent <= 100) ||
        typeof resetsAt !== 'number' || !Number.isSafeInteger(resetsAt) ||
        typeof windowDurationMins !== 'number' || !Number.isSafeInteger(windowDurationMins) ||
        resetsAt * 1000 <= validUntil || resetsAt * 1000 - at > windowDurationMins * 60_000) return null;
    remaining = Math.min(remaining, Math.floor(100 - usedPercent));
  }
  // One conservative pool per workspace, even if several seats share it.
  const fingerprint = createHash('sha256').update('ledger:codex:workspace:v1\0' + identity.workspace).digest('hex');
  return { machine, instance: 'codex-cli', provider: 'codex', subscription: 'codex-' + fingerprint,
    at, remaining, validUntil };
}

export function matchesCodexBinding(expected: Binding, sample: ReturnType<typeof codexObservation>, now: number) {
  return !!sample && Number.isSafeInteger(now) && sample.at <= now && now < sample.validUntil &&
    sample.validUntil === sample.at + 60_000 && sample.machine === expected.machine &&
    sample.instance === expected.instance && sample.provider === expected.provider &&
    sample.subscription === expected.subscription;
}

export async function sampleCodex(machine: string) {
  if (!label(machine)) return null;
  const child = spawn('codex', ['app-server', '--stdio'], {
    stdio: ['pipe', 'pipe', 'ignore'], timeout: 10_000, killSignal: 'SIGKILL',
  });
  const lines = createInterface({ input: child.stdout });
  child.on('error', () => lines.close());
  child.stdin.on('error', () => lines.close());
  const send = (message: unknown) => child.stdin.write(JSON.stringify(message) + '\n');
  const at = Date.now();
  try {
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'ledger', version: '1' },
      capabilities: { experimentalApi: true } } });
    let expected = 1;
    let before: unknown, limits: unknown;
    for await (const line of lines) {
      const message = JSON.parse(line);
      if (expected > 2 && message.method === 'account/updated') return null;
      if (message.id === undefined) continue;
      if (message.id !== expected || message.error || !message.result || message.method) return null;
      if (expected === 1) send({ method: 'initialized' });
      if (expected === 2) before = message.result;
      if (expected === 3) limits = message.result;
      if (expected === 4) return codexObservation(machine, at, before, limits, message.result);
      expected++;
      send(expected === 3 ? { id: expected, method: 'account/rateLimits/read', params: { excludeResetCreditDetails: true } }
        : { id: expected, method: 'account/read', params: { refreshToken: false } });
    }
  } catch {
    // Never propagate a raw provider error or malformed response.
    return null;
  } finally {
    lines.close();
    child.stdin.end();
    child.kill();
  }
  return null;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = process.argv.length === 3 ? await sampleCodex(process.argv[2]).catch(() => null) : null;
  if (result) console.log(JSON.stringify(result));
  else {
    console.error('Codex CLI binding unavailable. Expected MACHINE and a verified ChatGPT quota snapshot.');
    process.exitCode = 1;
  }
}
