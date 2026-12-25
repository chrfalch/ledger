// The harness for the LLP 0023 qualification runs: a fixture canvas host in
// its own process, dispatcher processes with their own machine directories,
// keys and installations, the operator's browser routes and an agent's signed
// reports. Nothing here touches a real key, grant, launchd job or the
// deployed canvas. Every file lives in one temporary directory.
// @ref LLP 0023#qualification
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PlanningStore } from '../core/planning.js';
import { addRepository, saveConfig } from '../everywhere/dispatcher.mjs';
import { dispatch as client } from '../everywhere/client.mjs';

export const here = fileURLToPath(new URL('.', import.meta.url));
const repo = join(here, '..', '..');
const clockModule = join(here, 'clock.mjs');
const childModule = join(here, 'dispatcher-child.mjs');
export const minute = 60_000;
export const day = 24 * 60 * minute;
let ids = 0;
export const newId = (prefix: string) => prefix + '-' + process.pid.toString(16).padStart(8, '0') + String(++ids).padStart(8, '0');
export const wait = (ms: number) => new Promise(done => setTimeout(done, ms));

export type Key = { keyId: string; publicKey: string; privateKey: KeyObject; pem: string };
export function key(): Key {
  const pair = generateKeyPairSync('ed25519');
  return { keyId: createHash('sha256').update(pair.publicKey.export({ type: 'spki', format: 'der' })).digest('hex'),
    publicKey: String(pair.publicKey.export({ type: 'spki', format: 'pem' })), privateKey: pair.privateKey,
    pem: String(pair.privateKey.export({ type: 'pkcs8', format: 'pem' })) };
}

export type Seed = (store: PlanningStore) => void;

