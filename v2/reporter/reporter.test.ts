import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readConfig, validateConfig } from './config.js';
import { workerSampler } from '../telemetry/index.js';
import { runReporter } from './index.js';

const config = {
  machine: 'm5-1', installation: 'a2bbed11-b038-4726-a41c-7363365b62f5',
  origin: 'https://mini.example.ts.net:8445', token: 'a'.repeat(64),
} as const;

function directory(t: test.TestContext) {
  const path = mkdtempSync(join(tmpdir(), 'heartbeat-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

test('only private regular config files and HTTPS Serve origins', t => {
  const path = join(directory(t), 'config');
  writeFileSync(path, JSON.stringify(config), { mode: 0o600 });
  assert.deepEqual(readConfig(path), config);
  symlinkSync(path, path + '.link');
  assert.throws(() => readConfig(path + '.link'));
  chmodSync(path, 0o640);
  assert.throws(() => readConfig(path));
  for (const origin of ['http://mini.example.ts.net', 'https://example.com', 'https://user@mini.example.ts.net',
    config.origin + '/path', config.origin + '?', config.origin + '#', 'https://mini.example.ts.net.evil.org']) {
    assert.throws(() => validateConfig({ ...config, origin }));
  }
});

test('interrupted receipt retries identical bytes and restart skips an unacknowledged sequence',
  { timeout: 4000 }, async t => {
    const database = join(directory(t), 'state.db');
    const requests: Request[] = [];
    let samples = 0;
    const first = new AbortController();
    await runReporter({
      config, database, signal: first.signal,
      sample: async () => ({ runningTasks: ++samples, subscriptionRemaining: 52.5, capabilities: ['machine.note'], private: 'omit' }),
      fetch: async (url, init) => {
        requests.push(new Request(url, init));
        if (requests.length === 1) return new Response(new ReadableStream({
          start(controller) { controller.error(Error('lost reply')); },
        }));
        first.abort();
        throw Error('interrupted');
      },
    });
    assert.equal(samples, 1);
    assert.equal(requests.length, 2);
    const [request, retry] = requests;
    assert.equal(request.url, config.origin + '/fleet/heartbeat');
    assert.equal(request.method, 'POST');
    assert.equal(request.redirect, 'manual');
    assert.equal(request.credentials, 'omit');
    assert.equal(request.headers.get('authorization'), 'Bearer ' + config.token);
    assert.equal(request.headers.get('content-type'), 'application/json');
    assert.equal(request.headers.has('origin'), false);
    const body = await request.text();
    assert.equal(await retry.text(), body);
    const report = JSON.parse(body);
    assert.deepEqual(report, { machine: config.machine, installation: config.installation,
      sequence: 1, sentAt: report.sentAt, runningTasks: 1, subscriptionRemaining: 52.5, capabilities: ['machine.note'] });

    const second = new AbortController();
    let presence: Record<string, unknown> = {};
    await runReporter({ config, database, signal: second.signal, fetch: async (_, init) => {
      presence = JSON.parse(String(init?.body));
      second.abort();
      return Response.json({ machine: config.machine, sequence: 2, receivedAt: Date.now() });
    } });
    assert.deepEqual(presence, { machine: config.machine, installation: config.installation,
      sequence: 2, sentAt: presence.sentAt, runningTasks: null, subscriptionRemaining: null, capabilities: [] });
  });

test('unauthorized and redirect responses stop immediately without exposing credentials', async () => {
  for (const status of [401, 403, 307]) {
    let attempts = 0;
    await assert.rejects(runReporter({ config, database: ':memory:', signal: new AbortController().signal,
      fetch: async () => {
        attempts++;
        return new Response(config.token, { status, headers: { Location: 'https://example.com' } });
      },
    }), { message: status === 307 ? 'Heartbeat rejected' : 'Heartbeat unauthorized' });
    assert.equal(attempts, 1);
  }
});

test('slow request never overlaps another tick and shutdown cancels it', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const controller = new AbortController();
  let attempts = 0;
  const running = runReporter({ config, database: ':memory:', signal: controller.signal,
    fetch: async (_, init) => {
      attempts++;
      return new Promise<Response>((_, reject) => init!.signal!.addEventListener('abort', () => reject(Error())));
    },
  });
  t.mock.timers.tick(45000);
  assert.equal(attempts, 1);
  controller.abort();
  await running;
  assert.equal(attempts, 1);
});

test('storage outages stop after three attempts', { timeout: 4000 }, async () => {
  const controller = new AbortController();
  let attempts = 0;
  await runReporter({ config, database: ':memory:', signal: controller.signal,
    fetch: async () => {
      attempts++;
      return new Response(null, { status: 503 });
    },
    onFailure(reason) {
      assert.equal(reason, 'delivery');
      controller.abort();
    },
  });
  assert.equal(attempts, 3);
});

test('reporter accepts telemetry identifiers without sending raw provider metadata', { timeout: 3000 }, async () => {
  const controller = new AbortController();
  const now = Date.now();
  const bucket = { limitId: 'codex', individualLimit: null, spendControlReached: false,
    rateLimitReachedType: null, secondary: null,
    primary: { usedPercent: 42, windowDurationMins: 60, resetsAt: Math.floor(now / 1000) + 600 } };
  const sample = workerSampler({
    now: () => now,
    activity: async () => ({ updated: new Date(now).toISOString(), busy: 2, invalid: 0, neon: new Date(now).toISOString() }),
    limits: async () => ({ ordinaryUsageAllowed: true, rateLimits: bucket, rateLimitsByLimitId: { codex: bucket }, accountId: 'private' }),
  });
  let sent: Record<string, unknown> = {};
  await runReporter({ config, sample, database: ':memory:', signal: controller.signal,
    onFailure: () => controller.abort(),
    fetch: async (_, init) => {
      sent = JSON.parse(String(init?.body));
      controller.abort();
      return Response.json({ machine: config.machine, sequence: 1, receivedAt: now });
    },
  });
  assert.deepEqual(sent, { machine: config.machine, installation: config.installation, sequence: 1,
    sentAt: sent.sentAt, runningTasks: 2, subscriptionRemaining: 58,
    capabilities: ['codex.quota', 'neon.completed.24h'] });
});
