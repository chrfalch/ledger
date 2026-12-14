// @ref LLP 0001#4-storage — D63: each machine keeps a record of itself in the store, one file a host.
import path from 'node:path';
import { isMachineKind, type MachineKind } from '../machine-kind.js';
import { byCodeUnit } from './store.js';
import { fail } from './failure.js';
import { isVersion, sortedVersions } from './requires.js';
import { holdsSecret } from './secret-scan.js';
import { isDnsName, isHostLabel, isShortName, type DispatchHost } from './settings.js';
import { plural } from './views.js';

/** What a machine says of itself in the store (D63), so that every machine sees what each is doing and where. */
export type HostRecord = {
  host: string;
  /** What a view of the machines calls the machine in place of its host label, such as "MiniM4": "shortName" in its ledger-settings.json. */
  shortName?: string;
  /** What the machine is for: "machineKind" in its ledger-settings.json. */
  kind?: MachineKind;
  /** The T3 environment of the machine, which a link to one of its threads needs. */
  environment?: string;
  /** Why the record has no `environment`; never beside one. Records from before it have neither. */
  environmentMissing?: EnvironmentMissing;
  /** The free space of the disk that holds ~/.claude, in whole GB. */
  freeGb?: number;
  /** The machine's own low-disk warning level in GB, so another machine can tell whether this one is low on space. */
  diskWarnGb?: number;
  /** The CPU model, such as "Apple M4 Pro". */
  chip?: string;
  /** The performance cores of a Mac, or all its physical cores on one without core kinds; elsewhere, the logical CPUs. */
  perfCores?: number;
  /** The memory in whole GB of 2^30 bytes, as a Mac is sold with. */
  memoryGb?: number;
  /** The version of each Xcode in /Applications, oldest first; empty on a machine with none. Absent when unknown (D86). */
  xcode?: string[];
  /** The slug of each active task of the machine that a session holds a live claim on. */
  claims: string[];
  /** The main checkout of each repo the machine works in, by repo key. */
  repos: Record<string, string>;
  /** The absolute folder `ledger go` clones a repo into on the machine, so that another machine can tell T3 where to clone one there. */
  reposFolder?: string;
  /** The https address other machines reach `ledger serve` of this one at, through Tailscale Serve; ledger serve install --tailscale sets it. */
  serveHub?: string;
  /** The short commit of the ledger checkout the machine runs, so that a view of the machines shows which ones a deploy has not reached. */
  ledgerCommit?: string;
  /** Set while `ledger serve` takes mailbox requests (LLP 0004 "No mailbox"): the ledger commit that serves them, and since when. */
  mailbox?: Mailbox;
  writtenAt: string;
};

export type Mailbox = { commit: string; since: string };

/** Whether the machine of `record` takes mailbox requests (LLP 0004 "No mailbox"): its ledger serve set the field. */
export const hasMailbox = (record: Pick<HostRecord, 'mailbox'> | undefined): boolean => record?.mailbox !== undefined;

/** Why no T3 environment is known: `no-t3` when there is no environment-id file, `unreadable` when it cannot be read or holds no single word. */
export type EnvironmentMissing = 'no-t3' | 'unreadable';

const ENVIRONMENT_MISSING: Record<EnvironmentMissing, true> = { 'no-t3': true, unreadable: true };

const isEnvironmentMissing = (value: unknown): value is EnvironmentMissing => typeof value === 'string' && Object.hasOwn(ENVIRONMENT_MISSING, value);

/** `host`, which names the place of its record; fails for one that is no host label, as that could name a place outside them. */
export const checkedHost = (host: string): string =>
  isHostLabel(host) ? host : fail(`"${host}" is no host label, so it names no host record. A host label is lowercase letters, digits and hyphens.`);

/** `record` with its keys in one order, its claims and repos sorted, and no key for what it lacks, so two equal records are equal JSON. */
function normalized({ host, shortName, kind, environment, environmentMissing, freeGb, diskWarnGb, chip, perfCores, memoryGb, xcode, claims, repos, reposFolder, serveHub, ledgerCommit, mailbox, writtenAt }: HostRecord): HostRecord {
  return {
    host,
    ...(shortName === undefined ? {} : { shortName }),
    ...(kind === undefined ? {} : { kind }),
    ...(environment === undefined ? {} : { environment }),
    ...(environmentMissing === undefined ? {} : { environmentMissing }),
    ...(freeGb === undefined ? {} : { freeGb }),
    ...(diskWarnGb === undefined ? {} : { diskWarnGb }),
    ...(chip === undefined ? {} : { chip }),
    ...(perfCores === undefined ? {} : { perfCores }),
    ...(memoryGb === undefined ? {} : { memoryGb }),
    ...(xcode === undefined ? {} : { xcode: sortedVersions(xcode) }),
    claims: [...claims].sort(byCodeUnit),
    repos: Object.fromEntries(Object.entries(repos).sort(([a], [b]) => byCodeUnit(a, b))),
    ...(reposFolder === undefined ? {} : { reposFolder }),
    ...(serveHub === undefined ? {} : { serveHub }),
    ...(ledgerCommit === undefined ? {} : { ledgerCommit }),
    ...(mailbox === undefined ? {} : { mailbox: { commit: mailbox.commit, since: mailbox.since } }),
    writtenAt,
  };
}

