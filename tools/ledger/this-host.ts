// @ref LLP 0001#4-storage — D63: the session start writes this machine's record only when it changed, as each write is a commit with git storage.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { claimClock, liveClaim, readT3Environment } from './claims.js';
import { diskSpace, diskWarnLevel } from './disk.js';
import { shortCommit } from './git.js';
import { hexCommit, hostRecordToWrite, type HostRecord, type Mailbox } from './hosts.js';
import { withLock } from './lock.js';
import { absoluteMain, ledgerRepo } from './paths.js';
import { fail } from './failure.js';
import { runClock, runEnv } from './run-io.js';
import { isVersion, sortedVersions } from './requires.js';
import { isFolderHere } from './repo-name.js';
import { readMachineKind, readReposFolder, readShortName } from './settings.js';
import type { LedgerStore } from './store.js';
import { isCheckoutOf, type Task } from './tasks.js';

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

/** The repos folder of this machine; undefined for a "reposFolder" setting that is invalid, which `ledger go` reports, so that the record is still written. */
function reposFolderOf(home: string): string | undefined {
  try {
    return readReposFolder(home);
  } catch {
    return undefined;
  }
}

/**
 * The commit this ledger runs from, which a deploy changes, so that the next session start writes the record again. Its one
 * git call runs in the ledger checkout, not in the store clone.
 */
function runningCommit(env: NodeJS.ProcessEnv): Pick<HostRecord, 'ledgerCommit'> {
  const commit = measured(env, 'LEDGER_TEST_COMMIT', hexCommit, () => hexCommit(shortCommit(ledgerRepo, 'HEAD')));
  return commit === undefined ? {} : { ledgerCommit: commit };
}

/** The commit this ledger runs from, as the host record names it; undefined when git cannot tell. */
export const thisLedgerCommit = (env: NodeJS.ProcessEnv = runEnv()): string | undefined => runningCommit(env).ledgerCommit;

const XCODE_APP = /^Xcode.*\.app$/;
const SHORT_VERSION = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]*)<\/string>/;

/** The version in an app's version.plist; undefined when it has none or it cannot be read. */
function plistVersion(app: string): string | undefined {
  const plist = path.join(app, 'Contents', 'version.plist');
  try {
    // plutil only for a plist the regex cannot read, such as a binary one, so a probe of XML plists starts no process.
    const version = SHORT_VERSION.exec(readFileSync(plist, 'utf8'))?.[1] ?? (process.platform === 'darwin' ? plutilVersion(plist) : undefined);
    const trimmed = version?.trim();
    return trimmed !== undefined && isVersion(trimmed) ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

const plutilVersion = (plist: string): string =>
  execFileSync('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', plist], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2_000 });

/** The version of each Xcode in `apps`, oldest first: of each Xcode*.app with a version.plist but Xcodes.app, an app that installs Xcodes. */
export function installedXcodes(apps = '/Applications'): string[] {
  const names = readdirSync(apps).filter((name) => XCODE_APP.test(name) && name !== 'Xcodes.app');
  return sortedVersions(names.flatMap((name) => plistVersion(path.join(apps, name)) ?? []));
}

/** Comma-separated versions, such as 27.2,27.3; undefined for no text or a version that does not read. */
function testXcodes(text: string): string[] | undefined {
  const versions = text.split(',').map((each) => each.trim());
  return text.trim() !== '' && versions.every(isVersion) ? sortedVersions(versions) : undefined;
}

/** The Xcode versions of this machine now, as its host record holds them; undefined when they cannot be read. */
export const thisHostXcodes = (env: NodeJS.ProcessEnv = runEnv()): string[] | undefined =>
  measured(env, 'LEDGER_TEST_XCODE', testXcodes, () => (process.platform === 'darwin' ? installedXcodes() : []));

