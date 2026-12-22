import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { codexObservation } from '../subscriptions/codex.js';
import { claudeReading, codexReading, profiles, savedAccounts, subscriptions } from './subscriptions.mjs';

const now = Date.parse('2026-12-22T08:00:00Z');
const later = '2026-12-25T23:00:00+00:00';
const auth = { loggedIn: true, authMethod: 'claude.ai', orgId: 'secret-org', email: 'secret@example.org',
  subscriptionType: 'team', loginExpiresAt: '2027-01-13T06:16:45.973Z' };
const entry = (kind: string, percent: unknown, resets_at: unknown = later, scope: unknown = null) => ({ kind, percent, resets_at, scope });
const report = (...limits: unknown[]) => ({ rate_limits: { limits } });
const normal = report(entry('session', 0, null), entry('weekly_all', 40), entry('weekly_scoped', 100, later, { model: { display_name: 'Fable' } }));

test('Claude reading keeps model limits separate and exposes no identity', () => {
  const reading = claudeReading(auth, normal, auth, now);
  assert.equal(reading.status, 'ok');
  assert.equal(reading.plan, 'team');
  assert.deepEqual(reading.limits, [
    { kind: 'session', usedPercent: 0, resetsAt: null },
    { kind: 'weekly_all', usedPercent: 40, resetsAt: '2026-12-25T23:00:00.000Z' },
    { kind: 'weekly_scoped', model: 'Fable', usedPercent: 100, resetsAt: '2026-12-25T23:00:00.000Z' }]);
  assert.doesNotMatch(JSON.stringify(reading), /secret|example\.org/);
  const seat = claudeReading({ ...auth, email: 'second@example.org' }, normal, { ...auth, email: 'second@example.org' }, now);
  assert.notEqual(seat.account, reading.account);
  assert.equal(seat.organization, reading.organization);
  const other = { ...auth, orgId: 'other' };
  assert.notEqual(claudeReading(other, normal, other, now).organization, reading.organization);
});

test('Claude refuses changed accounts, API keys and unrecognised data', () => {
  assert.equal(claudeReading({ loggedIn: false }, undefined, undefined, now).status, 'signed-out');
  assert.equal(claudeReading({ ...auth, authMethod: 'api_key' }, normal, auth, now).status, 'no-subscription');
  for (const before of [undefined, null, 'x', {}, { ...auth, orgId: null }, { ...auth, email: '' }])
    assert.equal(claudeReading(before, normal, auth, now).status, 'unknown');
  for (const after of [undefined, { loggedIn: false }, { ...auth, email: 'b@example.org' }, { ...auth, orgId: 'b' }])
    assert.equal(claudeReading(auth, normal, after, now).status, 'unknown');
  for (const usage of [undefined, null, {}, { rate_limits: null }, report()]) {
    const reading = claudeReading(auth, usage, auth, now);
    assert.equal(reading.status, 'unknown');
    assert.equal(reading.limits, undefined);
  }
});

test('missing, expired and malformed limits are unknown, never free', () => {
  const percent = (...args: [unknown, unknown?]) => claudeReading(auth, report(entry('session', ...args)), auth, now).limits![0].usedPercent;
  assert.equal(percent(10), 10);
  for (const used of [null, undefined, '10', -1, 101, NaN]) assert.equal(percent(used), null);
  for (const reset of [null, 'soon', '2026-12-22T07:59:59Z', 1e300]) assert.equal(percent(10, reset), null);
  assert.deepEqual(claudeReading(auth, report(entry('session', 1)), auth, now).missing, ['weekly_all']);
  assert.equal(claudeReading(auth, report(entry('weekly_scoped', 1, later, { surface: 'x' })), auth, now).limits![0].model, 'unrecognised');
  assert.deepEqual(claudeReading(auth, report(7), auth, now).limits, [{ kind: 'unrecognised', usedPercent: null, resetsAt: null }]);
});

const account = { userId: 'secret-user', workspaceRouting: { chatgptAccountId: 'secret-workspace' },
  account: { type: 'chatgpt', planType: 'plus', email: 'secret@example.org' } };
const reset = now / 1000 + 3600;
const bucket = { limitId: 'codex', planType: 'plus', individualLimit: null, rateLimitReachedType: null, spendControlReached: false,
  primary: { usedPercent: 12, resetsAt: reset, windowDurationMins: 300 }, secondary: { usedPercent: 70, resetsAt: reset, windowDurationMins: 10080 } };
