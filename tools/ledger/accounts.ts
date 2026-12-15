// @ref LLP 0007#the-usage-file, LLP 0007#scoring — the usage readings of the Claude accounts, and the pick among them.
import { readText } from './files.js';
import { underHome } from './repo-name.js';
import type { DispatchAccounts } from './settings.js';

/** One rate-limit window of an account: the percentage used, and when the window starts over. */
export type Reading = { usedPercentage: number; resetsAt: Date };
/** An account's two windows; a window that is absent is unknown. */
export type AccountReadings = { fiveHour?: Reading; sevenDay?: Reading };
/** Readings by T3 instance id; an account that is absent has both windows unknown. */
export type AccountUsage = ReadonlyMap<string, AccountReadings>;

export type AccountLimits = Pick<DispatchAccounts, 'block5h' | 'block7d' | 'soonMinutes'>;
export type AccountState = 'ok' | 'unknown' | 'blocked';
export type RankedAccount = { instanceId: string; score: number | null; state: AccountState; why: string };
/** `instanceId` is undefined when the pool has fewer than two accounts: the launch then uses dispatch.provider, as without a pool. */
export type AccountPick = { instanceId: string | undefined; reason: string; ranked: RankedAccount[] };

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const MAX_AGE = { five_hour: 15 * MINUTE, seven_day: 12 * HOUR } as const;
/** How far ahead of this machine's clock a writer's clock may run before its readings are not trusted. */
const MAX_SKEW = 5 * MINUTE;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function parseTime(value: unknown): Date | undefined {
  if (typeof value !== 'string') return undefined;
  const time = new Date(value);
  return Number.isNaN(time.getTime()) ? undefined : time;
}

function parseWindow(raw: unknown, writtenAt: Date, maxAge: number, now: Date): Reading | undefined {
  const age = now.getTime() - writtenAt.getTime();
  if (!isObject(raw) || age > maxAge || age < -MAX_SKEW) return undefined;
  const { used_percentage: used, resets_at: resets } = raw;
  if (typeof used !== 'number' || !(used >= 0 && used <= 100)) return undefined;
  if (typeof resets !== 'number' || !Number.isFinite(resets)) return undefined;
  const resetsAt = new Date(resets * 1000);
  return resetsAt > now ? { usedPercentage: used, resetsAt } : undefined;
}

function parseAccount(raw: unknown, fileWrittenAt: Date | undefined, now: Date): AccountReadings {
  if (!isObject(raw)) return {};
  const writtenAt = raw.writtenAt === undefined ? fileWrittenAt : parseTime(raw.writtenAt);
  if (writtenAt === undefined) return {};
  const fiveHour = parseWindow(raw.five_hour, writtenAt, MAX_AGE.five_hour, now);
  const sevenDay = parseWindow(raw.seven_day, writtenAt, MAX_AGE.seven_day, now);
  return { ...(fiveHour && { fiveHour }), ...(sevenDay && { sevenDay }) };
}

/** The readings in the usage file's JSON; anything malformed, stale or already reset is unknown. */
export function parseAccountUsage(json: unknown, now: Date): AccountUsage {
  if (!isObject(json) || !isObject(json.accounts)) return new Map();
  const writtenAt = parseTime(json.writtenAt);
  const accounts = Object.entries(json.accounts).map(([id, account]) => [id, parseAccount(account, writtenAt, now)] as const);
  return new Map(accounts.filter(([, { fiveHour, sevenDay }]) => fiveHour || sevenDay));
}

/** The readings in the usage file at `file`, which may start with ~/; a file that cannot be read or parsed has none. */
export function readAccountUsage(file: string, now: Date, home: string): AccountUsage {
  let json: unknown;
  try {
    json = JSON.parse(readText(underHome(file, home)));
  } catch {
    return new Map();
  }
  return parseAccountUsage(json, now);
}

function inTime(ms: number): string {
  const minutes = Math.round(ms / MINUTE);
  if (minutes < 60) return `${minutes}m`;
  if (minutes >= 48 * 60) return `${Math.floor(minutes / (24 * 60))}d`;
  return `${Math.floor(minutes / 60)}h${minutes % 60 ? `${minutes % 60}m` : ''}`;
}

type Assessed = RankedAccount & { blockedUntil: number };

function assess(instanceId: string, { fiveHour, sevenDay }: AccountReadings, now: Date, { block5h, block7d, soonMinutes }: AccountLimits): Assessed {
  const until = (reading: Reading): number => reading.resetsAt.getTime() - now.getTime();
  const fiveHourSoon = fiveHour !== undefined && until(fiveHour) <= soonMinutes * MINUTE;
  const blocking = [
    ...(fiveHour && fiveHour.usedPercentage >= block5h && !fiveHourSoon ? [['5h', fiveHour] as const] : []),
    ...(sevenDay && sevenDay.usedPercentage >= block7d ? [['weekly', sevenDay] as const] : []),
  ];
  if (blocking.length > 0) {
    const why = blocking.map(([name, reading]) => `${name} ${reading.usedPercentage}% used, resets in ${inTime(until(reading))}`).join('; ');
    return { instanceId, score: null, state: 'blocked', why, blockedUntil: Math.max(...blocking.map(([, reading]) => reading.resetsAt.getTime())) };
  }
  if (fiveHour === undefined || sevenDay === undefined) {
    const why = fiveHour === undefined && sevenDay === undefined ? 'no readings' : fiveHour === undefined ? 'no 5h reading' : 'no weekly reading';
    return { instanceId, score: null, state: 'unknown', why, blockedUntil: 0 };
  }
  const weeklyLeft = 100 - sevenDay.usedPercentage;
  const fiveHourFactor = fiveHourSoon ? 1 : 0.25 + (0.75 * (100 - fiveHour.usedPercentage)) / 100;
  const score = (weeklyLeft / Math.max(until(sevenDay) / HOUR, 1)) * fiveHourFactor;
  const fiveHourWhy = fiveHourSoon ? `5h resets in ${inTime(until(fiveHour))}` : `5h ${fiveHour.usedPercentage}% used`;
  return { instanceId, score, state: 'ok', why: `weekly ${weeklyLeft}% left for ${inTime(until(sevenDay))}; ${fiveHourWhy}`, blockedUntil: 0 };
}

function reasonFor(first: RankedAccount, ranked: RankedAccount[]): string {
  if (first.state === 'ok') return 'most weekly quota per hour left';
  if (first.state === 'blocked') return 'all limited';
  return ranked.every(({ why }) => why === 'no readings') ? 'no usage readings' : 'others unknown or limited';
}

/** The account to launch on from `pool`, by the ranking of LLP 0007: known and free by score, then unknown, then blocked by reset. */
export function pickAccount(pool: readonly string[], readings: AccountUsage, now: Date, limits: AccountLimits): AccountPick {
  if (pool.length < 2) return { instanceId: undefined, reason: pool.length === 0 ? 'no pool' : 'one account in the pool', ranked: [] };
  const assessed = pool.map((id) => assess(id, readings.get(id) ?? {}, now, limits));
  const inState = (state: AccountState) => assessed.filter((account) => account.state === state);
  const ordered = [
    ...inState('ok').sort((a, b) => (b.score ?? 0) - (a.score ?? 0)),
    ...inState('unknown'),
    ...inState('blocked').sort((a, b) => a.blockedUntil - b.blockedUntil),
  ];
  const ranked = ordered.map(({ instanceId, score, state, why }) => ({ instanceId, score, state, why }));
  return { instanceId: ranked[0].instanceId, reason: reasonFor(ranked[0], ranked), ranked };
}
