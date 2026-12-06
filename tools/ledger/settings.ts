import { mkdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isMachineKind, type MachineKind } from '../machine-kind.js';
import { fail, Failure } from './failure.js';
import { exists, writeAtomic } from './files.js';
import { withLock } from './lock.js';
import { ledgerPaths } from './paths.js';
import { runConsole } from './run-io.js';

export const STORAGES = ['file', 'sqlite', 'git'] as const;
export type Storage = (typeof STORAGES)[number];

export const settingsFile = (home: string): string => path.join(home, '.claude', 'ledger-settings.json');

/** The settings file as a person reads it, with HOME as ~. */
export const shownSettingsFile = (home: string): string => ledgerPaths(home).tilde(settingsFile(home));

const isStorage = (value: unknown): value is Storage => STORAGES.some((storage) => storage === value);

const ALLOWED = STORAGES.map((value) => JSON.stringify(value)).join(' or ');

/** The object in the settings file; undefined without the file. `fix` is what to do about a file that is no JSON. */
function readSettings(home: string, fix: string): Record<string, unknown> | undefined {
  const shown = shownSettingsFile(home);
  let text: string;
  try {
    text = readFileSync(settingsFile(home), 'utf8');
  } catch (error) {
    // ENOTDIR: ~/.claude is not a folder, so no settings file can be there either.
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return undefined;
    return fail(`Could not read ${shown}: ${(error as Error).message}`);
  }
  let settings: unknown;
  try {
    settings = JSON.parse(text);
  } catch {
    return fail(`${shown} is not valid JSON. ${fix}`);
  }
  if (typeof settings !== 'object' || settings === null || Array.isArray(settings)) return fail(`${shown} must hold one JSON object, such as {"storage": "file"}.`);
  return settings as Record<string, unknown>;
}

/** Where the ledgers are kept: "storage" in ~/.claude/ledger-settings.json, and files without the file or the key. */
export function readStorage(home: string): Storage {
  const storage = readSettings(home, `Fix it and use ${ALLOWED} for "storage", or delete it to keep the ledgers in files.`)?.storage;
  if (storage === undefined || isStorage(storage)) return storage ?? 'file';
  return fail(`Unknown storage ${JSON.stringify(storage)} in ${shownSettingsFile(home)}. Use ${ALLOWED}.`);
}

const RUNTIME_MODES = ['approval-required', 'auto-accept-edits', 'auto', 'full-access'] as const;
export type RuntimeMode = (typeof RUNTIME_MODES)[number];
/** A host in dispatch.hosts: `runtimeMode` lets dispatch start tasks there; `capacity` sets how many threads it runs at full load. */
export type DispatchHost = { runtimeMode?: RuntimeMode; capacity?: number };
export type DispatchSettings = {
  auto: boolean;
  model: string;
  provider: string;
  hosts: Record<string, DispatchHost>;
  /** Repo keys in lowercase whose tasks count as heavy. */
  heavyRepos: string[];
  /** The memory in GB a machine needs for a heavy task. */
  heavyMinMemoryGb: number;
};

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

export function readDispatchSettings(home: string): DispatchSettings {
  const { dispatch = {} } = readSettings(home, 'Fix it, or delete it to use the default settings.') ?? {};
  const invalid = (key: string, allowed: string): never => fail(`"${key}" in ${shownSettingsFile(home)} must be ${allowed}.`);
  if (!isObject(dispatch)) return invalid('dispatch', 'a JSON object');
  const { auto = false, model = 'claude-opus-5-5', provider = 'claudeAgent', hosts = {}, heavyRepos = [], heavyMinMemoryGb = 32 } = dispatch;
  if (typeof auto !== 'boolean') return invalid('dispatch.auto', 'true or false');
  if (typeof model !== 'string' || !model.trim()) return invalid('dispatch.model', 'a nonempty string');
  if (typeof provider !== 'string' || !provider.trim()) return invalid('dispatch.provider', 'a nonempty string');
  if (!isObject(hosts)) return invalid('dispatch.hosts', 'a JSON object keyed by host label');
  if (!Array.isArray(heavyRepos) || !heavyRepos.every((key: unknown): key is string => typeof key === 'string' && key.trim() !== '')) {
    return invalid('dispatch.heavyRepos', 'an array of repo keys, such as ["github.com/me/app"]');
  }
  if (typeof heavyMinMemoryGb !== 'number' || !Number.isFinite(heavyMinMemoryGb) || heavyMinMemoryGb <= 0) return invalid('dispatch.heavyMinMemoryGb', 'a number of GB above 0, such as 32');
  const entries = Object.entries(hosts).map(([host, config]) => {
    const key = `dispatch.hosts.${host}`;
    if (!isHostLabel(host)) return invalid(key, SET_HOST);
    if (!isObject(config) || (config.runtimeMode === undefined && config.capacity === undefined)) return invalid(key, 'a JSON object with a runtimeMode, a capacity, or both');
    const runtimeMode = RUNTIME_MODES.find(mode => mode === config.runtimeMode);
    if (config.runtimeMode !== undefined && runtimeMode === undefined) return invalid(`${key}.runtimeMode`, RUNTIME_MODES.map(mode => JSON.stringify(mode)).join(' or '));
    const { capacity } = config;
    if (capacity !== undefined && !(typeof capacity === 'number' && Number.isInteger(capacity) && capacity > 0)) return invalid(`${key}.capacity`, 'a whole number of threads above 0, such as 4');
    return [host, { ...(runtimeMode === undefined ? {} : { runtimeMode }), ...(capacity === undefined ? {} : { capacity }) }] as const;
  });
  return { auto, model, provider, hosts: Object.fromEntries(entries), heavyRepos: heavyRepos.map((key) => key.toLowerCase()), heavyMinMemoryGb };
}

