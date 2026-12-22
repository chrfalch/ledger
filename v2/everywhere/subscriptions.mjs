// Subscription accounts on this machine. It runs only the official CLIs,
// never reads or passes on a token and needs no Ledger host or T3. Sign-in
// is the provider's own login, attached to the operator's terminal.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, hostname, tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';

export const subscriptionSchema = {
  usage: 'subscriptions [--fresh | --max-age MINUTES] [--claude DIR]... [--codex DIR]...',
  all: 'subscriptions all [--on HOST,HOST] [--fresh] [--table | --json]. One view of this machine and the listed ones over SSH, each account once. --on remembers the hosts for next time. Other machines may answer with readings up to an hour old. Accounts carry usedPercent. The table shows what is left.',
  suggest: 'subscriptions suggest claude|codex [--model NAME] [--text | --json]. Names one account on this machine for a new session, why, and the command that starts it. suggested is null when none is usable. Add your own flags, such as the model, to command. t3 lists the T3 provider instances for that account and is empty when T3 cannot use it. It starts and reserves nothing.',
  add: 'subscriptions add claude|codex DIR|default --label LABEL [--share-instructions]. Remembers a config directory on this machine. Prepares a Claude directory with the Ledger skill and, on request, links to CLAUDE.md and rules.',
  login: 'subscriptions login [LABEL]... [--on HOST,HOST]. Operator only, in a terminal. Signs in every listed account that is signed out or ends within 7 days, or the named ones. --on repeats this over SSH on each host. Over SSH a Claude login already in the Keychain is refused as needs-local-terminal.',
  forget: 'subscriptions forget LABEL. Removes the entry only. The directory and sign-in stay.',
  profiles: 'Reads the default profiles, any profile this shell selects and the T3 provider instances on this machine. Add other config directories with --claude or --codex.',
  status: 'ok | signed-out | not-installed | no-subscription | unknown. Only ok carries limits. Unknown is never free capacity. Claude is unknown when its saved login or usage may belong to another account.',
  age: 'checkedAt is when the usage was read. Claude readings are reused for 5 minutes and marked cached. --fresh reads again. If Claude refuses, lastKnown holds the previous reading. Never treat it as current.',
  account: 'Fingerprint of the signed-in account. The same value on two profiles or machines is one shared allowance. Never add them together.',
  limits: 'usedPercent per window with resetsAt. A limit with model applies to that model only. usedPercent null means unknown. Antigravity limits apply per model group and it never names its account, so readings from two machines may be one allowance.',
  rules: 'Reading is local, uses no model tokens, sends nothing to the Ledger host and prints no email, token or raw account ID. Never run login for the operator or handle a sign-in code. A reading does not prove which account a running worker uses.',
};

const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && value.trim() !== '';
// Short display values only. Anything else a provider returns is dropped.
const label = value => text(value) && /^[\p{L}\p{N} _.:()-]{1,64}$/u.test(value) ? value : null;
const digest = (scope, value) => createHash('sha256').update('ledger:' + scope + ':v1\0' + value).digest('hex');
const stamp = ms => new Date(ms).toISOString();
const signInHere = 'Run subscriptions login for it in a terminal on that machine, not over SSH.';
const unknown = reason => ({ status: 'unknown', reason });

function limit(kind, used, reset, now, model) {
  const resetMs = typeof reset === 'number' ? reset * 1000 : text(reset) ? Date.parse(reset) : NaN;
  const known = Number.isFinite(resetMs) && Math.abs(resetMs) < 8.64e15;
  const valid = typeof used === 'number' && used >= 0 && used <= 100 &&
    (reset === null || reset === undefined ? used === 0 : known && resetMs > now);
  return { kind, ...(model ? { model } : {}), usedPercent: valid ? used : null, resetsAt: known ? stamp(resetMs) : null };
}

const claudeIdentity = value => object(value) && value.loggedIn === true && value.authMethod === 'claude.ai' &&
  text(value.orgId) && text(value.email) ? value.orgId + '\0' + value.email.trim().toLowerCase() : null;

const claudeAccount = before => ({
  account: 'claude-' + digest('claude:account', claudeIdentity(before)),
  organization: 'claude-org-' + digest('claude:organization', before.orgId),
  plan: label(before.subscriptionType),
  loginExpiresAt: Number.isFinite(Date.parse(before.loginExpiresAt)) ? stamp(Date.parse(before.loginExpiresAt)) : null,
});

export function claudeReading(before, usage, after, now) {
  if (!object(before) || typeof before.loggedIn !== 'boolean') return unknown('Unrecognised sign-in status');
  if (!before.loggedIn) return { status: 'signed-out' };
  if (before.authMethod !== 'claude.ai') return { status: 'no-subscription', reason: 'Signed in without a Claude subscription' };
  const identity = claudeIdentity(before);
  if (!identity) return unknown('The CLI did not identify the account');
  if (identity !== claudeIdentity(after)) return unknown('The account changed while reading');
  // The displayed account comes from the profile. The usage comes from the stored login.
  const base = claudeAccount(before);
  if ([before, after].some(item => text(item.storedLoginOrganizationUuid) && item.storedLoginOrganizationUuid !== item.orgId))
    return { ...unknown('The saved login belongs to another account. ' + signInHere), ...base };
  const entries = usage?.rate_limits?.limits;
  if (!Array.isArray(entries) || !entries.length) return { ...unknown('The CLI returned no subscription limits'), ...base };
  const limits = entries.map(entry => {
    if (!object(entry)) return limit('unrecognised', null, null, now);
    // A scope we cannot name must not look like a limit on every model.
    const scoped = entry.scope !== null && entry.scope !== undefined;
    const model = scoped ? label(entry.scope?.model?.display_name) ?? 'unrecognised' : undefined;
    return limit(label(entry.kind) ?? 'unrecognised', entry.percent, entry.resets_at, now, model);
  });
  const missing = ['session', 'weekly_all'].filter(kind => !limits.some(item => item.kind === kind));
  return { status: 'ok', ...base, limits, ...(missing.length ? { missing } : {}) };
}

