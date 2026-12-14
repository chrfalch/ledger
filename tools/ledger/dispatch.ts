import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fail } from './failure.js';
import { writeAtomic } from './files.js';
import { checkoutNamedBy, hasMailbox, type HostRecord } from './hosts.js';
import { isFolderName } from './migrate-repo-ids.js';
import { cloneFolder, cloneUrl } from './repo-clone.js';
import { isRepoKey } from './repo-key.js';
import { badRequiresText, hostFit, type HostFit } from './requires.js';
import type { DispatchHost, DispatchSettings, RuntimeMode, Weekday } from './settings.js';
import { byCodeUnit } from './store.js';

export type ProjectIcon = { kind: 'lucide' | 'emoji' | 'monogram'; name?: string; emoji?: string; text?: string; color?: string };

export type LiveProject = {
  id: string;
  repoKey: string | null;
  title?: string;
  projectIcon?: ProjectIcon;
  faviconPath?: string;
};

export type LiveEnvironment = {
  reachable: boolean;
  busy: number | null;
  projects: LiveProject[];
};

export type LiveData = {
  writtenAt: string;
  here: string;
  environments: Record<string, LiveEnvironment>;
};

export type MachineCandidate = {
  host: string;
  here: boolean;
  /** Its tasks with a live claim when it has a mailbox, else the busy threads of its T3 reading; null when unknown. */
  busy: number | null;
  /** The threads the machine runs at full load: see capacityOf. */
  capacity: number;
  /** `busy` over `capacity`; null when `busy` is unknown. */
  load: number | null;
  freeGb: number | null;
  lowDisk: boolean;
};

/**
 * How T3 reaches the project of a task's repo on a machine before it launches there: the project whose root is the
 * machine's checkout, made there first when T3 lists none at that root (LLP 0004, "Project and checkout").
 */
export type ProjectSetup = {
  repoKey: string;
  /** The repo key and its aliases in lowercase, the key first: a project T3 lists with any of them is of this repo. */
  repoKeys: string[];
  /** Only with `clone`. */
  cloneUrl?: string;
  /** The folder of the project on that machine: the checkout its host record names, else where the clone goes. */
  workspaceRoot: string;
  /** Whether to clone the repo to `workspaceRoot` first: false when it is a checkout there already. */
  clone: boolean;
  title: string;
  projectIcon?: ProjectIcon;
  /** Relative to `workspaceRoot`. */
  faviconPath?: string;
};

/** A remote machine as the pick, with the setup of its project at its checkout of the task's repo. */
export type RemoteMachinePick = {
  host: string;
  here: false;
  environmentId: string;
  runtimeMode: RuntimeMode;
  model: string;
  provider: string;
  setup: ProjectSetup;
};

/** This machine as the pick, with the setup of its project at its checkout of the task's repo; else why it has none. */
export type LocalMachinePick = {
  host: string;
  here: true;
  /** The runtimeMode of dispatch.hosts for this machine; absent when that is unset. */
  runtimeMode?: RuntimeMode;
  model: string;
  provider: string;
} & ({ setup: ProjectSetup } | { problem: string });

export type MachinePick = RemoteMachinePick | LocalMachinePick;

/** A machine left out for a requirement, which refuses a start there even when the operator names it (LLP 0004 "Machine"). */
export type MachineExclusion = { host: string; reason: string; kind: 'requirement' };

/** A machine left out only for advice, which an operator who names it overrides, with the pick a launch there needs. */
export type MachineAdvice = { pick: RemoteMachinePick; reason: string; kind: 'advice' };

/** The machine a child task's parent runs on: a start of the child on another machine must reach it through the mailbox. */
export type ChildOf = { slug: string; parent: string; host: string };

