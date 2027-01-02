// The T3 dispatch adapter of LLP 0024. It calls the T3 MCP server on this
// machine as an outside MCP client, with a session the operator approved once
// through OAuth with PKCE. It launches one new thread per attempt with
// `t3_thread_launch` and a `clientRequestId` made from the attempt's key, and
// finds that thread again by the ID T3 derives from the key. The token stays in
// the adapter's own store and is never printed or sent to the canvas host.
// @ref LLP 0024#method
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { baseEnv } from './cli-adapter.mjs';

// The T3 server versions this LLP's qualification passed on.
// @ref LLP 0024#qualification
export const qualifiedVersions = ['0.1.16', '0.1.18'];
// A lookup waits this long after the launch call began, so that a call the
// server is still handling can finish. @ref LLP 0024#correlation-and-lookup
export const lookupWait = 60_000;
// The marker lookup takes threads created up to this long before the attempt.
export const clockMargin = 5 * 60_000;
export const launchTimeout = 60_000;
const refreshEvery = 5 * 60_000;
const protocolVersion = '2025-06-18';

// Narrowest first: the first is the default the Start sheet picks.
// @ref LLP 0024#runtime-mode
export const t3Modes = [
  { mode: 'approval-required', allows: 'Asks in T3 before each file edit or command that needs approval, and waits for the operator.' },
  { mode: 'auto-accept-edits', allows: 'Edits files in its new worktree without asking. It asks in T3 before other commands.' },
  { mode: 'auto', allows: 'A reviewer in the provider, not a person, approves or refuses each action.' },
  { mode: 'full-access', allows: 'Runs any command and edits any file the user account can reach, without asking.' },
];
export const modeNames = t3Modes.map(m => m.mode);
const rank = mode => modeNames.indexOf(mode);

// The thread ID T3 gives a launch with a clientRequestId: `mcp:launch:` and
// the SHA-256 of [namespace, key], where an outside client's namespace is
// `client:` and its session ID. Not documented by T3, so each version's
// qualification checks it again. @ref LLP 0024#what-is-known
export const requestKey = marker => String(marker).replace(/^#/, '');
export function threadId(sessionId, key) {
  return 'mcp:launch:' + createHash('sha256').update(JSON.stringify(['client:' + sessionId, key])).digest('hex');
}

const versionPattern = /^\d+\.\d+\.\d+$/;
const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
const time = value => { const t = typeof value === 'number' ? value : Date.parse(value ?? ''); return Number.isFinite(t) ? t : null; };
const plainLabel = value => typeof value === 'string' && value.length <= 80 && !/[@/\\~\p{Cc}]/u.test(value) && value.trim() ? value : null;
// Only a hosted https link; never `t3-thread://`, which opens only in the app.
// 0.1.18 gives the link as Markdown, [title](url). The title is untrusted task
// text, so the URL is the one after the last "](", with no brackets in it.
const httpsLink = value => {
  const url = typeof value === 'string' ? value.match(/^\[.*\]\(([^\s()[\]]+)\)$/s)?.[1] ?? value : null;
  return url && URL.parse(url)?.protocol === 'https:' ? url : null;
};

const run = (command, args, options) => new Promise((done, fail) =>
  execFile(command, args, { timeout: 20_000, maxBuffer: 4 << 20, ...options }, (error, stdout, stderr) =>
    error ? fail(Object.assign(error, { stderr: String(stderr ?? '') })) : done(String(stdout))));

// ---------------------------------------------------------------------------
// The adapter's own store: the token, its expiry, the ceiling and the session
// ID. Mode 0600 in a 0700 directory, never in a host record.

export const storePath = dir => join(dir, 'session.json');
export function readStore(dir) {
  try { const data = JSON.parse(readFileSync(storePath(dir), 'utf8')); return object(data) ? data : null; }
  catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return null; throw error; }
}
export function writeStore(dir, data) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = storePath(dir), temp = path + '.' + process.pid + '.' + randomBytes(4).toString('hex');
  writeFileSync(temp, JSON.stringify(data) + '\n', { mode: 0o600 });
  renameSync(temp, path);
}

// ---------------------------------------------------------------------------
// A small MCP client on streamable HTTP. One session per operation.