// Reports what remains per model group and never names the account.
export function antigravityReading(value, now) {
  const groups = value?.status === 'SUCCESS' && value.command?.name === 'usage' ? value.command.data?.groups : null;
  if (!Array.isArray(groups) || !groups.length) return unknown('Not signed in, or its usage could not be read');
  const kinds = { '5h': 'session', weekly: 'weekly_all' };
  return { status: 'ok', limits: groups.flatMap(group => (Array.isArray(group?.buckets) ? group.buckets : [null]).map(bucket => {
    const rest = bucket?.remaining_fraction;
    return limit(Object.hasOwn(kinds, bucket?.window ?? '') ? kinds[bucket.window] : 'unrecognised',
      typeof rest === 'number' ? Math.round((1 - rest) * 1000) / 10 : null, bucket?.reset_time, now, label(group?.name) ?? 'unrecognised');
  })) };
}

const codexIdentity = value => {
  const workspace = value?.workspaceRouting?.chatgptAccountId;
  return value?.account?.type === 'chatgpt' && text(value.userId) && text(workspace) ? value.userId + '\0' + workspace : null;
};

export function codexReading(before, rates, after, now) {
  if (!object(before)) return unknown('Unrecognised sign-in status');
  if (before.account === null) return { status: 'signed-out' };
  if (object(before.account) && text(before.account.type) && before.account.type !== 'chatgpt')
    return { status: 'no-subscription', reason: 'Signed in without a ChatGPT subscription' };
  const identity = codexIdentity(before);
  if (!identity) return unknown('The CLI did not identify the account');
  if (identity !== codexIdentity(after)) return unknown('The account changed while reading');
  const workspace = before.workspaceRouting.chatgptAccountId;
  // Same fingerprint as v2/subscriptions/codex.ts, so readings can be joined.
  const base = { account: 'codex-' + digest('codex:workspace', workspace), plan: label(before.account.planType) };
  if (!object(rates) || rates.accountId !== workspace || !object(rates.rateLimits))
    return { ...unknown('The CLI returned no limits for this account'), ...base };
  const buckets = object(rates.rateLimitsByLimitId) && Object.keys(rates.rateLimitsByLimitId).length
    ? Object.entries(rates.rateLimitsByLimitId) : [['codex', rates.rateLimits]];
  const limits = buckets.flatMap(([id, bucket]) => ['primary', 'secondary'].flatMap(slot => {
    const window = bucket?.[slot];
    if (window === null || (window === undefined && slot === 'secondary')) return [];
    const minutes = window?.windowDurationMins;
    const kind = minutes === 300 ? 'session' : minutes === 10080 ? 'weekly_all' :
      Number.isSafeInteger(minutes) && minutes > 0 ? minutes + '_minutes' : 'unrecognised';
    return [limit(kind, window?.usedPercent, window?.resetsAt, now,
      id === 'codex' ? undefined : label(bucket?.limitName) ?? label(id) ?? 'unrecognised')];
  }));
  if (!limits.length) return { ...unknown('The CLI returned no subscription limits'), ...base };
  return { status: 'ok', ...base, ...(rates.ordinaryUsageAllowed === false ? { held: true } : {}), limits };
}

// Resolves to stdout and the exit code. Provider errors are never echoed.
function run(command, args, env, timeout = 20_000) {
  return new Promise(done => {
    const child = spawn(command, args, { env, cwd: tmpdir(), stdio: ['ignore', 'pipe', 'ignore'], timeout, killSignal: 'SIGKILL' });
    let out = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { if (out.length < 4_000_000) out += chunk; });
    child.on('error', error => done({ missing: error.code === 'ENOENT', out: '' }));
    child.on('close', () => done({ out }));
  });
}
const parse = value => { try { return JSON.parse(value); } catch { return undefined; } };

const keychainEntry = dir => 'Claude Code-credentials' + (dir ? '-' + createHash('sha256').update(dir).digest('hex').slice(0, 8) : '');
// Dates only. The secret is never requested.
async function savedLogins(env, home) {
  const dir = env.CLAUDE_CONFIG_DIR;
  let file = null;
  try { file = statSync(join(dir ?? join(home, '.claude'), '.credentials.json')).mtimeMs; } catch { /* No file login. */ }
  const { out } = await run('security', ['find-generic-password', '-s', keychainEntry(dir)], env);
  const date = /"mdat"<timedate>=.*?"(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)Z/.exec(out);
  return { file, keychain: date ? Date.parse(`${date[1]}-${date[2]}-${date[3]}T${date[4]}:${date[5]}:${date[6]}Z`) : out ? 0 : null };
}

// Recent readings and unresolved double logins, by profile directory.
const cachePath = home => join(home, '.config/ledger/subscription-readings.json');
function cached(home) {
  try { const data = parse(readFileSync(cachePath(home), 'utf8')); if (data?.version === 1 && object(data.profiles)) return data.profiles; } catch { /* No cache. */ }
  return {};
}
function remember(home, changes) {
  const next = { ...cached(home), ...changes };
  if (JSON.stringify(next) !== JSON.stringify(cached(home))) writePrivate(cachePath(home), { version: 1, profiles: next });
}
const minute = 60_000;
const usable = (entry, now) => Array.isArray(entry.limits) && Date.parse(entry.checkedAt) <= now &&
  entry.limits.every(item => object(item) && (item.resetsAt === null || Date.parse(item.resetsAt) > now));