export type PickMachineResult = {
  pick: MachinePick;
  ask: boolean;
  /** Why the pick asks though dispatch.auto is on: no machine has the memory for a heavy task, or this machine is away with no other candidate. */
  askReason?: string;
  candidates: MachineCandidate[];
  /** Every eligible machine as a pick, `pick` first, so that an operator's answer may name another one. */
  alternatives: MachinePick[];
  /** The machines left out for a requirement. */
  excluded: MachineExclusion[];
  /** The machines left out only for advice, which an operator who names one overrides. */
  overridable: MachineAdvice[];
};

/**
 * No machine can take the task: this one fails a requirement, and no other is eligible. `excluded` names this one too,
 * and `overridable` the machines an operator may still name.
 */
export type NoMachine = { pick: null; reason: string; excluded: MachineExclusion[]; overridable: MachineAdvice[] };

export type PickMachineInput = {
  thisHost: string;
  repoKey: string;
  aliases: readonly string[];
  /** Whether the repo had no remote where its ledgers were written, so that no other machine can clone it. */
  noRemote: boolean;
  now: Date;
  records: readonly HostRecord[];
  settings: DispatchSettings;
  live?: LiveData;
  /** The last good T3 reading of each environment, for a machine with no mailbox that the live file has no fresh reading of. */
  readings?: T3Readings;
  /** The tasks with a live claim on each host, by the store: the load of a machine with a mailbox. */
  activeClaims?: ReadonlyMap<string, number>;
  /** For a child task, the machine its parent runs on. */
  childOf?: ChildOf;
  heavy: boolean;
  /** What a machine must have to start the task (D86); none for quick work. */
  requires?: readonly string[];
  /** The value of a `- requires:` line of the task that does not read: no machine is known to meet it. */
  badRequires?: string;
};

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isNonempty = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const own = <Value>(object: Record<string, Value>, key: string): Value | undefined => (Object.hasOwn(object, key) ? object[key] : undefined);
const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function isFresh(writtenAt: unknown, now: Date): writtenAt is string {
  if (typeof writtenAt !== 'string' || !ISO_DATE_TIME.test(writtenAt)) return false;
  const age = now.getTime() - Date.parse(writtenAt);
  return age >= 0 && age <= 300_000;
}

const ICON_KINDS: ReadonlySet<unknown> = new Set<ProjectIcon['kind']>(['lucide', 'emoji', 'monogram']);
const isOptionalText = (value: unknown): boolean => value === undefined || typeof value === 'string';

function projectIcon(value: unknown): value is ProjectIcon {
  return isObject(value) && ICON_KINDS.has(value.kind) && [value.name, value.emoji, value.text, value.color].every(isOptionalText);
}

function liveProject(value: unknown): value is LiveProject {
  if (!isObject(value)) return false;
  return isNonempty(value.id)
    && (value.repoKey === null || isNonempty(value.repoKey))
    && isOptionalText(value.title)
    && isOptionalText(value.faviconPath)
    && (value.projectIcon === undefined || projectIcon(value.projectIcon));
}

function liveEnvironment(value: unknown): value is LiveEnvironment {
  if (!isObject(value)) return false;
  const busy = value.busy;
  return typeof value.reachable === 'boolean'
    && (busy === null || (typeof busy === 'number' && Number.isInteger(busy) && busy >= 0))
    && Array.isArray(value.projects)
    && value.projects.every(liveProject);
}

const LOOK_FIELDS: ReadonlySet<string> = new Set(['title', 'projectIcon', 'faviconPath']);

/** `environment` less each null title, icon or favicon path of its projects, as T3 gives for a project with none, so that one does not refuse the whole snapshot. */
function withoutNullLooks(environment: unknown): unknown {
  if (!isObject(environment) || !Array.isArray(environment.projects)) return environment;
  const projects = environment.projects.map((project: unknown) =>
    isObject(project) ? Object.fromEntries(Object.entries(project).filter(([key, field]) => field !== null || !LOOK_FIELDS.has(key))) : project);
  return { ...environment, projects };
}

