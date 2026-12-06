// @ref LLP 0001#4-storage — D63: the session start writes this machine's record only when it changed, as each write is a commit with git storage.
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { claimClock, liveClaim, readT3Environment } from './claims.js';
import { diskSpace, diskWarnLevel } from './disk.js';
import type { HostRecord } from './hosts.js';
import { absoluteMain } from './paths.js';
import { runEnv } from './run-io.js';
import { readMachineKind } from './settings.js';
import type { LedgerStore } from './store.js';
import type { Task } from './tasks.js';

const GB = 1e9;
const GIB = 2 ** 30;
/** Free space that moved less than this is not worth a commit. */
const FREE_GB_STEP = 5;
/** A record this old is written again with nothing changed, so that its age tells the machine still runs. */
const REWRITE_AFTER_MS = 24 * 3_600_000;

/** A repo by its key and the path of its main checkout. */
export type RepoAt = readonly [key: string, main: string];

/** A test variable's bytes when it is a number of 0 or more, so that a test never depends on the disk it runs on. */
function testBytes(value: string | undefined): number | undefined {
  const bytes = value?.trim() ? Number(value) : NaN;
  return Number.isFinite(bytes) && bytes >= 0 ? bytes : undefined;
}

const wholeAbove0 = (value: number): number | undefined => (Number.isInteger(value) && value > 0 ? value : undefined);
const countIn = (text: string | undefined): number | undefined => (text?.trim() ? wholeAbove0(Number(text)) : undefined);
const nonempty = (text: string | undefined): string | undefined => text?.trim() || undefined;

function sysctl(key: string): string | undefined {
  try {
    return nonempty(execFileSync('/usr/sbin/sysctl', ['-n', key], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2_000 }));
  } catch {
    return undefined;
  }
}

/** `measure`, unless the test variable `name` is set, even to nothing: then `parse` of it, so that a test never depends on the machine it runs on. */
function measured<T>(env: NodeJS.ProcessEnv, name: string, parse: (text: string) => T | undefined, measure: () => T | undefined): T | undefined {
  const value = env[name];
  if (value !== undefined) return parse(value);
  try {
    return measure();
  } catch {
    return undefined;
  }
}

function hardware(env: NodeJS.ProcessEnv): Pick<HostRecord, 'chip' | 'perfCores' | 'memoryGb'> {
  const mac = process.platform === 'darwin';
  const chip = measured(env, 'LEDGER_TEST_CHIP', nonempty, () => nonempty(mac ? sysctl('machdep.cpu.brand_string') : os.cpus()[0]?.model));
  const perfCores = measured(env, 'LEDGER_TEST_PERF_CORES', countIn, () =>
    mac ? countIn(sysctl('hw.perflevel0.physicalcpu') ?? sysctl('hw.physicalcpu')) : wholeAbove0(os.cpus().length),
  );
  const memoryGb = measured(env, 'LEDGER_TEST_MEMORY_GB', countIn, () => wholeAbove0(Math.round(os.totalmem() / GIB)));
  return {
    ...(chip === undefined ? {} : { chip }),
    ...(perfCores === undefined ? {} : { perfCores }),
    ...(memoryGb === undefined ? {} : { memoryGb }),
  };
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
  const space = diskSpace(path.join(home, '.claude')) ?? diskSpace(home);
  const env = runEnv();
  const free = testBytes(env.LEDGER_TEST_FREE_BYTES) ?? space?.freeBytes;
  const total = testBytes(env.LEDGER_TEST_TOTAL_BYTES) ?? space?.totalBytes;
  const kind = readMachineKind(home);
  return {
    host: store.host,
    ...(kind === undefined ? {} : { kind }),
    ...readT3Environment(),
    ...(free === undefined ? {} : { freeGb: Math.floor(free / GB) }),
    ...(total === undefined ? {} : { diskWarnGb: Math.round(diskWarnLevel(total, env).bytes / GB * 10) / 10 }),
    ...hardware(env),
    claims: tasks.filter((task) => liveClaim(task.ledger.location.claim, clock) !== undefined).map(({ slug }) => slug),
    repos: Object.fromEntries(repos),
    writtenAt: clock.now.toISOString(),
  };
}

/** Low on disk as the picker in dispatch.ts counts it, so that a crossing of the level is written however little free space moved. */
const lowDisk = ({ freeGb, diskWarnGb }: HostRecord): boolean | null =>
  freeGb === undefined || diskWarnGb === undefined ? null : freeGb <= diskWarnGb;

const facts = (record: HostRecord): string => {
  const { host, kind, environment, environmentMissing, diskWarnGb, chip, perfCores, memoryGb, claims, repos } = record;
  return JSON.stringify([
    host,
    kind ?? null,
    environment ?? null,
    environmentMissing ?? null,
    diskWarnGb ?? null,
    lowDisk(record),
    chip ?? null,
    perfCores ?? null,
    memoryGb ?? null,
    [...claims].sort(),
    Object.entries(repos).sort(),
  ]);
};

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
