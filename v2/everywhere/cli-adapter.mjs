// The CLI dispatch adapter of LLP 0025. It starts Claude in the background, in
// its own session, in a new worktree on the attempt's branch, with a session ID
// made from the attempt's key. It waits for the first stream-json line, the
// `system`/`init` event, and returns the session ID, the effective mode, the
// account label and an opaque log ID. Paths stay in the local record.
// @ref LLP 0025#method
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { subscriptions } from './subscriptions.mjs';

// The Claude versions this LLP's qualification passed on.
// @ref LLP 0025#qualification
export const qualifiedVersions = ['2.1.358'];
export const initTimeout = 30_000;
const refreshEvery = 5 * 60_000;

// acceptEdits first: it is the default the Start sheet picks.
// @ref LLP 0025#runtime-mode
export const cliModes = [
  { mode: 'acceptEdits', allows: 'Edits files and runs simple file commands inside its new worktree only, and sends its report with ledger-v2. Edits outside the worktree are refused, and the machine\'s hooks still apply.' },
  { mode: 'dontAsk', allows: 'Reads files, runs read-only commands and sends its report with ledger-v2. It can change nothing else that the machine\'s allow rules do not name.' },
];
// `default` passes no --model, so the account's own default applies.
export const cliModels = ['default', 'opus', 'sonnet', 'haiku'];

// A name-based UUID (version 5) from the attempt's key, so the lookup can
// derive it again. Claude records it apart from the prompt.
// @ref LLP 0025#correlation-and-lookup
const namespace = Buffer.from('6f1d2c8a4b7e4f0e9a3c5d2e1f0a9b8c', 'hex');
export function sessionId(key) {
  const bytes = createHash('sha1').update(namespace).update(String(key)).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

// The one Bash command the agent may run beyond what its mode allows: the
// Ledger client's report for the task's space, in the form `ledger-v2
// --space SPACE report ...`. In -p mode nobody can approve a command, so
// without it the agent's marker report is refused in both modes. Claude
// matches the rule as a prefix of the whole command, at a word boundary, and
// refuses a command chained with &&, ;, |, &, $(...), backticks or an
// environment prefix, so this allows the report and nothing else. The
// space is an ID, never free text.
// @ref LLP 0025#launch
export function reportRule(space) {
  if (typeof space !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(space)) throw Error('Expected the task\'s space ID');
  return 'Bash(ledger-v2 --space ' + space + ' report:*)';
}

// The child's environment is built, never inherited: a Claude started from
// inside another Claude session would otherwise take that session's
// variables. Only these pass, and the account adds CLAUDE_CONFIG_DIR.
// @ref LLP 0025#launch
const passed = /^(?:HOME|USER|LOGNAME|PATH|SHELL|LANG|LC_[A-Z]+|TZ|SSH_AUTH_SOCK|__CF_USER_TEXT_ENCODING|XDG_(?:CONFIG|DATA|CACHE|STATE)_HOME|HTTPS?_PROXY|https?_proxy|NO_PROXY|no_proxy|NODE_EXTRA_CA_CERTS)$/;
export function baseEnv(env) {
  const out = {};
  for (const [name, value] of Object.entries(env ?? {})) if (passed.test(name) && typeof value === 'string') out[name] = value;
  return out;
}
export const childEnv = (env, account) => ({ ...baseEnv(env), ...(account.directory !== 'default' && { CLAUDE_CONFIG_DIR: account.directory }) });

const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const plainLabel = value => typeof value === 'string' && value.length <= 80 && !/[@/\\~\p{Cc}]/u.test(value) && value.trim() ? value : null;

// What `subscriptions suggest claude` names: the account, its config
// directory and the command that starts it. Only the three commands that
// command can print are accepted, so the environment above is that command's.
// @ref LLP 0025#launch
export function accountFrom(view, home) {
  if (!view?.suggested) throw Error('No usable Claude account on this machine' + (view?.reason ? ': ' + view.reason : ''));
  const { directory, command } = view;
  if (typeof directory !== 'string' || (directory !== 'default' && !isAbsolute(directory))) throw Error('The account command names no config directory');
  const expected = directory === 'default' ? ['claude', 'env -u CLAUDE_CONFIG_DIR claude'] : ['CLAUDE_CONFIG_DIR=' + quote(directory) + ' claude'];
  if (!expected.includes(command)) throw Error('The account command is not one this adapter can run');
  const label = plainLabel(view.suggested) ?? 'claude-' + String(view.account ?? '').replace(/^claude-/, '').slice(0, 12);
  return { label, directory, config: directory === 'default' ? join(home, '.claude') : directory };
}

const run = (command, args, options) => new Promise((done, fail) =>
  execFile(command, args, { timeout: 20_000, maxBuffer: 1 << 20, ...options }, (error, stdout, stderr) =>
    error ? fail(Object.assign(error, { stderr: String(stderr ?? '') })) : done(String(stdout))));

export function parseVersion(text) { return String(text ?? '').match(/^\s*(\d+\.\d+\.\d+)\b/)?.[1] ?? null; }

const real = path => { try { return realpathSync(path); } catch { return path; } };
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };

