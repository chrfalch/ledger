// Read-only subscription inventory for this machine. It runs only the
// official signed-in CLIs, never reads a token and needs no Ledger host or T3.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

export const subscriptionSchema = {
  usage: 'subscriptions [--claude DIR]... [--codex DIR]...',
  profiles: 'Reads the default profiles, any profile this shell selects and the T3 provider instances on this machine. Add other config directories with --claude or --codex.',
  status: 'ok | signed-out | not-installed | no-subscription | unknown. Only ok carries limits. Unknown is never free capacity.',
  account: 'Fingerprint of the signed-in account. The same value on two profiles or machines is one shared allowance. Never add them together.',
  limits: 'usedPercent per window with resetsAt. A limit with model applies to that model only. usedPercent null means unknown.',
  rules: 'Read-only and local. Uses no model tokens, sends nothing to the Ledger host and prints no email, token or raw account ID. A reading does not prove which account a running worker uses.',
};

const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && value.trim() !== '';
// Short display values only. Anything else a provider returns is dropped.
const label = value => text(value) && /^[\p{L}\p{N} _.:()-]{1,64}$/u.test(value) ? value : null;
const digest = (scope, value) => createHash('sha256').update('ledger:' + scope + ':v1\0' + value).digest('hex');
const stamp = ms => new Date(ms).toISOString();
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

export function claudeReading(before, usage, after, now) {
  if (!object(before) || typeof before.loggedIn !== 'boolean') return unknown('Unrecognised sign-in status');
  if (!before.loggedIn) return { status: 'signed-out' };
  if (before.authMethod !== 'claude.ai') return { status: 'no-subscription', reason: 'Signed in without a Claude subscription' };
  const identity = claudeIdentity(before);
  if (!identity) return unknown('The CLI did not identify the account');
  if (identity !== claudeIdentity(after)) return unknown('The account changed while reading');
  const base = {
    account: 'claude-' + digest('claude:account', identity),
    organization: 'claude-org-' + digest('claude:organization', before.orgId),
    plan: label(before.subscriptionType),
    loginExpiresAt: Number.isFinite(Date.parse(before.loginExpiresAt)) ? stamp(Date.parse(before.loginExpiresAt)) : null,
  };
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
function run(command, args, env) {
  return new Promise(done => {
    const child = spawn(command, args, { env, cwd: tmpdir(), stdio: ['ignore', 'pipe', 'ignore'], timeout: 20_000, killSignal: 'SIGKILL' });
    let out = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { if (out.length < 4_000_000) out += chunk; });
    child.on('error', error => done({ missing: error.code === 'ENOENT', out: '' }));
    child.on('close', () => done({ out }));
  });
}
const parse = value => { try { return JSON.parse(value); } catch { return undefined; } };

async function readClaude(env) {
  const status = () => run('claude', ['auth', 'status', '--json'], env);
  const first = await status();
  if (first.missing) return { status: 'not-installed' };
  const before = parse(first.out);
  if (!claudeIdentity(before)) return claudeReading(before, undefined, undefined, Date.now());
  // Skip user hooks and MCP servers. The report is local to the CLI and uses no tokens.
  const report = await run('claude', ['-p', '/usage', '--output-format', 'stream-json', '--verbose',
    '--no-session-persistence', '--strict-mcp-config', '--setting-sources', ''], env);
  const usage = report.out.split('\n').map(parse).find(event => object(event?.usage_report))?.usage_report;
  return claudeReading(before, usage, parse((await status()).out), Date.now());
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

const variable = { claude: 'CLAUDE_CONFIG_DIR', codex: 'CODEX_HOME' };
const drivers = { claudeAgent: 'claude', codex: 'codex' };
const expand = (dir, home) => resolve(dir === '~' ? home : dir.startsWith('~/') ? join(home, dir.slice(2)) : dir);

// A null dir is the CLI's own default. Setting the variable to that same path
// would select a different Keychain entry, so the two stay distinct.
export function profiles(args, env, home, settings) {
  const found = new Map();
  const add = (provider, dir, source, blocked) => {
    const key = JSON.stringify([provider, dir, blocked ? source : null]);
    const entry = found.get(key) ?? { provider, dir, sources: [], ...(blocked ? { blocked } : {}) };
    if (!entry.sources.includes(source)) entry.sources.push(source);
    found.set(key, entry);
  };
  for (const provider of ['claude', 'codex']) {
    add(provider, null, 'default');
    if (text(env[variable[provider]])) add(provider, resolve(env[variable[provider]].trim()), 'shell');
  }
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

export async function subscriptions(args, env = process.env, home = homedir()) {
  const list = profiles(args, env, home, t3Settings(env, home));
  const read = async ({ provider, dir, sources, blocked }) => {
    const child = { ...env };
    delete child[variable[provider]];
    if (dir) child[variable[provider]] = dir;
    const reading = blocked ? unknown(blocked) : await (provider === 'claude' ? readClaude : readCodex)(child);
    return { provider, directory: dir ?? 'default', sources, checkedAt: stamp(Date.now()), ...reading };
  };
  const [results, agy] = await Promise.all([Promise.all(list.map(read)), run('agy', ['--version'], env)]);
  if (!agy.missing) results.push({ provider: 'antigravity', directory: 'default', sources: ['default'],
    checkedAt: stamp(Date.now()), ...unknown('Installed. Its usage format is not verified yet') });
  const shared = Object.entries(Object.groupBy(results.filter(item => item.account), item => item.account))
    .filter(([, items]) => items.length > 1)
    .map(([account, items]) => ({ account, directories: items.map(item => item.directory) }));
  return { profiles: results, ...(shared.length ? { shared } : {}) };
}