// The same window can be reported a second apart from one read to the next.
const sameReset = (a, b) => a === b || Math.abs(Date.parse(a) - Date.parse(b)) <= 2 * minute;

// Two accounts with the same windows and use are one login read twice. Neither can be trusted.
export function rejectCopies(results) {
  const window = (item, kind) => item.limits?.find(entry => entry.kind === kind && !entry.model);
  const same = (a, b) => ['session', 'weekly_all'].every(kind => {
    const [x, y] = [window(a, kind), window(b, kind)];
    return x && y && sameReset(x.resetsAt, y.resetsAt) && x.usedPercent !== null && y.usedPercent !== null && Math.abs(x.usedPercent - y.usedPercent) <= 1;
  }) && window(a, 'weekly_all').resetsAt !== null;
  return results.map(item => {
    if (item.status !== 'ok' || !results.some(other => other.status === 'ok' && other.provider === item.provider &&
        other.account !== item.account && same(item, other))) return item;
    const { limits, missing, cached: reused, ...rest } = item;
    return { ...rest, ...unknown('Another account shows the same usage, so one login is wrong. ' + signInHere) };
  });
}

async function readClaude(env, home, last, maxAge) {
  const status = () => run('claude', ['auth', 'status', '--json'], env);
  const first = await status();
  if (first.missing) return { status: 'not-installed' };
  const before = parse(first.out);
  if (!claudeIdentity(before)) return claudeReading(before, undefined, undefined, Date.now());
  const base = claudeAccount(before);
  const logins = await savedLogins(env, home);
  // A later Keychain refresh hides the date difference, so remember that file until the next sign-in.
  if (logins.file !== null && logins.keychain !== null &&
      (logins.file > logins.keychain + 1000 || last?.split === logins.file))
    return { ...unknown('Two saved logins. The Keychain may still hold an older account. ' + signInHere), ...base, split: logins.file };
  const known = last?.account === base.account && usable(last, Date.now()) ? last : undefined;
  if (known && Date.now() - Date.parse(known.checkedAt) < maxAge)
    return { status: 'ok', ...base, limits: known.limits, checkedAt: known.checkedAt, cached: true };
  // Skip user hooks and MCP servers. The report is local to the CLI and uses no tokens.
  const report = await run('claude', ['-p', '/usage', '--output-format', 'stream-json', '--verbose',
    '--no-session-persistence', '--strict-mcp-config', '--setting-sources', ''], env);
  const usage = report.out.split('\n').map(parse).find(event => object(event?.usage_report))?.usage_report;
  const reading = claudeReading(before, usage, parse((await status()).out), Date.now());
  // Claude refuses frequent requests. Show the last reading with its age, never as current.
  return reading.status === 'unknown' && reading.account && known ?
    { ...reading, lastKnown: { checkedAt: known.checkedAt, limits: known.limits } } : reading;
}

async function readCodex(env) {
  const child = spawn('codex', ['app-server', '--stdio'], { env, cwd: tmpdir(), stdio: ['pipe', 'pipe', 'ignore'], timeout: 20_000, killSignal: 'SIGKILL' });
  const lines = createInterface({ input: child.stdout });
  let missing = false;
  child.on('error', error => { missing = error.code === 'ENOENT'; lines.close(); });
  child.stdin.on('error', () => lines.close());
  const send = message => child.stdin.write(JSON.stringify(message) + '\n');
  const account = { method: 'account/read', params: { refreshToken: false } };
  const steps = [account, { method: 'account/rateLimits/read', params: { excludeResetCreditDetails: true } }, account];
  const results = [];
  try {
    send({ id: 0, method: 'initialize', params: { clientInfo: { name: 'ledger', version: '1' }, capabilities: { experimentalApi: true } } });
    for await (const line of lines) {
      const message = parse(line);
      if (!object(message) || message.id === undefined || message.method) continue;
      if (message.id === 0) send({ method: 'initialized' });
      else results.push(message.error ? undefined : message.result);
      // No limits exist to ask for without a subscription sign-in.
      if (results.length === 1 && !codexIdentity(results[0])) break;
      if (results.length === steps.length) break;
      send({ id: results.length + 1, ...steps[results.length] });
    }
  } catch { return unknown('The CLI could not be read'); }
  finally { lines.close(); child.stdin.end(); child.kill(); }
  if (missing) return { status: 'not-installed' };
  return codexReading(results[0], results[1], results[2], Date.now());
}

async function readAntigravity(env, last, maxAge) {
  if (last && usable(last, Date.now()) && Date.now() - Date.parse(last.checkedAt) < maxAge)
    return { status: 'ok', limits: last.limits, checkedAt: last.checkedAt, cached: true };
  // Reading usage would otherwise start its updater. Each run also adds a log file.
  const { missing, out } = await run('agy', ['usage', '--json'], { ...env, AGY_CLI_DISABLE_AUTO_UPDATE: '1' });
  return missing ? { status: 'not-installed' } : antigravityReading(parse(out), Date.now());
}

const variable = { claude: 'CLAUDE_CONFIG_DIR', codex: 'CODEX_HOME' };
const drivers = { claudeAgent: 'claude', codex: 'codex' };
const expand = (dir, home) => resolve(dir === '~' ? home : dir.startsWith('~/') ? join(home, dir.slice(2)) : dir);