export function parseLiveData(text: string, now: Date): LiveData | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isObject(value) || !isFresh(value.writtenAt, now) || !isNonempty(value.here) || !isObject(value.environments)) return undefined;
  const environments = Object.fromEntries(Object.entries(value.environments).map(([id, environment]) => [id, withoutNullLooks(environment)]));
  if (!Object.values(environments).every(liveEnvironment)) return undefined;
  return { ...value, environments } as LiveData;
}

const liveFile = (home: string): string => path.join(home, '.claude', 'ledger-live.json');

/** The last good T3 reading of a machine, one that found it reachable, and when it was read. */
export type T3Reading = { readAt: string; environment: LiveEnvironment };

/** By T3 environment id. */
export type T3Readings = Record<string, T3Reading>;

/** A local cache of this machine's own T3 readings, as only its T3 links read them: never in the store. */
const readingsFile = (home: string): string => path.join(home, '.claude', 'ledger-t3-readings.json');

const isReading = (value: unknown): value is T3Reading =>
  isObject(value) && typeof value.readAt === 'string' && ISO_DATE_TIME.test(value.readAt) && liveEnvironment(value.environment) && value.environment.reachable;

/** The cached last good reading of each T3 environment; a cache or an entry that does not read counts as none. */
export function readT3Readings(home: string): T3Readings {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(readingsFile(home), 'utf8'));
  } catch {
    return {};
  }
  return isObject(value) ? Object.fromEntries(Object.entries(value).filter((entry): entry is [string, T3Reading] => isReading(entry[1]))) : {};
}

export function readLiveData(home: string, now: Date): LiveData | undefined {
  try {
    return parseLiveData(readFileSync(liveFile(home), 'utf8'), now);
  } catch {
    return undefined;
  }
}

/**
 * Writes `snapshot`, the JSON of `{here, environments}` that the go hook read from T3, as the live file written `now`, and
 * keeps the reading of each reachable environment in the cache of last good readings.
 */
export function writeLiveData(home: string, snapshot: string, now: Date): string {
  let value: unknown;
  try {
    value = JSON.parse(snapshot);
  } catch {
    fail('The live T3 snapshot is not JSON.');
  }
  const text = JSON.stringify({ ...(isObject(value) ? value : {}), writtenAt: now.toISOString() });
  const live = parseLiveData(text, now) ?? fail('The live T3 snapshot needs "here", an environment id, and "environments", each with reachable, busy and projects.');
  const file = liveFile(home);
  writeAtomic(file, `${JSON.stringify({ writtenAt: live.writtenAt, here: live.here, environments: live.environments }, null, 2)}\n`);
  // A machine T3 does not reach now tells nothing new of its load, so its last good reading stays.
  const good = Object.entries(live.environments).filter(([, environment]) => environment.reachable);
  const readings = { ...readT3Readings(home), ...Object.fromEntries(good.map(([id, environment]) => [id, { readAt: live.writtenAt, environment }])) };
  writeAtomic(readingsFile(home), `${JSON.stringify(readings, null, 2)}\n`);
  return file;
}

/** The hosts whose T3 environment a fresh live snapshot lists as not reachable. */
export function offlineHosts(records: readonly HostRecord[], live: LiveData | undefined): ReadonlySet<string> {
  if (live === undefined) return new Set();
  return new Set(records.filter(({ environment }) => environment !== undefined && own(live.environments, environment)?.reachable === false).map(({ host }) => host));
}

export const hostOfflineMessage = (slug: string, host: string): string =>
  `${slug} is active on ${host}, and ${host} is offline: its T3 environment does not answer. Nothing changed, and the task stays on ${host}. Continue it there once ${host} is back.`;

/** The threads a machine runs at full load: `override`, else half its performance cores or one per 8 GB of memory, whichever is less, and at least 1; 1 when either is unknown. */
export function capacityOf(record: Pick<HostRecord, 'perfCores' | 'memoryGb'> | undefined, override?: number): number {
  if (override !== undefined) return override;
  if (record?.perfCores === undefined || record.memoryGb === undefined) return 1;
  return Math.max(1, Math.min(Math.floor(record.perfCores / 2), Math.floor(record.memoryGb / 8)));
}

