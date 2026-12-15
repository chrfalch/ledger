// @ref LLP 0007#the-usage-file, LLP 0007#scoring, LLP 0007#where-the-pick-happens — the usage readings of the Claude accounts, and the pick among them.
import path from 'node:path';
import { modelWithId, registry } from '../models.js';
import { t3Home } from '../t3-home.js';
import { readText } from './files.js';
import { underHome } from './repo-name.js';
import { runClock, runEnv } from './run-io.js';
import { ACCOUNT_DEFAULTS, poolFor, readDispatchSettings, type DispatchAccounts, type DispatchSettings } from './settings.js';
import type { Fleet } from './store.js';
import type { ThreadModel } from './t3-client.js';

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
/** A weekly window starts over within 7 days, so a reset further ahead than this is malformed, as one in milliseconds is. */
const MAX_RESET_AHEAD = 8 * 24 * HOUR;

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
  return resetsAt > now && resetsAt.getTime() - now.getTime() <= MAX_RESET_AHEAD ? { usedPercentage: used, resetsAt } : undefined;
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

/** `reading` while its window runs at `now`: one that started over says nothing of the account any more. */
const running = (reading: Reading | undefined, now: Date): Reading | undefined => (reading !== undefined && reading.resetsAt > now ? reading : undefined);

