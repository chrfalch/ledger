// Tells the canvas host what this machine has. One short run every five
// minutes from launchd. It runs only the official CLIs, starts no agent and
// sends labels, fingerprints and percentages, never an email, path or token.
import { execFile } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { subscriptions } from './subscriptions.mjs';

export const machineSchema = {
  preview: 'machine preview. Prints exactly what this machine would report. Sends nothing.',
  report: 'machine report. Sends one report. The background job runs this every 5 minutes. Usage is read at most every 30 minutes and only after the host has accepted a report.',
  status: 'machine status. Whether the job is set up and how the last report went.',
  install: 'machine install. Operator approval required. Creates a report-only key and a background job here, and prints the public key for the canvas host. Reports are refused until the host allows that key.',
  remove: 'machine remove. Stops the job and deletes its file, key and saved readings.',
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
const jobPath = home => join(home, 'Library/LaunchAgents', jobLabel + '.plist');
const launchctl = args => new Promise(done => execFile('/bin/launchctl', args, { timeout: 15_000 }, error => done(!error)));
const domain = () => 'gui/' + process.getuid();

export async function machine(args, context) {
  const { root, env, signer, control = launchctl } = context;
  const home = context.home ?? homedir();
  const version = context.version ?? JSON.parse(readFileSync(join(import.meta.dirname, 'release.json'), 'utf8')).version;
  const full = { ...context, home, version };
  const [verb] = args;
  if (args.length !== 1 || !['preview', 'report', 'status', 'install', 'remove'].includes(verb))
    throw Error('Expected machine preview, report, status, install or remove');
  if (verb === 'preview')
    return { version, runs: await t3Runs(env, home), profiles: describe((await subscriptions([], env, home)).profiles) };
  const plist = jobPath(home), key = join(root, keyName);
  if (verb === 'status') {
    const { sentAt, failedAt, error, attemptedAt } = state(root);
    const time = value => value ? new Date(value).toISOString() : null;
    return { job: existsSync(plist), key: existsSync(key), lastSent: time(sentAt), lastRead: time(attemptedAt),
      ...(error ? { lastFailure: time(failedAt), reason: error } : {}) };
  }
  if (verb === 'remove') {
    await control(['bootout', domain() + '/' + jobLabel]);
    for (const path of [plist, key, statePath(root)]) rmSync(path, { force: true });
    return { removed: true, next: 'Remove this machine\'s key from planning-grants.json on the canvas host' };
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
