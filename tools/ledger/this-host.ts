// @ref LLP 0001#4-storage — D63: the session start writes this machine's record only when it changed, as each write is a commit with git storage.
import path from 'node:path';
import { claimClock, liveClaim, readT3Environment } from './claims.js';
import { freeBytes } from './disk.js';
import type { HostRecord } from './hosts.js';
import { absoluteMain } from './paths.js';
import { runEnv } from './run-io.js';
import type { LedgerStore } from './store.js';
import type { Task } from './tasks.js';

const GB = 1e9;
/** Free space that moved less than this is not worth a commit. */
const FREE_GB_STEP = 5;
/** A record this old is written again with nothing changed, so that its age tells the machine still runs. */
const REWRITE_AFTER_MS = 24 * 3_600_000;

/** A repo by its key and the path of its main checkout. */
export type RepoAt = readonly [key: string, main: string];

/**
 * The free bytes of the disk that holds ~/.claude, else of the one that holds `home`; LEDGER_TEST_FREE_BYTES, when it is a
 * number of 0 or more, stands in, so that a test never depends on the disk it runs on.
 */
function recordedFreeBytes(home: string): number | undefined {
  const value = runEnv().LEDGER_TEST_FREE_BYTES?.trim() ?? '';
  const given = value === '' ? Number.NaN : Number(value);
  return Number.isFinite(given) && given >= 0 ? given : (freeBytes(path.join(home, '.claude')) ?? freeBytes(home));
}

/**
 * What this machine's record says now: of `loaded`, the tasks as storedTasks found them, the active ones whose worktree
 * is here give the claims and the repos, and `sessionRepo` is the repo the session starts in. Undefined without a host
 * label.
 */
function thisHostRecord(store: LedgerStore, home: string, loaded: readonly Task[], sessionRepo?: RepoAt): HostRecord | undefined {
  if (store.host === undefined) return undefined;
  const tasks = loaded.filter(({ place, elsewhere }) => place === 'active' && !elsewhere);
  const clock = claimClock(home);
  const repos = new Map(
    tasks.flatMap((task): RepoAt[] => {
      const main = task.main === undefined ? undefined : absoluteMain(task.main, home);
      return main === undefined ? [] : [[task.currentRepo ?? task.repo, main]];
    }),
  );
  if (sessionRepo !== undefined) repos.set(...sessionRepo);
  const free = recordedFreeBytes(home);
  return {
    host: store.host,
    ...readT3Environment(),
    ...(free === undefined ? {} : { freeGb: Math.floor(free / GB) }),
    claims: tasks.filter((task) => liveClaim(task.ledger.location.claim, clock) !== undefined).map(({ slug }) => slug),
    repos: Object.fromEntries(repos),
    writtenAt: clock.now.toISOString(),
  };
}

const facts = ({ host, environment, environmentMissing, claims, repos }: HostRecord): string =>
  JSON.stringify([host, environment ?? null, environmentMissing ?? null, [...claims].sort(), Object.entries(repos).sort()]);

const freeMoved = (stored: number | undefined, now: number | undefined): boolean =>
  stored === undefined || now === undefined ? stored !== now : Math.abs(stored - now) >= FREE_GB_STEP;

/** Whether `next` is worth writing over `stored`: when a fact changed, free space moved by FREE_GB_STEP, or `stored` is old. The time alone never is. */
const needsWrite = (stored: HostRecord | undefined, next: HostRecord): boolean =>
  stored === undefined ||
  facts(stored) !== facts(next) ||
  freeMoved(stored.freeGb, next.freeGb) ||
  Date.parse(next.writtenAt) - Date.parse(stored.writtenAt) > REWRITE_AFTER_MS;

/** Writes this machine's record when `needsWrite` says so; gives whether it wrote. A record the store refuses fails, and the earlier one stays. */
export function noteThisHost(store: LedgerStore, home: string, tasks: readonly Task[], sessionRepo?: RepoAt): boolean {
  const next = thisHostRecord(store, home, tasks, sessionRepo);
  if (next === undefined || !needsWrite(store.hosts.read(next.host), next)) return false;
  store.hosts.write(next);
  return true;
}

/** Like noteThisHost, but keeps the repos the stored record already names, so that a checkout the session start found is not dropped. */
export function addRepoToThisHost(store: LedgerStore, home: string, tasks: readonly Task[], repo: RepoAt): boolean {
  const built = thisHostRecord(store, home, tasks, repo);
  if (built === undefined) return false;
  const stored = store.hosts.read(built.host);
  const next = { ...built, repos: { ...stored?.repos, ...built.repos } };
  if (!needsWrite(stored, next)) return false;
  store.hosts.write(next);
  return true;
}
