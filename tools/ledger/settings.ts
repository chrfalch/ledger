import { mkdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isMachineKind, type MachineKind } from '../machine-kind.js';
import { defaultModel, registry } from '../models.js';
import { fail, Failure } from './failure.js';
import { exists, writeAtomic } from './files.js';
import { isLabel } from './labels.js';
import { withLock } from './lock.js';
import { ledgerPaths } from './paths.js';
import type { HostRecord } from './hosts.js';
import { runConsole } from './run-io.js';
import type { Fleet, Hosts } from './store.js';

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

export const RUNTIME_MODES = ['approval-required', 'auto-accept-edits', 'auto', 'full-access'] as const;
export type RuntimeMode = (typeof RUNTIME_MODES)[number];
const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
export type Weekday = (typeof WEEKDAYS)[number];
export type AwayWindow = { days: Weekday[]; from: string; to: string };
/**
 * The Claude accounts that dispatch picks among (LLP 0007, "Settings"). `pool` holds T3 instance ids in order of
 * preference; `usageFile` keeps its leading ~, as the fleet settings are shared by machines whose homes differ.
 */
export type DispatchAccounts = {
  pool: string[];
  usageFile: string;
  block5h: number;
  block7d: number;
  soonMinutes: number;
  switchAtClearPoint: boolean;
  /** Instance id → its CLAUDE_CONFIG_DIR, for the statusline fallback writer. */
  configDirs: Record<string, string>;
};
/** The values of the keys of "dispatch.accounts" it leaves out, as of a pool that dispatch.hosts alone sets. */
export const ACCOUNT_DEFAULTS: Readonly<Omit<DispatchAccounts, 'pool' | 'configDirs'>> = { usageFile: '~/.claude/state/account-usage.json', block5h: 95, block7d: 98, soonMinutes: 20, switchAtClearPoint: true };
/** A host's own pool, as instance ids belong to one machine. */
export type HostAccounts = Pick<DispatchAccounts, 'pool'>;
/** A host in dispatch.hosts: `runtimeMode` lets dispatch start tasks there; `capacity` sets how many threads it runs at full load; `away` and `timeZone` set weekly windows when it is unavailable; `disabled` keeps new tasks off it until the operator enables it again; `accounts` replaces the shared pool there. */
export type DispatchHost = { runtimeMode?: RuntimeMode; capacity?: number; away?: AwayWindow[]; timeZone?: string; disabled?: boolean; accounts?: HostAccounts };
export type DispatchSettings = {
  auto: boolean;
  model: string;
  provider: string;
  hosts: Record<string, DispatchHost>;
  /** Repo keys in lowercase whose tasks count as heavy. */
  heavyRepos: string[];
  /** Labels whose tasks count as heavy. */
  heavyLabels: string[];
  /** The memory in GB a machine needs for a heavy task. */
  heavyMinMemoryGb: number;
  /** Absent without "dispatch.accounts". */
  accounts?: DispatchAccounts;
};

/** The keys `ledger fleet set` may name: those of DispatchSettings, and those of a DispatchHost under hosts.<host>. */
export const DISPATCH_KEYS = ['auto', 'model', 'provider', 'hosts', 'heavyRepos', 'heavyLabels', 'heavyMinMemoryGb', 'accounts'] as const satisfies readonly (keyof DispatchSettings)[];
export const DISPATCH_HOST_KEYS = ['runtimeMode', 'capacity', 'away', 'timeZone', 'accounts', 'disabled'] as const satisfies readonly (keyof DispatchHost)[];

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isWeekday = (value: unknown): value is Weekday => WEEKDAYS.some((day) => day === value);
const CLOCK_TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

