import type { HostRecord } from '../../tools/ledger/hosts.ts';
import { elapsed } from './live.ts';

/**
 * A machine of the cluster, as its host record says, from `machines` in `hello` and each `snapshot`. The page only
 * shows the kind, so a kind this page does not know yet is kept, not dropped.
 */
export type Machine = Omit<HostRecord, 'kind'> & { kind?: string };

/** A machine rewrites its record whenever a session starts on it, so a day without one means the record is old news. */
const STALE_AFTER_MS = 24 * 3600 * 1000;

type Fields = Record<string, unknown>;

const isText = (value: unknown): value is string => typeof value === 'string';
const isAmount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const optional = (check: (value: unknown) => boolean) => (value: unknown) => value === undefined || check(value);
const isFields = (value: unknown): value is Fields => typeof value === 'object' && value !== null && !Array.isArray(value);

const OPTIONAL: Record<string, (value: unknown) => boolean> = {
  shortName: optional(isText),
  kind: optional(isText),
  environment: optional(isText),
  environmentMissing: optional((value) => value === 'no-t3' || value === 'unreadable'),
  freeGb: optional(isAmount),
  diskWarnGb: optional(isAmount),
  chip: optional(isText),
  perfCores: optional(isAmount),
  memoryGb: optional(isAmount),
  // The page renders it as a link, so it must not trust the server's own https check alone.
  serveHub: optional((value) => isText(value) && value.startsWith('https://')),
  ledgerCommit: optional(isText),
};

function isMachine(value: unknown): value is Machine {
  if (!isFields(value)) return false;
  const { host, writtenAt, claims, repos } = value;
  return (
    isText(host) &&
    host !== '' &&
    isText(writtenAt) &&
    !Number.isNaN(Date.parse(writtenAt)) &&
    Array.isArray(claims) &&
    claims.every(isText) &&
    isFields(repos) &&
    Object.values(repos).every(isText) &&
    Object.entries(OPTIONAL).every(([key, check]) => check(value[key]))
  );
}

/** The machines an event sent, sorted by host; an entry that is no host record is dropped. */
export function parseMachines(value: unknown): Machine[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isMachine).sort((a, b) => a.host.localeCompare(b.host));
}

/**
 * The machines after an event: the ones it sends, or the held ones when it sends none. The held list itself is kept
 * when the machines did not change, as each reconnect's `hello` sends them again.
 */
export function machinesAfter(held: readonly Machine[] | undefined, sent: unknown): readonly Machine[] | undefined {
  if (sent === undefined) return held;
  const machines = parseMachines(sent);
  return held && JSON.stringify(held) === JSON.stringify(machines) ? held : machines;
}

export interface RecordAge {
  /** "4 min ago", "3 h ago", "2 d ago". */
  ago: string;
  stale: boolean;
  /** What the age means for the machine, for a hover. */
  note: string;
}

export function recordAge(writtenAt: string, now: number): RecordAge {
  const ms = now - Date.parse(writtenAt);
  const stale = ms > STALE_AFTER_MS;
  return {
    ago: ms < 60_000 ? 'just now' : `${elapsed(ms)} ago`,
    stale,
    note: stale ? `No session for ${elapsed(ms)}, so the record may be out of date` : 'A session started within the last day',
  };
}

export const lowDisk = ({ freeGb, diskWarnGb }: Machine) => freeGb !== undefined && diskWarnGb !== undefined && freeGb < diskWarnGb;

export interface CommonCommit {
  /** The ledger commit most machines run; undefined when fewer than two machines name one, or no commit leads. */
  commit: string | undefined;
  /** How many machines run it. */
  count: number;
  /** The hosts whose commit differs from it: a deploy has not reached them, or, with no leading commit, every host with one. */
  differs: ReadonlySet<string>;
}

export function commonCommit(machines: readonly Machine[]): CommonCommit {
  const withCommit = machines.filter((m): m is Machine & { ledgerCommit: string } => m.ledgerCommit !== undefined);
  if (withCommit.length < 2) return { commit: undefined, count: 0, differs: new Set() };
  const counts = new Map<string, number>();
  for (const { ledgerCommit } of withCommit) counts.set(ledgerCommit, (counts.get(ledgerCommit) ?? 0) + 1);
  const ranked = [...counts].sort(([, a], [, b]) => b - a);
  const [commit, count] = ranked[0];
  const leads = ranked.length === 1 || ranked[1][1] < count;
  return {
    commit: leads ? commit : undefined,
    count: leads ? count : 0,
    differs: new Set(withCommit.filter((m) => !leads || m.ledgerCommit !== commit).map((m) => m.host)),
  };
}

export interface MachineDetail {
  label: string;
  /** One value, or one per repo or claim. */
  lines: readonly string[];
  /** `code` for ids, commits and paths; `link` for an address to open. */
  format: 'text' | 'code' | 'link';
}

const ENVIRONMENT_MISSING: Record<NonNullable<Machine['environmentMissing']>, string> = {
  'no-t3': 'None: the machine has no T3 environment-id file',
  unreadable: 'None: the T3 environment-id file could not be read',
};

const twoDigits = (n: number) => String(n).padStart(2, '0');

/** The local date and time to the minute, the same on every browser. */
function localTime(at: string) {
  const time = new Date(at);
  return `${time.getFullYear()}-${twoDigits(time.getMonth() + 1)}-${twoDigits(time.getDate())} ${twoDigits(time.getHours())}:${twoDigits(time.getMinutes())}`;
}

function diskText({ freeGb, diskWarnGb }: Machine) {
  const free = freeGb === undefined ? 'unknown' : `${freeGb} GB`;
  return diskWarnGb === undefined ? free : `${free}, warns below ${diskWarnGb} GB`;
}

/** What an opened machine lists, in a fixed order, leaving out what its record lacks. */
export function machineDetails(machine: Machine, now: number): MachineDetail[] {
  const { kind, environment, environmentMissing, ledgerCommit, chip, perfCores, memoryGb, freeGb, diskWarnGb, serveHub, repos, claims, writtenAt } = machine;
  const age = recordAge(writtenAt, now);
  const rows: (MachineDetail | false)[] = [
    kind !== undefined && { label: 'Kind', lines: [kind], format: 'text' },
    environment !== undefined && { label: 'Environment', lines: [environment], format: 'code' },
    environment === undefined && environmentMissing !== undefined && { label: 'Environment', lines: [ENVIRONMENT_MISSING[environmentMissing]], format: 'text' },
    ledgerCommit !== undefined && { label: 'Ledger commit', lines: [ledgerCommit], format: 'code' },
    chip !== undefined && { label: 'Chip', lines: [chip], format: 'text' },
    perfCores !== undefined && { label: 'Performance cores', lines: [String(perfCores)], format: 'text' },
    memoryGb !== undefined && { label: 'Memory', lines: [`${memoryGb} GB`], format: 'text' },
    (freeGb !== undefined || diskWarnGb !== undefined) && { label: 'Free disk', lines: [diskText(machine)], format: 'text' },
    serveHub !== undefined && { label: 'Serve address', lines: [serveHub], format: 'link' },
    Object.keys(repos).length > 0 && { label: 'Repos', lines: Object.entries(repos).map(([repo, path]) => `${repo} → ${path}`), format: 'code' },
    claims.length > 0 && { label: 'Claims', lines: claims, format: 'code' },
    { label: 'Record written', lines: [`${localTime(writtenAt)} · ${age.ago}${age.stale ? ', no session since' : ''}`], format: 'text' },
  ];
  return rows.filter((row) => row !== false);
}