/**
 * What this machine's record says now: of `loaded`, the tasks as storedTasks found them, the active ones whose worktree
 * is here give the claims and the repos, and `sessionRepo` is the repo the session starts in. Its repos are only the
 * checkouts found now, which keptRepos merges with the stored ones. Undefined without a host label.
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
  const reposFolder = reposFolderOf(home);
  const xcode = thisHostXcodes(env);
  return {
    host: store.host,
    ...(kind === undefined ? {} : { kind }),
    ...readT3Environment(),
    ...(free === undefined ? {} : { freeGb: Math.floor(free / GB) }),
    ...(total === undefined ? {} : { diskWarnGb: Math.round(diskWarnLevel(total, env).bytes / GB * 10) / 10 }),
    ...hardware(env),
    ...(xcode === undefined ? {} : { xcode }),
    ...runningCommit(env),
    claims: tasks.filter((task) => liveClaim(task.ledger.location.claim, clock) !== undefined).map(({ slug }) => slug),
    repos: Object.fromEntries(repos),
    ...(reposFolder === undefined ? {} : { reposFolder }),
    writtenAt: clock.now.toISOString(),
  };
}

/** Low on disk as the picker in dispatch.ts counts it, so that a crossing of the level is written however little free space moved. */
const lowDisk = ({ freeGb, diskWarnGb }: HostRecord): boolean | null =>
  freeGb === undefined || diskWarnGb === undefined ? null : freeGb <= diskWarnGb;