// A null dir is the CLI's own default. Setting the variable to that same path
// would select a different Keychain entry, so the two stay distinct.
export function profiles(args, env, home, settings, saved = []) {
  const found = new Map();
  const add = (provider, dir, source, blocked, name) => {
    const key = JSON.stringify([provider, dir, blocked ? source : null]);
    const entry = found.get(key) ?? { provider, dir, sources: [], ...(blocked ? { blocked } : {}) };
    if (name) entry.label = name;
    if (!entry.sources.includes(source)) entry.sources.push(source);
    found.set(key, entry);
  };
  for (const provider of ['claude', 'codex']) {
    add(provider, null, 'default');
    if (text(env[variable[provider]])) add(provider, resolve(env[variable[provider]].trim()), 'shell');
  }
  for (const item of saved) add(item.provider, item.directory === 'default' ? null : expand(item.directory, home), 'ledger', undefined, item.label);
  for (const [id, instance] of Object.entries(object(settings?.providerInstances) ? settings.providerInstances : {})) {
    const provider = drivers[instance?.driver];
    if (!provider || instance.enabled === false) continue;
    const config = object(instance.config) ? instance.config : {};
    // A Codex shadow home holds the account. Its CODEX_HOME is shared history.
    const dir = provider === 'codex' && text(config.shadowHomePath) ? config.shadowHomePath : config.homePath;
    const custom = Array.isArray(instance.environment) && instance.environment.some(item =>
      /^(?:ANTHROPIC_|OPENAI_|CODEX_|CLAUDE_CONFIG_DIR$|CLAUDE_CODE_(?:USE_|OAUTH_))/.test(item?.name));
    add(provider, text(dir) ? expand(dir.trim(), home) : null, 't3:' + (label(id) ?? 'unnamed'),
      custom ? 'This T3 instance sets its own account variables' : undefined);
  }
  for (let i = 0; i < args.length; i += 2) {
    const provider = args[i] === '--claude' ? 'claude' : args[i] === '--codex' ? 'codex' : null;
    if (!provider || !text(args[i + 1]) || args[i + 1].startsWith('-')) throw Error('Expected ' + subscriptionSchema.usage);
    add(provider, expand(args[i + 1], home), 'argument');
  }
  return [...found.values()];
}

function t3Settings(env, home) {
  const root = text(env.T3CODE_HOME) ? expand(env.T3CODE_HOME, home) : join(home, '.t3');
  try { return parse(readFileSync(join(root, 'userdata/settings.json'), 'utf8')); } catch { return undefined; }
}

const storePath = home => join(home, '.config/ledger/subscriptions.json');
const labelPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const directoryPattern = /^(?:default|~\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*)$/;
const validEntry = item => object(item) && Object.hasOwn(variable, item.provider) && labelPattern.test(item.label) &&
  directoryPattern.test(item.directory) && !item.directory.split('/').includes('..') &&
  (item.account === undefined || /^(?:claude|codex)-[a-f0-9]{64}$/.test(item.account));

const hostPattern = /^(?:[A-Za-z0-9_][A-Za-z0-9._-]*@)?[A-Za-z0-9][A-Za-z0-9._-]*$/;
function stored(home) {
  let raw;
  try { raw = readFileSync(storePath(home), 'utf8'); } catch (error) {
    if (error.code === 'ENOENT') return { accounts: [], machines: [] };
    throw Error('Cannot read ' + storePath(home));
  }
  const data = parse(raw);
  if (data?.version !== 1 || !Array.isArray(data.accounts) || !data.accounts.every(validEntry) ||
      new Set(data.accounts.map(item => item.label.toLowerCase())).size !== data.accounts.length ||
      new Set(data.accounts.map(item => item.provider + item.directory)).size !== data.accounts.length ||
      (data.machines !== undefined && !(Array.isArray(data.machines) && data.machines.every(host => typeof host === 'string' && hostPattern.test(host)))))
    throw Error('Invalid account list at ' + storePath(home) + '. Fix or remove it.');
  return { accounts: data.accounts, machines: data.machines ?? [] };
}
export const savedAccounts = home => stored(home).accounts;
function save(home, accounts, machines = stored(home).machines) {
  writePrivate(storePath(home), { version: 1, accounts, ...(machines.length ? { machines } : {}) });
}
function writePrivate(path, data) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = path + '.' + process.pid;
  writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  renameSync(temp, path);
}
const present = path => { try { lstatSync(path); return true; } catch { return false; } };

// Links only what is absent, so an existing profile keeps its own files.
function prepare(home, dir, share) {
  const targets = [['skills/ledger-everywhere', join(home, '.local/share/ledger-everywhere/current/skill')],
    ...(share ? ['CLAUDE.md', 'rules'].map(name => [name, join(home, '.claude', name)]) : [])];
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const linked = [], kept = [];
  for (const [name, target] of targets) {
    if (!present(target)) continue;
    if (present(join(dir, name))) { kept.push(name); continue; }
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    symlinkSync(target, join(dir, name));
    linked.push(name);
  }
  return { linked, kept };
}

function addAccount(args, home) {
  const fail = () => { throw Error('Expected ' + subscriptionSchema.add); };
  const share = args.includes('--share-instructions');
  const [provider, given, flag, name, ...rest] = args.filter(arg => arg !== '--share-instructions');
  if (!Object.hasOwn(variable, provider ?? '') || !text(given) || flag !== '--label' || !labelPattern.test(name ?? '') || rest.length) fail();
  let directory = given;
  if (given !== 'default') {
    directory = '~/' + relative(home, expand(given, home));
    if (!directoryPattern.test(directory) || directory.split('/').includes('..'))
      throw Error('Expected default or a directory inside your home folder, using letters, digits, dots, dashes and underscores');
  }
  if (share && (provider !== 'claude' || directory === 'default')) throw Error('--share-instructions applies to a separate Claude directory only');
  const accounts = savedAccounts(home);
  const same = accounts.find(item => item.label.toLowerCase() === name.toLowerCase());
  if (same ? same.provider !== provider || same.directory !== directory : accounts.some(item => item.provider === provider && item.directory === directory))
    throw Error('That label or directory is already listed. Use forget first.');
  // Codex reads skills from ~/.agents and T3 needs shadow homes left empty.
  const files = provider === 'claude' && directory !== 'default' ? prepare(home, expand(directory, home), share) : {};
  if (!same) save(home, [...accounts, { provider, label: name, directory }]);
  return { added: name, provider, directory, ...files, next: 'subscriptions login ' + name };
}

