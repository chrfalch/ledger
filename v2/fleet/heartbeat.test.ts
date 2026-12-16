import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { readFleet } from '../server/fleet.js';
import { HeartbeatHub, Rejected } from './hub.js';
import { startHeartbeatServer } from './http.js';

const host = 'hub.example.ts.net:8445';
const login = 'pilot@example.test';
const start = 1_800_000_000_000;
const event = { id: 'pilot', at: start - 500, from: 'm5-1', to: 'm5-2', state: 'delivered' };

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'heartbeat-'));
  const output = join(dir, 'output');
  mkdirSync(output);
  const file = join(output, 'fleet.json');
  const database = join(dir, 'heartbeats.sqlite');
  writeFileSync(file, JSON.stringify({ machines: [], events: [{ ...event, token: 'private' }] }));
  let now = start;
  let db = new DatabaseSync(database);
  let hub = new HeartbeatHub(db, () => now);
  const first = hub.enroll('m5-1', login, 120);
  const second = hub.enroll('m5-2', login, 120);
  const report = { machine: first.machine, installation: first.installation, sequence: 1, sentAt: now - 10 };
  const headers = { host, 'tailscale-user-login': login, authorization: 'Bearer ' + first.token,
    'content-type': 'application/json' };
  let server = await startHeartbeatServer(hub, file, host);
  t.after(async () => {
    await server.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  async function restart() {
    await server.close();
    db.close();
    db = new DatabaseSync(database);
    hub = new HeartbeatHub(db, () => now);
    server = await startHeartbeatServer(hub, file, host);
  }
  function send(value: unknown, extra: Record<string, string | string[]> = {},
    path = '/fleet/heartbeat', method = 'POST', chunked = false) {
    return new Promise<{ status: number; data: unknown }>((resolve, reject) => {
      const req = request({ hostname: '127.0.0.1', port: server.port, method, path,
        headers: { ...headers, ...extra } }, res => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { data += chunk; });
        res.on('end', () => resolve({ status: res.statusCode!, data: JSON.parse(data) }));
      });
      req.on('error', reject);
      if (chunked) req.write(' ');
      req.end(Buffer.isBuffer(value) ? value : JSON.stringify(value));
    });
  }
  return { first, second, output, file, report, send, restart, database,
    advance: (ms: number) => { now += ms; }, get hub() { return hub; } };
}

test('two machines, opt-in fields and pilot events survive atomic projection and restart', async t => {
  const f = await fixture(t);
  const { send, report, file, second } = f;
  const previous = await open(file);
  t.after(() => previous.close());
  const metrics = { capabilities: ['machine.note', 'codex.quota'], runningTasks: 0, subscriptionRemaining: 42.5 };
  const other = { ...report, machine: second.machine, installation: second.installation };
  const replies = await Promise.all([send({ ...report, ...metrics }),
    send(other, { authorization: 'Bearer ' + second.token })]);
  assert.deepEqual(replies.map(r => r.status), [200, 200]);
  assert.deepEqual(JSON.parse(await previous.readFile('utf8')), { machines: [], events: [event] });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const unknown = { capabilities: [], runningTasks: null, subscriptionRemaining: null };
  const machines = [{ id: 'm5-1', lastSeen: start, ...metrics }, { id: 'm5-2', lastSeen: start, ...unknown }];
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { machines, events: [event] });
  await f.restart();
  assert.deepEqual(await readFleet(file), { machines, events: [event] });
  assert.equal((await send({ ...report, sequence: 2 })).status, 200);
  assert.deepEqual((await readFleet(file)).machines[0], { id: 'm5-1', lastSeen: start, ...unknown });
});

test('retries recover the exact durable receipt without refreshing sighting or allowing conflicts', async t => {
  const f = await fixture(t);
  const { send, report } = f;
  const latest = { ...report, sequence: 3 };
  const receipt = await send(latest);
  assert.deepEqual(receipt, { status: 200, data: { machine: 'm5-1', sequence: 3, receivedAt: start } });
  f.advance(5000);
  await f.restart();
  assert.deepEqual(await send(latest), receipt);
  for (const changed of [report, { ...latest, runningTasks: 0 }, { ...latest, sentAt: start },
    { ...report, sequence: 4, sentAt: start - 25001 }, { ...report, sequence: 4, sentAt: start + 35001 }]) {
    assert.equal((await send(changed)).status, 409);
  }
  assert.equal((await readFleet(f.file)).machines[0].lastSeen, start);
  f.advance(26000);
  assert.equal((await send(latest)).status, 409);
});