// The first records of a session file, up to the first `cwd`. Claude writes
// header records without one first, then the first `user` record with `cwd`
// and `permissionMode`.
function firstRecords(file) {
  let text = '';
  try {
    const fd = openSync(file, 'r');
    try { const buffer = Buffer.alloc(256 * 1024); text = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0)).toString('utf8'); }
    finally { closeSync(fd); }
  } catch { return {}; }
  let mode;
  for (const line of text.split('\n')) {
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    if (mode === undefined && typeof record?.permissionMode === 'string') mode = record.permissionMode;
    if (typeof record?.cwd === 'string') return { cwd: record.cwd, mode: mode ?? null };
  }
  return { mode: mode ?? null };
}

// Reads only: list <config>/projects/*/<session>.jsonl and match the `cwd` in
// each against the stored worktree. The directory name is never built, since
// Claude cuts long names and adds a hash the adapter cannot recompute. No file
// is `unknown`, never "not started": a process killed in its first second
// leaves none.
// @ref LLP 0025#correlation-and-lookup
export function findSession(data) {
  if (!data?.session || !data?.config || !data?.worktree) return { found: false, findings: ['no launch data on this machine'] };
  let dirs = [];
  try { dirs = readdirSync(join(data.config, 'projects')); } catch { /* No projects yet. */ }
  const matches = dirs.map(name => join(data.config, 'projects', name, data.session + '.jsonl')).filter(file => statSync(file, { throwIfNoEntry: false })?.isFile());
  const receipt = mode => ({ session: data.session, mode, account: data.account, ...(data.log && { log: data.log }) });
  const worktree = real(data.worktree);
  let elsewhere = 0, pending = false;
  for (const file of matches) {
    const { cwd, mode } = firstRecords(file);
    if (cwd === undefined) { pending = true; continue; }
    if (real(cwd) === worktree) return { found: true, receipt: receipt(mode), findings: ['session file found in the worktree'] };
    elsewhere++;
  }
  // Only this attempt's launch has this ID, so a file still without a cwd is it.
  if (pending) return { found: true, receipt: receipt(null), findings: ['session file found before its first record with a working directory'] };
  const findings = [matches.length ? elsewhere + ' session file(s) with this ID in another directory' : 'no session file with this ID'];
  if (data.pid) findings.push(alive(data.pid) ? 'the started process is still running' : 'the started process has exited');
  else findings.push('no process was started');
  return { found: false, findings };
}

// Waits for the first line on stdout, Claude's exit, or the timeout.
function firstLine(child, out, timeout) {
  const read = () => {
    try {
      const fd = openSync(out, 'r');
      try { const buffer = Buffer.alloc(64 * 1024); const text = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0)).toString('utf8');
        const end = text.indexOf('\n'); return end >= 0 ? text.slice(0, end) : null; }
      finally { closeSync(fd); }
    } catch { return null; }
  };
  return new Promise(resolve => {
    let done = false;
    const finish = value => { if (done) return; done = true; clearInterval(timer); clearTimeout(limit); resolve(value); };
    const timer = setInterval(() => { const line = read(); if (line !== null) finish({ line }); }, 25);
    const limit = setTimeout(() => finish({ timeout: true }), timeout);
    child.once('exit', (code, signal) => { const line = read(); finish(line !== null ? { line } : { exit: { code, signal } }); });
    child.once('error', error => finish({ error }));
  });
}

const tail = (file, max = 400) => { try { return readFileSync(file, 'utf8').trim().slice(-max); } catch { return ''; } };