/** How long a claim lasts with no activity: "claimExpiryMinutes" in ~/.claude/ledger-settings.json, two hours without it. */
export function readClaimExpiryMinutes(home: string): number {
  const settings = readSettings(home, 'Fix it, or delete it to use the default settings.') ?? {};
  if (!('claimExpiryMinutes' in settings)) return 120;
  const minutes = settings.claimExpiryMinutes;
  if (typeof minutes === 'number' && Number.isInteger(minutes) && minutes > 0) return minutes;
  return fail(`"claimExpiryMinutes" in ${shownSettingsFile(home)} must be a whole number of minutes above 0, such as 120, not ${JSON.stringify(minutes)}.`);
}

/** How many child tasks of a parent `ledger tree run` lets run at once: "fleetParallel" in ~/.claude/ledger-settings.json, a whole number of 1 or more; 2 without it or for any other value. */
export function readFleetParallel(home: string): number {
  const { fleetParallel } = readSettings(home, 'Fix it, or delete it to use the default settings.') ?? {};
  return typeof fleetParallel === 'number' && Number.isInteger(fleetParallel) && fleetParallel >= 1 ? fleetParallel : 2;
}

/** Where `ledger go` clones a repo this machine has no checkout of: "reposFolder" in ~/.claude/ledger-settings.json, ~/repos without it. A leading ~ is `home`. */
export function readReposFolder(home: string): string {
  const { reposFolder = '~/repos' } = readSettings(home, 'Fix it, or delete it to use the default settings.') ?? {};
  const folder = typeof reposFolder === 'string' ? reposFolder.replace(/^~(?=\/|$)/, () => home) : '';
  if (path.isAbsolute(folder)) return path.normalize(folder);
  return fail(`"reposFolder" in ${shownSettingsFile(home)} must be an absolute path or one under ~, such as "~/repos", not ${JSON.stringify(reposFolder)}.`);
}

/**
 * A host label, the name of a machine that an active record names, as a pattern that is both a JavaScript regular
 * expression and a POSIX extended one: the allowlist and the pre-push hook take the host folder of a copy from before
 * active records by it.
 */
export const HOST_LABEL = '[a-z0-9-]+';

export const isHostLabel = (text: string): boolean => new RegExp(`^${HOST_LABEL}$`).test(text);

/** A host name as a host label: up to its first dot, in lowercase, with each character outside a-z, 0-9 and - as -, and no - at either end. */
export const hostLabel = (raw: string): string =>
  raw
    .split('.')[0]
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/^-+|-+$/g, '');

const SET_HOST = 'lowercase letters, digits and hyphens, such as "work-laptop"';

/**
 * The name of this machine, which each active record it starts names: "host" in ~/.claude/ledger-settings.json, else
 * the label of its host name. A "host" that is no label fails, and so does a host name that gives an empty label.
 */
export function readHost(home: string): string {
  const { host } = readSettings(home, 'Fix it, or delete it to use the default settings.') ?? {};
  const shown = shownSettingsFile(home);
  if (host === undefined) {
    const label = hostLabel(os.hostname());
    return label !== '' ? label : fail(`The host name ${JSON.stringify(os.hostname())} gives no host label for this machine. Set "host" in ${shown} to ${SET_HOST}.`);
  }
  if (typeof host === 'string' && isHostLabel(host)) return host;
  return fail(`"host" in ${shown} is ${JSON.stringify(host)}. Set "host" there to ${SET_HOST}.`);
}

