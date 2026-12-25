import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { MachineReport, ReportedProfile } from '../everywhere/machine.mjs';
import { combine, suggest, type Limit } from '../everywhere/subscriptions.mjs';
import { grantInstallation, readGrants } from './planning-grant.js';

const minute = 60_000;
// Machines report every 5 minutes and read usage every 30.
const onlineFor = 15 * minute, currentFor = 45 * minute, clockSkew = 2 * minute;
const providers = ['claude', 'codex', 'antigravity'] as const;
const statuses = ['ok', 'signed-out', 'no-subscription', 'unknown'];

export class ReportError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
const invalid = () => new ReportError(400, 'Invalid machine report');

function fields(value: unknown, allowed: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key))) throw invalid();
  return value as Record<string, unknown>;
}
// No email address or path may be stored, whatever a client sends.
function text(value: unknown, max = 64) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[@/\\\p{Cc}]/u.test(value)) throw invalid();
  return value;
}
function time(value: unknown) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) || Number.isNaN(Date.parse(value))) throw invalid();
  return value;
}
function list<T>(value: unknown, max: number, item: (value: unknown) => T) {
  if (!Array.isArray(value) || value.length > max) throw invalid();
  return value.map(entry => item(entry));
}
function limit(value: unknown): Limit {
  const { kind, model, usedPercent, resetsAt } = fields(value, ['kind', 'model', 'usedPercent', 'resetsAt']);
  if (usedPercent !== null && !(typeof usedPercent === 'number' && usedPercent >= 0 && usedPercent <= 100)) throw invalid();
  return { kind: text(kind), ...(model === undefined ? {} : { model: text(model) }), usedPercent, resetsAt: resetsAt === null ? null : time(resetsAt) };
}
function profile(value: unknown): ReportedProfile {
  const data = fields(value, ['provider', 'label', 't3', 'status', 'reason', 'account', 'plan', 'loginExpiresAt', 'held', 'checkedAt', 'limits', 'lastKnown']);
  const provider = providers.find(name => name === data.provider);
  const status = statuses.find(name => name === data.status);
  if (!provider || !status || (data.held !== undefined && data.held !== true) || (status === 'ok') !== (data.limits !== undefined) ||
      (data.account !== undefined && !new RegExp('^' + provider + '-[a-f0-9]{64}$').test(String(data.account)))) throw invalid();
  const optional = <K extends string, T>(key: K, read: (value: unknown) => T) =>
    (data[key] === undefined ? {} : { [key]: read(data[key]) }) as Partial<Record<K, T>>;
  return { provider, status, ...optional('label', text), ...optional('t3', v => list(v, 16, text)), ...optional('reason', v => text(v, 200)),
    ...optional('account', String), ...optional('plan', text), ...optional('loginExpiresAt', time), ...(data.held ? { held: true } : {}),
    ...optional('checkedAt', time), ...optional('limits', v => list(v, 32, limit)),
    ...optional('lastKnown', v => {
      const known = fields(v, ['checkedAt', 'limits']);
      return { checkedAt: time(known.checkedAt), limits: list(known.limits, 32, limit) };
    }) };
}
function parse(value: unknown): MachineReport {
  const { version, runs, profiles } = fields(value, ['version', 'runs', 'profiles']);
  if (typeof version !== 'string' || !/^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(version) ||
      (runs !== null && !(typeof runs === 'number' && Number.isSafeInteger(runs) && runs >= 0 && runs < 10_000))) throw invalid();
  return { version, runs, profiles: list(profiles, 16, profile) };
}