// `deps` replace the account command, the environment, the home directory,
// the Claude executable, the qualified versions, the timeout and the clock in
// tests. `hooks.afterSpawn` lets a test stop between the spawn and `init`.
export function cliAdapter({ dir, ...deps }) {
  const env = deps.env ?? process.env;
  const home = deps.home ?? homedir();
  const claude = deps.claude ?? 'claude';
  const qualified = deps.qualified ?? qualifiedVersions;
  const timeout = deps.timeout ?? initTimeout;
  const now = deps.now ?? Date.now;
  const hooks = deps.hooks ?? {};
  const account = deps.account ?? (base => subscriptions(['suggest', 'claude', '--json'], base, home, false, () => {}));
  const worktrees = join(dir, 'worktrees'), logs = join(dir, 'logs');
  let state = { available: false, reason: 'Not checked yet', checkedAt: 0 };

  // Availability: a usable account, and a Claude version that passed.
  // @ref LLP 0025#receipt-and-availability
  async function check() {
    try {
      const chosen = accountFrom(await account(baseEnv(env)), home);
      const text = await run(claude, ['--version'], { env: childEnv(env, chosen), cwd: tmpdir() });
      const version = parseVersion(text);
      if (!version) return { available: false, reason: 'Could not read the Claude version' };
      if (!qualified.includes(version)) return { available: false, version, reason: 'Claude ' + version + ' has not passed qualification for this adapter' };
      return { available: true, version, account: chosen };
    } catch (error) { return { available: false, reason: error.code === 'ENOENT' ? 'Claude is not installed' : String(error.message ?? error) }; }
  }
  async function refresh(force = false) {
    if (force || now() - state.checkedAt >= refreshEvery) state = { ...await check(), checkedAt: now() };
    return state;
  }

  const git = (cwd, args) => run('git', ['-C', cwd, ...args], { env: baseEnv(env) });
  async function resolveBase(path, base) {
    if (typeof base !== 'string' || !base || base.startsWith('-')) throw Error('Expected a base branch');
    for (const ref of [base, 'refs/remotes/origin/' + base]) {
      try { return (await git(path, ['rev-parse', '--verify', '--quiet', ref + '^{commit}'])).trim(); } catch { /* Try the next. */ }
    }
    throw Error('The base ' + base + ' is not in the checkout');
  }
  async function discard(path, worktree, branch) {
    await git(path, ['worktree', 'remove', '--force', worktree]).catch(() => {});
    await git(path, ['branch', '-D', branch]).catch(() => {});
  }

  // One launch per call; the dispatcher calls it once per local record.
  // @ref LLP 0023#the-adapter-contract
  async function launch(call) {
    if (call.provider !== 'claude') throw Error('This adapter offers Claude only');
    if (!cliModes.some(m => m.mode === call.mode)) throw Error('Mode ' + call.mode + ' is not offered by this adapter');
    if (!cliModels.includes(call.model)) throw Error('Model ' + call.model + ' is not offered by this adapter');
    const rule = reportRule(call.space);
    const ready = await refresh(true);
    if (!ready.available) throw Error(ready.reason);
    const chosen = ready.account;
    const session = sessionId(call.key);
    mkdirSync(worktrees, { recursive: true, mode: 0o700 });
    mkdirSync(logs, { recursive: true, mode: 0o700 });
    const worktree = join(realpathSync(worktrees), call.key);
    if (existsSync(worktree)) throw Error('The worktree for this attempt exists already');
    const commit = await resolveBase(call.path, call.base);
    const log = randomBytes(8).toString('hex');
    const out = join(logs, log + '.out'), err = join(logs, log + '.err');
    // Recorded before anything starts, so a crash from here on can be looked up.
    const data = { session, config: chosen.config, worktree, account: chosen.label, log, version: ready.version, mode: call.mode };
    call.remember(data);
    try { await git(call.path, ['worktree', 'add', '--quiet', '-b', call.branch, worktree, commit]); }
    catch (error) { throw Error('git worktree add failed: ' + (error.stderr || error.message).trim()); }
    const args = ['-p', '--session-id', session, '--permission-mode', call.mode, '--allowedTools', rule, '--output-format', 'stream-json', '--verbose',
      ...(call.model !== 'default' ? ['--model', call.model] : [])];
    const outFd = openSync(out, 'wx', 0o600), errFd = openSync(err, 'wx', 0o600);
    let child;
    try {
      // detached: setsid(2), so Claude has its own session and process group
      // and no controlling terminal, and outlives the dispatcher's job.
      child = spawn(claude, args, { cwd: worktree, env: childEnv(env, chosen), detached: true, stdio: ['pipe', outFd, errFd] });
    } finally { closeSync(outFd); closeSync(errFd); }
    child.stdin.on('error', () => {});
    child.stdin.end(call.prompt);
    if (child.pid) call.remember({ ...data, pid: child.pid, spawnedAt: now() });
    await hooks.afterSpawn?.(call.key);
    const first = await firstLine(child, out, timeout);
    child.unref();
    if (first.error || first.exit) {
      await discard(call.path, worktree, call.branch);
      if (first.error) throw Error(first.error.code === 'ENOENT' ? 'Claude is not installed' : 'Could not start Claude: ' + first.error.message);
      const { code, signal } = first.exit;
      throw Error('Claude exited ' + (signal ? 'on ' + signal : 'with code ' + code) + ' before it started a session' + (tail(err) ? ': ' + tail(err) : ''));
    }
    let event = null;
    if (first.line !== undefined) try { event = JSON.parse(first.line); } catch { /* Not JSON. */ }
    if (event?.type === 'system' && event.subtype === 'init' && (event.session_id === undefined || event.session_id === session))
      return { receipt: { session, mode: typeof event.permissionMode === 'string' ? event.permissionMode : null, account: chosen.label, log } };
    const found = findSession({ ...data, pid: child.pid });
    if (found.found) return { receipt: found.receipt };
    return { findings: [first.timeout ? 'no init event within ' + Math.round(timeout / 1000) + ' seconds' : 'the first line was not the init event', ...found.findings] };
  }

  return {
    name: 'cli',
    // Claude only, and only for a version that passed qualification.
    describe: () => state.available ? [{ provider: 'claude', models: [...cliModels], modes: cliModes.map(m => ({ ...m })) }] : [],
    refresh,
    status: () => ({ available: state.available, reason: state.reason, version: state.version ?? null }),
    launch,
    // Reads only; it never starts or repeats a launch.
    async lookup({ data }) { return findSession(data); },
  };
}