/** What this Mac is for: "machineKind" in ~/.claude/ledger-settings.json; undefined without it or for a value of no known kind. */
export function readMachineKind(home: string): MachineKind | undefined {
  const { machineKind } = readSettings(home, 'Fix it, or delete it to use the default settings.') ?? {};
  return isMachineKind(machineKind) ? machineKind : undefined;
}

/** Why readHost fails; undefined when it gives a host label. */
export function hostProblem(home: string): string | undefined {
  try {
    readHost(home);
    return undefined;
  } catch (error) {
    if (error instanceof Failure) return error.message;
    throw error;
  }
}

/** readHost, or undefined where it fails: then no active record counts as this machine's by its host. */
export const validHost = (home: string): string | undefined => (hostProblem(home) === undefined ? readHost(home) : undefined);

/**
 * Every host label this machine stamped on an active record, as a JSON array. It stays on this machine, outside the
 * store, so that after "host" changes the records of its earlier label are still its own.
 */
export const ownHostsFile = (home: string): string => path.join(home, '.claude', 'ledger-hosts.json');

function stampedHosts(home: string): string[] {
  try {
    const hosts: unknown = JSON.parse(readFileSync(ownHostsFile(home), 'utf8'));
    return Array.isArray(hosts) ? hosts.filter((host): host is string => typeof host === 'string' && isHostLabel(host)) : [];
  } catch {
    // A list that is missing or broken costs only the earlier labels: their records count as another machine's.
    return [];
  }
}

/** This machine's host labels: validHost, and each label in the hosts file; none where neither gives one. */
export function ownHosts(home: string): ReadonlySet<string> {
  const host = validHost(home);
  return new Set([...stampedHosts(home), ...(host === undefined ? [] : [host])]);
}

/** Adds `host`, a label just stamped on an active record, to the hosts file, unless it is there. */
export function noteOwnHost(home: string, host: string): void {
  if (stampedHosts(home).includes(host)) return;
  const file = ownHostsFile(home);
  try {
    // Read again under the lock, so a label another command adds meanwhile is kept.
    withLock(file, () => {
      const hosts = stampedHosts(home);
      if (!hosts.includes(host)) writeAtomic(file, `${JSON.stringify([...hosts, host])}\n`);
    });
  } catch (error) {
    // The record is written; only a later change of "host" would miss this label.
    runConsole().error(`warning: could not add the host ${host} to ${ledgerPaths(home).tilde(ownHostsFile(home))}: ${(error as Error).message}`);
  }
}

/** Sets "storage" in the settings file and keeps every other key. Call readStorage first: it refuses a broken file. */
export function writeStorage(home: string, storage: Storage): void {
  const file = settingsFile(home);
  const settings: object = exists(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  writeAtomic(file, `${JSON.stringify({ ...settings, storage }, null, 2)}\n`);
}

/** A parenthesis would end or unbalance the Markdown link a task name is written as. */
const isLinkBase = (text: string): boolean => {
  if (!/^https?:\/\/[^\s?#()]+$/i.test(text)) return false;
  try {
    return new URL(text).hostname !== '';
  } catch {
    return false;
  }
};

/**
 * The address `ledger serve` is reached at, which task names link to: "linkBase" in ~/.claude/ledger-settings.json, an
 * absolute http or https URL with no query, hash or parenthesis, without one trailing slash; undefined without it.
 */
export function readLinkBase(home: string): string | undefined {
  const settings = readSettings(home, 'Fix it, or delete it to use the default settings.') ?? {};
  if (!('linkBase' in settings)) return undefined;
  const { linkBase } = settings;
  if (typeof linkBase === 'string' && isLinkBase(linkBase)) return linkBase.replace(/\/$/, '');
  return fail(`"linkBase" in ${shownSettingsFile(home)} must be an absolute http or https address with no query, hash or parenthesis, such as "http://localhost:7420", not ${JSON.stringify(linkBase)}.`);
}

/** readLinkBase, but undefined where it fails: a broken setting costs a reader only its links. */
export function readLinkBaseOrNone(home: string): string | undefined {
  try {
    return readLinkBase(home);
  } catch (error) {
    if (error instanceof Failure) return undefined;
    throw error;
  }
}

/** Sets "linkBase" in the settings file to `linkBase` unless it holds one; true when it wrote. Reads under the lock, so that a value another command writes meanwhile stays. */
export function setLinkBaseIfUnset(home: string, linkBase: string): boolean {
  const file = settingsFile(home);
  mkdirSync(path.dirname(file), { recursive: true });
  return withLock(file, () => {
    const settings = readSettings(home, 'Fix it, or delete it to use the default settings.') ?? {};
    if ('linkBase' in settings) return false;
    writeAtomic(file, `${JSON.stringify({ ...settings, linkBase }, null, 2)}\n`);
    return true;
  });
}
