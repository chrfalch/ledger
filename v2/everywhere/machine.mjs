// Tells the canvas host what this machine has. One short run every five
// minutes from launchd. It runs only the official CLIs, starts no agent and
// sends labels, fingerprints and percentages, never an email, path or token.
import { execFile } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { subscriptions } from './subscriptions.mjs';
import { addRepository, createDispatcher, dispatchKeyName, dispatchLabel, forgetRepository, grantWarning, installation,
  localRecords, readConfig, readState, removeLocal, saveConfig, t3Dir } from './dispatcher.mjs';
import { approve as approveT3, t3Status } from './t3-adapter.mjs';

export const machineSchema = {
  preview: 'machine preview. Prints exactly what this machine would report. Sends nothing.',
  report: 'machine report. Sends one report. The background job runs this every 5 minutes. Usage is read at most every 30 minutes and only after the host has accepted a report.',
  status: 'machine status. Whether the job is set up and how the last report went.',
  install: 'machine install. Operator approval required. Creates a report-only key and a background job here, and prints the public key for the canvas host. Reports are refused until the host allows that key.',
  remove: 'machine remove. Stops the report job and the dispatcher, and deletes their files, keys, saved readings and repository list. Local attempt records stay.',
  dispatch: 'machine install --dispatch [--space SPACE] [--days N]. Operator approval required for each machine. Creates a dispatch key and a launchd job that polls the canvas host every 15 seconds, and prints the grant entry for the host. Run it again to renew: it prints a new entry with a new expiresAt.',
  'dispatch add': 'machine dispatch add owner/name PATH [--adapter record|cli|t3]... Serves a repository from the checkout at PATH, with each adapter named, and sets the whole list: --adapter cli --adapter t3 offers both. The path stays on this machine. The default, record, records each call and starts nothing. cli starts Claude in the background in a new worktree, with the account subscriptions suggest names, and is offered only for a Claude version that passed LLP 0025 qualification. t3 launches a new T3 thread in the project whose root is PATH, and is offered only after machine dispatch t3 approve, for a T3 server version that passed LLP 0024 qualification.',
  'dispatch t3 approve': 'machine dispatch t3 approve [--ceiling MODE]. Operator approval required in T3. Prints a URL to open on this machine, where the operator approves the Ledger dispatcher with the same mode, at most approval-required, auto-accept-edits, auto or full-access (default approval-required). The dispatcher never asks for a mode above it. Stores the token on this machine only and prints none. The approval lasts 30 days; run it again to renew.',
  'dispatch t3 status': 'machine dispatch t3 status. Whether the T3 adapter is approved here, its ceiling and when the approval expires. Prints no token.',
  'dispatch forget': 'machine dispatch forget owner/name. Stops serving a repository.',
  'dispatch run': 'machine dispatch run. What the launchd job runs. Never run it by hand.',
  sends: 'Ledger version, number of T3 runs, and per login the provider, label, T3 instance names, plan, account fingerprint, limits, reset times and when they were read.',
};

const jobLabel = 'local.ledger-v2.machine';
const keyName = 'report-key.pem';
const readEvery = 30 * 60_000;
const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
const plain = value => typeof value === 'string' && value.length <= 200 && !/[@/\\\p{Cc}]/u.test(value) ? value : undefined;

// Build every field by name, so a new field in a reading is never sent by accident.
const limits = list => list.map(({ kind, model, usedPercent, resetsAt }) => ({ kind, ...(model ? { model } : {}), usedPercent, resetsAt }));
export function describe(profiles) {
  return profiles.filter(item => item.status !== 'not-installed').map(item => {
    const t3 = item.sources.filter(source => source.startsWith('t3:')).map(source => plain(source.slice(3))).filter(Boolean);
    const known = item.lastKnown;
    return JSON.parse(JSON.stringify({
      provider: item.provider, label: plain(item.label), ...(t3.length ? { t3 } : {}), status: item.status, reason: plain(item.reason),
      account: item.account, plan: plain(item.plan), loginExpiresAt: item.loginExpiresAt ?? undefined, held: item.held || undefined,
      checkedAt: item.checkedAt, limits: item.limits && limits(item.limits),
      lastKnown: known && { checkedAt: known.checkedAt, limits: limits(known.limits) },
    }));
  });
}

const runsSql = `SELECT (SELECT updated_at FROM orchestration_v2_projection_metadata
    WHERE projection_name='thread-projections' AND schema_version=2 AND last_sequence>0) AS updated,
  count(*) FILTER (WHERE completed_at IS NULL AND status IN ('preparing','starting','running','waiting')) AS busy,
  count(*) FILTER (WHERE completed_at IS NULL AND status NOT IN ('queued','preparing','starting','running','waiting')) AS odd
FROM orchestration_v2_projection_runs`;