type Stored = Record<string, { sentAt: number; receivedAt: number; report: MachineReport }>;
const storePath = (grantFile: string) => join(dirname(grantFile), 'machine-reports.json');
function stored(grantFile: string): Stored {
  try { return JSON.parse(readFileSync(storePath(grantFile), 'utf8')); }
  catch (error) {
    // Only the latest reports live here, so a damaged file heals within minutes.
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
}
// Machine names come from the grant, so a machine cannot report as another.
function machineNames(grantFile: string) {
  let grants;
  try { grants = readGrants(grantFile); } catch { return new Map<string, string>(); }
  return new Map(Object.entries(grants).filter(([, grant]) => grant?.access === 'machine-report')
    .map(([key, { name }]) => [key, typeof name === 'string' && /^[\p{L}\p{N} _.()-]{1,48}$/u.test(name) ? name : 'Unnamed machine']));
}

// The installation on a machine-report grant links the machine's reports to
// its dispatcher, whose dispatch grant names the same installation.
// @ref LLP 0023#the-dispatcher
function installations(grantFile: string) {
  let grants;
  try { grants = readGrants(grantFile); } catch { return new Map<string, string>(); }
  return new Map(Object.entries(grants).flatMap(([key, grant]) => {
    const installation = grant?.access === 'machine-report' ? grantInstallation(grant) : undefined;
    return installation ? [[key, installation] as const] : [];
  }));
}

export function acceptReport(grantFile: string, { keyId, sentAt, report }: { keyId: string; sentAt: number; report: unknown }, now: number) {
  if (Math.abs(now - sentAt) > clockSkew) throw new ReportError(409, 'Machine clock differs from the canvas host');
  const names = machineNames(grantFile);
  const all = stored(grantFile);
  // A repeated or delayed copy must not make a machine look online.
  if (all[keyId] && sentAt <= all[keyId].sentAt) throw new ReportError(409, 'Older machine report');
  const next = Object.fromEntries(Object.entries({ ...all, [keyId]: { sentAt, receivedAt: now, report: parse(report) } })
    .filter(([key]) => names.has(key)));
  const file = storePath(grantFile);
  writeFileSync(file + '.tmp', JSON.stringify(next), { mode: 0o600 });
  renameSync(file + '.tmp', file);
}

export type AccountMachine = { name: string; online: boolean; status: string; reason?: string; loginExpiresAt?: string; t3: string[] };
export type AccountRow = { id: string; provider: string; name: string | null; plan: string | null; status: string; reason?: string;
  checkedAt?: string; limits?: Limit[]; lastKnown?: { checkedAt: string; limits: Limit[] }; readOn?: string; held?: boolean; machines: AccountMachine[] };
export type MachineRow = { id: string; name: string; installation?: string; lastSeen: number | null; online: boolean; version: string | null; runs: number | null;
  logins: { provider: string; name: string | null; status: string; reason?: string }[] };
export type AccountAdvice = { provider: string; name: string | null; reason: string; notes: string[]; machines: string[]; checkedAt?: string };
export type MachinesView = { now: number; newest: string | null; machines: MachineRow[]; accounts: AccountRow[]; suggestions: AccountAdvice[] };

const notRecent = 'Not read recently';
const defaults = ['codex', 'claudeAgent'];
const t3Name = (names: string[] = []) => names.find(name => !defaults.includes(name)) ?? null;
const rank = (version: string) => version.split('.').reduce((sum, part) => sum * 10_000 + Number(part), 0);

// Numbers count as current only while recent and inside the same window.
function aged(item: ReportedProfile, now: number): ReportedProfile {
  if (!item.limits || !item.checkedAt) return item;
  const { limits, checkedAt, ...rest } = item;
  if (now - Date.parse(checkedAt) > currentFor) return { ...rest, status: 'unknown', reason: notRecent, lastKnown: { checkedAt, limits } };
  return { ...item, limits: limits.map(entry => entry.resetsAt && Date.parse(entry.resetsAt) <= now ? { ...entry, usedPercent: null } : entry) };
}

export function machinesView(grantFile: string | undefined, now: number): MachinesView {
  if (!grantFile) return { now, newest: null, machines: [], accounts: [], suggestions: [] };
  const all = stored(grantFile);
  const sources = [...machineNames(grantFile)].map(([id, name]) => ({ id, name, last: all[id] }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const online = (last?: Stored[string]) => !!last && now - last.receivedAt <= onlineFor;
  const linked = installations(grantFile);
  const machines = sources.map(({ id, name, last }): MachineRow => ({
    id, name, ...(linked.has(id) && { installation: linked.get(id) }), lastSeen: last?.receivedAt ?? null, online: online(last), version: last?.report.version ?? null,
    runs: online(last) ? last.report.runs : null,
    logins: (last?.report.profiles ?? []).map(({ provider, label, t3, status, reason }) =>
      ({ provider, name: label ?? t3Name(t3), status, ...(reason ? { reason } : {}) })),
  }));

  // One row per login. Two profiles of one account on a machine are one entry.
  const where = (matches: (item: ReportedProfile, id: string) => boolean) => sources.flatMap(({ id, name, last }): AccountMachine[] => {
    const items = (last?.report.profiles ?? []).filter(item => matches(item, id));
    const best = items.find(item => item.status === 'ok') ?? items.find(item => item.lastKnown) ?? items[0];
    return best ? [{ name, online: online(last), status: best.status, ...(best.reason ? { reason: best.reason } : {}),
      ...(best.loginExpiresAt ? { loginExpiresAt: best.loginExpiresAt } : {}), t3: [...new Set(items.flatMap(item => item.t3 ?? []))] }] : [];
  });
  const view = combine(sources.filter(source => source.last).map(({ id, last }) => ({ machine: id, status: 'ok',
    profiles: last.report.profiles.map(item => ({ directory: '', ...aged(item, now) })) as never })));
  const names = new Map(sources.map(({ id, name }) => [id, name]));
  const known = view.accounts.map(({ provider, account, label, plan, status, reason, checkedAt, limits, lastKnown, readOn, held, machines: checked }): AccountRow => {
    const machines = where(item => item.account === account);
    return { id: account, provider, name: label ?? t3Name(machines.flatMap(item => item.t3)), plan: plan ?? null, status,
      ...(reason ? { reason } : {}), ...(limits ? { limits, checkedAt } : {}), ...(lastKnown ? { lastKnown } : {}),
      ...(readOn ? { readOn: names.get(readOn) } : {}), ...(held ? { held } : {}),
      machines: machines.map(machine => {
        // The combined view can doubt one machine's login. An old reading alone does not.
        const doubt = checked.find(item => names.get(item.machine) === machine.name && item.reason && item.reason !== notRecent);
        return machine.status === 'ok' && doubt?.reason ? { ...machine, reason: doubt.reason } : machine;
      }) };
  });
  // Antigravity never names its account, so its readings stay with their machine.
  const unnamed = sources.flatMap(({ id, name, last }) => (last?.report.profiles ?? []).flatMap((item, index): AccountRow[] => {
    if (item.account || (!item.limits && !item.lastKnown)) return [];
    const { provider, status, reason, checkedAt, limits, lastKnown } = aged(item, now);
    return [{ id: id + index, provider, name: null, plan: null, status, ...(reason ? { reason } : {}), ...(limits ? { limits, checkedAt } : {}),
      ...(lastKnown ? { lastKnown } : {}), readOn: name, machines: where((other, key) => key === id && other === item) }];
  }));
  const order = (row: AccountRow) => providers.findIndex(name => name === row.provider);
  const accounts = [...known, ...unnamed].sort((a, b) => order(a) - order(b) || (a.name ?? '').localeCompare(b.name ?? ''));

  const suggestions = ['claude', 'codex'].map((provider): AccountAdvice => {
    const rows = known.filter(row => row.provider === provider);
    const usable = (row: AccountRow) => row.machines.filter(machine => machine.online && machine.status === 'ok' && !machine.reason);
    const advice = suggest(rows.map(row => ({ ...row, account: row.id, label: row.name ?? 'Unlabelled', directory: '', sources: [],
      ...(usable(row).length ? {} : { status: 'unknown' }) })), provider, undefined, now);
    const row = rows.find(item => item.id === advice.account);
    return { provider, name: row ? row.name ?? 'Unlabelled' : null, machines: row ? usable(row).map(machine => machine.name) : [],
      reason: rows.length ? advice.reason : 'No account reported yet', ...(row?.checkedAt ? { checkedAt: row.checkedAt } : {}),
      notes: advice.notes.map(note => note.replace(/\. Pass --model.*$/, '')) };
  });
  const versions = machines.flatMap(machine => machine.version ?? []).sort((a, b) => rank(b) - rank(a));
  return { now, newest: versions[0] ?? null, machines, accounts, suggestions };
}
