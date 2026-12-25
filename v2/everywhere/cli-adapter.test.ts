import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test, { type TestContext } from 'node:test';
import { PlanningStore } from '../core/planning.js';
import { startFixtureServer } from '../server/server.js';
import { accountFrom, baseEnv, cliAdapter, cliModes, findSession, parseVersion, reportRule, sessionId } from './cli-adapter.mjs';
import { addRepository, createDispatcher, localRecords, saveConfig } from './dispatcher.mjs';

// LLP 0025 qualification items and the LLP 0023 adapter contract for the CLI
// adapter, against a fake `claude` on PATH. The fake writes an init line and
// a session file the way Claude 2.1.358 does (probes 1 to 3), or exits early,
// or hangs, as each test asks. No real agent is started.
// @ref LLP 0025#qualification
// @ref LLP 0023#the-adapter-contract

const fake = `#!/usr/bin/env node
const fs = require('fs'), path = require('path'), cp = require('child_process');
const bin = __dirname;
const b = JSON.parse(fs.readFileSync(path.join(bin, 'behavior.json'), 'utf8'));
const argv = process.argv.slice(2);
if (argv[0] === '--version') { process.stdout.write((b.version || '2.1.358') + ' (Claude Code)\\n'); process.exit(0); }
const arg = name => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const session = arg('--session-id'), mode = arg('--permission-mode');
const config = process.env.CLAUDE_CONFIG_DIR || path.join(process.env.HOME, '.claude');
const cwd = process.cwd();
const file = path.join(config, 'projects', b.projectName || cwd.replace(/[^A-Za-z0-9]/g, '-'), session + '.jsonl');
const sleep = ms => new Promise(done => setTimeout(done, ms));
let stdin = '';
process.stdin.on('data', chunk => { stdin += chunk; });
process.stdin.on('end', async () => {
  const pgid = Number(cp.execFileSync('ps', ['-o', 'pgid=', '-p', String(process.pid)], { encoding: 'utf8' }).trim());
  fs.appendFileSync(path.join(bin, 'starts.jsonl'), JSON.stringify({ argv, cwd, env: Object.keys(process.env).sort(),
    configDir: process.env.CLAUDE_CONFIG_DIR || null, pid: process.pid, pgid, stdin }) + '\\n');
  if (fs.existsSync(file)) { process.stderr.write('Error: Session ID ' + session + ' is already in use.\\n'); process.exit(1); }
  if (b.stderr) process.stderr.write(b.stderr + '\\n');
  if (b.exitFirst !== undefined) { await sleep(b.exitDelay || 0); process.exit(b.exitFirst); }
  const writeFile = () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify({ type: 'session-owner', sessionId: session }) + '\\n');
    if (!b.headerOnly) fs.appendFileSync(file, JSON.stringify({ type: 'user', cwd: b.recordCwd || cwd, sessionId: session, permissionMode: mode }) + '\\n');
  };
  const init = () => process.stdout.write((b.firstLine || JSON.stringify({ type: 'system', subtype: 'init', session_id: session, cwd,
    ...(b.omitMode ? {} : { permissionMode: b.initMode || mode }) })) + '\\n');
  const start = Date.now();
  const steps = [[b.fileDelay ?? 0, writeFile], [b.initDelay ?? 0, init]].filter(([ms]) => ms >= 0).sort((x, y) => x[0] - y[0]);
  for (const [ms, step] of steps) { await sleep(Math.max(0, ms - (Date.now() - start))); step(); }
  await sleep(b.runFor || 0);
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success' }) + '\\n');
  fs.appendFileSync(path.join(bin, 'finished.jsonl'), JSON.stringify({ pid: process.pid }) + '\\n');
});
`;

type Behavior = { version?: string; exitFirst?: number; exitDelay?: number; stderr?: string; fileDelay?: number; initDelay?: number;
  runFor?: number; omitMode?: boolean; initMode?: string; headerOnly?: boolean; projectName?: string; recordCwd?: string; firstLine?: string };
type Start = { argv: string[]; cwd: string; env: string[]; configDir: string | null; pid: number; pgid: number; stdin: string };