// Runs left open by a stopped T3 are not running, so a busy count must be recent.
export function countRuns(row, now) {
  if (!object(row) || !Number.isSafeInteger(row.busy) || row.busy < 0 || row.odd !== 0) return null;
  const age = now - Date.parse(row.updated);
  return age > -60_000 && (row.busy === 0 || age < 10 * 60_000) ? row.busy : null;
}
function t3Runs(env, home) {
  const file = join(env.T3CODE_HOME || join(home, '.t3'), 'userdata/statev2.sqlite');
  if (!existsSync(file)) return null;
  return new Promise(done => execFile('/usr/bin/sqlite3', ['-init', '/dev/null', '-readonly', '-json', file, runsSql],
    { timeout: 3000, maxBuffer: 4096 }, (error, out) => {
      try { done(error ? null : countRuns(JSON.parse(out)[0], Date.now())); } catch { done(null); }
    }));
}

const statePath = root => join(root, 'machine-state.json');
function state(root) {
  try { const data = JSON.parse(readFileSync(statePath(root), 'utf8')); if (object(data)) return data; } catch { /* First run. */ }
  return {};
}
function save(root, data) {
  const temp = statePath(root) + '.' + process.pid;
  writeFileSync(temp, JSON.stringify(data) + '\n', { mode: 0o600 });
  renameSync(temp, statePath(root));
}

async function post({ origin, space, root, signer }, report) {
  const { keyId, signature } = await signer(root, keyName);
  const command = { action: 'machine-report', spaceId: space, sentAt: Date.now(), report };
  let response;
  try {
    response = await fetch(origin + '/api/spaces/' + space + '/proposals', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { origin, 'content-type': 'application/json', 'x-ledger-fixture': '1', 'x-ledger-key': keyId,
        'x-ledger-signature': signature(JSON.stringify(['ledger-planning-v1', origin, command])) },
      body: JSON.stringify({ command }),
    });
  } catch { return 'The canvas host did not answer'; }
  await response.body?.cancel();
  return response.ok ? null : response.status === 403 ? 'The canvas host does not allow this machine yet' :
    response.status === 409 ? 'This clock differs from the canvas host' : 'The canvas host refused the report, HTTP ' + response.status;
}

// No retries. An unreachable host costs one request per run and no usage read.
export async function report(context, { now = Date.now, read, runs, send = value => post(context, value) } = {}) {
  const { root, env, home, version } = context;
  read ??= () => subscriptions([], env, home);
  runs ??= () => t3Runs(env, home);
  let saved = state(root);
  const body = async () => ({ version, runs: await runs(), profiles: saved.profiles ?? [] });
  const finish = error => {
    saved = { ...saved, ...(error ? { failedAt: now(), error } : { sentAt: now(), failedAt: undefined, error: undefined }) };
    save(root, saved);
    return { sent: !error, ...(error ? { reason: error } : {}) };
  };
  const error = await send(await body());
  if (error) return finish(error);
  const since = now() - (saved.attemptedAt ?? 0);
  if (since >= 0 && since < readEvery) return finish(null);
  // Counts as an attempt even if it fails or this run is stopped.
  saved = { ...saved, attemptedAt: now() };
  save(root, saved);
  saved = { ...saved, profiles: describe((await read()).profiles) };
  return finish(await send(await body()));
}

