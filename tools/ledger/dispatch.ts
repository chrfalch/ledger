import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fail } from './failure.js';
import { writeAtomic } from './files.js';
import type { HostRecord } from './hosts.js';
import type { DispatchSettings, RuntimeMode } from './settings.js';
import { byCodeUnit } from './store.js';

export type LiveProject = {
  id: string;
  repoKey: string | null;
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
  busy: number | null;
  freeGb: number | null;
  lowDisk: boolean;
};

export type RemoteMachinePick = {
  host: string;
  here: false;
  environmentId: string;
  projectId: string;
  runtimeMode: RuntimeMode;
  model: string;
  provider: string;
};

export type LocalMachinePick = {
  host: string;
  here: true;
  /** The runtimeMode of dispatch.hosts for this machine; absent when that is unset. */
  runtimeMode?: RuntimeMode;
  model: string;
  provider: string;
};

export type MachinePick = RemoteMachinePick | LocalMachinePick;

export type MachineExclusion = {
  host: string;
  reason: string;
};

export type PickMachineResult = {
  pick: MachinePick;
  ask: boolean;
  candidates: MachineCandidate[];
  excluded: MachineExclusion[];
};

type PickMachineInput = {
  thisHost: string;
  repoKey: string;
  aliases: readonly string[];
  now: Date;
  records: readonly HostRecord[];
  settings: DispatchSettings;
  live?: LiveData;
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

function liveProject(value: unknown): value is LiveProject {
  if (!isObject(value)) return false;
  return isNonempty(value.id) && (value.repoKey === null || isNonempty(value.repoKey));
}

function liveEnvironment(value: unknown): value is LiveEnvironment {
  if (!isObject(value)) return false;
  const busy = value.busy;
  return typeof value.reachable === 'boolean'
    && (busy === null || (typeof busy === 'number' && Number.isInteger(busy) && busy >= 0))
    && Array.isArray(value.projects)
    && value.projects.every(liveProject);
}

export function parseLiveData(text: string, now: Date): LiveData | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isObject(value) || !isFresh(value.writtenAt, now) || !isNonempty(value.here) || !isObject(value.environments)) return undefined;
  if (!Object.values(value.environments).every(liveEnvironment)) return undefined;
  return value as LiveData;
}

const liveFile = (home: string): string => path.join(home, '.claude', 'ledger-live.json');

export function readLiveData(home: string, now: Date): LiveData | undefined {
  try {
    return parseLiveData(readFileSync(liveFile(home), 'utf8'), now);
  } catch {
    return undefined;
  }
}

/** Writes `snapshot`, the JSON of `{here, environments}` that the go hook read from T3, as the live file written `now`. */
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
  return file;
}

/** The hosts whose T3 environment a fresh live snapshot lists as not reachable. */
export function offlineHosts(records: readonly HostRecord[], live: LiveData | undefined): ReadonlySet<string> {
  if (live === undefined) return new Set();
  return new Set(records.filter(({ environment }) => environment !== undefined && own(live.environments, environment)?.reachable === false).map(({ host }) => host));
}

export const hostOfflineMessage = (slug: string, host: string): string =>
  `${slug} is active on ${host}, and ${host} is offline: its T3 environment does not answer. Nothing changed, and the task stays on ${host}. Continue it there once ${host} is back.`;

function compareCandidates(left: MachineCandidate, right: MachineCandidate): number {
  const disk = Number(left.lowDisk) - Number(right.lowDisk);
  if (disk !== 0) return disk;
  const busy = left.busy === null && right.busy === null ? 0 : (left.busy ?? Infinity) - (right.busy ?? Infinity);
  if (busy !== 0) return busy;
  const here = Number(right.here) - Number(left.here);
  return here !== 0 ? here : byCodeUnit(left.host, right.host);
}

type Selection = { candidate: MachineCandidate; pick: MachinePick };
type RemoteResult = Selection | { excluded: MachineExclusion };

function remoteSelection(
  record: HostRecord,
  repoKey: string,
  repoKeys: ReadonlySet<string>,
  settings: DispatchSettings,
  live: LiveData | undefined,
): RemoteResult {
  if (record.environment === undefined) return { excluded: { host: record.host, reason: 'no T3 environment id' } };
  const hostSettings = own(settings.hosts, record.host);
  if (hostSettings === undefined) return { excluded: { host: record.host, reason: 'not in dispatch.hosts' } };
  if (live === undefined) return { excluded: { host: record.host, reason: 'no live T3 data' } };
  const environment = own(live.environments, record.environment);
  if (environment === undefined || !environment.reachable) return { excluded: { host: record.host, reason: 'T3 link not reachable' } };
  const project = environment.projects.find((item) => item.repoKey !== null && repoKeys.has(item.repoKey.toLowerCase()));
  if (project === undefined) return { excluded: { host: record.host, reason: `no T3 project for ${repoKey}` } };
  if (record.freeGb === undefined || record.diskWarnGb === undefined) return { excluded: { host: record.host, reason: 'no disk level in its record' } };
  if (record.freeGb <= record.diskWarnGb) {
    return { excluded: { host: record.host, reason: `low disk: ${record.freeGb} GB free, warning level ${record.diskWarnGb} GB` } };
  }
  return {
    candidate: { host: record.host, here: false, busy: environment.busy, freeGb: record.freeGb, lowDisk: false },
    pick: {
      host: record.host,
      here: false,
      environmentId: record.environment,
      projectId: project.id,
      runtimeMode: hostSettings.runtimeMode,
      model: settings.model,
      provider: settings.provider,
    },
  };
}

export function pickMachine({ thisHost, repoKey, aliases, records, settings, live, now }: PickMachineInput): PickMachineResult {
  const currentLive = live !== undefined && isFresh(live.writtenAt, now) ? live : undefined;
  const localRecord = records.find((record) => record.host === thisHost);
  const localEnvironment = currentLive === undefined ? undefined : own(currentLive.environments, currentLive.here);
  const localFree = localRecord?.freeGb ?? null;
  const localWarning = localRecord?.diskWarnGb;
  const local: MachineCandidate = {
    host: thisHost,
    here: true,
    busy: localEnvironment?.busy ?? null,
    freeGb: localFree,
    lowDisk: localFree !== null && localWarning !== undefined && localFree <= localWarning,
  };
  const localRuntimeMode = own(settings.hosts, thisHost)?.runtimeMode;
  const localSelection: Selection = {
    candidate: local,
    pick: { host: thisHost, here: true, ...(localRuntimeMode === undefined ? {} : { runtimeMode: localRuntimeMode }), model: settings.model, provider: settings.provider },
  };
  const eligible: Selection[] = [];
  const excluded: MachineExclusion[] = [];
  const repoKeys = new Set([repoKey, ...aliases].map((key) => key.toLowerCase()));

  for (const record of records) {
    if (record.host === thisHost) continue;
    const result = remoteSelection(record, repoKey, repoKeys, settings, currentLive);
    if ('excluded' in result) excluded.push(result.excluded);
    else eligible.push(result);
  }

  const selections = [localSelection, ...eligible].sort((left, right) => compareCandidates(left.candidate, right.candidate));
  return { pick: selections[0].pick, ask: !settings.auto, candidates: selections.map(({ candidate }) => candidate), excluded };
}