export class McpError extends Error {}
export async function mcpConnect(url, token, { fetch: fetcher = fetch, timeout = 20_000 } = {}) {
  let sid = null, id = 0;
  async function rpc(method, params, { notify = false, wait = timeout } = {}) {
    const ownId = notify ? undefined : ++id;
    const response = await fetcher(url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(wait),
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
        'mcp-protocol-version': protocolVersion, ...(sid && { 'mcp-session-id': sid }) },
      body: JSON.stringify({ jsonrpc: '2.0', method, ...(params && { params }), ...(ownId !== undefined && { id: ownId }) }),
    });
    if (response.status === 401 || response.status === 403) {
      await response.text().catch(() => '');
      throw Object.assign(new McpError('T3 refused the session (HTTP ' + response.status + ')'), { unauthorized: true });
    }
    sid ??= response.headers.get('mcp-session-id');
    const text = await response.text();
    if (notify) return null;
    if (!response.ok) throw new McpError('T3 answered HTTP ' + response.status);
    const messages = (response.headers.get('content-type') ?? '').includes('text/event-stream')
      ? text.split('\n').filter(line => line.startsWith('data:')).map(line => { try { return JSON.parse(line.slice(5)); } catch { return null; } })
      : [(() => { try { return JSON.parse(text); } catch { return null; } })()];
    const reply = messages.find(m => m?.id === ownId);
    if (!reply) throw new McpError('T3 sent no reply to ' + method);
    if (reply.error) throw new McpError('T3 refused ' + method + ': ' + String(reply.error.message ?? reply.error.code));
    return reply.result;
  }
  const init = await rpc('initialize', { protocolVersion, capabilities: {}, clientInfo: { name: 'ledger-dispatcher', version: '1' } });
  await rpc('notifications/initialized', undefined, { notify: true });
  return {
    server: { name: init?.serverInfo?.name ?? null, version: init?.serverInfo?.version ?? null },
    // { value } or { error: { code, message } } for a tool error.
    async tool(name, args, options) {
      const result = await rpc('tools/call', { name, arguments: args }, options);
      let body = result?.structuredContent;
      if (body === undefined) try { body = JSON.parse(result?.content?.find(c => c.type === 'text')?.text ?? 'null'); } catch { body = null; }
      if (result?.isError) {
        const text = result?.content?.find(c => c.type === 'text')?.text ?? '';
        return { error: { code: typeof body?.code === 'string' ? body.code : null, message: String(body?.message ?? text).slice(0, 400) } };
      }
      return { value: body };
    },
  };
}

// ---------------------------------------------------------------------------
// What the machine's T3 says: its MCP URL and Connect, and the sessions the
// running server's own binary lists. The CLI on PATH can be another version,
// and refuses to open the data directory of a server that is not its own.
// @ref LLP 0024#caller

