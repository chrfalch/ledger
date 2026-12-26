// The dispatcher of LLP 0023. A launchd job polls the canvas host every 15
// seconds with a signed request that carries what this machine offers, claims
// the attempts addressed to it, records each one locally before the adapter
// call, and reports the result. It never sends a path.
// @ref LLP 0023#the-dispatcher
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { basename, isAbsolute, join } from 'node:path';
import { cliAdapter } from './cli-adapter.mjs';
import { recordingAdapter } from './record-adapter.mjs';
import { t3Adapter } from './t3-adapter.mjs';

export const pollEvery = 15_000;
export const dispatchLabel = 'local.ledger-v2.dispatch';
export const dispatchKeyName = 'dispatch-key.pem';
export const grantWarning = 14 * 86_400_000;
const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const actionPattern = /^act-[0-9a-f]{16}$/;
const object = value => !!value && typeof value === 'object' && !Array.isArray(value);

// ---------------------------------------------------------------------------
// Local configuration: the installation, the served repositories and their
// paths, and the expiry of the grant entry install printed. It stays here.

const configPath = root => join(root, 'dispatch.json');
const statePath = root => join(root, 'dispatch-state.json');
export const recordsDir = root => join(root, 'dispatch');
// The T3 adapter's own store: its session token stays here. @ref LLP 0024#caller
export const t3Dir = root => join(recordsDir(root), 't3');

function readJson(path, fallback) {
  try { const data = JSON.parse(readFileSync(path, 'utf8')); return object(data) ? data : fallback; }
  catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return fallback; throw error; }
}
function writeJson(path, data) {
  const temp = path + '.' + process.pid + '.' + randomBytes(4).toString('hex');
  writeFileSync(temp, JSON.stringify(data) + '\n', { mode: 0o600 });
  renameSync(temp, path);
}
export const readConfig = root => readJson(configPath(root), {});
export const saveConfig = (root, data) => writeJson(configPath(root), data);
export const readState = root => readJson(statePath(root), {});
export const removeLocal = root => { for (const path of [configPath(root), statePath(root)]) rmSync(path, { force: true }); };

// One installation per machine, kept for as long as the dispatcher is installed.
export function installation(root) {
  const config = readConfig(root);
  if (typeof config.installation === 'string') return config.installation;
  const value = 'mac-' + randomBytes(6).toString('hex');
  saveConfig(root, { ...config, installation: value });
  return value;
}

export const defaultAdapters = ['record'];
// The adapters a repository can be served with. `cli` is LLP 0025's, `t3` LLP 0024's.
export const adapterNames = ['record', 'cli', 't3'];

// `machine dispatch add owner/name PATH`. The path stays on this machine.
export function addRepository(root, repository, path, adapters = defaultAdapters) {
  if (!repositoryPattern.test(repository ?? '')) throw Error('Expected owner/name');
  if (!isAbsolute(path ?? '') || !statSync(path, { throwIfNoEntry: false })?.isDirectory() || !existsSync(join(path, '.git')))
    throw Error('Expected the absolute path of a checkout');
  if (!adapters.length || adapters.some(name => !adapterNames.includes(name))) throw Error('Expected adapter ' + adapterNames.join(' or '));
  const config = readConfig(root);
  saveConfig(root, { ...config, repositories: { ...config.repositories, [repository.toLowerCase()]: { path, adapters } } });
  return { repository: repository.toLowerCase(), adapters };
}
export function forgetRepository(root, repository) {
  const config = readConfig(root);
  const repositories = { ...config.repositories };
  const known = delete repositories[String(repository).toLowerCase()];
  saveConfig(root, { ...config, repositories });
  return { forgotten: known };
}

// What the dispatcher offers. Built field by field, so no path is ever sent.
export function offer(config, adapters, inFlight) {
  return {
    repositories: Object.entries(config.repositories ?? {}).sort(([a], [b]) => a.localeCompare(b)).map(([repository, entry]) => ({
      repository,
      adapters: (entry.adapters ?? []).filter(name => adapters[name]).map(name => ({ adapter: name,
        providers: adapters[name].describe().map(({ provider, models, modes }) => ({ provider, models: [...models],
          modes: modes.map(({ mode, allows }) => ({ mode, allows })) })) })),
    })),
    inFlight,
  };
}