const XCODE = /\.(?:xcworkspace|xcodeproj)$/;

const folderNames = (folder: string): string[] => {
  try {
    return readdirSync(folder);
  } catch {
    return [];
  }
};

/**
 * Whether a task needs a large machine: one of its repo keys is in `heavyRepos`, one of its labels is in `heavyLabels`,
 * or `checkout` has an Xcode workspace or project in ios/, or a project at its top. `checkout` is this machine's checkout
 * of the repo as its host record names it, never the folder the pick runs in (LLP 0004 "Machine").
 */
export function isHeavyTask(
  { repoKeys, labels }: { repoKeys: readonly string[]; labels: readonly string[] },
  { heavyRepos, heavyLabels }: Pick<DispatchSettings, 'heavyRepos' | 'heavyLabels'>,
  checkout: string | undefined,
): boolean {
  const heavy = new Set(heavyRepos.map((key) => key.toLowerCase()));
  if (repoKeys.some((key) => heavy.has(key.toLowerCase())) || labels.some((label) => heavyLabels.includes(label))) return true;
  if (checkout === undefined) return false;
  return folderNames(path.join(checkout, 'ios')).some((name) => XCODE.test(name)) || folderNames(checkout).some((name) => name.endsWith('.xcodeproj'));
}

/**
 * Why the child task of `childOf` cannot start on `target`; undefined when it can. Its questions and its retire wake reach
 * a parent on another machine only through the mailbox, so both machines need one (LLP 0004 "Offline and unreachable
 * machines").
 */
export function parentUnreachable(records: readonly HostRecord[], { slug, parent, host }: ChildOf, target: string): string | undefined {
  if (target === host) return undefined;
  const withoutMailbox = [host, target].find((each) => !hasMailbox(records.find((record) => record.host === each)));
  if (withoutMailbox === undefined) return undefined;
  return `${slug} cannot start on ${target}: its parent ${parent} runs on ${host}, and ${withoutMailbox} has no mailbox. Its questions and its retire wake could not reach the parent. Start it on ${host}.`;
}

/** The `to` time of the first away window of `host` that contains `now`, else undefined. */
export function awayUntil(host: DispatchHost | undefined, now: Date): string | undefined {
  if (host?.away === undefined || host.away.length === 0) return undefined;
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: host.timeZone,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((item) => item.type === type)?.value;
  const weekday = part('weekday')?.toLowerCase() as Weekday | undefined;
  const hour = part('hour');
  const minute = part('minute');
  if (weekday === undefined || hour === undefined || minute === undefined) return undefined;
  const time = `${hour}:${minute}`;
  return host.away.find((window) => window.days.includes(weekday) && window.from <= time && time < window.to)?.to;
}

/**
 * Twice the age at which this-host.ts writes a record again with nothing changed, so a record this old is of a machine
 * that stopped, unless it has a mailbox or the live snapshot shows its T3 environment reachable.
 */
const STALE_AFTER_MS = 48 * 3_600_000;

/** Why a machine with `memoryGb` cannot take a heavy task that needs `neededGb`; undefined when it can. */
function heavyProblem(memoryGb: number | undefined, neededGb: number): string | undefined {
  if (memoryGb === undefined) return 'no memory size in its record, needed for a heavy task';
  return memoryGb < neededGb ? `too little memory for a heavy task: ${memoryGb} GB, needs ${neededGb} GB` : undefined;
}

const loaded = (busy: number | null, capacity: number) => ({ busy, capacity, load: busy === null ? null : busy / capacity });

const ascending = (left: number, right: number): number => (left === right ? 0 : left < right ? -1 : 1);

