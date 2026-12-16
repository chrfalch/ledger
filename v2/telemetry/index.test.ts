import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { activitySql, sample, workerSampler } from './index.js';

const now = Date.UTC(2026, 11, 16);
const iso = (offset = 0) => new Date(now + offset).toISOString();
const runs = { updated: iso(), busy: 0, invalid: 0, neon: iso(-5000) };
const primary = { usedPercent: 25, resetsAt: now / 1000 + 60, windowDurationMins: 300 };
function usage(overrides = {}) {
  const bucket = {
    limitId: 'codex', primary, secondary: null, individualLimit: null,
    spendControlReached: false, rateLimitReachedType: null, ...overrides,
  };
  return { ordinaryUsageAllowed: true, accountId: 'private', rateLimits: bucket, rateLimitsByLimitId: { codex: bucket } };
}
function read(activity: unknown, limits: unknown) {
  return sample({ now: () => now, activity: async () => activity, limits: async () => limits });
}

test('only approved fields and labels escape, with the tightest Codex window', async () => {
  assert.deepEqual(await read({ ...runs, title: 'private' }, usage({ secondary: { ...primary, usedPercent: 90 } })), {
    runningTasks: 0, subscriptionRemaining: 10, capabilities: ['codex.quota', 'neon.completed.24h'],
  });
  assert.equal((await read(null, usage({ primary: { ...primary, usedPercent: 100 } }))).subscriptionRemaining, 0);
});

test('stale, future, malformed and inconsistent projections never imply idle', async () => {
  for (const patch of [{ updated: iso(-60001) }, { updated: iso(1) }, { updated: null },
    { busy: -1 }, { busy: 0.5 }, { invalid: 1 }]) {
    assert.deepEqual(await read({ ...runs, ...patch }, usage()), {
      runningTasks: null, subscriptionRemaining: 75, capabilities: ['codex.quota'],
    });
  }
});

test('expired, ambiguous, blocked or malformed limits fail closed independently', async () => {
  for (const response of [null, usage({ secondary: {} }), usage({ spendControlReached: true }),
    usage({ individualLimit: {} }), usage({ primary: { ...primary, resetsAt: now / 1000 } }),
    usage({ primary: { ...primary, usedPercent: -1 } }), { ...usage(), ordinaryUsageAllowed: false },
    { ...usage(), rateLimitsByLimitId: { ...usage().rateLimitsByLimitId, another: {} } }]) {
    assert.deepEqual(await read({ ...runs, neon: iso(-86400001) }, response), {
      runningTasks: 0, subscriptionRemaining: null, capabilities: [],
    });
  }
});

test('source errors are never forwarded', async () => {
  const fail = async () => { throw Error('private'); };
  assert.deepEqual(await sample({ now: () => now, activity: fail, limits: fail }), {
    runningTasks: null, subscriptionRemaining: null, capabilities: [],
  });
});

test('SQL aggregates across projects and flags unknown states', t => {
  const result = spawnSync('sqlite3', ['-init', '/dev/null', '-json', ':memory:', `
    CREATE TABLE orchestration_v2_projection_metadata(projection_name,schema_version,last_sequence,updated_at);
    INSERT INTO orchestration_v2_projection_metadata VALUES ('thread-projections',2,1,'${iso()}');
    CREATE TABLE orchestration_v2_projection_runs(status,completed_at,provider,payload_json);
    INSERT INTO orchestration_v2_projection_runs VALUES
      ('queued',NULL,NULL,NULL),('starting',NULL,NULL,NULL),('preparing',NULL,NULL,NULL),
      ('waiting',NULL,NULL,NULL),('running',NULL,NULL,NULL),('new',NULL,NULL,NULL),
      ('completed','${iso(-5000)}','antigravity','{"modelSelection":{"model":"gemini-4-neon"}}');
    ${activitySql}`], { encoding: 'utf8' });
  if ((result.error as NodeJS.ErrnoException)?.code === 'ENOENT') return t.skip('sqlite3 unavailable');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), [{ ...runs, busy: 4, invalid: 1 }]);
});

test('missing executables resolve to unknown', { timeout: 1000 }, async () => {
  const path = process.env.PATH;
  try {
    process.env.PATH = '/dev/null';
    assert.deepEqual(await sample(), { runningTasks: null, subscriptionRemaining: null, capabilities: [] });
  } finally {
    if (path === undefined) delete process.env.PATH;
    else process.env.PATH = path;
  }
});

test('heartbeats refresh activity independently and drop cached quota at reset or failure', async () => {
  let elapsed = 0;
  let calls = 0;
  const measure = workerSampler({
    now: () => now + elapsed,
    activity: async () => ({ ...runs, updated: iso(elapsed), busy: elapsed / 1000 }),
    limits: async () => ++calls === 1 ? usage({ primary: { ...primary, resetsAt: now / 1000 + 20 } }) : null,
  });
  assert.equal((await measure()).subscriptionRemaining, 75);
  elapsed = 15000;
  assert.deepEqual(await measure(), { runningTasks: 15, subscriptionRemaining: 75,
    capabilities: ['codex.quota', 'neon.completed.24h'] });
  elapsed = 30000;
  assert.equal((await measure()).subscriptionRemaining, null);
  assert.equal(calls, 1);
  elapsed = 60000;
  assert.equal((await measure()).subscriptionRemaining, null);
  assert.equal(calls, 2);
});