const xml = value => value.replace(/[&<>"]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char]);
// A login shell finds node and the CLIs, as it does for subscriptions over SSH.
export function job(home, shell) {
  const words = [/^\/[A-Za-z0-9/._-]+$/.test(shell ?? '') ? shell : '/bin/zsh', '-lc', 'exec "$HOME/.local/bin/ledger-v2" machine report'];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${jobLabel}</string>
  <key>ProgramArguments</key><array>${words.map(word => `<string>${xml(word)}</string>`).join('')}</array>
  <key>RunAtLoad</key><true/>
  <key>StartInterval</key><integer>300</integer>
  <key>ProcessType</key><string>Background</string>
  <key>WorkingDirectory</key><string>${xml(home)}</string>
  <key>StandardOutPath</key><string>/dev/null</string>
  <key>StandardErrorPath</key><string>/dev/null</string>
</dict></plist>
`;
}
// The dispatcher stays up. KeepAlive restarts it after a crash or an upgrade,
// and AbandonProcessGroup keeps the agents an adapter starts alive when it
// exits. ExitTimeOut gives a stopping dispatcher time to finish its adapter call.
// @ref LLP 0023#the-dispatcher
export function dispatchJob(home, shell) {
  const words = [/^\/[A-Za-z0-9/._-]+$/.test(shell ?? '') ? shell : '/bin/zsh', '-lc', 'exec "$HOME/.local/bin/ledger-v2" machine dispatch run'];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${dispatchLabel}</string>
  <key>ProgramArguments</key><array>${words.map(word => `<string>${xml(word)}</string>`).join('')}</array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>AbandonProcessGroup</key><true/>
  <key>ExitTimeOut</key><integer>120</integer>
  <key>ProcessType</key><string>Background</string>
  <key>WorkingDirectory</key><string>${xml(home)}</string>
  <key>StandardOutPath</key><string>/dev/null</string>
  <key>StandardErrorPath</key><string>/dev/null</string>
</dict></plist>
`;
}
const jobPath = (home, label = jobLabel) => join(home, 'Library/LaunchAgents', label + '.plist');
const launchctl = args => new Promise(done => execFile('/bin/launchctl', args, { timeout: 15_000 }, error => done(!error)));
const domain = () => 'gui/' + process.getuid();

const day = 86_400_000;
const date = value => new Date(value).toISOString().slice(0, 10);

// `machine status` warns 14 days before the dispatch grant that install
// printed expires. The host's grant file is the authority; this is a reminder.
export async function dispatchStatus(root, home, now = Date.now()) {
  const config = readConfig(root);
  const job = existsSync(jobPath(home, dispatchLabel)), key = existsSync(join(root, dispatchKeyName));
  if (!job && !key && !config.installation) return undefined;
  const { polledAt, failedAt, error, claimError, claimErrorAt } = readState(root);
  const expiresAt = config.grant?.expiresAt;
  const time = value => value ? new Date(value).toISOString() : null;
  const records = await localRecords(root);
  const warning = !expiresAt ? undefined : expiresAt <= now ? 'The dispatch grant expired on ' + date(expiresAt) + '. Run machine install --dispatch and add the new grant entry on the canvas host.'
    : expiresAt - now <= grantWarning ? 'The dispatch grant expires on ' + date(expiresAt) + '. Run machine install --dispatch and add the new grant entry on the canvas host.' : undefined;
  return { job, key, installation: config.installation ?? null, repositories: Object.keys(config.repositories ?? {}).sort(),
    grantExpiresAt: time(expiresAt), ...(warning && { warning }), lastPoll: time(polledAt),
    ...(error ? { lastFailure: time(failedAt), reason: error } : {}),
    ...(claimError ? { lastClaimError: time(claimErrorAt), claimError } : {}),
    inFlight: records.filter(r => r.state === 'in flight').map(r => r.id), interrupted: records.filter(r => r.state === 'interrupted').map(r => r.id) };
}

function installOptions(args) {
  const options = { days: 90 };
  for (let i = 1; i < args.length; i += 2) {
    const [flag, value] = [args[i], args[i + 1]];
    if (flag === '--space' && /^[a-zA-Z0-9_-]{1,128}$/.test(value ?? '') && options.space === undefined) options.space = value;
    else if (flag === '--days' && /^[1-9]\d{0,2}$/.test(value ?? '') && Number(value) <= 365) options.days = Number(value);
    else throw Error('Expected machine install --dispatch [--space SPACE] [--days N]');
  }
  return options;
}

export async function machine(args, context) {
  const { root, env, signer, control = launchctl } = context;
  const home = context.home ?? homedir();
  const version = context.version ?? JSON.parse(readFileSync(join(import.meta.dirname, 'release.json'), 'utf8')).version;
  const now = context.now ?? Date.now;
  const full = { ...context, home, version };
  const [verb] = args;
  if (verb === 'dispatch') return dispatchCommand(args.slice(1), { ...full, home });
  if (verb === 'install' && args[1] === '--dispatch') {
    if (process.platform !== 'darwin' && !context.control) throw Error('The background job needs macOS');
    return installDispatch(installOptions(args.slice(1)), { ...full, control, now });
  }
  if (args.length !== 1 || !['preview', 'report', 'status', 'install', 'remove'].includes(verb))
    throw Error('Expected machine preview, report, status, install [--dispatch], remove or dispatch');
  if (verb === 'preview')
    return { version, runs: await t3Runs(env, home), profiles: describe((await subscriptions([], env, home)).profiles) };
  const plist = jobPath(home), key = join(root, keyName);
  if (verb === 'status') {
    const { sentAt, failedAt, error, attemptedAt } = state(root);
    const time = value => value ? new Date(value).toISOString() : null;
    const dispatcher = await dispatchStatus(root, home, now());
    return { job: existsSync(plist), key: existsSync(key), lastSent: time(sentAt), lastRead: time(attemptedAt),
      ...(error ? { lastFailure: time(failedAt), reason: error } : {}), ...(dispatcher && { dispatcher }) };
  }
  if (verb === 'remove') {
    await control(['bootout', domain() + '/' + jobLabel]);
    await control(['bootout', domain() + '/' + dispatchLabel]);
    for (const path of [plist, key, statePath(root), jobPath(home, dispatchLabel), join(root, dispatchKeyName)]) rmSync(path, { force: true });
    removeLocal(root);
    return { removed: true, next: 'Remove this machine\'s report and dispatch keys from planning-grants.json on the canvas host' };
  }
  if (verb === 'install') {
    if (process.platform !== 'darwin' && !context.control) throw Error('The background job needs macOS');
    if (!existsSync(key)) writeFileSync(key, generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }), { flag: 'wx', mode: 0o600 });
    const { keyId, publicKey } = await signer(root, keyName);
    mkdirSync(join(home, 'Library/LaunchAgents'), { recursive: true });
    writeFileSync(plist, job(home, env.SHELL), { mode: 0o644 });
    await control(['bootout', domain() + '/' + jobLabel]);
    if (!await control(['bootstrap', domain(), plist])) throw Error('launchd did not load ' + plist + '. Log in to the desktop on this machine and run it again.');
    return { installed: plist, key, keyId, publicKey, next: 'Allow keyId in planning-grants.json on the canvas host with access machine-report' };
  }
  if (!existsSync(key)) throw Error('This machine has no report key. Run machine install first.');
  return report(full);
}