const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
function attached(command, args, env) {
  return new Promise(done => {
    const child = spawn(command, args, { env, stdio: 'inherit' });
    child.on('error', error => done(error.code === 'ENOENT' ? 'missing' : 'failed'));
    child.on('close', code => done(code === 0 ? 'done' : 'failed'));
  });
}
const environment = (item, env, home) => {
  const child = { ...env };
  delete child[variable[item.provider]];
  if (item.directory !== 'default') child[variable[item.provider]] = expand(item.directory, home);
  return child;
};

async function signIn(names, env, home, say) {
  const accounts = savedAccounts(home);
  const chosen = names.length ? names.map(name => accounts.find(item => item.label.toLowerCase() === name.toLowerCase()) ??
    (() => { throw Error('Unknown account ' + name + '. Use subscriptions add first.'); })()) : accounts;
  if (!chosen.length) throw Error('No accounts listed. Use subscriptions add first.');
  const results = [];
  // One at a time. Each sign-in needs the operator's terminal and browser.
  for (const item of chosen) {
    const childEnv = environment(item, env, home);
    const key = item.directory === 'default' ? 'default' : expand(item.directory, home);
    const read = last => item.provider === 'claude' ? readClaude(childEnv, home, last, 0) : readCodex(childEnv);
    let reading = await read(cached(home)[key]);
    const ends = reading.loginExpiresAt ? Date.parse(reading.loginExpiresAt) - Date.now() : Infinity;
    if (reading.status === 'signed-out' || reading.split || ((names.length || ends < 7 * 86_400_000) && reading.status !== 'not-installed')) {
      // Over SSH Claude saves to a file and an existing Keychain login stays in use.
      if (item.provider === 'claude' && env.SSH_CONNECTION && (await savedLogins(childEnv, home)).keychain !== null) {
        say('\n' + item.label + ' was not signed in. The Keychain here already holds a login, which SSH cannot replace. ' + signInHere);
        results.push({ label: item.label, status: 'needs-local-terminal', reason: signInHere });
        continue;
      }
      say('\nSign in to ' + item.label + ' (' + item.provider + ', ' + item.directory + ')');
      if (item.provider === 'codex' && item.directory !== 'default') mkdirSync(expand(item.directory, home), { recursive: true, mode: 0o700 });
      const outcome = await attached(item.provider, item.provider === 'claude' ? ['auth', 'login', '--claudeai'] :
        ['login', ...(env.SSH_CONNECTION ? ['--device-auth'] : [])], childEnv);
      if (item.provider === 'claude' && outcome === 'done') remember(home, { [key]: null });
      reading = await read(cached(home)[key]);
      if (outcome !== 'done' && reading.status !== 'ok') { results.push({ label: item.label, status: 'not-completed' }); continue; }
    }
    // The first verified sign-in fixes which account a label means.
    const known = accounts.find(other => other !== item && other.account && other.account === reading.account);
    const status = reading.account && item.account && reading.account !== item.account ? 'different-account' :
      known ? 'same-account-as-' + known.label : reading.status;
    if (status === reading.status && reading.account && !item.account) { item.account = reading.account; save(home, accounts); }
    results.push({ label: item.label, status, ...(reading.reason ? { reason: reading.reason } : {}),
      ...(reading.account ? { account: reading.account } : {}), ...(reading.loginExpiresAt ? { loginExpiresAt: reading.loginExpiresAt } : {}) });
  }
  return results;
}

async function signInRemotely(host, names, env, home, say) {
  const accounts = savedAccounts(home);
  const chosen = names.length ? accounts.filter(item => names.some(name => name.toLowerCase() === item.label.toLowerCase())) : accounts;
  const cli = '~/.local/bin/ledger-v2 subscriptions ';
  // A login shell finds node and the CLIs. Every value is validated and quoted.
  const shell = lines => 'exec "$SHELL" -lc ' + quote(lines.join(' && '));
  const steps = [...chosen.map(item => cli + ['add', item.provider, item.directory, '--label', item.label].map(quote).join(' ') + ' >/dev/null'),
    cli + ['login', ...chosen.map(item => item.label)].slice(0, names.length ? undefined : 1).map(quote).join(' ')];
  const check = await run('ssh', ['-nT', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '--', host, shell([cli + '>/dev/null && echo ledger-ready'])], env);
  if (!check.out.includes('ledger-ready')) return { host, status: 'unreachable', reason: 'SSH or ledger-v2 0.36 or newer is not available there. Run the same commands on that machine.' };
  say('\n== ' + host);
  await attached('ssh', ['-t', '-o', 'ConnectTimeout=8', '--', host, shell(steps)], env);
  const after = await run('ssh', ['-nT', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '--', host, shell([cli])], env);
  const list = after.out.split('\n').map(parse).find(value => Array.isArray(value?.profiles))?.profiles ?? [];
  return { host, status: 'checked', accounts: chosen.map(item => {
    const found = list.find(profile => profile.label === item.label);
    return { label: item.label, status: !found ? 'unknown' :
      item.account && found.account && found.account !== item.account ? 'different-account' : found.status };
  }) };
}

async function login(args, env, home, terminal, say) {
  const hosts = [], names = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--on') hosts.push(...(args[++i] ?? '').split(','));
    else names.push(args[i]);
  }
  if (names.some(name => !labelPattern.test(name)) || hosts.some(host => !hostPattern.test(host)) ||
      (args.includes('--on') && !hosts.length)) throw Error('Expected ' + subscriptionSchema.login);
  if (!terminal) throw Error('Sign-in needs the operator. Run this command yourself in a terminal.');
  const accounts = await signIn(names, env, home, say);
  const remote = [];
  for (const host of new Set(hosts)) remote.push(await signInRemotely(host, names, env, home, say));
  return { accounts, ...(remote.length ? { hosts: remote } : {}) };
}