const rates = { ordinaryUsageAllowed: true, accountId: 'secret-workspace', rateLimits: bucket, rateLimitsByLimitId: { codex: bucket } };

test('Codex reading joins the enrolment probe and refuses uncertain accounts', () => {
  const reading = codexReading(account, rates, account, now);
  assert.equal(reading.account, codexObservation('a', now, account, rates, account)!.subscription);
  assert.deepEqual(reading.limits!.map(item => [item.kind, item.usedPercent]), [['session', 12], ['weekly_all', 70]]);
  assert.doesNotMatch(JSON.stringify(reading), /secret|example\.org/);
  assert.equal(codexReading(account, { ...rates, ordinaryUsageAllowed: false }, account, now).held, true);
  const extra = codexReading(account, { ...rates, rateLimitsByLimitId: { codex: { ...bucket, secondary: null }, spark: { ...bucket, limitName: 'Spark', secondary: null } } }, account, now);
  assert.deepEqual(extra.limits!.map(item => item.model), [undefined, 'Spark']);
  assert.equal(codexReading({ account: null }, undefined, undefined, now).status, 'signed-out');
  assert.equal(codexReading({ account: { type: 'apiKey' } }, undefined, undefined, now).status, 'no-subscription');
  for (const after of [undefined, { ...account, userId: 'b' }]) assert.equal(codexReading(account, rates, after, now).status, 'unknown');
  for (const value of [undefined, {}, { ...rates, accountId: 'b' }]) assert.equal(codexReading(account, value, account, now).status, 'unknown');
  for (const before of [undefined, {}, { ...account, workspaceRouting: null }]) assert.equal(codexReading(before, rates, account, now).status, 'unknown');
});

test('profiles come from defaults, the shell, T3 instances and arguments', () => {
  const settings = { providerInstances: {
    claudeAgent: { driver: 'claudeAgent' },
    work: { driver: 'claudeAgent', config: { homePath: '~/.claude-work' } },
    off: { driver: 'claudeAgent', enabled: false, config: { homePath: '~/.claude-off' } },
    router: { driver: 'claudeAgent', config: { homePath: '~/.claude-work' }, environment: [{ name: 'ANTHROPIC_AUTH_TOKEN', value: 'secret' }] },
    second: { driver: 'codex', config: { homePath: '~/.codex', shadowHomePath: '~/.codex-second' } },
    cursor: { driver: 'cursor' } } };
  const list = profiles(['--claude', '/h/.claude-work'], { CLAUDE_CONFIG_DIR: '/h/.claude' }, '/h', settings);
  assert.deepEqual(list.map(item => [item.provider, item.dir, item.sources.join()]), [
    ['claude', null, 'default,t3:claudeAgent'], ['claude', '/h/.claude', 'shell'], ['codex', null, 'default'],
    ['claude', '/h/.claude-work', 't3:work,argument'], ['claude', '/h/.claude-work', 't3:router'], ['codex', '/h/.codex-second', 't3:second']]);
  assert.ok(list[4].blocked);
  assert.doesNotMatch(JSON.stringify(list), /secret/);
  for (const bad of [['--claude'], ['--claude', '--codex'], ['--other', 'x'], ['x']])
    assert.throws(() => profiles(bad, {}, '/h', undefined), /Expected subscriptions/);
  for (const broken of [undefined, null, [], { providerInstances: 'x' }, { providerInstances: { a: null } }])
    assert.equal(profiles([], {}, '/h', broken).length, 2);
});