// `machine install --dispatch`: the key, the job and the grant entry to add
// on the canvas host. Running it again keeps the key and installation and
// prints a new entry, which is how the grant is renewed.
// @ref LLP 0023#the-dispatcher
async function installDispatch(options, context) {
  const { root, home, env, signer, control, now } = context;
  const key = join(root, dispatchKeyName), plist = jobPath(home, dispatchLabel);
  if (!existsSync(key)) writeFileSync(key, generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }), { flag: 'wx', mode: 0o600 });
  const { keyId, publicKey } = await signer(root, dispatchKeyName);
  const id = installation(root);
  const expiresAt = now() + options.days * day;
  const entry = { publicKey, access: 'dispatch', installation: id, expiresAt, ...(options.space && { spaceId: options.space }) };
  const config = readConfig(root);
  saveConfig(root, { ...config, grant: { expiresAt, ...(options.space && { spaceId: options.space }) } });
  mkdirSync(join(home, 'Library/LaunchAgents'), { recursive: true });
  writeFileSync(plist, dispatchJob(home, env.SHELL), { mode: 0o644 });
  await control(['bootout', domain() + '/' + dispatchLabel]);
  if (!await control(['bootstrap', domain(), plist])) throw Error('launchd did not load ' + plist + '. Log in to the desktop on this machine and run it again.');
  return { installed: plist, key, keyId, publicKey, installation: id, grant: { [keyId]: entry },
    next: ['Add grant to planning-grants.json on the canvas host, after the operator approves this machine',
      'Add "installation": "' + id + '" to this machine\'s machine-report grant entry, if it has one',
      'Serve a repository with machine dispatch add owner/name PATH'] };
}

async function dispatchCommand(args, context) {
  const { root } = context;
  const [verb, repository, path, ...rest] = args;
  if (verb === 'add' && args.length === 3) return addRepository(root, repository, path);
  const flags = rest.filter((_, i) => i % 2 === 0), adapters = rest.filter((_, i) => i % 2 === 1);
  if (verb === 'add' && rest.length && flags.length === adapters.length && flags.every(flag => flag === '--adapter')) {
    if (new Set(adapters).size !== adapters.length) throw Error('Name each adapter once');
    return addRepository(root, repository, path, adapters);
  }
  if (verb === 'forget' && args.length === 2) return forgetRepository(root, repository);
  if (verb === 't3' && repository === 'status' && args.length === 2) return t3Status(t3Dir(root));
  if (verb === 't3' && repository === 'approve' && (args.length === 2 || (args.length === 4 && path === '--ceiling'))) {
    return approveT3({ dir: t3Dir(root), label: 'Ledger dispatcher ' + installation(root), ceiling: rest[0] ?? 'approval-required',
      env: context.env, home: context.home, print: context.print ?? (text => process.stderr.write(text + '\n')), ...context.t3 });
  }
  if (verb === 'run' && args.length === 1) {
    if (!existsSync(join(root, dispatchKeyName))) throw Error('This machine has no dispatch key. Run machine install --dispatch first.');
    const dispatcher = createDispatcher(context, context.dispatcher);
    // launchd stops the job with SIGTERM: finish the adapter call first.
    const stop = () => dispatcher.stop();
    process.once('SIGTERM', stop);
    try { return await dispatcher.run(); } finally { process.off('SIGTERM', stop); }
  }
  throw Error('Expected machine dispatch add owner/name PATH [--adapter NAME]..., forget owner/name, t3 approve [--ceiling MODE], t3 status or run');
}