const weekly = item => item.limits?.find(entry => entry.kind === 'weekly_all' && !entry.model)?.resetsAt ?? null;
const newest = items => items.toSorted((a, b) => Date.parse(b.checkedAt) - Date.parse(a.checkedAt))[0];

// One entry per account. Readings are compared across machines and never summed.
export function combine(machines) {
  const profiles = machines.flatMap(({ machine, profiles = [] }) => profiles.map(item => ({ machine, ...item })))
    .filter(item => item.status !== 'not-installed');
  const groups = Object.values(Object.groupBy(profiles.filter(item => item.account), item => item.account));
  const accounts = groups.map(items => {
    // One account has one weekly reset. A reading that differs came from another login.
    const resets = [];
    for (const item of items.filter(item => item.status === 'ok' && weekly(item))) {
      const group = resets.find(([first]) => sameReset(weekly(first), weekly(item)));
      if (group) group.push(item); else resets.push([item]);
    }
    resets.sort((a, b) => b.length - a.length);
    const agreed = resets.length < 2 ? null : resets[0].length > resets[1].length ? weekly(resets[0][0]) : 'none';
    const checked = items.map(item => !agreed || item.status !== 'ok' || !weekly(item) || sameReset(weekly(item), agreed) ? item :
      { ...item, ...unknown('Its usage differs from this account on other machines, so the login may be wrong. ' + signInHere) });
    const best = newest(checked.filter(item => item.status === 'ok'));
    const old = best ? undefined : newest(checked.flatMap(item => item.lastKnown ?? []));
    const { provider, account, plan } = best ?? items[0];
    const names = [...new Set(items.map(item => item.label).filter(Boolean))];
    return { provider, account, ...(names.length ? { label: names.join('/') } : {}), plan: plan ?? null,
      ...(best ? { status: 'ok', checkedAt: best.checkedAt, readOn: best.machine, ...(best.held ? { held: true } : {}), limits: best.limits } :
        { status: 'unknown', reason: checked.find(item => item.reason)?.reason, ...(old ? { lastKnown: old } : {}) }),
      machines: checked.map(({ machine, directory, status, reason, loginExpiresAt }) =>
        ({ machine, directory, status, ...(reason ? { reason } : {}), ...(loginExpiresAt ? { loginExpiresAt } : {}) })) };
  });
  return { accounts: rejectCopies(accounts),
    unidentified: profiles.filter(item => !item.account).map(({ machine, provider, label: name, directory, status, reason, checkedAt, limits }) =>
      ({ machine, provider, ...(name ? { label: name } : {}), directory, status, ...(reason ? { reason } : {}), ...(limits ? { checkedAt, limits } : {}) })),
    machines: machines.map(({ machine, status, reason }) => ({ machine, status, ...(reason ? { reason } : {}) })) };
}

const short = host => host.split('@').at(-1).split('.')[0].toLowerCase();
async function overview(args, env, home) {
  const fail = () => { throw Error('Expected ' + subscriptionSchema.all); };
  const flags = args.filter(arg => ['--fresh', '--table', '--json'].includes(arg));
  const rest = args.filter(arg => !flags.includes(arg));
  if (rest.length && (rest.length !== 2 || rest[0] !== '--on')) fail();
  const saved = stored(home);
  const hosts = rest.length ? [...new Set(rest[1].split(','))] : saved.machines;
  if (hosts.some(host => !hostPattern.test(host))) fail();
  if (rest.length) save(home, saved.accounts, hosts);
  const here = short(hostname());
  const remote = async host => {
    const { out } = await run('ssh', ['-nT', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '--', host,
      'exec "$SHELL" -lc ' + quote('~/.local/bin/ledger-v2 subscriptions --max-age 60')], env, 45_000);
    const list = out.split('\n').map(parse).find(value => Array.isArray(value?.profiles))?.profiles.filter(object);
    return list ? { machine: short(host), status: 'ok', profiles: list } :
      { machine: short(host), status: 'unknown', reason: 'No answer over SSH, or ledger-v2 there is older than 0.38' };
  };
  const view = combine(await Promise.all([
    subscriptions(flags.includes('--fresh') ? ['--fresh'] : [], env, home).then(({ profiles }) => ({ machine: here, status: 'ok', profiles })),
    ...hosts.filter(host => short(host) !== here).map(remote)]));
  return flags.includes('--table') || (process.stdout.isTTY && !flags.includes('--json')) ? table(view, Date.now()) : view;
}

