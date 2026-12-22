import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { codexObservation } from '../subscriptions/codex.js';
import { antigravityReading, claudeReading, codexReading, combine, profiles, rejectCopies, savedAccounts, subscriptions, suggest, table } from './subscriptions.mjs';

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

test('a saved login from another organization is never shown with limits', () => {
  assert.equal(claudeReading({ ...auth, storedLoginOrganizationUuid: 'secret-org' }, normal, auth, now).status, 'ok');
  for (const [before, after] of [[{ ...auth, storedLoginOrganizationUuid: 'b' }, auth], [auth, { ...auth, storedLoginOrganizationUuid: 'b' }]]) {
    const reading = claudeReading(before, normal, after, now);
    assert.equal(reading.status, 'unknown');
    assert.equal(reading.limits, undefined);
    assert.match(reading.reason!, /another account/);
  }
});

test('two accounts with one usage are both unknown', () => {
  const item = (account: string, session: number, weekly: number, weeklyReset = later, provider = 'claude') => ({ provider, account, status: 'ok' as const,
    limits: [{ kind: 'session', usedPercent: session, resetsAt: '2026-12-22T11:10:00.000Z' }, { kind: 'weekly_all', usedPercent: weekly, resetsAt: weeklyReset }] });
  const statuses = (...items: ReturnType<typeof item>[]) => rejectCopies(items).map(entry => entry.status);
  assert.deepEqual(statuses(item('a', 17, 3), item('b', 17, 4), item('c', 17, 3, '2026-12-29T01:00:00.000Z')), ['unknown', 'unknown', 'ok']);
  assert.equal(rejectCopies([item('a', 17, 3), item('b', 17, 3)])[0].limits, undefined);
  assert.deepEqual(statuses(item('a', 17, 3), item('a', 17, 3)), ['ok', 'ok']);
  assert.deepEqual(statuses(item('a', 17, 3), item('b', 17, 9)), ['ok', 'ok']);
  assert.deepEqual(statuses(item('a', 17, 3), item('b', 17, 3, later, 'codex')), ['ok', 'ok']);
});

// One signed-in Claude profile with a Keychain date, a usage counter and a switch that refuses usage.
function mac(t: import('node:test').TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'ledger-mac-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const bin = join(home, 'bin'), log = join(home, 'log'), file = join(home, '.claude/.credentials.json'), chain = join(home, 'keychain');
  mkdirSync(bin); mkdirSync(join(home, '.claude'));
  writeFileSync(log, '');
  const fake = (name: string, body: string) => { writeFileSync(join(bin, name), '#!' + process.execPath + '\nconst fs = require("fs");\n' + body); chmodSync(join(bin, name), 0o755); };
  const future = new Date(Date.now() + 3_600_000).toISOString();
  fake('claude', `fs.appendFileSync(${JSON.stringify(log)}, process.argv[2] + (process.argv[3] ?? '') + '\\n');
    if (process.argv[3] === 'login') { if (process.env.CHAIN) fs.writeFileSync(${JSON.stringify(chain)}, process.env.CHAIN); }
    else if (process.argv[2] === 'auth') console.log(JSON.stringify({ ...${JSON.stringify(auth)}, email: process.env.WHO ?? 'secret@example.org' }));
    else if (!process.env.REFUSE) console.log(JSON.stringify({ usage_report: { rate_limits: { limits: ['session', 'weekly_all'].map(kind => ({ kind, percent: 5, resets_at: ${JSON.stringify(future)}, scope: null })) } } }));`);
  fake('security', `if (process.argv.includes('-w') || process.argv.includes('-g')) process.exit(9);
    if (process.argv.at(-1) === 'Claude Code-credentials' && fs.existsSync(${JSON.stringify(chain)}))
      console.log('    "mdat"<timedate>=0x00  "' + fs.readFileSync(${JSON.stringify(chain)}, 'utf8') + 'Z\\\\000"'); else process.exit(44);`);
  const env: NodeJS.ProcessEnv = { PATH: bin };
  const read = async (...args: string[]) => (await subscriptions(args, env, home)).profiles[0];
  const usage = () => readFileSync(log, 'utf8').split('\n').filter(line => line.startsWith('-p')).length;
  const login = (extra: NodeJS.ProcessEnv = {}) => subscriptions(['login', 'Main'], { ...env, ...extra }, home, true, () => {});
  const save = (minute: number) => { writeFileSync(file, '{}'); const at = new Date(Date.UTC(2026, 11, 22, 9, minute)); utimesSync(file, at, at); };
  const keychain = (minute: number) => writeFileSync(chain, '202612220' + 9 + String(minute).padStart(2, '0') + '00');
  return { home, env, read, usage, login, save, keychain };
}

