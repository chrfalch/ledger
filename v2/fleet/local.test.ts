import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { HeartbeatHub } from './hub.js';
import { runLocalReporter } from './local.js';

test('local reports use the bound hub enrollment and stop on revocation', { timeout: 3000 }, async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const hub = new HeartbeatHub(db);
  const { installation, token } = hub.enroll('m5-1', 'local-m5-1', 60);
  const config = { origin: 'https://mini.example.ts.net:8445', machine: 'm5-1', installation, token } as const;
  const controller = new AbortController();
  const metrics = { runningTasks: 2, subscriptionRemaining: 30, capabilities: ['codex.quota'] };
  const options = { config, database: ':memory:', signal: controller.signal, sample: async () => metrics };
  const running = runLocalReporter(hub, options);
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  await running;
  assert.deepEqual(hub.machines(), [{ id: 'm5-1', lastSeen: hub.machines()[0]?.lastSeen, ...metrics }]);
  hub.revoke(installation);
  await assert.rejects(runLocalReporter(hub, { ...options, signal: AbortSignal.timeout(1500) }), /unauthorized/);
  assert.deepEqual(hub.machines(), []);
});