export async function world(seed: Seed, options: { staticRoot?: string; prefix?: string } = {}) {
  // Short, so the dispatchers' lock sockets fit in a Unix socket path.
  const dir = mkdtempSync(join(tmpdir(), options.prefix ?? 'lq-'));
  const clockFile = join(dir, 'clock');
  writeFileSync(clockFile, '0');
  // This process moves with the host and the dispatchers too, so the client's
  // signed reports and the raw requests carry the shared time.
  if (process.env.QUALIFY_CLOCK) throw Error('One world per process');
  process.env.QUALIFY_CLOCK = clockFile;
  await import('./clock.mjs');
  const hostDir = join(dir, 'host');
  mkdirSync(hostDir, { mode: 0o700 });
  const store = PlanningStore.create(join(hostDir, 'planning.sqlite'));
  try { seed(store); } finally { store.close(); }
  const grantFile = join(hostDir, 'planning-grants.json');
  const grants: Record<string, object> = {};
  const writeGrants = () => writeFileSync(grantFile, JSON.stringify(grants, null, 1));
  writeGrants();

  const env = { ...process.env };
  const host = spawn(process.execPath, ['--import', 'tsx', '--import', clockModule, join(repo, 'v2/server/main.ts'),
    '--fixture-dir', hostDir, '--port', '0'], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let hostErr = '';
  host.stderr!.on('data', chunk => { hostErr += chunk; });
  const url = await new Promise<string>((done, fail) => {
    let out = '';
    host.stdout!.on('data', chunk => { out += chunk; const m = out.match(/listening at (http:\/\/\S+)/); if (m) done(m[1]); });
    host.once('exit', code => fail(Error('The fixture host exited with ' + code + ': ' + hostErr)));
  });
  const children = new Set<ChildProcess>();

  const shift = (ms: number) => writeFileSync(clockFile, String(Number(readFileSync(clockFile, 'utf8')) + ms));
  const now = () => Date.now();
  const grant = (k: Key, entry: object) => {
    grants[k.keyId] = { publicKey: k.publicKey, expiresAt: now() + 30 * day, ...entry }; writeGrants();
  };
  const revoke = (k: Key) => { delete grants[k.keyId]; writeGrants(); };

  const request = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(url + path, { method, ...(body !== undefined && { body: JSON.stringify(body) }),
      headers: { origin: url, 'content-type': 'application/json', 'x-ledger-fixture': '1', ...headers } });
    const text = await response.text();
    let parsed: unknown = text;
    try { parsed = JSON.parse(text); } catch { /* Not JSON. */ }
    return { status: response.status, body: parsed as any };
  };
  const get = async (path: string) => (await request('GET', path)).body;

  // A machine: its own directory, key and installation, serving one
  // repository from a throwaway checkout with the given adapter.
  const machine = async (installation: string, entry: object = {}, adapters: string[] = ['record'], checkout?: string) => {
    const root = join(dir, installation.slice(-4) + '-' + (++ids));
    mkdirSync(root, { mode: 0o700 });
    const k = key();
    writeFileSync(join(root, 'dispatch-key.pem'), k.pem, { mode: 0o600 });
    grant(k, { access: 'dispatch', installation, ...entry });
    saveConfig(root, { installation });
    const path = checkout ?? join(root, 'checkout');
    if (!checkout) { mkdirSync(path); await run('git', ['init', '-q', path]); }
    addRepository(root, 'owner/repo', path, adapters);
    return { root, key: k, installation, checkout: path };
  };
  type Machine = Awaited<ReturnType<typeof machine>>;

  // One dispatcher process. Resolves with its summary and exit.
  const dispatcher = (m: Machine, options: Record<string, unknown> = {}, extraEnv: Record<string, string> = {}) => {
    const proc = spawn(process.execPath, ['--import', clockModule, childModule], { cwd: repo,
      env: { ...env, ...extraEnv, QUALIFY_CHILD: JSON.stringify({ root: m.root, origin: url, ...options }) }, stdio: ['ignore', 'pipe', 'pipe'] });
    children.add(proc);
    let out = '', err = '';
    proc.stdout!.on('data', chunk => { out += chunk; });
    proc.stderr!.on('data', chunk => { err += chunk; });
    const done = new Promise<{ code: number | null; signal: string | null; summary: any; stderr: string }>(resolve =>
      proc.on('exit', (code, signal) => {
        children.delete(proc);
        const last = out.trim().split('\n').at(-1);
        let summary = null;
        try { summary = last ? JSON.parse(last) : null; } catch { /* None. */ }
        resolve({ code, signal, summary, stderr: err });
      }));
    return { proc, done };
  };
  const once = (m: Machine, options: Record<string, unknown> = {}, extraEnv: Record<string, string> = {}) => dispatcher(m, options, extraEnv).done;

  // A raw signed dispatch request, for the refusals.
  const signed = async (k: Key, command: object, options: { signer?: KeyObject; tag?: string; sentAt?: number } = {}) => {
    const full = { action: 'dispatch', ...command, sentAt: options.sentAt ?? now() };
    const signature = sign(null, Buffer.from(JSON.stringify([options.tag ?? 'ledger-dispatch-v1', url, full])),
      options.signer ?? k.privateKey).toString('base64');
    return request('POST', '/api/dispatch', { command: full }, { 'x-ledger-key': k.keyId, 'x-ledger-signature': signature });
  };

  // The operator's browser route: open the sheet and press Start.
  const route = (space: string, task: string) => `/api/spaces/${space}/items/${task}/start`;
  const open = async (space: string, task: string, sheet = newId('sheet')) => {
    const reply = await request('POST', route(space, task), { step: 'open', sheet });
    return { ...reply, sheet };
  };
  const press = async (space: string, task: string, opened: { sheet: string; body: any }, choice: object,
    options: { press?: string; confirmations?: string[] } = {}) => request('POST', route(space, task), {
    step: 'start', sheet: opened.sheet, action: opened.body.action, prompt: opened.body.prompt.revision,
    press: options.press ?? newId('press'), choice, confirmations: options.confirmations ?? [] });
  const step = (space: string, task: string, body: object) => request('POST', route(space, task), body);
  const actions = async (space: string, task: string) => get(`/api/spaces/${space}/items/${task}/actions`) as Promise<any[]>;
  const attempt = async (space: string, task: string, action: string, number = 1) =>
    (await actions(space, task)).find(a => a.id === action)?.attempts.find((a: any) => a.number === number);
  const entry = async (space: string, task: string) =>
    (await get('/api/spaces/' + space)).entries.find((e: any) => e.item.id === task);

  // An agent with an all-spaces planning key, reporting through the client.
  const agentRoot = join(dir, 'agent');
  mkdirSync(agentRoot, { mode: 0o700 });
  const agentKey = key();
  writeFileSync(join(agentRoot, 'planning-key.pem'), agentKey.pem, { mode: 0o600 });
  grant(agentKey, { access: 'all-spaces' });
  const ledger = (space: string, args: string[]) => client(url, space, ['--space', space, ...args], agentRoot, 'all-spaces-planning', {});
  const report = async (space: string, item: string, stage: string, note: string, agent = 'Qualifier') => {
    const shown = await get('/api/spaces/' + space);
    const e = shown.entries.find((x: any) => x.item.id === item);
    const revision = Math.max(0, ...(e?.updates ?? []).map((u: any) => u.revision));
    return ledger(space, ['report', JSON.stringify({ itemId: item, revision, agent, stage, note })]);
  };

  const stop = async () => {
    for (const child of children) child.kill('SIGKILL');
    await new Promise<void>(done => { if (host.exitCode !== null) return done(); host.once('exit', () => done()); host.kill('SIGTERM'); });
  };
  const remove = () => rmSync(dir, { recursive: true, force: true });
  return { dir, hostDir, url, grantFile, host, shift, now, grant, revoke, request, get, machine, dispatcher, once, signed, open, press,
    step, actions, attempt, entry, report, ledger, agentRoot, agentKey, stop, remove };
}
export type World = Awaited<ReturnType<typeof world>>;

export function run(command: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) {
  return new Promise<string>((done, fail) => {
    const proc = spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    proc.stdout.on('data', c => { out += c; });
    proc.stderr.on('data', c => { err += c; });
    proc.on('exit', code => code === 0 ? done(out) : fail(Error(command + ' ' + args.join(' ') + ': ' + err)));
  });
}

// Results, one row per qualification item.
export type Row = { item: string; stage: 1 | 2; how: string; pass: boolean; detail?: string };
export function recorder(stage: 1 | 2) {
  const rows: Row[] = [];
  const check = async (item: string, how: string, body: () => Promise<string | void>) => {
    try {
      const detail = await body();
      rows.push({ item, stage, how, pass: true, ...(detail && { detail }) });
      console.log('PASS', item);
    } catch (error) {
      rows.push({ item, stage, how, pass: false, detail: error instanceof Error ? error.message : String(error) });
      console.log('FAIL', item, '-', error instanceof Error ? error.message : error);
    }
  };
  return { rows, check };
}