function compareCandidates(left: MachineCandidate, right: MachineCandidate): number {
  return (
    Number(left.lowDisk) - Number(right.lowDisk) ||
    ascending(left.load ?? Infinity, right.load ?? Infinity) ||
    ascending(right.freeGb ?? -Infinity, left.freeGb ?? -Infinity) ||
    Number(right.here) - Number(left.here) ||
    byCodeUnit(left.host, right.host)
  );
}

type Selection = { candidate: MachineCandidate; pick: MachinePick };
type RemoteResult = Selection | { excluded: MachineExclusion } | { overridable: MachineAdvice };

const bySelection = (left: Selection, right: Selection): number => compareCandidates(left.candidate, right.candidate);

/** Why `record` has too little free disk, or no level to tell; undefined when its disk is fine. */
function diskProblem({ freeGb, diskWarnGb }: HostRecord): string | undefined {
  if (freeGb === undefined || diskWarnGb === undefined) return 'no disk level in its record';
  return freeGb <= diskWarnGb ? `low disk: ${freeGb} GB free, warning level ${diskWarnGb} GB` : undefined;
}

/** The repo of the task: its key, its aliases, that key and then its aliases in lowercase, and whether it has no remote. */
type TaskRepo = { key: string; aliases: readonly string[]; keys: ReadonlySet<string>; noRemote: boolean };

/** Only for the look a setup copies: a project of the repo never chooses where a thread launches. */
const isProjectOf = (repo: TaskRepo) => (project: LiveProject): boolean => project.repoKey !== null && repo.keys.has(project.repoKey.toLowerCase());

/** Where the machine of `record` gets the repo: the checkout its record names, else a clone in its repos folder; else why it cannot. */
function workspaceOn(record: HostRecord, repo: TaskRepo): Pick<ProjectSetup, 'workspaceRoot' | 'clone'> | { problem: string } {
  const checkout = checkoutNamedBy(record, [repo.key, ...repo.aliases]);
  if (checkout !== undefined) return { workspaceRoot: checkout, clone: false };
  // A key that is a path names a remote on this machine only, which the target cannot clone from.
  if (repo.noRemote || isFolderName(repo.key) || !isRepoKey(repo.key) || path.isAbsolute(repo.key)) return { problem: `${repo.key} has no remote to clone` };
  const { reposFolder } = record;
  if (reposFolder === undefined) return { problem: 'its repos folder is unknown (its ledger is older than this check, or its reposFolder setting is invalid)' };
  const folder = cloneFolder(reposFolder, repo.key);
  return folder === undefined ? { problem: `${repo.key} names no folder inside its repos folder ${reposFolder}` } : { workspaceRoot: folder, clone: true };
}

/** Whether `faviconPath` names a file inside the repo: relative, and with no `..` that climbs out of it. */
function isInsideRepo(faviconPath: string): boolean {
  const normal = path.normalize(faviconPath);
  return !path.isAbsolute(normal) && normal !== '..' && !normal.startsWith(`..${path.sep}`);
}

/**
 * The setup of the T3 project for `repo` in `environment`, at the folder workspaceOn gives the machine of `record`, with the
 * look of a project for it in another environment; else why it cannot have one.
 */
function projectSetup(record: HostRecord, environment: string | undefined, repo: TaskRepo, live: LiveData | undefined): { setup: ProjectSetup } | { problem: string } {
  const workspace = workspaceOn(record, repo);
  if ('problem' in workspace) return workspace;
  const environments = live?.environments ?? {};
  const order = new Set([...(live === undefined ? [] : [live.here]), ...Object.keys(environments).sort(byCodeUnit)]);
  const source = [...order]
    .filter((id) => id !== environment)
    .flatMap((id) => own(environments, id)?.projects ?? [])
    .find(isProjectOf(repo));
  const { title, projectIcon, faviconPath } = source ?? {};
  return {
    setup: {
      repoKey: repo.key,
      repoKeys: [...repo.keys],
      ...(workspace.clone ? { cloneUrl: cloneUrl(repo.key) } : {}),
      ...workspace,
      title: title?.trim() ? title : path.basename(repo.key),
      ...(projectIcon === undefined ? {} : { projectIcon }),
      // A path outside the repo names a file on the source machine, which the target need not have.
      ...(faviconPath && isInsideRepo(faviconPath) ? { faviconPath } : {}),
    },
  };
}