test('a newer file beside an older Keychain login stays unknown until a local sign-in', async t => {
  const { home, read, login, save, keychain, usage } = mac(t);
  save(50);
  assert.equal((await read()).status, 'ok');
  keychain(10);
  const split = await read();
  assert.equal(split.status, 'unknown');
  assert.equal(split.limits, undefined);
  assert.match(split.reason!, /Two saved logins/);
  assert.equal('split' in split, false);
  // A token refresh moves the Keychain date without proving which account it holds.
  keychain(55);
  const before = usage();
  assert.equal((await read()).status, 'unknown');
  assert.equal((await read('--fresh')).status, 'unknown');
  assert.equal(usage(), before);
  await subscriptions(['add', 'claude', 'default', '--label', 'Main'], {}, home);
  assert.equal((await login({ SSH_CONNECTION: 'x' })).accounts[0].status, 'needs-local-terminal');
  assert.equal((await read()).status, 'unknown');
  assert.equal((await login({ CHAIN: '20261222095800' })).accounts[0].status, 'ok');
  assert.equal((await read()).status, 'ok');
});

test('recent readings are reused per account and refusals keep the last one apart', async t => {
  const { home, env, read, usage } = mac(t);
  const first = await read();
  const again = await read();
  assert.equal(again.cached, true);
  assert.equal(again.checkedAt, first.checkedAt);
  assert.deepEqual(again.limits, first.limits);
  assert.equal(usage(), 1);
  assert.equal((await read('--fresh')).cached, undefined);
  assert.equal(usage(), 2);
  env.REFUSE = '1';
  const refused = await read('--fresh');
  assert.equal(refused.status, 'unknown');
  assert.equal(refused.limits, undefined);
  assert.equal(refused.lastKnown!.limits.length, 2);
  env.WHO = 'other@example.org';
  const other = await read();
  assert.equal(other.status, 'unknown');
  assert.equal(other.lastKnown, undefined);
  const store = join(home, '.config/ledger/subscription-readings.json');
  assert.doesNotMatch(readFileSync(store, 'utf8'), /secret|example\.org/);
  writeFileSync(store, '{');
  delete env.REFUSE;
  assert.equal((await read()).status, 'ok');
});

test('Antigravity limits stay per model group and convert what remains', () => {
  const bucket = (window: string, remaining_fraction: unknown, reset_time?: string) => ({ id: 'x', window, remaining_fraction, reset_time });
  const usage = (...groups: unknown[]) => ({ status: 'SUCCESS', command: { name: 'usage', data: { groups } } });
  assert.deepEqual(antigravityReading(usage({ name: 'Gemini Models', buckets: [bucket('weekly', 0.9717, later), bucket('5h', 1)] }), now), { status: 'ok', limits: [
    { kind: 'weekly_all', model: 'Gemini Models', usedPercent: 2.8, resetsAt: '2026-12-25T23:00:00.000Z' },
    { kind: 'session', model: 'Gemini Models', usedPercent: 0, resetsAt: null }] });
  for (const fraction of [null, '1', -1, 2, NaN]) assert.equal(antigravityReading(usage({ name: 'G', buckets: [bucket('weekly', fraction, later)] }), now).limits![0].usedPercent, null);
  assert.equal(antigravityReading(usage({ name: 'G', buckets: [bucket('weekly', 0.5)] }), now).limits![0].usedPercent, null);
  assert.deepEqual(antigravityReading(usage(null), now).limits, [{ kind: 'unrecognised', model: 'unrecognised', usedPercent: null, resetsAt: null }]);
  for (const bad of [undefined, null, {}, usage(), { ...usage({}), status: 'ERROR' }]) assert.equal(antigravityReading(bad, now).status, 'unknown');
});

const seen = (account: string, weekly: number, reset: string, checkedAt = '2026-12-22T08:00:00.000Z', extra = {}) => ({ provider: 'claude', account, label: account.toUpperCase(),
  directory: 'default', plan: 'max', status: 'ok' as const, checkedAt, limits: [{ kind: 'session', usedPercent: weekly, resetsAt: null }, { kind: 'weekly_all', usedPercent: weekly, resetsAt: reset }], ...extra });
const dayA = '2026-12-25T23:00:00.000Z', dayB = '2026-12-29T01:00:00.000Z';
const on = (name: string, ...items: Parameters<typeof combine>[0][number]['profiles'] & object) => ({ machine: name, status: 'ok', profiles: items });