test('runs the official CLIs per profile without model prompts and marks a shared account', async t => {
  const home = mkdtempSync(join(tmpdir(), 'ledger-subs-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const bin = join(home, 'bin'), log = join(home, 'log');
  mkdirSync(bin);
  const future = new Date(Date.now() + 3_600_000).toISOString();
  const fake = (name: string, body: string) => { writeFileSync(join(bin, name), '#!' + process.execPath + '\n' + body); chmodSync(join(bin, name), 0o755); };
  fake('claude', `const dir = process.env.CLAUDE_CONFIG_DIR ?? 'unset';
    require('fs').appendFileSync(${JSON.stringify(log)}, dir + ' ' + process.argv.slice(2).join(' ') + '\\n');
    if (process.argv[2] === 'auth') console.log(JSON.stringify(dir.endsWith('out') ? { loggedIn: false } : ${JSON.stringify(auth)}));
    else console.log('noise\\n' + JSON.stringify({ type: 'assistant', usage_report: { rate_limits: { limits: [{ kind: 'session', percent: 5, resets_at: ${JSON.stringify(future)}, scope: null }] } } }));`);
  const result = await subscriptions(['--claude', join(home, 'second'), '--claude', join(home, 'out')], { PATH: bin }, home);
  assert.deepEqual(result.profiles.map(item => [item.provider, item.status]),
    [['claude', 'ok'], ['codex', 'not-installed'], ['claude', 'ok'], ['claude', 'signed-out']]);
  assert.deepEqual(result.shared!.map(item => item.directories), [['default', join(home, 'second')]]);
  assert.doesNotMatch(JSON.stringify(result), /secret|example\.org/);
  const calls = readFileSync(log, 'utf8').trim().split('\n');
  assert.equal(calls.filter(line => line.startsWith('unset ')).length, 3);
  assert.equal(calls.filter(line => line.includes('/out ')).length, 1);
  for (const line of calls) assert.match(line, / (?:auth status --json|-p \/usage .*--no-session-persistence.*)$/);
});

test('no installed CLI is reported, not guessed', async () => {
  const result = await subscriptions([], { PATH: '/nonexistent' }, '/nonexistent');
  assert.deepEqual(result.profiles.map(item => item.status), ['not-installed', 'not-installed']);
});

// Fake CLIs keep one signed-in email per directory. Fake ssh runs the remote
// command in another home, as a second machine would.
function machine(t: import('node:test').TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'ledger-login-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin'), home = join(root, 'one'), other = join(root, 'two');
  for (const dir of [bin, join(home, '.claude/rules'), join(home, '.local/share/ledger-everywhere/current/skill'), join(other, '.local/bin')]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(home, '.claude/CLAUDE.md'), 'rules');
  const fake = (path: string, body: string) => { writeFileSync(path, body); chmodSync(path, 0o755); };
  const node = '#!' + process.execPath + '\n';
  fake(join(bin, 'claude'), node + `const fs = require('fs'), p = require('path');
    const dir = process.env.CLAUDE_CONFIG_DIR ?? p.join(process.env.HOME, '.claude'), file = p.join(dir, 'who');
    const who = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (process.argv[3] === 'login') { if (process.env.NEXT === 'fail') process.exit(1);
      fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(file, process.env.NEXT ?? p.basename(dir)); }
    else if (process.argv[2] === 'auth') console.log(JSON.stringify(who ? { ...${JSON.stringify(auth)}, email: who, loginExpiresAt: process.env.ENDS ?? '2099-01-01T00:00:00Z' } : { loggedIn: false }));
    else console.log(JSON.stringify({ usage_report: { rate_limits: { limits: [{ kind: 'session', percent: 0, resets_at: null, scope: null }] } } }));`);
  fake(join(bin, 'ssh'), node + `const { spawnSync } = require('child_process');
    const args = process.argv.slice(2), host = args[args.indexOf('--') + 1];
    if (host !== 'two') process.exit(255);
    process.exit(spawnSync('/bin/sh', ['-c', args.at(-1)], { stdio: 'inherit', env: { ...process.env, HOME: ${JSON.stringify(other)}, SHELL: '/bin/sh', SSH_CONNECTION: 'x' } }).status ?? 1);`);
  // The remote login shell may reset PATH, so the stand-in sets its own.
  fake(join(other, '.local/bin/ledger-v2'), node + `process.env.PATH = ${JSON.stringify(bin)};
    import(${JSON.stringify(join(import.meta.dirname, 'subscriptions.mjs'))}).then(m => m.subscriptions(process.argv.slice(3), process.env, ${JSON.stringify(other)}, true, () => {}))
      .then(r => console.log(JSON.stringify(r)), e => { console.error(e.message); process.exit(1); });`);
  const env: NodeJS.ProcessEnv = { PATH: bin, HOME: home };
  const call = (...args: ['login', ...string[]]) => subscriptions(args, { ...env }, home, true, () => {});
  return { home, other, env, call, add: (...args: string[]) => subscriptions(['add', ...args], env, home) };
}

test('listed accounts are remembered, prepared once and stay separate from sign-ins', async t => {
  const { home, env, add } = machine(t);
  const added = await add('claude', '~/.claude-team', '--label', 'Team', '--share-instructions');
  assert.deepEqual(added.linked, ['skills/ledger-everywhere', 'CLAUDE.md', 'rules']);
  assert.equal(readFileSync(join(home, '.claude-team/CLAUDE.md'), 'utf8'), 'rules');
  assert.deepEqual((await add('claude', join(home, '.claude-team'), '--label', 'Team')).kept, ['skills/ledger-everywhere']);
  await add('claude', 'default', '--label', 'Main');
  assert.equal(savedAccounts(home).length, 2);
  for (const bad of [['claude', '/etc', '--label', 'x'], ['claude', '~/../x', '--label', 'x'], ['claude', '~', '--label', 'x'],
    ['claude', '~/a;b', '--label', 'x'], ['claude', '~/x', '--label', '-x'], ['other', '~/x', '--label', 'x'], ['claude', '~/x'],
    ['claude', '~/x', '--label', 'team'], ['claude', '~/.claude-team', '--label', 'x'], ['codex', '~/x', '--label', 'x', '--share-instructions']])
    await assert.rejects(add(...bad), Error, bad.join(' '));
  const inventory = await subscriptions([], env, home);
  assert.deepEqual(inventory.profiles.filter(item => item.label).map(item => [item.label, item.status]), [['Main', 'signed-out'], ['Team', 'signed-out']]);
  await subscriptions(['forget', 'team'], env, home);
  assert.deepEqual(savedAccounts(home).map(item => item.label), ['Main']);
  assert.equal(readFileSync(join(home, '.claude-team/CLAUDE.md'), 'utf8'), 'rules');
  writeFileSync(join(home, '.config/ledger/subscriptions.json'), '{');
  assert.throws(() => savedAccounts(home), /Invalid account list/);
});

test('login signs in only what needs it and catches the wrong account', async t => {
  const { home, env, call, add } = machine(t);
  await assert.rejects(call('login'), /No accounts listed/);
  await add('claude', '~/.claude-a', '--label', 'A');
  await add('claude', '~/.claude-b', '--label', 'B');
  await assert.rejects(subscriptions(['login'], env, home, false), /Run this command yourself/);
  env.NEXT = 'fail';
  assert.deepEqual((await call('login', 'A')).accounts, [{ label: 'A', status: 'not-completed' }]);
  env.NEXT = 'first';
  const [a, b] = (await call('login')).accounts;
  assert.equal(a.status, 'ok');
  assert.equal(b.status, 'same-account-as-A');
  assert.equal(savedAccounts(home)[1].account, undefined);
  env.NEXT = 'second';
  assert.deepEqual((await call('login', 'b')).accounts.map(item => item.status), ['ok']);
  env.NEXT = 'third';
  assert.deepEqual((await call('login')).accounts.map(item => item.status), ['ok', 'ok']);
  env.ENDS = new Date(Date.now() + 86_400_000).toISOString();
  assert.deepEqual((await call('login')).accounts.map(item => item.status), ['different-account', 'different-account']);
  assert.doesNotMatch(readFileSync(join(home, '.config/ledger/subscriptions.json'), 'utf8'), /first|second|third|secret/);
  await assert.rejects(call('login', 'missing'), /Unknown account/);
  for (const host of ['-oProxyCommand=x', 'a b', '', 'a;b']) await assert.rejects(call('login', '--on', host), /Expected subscriptions login/);
});

test('login repeats on reachable machines and reports the rest', async t => {
  const { home, other, call, add } = machine(t);
  await add('claude', '~/.claude-a', '--label', 'A');
  await add('claude', '~/.claude-b', '--label', 'B');
  const result = await call('login', '--on', 'two,three');
  assert.deepEqual(result.accounts.map(item => item.status), ['ok', 'ok']);
  assert.deepEqual(result.hosts!.map(item => [item.host, item.status]), [['two', 'checked'], ['three', 'unreachable']]);
  assert.deepEqual(result.hosts![0].accounts, [{ label: 'A', status: 'ok' }, { label: 'B', status: 'ok' }]);
  assert.deepEqual(savedAccounts(other), savedAccounts(home));
  writeFileSync(join(other, '.claude-b/who'), 'someone-else');
  assert.deepEqual((await call('login', '--on', 'two')).hosts![0].accounts!.map(item => item.status), ['ok', 'different-account']);
});
