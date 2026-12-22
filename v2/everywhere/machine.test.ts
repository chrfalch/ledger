import assert from 'node:assert/strict';
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { countRuns, describe, job, machine, report, type MachineReport } from './machine.mjs';

const minute = 60_000;
const limits = [{ kind: 'session', usedPercent: 20, resetsAt: '2026-12-22T12:00:00.000Z' }];
const reading = { provider: 'claude', label: 'Main', directory: '/Users/someone/.claude-main', sources: ['ledger', 't3:claudeMain'],
  status: 'ok' as const, account: 'claude-' + 'a'.repeat(64), organization: 'claude-org-x', plan: 'max',
  checkedAt: '2026-12-22T10:00:00.000Z', limits };

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'ledger-machine-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const signer = async (dir: string, name: string) => {
    const key = createPrivateKey(readFileSync(join(dir, name)));
    const open = createPublicKey(key);
    return { keyId: createHash('sha256').update(open.export({ type: 'spki', format: 'der' })).digest('hex'),
      publicKey: String(open.export({ type: 'spki', format: 'pem' })), signature: (body: string) => sign(null, Buffer.from(body), key).toString('base64') };
  };
  return { origin: 'https://canvas.example.ts.net', space: 's', root, home: root, version: '0.43.0', env: {}, signer };
}

test('a report names each field and leaves out directories, organizations and anything like an address', () => {
  const [sent] = describe([{ ...reading, sources: ['ledger', 't3:claudeMain', 't3:me@example.org'], reason: 'at /Users/someone' } as never]);
  assert.deepEqual(sent, { provider: 'claude', label: 'Main', t3: ['claudeMain'], status: 'ok', account: reading.account, plan: 'max',
    checkedAt: reading.checkedAt, limits });
  assert.deepEqual(describe([{ ...reading, status: 'not-installed' }]), []);
});

test('usage is read at most every 30 minutes, even when a read fails', async t => {
  const context = fixture(t);
  let now = Date.parse('2026-12-22T10:00:00Z'), reads = 0;
  const sent: MachineReport[] = [];
  const cycle = (fail = false) => report(context, { now: () => now, runs: () => 2,
    read: async () => { reads++; if (fail) throw Error('CLI failed'); return { profiles: [reading] }; },
    send: async value => { sent.push(value); return null; } });
  assert.deepEqual(await cycle(), { sent: true });
  assert.deepEqual(sent.map(item => item.profiles.length), [0, 1]);
  for (let i = 0; i < 5; i++) { now += 5 * minute; await cycle(); }
  assert.equal(reads, 1);
  assert.equal(sent.length, 7);
  assert.equal(sent.at(-1)!.profiles[0].checkedAt, reading.checkedAt);
  now += 5 * minute;
  await assert.rejects(cycle(true), /CLI failed/);
  now += 5 * minute;
  assert.deepEqual(await cycle(), { sent: true });
  assert.equal(reads, 2);
});

test('a host that is down or refuses costs one request per run and no usage read', async t => {
  const context = fixture(t);
  let requests = 0;
  const cycle = (answer: string | null) => report(context, { runs: () => null, read: async () => assert.fail('read'),
    send: async () => { requests++; return answer; } });
  for (let i = 0; i < 3; i++) assert.deepEqual(await cycle('The canvas host did not answer'), { sent: false, reason: 'The canvas host did not answer' });
  assert.equal(requests, 3);
  assert.equal((await machine(['status'], context)).reason, 'The canvas host did not answer');
});

test('a T3 count is unknown when it may be left over from a stopped T3', () => {
  const now = Date.parse('2026-12-22T10:00:00Z');
  const row = (minutes: number, busy: number, odd = 0) => ({ updated: new Date(now - minutes * minute).toISOString(), busy, odd });
  assert.equal(countRuns(row(1, 2), now), 2);
  assert.equal(countRuns(row(60, 0), now), 0);
  for (const bad of [row(60, 2), row(1, 1, 1), row(-5, 0), { busy: 0, odd: 0, updated: null }, null]) assert.equal(countRuns(bad, now), null);
});

test('install and remove touch only the job, the key and the saved readings', async t => {
  const calls: string[][] = [];
  const context = { ...fixture(t), control: async (args: string[]) => { calls.push(args); return true; } };
  mkdirSync(join(context.root, 'Library'));
  await assert.rejects(machine(['report'], context), /no report key/);
  const done = await machine(['install'], context);
  assert.match(String(done.publicKey), /BEGIN PUBLIC KEY/);
  assert.equal(statSync(String(done.key)).mode & 0o777, 0o600);
  assert.deepEqual(calls.map(args => args[0]), ['bootout', 'bootstrap']);
  assert.equal((await machine(['install'], context)).keyId, done.keyId);
  await machine(['remove'], context);
  assert.equal(calls.at(-1)![0], 'bootout');
  for (const path of [done.key, done.installed]) assert.equal(existsSync(String(path)), false);
  assert.deepEqual(await machine(['status'], context), { job: false, key: false, lastSent: null, lastRead: null });
  await assert.rejects(machine(['start'], context), /Expected machine/);
});

test('the job runs every five minutes in a login shell and keeps no log', () => {
  const plist = job('/Users/a&b', '/bin/zsh; rm');
  assert.match(plist, /<string>\/bin\/zsh<\/string><string>-lc<\/string>/);
  assert.match(plist, /<integer>300<\/integer>/);
  assert.match(plist, /\/Users\/a&amp;b/);
  assert.doesNotMatch(plist, /KeepAlive/);
});