export function table(view, now) {
  const when = value => value ? new Date(value).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '-';
  const left = entry => !entry ? '-' : entry.usedPercent === null ? '?' : Math.round((100 - entry.usedPercent) * 10) / 10 + '%';
  const age = value => { const minutes = Math.max(0, Math.round((now - Date.parse(value)) / minute)); return minutes < 1 ? 'now' : minutes < 60 ? minutes + ' min' : Math.round(minutes / 60) + ' h'; };
  const row = (item, name, where, group) => {
    const find = kind => item.limits?.find(entry => entry.kind === kind && entry.model === group);
    const models = (group ? [] : item.limits ?? []).filter(entry => entry.model).map(entry => entry.model + ' ' + left(entry)).join(', ');
    return [name, item.plan ?? '-', item.limits ? left(find('session')) : item.status, left(find('weekly_all')), models || '-',
      when(find('weekly_all')?.resetsAt), item.checkedAt ? age(item.checkedAt) : '-', where];
  };
  const title = item => item.provider + (item.label ? ' ' + item.label : '');
  const rows = [['Account', 'Plan', '5h left', 'Week left', 'Per model', 'Week resets', 'Read', 'Machines'],
    ...view.accounts.map(item => row(item, title(item), item.machines.filter(entry => entry.status === 'ok').map(entry => entry.machine).join(', ') || '-')),
    ...view.unidentified.filter(item => item.limits).flatMap(item => [...new Set(item.limits.map(entry => entry.model))]
      .map(group => row(item, title(item) + (group ? ' ' + group : ''), item.machine, group)))];
  const widths = rows[0].map((_, column) => Math.max(...rows.map(cells => cells[column].length)));
  const notes = [...view.machines.filter(item => item.reason).map(item => item.machine + ': ' + item.reason),
    ...view.accounts.flatMap(item => item.machines.filter(entry => entry.reason).map(entry => entry.machine + ', ' + title(item) + ': ' + entry.reason)),
    ...view.accounts.filter(item => item.reason && !item.machines.some(entry => entry.reason === item.reason)).map(item => title(item) + ': ' + item.reason),
    ...view.unidentified.filter(item => !item.limits).map(item => item.machine + ', ' + title(item) + ': ' + (item.reason ?? item.status))];
  if (view.unidentified.filter(item => item.limits).length > 1) notes.push('Antigravity does not name its account. Its rows may be one shared allowance.');
  return [...rows.map(cells => cells.map((cell, column) => cell.padEnd(widths[column])).join('  ').trimEnd()), ...(notes.length ? ['', ...notes] : [])].join('\n');
}

const hour = 60 * minute;
const day = 24 * hour;
const lowSession = 20, lowWeek = 5;
const percent = value => Math.round(value) + '%';
const span = ms => ms < 2 * hour ? Math.max(1, Math.round(ms / minute)) + ' minutes' : ms < 2 * day ? Math.round(ms / hour) + ' hours' : Math.round(ms / day * 10) / 10 + ' days';

// Chooses the account that would lose the most unused weekly allowance. Only
// a current reading of every limit that applies counts. Unknown is never free.
export function suggest(list, provider, model, now, env = {}) {
  const words = value => value.toLowerCase().split(/[^a-z0-9]+/).filter(word => word && word !== 'claude');
  const wanted = model && words(model);
  // A limit Ledger cannot name may cover the requested model.
  const covers = name => !!wanted && (name === 'unrecognised' || words(name).every(word => wanted.includes(word)));
  const seen = new Set();
  const skipped = [], open = [];
  for (const item of list.filter(item => item.provider === provider && item.status !== 'not-installed')) {
    const name = item.label ?? item.directory;
    const skip = reason => skipped.push({ account: name, reason });
    if (item.status !== 'ok') { skip(item.reason ?? 'Signed out'); continue; }
    if (seen.has(item.account)) continue;
    seen.add(item.account);
    if (item.held) { skip('The provider is holding ordinary use of this account'); continue; }
    const limits = item.limits.filter(entry => !entry.model || covers(entry.model));
    const session = limits.filter(entry => entry.kind === 'session');
    const weeks = limits.filter(entry => entry.kind.startsWith('weekly'));
    if (!weeks.length || (provider === 'claude' && !session.length) || limits.some(entry => entry.usedPercent === null)) { skip('A limit is missing or unknown'); continue; }
    const left = entry => 100 - entry.usedPercent;
    const empty = limits.find(entry => left(entry) <= 0);
    if (empty) {
      skip('Nothing left' + (empty.model ? ' for ' + empty.model : '') + (empty.resetsAt ? ' until ' + empty.resetsAt : ''));
      continue;
    }
    // A week that has not started has its whole length ahead. Near a reset the rate would explode.
    const until = entry => entry.resetsAt ? Date.parse(entry.resetsAt) - now : 7 * day;
    const rate = entry => left(entry) / Math.max(until(entry) / day, 0.25);
    const week = weeks.toSorted((a, b) => rate(a) - rate(b))[0];
    const sessionLeft = session.length ? Math.min(...session.map(left)) : null;
    open.push({ item, name, sessionLeft, weekLeft: left(week), perDay: rate(week), resets: until(week), resetsAt: week.resetsAt, model: week.model,
      low: (sessionLeft !== null && sessionLeft < lowSession) || Math.min(...weeks.map(left)) < lowWeek });
  }
  const best = open.toSorted((a, b) => a.low - b.low || b.perDay - a.perDay || b.weekLeft - a.weekLeft)[0];
  const others = open.filter(entry => entry !== best).map(entry => ({ account: entry.name, fiveHourLeft: entry.sessionLeft, weekLeft: entry.weekLeft,
    perDay: Math.round(entry.perDay), weekResetsAt: entry.resetsAt, ...(entry.low ? { low: true } : {}) }));
  const base = { provider, ...(model ? { model } : {}) };
  if (!best) return { ...base, suggested: null, reason: skipped.length ? 'No account has a usable reading with room left' : 'No ' + provider + ' account on this machine', notes: [], t3: [], others: [], skipped };
  const { item } = best;
  const key = variable[provider];
  const command = item.directory !== 'default' ? key + '=' + quote(item.directory) + ' ' + provider : text(env[key]) ? 'env -u ' + key + ' ' + provider : provider;
  const spent = wanted ? [] : item.limits.filter(entry => entry.model && entry.usedPercent === 100).map(entry => entry.model);
  const notes = [
    ...(spent.length ? ['Nothing left for ' + spent.join(', ') + '. Pass --model to choose for one'] : []),
    ...(best.low ? ['Little is left, so the session may stop early'] : []),
    ...(item.loginExpiresAt && Date.parse(item.loginExpiresAt) - now < 7 * day ? ['Its login ends ' + item.loginExpiresAt] : []),
  ];
  return { ...base, suggested: best.name, account: item.account, directory: item.directory, command,
    reason: percent(best.weekLeft) + ' of the ' + (best.model ? best.model + ' ' : '') + 'week left, ' +
      (best.resetsAt ? 'reset in ' + span(best.resets) : 'not started') + ', about ' + percent(Math.min(best.perDay, best.weekLeft)) + ' a day' +
      (best.sessionLeft === null ? '' : '. ' + percent(best.sessionLeft) + ' of the 5-hour limit left'),
    checkedAt: item.checkedAt, notes,
    t3: item.sources.filter(source => source.startsWith('t3:')).map(source => source.slice(3)), others, skipped };
}