test('strict Serve identity, installation, bearer and route checks precede writes', async t => {
  const { send, report, first, second, file } = await fixture(t);
  const forbidden: Record<string, string | string[]>[] = [{ host: 'elsewhere' }, { origin: 'https://' + host }, { cookie: 'test' },
    { 'tailscale-user-login': 'other' }, { 'tailscale-user-login': [login, login] },
    { authorization: 'Bearer ' + second.token }];
  for (const headers of forbidden) {
    assert.equal((await send(report, headers)).status, 403);
  }
  for (const authorization of ['', 'Bearer ' + '0'.repeat(64), ['Bearer ' + first.token, 'Bearer ' + first.token]]) {
    assert.equal((await send(report, { authorization })).status, 401);
  }
  assert.equal((await send({ ...report, machine: second.machine })).status, 403);
  assert.equal((await send({ ...report, installation: second.installation })).status, 403);
  assert.equal((await send(report, {}, '/fleet/heartbeat?token=x')).status, 404);
  assert.equal((await send(report, {}, '/fleet/heartbeat', 'PUT')).status, 405);
  assert.deepEqual((await readFleet(file)).machines, []);
});

test('bounded streamed input, exact schema and UTF-8 only', async t => {
  const { send, report, file } = await fixture(t);
  for (const chunked of [true, false]) {
    assert.equal((await send(Buffer.alloc(4097), {}, undefined, 'POST', chunked)).status, 413);
  }
  assert.equal((await send(report, { 'content-encoding': 'gzip' })).status, 415);
  assert.equal((await send(report, { 'content-type': 'text/plain' })).status, 415);
  for (const value of [null, [], Buffer.from([0xff]), Buffer.from('{'), { extra: true }, { sequence: 0 },
    { sequence: 2 ** 53 }, { sentAt: 'now' }, { installation: 'invalid' }, { machine: 'm5-3' },
    { capabilities: ['a', 'a'] }, { capabilities: ['Free text'] }, { capabilities: ['\n'] }, { capabilities: ['a'.repeat(49)] },
    { capabilities: Array.from({ length: 17 }, (_, i) => 'x' + i) }, { runningTasks: -1 },
    { runningTasks: 0.1 }, { runningTasks: 10001 }, { subscriptionRemaining: 101 },
    { subscriptionRemaining: -1 }, { subscriptionRemaining: '0' }]) {
    const body = value && !Array.isArray(value) && !Buffer.isBuffer(value) ? { ...report, ...value } : value;
    assert.equal((await send(body)).status, 400);
  }
  assert.deepEqual((await readFleet(file)).machines, []);
});

test('external revocation between preflight and commit, replacement, stale metrics and expiry', async t => {
  const f = await fixture(t);
  const { first, send, report, second } = f;
  assert.throws(() => f.hub.enroll('m5-1', login, 10));
  assert.equal((await send(report)).status, 200);
  f.hub.preflight(login, first.token);
  const admin = new DatabaseSync(f.database);
  try {
    assert.equal(new HeartbeatHub(admin).revoke(first.installation), true);
  } finally { admin.close(); }
  assert.throws(() => f.hub.accept(login, first.token, report), Rejected);
  assert.deepEqual(f.hub.machines(), []);
  const replacement = f.hub.enroll('m5-1', login, 120);
  await f.restart();
  assert.equal((await send(report)).status, 401);
  assert.equal((await send(report, { authorization: 'Bearer ' + replacement.token })).status, 403);
  const other = { ...report, machine: second.machine, installation: second.installation, runningTasks: 3 };
  const auth = { authorization: 'Bearer ' + second.token };
  assert.equal((await send(other, auth)).status, 200);
  f.advance(60001);
  assert.deepEqual(f.hub.machines(), [{ id: 'm5-2', lastSeen: start, capabilities: [],
    runningTasks: null, subscriptionRemaining: null }]);
  f.advance(59999);
  assert.equal((await send({ ...other, sequence: 2, sentAt: start + 120000 }, auth)).status, 403);
  await f.restart();
  assert.deepEqual(await readFleet(f.file), { machines: [], events: [event] });
});

test('publication failure leaves the old file intact and restart repairs from committed receipt', async t => {
  const f = await fixture(t);
  renameSync(f.output, f.output + '.offline');
  try {
    assert.equal((await f.send(f.report)).status, 503);
  } finally { renameSync(f.output + '.offline', f.output); }
  assert.deepEqual((await readFleet(f.file)).machines, []);
  f.advance(100);
  await f.restart();
  assert.equal((await readFleet(f.file)).machines[0].lastSeen, start);
  assert.equal((await f.send(f.report)).status, 200);
});

test('an invalid pilot snapshot prevents startup without replacing the original', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'heartbeat-'));
  const file = join(dir, 'fleet.json');
  const db = new DatabaseSync(':memory:');
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const original = '{"machines":[],"events":[{"state":"invalid"}]}';
  writeFileSync(file, original);
  await assert.rejects(startHeartbeatServer(new HeartbeatHub(db), file, host), /Invalid event/);
  assert.equal(readFileSync(file, 'utf8'), original);
});