function isTimeZone(value: unknown): value is string {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

function parseAwayWindows(raw: unknown, key: string, invalid: (key: string, allowed: string) => never): AwayWindow[] {
  if (!Array.isArray(raw) || raw.length === 0) return invalid(key, 'a nonempty array of away windows');
  return raw.map((item, index) => {
    const itemKey = `${key}[${index}]`;
    if (!isObject(item)) return invalid(itemKey, 'a JSON object with days, from and to');
    const { days, from, to } = item;
    if (!Array.isArray(days) || days.length === 0 || !days.every(isWeekday) || new Set(days).size !== days.length) {
      return invalid(`${itemKey}.days`, `a nonempty array of distinct weekdays (${WEEKDAYS.join(', ')})`);
    }
    if (typeof from !== 'string' || !CLOCK_TIME.test(from)) return invalid(`${itemKey}.from`, 'a 24-hour time HH:MM from 00:00 to 23:59');
    if (typeof to !== 'string' || !CLOCK_TIME.test(to)) return invalid(`${itemKey}.to`, 'a 24-hour time HH:MM from 00:00 to 23:59');
    if (from >= to) return invalid(`${itemKey}.to`, `later than from (${from})`);
    return { days: [...days], from, to };
  });
}

type Invalid = (key: string, allowed: string) => never;
type NoSetting = (key: string, known: readonly string[]) => never;

const ACCOUNTS_KEYS = ['pool', 'usageFile', 'block5h', 'block7d', 'soonMinutes', 'switchAtClearPoint', 'configDirs'] as const satisfies readonly (keyof DispatchAccounts)[];
const HOST_ACCOUNTS_KEYS = ['pool'] as const satisfies readonly (keyof HostAccounts)[];

const INSTANCE_ID = /^[a-zA-Z][a-zA-Z0-9_-]*$/;
const INSTANCE_ID_RULE = 'a T3 instance id: a letter, then letters, digits, _ and -, such as "claude-work"';

const isPercentage = (value: unknown): value is number => typeof value === 'number' && value >= 0 && value <= 100;

function checkKnownKeys(object: Record<string, unknown>, key: string, known: readonly string[], noSetting: NoSetting): void {
  const unknown = Object.keys(object).find((name) => !known.includes(name));
  if (unknown !== undefined) noSetting(`${key}.${unknown}`, known);
}

function parsePool(raw: unknown, key: string, invalid: Invalid): string[] {
  if (!Array.isArray(raw)) return invalid(key, 'an array of T3 instance ids, such as ["claude-work", "claude-home"]');
  return raw.map((id: unknown, index) => {
    if (typeof id !== 'string' || !INSTANCE_ID.test(id)) return invalid(`${key}[${index}]`, INSTANCE_ID_RULE);
    if (raw.indexOf(id) !== index) return invalid(`${key}[${index}]`, `an instance id the pool names once, not ${JSON.stringify(id)} again`);
    return id;
  });
}

function parseAccounts(raw: unknown, key: string, invalid: Invalid, noSetting: NoSetting): DispatchAccounts {
  if (!isObject(raw)) return invalid(key, 'a JSON object, such as {"pool": ["claude-work", "claude-home"]}');
  checkKnownKeys(raw, key, ACCOUNTS_KEYS, noSetting);
  const { pool = [], usageFile = ACCOUNT_DEFAULTS.usageFile, block5h = ACCOUNT_DEFAULTS.block5h, block7d = ACCOUNT_DEFAULTS.block7d, soonMinutes = ACCOUNT_DEFAULTS.soonMinutes, switchAtClearPoint = ACCOUNT_DEFAULTS.switchAtClearPoint, configDirs = {} } = raw;
  if (typeof usageFile !== 'string' || !(path.isAbsolute(usageFile) || usageFile.startsWith('~/'))) {
    return invalid(`${key}.usageFile`, 'an absolute path or one under ~, such as "~/.claude/state/account-usage.json"');
  }
  if (!isPercentage(block5h)) return invalid(`${key}.block5h`, 'a percentage from 0 to 100, such as 95');
  if (!isPercentage(block7d)) return invalid(`${key}.block7d`, 'a percentage from 0 to 100, such as 98');
  if (typeof soonMinutes !== 'number' || !Number.isFinite(soonMinutes) || soonMinutes < 0) return invalid(`${key}.soonMinutes`, 'a number of minutes from 0, such as 20');
  if (typeof switchAtClearPoint !== 'boolean') return invalid(`${key}.switchAtClearPoint`, 'true or false');
  if (!isObject(configDirs)) return invalid(`${key}.configDirs`, 'a JSON object from instance id to CLAUDE_CONFIG_DIR, such as {"claude-work": "~/.claude-work"}');
  const dirs = Object.entries(configDirs).map(([id, dir]) => {
    if (!INSTANCE_ID.test(id)) return invalid(`${key}.configDirs.${id}`, `a key that is ${INSTANCE_ID_RULE}`);
    if (typeof dir !== 'string' || !dir.trim()) return invalid(`${key}.configDirs.${id}`, 'a nonempty string, the CLAUDE_CONFIG_DIR of the instance');
    return [id, dir] as const;
  });
  return { pool: parsePool(pool, `${key}.pool`, invalid), usageFile, block5h, block7d, soonMinutes, switchAtClearPoint, configDirs: Object.fromEntries(dirs) };
}

function parseHostAccounts(raw: unknown, key: string, invalid: Invalid, noSetting: NoSetting): HostAccounts {
  if (!isObject(raw)) return invalid(key, 'a JSON object with a pool, such as {"pool": ["claude-work", "claude-home"]}');
  checkKnownKeys(raw, key, HOST_ACCOUNTS_KEYS, noSetting);
  return { pool: parsePool(raw.pool, `${key}.pool`, invalid) };
}

/** Where the dispatch settings come from (D75): the fleet settings in the store, "dispatch" in the local settings file, or neither. */
export type DispatchSource = 'store' | 'local file' | 'defaults';

/** The dispatch settings as written, not yet checked; `where` names their place for a message. */
export type DispatchOrigin = { source: DispatchSource; where: string; dispatch: unknown; writtenAt?: string };

/** The dispatch settings `kept` in the store's `fleet` when it has some, else "dispatch" in the local settings file, else none. */
export function dispatchOrigin(home: string, fleet: Fleet | undefined, kept = fleet?.read()): DispatchOrigin {
  if (fleet !== undefined && kept !== undefined) return { source: 'store', where: fleet.location(), dispatch: kept.dispatch, writtenAt: kept.writtenAt };
  const { dispatch } = readSettings(home, 'Fix it, or delete it to use the default settings.') ?? {};
  const where = shownSettingsFile(home);
  return dispatch === undefined ? { source: 'defaults', where, dispatch: {} } : { source: 'local file', where, dispatch };
}

/** The dispatch settings by `dispatchOrigin`, checked and filled in with defaults. Without `fleet` only the local settings file counts. */
export function readDispatchSettings(home: string, fleet?: Fleet): DispatchSettings {
  const { dispatch, where } = dispatchOrigin(home, fleet);
  return parseDispatchSettings(dispatch, where);
}

/** `dispatch` checked and filled in with defaults; a failure names `where`, the place it was read from. */
export function parseDispatchSettings(dispatch: unknown, where: string): DispatchSettings {
  const invalid = (key: string, allowed: string): never => fail(`"${key}" in ${where} must be ${allowed}.`);
  const noSetting = (key: string, known: readonly string[]): never => fail(`"${key}" in ${where} is no setting. Use ${new Intl.ListFormat('en', { type: 'disjunction' }).format(known)}.`);
  if (!isObject(dispatch)) return invalid('dispatch', 'a JSON object');
  const { auto = false, model = defaultModel(registry(), 'dispatch').id, provider = 'claudeAgent', hosts = {}, heavyRepos = [], heavyLabels = [], heavyMinMemoryGb = 32 } = dispatch;
  if (typeof auto !== 'boolean') return invalid('dispatch.auto', 'true or false');
  if (typeof model !== 'string' || !model.trim()) return invalid('dispatch.model', 'a nonempty string');
  if (typeof provider !== 'string' || !provider.trim()) return invalid('dispatch.provider', 'a nonempty string');
  if (!isObject(hosts)) return invalid('dispatch.hosts', 'a JSON object keyed by host label');
  if (!Array.isArray(heavyRepos) || !heavyRepos.every((key: unknown): key is string => typeof key === 'string' && key.trim() !== '')) {
    return invalid('dispatch.heavyRepos', 'an array of repo keys, such as ["github.com/me/app"]');
  }
  if (!Array.isArray(heavyLabels) || !heavyLabels.every((label: unknown): label is string => typeof label === 'string' && isLabel(label.trim().toLowerCase()))) {
    return invalid('dispatch.heavyLabels', 'an array of labels, such as ["ios"]');
  }
  if (typeof heavyMinMemoryGb !== 'number' || !Number.isFinite(heavyMinMemoryGb) || heavyMinMemoryGb <= 0) return invalid('dispatch.heavyMinMemoryGb', 'a number of GB above 0, such as 32');
  const entries = Object.entries(hosts).map(([host, config]) => {
    const key = `dispatch.hosts.${host}`;
    if (!isHostLabel(host)) return invalid(key, SET_HOST);
    if (!isObject(config) || (config.runtimeMode === undefined && config.capacity === undefined && config.away === undefined && config.disabled === undefined && config.accounts === undefined)) {
      return invalid(key, 'a JSON object with at least one of runtimeMode, capacity, away, disabled or accounts');
    }
    const runtimeMode = RUNTIME_MODES.find(mode => mode === config.runtimeMode);
    if (config.runtimeMode !== undefined && runtimeMode === undefined) return invalid(`${key}.runtimeMode`, RUNTIME_MODES.map(mode => JSON.stringify(mode)).join(' or '));
    const { capacity, timeZone, disabled } = config;
    if (capacity !== undefined && !(typeof capacity === 'number' && Number.isInteger(capacity) && capacity > 0)) return invalid(`${key}.capacity`, 'a whole number of threads above 0, such as 4');
    if (disabled !== undefined && typeof disabled !== 'boolean') return invalid(`${key}.disabled`, 'true or false');
    if (timeZone !== undefined && !isTimeZone(timeZone)) return invalid(`${key}.timeZone`, 'a time zone that Intl accepts, such as "Europe/Oslo"');
    const away = config.away === undefined ? undefined : parseAwayWindows(config.away, `${key}.away`, invalid);
    const hostAccounts = config.accounts === undefined ? undefined : parseHostAccounts(config.accounts, `${key}.accounts`, invalid, noSetting);
    return [
      host,
      {
        ...(runtimeMode === undefined ? {} : { runtimeMode }),
        ...(capacity === undefined ? {} : { capacity }),
        ...(timeZone === undefined ? {} : { timeZone }),
        ...(away === undefined ? {} : { away }),
        ...(disabled === undefined ? {} : { disabled }),
        ...(hostAccounts === undefined ? {} : { accounts: hostAccounts }),
      },
    ] as const;
  });
  const accounts = dispatch.accounts === undefined ? undefined : parseAccounts(dispatch.accounts, 'dispatch.accounts', invalid, noSetting);
  return {
    auto,
    model,
    provider,
    hosts: Object.fromEntries(entries),
    heavyRepos: heavyRepos.map((key) => key.toLowerCase()),
    heavyLabels: heavyLabels.map((label) => label.trim().toLowerCase()),
    heavyMinMemoryGb,
    ...(accounts === undefined ? {} : { accounts }),
  };
}

/** The pool of accounts on `host`: its own pool in dispatch.hosts, else the shared one, else none. */
export const poolFor = ({ hosts, accounts }: DispatchSettings, host: string): string[] =>
  (Object.hasOwn(hosts, host) ? hosts[host].accounts?.pool : undefined) ?? accounts?.pool ?? [];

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

/**
 * Whether this machine writes mailbox records: "mailboxWriters" in ~/.claude/ledger-settings.json, true or false;
 * undefined without it, where the writers wait until every host runs the readers and the guard (LLP 0004, "Rollout").
 */
export function readMailboxWriters(home: string): boolean | undefined {
  const { mailboxWriters } = readSettings(home, 'Fix it, or delete it to use the default settings.') ?? {};
  if (mailboxWriters === undefined || typeof mailboxWriters === 'boolean') return mailboxWriters;
  return fail(`"mailboxWriters" in ${shownSettingsFile(home)} must be true or false, not ${JSON.stringify(mailboxWriters)}.`);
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

const SHORT_NAME_RULE = '1 to 16 letters, digits, dots, hyphens and underscores, starting with a letter or digit, such as "MiniM5-1"';

/** A short name: a leading hyphen would read as an option on the command line that sets it. */
export const isShortName = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,15}$/.test(value);

/** `text` trimmed, when that is a short name; fails for anything else. */
export function checkedShortName(text: string): string {
  const shortName = text.trim();
  return isShortName(shortName) ? shortName : fail(`${JSON.stringify(text)} is no short name. A short name is ${SHORT_NAME_RULE}.`);
}

/**
 * What a view of the machines calls this one in place of its host label: "shortName" in ~/.claude/ledger-settings.json,
 * trimmed; undefined without it or for one that breaks the rules, so a bad value costs only the name.
 */
export function readShortName(home: string): string | undefined {
  const { shortName } = readSettings(home, 'Fix it, or delete it to use the default settings.') ?? {};
  const trimmed = typeof shortName === 'string' ? shortName.trim() : undefined;
  return isShortName(trimmed) ? trimmed : undefined;
}

/** Sets "shortName" in the settings file, or removes it for undefined, and keeps every other key; gives whether the file changed. Reads under the lock, as setLinkBase does. */
export function setShortName(home: string, shortName: string | undefined): boolean {
  const checked = shortName === undefined ? undefined : checkedShortName(shortName);
  const file = settingsFile(home);
  mkdirSync(path.dirname(file), { recursive: true });
  return withLock(file, () => {
    const { shortName: current, ...rest } = readSettings(home, 'Fix it, or delete it to use the default settings.') ?? {};
    if (current === checked) return false;
    writeAtomic(file, `${JSON.stringify(checked === undefined ? rest : { ...rest, shortName: checked }, null, 2)}\n`);
    return true;
  });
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

/** The one host record with a hub address, which task names link to without "linkBase"; undefined with none. Fails for two or more, naming their hosts. */
export function hubHostRecord(home: string, hosts: Pick<Hosts, 'list'>): HostRecord | undefined {
  const hubs = hosts.list().filter(({ serveHub }) => serveHub !== undefined);
  if (hubs.length < 2) return hubs[0];
  const named = new Intl.ListFormat('en', { type: 'conjunction' }).format(hubs.map(({ host }) => host));
  return fail(
    `The host records of ${named} each have a hub address, so which one task names link to is unclear. Run ledger serve uninstall on all but one of them, or set "linkBase" in ${shownSettingsFile(home)}.`,
  );
}

/**
 * Where task names link to: "linkBase", else the hub address of the one host record that has one; undefined with
 * neither. Fails for a broken "linkBase", and for two or more records with a hub address, naming their hosts.
 */
export const resolveLinkBase = (home: string, hosts: Pick<Hosts, 'list'>): string | undefined => readLinkBase(home) ?? hubHostRecord(home, hosts)?.serveHub;

/** resolveLinkBase, but undefined where it fails: a broken setting costs a reader only its links. */
export function readLinkBaseOrNone(home: string, hosts: Pick<Hosts, 'list'>): string | undefined {
  try {
    return resolveLinkBase(home, hosts);
  } catch (error) {
    if (error instanceof Failure) return undefined;
    throw error;
  }
}

/** What setLinkBase wrote: undefined for nothing, else the value it replaced, if any. */
export type LinkBaseChange = { from?: string } | undefined;

/**
 * Sets "linkBase" in the settings file to `linkBase` where it holds none, or where `replaces` holds for the one it
 * holds and that differs. Reads under the lock, so that a value another command writes meanwhile stays.
 */
export function setLinkBase(home: string, linkBase: string, replaces: (current: unknown) => boolean = () => false): LinkBaseChange {
  const file = settingsFile(home);
  mkdirSync(path.dirname(file), { recursive: true });
  return withLock(file, () => {
    const settings = readSettings(home, 'Fix it, or delete it to use the default settings.') ?? {};
    const current = settings.linkBase;
    if ('linkBase' in settings && (current === linkBase || !replaces(current))) return undefined;
    writeAtomic(file, `${JSON.stringify({ ...settings, linkBase }, null, 2)}\n`);
    return typeof current === 'string' ? { from: current } : {};
  });
}

/**
 * The Mac the other devices reach `ledger serve` on through Tailscale Serve: its MagicDNS name, the tailnet logins it
 * serves, and the https port of Tailscale Serve, absent for HTTPS_PORT.
 */
export type ServeHub = { name: string; logins: string[]; httpsPort?: number };

export const HTTPS_PORT = 443;

const isPort = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65_535;

/** The host a browser names for the hub: its name, with the https port unless that is HTTPS_PORT. */
export const hubHost = ({ name, httpsPort = HTTPS_PORT }: ServeHub): string => (httpsPort === HTTPS_PORT ? name : `${name}:${httpsPort}`);

/** The one login Tailscale gives every tagged device, so it names no person. */
export const TAGGED_DEVICES = 'tagged-devices';

const DNS_LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';

/** A DNS name in lowercase, with no scheme, port, path or trailing dot. */
export const isDnsName = (text: string): boolean => text.length <= 253 && new RegExp(`^${DNS_LABEL}(?:\\.${DNS_LABEL})*$`).test(text);

const SERVE_FIX = 'Fix it, or delete it to use the default settings.';

function serveSettings(home: string): Record<string, unknown> {
  const { serve = {} } = readSettings(home, SERVE_FIX) ?? {};
  return isObject(serve) ? serve : fail(`"serve" in ${shownSettingsFile(home)} must be a JSON object.`);
}

/** "serve.hub" in ~/.claude/ledger-settings.json, which ledger serve install --tailscale sets; undefined without it. */
export function readServeHub(home: string): ServeHub | undefined {
  const { hub } = serveSettings(home);
  if (hub === undefined) return undefined;
  const invalid = (key: string, allowed: string): never => fail(`"${key}" in ${shownSettingsFile(home)} must be ${allowed}.`);
  if (!isObject(hub)) return invalid('serve.hub', 'a JSON object with a name and logins, such as {"name": "mini.tail1234.ts.net", "logins": ["me@example.com"]}');
  const { name, logins, httpsPort = HTTPS_PORT } = hub;
  if (typeof name !== 'string' || !isDnsName(name)) {
    return invalid('serve.hub.name', `the DNS name of this Mac in lowercase, with no scheme, port or path, such as "mini.tail1234.ts.net", not ${JSON.stringify(name ?? null)}`);
  }
  const isPersonLogin = (login: unknown): login is string => typeof login === 'string' && login.trim() !== '' && login !== TAGGED_DEVICES;
  if (!Array.isArray(logins) || logins.length === 0 || !logins.every(isPersonLogin)) {
    return invalid('serve.hub.logins', `a nonempty array of the tailnet logins of people, such as ["me@example.com"]; not "${TAGGED_DEVICES}", which Tailscale gives every tagged device`);
  }
  if (!isPort(httpsPort)) return invalid('serve.hub.httpsPort', `the https port of Tailscale Serve, a whole number from 1 to 65535 such as 8443, not ${JSON.stringify(httpsPort)}`);
  return withHttpsPort({ name, logins }, httpsPort);
}

/** The hub, with `httpsPort` only where it is not HTTPS_PORT, so that the settings of a hub on 443 stay as they were before the option. */
const withHttpsPort = ({ name, logins }: ServeHub, httpsPort: number | undefined): ServeHub =>
  httpsPort === undefined || httpsPort === HTTPS_PORT ? { name, logins } : { name, logins, httpsPort };

/**
 * The port that ledger serve on `port` listens on for Tailscale Serve, the hub port: "serve.hubPort", else the port
 * after `port`. Fails for one that is no port, or is `port`.
 */
export function readHubPort(home: string, port: number): number {
  const { hubPort = port + 1 } = serveSettings(home);
  if (typeof hubPort === 'number' && Number.isInteger(hubPort) && hubPort >= 1 && hubPort <= 65_535 && hubPort !== port) return hubPort;
  return fail(
    `The hub port, "serve.hubPort" in ${shownSettingsFile(home)} or else the port after that of the server, must be a whole number from 1 to 65535 other than ${port}, the port of the server, not ${JSON.stringify(hubPort)}.`,
  );
}

/** Rewrites "serve" in the settings file with `change`, keeping every other key; gives whether it changed. Reads under the lock, as setLinkBase does. */
function changeServe(home: string, change: (serve: Record<string, unknown>) => Record<string, unknown>): boolean {
  const file = settingsFile(home);
  mkdirSync(path.dirname(file), { recursive: true });
  return withLock(file, () => {
    const serve = serveSettings(home);
    const next = change(serve);
    if (JSON.stringify(next) === JSON.stringify(serve)) return false;
    writeAtomic(file, `${JSON.stringify({ ...readSettings(home, SERVE_FIX), serve: next }, null, 2)}\n`);
    return true;
  });
}

/** Sets "serve.hub" to `hub`, with the logins a hub of the same name already had; gives whether the settings changed. */
export function setServeHub(home: string, hub: ServeHub): boolean {
  const current = readServeHub(home);
  const logins = current?.name === hub.name ? [...new Set([...current.logins, ...hub.logins])] : hub.logins;
  return changeServe(home, (serve) => ({ ...serve, hub: withHttpsPort({ name: hub.name, logins }, hub.httpsPort) }));
}

/**
 * Notes that ledger serve install --tailscale had Tailscale Serve forward https `httpsPort` to `target`, so that
 * uninstall turns off that forward and no other. The port is written only when it is not HTTPS_PORT, as a note from
 * before the option has none.
 */
export function noteTailscaleServe(home: string, target: string, httpsPort: number): void {
  changeServe(home, ({ tailscaleServePort: _replaced, ...serve }) => ({ ...serve, tailscaleServe: target, ...(httpsPort === HTTPS_PORT ? {} : { tailscaleServePort: httpsPort }) }));
}

/** The https port of the forward ledger serve install --tailscale noted: "serve.tailscaleServePort", else HTTPS_PORT. */
export function tailscaleServeHttpsPort(home: string): number {
  const { tailscaleServePort = HTTPS_PORT } = serveSettings(home);
  if (isPort(tailscaleServePort)) return tailscaleServePort;
  return fail(
    `"serve.tailscaleServePort" in ${shownSettingsFile(home)} must be the https port ledger serve install --tailscale turned on, a whole number from 1 to 65535 such as 8443, not ${JSON.stringify(tailscaleServePort)}.`,
  );
}

/** Where ledger serve install --tailscale had Tailscale Serve forward its https port, until an uninstall turns it off; undefined without it. */
export function tailscaleServeTarget(home: string): string | undefined {
  const { tailscaleServe } = serveSettings(home);
  return typeof tailscaleServe === 'string' ? tailscaleServe : undefined;
}

export const tailscaleServeSetUp = (home: string): boolean => tailscaleServeTarget(home) !== undefined;

/** Forgets that ledger serve install --tailscale set up Tailscale Serve; "serve.hub" stays, as "linkBase" does. */
export function forgetTailscaleServe(home: string): void {
  changeServe(home, ({ tailscaleServe: _reset, tailscaleServePort: _port, ...serve }) => serve);
}
