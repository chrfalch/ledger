import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture } from './fixture.js';
import { cliStart, rehearse } from './run.js';

test('separate starts and overlapping requests on three fresh journals', async () => {
  const trials = await rehearse();
  assert.deepEqual(trials.map(t => t.mode), ['cli', 'canvas', 'race']);
  assert.equal(new Set(trials.map(t => t.responses[0].task)).size, 3);
  for (const trial of trials) {
    assert.equal(trial.responses.filter(r => r.state === 'queued').length, 1);
    assert.equal(trial.manualSteps.length, trial.mode === 'race' ? 2 : 1);
    for (const r of trial.responses) {
      assert.ok(r.elapsedMs >= 0 && r.serviceMs >= 0 && r.gateMs >= 0);
      assert.equal(r.task, trial.responses[0].task);
    }
  }
});

test('foreign origin and wrong control refused, CLI retries one operation', async t => {
  const server = await fixture('cli');
  t.after(server.close);
  assert.equal((await fetch(server.url + 'cli', { method: 'POST', headers: { Origin: 'https://example.org' } })).status, 403);
  assert.equal((await fetch(server.url + 'canvas', { method: 'POST' })).status, 404);
  assert.deepEqual(server.snapshot(), []);
  const first = await cliStart(server.url);
  assert.equal((await cliStart(server.url)).operation, first.operation);
  assert.deepEqual(server.snapshot().map(r => r.state), ['queued']);
});

test('race waits for both controls before granting either request', async t => {
  const server = await fixture('race');
  t.after(server.close);
  const first = fetch(server.url + 'cli', { method: 'POST' });
  const deadline = Date.now() + 3000;
  while (!server.snapshot().length && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.deepEqual(server.snapshot().map(r => r.state), ['registered']);
  const second = fetch(server.url + 'canvas', { method: 'POST' });
  const results = await Promise.all([first, second].map(async pending => (await pending).json()));
  assert.deepEqual(results.map(r => r.state).sort(), ['queued', 'registered']);
});