/**
 * What T3 says of the environment `id` of a machine with no mailbox: the live file's fresh reading, else the cached last
 * good one, with its time; else why the machine cannot be reached.
 */
function readingOf(id: string, live: LiveData | undefined, readings: T3Readings): { environment: LiveEnvironment; readAt?: string } | { problem: string } {
  const fresh = live === undefined ? undefined : own(live.environments, id);
  if (fresh !== undefined) return fresh.reachable ? { environment: fresh } : { problem: 'T3 link not reachable' };
  return own(readings, id) ?? { problem: live === undefined ? 'no live T3 data' : 'T3 link not reachable' };
}

/** What every remote machine is weighed by. */
type Weighing = {
  repo: TaskRepo;
  settings: DispatchSettings;
  live: LiveData | undefined;
  readings: T3Readings;
  activeClaims: ReadonlyMap<string, number>;
  records: readonly HostRecord[];
  childOf: ChildOf | undefined;
  now: Date;
  heavy: boolean;
  requires: readonly string[];
};

/**
 * The machine of `record` as a candidate and its pick; else the first reason it is left out (LLP 0004 "Machine"). Advice,
 * such as the operator's disabled flag, an away window, low disk, a full load, an Xcode list its record lacks or a T3
 * reading that is no longer fresh, still gives the pick, so that an operator who names the machine may start a task
 * there; a requirement means it cannot be reached, or the task cannot start there.
 */
function remoteSelection(record: HostRecord, { repo, settings, live, readings, activeClaims, records, childOf, now, heavy, requires }: Weighing): RemoteResult {
  const requirement = (reason: string): RemoteResult => ({ excluded: { host: record.host, reason, kind: 'requirement' } });
  const mailbox = hasMailbox(record);
  const age = now.getTime() - Date.parse(record.writtenAt);
  const reachable = mailbox || (live !== undefined && record.environment !== undefined && own(live.environments, record.environment)?.reachable === true);
  if (age > STALE_AFTER_MS && !reachable) return requirement(`stale record: written ${Math.floor(age / 3_600_000)} h ago`);
  if (record.environment === undefined) return requirement('no T3 environment id');
  const hostSettings = own(settings.hosts, record.host);
  if (hostSettings === undefined) return requirement('not in dispatch.hosts');
  const { runtimeMode } = hostSettings;
  if (runtimeMode === undefined) return requirement('no runtimeMode in dispatch.hosts');
  const reading = mailbox ? undefined : readingOf(record.environment, live, readings);
  if (reading !== undefined && 'problem' in reading) return requirement(reading.problem);
  const target = projectSetup(record, record.environment, repo, live);
  if ('problem' in target) return requirement(`no T3 project for ${repo.key}, and ${target.problem}`);
  const fit = hostFit(requires, record.xcode);
  if (fit.status === 'unmet') return requirement(fit.reason);
  const farParent = childOf === undefined ? undefined : parentUnreachable(records, childOf, record.host);
  if (farParent !== undefined) return requirement(farParent);
  const pick: RemoteMachinePick = {
    host: record.host,
    here: false,
    environmentId: record.environment,
    ...target,
    runtimeMode,
    model: settings.model,
    provider: settings.provider,
  };
  // The T3 CLI that a mailbox machine launches with counts no busy threads, so its load is its claimed tasks.
  const claimed = activeClaims.get(record.host) ?? 0;
  const busy = mailbox ? claimed : (reading?.environment.busy ?? null);
  const capacity = capacityOf(record, hostSettings.capacity);
  const away = awayUntil(hostSettings, now);
  const advice =
    (hostSettings.disabled === true ? 'disabled by the operator' : undefined) ??
    (away === undefined ? undefined : `away until ${away}`) ??
    diskProblem(record) ??
    (heavy ? heavyProblem(record.memoryGb, settings.heavyMinMemoryGb) : undefined) ??
    (fit.status === 'unknown' ? fit.reason : undefined) ??
    (reading?.readAt === undefined ? undefined : `no fresh T3 reading; last T3 reading ${reading.readAt}`) ??
    // The MCP fallback keeps today's pick, where busy threads only order the machines.
    (mailbox && claimed >= capacity ? `at capacity: ${claimed} claimed tasks of ${capacity}` : undefined);
  if (advice !== undefined) return { overridable: { pick, reason: advice, kind: 'advice' } };
  return { candidate: { host: record.host, here: false, ...loaded(busy, capacity), freeGb: record.freeGb ?? null, lowDisk: false }, pick };
}