function parseJsonLine(text) {
  for (const line of String(text).split('\n').map(l => l.trim()).filter(l => l.startsWith('{'))) try { return JSON.parse(line); } catch { /* Next. */ }
  return null;
}
// The first run after a t3 update downloads its runtime, about 160 MB, silently.
// Only approve, which the operator runs by hand, waits for it: the check runs
// inside the dispatcher's poll cycle, and a long wait there would let the host
// drop this machine from Start and let claims for every adapter expire.
export const checkUrlTimeout = 20_000;
export const approveUrlTimeout = 120_000;
export async function mcpUrl(t3, env, timeout = checkUrlTimeout) {
  const out = parseJsonLine(await run(t3, ['mcp', 'url', '--json'], { env, cwd: tmpdir(), timeout }).catch(error => {
    if (!error.killed) throw error;
    throw Error('t3 mcp url did not answer within ' + timeout / 1000 + ' s. The first run after a t3 update downloads its runtime: run t3 mcp url once in a terminal.');
  }));
  if (typeof out?.url !== 'string' || !/^https?:\/\//.test(out.url)) throw Error('t3 mcp url gave no URL');
  return { url: out.url, connect: out.connect === true };
}
export const serverBinary = (home, version) => {
  if (!versionPattern.test(version ?? '')) throw Error('Expected a T3 server version');
  return join(home, '.t3', 'runtime', 'versions', version, 't3');
};
// The desktop app keeps no runtime binary. Its own t3 CLI lists the sessions,
// but a CLI of another version is refused by the server's database.
export async function sessionList(home, version, env, t3 = 't3') {
  let binary = serverBinary(home, version);
  if (!existsSync(binary)) {
    const cli = (await run(t3, ['--version'], { env, cwd: tmpdir() }).catch(() => '')).trim().match(/^t3 v(\d+\.\d+\.\d+)$/)?.[1];
    if (cli !== version) throw Error('T3 ' + version + ' has no runtime binary, and t3 on PATH is ' + (cli ?? 'unknown') + ', not ' + version);
    binary = t3;
  }
  const text = await run(binary, ['auth', 'session', 'list', '--json'], { env, cwd: tmpdir() });
  let list;
  try { list = JSON.parse(text); } catch { throw Error('Could not read the T3 session list'); }
  if (!Array.isArray(list)) throw Error('Could not read the T3 session list');
  return list.filter(object);
}
// The session of this client: `subject: mcp-client` with our label, newest first.
export function findOwnSession(list, label, since = 0) {
  return list.filter(s => s.subject === 'mcp-client' && s.client?.label === label && typeof s.sessionId === 'string' && (time(s.issuedAt) ?? 0) >= since)
    .sort((a, b) => (time(b.issuedAt) ?? 0) - (time(a.issuedAt) ?? 0))[0] ?? null;
}

// The offer from `orchestrator_capabilities`: each provider instance with its
// short list of models, and the modes up to the ceiling and the mode T3
// reports for the session.
export function providersFrom(capabilities, ceiling) {
  const reported = rank(capabilities?.runtimeMode);
  const top = Math.min(rank(ceiling), reported >= 0 ? reported : rank(ceiling));
  const name = value => typeof value === 'string' && /^[A-Za-z0-9._:@+-]{1,200}$/.test(value);
  // T3 marks a provider it will not run, such as a disabled one, with constraints; any constraint hides it.
  return (Array.isArray(capabilities?.providers) ? capabilities.providers : []).filter(p => name(p?.providerInstanceId) && !p.constraints?.length).map(p => {
    const offered = Array.isArray(p.runtimeModes) ? p.runtimeModes : modeNames;
    return { provider: p.providerInstanceId, account: plainLabel(p.displayName) ?? p.providerInstanceId,
      models: (Array.isArray(p.models) ? p.models : []).map(m => m?.id).filter(name).slice(0, 32),
      modes: t3Modes.filter(m => rank(m.mode) <= top && offered.includes(m.mode)).map(m => ({ ...m })) };
  }).filter(p => p.models.length && p.modes.length).slice(0, 8);
}

// The thread title: the task title from the prompt's untrusted block, cut to fit.
export function titleFrom(prompt, key) {
  const title = String(prompt ?? '').match(/^`{3,}untrusted\nTitle: (.*)$/m)?.[1]?.replace(/\p{Cc}/gu, ' ').trim();
  return (title ? title : 'Ledger ' + key).slice(0, 80);
}

// ---------------------------------------------------------------------------
// Setup: `machine dispatch t3 approve`. Registers this client, prints the
// approval URL for the operator, takes the loopback redirect, exchanges the
// code and stores the token. Prints no token.
// @ref LLP 0024#caller

export async function approve({ dir, label, ceiling, print, ...deps }) {
  if (!modeNames.includes(ceiling)) throw Error('Expected a ceiling: ' + modeNames.join(', '));
  if (!plainLabel(label)) throw Error('Expected a plain client label');
  const env = baseEnv(deps.env ?? process.env), home = deps.home ?? homedir(), fetcher = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now, wait = deps.wait ?? 15 * 60_000;
  const { url } = deps.url ? { url: deps.url } : await mcpUrl(deps.t3 ?? 't3', env, deps.urlTimeout ?? approveUrlTimeout);
  const issuer = new URL(url).origin, resource = url;
  const started = now();
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const state = randomBytes(16).toString('hex');
  let settle;
  const redirected = new Promise(done => { settle = done; });
  const server = createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (u.pathname !== '/callback') { res.writeHead(404).end(); return; }
    if (u.searchParams.get('state') !== state) { res.writeHead(400).end('Wrong state'); return; }
    const code = u.searchParams.get('code');
    res.writeHead(200, { 'content-type': 'text/plain' }).end(code ? 'Ledger dispatcher approved. You can close this tab.' : 'Not approved.');
    settle(code ? { code } : { error: String(u.searchParams.get('error') ?? 'no code').slice(0, 100) });
  });
  await new Promise((done, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', done); });
  try {
    const redirect = 'http://127.0.0.1:' + server.address().port + '/callback';
    const registered = await fetcher(issuer + '/oauth/mcp/register', { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: label, redirect_uris: [redirect], grant_types: ['authorization_code'], response_types: ['code'],
        token_endpoint_auth_method: 'none' }) });
    const client = await registered.json().catch(() => null);
    if (!registered.ok || typeof client?.client_id !== 'string') throw Error('T3 did not register the client (HTTP ' + registered.status + ')');
    const approval = new URL('/connect-agent', issuer);
    for (const [k, v] of Object.entries({ response_type: 'code', client_id: client.client_id, redirect_uri: redirect, code_challenge: challenge,
      code_challenge_method: 'S256', state, resource })) approval.searchParams.set(k, v);
    print('Open this in a browser on this machine, approve "' + label + '" in T3 with the mode ' + ceiling + ', and come back:\n' + approval.href);
    let timer;
    const answer = await Promise.race([redirected, new Promise(done => { timer = setTimeout(() => done({ error: 'timed out' }), wait); })]);
    clearTimeout(timer);
    if (answer.error) throw Error('Not approved: ' + answer.error);
    const exchanged = await fetcher(issuer + '/oauth/mcp/token', { method: 'POST', redirect: 'error',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: answer.code, redirect_uri: redirect, client_id: client.client_id,
        code_verifier: verifier, resource }) });
    const token = await exchanged.json().catch(() => null);
    if (!exchanged.ok || typeof token?.access_token !== 'string') throw Error('T3 did not give a token (HTTP ' + exchanged.status + ')');
    const mcp = await mcpConnect(url, token.access_token, { fetch: fetcher });
    const version = mcp.server.version;
    const own = findOwnSession(await sessionList(home, version, env, deps.t3 ?? 't3'), label, started - 60_000);
    if (!own) throw Error('The approved session is not in the T3 session list');
    const expiresAt = time(own.expiresAt) ?? started + Number(token.expires_in) * 1000;
    // T3 reports the session's own mode; the lower of it and the operator's choice is stored.
    const reported = (await mcp.tool('orchestrator_capabilities', {})).value?.runtimeMode;
    const stored = rank(reported) >= 0 && rank(reported) < rank(ceiling) ? reported : ceiling;
    writeStore(dir, { token: token.access_token, expiresAt, ceiling: stored, sessionId: own.sessionId, label, clientId: client.client_id,
      version, approvedAt: now() });
    return { approved: true, label, ceiling: stored, ...(stored !== ceiling && { note: 'T3 approved ' + stored + ', lower than ' + ceiling }),
      version, expiresAt: new Date(expiresAt).toISOString() };
  } finally { server.close(); server.closeAllConnections?.(); }
}

// ---------------------------------------------------------------------------

// `deps` replace the store directory's T3 calls, the clock, the sleep and the
// waits in tests: `t3` is the CLI on PATH, `home` holds the runtime binaries.
export function t3Adapter({ dir, ...deps }) {
  const env = baseEnv(deps.env ?? process.env);
  const home = deps.home ?? homedir();
  const t3 = deps.t3 ?? 't3';
  const qualified = deps.qualified ?? qualifiedVersions;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? (ms => new Promise(done => setTimeout(done, ms)));
  const wait = deps.lookupWait ?? lookupWait;
  const timeout = deps.launchTimeout ?? launchTimeout;
  const fetcher = deps.fetch ?? fetch;
  let state = { available: false, reason: 'Not checked yet', checkedAt: 0 };

  const connect = async (store, url) => mcpConnect(url, store.token, { fetch: fetcher });

  // Availability: an approved session that has not expired and that T3 still
  // lists, a qualified server version, and no failed formula check on it.
  // @ref LLP 0024#receipt-and-availability
  async function check() {
    const store = readStore(dir);
    if (!store?.token || !store.sessionId) return { available: false, reason: 'Not approved. Run machine dispatch t3 approve.' };
    if (!(store.expiresAt > now())) return { available: false, reason: 'The T3 session expired. Run machine dispatch t3 approve again.' };
    let where;
    try { where = await mcpUrl(t3, env, deps.urlTimeout); }
    catch (error) { return { available: false, reason: error.code === 'ENOENT' ? 'T3 is not installed' : 'T3 does not answer: ' + String(error.message).slice(0, 200) }; }
    try {
      const mcp = await connect(store, where.url);
      const version = mcp.server.version;
      if (!versionPattern.test(version ?? '')) return { available: false, reason: 'Could not read the T3 server version' };
      if (!qualified.includes(version)) return { available: false, version, reason: 'T3 ' + version + ' has not passed qualification for this adapter' };
      if (store.formula?.[version] === 'mismatch')
        return { available: false, version, reason: 'The thread ID formula did not hold on T3 ' + version + '. Run machine dispatch t3 approve again.' };
      const own = (await sessionList(home, version, env, t3)).find(s => s.sessionId === store.sessionId && s.subject === 'mcp-client');
      if (!own) return { available: false, version, reason: 'T3 no longer lists the approved session. Run machine dispatch t3 approve again.' };
      if (!((time(own.expiresAt) ?? 0) > now())) return { available: false, version, reason: 'The T3 session expired. Run machine dispatch t3 approve again.' };
      const capabilities = (await mcp.tool('orchestrator_capabilities', {})).value;
      const providers = providersFrom(capabilities, store.ceiling);
      if (!providers.length) return { available: false, version, reason: 'T3 offers no provider within the approved mode' };
      return { available: true, version, url: where.url, connect: where.connect, providers };
    } catch (error) {
      return { available: false, reason: error.unauthorized ? 'T3 refused the session. Run machine dispatch t3 approve again.' : String(error.message ?? error).slice(0, 240) };
    }
  }
  async function refresh(force = false) {
    if (force || now() - state.checkedAt >= refreshEvery) state = { ...await check(), checkedAt: now() };
    return state;
  }

  const git = (cwd, args) => run('git', ['-C', cwd, ...args], { env });
  const has = async (cwd, ref) => !!(await git(cwd, ['for-each-ref', '--format=%(refname)', ref])).trim();
  // Local branches and every remote, asked directly. T3 refuses a branch that
  // exists locally and quietly makes a new one when it exists only remotely.
  // @ref LLP 0024#launch
  async function branchTaken(path, branch) {
    if (await has(path, 'refs/heads/' + branch)) return 'locally';
    const remotes = (await git(path, ['remote'])).split('\n').map(r => r.trim()).filter(Boolean);
    for (const remote of remotes) {
      let out;
      try { out = await git(path, ['ls-remote', '--heads', remote, 'refs/heads/' + branch]); }
      catch { throw Error('Could not read the branches of ' + remote); }
      if (out.trim()) return 'on ' + remote;
    }
    return null;
  }
  // The attempt's base: origin's branch when there is one, fetched by T3 first.
  async function baseOf(path, base) {
    if (typeof base !== 'string' || !base || base.startsWith('-')) throw Error('Expected a base branch');
    if (await has(path, 'refs/remotes/origin/' + base)) return { baseRef: 'origin/' + base, startFromOrigin: true };
    if (await has(path, 'refs/heads/' + base)) return { baseRef: base, startFromOrigin: false };
    throw Error('The base ' + base + ' is not in the checkout');
  }
  async function projectFor(mcp, path) {
    const want = realpathSync(path);
    for (let cursor = 0, pages = 0; cursor !== null && pages < 50; pages++) {
      const { value, error } = await mcp.tool('t3_project_list', { cursor, limit: 100 });
      if (error) throw Error('T3 did not list its projects: ' + (error.code ?? error.message));
      for (const p of value?.projects ?? []) {
        if (p?.deletedAt || p?.archivedAt || typeof p?.workspaceRoot !== 'string') continue;
        let root;
        try { root = realpathSync(p.workspaceRoot); } catch { continue; }
        if (root === want) return p.id;
      }
      cursor = Number.isSafeInteger(value?.nextCursor) && value.nextCursor > cursor ? value.nextCursor : null;
    }
    return null;
  }

  const receiptOf = (thread, data, connected) => ({ thread: thread.threadId, mode: typeof thread.runtimeMode === 'string' ? thread.runtimeMode : null,
    account: data.account, ...(connected && httpsLink(thread.link) && { link: httpsLink(thread.link) }) });
  const firstItem = async (mcp, id) => mcp.tool('t3_thread_read', { threadId: id, afterPosition: -1, limit: 1, maxCharsPerItem: 2000, runLimit: 1 });
  const isLaunch = (thread, item) => item?.messageId === thread?.threadId && item?.type === 'user_message';

  // One launch per call; the dispatcher calls it once per local record.
  // @ref LLP 0023#the-adapter-contract
  async function launch(call) {
    const ready = await refresh(true);
    if (!ready.available) throw Error(ready.reason);
    const store = readStore(dir);
    const provider = ready.providers.find(p => p.provider === call.provider);
    if (!provider) throw Error('Provider ' + call.provider + ' is not offered by this adapter');
    if (!provider.models.includes(call.model)) throw Error('Model ' + call.model + ' is not offered by this adapter');
    // Never ask for a mode above the stored ceiling.
    if (!modeNames.includes(call.mode)) throw Error('Mode ' + call.mode + ' is not offered by this adapter');
    if (rank(call.mode) > rank(store.ceiling)) throw Error('Mode ' + call.mode + ' is above the approved ceiling ' + store.ceiling);
    if (!provider.modes.some(m => m.mode === call.mode)) throw Error('Mode ' + call.mode + ' is not offered by this adapter');
    const where = await baseOf(call.path, call.base);
    const taken = await branchTaken(call.path, call.branch);
    if (taken) throw Error('The branch ' + call.branch + ' exists ' + taken);
    const mcp = await connect(store, ready.url);
    const projectId = await projectFor(mcp, call.path);
    if (!projectId) throw Error('No T3 project has this checkout as its root');
    const key = requestKey(call.marker), derived = threadId(store.sessionId, key);
    const data = { sessionId: store.sessionId, thread: derived, key, projectId, header: String(call.prompt).split('\n')[0].slice(0, 200),
      account: provider.account, version: ready.version, mode: call.mode, startedAt: now() };
    // Recorded before the call, so a crash from here on can be looked up.
    call.remember(data);
    let reply;
    try {
      reply = await mcp.tool('t3_thread_launch', { title: titleFrom(call.prompt, call.key), projectId,
        workspaceStrategy: { type: 'worktree', baseRef: where.baseRef, branch: call.branch, startFromOrigin: where.startFromOrigin },
        modelSelection: { instanceId: call.provider, model: call.model }, runtimeMode: call.mode, clientRequestId: key, message: call.prompt },
      { wait: timeout });
    } catch (error) {
      // A lost reply: the launch may have happened. Look it up; never repeat it.
      const found = await lookup({ key: call.key, data });
      return found.found ? { receipt: found.receipt } : { findings: ['no reply to the launch: ' + String(error.message ?? error).slice(0, 160), ...found.findings] };
    }
    if (reply.error) {
      // T3 starts no thread on a refusal; the derived ID says whether one exists anyway.
      const found = await lookup({ key: call.key, data: { ...data, startedAt: now() - wait } }).catch(() => ({ found: false }));
      if (found.found) return { receipt: found.receipt };
      throw Error((reply.error.code ? reply.error.code + ': ' : '') + reply.error.message);
    }
    const returned = reply.value?.threadId;
    if (typeof returned !== 'string' || !returned) {
      const found = await lookup({ key: call.key, data: { ...data, startedAt: now() - wait } });
      return found.found ? { receipt: found.receipt } : { findings: ['the launch reply had no thread ID', ...found.findings] };
    }
    const findings = [];
    if (returned !== derived) {
      // The formula did not hold: the adapter stops offering itself on this
      // version until the operator approves it again.
      writeStore(dir, { ...readStore(dir), formula: { ...readStore(dir)?.formula, [ready.version]: 'mismatch' } });
      state = { available: false, reason: 'The thread ID formula did not hold on T3 ' + ready.version, checkedAt: now() };
      findings.push('the returned thread ID differs from the derived one');
    }
    call.remember({ ...data, thread: returned, ...(returned !== derived && { derived, byMarker: true }) });
    const read = await mcp.tool('t3_thread_read', { threadId: returned, limit: 1, runLimit: 1, maxCharsPerItem: 200 }).catch(() => ({}));
    const thread = read.value?.thread ?? { threadId: returned };
    return { receipt: receiptOf({ ...thread, threadId: returned, link: thread.link ?? reply.value?.link }, data, ready.connect) };
  }

  // Reads only: by the derived thread ID while the session is the one that
  // launched, by the launch message's marker after it has changed.
  // @ref LLP 0024#correlation-and-lookup
  async function lookup({ data }) {
    if (!data?.sessionId || !data?.key || !data?.projectId) return { found: false, findings: ['no launch data on this machine'] };
    const store = readStore(dir);
    if (!store?.token) return { found: false, findings: ['no approved T3 session on this machine'] };
    if (!(store.expiresAt > now())) return { found: false, findings: ['the T3 session expired'] };
    const left = (data.startedAt ?? 0) + wait - now();
    if (left > 0) await sleep(left);
    let where, mcp;
    try { where = await mcpUrl(t3, env, deps.urlTimeout); mcp = await connect(store, where.url); }
    catch (error) { return { found: false, findings: ['T3 did not answer: ' + String(error.message ?? error).slice(0, 160)] }; }
    const sameSession = store.sessionId === data.sessionId && !data.byMarker && store.formula?.[mcp.server.version] !== 'mismatch';
    if (sameSession) {
      const id = threadId(data.sessionId, data.key);
      const { value, error } = await firstItem(mcp, id);
      if (error) return { found: false, findings: [error.code === 'thread_not_found' ? 'no thread with the derived ID' : 'the read failed: ' + (error.code ?? error.message)] };
      const thread = value?.thread;
      if (thread?.projectId !== data.projectId) return { found: false, findings: ['the thread with the derived ID is in another project'] };
      if (!isLaunch(thread, value?.items?.[0])) return { found: false, findings: ['the thread with the derived ID has no launch message'] };
      return { found: true, receipt: receiptOf(thread, data, where.connect), findings: ['thread found by its derived ID'] };
    }
    // By marker: threads of the project created since 5 minutes before the
    // attempt, whose first item is their launch message and starts with the
    // header and marker. A marker in a later message is evidence only.
    const since = (data.startedAt ?? 0) - clockMargin;
    const marker = '#' + data.key;
    const matches = [], evidence = [];
    for (let cursor = 0, pages = 0, done = false; !done && pages < 20; pages++) {
      const { value, error } = await mcp.tool('t3_thread_list', { projectId: data.projectId, cursor, limit: 50 });
      if (error) return { found: false, findings: ['the thread list failed: ' + (error.code ?? error.message)] };
      for (const thread of value?.threads ?? []) {
        if ((time(thread?.createdAt) ?? 0) < since) { done = true; continue; }
        const first = await firstItem(mcp, thread.threadId);
        const item = first.value?.items?.[0];
        if (isLaunch(thread, item) && item.creationSource === 'mcp' && typeof item.text === 'string' && item.text.startsWith(data.header) &&
          data.header.includes(marker)) matches.push(first.value.thread ?? thread);
        else if (typeof item?.text === 'string' && item.text.includes(marker)) evidence.push(thread.threadId);
      }
      if (!Number.isSafeInteger(value?.nextCursor) || value.nextCursor <= cursor) done = true;
      else cursor = value.nextCursor;
    }
    const why = store.sessionId !== data.sessionId ? 'the session changed since the launch' : 'the derived ID is unusable on this version';
    if (matches.length === 1) return { found: true, receipt: receiptOf(matches[0], data, where.connect), findings: ['thread found by marker: ' + why] };
    return { found: false, findings: [matches.length ? matches.length + ' threads carry the marker in their launch message' : 'no thread found by marker: ' + why,
      ...(evidence.length ? [evidence.length + ' thread(s) carry the marker but are not its launch from MCP'] : [])] };
  }

  return {
    name: 't3',
    // Only while the session is valid and the version qualified.
    describe: () => state.available ? state.providers.map(({ provider, models, modes }) => ({ provider, models: [...models], modes: modes.map(m => ({ ...m })) })) : [],
    refresh,
    status: () => ({ available: state.available, reason: state.reason, version: state.version ?? null }),
    launch,
    lookup,
  };
}

// The store without its token, for `machine dispatch t3 status`.
export function t3Status(dir, now = Date.now()) {
  const store = readStore(dir);
  if (!store) return { approved: false };
  return { approved: true, label: store.label, ceiling: store.ceiling, version: store.version, expiresAt: new Date(store.expiresAt).toISOString(),
    expired: !(store.expiresAt > now), ...(store.formula && { formula: store.formula }) };
}