export const hostRecordJson = (record: HostRecord): string => `${JSON.stringify(normalized(record), null, 2)}\n`;

/**
 * The checkout `record` names for the repo whose keys are `keys`, its current key first: by each key as it is, else, for
 * a key that is no path, in any case. Two paths that differ only by case are two folders. The pick and the start both
 * take it, so that they name one checkout.
 */
export function checkoutNamedBy({ repos }: Pick<HostRecord, 'repos'>, keys: readonly string[]): string | undefined {
  // Own entries only: a legacy key such as constructor must not read what every object inherits.
  const byKey = (key: string): string | undefined =>
    Object.hasOwn(repos, key) ? repos[key] : path.isAbsolute(key) ? undefined : Object.entries(repos).find(([recorded]) => recorded.toLowerCase() === key.toLowerCase())?.[1];
  return keys.map(byKey).find((checkout) => checkout !== undefined);
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isWord = (value: unknown): value is string => typeof value === 'string' && /^\S+$/.test(value);
const isTime = (value: unknown): value is string => typeof value === 'string' && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value;
const isPaths = (value: unknown): value is Record<string, string> =>
  isObject(value) && Object.entries(value).every(([key, main]) => key !== '' && typeof main === 'string' && path.isAbsolute(main));
const positiveInteger = (value: unknown): number | undefined => (typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined);
const nonemptyText = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() !== '' ? value : undefined);
const versions = (value: unknown): string[] | undefined =>
  Array.isArray(value) && value.every((each) => typeof each === 'string' && isVersion(each)) ? value : undefined;

/** `value` when it is a git commit of 7 to 40 hex digits, as git rev-parse --short gives one. */
export const hexCommit = (value: unknown): string | undefined => (typeof value === 'string' && /^[0-9a-f]{7,40}$/i.test(value) ? value : undefined);

/** https://<DNS name>, with the https port of Tailscale Serve where it is not 443, so that each address has one spelling. */
function hubAddress(value: unknown): string | undefined {
  const match = typeof value === 'string' ? /^https:\/\/([^:]*)(?::([1-9]\d{0,4}))?$/.exec(value) : null;
  if (match === null || !isDnsName(match[1]) || match[2] === '443' || Number(match[2] ?? 0) > 65_535) return undefined;
  return match[0];
}

/** `value` when it names a ledger commit and an ISO time, without any other field. */
function mailboxOf(value: unknown): Mailbox | undefined {
  if (!isObject(value)) return undefined;
  const commit = hexCommit(value.commit);
  return commit !== undefined && isTime(value.since) ? { commit, since: value.since } : undefined;
}

const HARDWARE = ['chip', 'perfCores', 'memoryGb'] as const;

/** The record `text` holds; undefined for anything else, which a reader skips. */
export function parseHostRecord(text: string): HostRecord | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isObject(value)) return undefined;
  const { host, shortName, kind, environment, environmentMissing, freeGb, diskWarnGb, chip, perfCores, memoryGb, xcode, claims, repos, reposFolder, serveHub, ledgerCommit, mailbox, writtenAt } = value;
  if (typeof host !== 'string' || !isHostLabel(host) || !isTime(writtenAt) || !isPaths(repos)) return undefined;
  if (kind !== undefined && !isMachineKind(kind)) return undefined;
  if (!Array.isArray(claims) || !claims.every(isWord)) return undefined;
  if (environment !== undefined && !isWord(environment)) return undefined;
  if (environmentMissing !== undefined && (environment !== undefined || !isEnvironmentMissing(environmentMissing))) return undefined;
  if (freeGb !== undefined && !(typeof freeGb === 'number' && Number.isInteger(freeGb) && freeGb >= 0)) return undefined;
  const level = typeof diskWarnGb === 'number' && Number.isFinite(diskWarnGb) && diskWarnGb >= 0 ? diskWarnGb : undefined;
  return normalized({
    host,
    shortName: isShortName(shortName) ? shortName : undefined,
    kind,
    environment,
    environmentMissing,
    freeGb,
    diskWarnGb: level,
    chip: nonemptyText(chip),
    perfCores: positiveInteger(perfCores),
    memoryGb: positiveInteger(memoryGb),
    xcode: versions(xcode),
    claims,
    repos,
    reposFolder: typeof reposFolder === 'string' && path.isAbsolute(reposFolder) ? reposFolder : undefined,
    serveHub: hubAddress(serveHub),
    ledgerCommit: hexCommit(ledgerCommit),
    mailbox: mailboxOf(mailbox),
    writtenAt,
  });
}