/**
 * Why a pick of this machine for a task it does not meet by `fit` asks, or gives no machine; undefined when it meets it.
 * With a machine left out only for `advised` reasons, which may take the task all the same, it claims no more than this one.
 */
function localFitReason(fit: HostFit, advised: boolean): string | undefined {
  if (fit.status === 'met') return undefined;
  if (fit.status === 'unknown') {
    const none = advised ? '' : ', and no other machine that can take the task is known to meet what it requires';
    return `The Xcode versions of this machine cannot be checked, as its host record has no Xcode list${none}.`;
  }
  return `By its host record this machine does not meet what the task requires (${fit.reason})${advised ? '' : ', and no other machine that can take the task does'}.`;
}

/**
 * The machine for a new task: the eligible one with the lowest load, as compareCandidates orders them. When this
 * machine is disabled, lacks the memory for a `heavy` task, is in an away window, does not meet `requires` by its record,
 * or cannot reach the parent of a child, it ranks after every eligible remote, and is the pick, with a question, only
 * when no remote is eligible. A `badRequires` line ranks it last too, and the pick always asks.
 */
export function pickMachine(input: PickMachineInput): PickMachineResult {
  return weighMachines(input).picked;
}

/**
 * The machine for a new task as pickMachine picks it, or no machine when no remote is eligible and this machine fails a
 * requirement: the parent's rule or `requires`. A start there is refused even when the operator chose it (LLP 0004
 * "Machine"), so this machine is no last resort then.
 */
export function machineFor(input: PickMachineInput): PickMachineResult | NoMachine {
  const { picked, none } = weighMachines(input);
  return none ?? picked;
}