// ---------------------------------------------------------------------------
// Local records. Each attempt has one record, written once. Its lock is a
// Unix socket that the calling process listens on for the whole adapter call:
// a live listener means the call is in flight, and the kernel closes it when
// the process dies, so a restart can tell an open call from an interrupted one.
// @ref LLP 0023#unknown-attempts

const files = (root, id) => {
  const dir = recordsDir(root);
  return { record: join(dir, id + '.json'), result: join(dir, id + '.result.json'), sent: join(dir, id + '.sent'),
    adapter: join(dir, id + '.adapter.json'),
    // Socket paths are limited to about 100 bytes, so the name is short.
    lock: join(dir, createHash('sha256').update(id).digest('hex').slice(0, 12) + '.sock') };
};

// Atomic and exclusive across processes: link fails if the target exists.
function writeOnce(path, data) {
  const temp = path + '.' + process.pid + '.' + randomBytes(4).toString('hex');
  writeFileSync(temp, JSON.stringify(data) + '\n', { mode: 0o600 });
  try { linkSync(temp, path); return true; }
  catch (error) { if (error.code === 'EEXIST') return false; throw error; }
  finally { rmSync(temp, { force: true }); }
}

export const lockLimit = 100;
function acquire(path) {
  if (Buffer.byteLength(path) > lockLimit) throw Error('The Ledger directory path is too long for a lock');
  const server = createServer(socket => socket.end());
  return new Promise(done => {
    server.once('error', () => done(null));
    server.listen(path, () => done(server));
  });
}
const release = server => new Promise(done => server.close(() => done()));
// Connecting succeeds only while a live process listens.
export function held(path) {
  return new Promise(done => {
    const socket = createConnection(path);
    socket.once('connect', () => { socket.destroy(); done(true); });
    socket.once('error', () => done(false));
  });
}

// The records whose result the host has not taken, by file name alone. A
// record with a result and a sent file needs no result sent, and without a
// lock socket its call cannot be in flight. Records are never pruned, so a
// poll must not open the finished ones. Nothing is remembered between polls.
function unfinished(root, names, ids) {
  const present = new Set(names);
  const locks = names.some(name => name.endsWith('.sock'));
  return ids.filter(id => !present.has(id + '.sent') || !present.has(id + '.result.json') ||
    (locks && present.has(basename(files(root, id).lock))));
}

// Every local record and its state: done, in flight or interrupted. With
// `open`, the finished records are left out without reading them.
export async function localRecords(root, { open = false } = {}) {
  let names;
  try { names = readdirSync(recordsDir(root)); } catch { return []; }
  const all = names.map(name => name.match(/^(act-[0-9a-f]{16}\.\d+)\.json$/)?.[1]).filter(Boolean);
  const ids = (open ? unfinished(root, names, all) : all).sort();
  return Promise.all(ids.map(async id => {
    const f = files(root, id);
    const result = readJson(f.result, null);
    return { id, state: result ? 'done' : await held(f.lock) ? 'in flight' : 'interrupted', ...(result && { result: result.state }),
      sent: existsSync(f.sent) };
  }));
}

