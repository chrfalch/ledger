import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { ReportedProfile } from '../everywhere/machine.mjs';
import { PlanningStore } from '../core/planning.js';
import { machine } from '../everywhere/machine.mjs';
import { dispatch } from '../everywhere/client.mjs';
import { acceptReport, machinesView } from './machines.js';
import { startFixtureServer } from './server.js';

const minute = 60_000, hour = 60 * minute;
const now = Date.parse('2026-12-22T14:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();
const hash = (letter: string, provider = 'claude') => provider + '-' + letter.repeat(64);
const login = (label: string, account: string, session: number, week: number, patch: Partial<ReportedProfile> = {}): ReportedProfile => ({
  provider: account.split('-')[0], label, status: 'ok', account, plan: 'max', checkedAt: iso(now - 5 * minute),
  limits: [{ kind: 'session', usedPercent: session, resetsAt: iso(now + 2 * hour) },
    { kind: 'weekly_all', usedPercent: week, resetsAt: iso(now + (week + 20) * hour) }], ...patch });

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'ledger-machines-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'planning-grants.json');
  const allow = (names: Record<string, string>) => writeFileSync(file, JSON.stringify(Object.fromEntries(
    Object.entries(names).map(([key, name]) => [key, { access: 'machine-report', name, publicKey: '', expiresAt: now + hour }]))));
  const send = (keyId: string, profiles: unknown[], at = now, rest = {}) =>
    acceptReport(file, { keyId, sentAt: at, report: { version: '0.43.0', runs: 1, profiles, ...rest } }, at);
  return { directory, file, allow, send };
}

test('one account is one row across machines, directories and T3 instances', t => {
  const { file, allow, send } = fixture(t);
  allow({ a: 'One', b: 'Two' });
  const { label, ...bare } = login('', hash('1'), 40, 30, { t3: ['claudeTeam'] });
  send('a', [login('Team', hash('1'), 40, 30), bare]);
  send('b', [login('Team', hash('1'), 41, 30, { checkedAt: iso(now - minute) })]);
  const { accounts } = machinesView(file, now);
  assert.equal(accounts.length, 1);
  assert.equal(accounts[0].name, 'Team');
  assert.equal(accounts[0].readOn, 'Two');
  assert.deepEqual(accounts[0].machines.map(item => [item.name, item.t3]), [['One', ['claudeTeam']], ['Two', []]]);
  send('a', [bare], now + minute);
  send('b', [], now + minute);
  assert.equal(machinesView(file, now + minute).accounts[0].name, 'claudeTeam');
});

test('old readings, passed resets and silent machines are never current', t => {
  const { file, allow, send } = fixture(t);
  allow({ a: 'One', b: 'Two' });
  send('a', [login('Main', hash('1'), 40, 30), { provider: 'antigravity', status: 'ok', checkedAt: iso(now),
    limits: [{ kind: 'weekly_all', model: 'Gemini', usedPercent: 10, resetsAt: iso(now + 90 * hour) }] }]);
  const fresh = machinesView(file, now);
  assert.equal(fresh.suggestions[0].name, 'Main');
  assert.deepEqual(fresh.machines.map(item => [item.name, item.online, item.lastSeen]), [['One', true, now], ['Two', false, null]]);

  const silent = machinesView(file, now + 20 * minute);
  assert.equal(silent.machines[0].online, false);
  assert.equal(silent.machines[0].runs, null);
  assert.equal(silent.suggestions[0].name, null);

  const old = machinesView(file, now + hour);
  assert.ok(old.accounts.every(item => item.status === 'unknown' && !item.limits && item.lastKnown));

  send('a', [login('Main', hash('1'), 40, 30, { checkedAt: iso(now + 110 * minute) })], now + 121 * minute);
  const reset = machinesView(file, now + 121 * minute);
  assert.equal(reset.accounts[0].limits![0].usedPercent, null);
  assert.equal(reset.accounts[0].limits![1].usedPercent, 30);
  assert.equal(reset.suggestions[0].name, null);
});