function weighMachines({
  thisHost,
  repoKey,
  aliases,
  noRemote,
  records,
  settings,
  live,
  readings = {},
  activeClaims = new Map(),
  childOf,
  now,
  heavy,
  requires = [],
  badRequires,
}: PickMachineInput): { picked: PickMachineResult; none?: NoMachine } {
  const currentLive = live !== undefined && isFresh(live.writtenAt, now) ? live : undefined;
  const localRecord = records.find((record) => record.host === thisHost);
  const localEnvironment = currentLive === undefined ? undefined : own(currentLive.environments, currentLive.here);
  const localFree = localRecord?.freeGb ?? null;
  const localWarning = localRecord?.diskWarnGb;
  const localBusy = hasMailbox(localRecord) ? (activeClaims.get(thisHost) ?? 0) : (localEnvironment?.busy ?? null);
  const local: MachineCandidate = {
    host: thisHost,
    here: true,
    ...loaded(localBusy, capacityOf(localRecord, own(settings.hosts, thisHost)?.capacity)),
    freeGb: localFree,
    lowDisk: localFree !== null && localWarning !== undefined && localFree <= localWarning,
  };
  const repo: TaskRepo = { key: repoKey, aliases, keys: new Set([repoKey, ...aliases].map((key) => key.toLowerCase())), noRemote };
  const localRuntimeMode = own(settings.hosts, thisHost)?.runtimeMode;
  const localTarget = localRecord === undefined ? { problem: 'this machine has no host record' } : projectSetup(localRecord, currentLive?.here, repo, currentLive);
  const localSelection: Selection = {
    candidate: local,
    pick: { host: thisHost, here: true, ...(localRuntimeMode === undefined ? {} : { runtimeMode: localRuntimeMode }), model: settings.model, provider: settings.provider, ...localTarget },
  };
  const eligible: Selection[] = [];
  const excluded: MachineExclusion[] = [];
  const overridable: MachineAdvice[] = [];
  const weighing: Weighing = { repo, settings, live: currentLive, readings, activeClaims, records, childOf, now, heavy, requires };

  for (const record of records) {
    if (record.host === thisHost) continue;
    const result = remoteSelection(record, weighing);
    if ('excluded' in result) excluded.push(result.excluded);
    else if ('overridable' in result) overridable.push(result.overridable);
    else eligible.push(result);
  }

  const localTooSmall = heavy && heavyProblem(localRecord?.memoryGb, settings.heavyMinMemoryGb) !== undefined;
  const localAway = awayUntil(own(settings.hosts, thisHost), now);
  const localDisabled = own(settings.hosts, thisHost)?.disabled === true;
  const localFit = hostFit(requires, localRecord?.xcode);
  const localFarParent = childOf === undefined ? undefined : parentUnreachable(records, childOf, thisHost);
  const localLast = localDisabled || localTooSmall || localAway !== undefined || localFit.status !== 'met' || localFarParent !== undefined || badRequires !== undefined;
  const selections = localLast ? [...eligible.sort(bySelection), localSelection] : [localSelection, ...eligible].sort(bySelection);
  const fallback = localLast && eligible.length === 0;
  const memory = localRecord?.memoryGb === undefined ? 'the record of this machine has no memory size' : `this machine has ${localRecord.memoryGb} GB`;
  const fitReason = localFitReason(localFit, overridable.length > 0);
  // Disabled stands alone, as for a remote: the operator turned it off, so why else it cannot take the task is noise.
  const adviceHere = localDisabled ? [`This machine is disabled by the operator (ledger hosts enable ${thisHost} turns it back on), and no other machine can take the task.`] : [
    ...(localTooSmall ? [`A heavy task needs ${settings.heavyMinMemoryGb} GB of memory, and no machine that can take it has that much: ${memory}.`] : []),
    ...(localAway !== undefined ? [`This machine is away until ${localAway} by its dispatch.hosts schedule, and no other machine can take the task.`] : []),
    ...(fitReason === undefined ? [] : [fitReason]),
  ];
  const askReasons = [...(localFarParent === undefined ? [] : [localFarParent]), ...adviceHere];
  // Asked wherever the pick falls, as ledger go refuses the task on every machine until the line is fixed.
  const badReason = badRequires === undefined ? undefined : `No machine is known to meet what the task requires: ${badRequiresText(badRequires)}`;
  const askReason = [...(fallback ? askReasons : []), ...(badReason === undefined ? [] : [badReason])].join(' ');
  const unmetHere = localFit.status === 'unmet' ? localFit.reason : undefined;
  const requirementHere = localFarParent ?? unmetHere;
  const none: NoMachine | undefined = !fallback || requirementHere === undefined ? undefined : {
    pick: null,
    reason: [localFarParent, unmetHere === undefined ? undefined : fitReason].filter((each) => each !== undefined).join(' '),
    excluded: [...excluded, { host: thisHost, reason: requirementHere, kind: 'requirement' }],
    overridable,
  };
  const picked: PickMachineResult = {
    pick: selections[0].pick,
    ask: fallback || !settings.auto || badReason !== undefined,
    ...(askReason === '' ? {} : { askReason }),
    candidates: selections.map(({ candidate }) => candidate),
    alternatives: selections.map(({ pick }) => pick),
    excluded,
    overridable,
  };
  return none === undefined ? { picked } : { picked, none };
}