test('the combined view lists each account once with its newest reading', () => {
  const view = combine([on('one', seen('a', 5, dayA), seen('b', 40, dayB)), on('two', seen('a', 6, dayA, '2026-12-22T08:30:00.000Z')),
    { machine: 'three', status: 'unknown', reason: 'No answer' }]);
  assert.deepEqual(view.accounts.map(item => [item.label, item.limits![1].usedPercent, item.readOn, item.machines.length]), [['A', 6, 'two', 2], ['B', 40, 'one', 1]]);
  assert.equal(view.machines[2].reason, 'No answer');
});

test('a machine whose usage disagrees is set aside, and a tie trusts neither', () => {
  const odd = combine([on('one', seen('a', 5, dayA)), on('two', seen('a', 5, dayA)), on('three', seen('a', 3, dayB, '2026-12-22T09:00:00.000Z'))]).accounts[0];
  assert.equal(odd.limits![1].usedPercent, 5);
  assert.deepEqual(odd.machines.map(item => item.status), ['ok', 'ok', 'unknown']);
  const tie = combine([on('one', seen('a', 5, dayA)), on('two', seen('a', 3, dayB))]).accounts[0];
  assert.equal(tie.status, 'unknown');
  assert.equal(tie.limits, undefined);
  assert.deepEqual(tie.machines.map(item => item.status), ['unknown', 'unknown']);
  assert.deepEqual(combine([on('one', seen('a', 3, dayB)), on('two', seen('b', 3, dayB))]).accounts.map(item => item.status), ['unknown', 'unknown']);
  const old = { checkedAt: '2026-12-22T07:00:00.000Z', limits: [] };
  assert.deepEqual(combine([on('one', seen('a', 5, dayA, undefined, { status: 'unknown', limits: undefined, reason: 'Refused', lastKnown: old }))]).accounts[0].lastKnown, old);
});

test('a reset reported a second later is still the same login', () => {
  const drift = dayA.replace('00.000Z', '01.000Z');
  const one = combine([on('one', seen('a', 5, dayA)), on('two', seen('a', 5, drift))]).accounts[0];
  assert.equal(one.status, 'ok');
  assert.deepEqual(one.machines.map(item => item.status), ['ok', 'ok']);
  assert.deepEqual(combine([on('one', seen('a', 3, dayA), seen('b', 3, drift))]).accounts.map(item => item.status), ['unknown', 'unknown']);
});

test('the table shows what is left, unknown values and problems', () => {
  const gemini = { provider: 'antigravity', directory: 'default', status: 'ok' as const, checkedAt: '2026-12-22T08:00:00.000Z',
    limits: [{ kind: 'weekly_all', model: 'Gemini', usedPercent: 2.8, resetsAt: dayA }] };
  const hidden = { provider: 'codex', directory: 'default', status: 'unknown' as const, reason: 'Looks signed out' };
  const text = table(combine([on('one', seen('a', 5, dayA), gemini), on('two', gemini, hidden)]), now + 600_000);
  assert.match(text, /claude A +max +95% +95% +- .*10 min +one/);
  assert.equal(text.match(/antigravity Gemini +- +- +97\.2%/g)!.length, 2);
  assert.match(text, /two, codex: Looks signed out/);
  assert.match(text, /may be one shared allowance/);
});

test('all reads remembered machines and reports those that do not answer', async t => {
  const { home, other, env, call, add } = machine(t);
  await add('claude', '~/.claude-a', '--label', 'A');
  await call('login', '--on', 'two');
  const view = await subscriptions(['all', '--on', 'agent@two,three', '--json'], env, home);
  assert.equal(view.accounts.length, 1);
  assert.equal(view.accounts[0].label, 'A');
  assert.deepEqual(view.machines.slice(1).map(item => [item.machine, item.status]), [['two', 'unknown'], ['three', 'unknown']]);
  await subscriptions(['all', '--on', 'two', '--json'], env, home);
  const again = await subscriptions(['all', '--json'], env, home);
  assert.deepEqual(again.accounts[0].machines.map(item => item.status), ['ok', 'ok']);
  assert.match(again.unidentified.find(item => item.machine === 'two')!.reason!, /over SSH/);
  assert.equal(savedAccounts(home).length, 1);
  await add('claude', '~/.claude-b', '--label', 'B');
  assert.deepEqual(JSON.parse(readFileSync(join(home, '.config/ledger/subscriptions.json'), 'utf8')).machines, ['two']);
  assert.equal(savedAccounts(other).length, 1);
  for (const bad of [['--on'], ['--on', '-oProxyCommand=x'], ['--on', 'a b'], ['x']]) await assert.rejects(subscriptions(['all', ...bad], env, home), /Expected subscriptions all/);
  for (const bad of [['--max-age'], ['--max-age', 'x'], ['--max-age', '-1']]) await assert.rejects(subscriptions(bad, env, home), /Expected subscriptions/);
});