const lines = <T,>(file: string): T[] => existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
const until = async (check: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!check()) { if (Date.now() > end) throw Error('timed out'); await new Promise(done => setTimeout(done, 10)); }
};
const key = (n: number) => 'act-' + String(n).padStart(16, '0') + '.1';

// A machine with a fake Claude on PATH, a checkout with a main branch, and an
// account config directory. Every fake process is killed afterwards.
function machineFor(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'lc-')));
  const bin = join(dir, 'bin'), home = join(dir, 'home'), config = join(dir, 'account'), checkout = join(dir, 'checkout');
  for (const path of [bin, home, config, checkout]) mkdirSync(path);
  writeFileSync(join(bin, 'claude'), fake);
  chmodSync(join(bin, 'claude'), 0o755);
  const behave = (b: Behavior = {}) => writeFileSync(join(bin, 'behavior.json'), JSON.stringify(b));
  behave();
  const git = (...args: string[]) => execFileSync('git', ['-C', checkout, '-c', 'user.name=t', '-c', 'user.email=t@example.org', ...args], { encoding: 'utf8' });
  execFileSync('git', ['init', '-q', '-b', 'main', checkout]);
  git('commit', '-q', '--allow-empty', '-m', 'base');
  // What a calling Claude session would leave in the environment.
  const env = { PATH: bin + ':' + process.env.PATH, HOME: home, CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'parent', CLAUDE_CONFIG_DIR: join(dir, 'wrong'),
    CLAUDE_CODE_CHILD_NOTES_DIR: join(dir, 'parent-notes'), TMPDIR: join(dir, 'parent-tmp'), ANTHROPIC_MODEL: 'x', T3CODE_THREAD_ID: 't' };
  const view = { provider: 'claude', suggested: 'Main', account: 'claude-' + 'ab'.repeat(32), directory: config,
    command: "CLAUDE_CONFIG_DIR='" + config + "' claude" };
  const starts = () => lines<Start>(join(bin, 'starts.jsonl'));
  const finished = () => lines<{ pid: number }>(join(bin, 'finished.jsonl'));
  t.after(() => {
    for (const s of starts()) try { process.kill(s.pid, 'SIGKILL'); } catch { /* Gone. */ }
    rmSync(dir, { recursive: true, force: true });
  });
  const adapter = (deps: Record<string, unknown> = {}) => cliAdapter({ dir: join(dir, 'cli'), env, home, account: async () => view, timeout: 2000, ...deps });
  const call = (n: number, over: Record<string, unknown> = {}) => {
    const remembered: unknown[] = [];
    return { remembered, input: { key: key(n), marker: '#dispatch:' + key(n), prompt: 'Do the task. #dispatch:' + key(n), digest: 'd',
      space: 'trial-1', repository: 'owner/repo', path: checkout, base: 'main', branch: 'ledger/' + key(n), provider: 'claude', model: 'haiku', mode: 'acceptEdits',
      remember: (data: unknown) => remembered.push(data), ...over } };
  };
  return { dir, bin, home, config, checkout, env, view, behave, git, starts, finished, adapter, call };
}

test('describe: Claude only, acceptEdits first then dontAsk, and only after a check finds an account and a qualified version', async t => {
  const m = machineFor(t);
  const a = m.adapter();
  assert.deepEqual(a.describe(), []);
  await a.refresh();
  assert.deepEqual(a.describe(), [{ provider: 'claude', models: ['default', 'opus', 'sonnet', 'haiku'], modes: cliModes }]);
  assert.deepEqual(cliModes.map(m => m.mode), ['acceptEdits', 'dontAsk']);
  for (const mode of cliModes) assert.match(mode.allows, /^[A-Z].*\.$/);
  m.behave({ version: '2.1.359' });
  const newer = m.adapter();
  await newer.refresh();
  assert.deepEqual(newer.describe(), []);
  assert.match(newer.status().reason!, /2\.1\.359 has not passed qualification/);
  const none = m.adapter({ account: async () => ({ provider: 'claude', suggested: null, reason: 'No claude account on this machine' }) });
  await none.refresh();
  assert.deepEqual([none.describe(), none.status().reason], [[], 'No usable Claude account on this machine: No claude account on this machine']);
  const missing = m.adapter({ env: { ...m.env, PATH: '/nowhere' }, claude: 'claude' });
  await missing.refresh();
  assert.deepEqual([missing.describe(), missing.status().reason], [[], 'Claude is not installed']);
  // A launch checks again, so an unqualified version never starts.
  await assert.rejects(newer.launch(m.call(1).input), /has not passed qualification/);
  assert.deepEqual(m.starts(), []);
});