function suggestion(view) {
  const lines = [view.suggested ? 'Use ' + view.provider + ' ' + view.suggested + ': ' + view.reason + '.' : view.reason + '.'];
  if (view.command) lines.push('Start with: ' + view.command);
  lines.push(...view.notes.map(note => note + '.'));
  for (const item of view.others) lines.push('Also usable: ' + item.account + ', ' + percent(item.weekLeft) + ' of the week left, about ' +
    percent(Math.min(item.perDay, item.weekLeft)) + ' a day' + (item.low ? ', nearly used up' : ''));
  for (const item of view.skipped) lines.push('Skipped: ' + item.account + '. ' + item.reason);
  return lines.join('\n');
}

async function suggestAccount(args, env, home) {
  const fail = () => { throw Error('Expected ' + subscriptionSchema.suggest); };
  const [provider, ...rest] = args;
  if (!Object.hasOwn(variable, provider ?? '')) fail();
  let model, format;
  while (rest.length) {
    const flag = rest.shift();
    if (flag === '--model' && !model && label(rest[0]) && !rest[0].startsWith('-')) model = rest.shift();
    else if ((flag === '--text' || flag === '--json') && !format) format = flag;
    else fail();
  }
  const { profiles: list } = await readProfiles([], env, home, provider);
  const view = suggest(list, provider, model, Date.now(), env);
  return format === '--text' || (process.stdout.isTTY && !format) ? suggestion(view) : view;
}

export async function subscriptions(args, env = process.env, home = homedir(),
  terminal = !!(process.stdin.isTTY && process.stderr.isTTY), say = line => process.stderr.write(line + '\n')) {
  if (args[0] === 'add') return addAccount(args.slice(1), home);
  if (args[0] === 'login') return login(args.slice(1), env, home, terminal, say);
  if (args[0] === 'forget') {
    const accounts = savedAccounts(home);
    const left = accounts.filter(item => item.label.toLowerCase() !== args[1]?.toLowerCase());
    if (args.length !== 2 || left.length === accounts.length) throw Error('Expected ' + subscriptionSchema.forget);
    save(home, left);
    return { forgotten: args[1], note: 'The directory and its sign-in were left in place' };
  }
  if (args[0] === 'all') return overview(args.slice(1), env, home);
  if (args[0] === 'suggest') return suggestAccount(args.slice(1), env, home);
  return readProfiles(args, env, home);
}

async function readProfiles(args, env, home, only) {
  let maxAge = 5 * minute;
  const aged = args.indexOf('--max-age');
  if (aged >= 0) {
    if (!/^\d{1,4}$/.test(args[aged + 1] ?? '')) throw Error('Expected ' + subscriptionSchema.usage);
    maxAge = Number(args[aged + 1]) * minute;
    args = args.toSpliced(aged, 2);
  }
  if (args.includes('--fresh')) maxAge = 0;
  args = args.filter(arg => arg !== '--fresh');
  const saved = savedAccounts(home), last = cached(home);
  const list = profiles(args, env, home, t3Settings(env, home), saved).filter(item => !only || item.provider === only);
  const read = async ({ provider, dir, sources, blocked, label: name }) => {
    const child = { ...env };
    delete child[variable[provider]];
    if (dir) child[variable[provider]] = dir;
    const reading = blocked ? unknown(blocked) : await (provider === 'claude' ? readClaude(child, home, last[dir ?? 'default'], maxAge) : readCodex(child));
    // macOS can hide a Keychain login from an SSH session.
    const hidden = env.SSH_CONNECTION && reading.status === 'signed-out' ?
      unknown('Looks signed out over SSH, which can hide a Keychain login. Check on that machine.') : reading;
    return { provider, ...(name ? { label: name } : {}), directory: dir ?? 'default', sources, checkedAt: stamp(Date.now()), ...hidden };
  };
  const [readings, agy] = await Promise.all([Promise.all(list.map(read)), only ? { status: 'not-installed' } : readAntigravity(env, last.antigravity, maxAge)]);
  const changes = {};
  const results = rejectCopies(readings).map(({ split, ...item }) => {
    if (item.provider === 'claude' && split) changes[item.directory] = { split };
    else if (item.provider === 'claude' && item.status === 'ok' && !item.cached)
      changes[item.directory] = { account: item.account, checkedAt: item.checkedAt, limits: item.limits };
    return item;
  });
  if (agy.status !== 'not-installed') {
    const item = { provider: 'antigravity', directory: 'default', sources: ['default'], checkedAt: stamp(Date.now()), ...agy };
    if (item.status === 'ok' && !item.cached) changes.antigravity = { checkedAt: item.checkedAt, limits: item.limits };
    results.push(item);
  }
  remember(home, changes);
  const shared = Object.entries(Object.groupBy(results.filter(item => item.account), item => item.account))
    .filter(([, items]) => items.length > 1)
    .map(([account, items]) => ({ account, directories: items.map(item => item.directory) }));
  return { profiles: results, ...(shared.length ? { shared } : {}) };
}