// Text for the host: never a path, never longer than the host accepts.
export function clean(text, max = 240) {
  return String(text ?? '').replace(/(^|[\s=:("'])(?:~|\.{1,2})?\/[^\s"')]*/g, '$1[path]').replace(/\p{Cc}/gu, ' ').slice(0, max);
}
const looksLikePath = value => /^(?:\/|~|\.\.?\/|[A-Za-z]:[\\/])/.test(value) || /(?:^|[\s=])\/(?:Users|home|private|tmp|var)\//.test(value);
const anyPath = value => typeof value === 'string' ? looksLikePath(value) :
  Array.isArray(value) ? value.some(anyPath) : object(value) ? Object.values(value).some(anyPath) : false;

// The branch the new worktree gets. Local branches and remote-tracking refs
// count; nothing is fetched.
export const branchName = id => 'ledger/' + id;
export function gitBranchExists(path, branch) {
  return new Promise((done, fail) => execFile('git', ['-C', path, 'for-each-ref', '--format=%(refname)', 'refs/heads/' + branch, 'refs/remotes/*/' + branch],
    { timeout: 10_000 }, (error, out) => error ? fail(Error('Could not read the branches of the checkout')) : done(!!out.trim())));
}

// The installed client: a new release changes where `current` points.
const currentRelease = root => { try { return readlinkSync(join(root, 'current')); } catch { return null; } };

// ---------------------------------------------------------------------------

async function post(origin, root, signer, fetcher, command) {
  const { keyId, signature } = await signer(root, dispatchKeyName);
  try {
    const response = await fetcher(origin + '/api/dispatch', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { origin, 'content-type': 'application/json', 'x-ledger-fixture': '1', 'x-ledger-key': keyId,
        'x-ledger-signature': signature(JSON.stringify(['ledger-dispatch-v1', origin, command])) },
      body: JSON.stringify({ command }),
    });
    const text = await response.text();
    let body = null;
    try { body = JSON.parse(text); } catch { /* Not JSON. */ }
    return { status: response.status, body };
  } catch { return { status: 0, body: { error: 'The canvas host did not answer' } }; }
}

// `deps` replace the host, the adapters, the clock, the sleep and the upgrade
// check in tests. `hooks` let a test stop between the record and the call.
export function createDispatcher(context, deps = {}) {
  const { root, origin, signer } = context;
  mkdirSync(recordsDir(root), { recursive: true, mode: 0o700 });
  // A lock socket path over about 100 bytes cannot be made, and every claim
  // would then fail before its record. Refuse to start instead of claiming.
  const lockBytes = Buffer.byteLength(files(root, 'act-0000000000000000.999').lock);
  if (lockBytes > lockLimit) throw Error(`The Ledger directory path is too long for dispatch locks (${lockBytes} bytes, limit ${lockLimit}). Use a shorter Ledger directory.`);
  const adapters = deps.adapters ?? { record: recordingAdapter(join(recordsDir(root), 'recording.jsonl')),
    cli: cliAdapter({ dir: join(recordsDir(root), 'cli') }), t3: t3Adapter({ dir: t3Dir(root) }) };
  const now = deps.now ?? Date.now;
  const hooks = deps.hooks ?? {};
  const branchExists = deps.branchExists ?? gitBranchExists;
  const started = currentRelease(root);
  const upgraded = deps.upgraded ?? (() => currentRelease(root) !== started);
  // A ref'd timer keeps the process up between polls; stop() clears it.
  const sleep = deps.sleep ?? (ms => new Promise(done => { const timer = setTimeout(done, ms); wake = () => { clearTimeout(timer); done(); }; }));
  const fetcher = deps.fetch ?? fetch;
  const calls = new Set();
  let lookups = [], draining = false, stopping = false, lastSentAt = 0, wake = () => {};

  const send = async command => {
    const sentAt = Math.max(now(), lastSentAt + 1);
    lastSentAt = sentAt;
    return post(origin, root, signer, fetcher, { action: 'dispatch', ...command, sentAt });
  };

  const config = () => readConfig(root);
  const inFlight = async () => calls.size > 0 || (await localRecords(root, { open: true })).some(r => r.state === 'in flight');

  async function sendResult(id) {
    const f = files(root, id);
    const result = readJson(f.result, null);
    if (!result) return null;
    const [action, attempt] = [id.slice(0, 20), Number(id.slice(21))];
    const { state, receipt, reason, message, findings } = result;
    const reply = await send({ verb: 'result', result: { action, attempt, state, ...(receipt && { receipt }), ...(reason && { reason }),
      ...(message && { message }), ...(findings && { findings }) } });
    // A clock refusal or an unreachable host is tried again with the next poll.
    if (reply.status === 200 || [400, 403, 404].includes(reply.status))
      writeOnce(f.sent, { status: reply.status, at: now(), ...(reply.status !== 200 && { error: clean(reply.body?.error) }) });
    return reply;
  }

  // The first result written wins; every process sends that one.
  async function finish(id, result) {
    const safe = result.receipt && anyPath(result.receipt)
      ? { state: 'unknown', findings: ['the adapter returned a receipt with a path'] } : result;
    writeOnce(files(root, id).result, { ...safe, at: now() });
    return sendResult(id);
  }

  const lookupOf = async (id, record) => {
    const adapter = adapters[record?.choice?.adapter];
    if (!adapter) return { found: false, findings: ['the adapter is not available here'] };
    try {
      const found = await adapter.lookup({ key: id, data: readJson(files(root, id).adapter, null) });
      return { found: !!found.found, ...(found.receipt && { receipt: found.receipt }), findings: (found.findings ?? []).map(text => clean(text)) };
    } catch (error) { return { found: false, findings: ['the lookup failed: ' + clean(error.message, 200)] }; }
  };

  // An interrupted record: look up, never launch again.
  async function recoverOne(id) {
    const f = files(root, id);
    if (existsSync(f.result) || await held(f.lock)) return null;
    const record = readJson(f.record, null);
    const found = await lookupOf(id, record);
    return finish(id, found.found ? { state: 'delivered', receipt: found.receipt }
      : { state: 'unknown', findings: ['interrupted before a result', ...found.findings].slice(0, 20) });
  }

  async function callAdapter(id, record, prompt) {
    const repo = config().repositories?.[record.choice.repository];
    const adapter = adapters[record.choice.adapter];
    if (!repo || !repo.adapters?.includes(record.choice.adapter) || !adapter) return { state: 'failed', reason: 'not served' };
    try {
      if (await branchExists(repo.path, record.branch)) return { state: 'failed', reason: 'branch exists' };
    } catch (error) { return { state: 'failed', reason: 'adapter', message: clean(error.message, 500) }; }
    await hooks.beforeCall?.(id);
    const { repository, base, provider, model, mode } = record.choice;
    try {
      const out = await adapter.launch({ key: id, marker: '#dispatch:' + id, prompt, digest: record.digest, space: record.space, repository, path: repo.path,
        base, branch: record.branch, provider, model, mode, remember: data => writeJson(files(root, id).adapter, data) });
      if (out?.receipt) return { state: 'delivered', receipt: out.receipt };
      return { state: 'unknown', findings: (out?.findings ?? ['the adapter returned no receipt']).map(text => clean(text)).slice(0, 20) };
    } catch (error) { return { state: 'failed', reason: 'adapter', message: clean(error.message, 500) || 'The adapter call failed' }; }
  }

  // Record, then call once. Only the process whose record insert succeeds
  // calls the adapter, and it holds the lock from before the insert to the end.
  // @ref LLP 0023#delivery
  async function handle(claim) {
    if (!actionPattern.test(claim?.action ?? '') || !Number.isSafeInteger(claim.attempt) || claim.attempt < 1) return { skipped: 'invalid' };
    if (createHash('sha256').update(claim.prompt).digest('hex') !== claim.digest) return { skipped: 'digest' };
    const id = claim.action + '.' + claim.attempt;
    const f = files(root, id);
    if (existsSync(f.result)) return { skipped: 'done' };
    const lock = await acquire(f.lock);
    if (!lock) return existsSync(f.record) ? recoverOne(id) : { skipped: 'locked' };
    try {
      const record = { action: claim.action, attempt: claim.attempt, space: claim.space, task: claim.task, choice: claim.choice,
        digest: claim.digest, branch: branchName(id), recordedAt: now(), pid: process.pid };
      // The writer is gone if the record exists and this process got the lock.
      if (!writeOnce(f.record, record)) { await release(lock); return recoverOne(id); }
      await hooks.afterRecord?.(id);
      const result = await callAdapter(id, record, claim.prompt);
      writeOnce(f.result, { ...result, at: now() });
    } finally {
      if (lock.listening) await release(lock);
    }
    return finish(id, readJson(f.result, null));
  }

  // The host's "Not started" check: is a call in flight for this action, and
  // what does a fresh lookup find for each attempt this machine claimed?
  async function answer(request) {
    const records = (await localRecords(root)).filter(r => r.id.startsWith(request.action + '.'));
    const findings = [];
    for (const n of request.attempts ?? []) {
      const id = request.action + '.' + n;
      const local = records.find(r => r.id === id);
      if (!local) { findings.push({ attempt: n, findings: ['no local record'] }); continue; }
      const found = await lookupOf(id, readJson(files(root, id).record, null));
      findings.push({ attempt: n, findings: [local.result ? 'local result ' + local.result : local.state, ...found.findings].slice(0, 20) });
    }
    return { action: request.action, attempt: request.attempt, request: request.request,
      inFlight: records.some(r => r.state === 'in flight'), findings };
  }

  function track(promise) {
    // A claim that fails before its record is kept in the state, so machine
    // status shows it, rather than being dropped without a word.
    const tracked = promise.catch(error => {
      writeJson(statePath(root), { ...readState(root), claimError: clean(error?.message ?? String(error), 200), claimErrorAt: now() });
      return null;
    }).finally(() => calls.delete(tracked));
    calls.add(tracked);
    return tracked;
  }
  const idle = async () => { while (calls.size) await Promise.all([...calls]); };

  // One poll. Results that the host has not taken go first.
  async function cycle() {
    if (draining) return { polled: false, reason: 'draining' };
    for (const r of await localRecords(root, { open: true })) if (r.state === 'done' && !r.sent) await sendResult(r.id);
    const answers = [];
    for (const request of lookups) answers.push(await answer(request));
    // An adapter whose offer depends on the machine checks it again, only if a
    // served repository uses it. @ref LLP 0025#receipt-and-availability
    const used = new Set(Object.values(config().repositories ?? {}).flatMap(entry => entry.adapters ?? []));
    for (const name of used) await adapters[name]?.refresh?.().catch(() => null);
    const reply = await send({ verb: 'poll', offer: offer(config(), adapters, await inFlight()), ...(answers.length && { lookups: answers }) });
    const saved = readState(root);
    if (reply.status !== 200) {
      writeJson(statePath(root), { ...saved, failedAt: now(), error: clean(reply.body?.error ?? 'HTTP ' + reply.status, 200) });
      return { polled: false, status: reply.status, body: reply.body };
    }
    writeJson(statePath(root), { ...saved, polledAt: now(), failedAt: undefined, error: undefined });
    lookups = Array.isArray(reply.body?.lookups) ? reply.body.lookups : [];
    for (const claim of reply.body?.claims ?? []) track(handle(claim));
    return { polled: true, claims: (reply.body?.claims ?? []).length, lookups: lookups.length };
  }

  // After a restart: report what is in flight, and look up what was interrupted.
  async function recover() {
    const records = await localRecords(root);
    for (const r of records) if (r.state === 'interrupted') await recoverOne(r.id);
    return records.filter(r => r.state !== 'done').map(({ id, state }) => ({ id, state }));
  }

  // Polls until the installed client changes or launchd stops the job. It
  // then stops claiming, waits for the adapter call, not the agent, and exits.
  // @ref LLP 0023#the-dispatcher
  async function run() {
    const recovered = await recover();
    for (;;) {
      const reason = stopping ? 'stopped' : upgraded() ? 'upgrade' : null;
      if (reason) {
        draining = true;
        await idle();
        return { exited: reason, recovered };
      }
      await cycle();
      if (!stopping) await sleep(pollEvery);
    }
  }
  const stop = () => { stopping = true; wake(); };

  return { cycle, recover, run, stop, idle, handle, answer, adapters, get draining() { return draining; } };
}