const facts = (record: HostRecord): string => {
  const { host, shortName, kind, environment, environmentMissing, diskWarnGb, chip, perfCores, memoryGb, xcode, ledgerCommit, claims, repos, reposFolder } = record;
  return JSON.stringify([
    host,
    shortName ?? null,
    kind ?? null,
    environment ?? null,
    environmentMissing ?? null,
    diskWarnGb ?? null,
    lowDisk(record),
    chip ?? null,
    perfCores ?? null,
    memoryGb ?? null,
    xcode ?? null,
    ledgerCommit ?? null,
    [...claims].sort(),
    Object.entries(repos).sort(),
    reposFolder ?? null,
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

/**
 * Every writer of this machine's record reads and writes it under this lock, so that none drops a field another process
 * wrote between that read and that write, such as the hub address of ledger serve install --tailscale.
 */
function withRecordLock<T>(home: string, work: () => T): T {
  const folder = path.join(home, '.claude');
  mkdirSync(folder, { recursive: true });
  return withLock(path.join(folder, 'ledger-host-record'), work);
}

/** Writes `next` of the stored record of `host` when `needsWrite` says so; gives whether it wrote. */
function rewrite(store: LedgerStore, home: string, host: string, next: (stored: HostRecord | undefined) => HostRecord): boolean {
  return withRecordLock(home, () => {
    const stored = store.hosts.read(host);
    const record = next(stored);
    if (!needsWrite(stored, record)) return false;
    store.hosts.write(record);
    return true;
  });
}

/**
 * One checkout per repo key (LLP 0004 "Project and checkout"): a key keeps the checkout `stored` names while it is one
 * of that key, so that a session in another checkout of the repo, or a task whose main is one, never moves it. `found`
 * gives a key with none its first value, and replaces a stored checkout that is gone or is now another repo's. A stored
 * key that nothing found stays while its folder does. `chosen` replaces the checkout of its key whatever it was.
 */
function keptRepos(stored: Readonly<Record<string, string>> = {}, found: Readonly<Record<string, string>>, chosen?: RepoAt): Record<string, string> {
  const repos = new Map(Object.entries(found));
  for (const [key, main] of Object.entries(stored)) {
    const candidate = repos.get(key);
    // Only a key whose candidate differs costs git calls, so that a session start stays cheap.
    if (candidate === undefined ? isFolderHere(main) : candidate === main || isCheckoutOf(main, [key])) repos.set(key, main);
  }
  if (chosen !== undefined) repos.set(...chosen);
  return Object.fromEntries(repos);
}

function rewriteThisHost(store: LedgerStore, home: string, built: HostRecord, chosen?: RepoAt): boolean {
  return rewrite(store, home, built.host, (stored) => ({
    ...built,
    shortName: readShortName(home),
    repos: keptRepos(stored?.repos, built.repos, chosen),
    serveHub: stored?.serveHub,
    mailbox: stored?.mailbox,
  }));
}

/**
 * Writes this machine's record when `needsWrite` says so; gives whether it wrote. Its repos keep their checkouts, and
 * `sessionRepo` or a task's main only fills a key with none (keptRepos). A record the store refuses fails, and the
 * earlier one stays.
 */
export function noteThisHost(store: LedgerStore, home: string, tasks: readonly Task[], sessionRepo?: RepoAt): boolean {
  const built = thisHostRecord(store, home, tasks, sessionRepo);
  return built !== undefined && rewriteThisHost(store, home, built);
}

/**
 * Like noteThisHost, but `repo` becomes this machine's checkout of its key, replacing the one there. Only an arrival in
 * a clone and `ledger hosts checkout`, which the operator runs, call it.
 */
export function addRepoToThisHost(store: LedgerStore, home: string, tasks: readonly Task[], repo: RepoAt): boolean {
  const built = thisHostRecord(store, home, tasks);
  return built !== undefined && rewriteThisHost(store, home, built, repo);
}

const labelForHub = (store: LedgerStore): string =>
  store.host ??
  fail('This machine has no host label, so no host record can carry its hub address. Set "host" in ~/.claude/ledger-settings.json to lowercase letters, digits and hyphens, such as "work-laptop".');

const withServeHub = (host: string, stored: HostRecord | undefined, serveHub: string | undefined, reposFolder?: string): HostRecord => ({
  ...(stored ?? { host, claims: [], repos: {} }),
  ...(reposFolder === undefined ? {} : { reposFolder }),
  serveHub,
  writtenAt: runClock().now().toISOString(),
});

/** Fails where setThisHostServeHub could not set `serveHub`: on a machine with no host label, and for a record the store would refuse. Changes nothing. */
export function checkThisHostServeHub(store: LedgerStore, serveHub: string): void {
  const host = labelForHub(store);
  hostRecordToWrite(withServeHub(host, store.hosts.read(host), serveHub));
}

/**
 * Sets the hub address of ledger serve install --tailscale on this machine's record, or removes it for undefined, and
 * keeps the rest; a machine with no record yet gets one. Each write names the repos folder of a valid setting, so that a
 * record an older ledger wrote gets it here too. Gives whether the record changed.
 */
export function setThisHostServeHub(store: LedgerStore, home: string, serveHub: string | undefined): boolean {
  if (store.host === undefined && serveHub === undefined) return false;
  const host = labelForHub(store);
  return withRecordLock(home, () => {
    const stored = store.hosts.read(host);
    if (stored?.serveHub === serveHub) return false;
    const reposFolder = reposFolderOf(home);
    const record = withServeHub(host, stored, serveHub, reposFolder);
    // As the session-start write does, so that other machines never clone into a folder this one no longer names.
    if (reposFolder === undefined) delete record.reposFolder;
    store.hosts.write(record);
    return true;
  });
}

/**
 * Gives this machine's stored record `shortName`, or removes it for undefined, and keeps the rest, so that the change
 * shows before the next session start. A machine with no record yet gets none: its next session start writes a whole
 * one. Gives whether the record changed.
 */
export function setThisHostShortName(store: LedgerStore, home: string, shortName: string | undefined): boolean {
  const { host } = store;
  if (host === undefined) return false;
  return withRecordLock(home, () => {
    const stored = store.hosts.read(host);
    if (stored === undefined || stored.shortName === shortName) return false;
    store.hosts.write({ ...stored, shortName, writtenAt: runClock().now().toISOString() });
    return true;
  });
}

/**
 * Sets the commit this ledger runs from on this machine's record, and keeps the rest, so that a machine just deployed
 * counts at that commit for the mailbox rollout before a session starts (LLP 0004 "Rollout"); a machine with no record
 * yet gets one. Changes nothing when git cannot tell the commit. Gives whether the record changed.
 */
export function setThisHostLedgerCommit(store: LedgerStore, home: string): boolean {
  const { host } = store;
  const { ledgerCommit } = runningCommit(runEnv());
  if (host === undefined || ledgerCommit === undefined) return false;
  return withRecordLock(home, () => {
    const stored = store.hosts.read(host);
    if (stored?.ledgerCommit === ledgerCommit) return false;
    store.hosts.write({ ...(stored ?? { host, claims: [], repos: {} }), ledgerCommit, writtenAt: runClock().now().toISOString() });
    return true;
  });
}

/**
 * Sets the mailbox field of ledger serve on this machine's record, or removes it for undefined, and keeps the rest (LLP
 * 0004 "No mailbox"); a machine with no record yet gets one. Gives whether the record changed.
 */
export function setThisHostMailbox(store: LedgerStore, home: string, mailbox: Mailbox | undefined): boolean {
  const { host } = store;
  if (host === undefined) return mailbox === undefined ? false : fail('This machine has no host label, so no host record can say that its ledger serve takes start requests.');
  return withRecordLock(home, () => {
    const stored = store.hosts.read(host);
    if (isDeepStrictEqual(stored?.mailbox, mailbox)) return false;
    store.hosts.write({ ...(stored ?? { host, claims: [], repos: {} }), mailbox, writtenAt: runClock().now().toISOString() });
    return true;
  });
}