function assess(instanceId: string, readings: AccountReadings, now: Date, { block5h, block7d, soonMinutes }: AccountLimits): Assessed {
  const fiveHour = running(readings.fiveHour, now);
  const sevenDay = running(readings.sevenDay, now);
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

/** The T3 provider instances of a machine by id: the driver each runs, and whether the operator left it on. */
export type T3Instances = ReadonlyMap<string, { driver: string; enabled: boolean }>;
/** A pool entry that this machine cannot launch a Claude thread on, and why. */
export type SkippedAccount = { instanceId: string; why: string };
/** The T3 instance a launch runs on in place of dispatch.provider, and why. */
export type LaunchAccount = { instanceId: string; reason: string };
/** The account of a launch on this machine, picked among the pool entries that are Claude instances of its T3. */
export type PickedAccount = LaunchAccount & { ranked: RankedAccount[]; skipped: SkippedAccount[] };
/** A pool that the check on this machine leaves with fewer than two accounts: the launch uses dispatch.provider, and `reason` says why. */
export type UnusedPool = { instanceId: undefined; reason: string; skipped: SkippedAccount[] };
/**
 * The account of a launch on another machine, which that machine's ledger serve picks as it starts the thread;
 * `fallback` is for a launch there that no ledger picks for, as through MCP to a machine with no mailbox.
 */
export type DeferredAccount = { deferred: true; host: string; reason: string; fallback: LaunchAccount };
export type AccountChoice = PickedAccount | UnusedPool | DeferredAccount;
/** What a pick on this machine reads: the usage file under `home`, at `now`, and the provider instances of its T3. */
export type AccountSource = { home: string; now: Date; t3Instances: () => T3Instances };

const CLAUDE_DRIVER = 'claudeAgent';

/** The provider instances in T3's settings.json at `file`; a file that cannot be read or parsed has none. */
export function readT3Instances(file: string): T3Instances {
  let json: unknown;
  try {
    json = JSON.parse(readText(file));
  } catch {
    return new Map();
  }
  if (!isObject(json) || !isObject(json.providerInstances)) return new Map();
  return new Map(
    Object.entries(json.providerInstances).flatMap(([id, instance]) =>
      isObject(instance) && typeof instance.driver === 'string' ? [[id, { driver: instance.driver, enabled: instance.enabled !== false }] as const] : [],
    ),
  );
}

const isClaudeModel = (model: string): boolean => modelWithId(registry(), model)?.provider === 'anthropic';

/** The pool of `host` when it takes the place of dispatch.provider: two accounts or more, for a Claude dispatch.model. */
function launchPool(settings: DispatchSettings, host: string): string[] | undefined {
  const pool = poolFor(settings, host);
  return pool.length >= 2 && isClaudeModel(settings.model) ? pool : undefined;
}

function whySkipped(instance: { driver: string; enabled: boolean } | undefined): string | undefined {
  if (instance === undefined) return 'no T3 instance here';
  if (instance.driver !== CLAUDE_DRIVER) return `a ${instance.driver} instance, not Claude`;
  return instance.enabled ? undefined : 'turned off in T3';
}

const firstOf = (pool: readonly string[]): LaunchAccount => ({ instanceId: pool[0], reason: 'no readings' });

/**
 * The account of a launch on `host` (LLP 0007, "Thread launch"); undefined without a pool of two or more or for a
 * dispatch.model that is not Claude's. On this machine it is picked by the usage file among the pool entries its T3 has
 * as Claude instances; another machine picks its own when its ledger serve starts the thread.
 */
export function pickAccountForHost(settings: DispatchSettings, { host, here }: { host: string; here: boolean }, { home, now, t3Instances }: AccountSource): AccountChoice | undefined {
  const pool = launchPool(settings, host);
  if (pool === undefined) return undefined;
  if (!here) return { deferred: true, host, reason: `picked on ${host}`, fallback: firstOf(pool) };
  const instances = t3Instances();
  const skipped = pool.flatMap((instanceId) => {
    const why = whySkipped(instances.get(instanceId));
    return why === undefined ? [] : [{ instanceId, why }];
  });
  const usable = pool.filter((id) => !skipped.some(({ instanceId }) => instanceId === id));
  const skippedText = `skipped ${skipped.map(({ instanceId: id, why }) => `${id} (${why})`).join(', ')}`;
  const unused: UnusedPool = { instanceId: undefined, reason: `pool not used: ${skippedText}`, skipped };
  if (usable.length < 2) return unused;
  const accounts = settings.accounts ?? ACCOUNT_DEFAULTS;
  const { instanceId, reason, ranked } = pickAccount(usable, readAccountUsage(accounts.usageFile, now, home), now, accounts);
  if (instanceId === undefined) return unused;
  return { instanceId, reason: skipped.length === 0 ? reason : `${reason}; ${skippedText}`, ranked, skipped };
}

/**
 * The account of a launch on another machine that no ledger there picks for, as the MCP fallback to a machine with no
 * mailbox: the first of its pool, unchecked, as this machine has neither its readings nor its T3 instances.
 */
export function firstAccountOf(settings: DispatchSettings, host: string): LaunchAccount | undefined {
  const pool = launchPool(settings, host);
  return pool === undefined ? undefined : firstOf(pool);
}

/** A pick on this machine at `now`: the usage file under `home`, and the provider instances of the T3 that T3CODE_HOME names. */
export const accountSourceHere = (home: string, now: Date): AccountSource => ({
  home,
  now,
  t3Instances: () => readT3Instances(path.join(t3Home(runEnv(), home), 'userdata/settings.json')),
});

/** The account as a launch's text names it: the instance it runs on and why, or only why the pool is not used. */
export type AccountNote = { instanceId?: string; reason: string };

export const accountText = ({ instanceId, reason }: AccountNote): string => (instanceId === undefined ? reason : `${instanceId} (${reason})`);

/** `choice` as `ledger dispatch pick` and `ledger dispatch account` print it. */
export const choiceText = (choice: AccountChoice): string => ('deferred' in choice ? choice.reason : accountText(choice));

/**
 * The thread model of a launch on this machine, `host`, that its caller gave none (LLP 0007, "Thread launch"): the
 * account the pool picks, with dispatch.model, and the account for the launch's text. Undefined without a pool, so the
 * launch is today's; with a pool this machine cannot use, no model either, and the account says why.
 */
export function launchModelHere(home: string, fleet: Fleet | undefined, host: string): { model?: ThreadModel; account: AccountNote } | undefined {
  const settings = readDispatchSettings(home, fleet);
  const choice = pickAccountForHost(settings, { host, here: true }, accountSourceHere(home, runClock().now()));
  if (choice === undefined || 'deferred' in choice) return undefined;
  const { instanceId, reason } = choice;
  return instanceId === undefined ? { account: { reason } } : { model: { provider: instanceId, model: settings.model }, account: { instanceId, reason } };
}