test('launch: one Claude in a new worktree on the branch, in its own session, with the preset session ID, the mode and the prompt on stdin', async t => {
  const m = machineFor(t);
  m.behave({ runFor: 60_000, stderr: 'Warning: workspace not trusted' });
  const a = m.adapter();
  const { input, remembered } = m.call(1);
  const out = await a.launch(input);
  const session = sessionId(key(1));
  assert.match(session, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(sessionId(key(1)), session);
  assert.notEqual(sessionId(key(2)), session);
  assert.ok('receipt' in out);
  const log = out.receipt.log!;
  assert.match(log, /^[0-9a-f]{16}$/);
  assert.deepEqual(out.receipt, { session, mode: 'acceptEdits', account: 'Main', log });
  const [start] = m.starts();
  assert.equal(m.starts().length, 1);
  const worktree = join(m.dir, 'cli', 'worktrees', key(1));
  assert.equal(start.cwd, worktree);
  assert.deepEqual(start.argv, ['-p', '--session-id', session, '--permission-mode', 'acceptEdits', '--allowedTools', 'Bash(ledger-v2 --space trial-1 report:*)',
    '--output-format', 'stream-json', '--verbose', '--model', 'haiku']);
  assert.equal(start.stdin, input.prompt);
  // setsid: its own process group, so launchd does not kill it with the job.
  assert.equal(start.pgid, start.pid);
  // The environment is built from the account, not inherited.
  assert.equal(start.configDir, m.config);
  for (const name of ['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_CHILD_NOTES_DIR', 'TMPDIR', 'ANTHROPIC_MODEL', 'T3CODE_THREAD_ID'])
    assert.ok(!start.env.includes(name), name);
  assert.equal(m.git('-C', worktree, 'branch', '--show-current').trim(), 'ledger/' + key(1));
  assert.equal(m.git('rev-parse', 'ledger/' + key(1)).trim(), m.git('rev-parse', 'main').trim());
  // stdout and stderr go to separate files on this machine.
  const logs = join(m.dir, 'cli', 'logs');
  assert.deepEqual(readdirSync(logs).sort(), [log + '.err', log + '.out']);
  assert.match(readFileSync(join(logs, log + '.err'), 'utf8'), /workspace not trusted/);
  assert.match(readFileSync(join(logs, log + '.out'), 'utf8').split('\n')[0], /"subtype":"init"/);
  // The paths stay in the local data, recorded before the spawn and again with the pid.
  assert.deepEqual(Object.keys(remembered[0] as object).sort(), ['account', 'config', 'log', 'mode', 'session', 'version', 'worktree']);
  assert.equal((remembered[1] as { pid: number }).pid, start.pid);
  // The call returns while Claude keeps running.
  assert.deepEqual(m.finished(), []);
  // The default model passes no --model; dontAsk is passed as asked.
  await a.launch(m.call(2, { model: 'default', mode: 'dontAsk' }).input);
  assert.deepEqual(m.starts()[1].argv.slice(3), ['--permission-mode', 'dontAsk', '--allowedTools', 'Bash(ledger-v2 --space trial-1 report:*)',
    '--output-format', 'stream-json', '--verbose']);
});

test('allow rule: each launch, in either mode, carries exactly one rule, the Ledger report for the task\'s space, and nothing broader', async t => {
  const m = machineFor(t);
  m.behave({ runFor: 60_000 });
  const a = m.adapter();
  await a.launch(m.call(1, { space: 'sdk-on-call' }).input);
  await a.launch(m.call(2, { mode: 'dontAsk', space: 'A_b-9' }).input);
  for (const [i, space] of [[0, 'sdk-on-call'], [1, 'A_b-9']] as const) {
    const { argv } = m.starts()[i];
    // One rule, passed once, and no other way to add or widen permissions.
    assert.equal(argv.filter(x => x === '--allowedTools').length, 1);
    assert.equal(argv[argv.indexOf('--allowedTools') + 1], 'Bash(ledger-v2 --space ' + space + ' report:*)');
    assert.deepEqual(argv.filter(x => /^--(?:allowed-?tools|settings|setting-sources|add-dir|dangerously|permission-prompt|mcp-config|disallowed)/i.test(x)),
      ['--allowedTools']);
    assert.deepEqual(argv.filter(x => /^Bash|^\w+\(/.test(x)), ['Bash(ledger-v2 --space ' + space + ' report:*)']);
    assert.ok(!argv.some(x => /^Bash\(ledger-v2(?: --space [^ )]+)?(?::\*)?\)$|^Bash$|\*\*/.test(x)), 'no wider rule');
  }
  assert.equal(reportRule('trial'), 'Bash(ledger-v2 --space trial report:*)');
  // The space is an ID: anything that could widen or end the rule is refused, and nothing starts.
  for (const space of ['', 'a b', 'a:*', 'a)', 'a report:*) Bash(*', 's;ls', '*', 'x'.repeat(129), undefined, 7]) {
    assert.throws(() => reportRule(space as string), /space ID/);
    await assert.rejects(a.launch(m.call(3, { space }).input), /space ID/);
  }
  assert.equal(m.starts().length, 2);
  assert.equal(existsSync(join(m.dir, 'cli', 'worktrees', key(3))), false);
});

test('launch refuses what it does not offer, and never launches twice for one key', async t => {
  const m = machineFor(t);
  m.behave({ runFor: 60_000 });
  const a = m.adapter();
  await assert.rejects(a.launch(m.call(1, { provider: 'codex' }).input), /Claude only/);
  await assert.rejects(a.launch(m.call(1, { mode: 'bypassPermissions' }).input), /not offered/);
  await assert.rejects(a.launch(m.call(1, { mode: 'auto' }).input), /not offered/);
  await assert.rejects(a.launch(m.call(1, { model: 'gpt' }).input), /not offered/);
  await assert.rejects(a.launch(m.call(1, { base: 'missing' }).input), /base missing is not in the checkout/);
  assert.deepEqual(m.starts(), []);
  await a.launch(m.call(1).input);
  await assert.rejects(a.launch(m.call(1).input), /worktree for this attempt exists/);
  assert.equal(m.starts().length, 1);
});

test('mode read back: the init event\'s permissionMode is the receipt\'s mode, and a missing one is unconfirmed', async t => {
  const m = machineFor(t);
  const a = m.adapter();
  m.behave({ initMode: 'default' });
  assert.deepEqual((await a.launch(m.call(1).input) as { receipt: { mode: unknown } }).receipt.mode, 'default');
  m.behave({ omitMode: true });
  assert.deepEqual((await a.launch(m.call(2).input) as { receipt: { mode: unknown } }).receipt.mode, null);
});

test('Claude exiting before init fails the call with the exit code and stderr, and removes the empty worktree and branch', async t => {
  const m = machineFor(t);
  m.behave({ exitFirst: 1, stderr: 'Error: When using --print, --output-format=stream-json requires --verbose' });
  const a = m.adapter();
  await assert.rejects(a.launch(m.call(1).input), /exited with code 1 before it started a session: Error: When using --print/);
  assert.equal(existsSync(join(m.dir, 'cli', 'worktrees', key(1))), false);
  assert.equal(m.git('branch', '--list', 'ledger/*').trim(), '');
  // A session ID already used in that directory ends the same way (probe 3).
  m.behave({ runFor: 0 });
  const data = { session: sessionId(key(2)), config: m.config, worktree: join(m.dir, 'cli', 'worktrees', key(2)), account: 'Main', log: 'x' };
  mkdirSync(join(m.config, 'projects', data.worktree.replace(/[^A-Za-z0-9]/g, '-')), { recursive: true });
  writeFileSync(join(m.config, 'projects', data.worktree.replace(/[^A-Za-z0-9]/g, '-'), data.session + '.jsonl'), '{}\n');
  await assert.rejects(a.launch(m.call(2).input), /exited with code 1.*already in use/);
});

test('no init within the timeout runs the lookup: a session file in the worktree is delivered, none is unknown', async t => {
  const m = machineFor(t);
  const a = m.adapter({ timeout: 300 });
  m.behave({ fileDelay: 0, initDelay: -1, runFor: 60_000 });
  const found = await a.launch(m.call(1).input);
  assert.deepEqual(found, { receipt: { session: sessionId(key(1)), mode: 'acceptEdits', account: 'Main', log: (found as { receipt: { log: string } }).receipt.log } });
  m.behave({ fileDelay: -1, initDelay: -1, runFor: 60_000 });
  assert.deepEqual(await a.launch(m.call(2).input), { findings: ['no init event within 0 seconds', 'no session file with this ID', 'the started process is still running'] });
  m.behave({ firstLine: 'not json', fileDelay: -1 });
  assert.deepEqual((await a.launch(m.call(3).input) as { findings: string[] }).findings[0], 'the first line was not the init event');
});

test('lookup: globs by session ID, matches the cwd in the file, never builds the directory name, and only reads', async t => {
  const m = machineFor(t);
  const worktree = join(m.dir, 'wt');
  mkdirSync(worktree);
  const session = sessionId(key(9));
  const data = { session, config: m.config, worktree, account: 'Main', log: 'l' };
  const write = (project: string, records: object[]) => {
    mkdirSync(join(m.config, 'projects', project), { recursive: true });
    writeFileSync(join(m.config, 'projects', project, session + '.jsonl'), records.map(r => JSON.stringify(r)).join('\n') + '\n');
  };
  assert.deepEqual(findSession(null), { found: false, findings: ['no launch data on this machine'] });
  assert.deepEqual(findSession(data), { found: false, findings: ['no session file with this ID', 'no process was started'] });
  // The same ID in another directory is another session (probe 3).
  write('-other', [{ type: 'session-owner' }, { type: 'user', cwd: join(m.dir, 'other'), permissionMode: 'dontAsk' }]);
  assert.deepEqual(findSession(data), { found: false, findings: ['1 session file(s) with this ID in another directory', 'no process was started'] });
  // A cut name with a hash that the adapter could not have built.
  write('-cut-' + 'x'.repeat(190) + '-rn273z', [{ type: 'session-owner' }, { type: 'queue-operation' }, { type: 'user', cwd: worktree, permissionMode: 'acceptEdits' }]);
  assert.deepEqual(findSession(data), { found: true, receipt: { session, mode: 'acceptEdits', account: 'Main', log: 'l' }, findings: ['session file found in the worktree'] });
  // Through a symlink, the real paths match.
  const link = join(m.dir, 'link');
  execFileSync('ln', ['-s', worktree, link]);
  assert.equal(findSession({ ...data, worktree: link }).found, true);
  // A file with only its header records yet is this launch: no other has the ID.
  rmSync(join(m.config, 'projects'), { recursive: true });
  write('-anything', [{ type: 'session-owner', sessionId: session }]);
  assert.deepEqual(findSession(data), { found: true, receipt: { session, mode: null, account: 'Main', log: 'l' },
    findings: ['session file found before its first record with a working directory'] });
  const a = m.adapter();
  assert.equal((await a.lookup({ key: key(9), data })).found, true);
  assert.deepEqual(m.starts(), []);
});

test('accountFrom takes only the commands subscriptions suggest prints, and the label is never a path', () => {
  const home = '/h';
  assert.deepEqual(accountFrom({ suggested: 'Main', directory: 'default', command: 'claude' }, home), { label: 'Main', directory: 'default', config: '/h/.claude' });
  assert.deepEqual(accountFrom({ suggested: 'Main', directory: 'default', command: 'env -u CLAUDE_CONFIG_DIR claude' }, home).config, '/h/.claude');
  assert.deepEqual(accountFrom({ suggested: "Team's", directory: "/a/it's", command: "CLAUDE_CONFIG_DIR='/a/it'\\''s' claude" }, home),
    { label: "Team's", directory: "/a/it's", config: "/a/it's" });
  assert.equal(accountFrom({ suggested: '/a/b', account: 'claude-0123456789abcdef', directory: '/a/b', command: "CLAUDE_CONFIG_DIR='/a/b' claude" }, home).label,
    'claude-0123456789ab');
  assert.throws(() => accountFrom({ suggested: 'Main', directory: '/a/b', command: "CLAUDE_CONFIG_DIR='/a/b' claude; rm -rf /" }, home), /not one this adapter/);
  assert.throws(() => accountFrom({ suggested: 'Main', directory: 'relative', command: 'claude' }, home), /no config directory/);
  assert.throws(() => accountFrom({ suggested: null, reason: 'No account has a usable reading with room left' }, home), /No usable Claude account/);
  assert.deepEqual(Object.keys(baseEnv({ HOME: '/h', PATH: '/p', CLAUDECODE: '1', CLAUDE_CONFIG_DIR: '/c', TMPDIR: '/t', LANG: 'C' })).sort(), ['HOME', 'LANG', 'PATH']);
  assert.deepEqual([parseVersion('2.1.358 (Claude Code)\n'), parseVersion('Claude Code'), parseVersion('')], ['2.1.358', null, null]);
});

// ---------------------------------------------------------------------------
// Through the dispatcher, against a test host.

const signer = async (dir: string, name: string) => {
  const k = createPrivateKey(readFileSync(join(dir, name)));
  const open = createPublicKey(k);
  return { keyId: createHash('sha256').update(open.export({ type: 'spki', format: 'der' })).digest('hex'),
    publicKey: String(open.export({ type: 'spki', format: 'pem' })), signature: (body: string) => sign(null, Buffer.from(body), k).toString('base64') };
};
const choice = { installation: 'mac', repository: 'owner/repo', base: 'main', adapter: 'cli', provider: 'claude', model: 'haiku', mode: 'acceptEdits' };
let sheets = 0;
const dispatcherFile = pathToFileURL(join(import.meta.dirname, 'dispatcher.mjs')).href;
const adapterFile = pathToFileURL(join(import.meta.dirname, 'cli-adapter.mjs')).href;

async function hostFor(t: TestContext) {
  const m = machineFor(t);
  const store = PlanningStore.create(join(m.dir, 'planning.sqlite'));
  const grantFile = join(m.dir, 'planning-grants.json');
  const { server, url } = await startFixtureServer(store, m.dir, 0, undefined, undefined, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, grantFile);
  t.after(() => new Promise<void>(done => { server.close(() => { store.close(); done(); }); server.closeAllConnections(); }));
  store.apply({ action: 'create-space', operation: 'space-s', spaceId: 's', title: 's' });
  for (const id of ['a', 'b', 'c']) {
    store.apply({ action: 'create', operation: 'c-' + id, id, kind: 'task', title: 'Task ' + id });
    store.apply({ action: 'add-placement', operation: 'p-' + id, spaceId: 's', itemId: id, revision: 0 });
  }
  const root = join(m.dir, 'm');
  mkdirSync(root);
  writeFileSync(join(root, 'dispatch-key.pem'), generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const { keyId, publicKey } = await signer(root, 'dispatch-key.pem');
  writeFileSync(grantFile, JSON.stringify({ [keyId]: { publicKey, access: 'dispatch', installation: 'mac', expiresAt: Date.now() + 86_400_000 } }));
  saveConfig(root, { installation: 'mac' });
  addRepository(root, 'owner/repo', m.checkout, ['cli']);
  const requests: string[] = [];
  const fetcher = (input: string, init: RequestInit) => { requests.push(String(init.body)); return fetch(input, init); };
  const cliDir = join(root, 'dispatch', 'cli');
  const adapterDeps = { env: m.env, home: m.home, timeout: 2000 };
  const make = (deps: Record<string, unknown> = {}) => createDispatcher({ root, origin: url, signer },
    { fetch: fetcher, adapters: { cli: cliAdapter({ dir: cliDir, ...adapterDeps, account: async () => m.view }) }, ...deps });
  const start = (task = 'a', choose: Partial<typeof choice> = {}) => {
    const sheet = store.openStartSheet('s', task, 'sheet-' + String(++sheets).padStart(16, '0'));
    store.dispatchStart({ space: 's', task, action: sheet.action, sheet: sheet.prompt.sheet, prompt: sheet.prompt.revision,
      press: 'press-' + String(sheets).padStart(16, '0'), choice: { ...choice, ...choose }, confirmations: [], by: 'operator' });
    return sheet.action;
  };
  const attempt = (action: string) => store.startActions({}).find(a => a.id === action)!.attempts[0];
  // The dispatcher in another process, so a test can kill it.
  const child = (options: { crashAfterRecord?: boolean; crashAfterSpawn?: boolean }) => {
    const script = join(m.dir, 'child.mjs');
    writeFileSync(script, `
      import { createDispatcher } from ${JSON.stringify(dispatcherFile)};
      import { cliAdapter } from ${JSON.stringify(adapterFile)};
      import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
      import { readFileSync } from 'node:fs';
      import { join } from 'node:path';
      const { root, origin, cliDir, deps, view, crashAfterRecord, crashAfterSpawn } = JSON.parse(process.env.LEDGER_CHILD);
      const signer = async (dir, name) => {
        const key = createPrivateKey(readFileSync(join(dir, name)));
        const open = createPublicKey(key);
        return { keyId: createHash('sha256').update(open.export({ type: 'spki', format: 'der' })).digest('hex'),
          signature: body => sign(null, Buffer.from(body), key).toString('base64') };
      };
      const kill = () => process.kill(process.pid, 'SIGKILL');
      const cli = cliAdapter({ dir: cliDir, ...deps, account: async () => view, hooks: { afterSpawn: crashAfterSpawn ? kill : undefined } });
      const d = createDispatcher({ root, origin, signer }, { adapters: { cli }, hooks: { afterRecord: crashAfterRecord ? kill : undefined } });
      await d.cycle();
      await d.idle();
    `);
    const proc = spawn(process.execPath, [script], { env: { ...process.env, LEDGER_CHILD: JSON.stringify({ root, origin: url, cliDir, deps: adapterDeps,
      view: m.view, ...options }) }, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', chunk => { stderr += chunk; });
    return new Promise<{ code: number | null; signal: string | null; stderr: string }>(done => proc.on('exit', (code, signal) => done({ code, signal, stderr })));
  };
  return { ...m, store, url, root, cliDir, requests, make, start, attempt, child };
}

const noPath = (h: { requests: string[]; dir: string }) => {
  for (const body of h.requests) {
    for (const path of [h.dir, tmpdir(), '/Users/', '~/']) assert.ok(!body.includes(path), body);
    assert.doesNotMatch(body, /"\/|=\//);
  }
};

test('dispatch: Start offers the CLI adapter, the claim gives one session in the new worktree, and the host gets the receipt without a path', async t => {
  const h = await hostFor(t);
  h.behave({ runFor: 60_000 });
  const d = h.make();
  assert.throws(() => h.start(), /no longer offers/);
  await d.cycle();
  const [online] = h.store.dispatchers();
  assert.deepEqual(online.offer.repositories[0].adapters, [{ adapter: 'cli', providers: [{ provider: 'claude', models: ['default', 'opus', 'sonnet', 'haiku'], modes: cliModes }] }]);
  for (const wrong of [{ mode: 'bypassPermissions' }, { mode: 'auto' }, { provider: 'codex' }]) assert.throws(() => h.start('a', wrong), /no longer offers/);
  const action = h.start();
  await d.cycle();
  await d.idle();
  const attempt = h.attempt(action);
  assert.equal(attempt.state, 'delivered');
  assert.deepEqual(attempt.receipt, { session: sessionId(action + '.1'), mode: 'acceptEdits', account: 'Main', log: attempt.receipt!.log });
  assert.deepEqual(attempt.flags.map(f => f.name), []);
  assert.equal(h.starts().length, 1);
  assert.equal(h.starts()[0].cwd, join(h.cliDir, 'worktrees', action + '.1'));
  assert.match(h.starts()[0].stdin, new RegExp('#dispatch:' + action + '\\.1'));
  // The rule names the space the claim came from.
  assert.match(h.starts()[0].stdin, /Task: space s, item a,/);
  assert.equal(h.starts()[0].argv[h.starts()[0].argv.indexOf('--allowedTools') + 1], 'Bash(ledger-v2 --space s report:*)');
  // A later poll and a repeated claim launch nothing.
  await d.cycle();
  await d.idle();
  assert.equal(h.starts().length, 1);
  noPath(h);
});

test('dispatch: a mode that does not read back is delivered with mode not confirmed; Claude exiting first is failed', async t => {
  const h = await hostFor(t);
  const d = h.make();
  await d.cycle();
  h.behave({ omitMode: true, runFor: 60_000 });
  const first = h.start('a');
  await d.cycle();
  await d.idle();
  assert.equal(h.attempt(first).state, 'delivered');
  assert.equal(h.attempt(first).receipt!.mode, null);
  assert.deepEqual(h.attempt(first).flags.map(f => f.name), ['mode not confirmed']);
  h.behave({ exitFirst: 1, stderr: 'Error: bad flag in ' + h.dir });
  const second = h.start('b');
  await d.cycle();
  await d.idle();
  assert.equal(h.attempt(second).state, 'failed');
  assert.deepEqual(h.attempt(second).reason, { kind: 'adapter', message: 'Claude exited with code 1 before it started a session: Error: bad flag in [path]' });
  noPath(h);
});

test('crash between the record and the call: the restart looks up, reports unknown, and no Claude starts', async t => {
  const h = await hostFor(t);
  await h.make().cycle();
  const action = h.start();
  const killed = await h.child({ crashAfterRecord: true });
  assert.equal(killed.signal, 'SIGKILL', killed.stderr);
  assert.deepEqual((await localRecords(h.root)).map(r => r.state), ['interrupted']);
  const d = h.make();
  assert.deepEqual(await d.recover(), [{ id: action + '.1', state: 'interrupted' }]);
  const attempt = h.attempt(action);
  assert.equal(attempt.state, 'unknown');
  assert.deepEqual(attempt.events.find(e => e.kind === 'result')!.findings, ['interrupted before a result', 'no launch data on this machine']);
  await d.cycle();
  await d.idle();
  assert.deepEqual(h.starts(), []);
  noPath(h);
});

test('crash between the spawn and init: Claude keeps running, and the lookup gives delivered when its session file is there', async t => {
  const h = await hostFor(t);
  await h.make().cycle();
  // The file comes after the dispatcher is gone, as Claude writes it about a second in.
  h.behave({ fileDelay: 300, initDelay: 400, runFor: 200 });
  const action = h.start();
  const killed = await h.child({ crashAfterSpawn: true });
  assert.equal(killed.signal, 'SIGKILL', killed.stderr);
  // The agent outlives the dispatcher and finishes its run.
  await until(() => h.finished().length === 1);
  const d = h.make();
  assert.deepEqual(await d.recover(), [{ id: action + '.1', state: 'interrupted' }]);
  const attempt = h.attempt(action);
  assert.equal(attempt.state, 'delivered');
  assert.deepEqual(attempt.receipt, { session: sessionId(action + '.1'), mode: 'acceptEdits', account: 'Main', log: attempt.receipt!.log });
  await d.cycle();
  await d.idle();
  assert.equal(h.starts().length, 1);
  noPath(h);
});

test('crash between the spawn and init: no session file on disk gives unknown, and no second Claude starts', async t => {
  const h = await hostFor(t);
  await h.make().cycle();
  h.behave({ fileDelay: -1, initDelay: -1, runFor: 60_000 });
  const action = h.start();
  const killed = await h.child({ crashAfterSpawn: true });
  assert.equal(killed.signal, 'SIGKILL', killed.stderr);
  await until(() => h.starts().length === 1);
  const d = h.make();
  await d.recover();
  const attempt = h.attempt(action);
  assert.equal(attempt.state, 'unknown');
  assert.deepEqual(attempt.events.find(e => e.kind === 'result')!.findings,
    ['interrupted before a result', 'no session file with this ID', 'the started process is still running']);
  await d.cycle();
  await d.idle();
  assert.equal(h.starts().length, 1);
  noPath(h);
});