test('the suggestion matches the command line choice and names machines that can use it', t => {
  const { file, allow, send } = fixture(t);
  allow({ a: 'One', b: 'Two' });
  send('a', [login('Slow', hash('1'), 10, 80), login('Soon', hash('2'), 10, 20), login('Work', hash('3', 'codex'), 90, 97)]);
  send('b', [login('Soon', hash('2'), 10, 20)]);
  const [claude, codex] = machinesView(file, now).suggestions;
  assert.deepEqual([claude.name, claude.machines], ['Soon', ['One', 'Two']]);
  assert.match(claude.reason, /80% of the week left/);
  assert.equal(codex.name, 'Work');
  assert.deepEqual(codex.notes, ['Little is left, so the session may stop early']);
});

test('reports with addresses, paths, unknown fields or a repeated time are refused whole', t => {
  const { directory, file, allow, send } = fixture(t);
  allow({ a: 'One' });
  const good = login('Main', hash('1'), 1, 1);
  send('a', [good]);
  const stored = () => readFileSync(join(directory, 'machine-reports.json'), 'utf8');
  const before = stored();
  for (const patch of [{ label: 'me@example.org' }, { reason: 'at /Users/me' }, { t3: ['a@b'] }, { email: 'x' }, { account: 'org' }, { status: 'free' },
    { provider: 'other' }, { checkedAt: 'now' }, { limits: undefined }, { limits: [{ kind: 'session', usedPercent: 101, resetsAt: null }] }])
    assert.throws(() => send('a', [{ ...good, ...patch }], now + 1), /Invalid machine report/);
  for (const rest of [{ version: 'latest' }, { runs: -1 }, { path: 'x' }]) assert.throws(() => send('a', [], now + 1, rest), /Invalid machine report/);
  assert.throws(() => send('a', [good]), /Older/);
  assert.throws(() => acceptReport(file, { keyId: 'a', sentAt: now - 3 * minute, report: {} }, now), /clock/);
  assert.equal(stored(), before);
  allow({});
  assert.deepEqual(machinesView(file, now).machines, []);
});

test('a machine key reports through the signed route and cannot do anything else', async t => {
  const { directory, file } = fixture(t);
  const store = PlanningStore.create(join(directory, 'planning.sqlite'));
  t.after(() => store.close());
  store.apply({ action: 'create-space', operation: 'space', spaceId: 's', title: 'Space' });
  const { server, url } = await startFixtureServer(store, directory, 0, undefined, undefined, undefined, undefined, undefined, undefined,
    join(directory, 'pr-inbox.sqlite'), undefined, undefined, file);
  t.after(() => new Promise<void>(done => { server.close(() => done()); server.closeAllConnections(); }));
  const env = { HOME: directory };
  const pair = generateKeyPairSync('ed25519');
  const key = { keyId: createHash('sha256').update(pair.publicKey.export({ type: 'spki', format: 'der' })).digest('hex'),
    publicKey: String(pair.publicKey.export({ type: 'spki', format: 'pem' })) };
  for (const name of ['report-key.pem', 'planning-key.pem'])
    writeFileSync(join(directory, name), pair.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const signer = async () => ({ ...key, signature: (body: string) => sign(null, Buffer.from(body), pair.privateKey).toString('base64') });
  writeFileSync(join(directory, 'machine-state.json'), JSON.stringify({ attemptedAt: Date.now(), profiles: [] }));
  const send = () => machine(['report'], { origin: url, space: 's', root: directory, env, home: directory, version: '0.43.0', signer });
  assert.equal((await send()).sent, false);
  const grant = (access: string) => writeFileSync(file, JSON.stringify({ [key.keyId]: { access, name: 'Desk', publicKey: key.publicKey, expiresAt: Date.now() + hour } }));
  grant('machine-report');
  assert.deepEqual(await send(), { sent: true });
  const view = await (await fetch(url + '/api/machines')).json() as ReturnType<typeof machinesView>;
  assert.deepEqual(view.machines.map(item => [item.name, item.online, item.version]), [['Desk', true, '0.43.0']]);
  await assert.rejects(dispatch(url, 's', ['--space', 's', 'planning-check'], directory, 'all-spaces-planning'), /403/);
  grant('all-spaces');
  assert.equal((await send()).sent, false);
  assert.ok(await dispatch(url, 's', ['--space', 's', 'planning-check'], directory, 'all-spaces-planning'));
});