const inDays = (days: number) => new Date(now + days * 86_400_000).toISOString();
const holder = (name: string, session: number | null, week: number | null, days: number, extra = {}, model?: [string, number | null]) => ({
  provider: 'claude', label: name, account: 'claude-' + name, directory: '/h/' + name, sources: ['ledger'], status: 'ok', checkedAt: inDays(0),
  limits: [{ kind: 'session', usedPercent: session, resetsAt: inDays(0.1) }, { kind: 'weekly_all', usedPercent: week, resetsAt: inDays(days) },
    ...(model ? [{ kind: 'weekly_scoped', model: model[0], usedPercent: model[1], resetsAt: inDays(days) }] : [])], ...extra });

test('suggest picks the account that would lose the most, not the fullest', () => {
  const view = suggest([holder('main', 20, 7, 3.5), holder('team', 7, 17, 1.6), holder('extra', 18, 3, 6.6)], 'claude', undefined, now);
  assert.equal(view.suggested, 'team');
  assert.equal(view.command, "CLAUDE_CONFIG_DIR='/h/team' claude");
  assert.match(view.reason, /^83% of the week left, reset in 38 hours, about 52% a day\. 93% of the 5-hour/);
  assert.deepEqual(view.others.map((item: { account: string }) => item.account), ['main', 'extra']);
});

test('suggest never treats unknown, held or used-up accounts as free', () => {
  const view = suggest([
    holder('gone', 0, 0, 1, { status: 'signed-out', limits: undefined }), holder('old', 0, 0, 1, { status: 'unknown', reason: 'Refused', lastKnown: {} }),
    holder('null', null, 0, 1), holder('noweek', 0, null, 1), holder('spent', 0, 100, 1), holder('held', 0, 0, 1, { held: true }),
    holder('nosession', 0, 0, 1, { limits: [{ kind: 'weekly_all', usedPercent: 0, resetsAt: null }] }),
  ], 'claude', undefined, now);
  assert.equal(view.suggested, null);
  assert.equal(view.command, undefined);
  assert.equal(view.skipped.length, 7);
  assert.equal(suggest([], 'claude', undefined, now).suggested, null);
});

test('suggest applies a model limit only to that model', () => {
  const list = [holder('team', 0, 10, 1, {}, ['Fable', 100]), holder('main', 0, 50, 5, {}, ['Fable', 20])];
  assert.equal(suggest(list, 'claude', 'claude-opus-5-6', now).suggested, 'team');
  for (const name of ['Fable', 'claude-fable-5-2']) assert.equal(suggest(list, 'claude', name, now).suggested, 'main');
  const open = suggest(list, 'claude', undefined, now);
  assert.equal(open.suggested, 'team');
  assert.match(open.notes[0], /Nothing left for Fable/);
  // A limit that cannot be named may be the requested one.
  assert.equal(suggest([holder('odd', 0, 0, 1, {}, ['unrecognised', null])], 'claude', 'Fable', now).suggested, null);
});

test('suggest keeps low accounts for last and warns', () => {
  const tired = holder('tired', 85, 10, 1), thin = holder('thin', 0, 97, 0.3), fine = holder('fine', 10, 60, 6);
  assert.equal(suggest([tired, thin, fine], 'claude', undefined, now).suggested, 'fine');
  const last = suggest([tired], 'claude', undefined, now);
  assert.equal(last.suggested, 'tired');
  assert.match(last.notes[0], /may stop early/);
});

test('suggest counts a shared account once, names T3 instances and quotes the directory', () => {
  const t3 = holder('a', 0, 10, 2, { directory: "/h/it's", sources: ['t3:claude-a', 'ledger'] });
  const view = suggest([t3, { ...t3, directory: '/h/copy' }], 'claude', undefined, now);
  assert.deepEqual([view.t3, view.others], [['claude-a'], []]);
  assert.equal(view.command, "CLAUDE_CONFIG_DIR='/h/it'\\''s' claude");
  const own = { ...t3, directory: 'default' };
  assert.equal(suggest([own], 'claude', undefined, now).command, 'claude');
  assert.equal(suggest([own], 'claude', undefined, now, { CLAUDE_CONFIG_DIR: '/x' }).command, 'env -u CLAUDE_CONFIG_DIR claude');
});

test('suggest checks its arguments before running any CLI', async () => {
  for (const args of [[], ['agy'], ['claude', '--model'], ['claude', '--model', '--json'], ['codex', '--fresh'], ['claude', 'extra']])
    await assert.rejects(subscriptions(['suggest', ...args], { PATH: '/nonexistent' }, '/nonexistent'), /subscriptions suggest/);
});