/**
 * The text a store keeps for `record`. Fails before the store changes anything for a record in which a push scan of
 * git storage would find a secret, at its path in the clone or in its text, with a message that names none of it, and
 * for one that would not read back, so no store holds either.
 */
export function hostRecordToWrite(record: HostRecord): string {
  const text = hostRecordJson(record);
  if (holdsSecret(`hosts/${record.host}.json`, text)) {
    fail('a host record looks like it holds a secret, such as a token in a repo path or the T3 environment, which git storage would refuse to push');
  }
  const host = checkedHost(record.host);
  const read = parseHostRecord(text);
  const lost =
    read === undefined ||
    [...HARDWARE, 'reposFolder' as const, 'serveHub' as const, 'ledgerCommit' as const, 'shortName' as const].some((key) => read[key] !== record[key]) ||
    JSON.stringify(read.xcode) !== JSON.stringify(record.xcode && sortedVersions(record.xcode)) ||
    (read.mailbox === undefined) !== (record.mailbox === undefined) ||
    read.mailbox?.commit !== record.mailbox?.commit ||
    read.mailbox?.since !== record.mailbox?.since;
  return lost ? fail(`the record of host ${host} would not read back: one of its fields breaks the rules of a host record`) : text;
}

/** A record as `ledger hosts` lists it: with the whole seconds since it was written, and `disabled` when dispatch.hosts disables its host. */
export type ListedHost = HostRecord & { ageSeconds: number; disabled?: true };

export const listedHosts = (records: readonly HostRecord[], now: Date, dispatchHosts: Readonly<Record<string, DispatchHost>>): ListedHost[] =>
  records.map((record) => ({
    ...record,
    ageSeconds: Math.max(0, Math.floor((now.getTime() - Date.parse(record.writtenAt)) / 1000)),
    ...(Object.hasOwn(dispatchHosts, record.host) && dispatchHosts[record.host].disabled === true ? { disabled: true as const } : {}),
  }));

const MISSING = '—';

function ageText(seconds: number): string {
  if (seconds < 60) return 'just now';
  if (seconds < 3_600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3_600)}h ago`;
  return `${Math.floor(seconds / 86_400)}d ago`;
}

const shortId = (id: string): string => (id.length > 4 ? `${id.slice(0, 4)}…` : id);

function environmentText({ environment, environmentMissing }: Pick<HostRecord, 'environment' | 'environmentMissing'>): string {
  if (environment !== undefined) return shortId(environment);
  return environmentMissing === 'unreadable' ? `${MISSING} (id unreadable)` : MISSING;
}

function xcodeText(xcode: readonly string[] | undefined): string {
  if (xcode === undefined) return `Xcode ${MISSING}`;
  return xcode.length === 0 ? 'no Xcode' : `Xcode ${xcode.join(', ')}`;
}

/** One line a record, in aligned columns, with the line of `thisHost` marked; a kind, hardware or Xcode column only once a record has one, and a disabled column only once a host is disabled. */
export function hostsText(hosts: readonly ListedHost[], thisHost: string | undefined): string {
  if (hosts.length === 0) return 'No machine has written a record yet. Each machine writes its own when a session starts.';
  const showKind = hosts.some(({ kind }) => kind !== undefined);
  const showDisabled = hosts.some(({ disabled }) => disabled);
  const showHardware = hosts.some((record) => HARDWARE.some((key) => record[key] !== undefined));
  const showXcode = hosts.some(({ xcode }) => xcode !== undefined);
  const rows = hosts.map(({ host, kind, disabled, chip, perfCores, memoryGb, xcode, environment, environmentMissing, freeGb, claims, repos, ageSeconds }) => [
    host,
    ...(showKind ? [kind ?? MISSING] : []),
    ...(showDisabled ? [disabled ? 'disabled' : ''] : []),
    ...(showHardware ? [chip ?? MISSING, `${perfCores ?? MISSING} perf cores`, `${memoryGb ?? MISSING} GB memory`] : []),
    ...(showXcode ? [xcodeText(xcode)] : []),
    `env ${environmentText({ environment, environmentMissing })}`,
    `${freeGb ?? MISSING} GB free`,
    plural(claims.length, 'claim'),
    plural(Object.keys(repos).length, 'repo'),
    `written ${ageText(ageSeconds)}`,
    host === thisHost ? '(this machine)' : '',
  ]);
  const widths = rows[0].map((_, column) => Math.max(...rows.map((row) => row[column].length)));
  return rows.map((row) => row.map((cell, column) => cell.padEnd(widths[column])).join('  ').trimEnd()).join('\n');
}
