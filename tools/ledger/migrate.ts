import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { redacted } from './clone.js';
import { fail, Failure, NEEDS_OPERATOR, needsOperator } from './failure.js';
import { exists, holdsAnything } from './files.js';
import { fleetSettingsJson, fleetSettingsToWrite, type FleetSettings } from './fleet.js';
import { parseLedger } from './format.js';
import { hostRecordJson, hostRecordToWrite, type HostRecord } from './hosts.js';
import type { LabelColour } from './labels.js';
import { unseenMeterEvents, type MeterEvent } from './meter-log.js';
import { openStore } from './open-store.js';
import type { LedgerPaths } from './paths.js';
import { rootState } from './root.js';
import { runClock } from './run-io.js';
import { readStorage, shownSettingsFile, writeStorage, type Storage } from './settings.js';
import { loadSqlite, sqliteFile } from './sqlite-store.js';
import { HiddenMarkdown, NameTaken, wasCreatedHere, type LedgerCollection, type LedgerStore, type StoredLedger, type WrittenLedger } from './store.js';
import { syncLedgers } from './sync.js';
import { joined, plural } from './views.js';

/** `from` is the storage to copy from; by default the one the setting names. `fleetOnly` copies the fleet settings alone. */
export type MigrateOptions = { removeSource: boolean; dryRun: boolean; from?: Storage; fleetOnly?: boolean };

// A method's parameters are bivariant, so a test may pass an opener for only the storages it migrates between. With
// `readOnly`, as for a dry run, a store changes nothing: a database keeps its schema, and a git clone its pre-push hook.
type OpenStore = { open(paths: LedgerPaths, storage: Storage, readOnly?: boolean): LedgerStore }['open'];

const STORAGE_NAME: Record<Storage, string> = { file: 'file storage', sqlite: 'SQLite storage', git: 'git storage' };

// Migrate pushes once, in the foreground, after the stores are closed, so it can say whether the push got through.
const openForMigrate: OpenStore = (paths, storage, readOnly = false) => openStore(paths, storage, { backgroundSync: false, readOnly });

/**
 * The storage the setting names. When that is `to`, as after a hand-edited setting, file and SQLite storage each
 * default to the other, as they did before there was a third storage.
 */
function defaultSource(setting: Storage, to: Storage): Storage {
  if (setting !== to) return setting;
  if (to === 'git') fail('ledger store migrate: the setting already names git storage. Name the storage to copy from with --from file or --from sqlite.');
  return to === 'file' ? 'sqlite' : 'file';
}

/** The store, or undefined for a database that is not there yet, so reading it does not make one. */
const openIfThere = (paths: LedgerPaths, storage: Storage, open: OpenStore, readOnly: boolean): LedgerStore | undefined =>
  storage === 'sqlite' && !exists(sqliteFile(paths.home)) ? undefined : open(paths, storage, readOnly);

const everyLedger = (collection: LedgerCollection | undefined): StoredLedger[] => collection?.repos().flatMap((repo) => collection.list(repo)) ?? [];

const shortName = ({ repo, name }: StoredLedger): string => `${repo}/${name}`;

/** A line for each worktree that more than one of the active records `records` names, by its path as written. */
function sharedWorktrees(records: StoredLedger[]): string[] {
  const byWorktree = new Map<string, Set<string>>();
  for (const record of records) {
    const { worktree } = parseLedger(record.text).location;
    if (worktree !== undefined) byWorktree.set(worktree, (byWorktree.get(worktree) ?? new Set()).add(shortName(record)));
  }
  return [...byWorktree].filter(([, names]) => names.size > 1).map(([worktree, names]) => redacted(`  ${worktree}  ${[...names].join(', ')}`));
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * `ledger store migrate --to <storage> [--from <storage>] [--fleet-only] [--remove-source] [--dry-run]`: copies backlog and active ledgers, the
 * archive copies with their evidence, the aliases, the label colours, the host records, the meter logs and, in root mode, the fleet settings from one storage to another, reads every copy
 * back, and only then switches the setting and, with `removeSource`, removes what was copied. Exits 6 with nothing changed when the target
 * has a name to copy, and 1 when a copy fails or reads back different: then it removes every copy it made first. Prints
 * one line per step to `line`. Exits 6 before it opens the target, so no database is made, when an alias of the source
 * cannot be read. With `fleetOnly` it copies the fleet settings alone (migrateFleet), and exits 6 before it opens a store
 * when root mode is off. When git storage changed, it then pushes, and a failed push is reported, not a failure.
 * `open` is for tests.
 */
export function migrateStorage(paths: LedgerPaths, to: Storage, options: MigrateOptions, print: (text: string) => void, open: OpenStore = openForMigrate): void {
  // Lines name ledgers, and a ledger name can look like a secret.
  const line = (text: string): void => print(redacted(text));
  const setting = readStorage(paths.home);
  const from = options.from ?? defaultSource(setting, to);
  if (from === to) fail(`ledger store migrate: --from and --to both name ${STORAGE_NAME[to]}. Name two different storages.`);
  // A dry run must refuse where the real run would.
  if ((from === 'sqlite' || to === 'sqlite') && loadSqlite() === undefined) fail('ledger store migrate needs a Node version with node:sqlite: 22.13 or later, and 23.4 or later on Node 23.');
  if (options.fleetOnly && !rootState(paths.home, runClock().now()).on) needsOperator('Copying the fleet settings needs root mode. Ask the operator to run `ledger root on` in a terminal, then run this again.');
  const opened: LedgerStore[] = [];
  const keep = (store: LedgerStore | undefined): LedgerStore | undefined => (store && opened.push(store), store);
  const evidenceRoot = mkdtempSync(path.join(tmpdir(), 'ledger-migrate-'));
  try {
    const source = keep(openIfThere(paths, from, open, options.dryRun));
    // Before the target opens, as opening a database makes it.
    const unread = options.fleetOnly ? undefined : source?.aliases.problem();
    if (unread !== undefined) needsOperator(`ledger store migrate stopped, and nothing changed: not every alias of the ${STORAGE_NAME[from]} can be read. ${unread}`);
    const target = keep(options.dryRun ? openIfThere(paths, to, open, true) : open(paths, to));
    (options.fleetOnly ? migrateFleet : migrate)({ ...options, paths, from, to, setting, source, target, evidenceRoot, line });
  } finally {
    for (const store of opened) store.close?.();
    rmSync(evidenceRoot, { recursive: true, force: true });
  }
  if (!options.dryRun && (to === 'git' || (from === 'git' && options.removeSource))) pushAfterMigrate(paths, line);
}

/** The data is safe in the clone once migrate committed it, so a push that fails is only reported. */
function pushAfterMigrate(paths: LedgerPaths, line: (text: string) => void): void {
  try {
    syncLedgers(paths, line);
  } catch (error) {
    const reason = (error instanceof Error ? error.message : String(error)).split('\n')[0];
    line(`The ledgers are committed in git storage but not pushed: ${reason} Run ledger store sync to push them.`);
  }
}

type Migration = MigrateOptions & {
  paths: LedgerPaths;
  from: Storage;
  to: Storage;
  setting: Storage;
  /** Undefined for a database that is not there: it holds nothing, and a dry run does not make it. */
  source: LedgerStore | undefined;
  target: LedgerStore | undefined;
  /** Where the evidence of each archive copy is written on its way between the stores. */
  evidenceRoot: string;
  line: (text: string) => void;
};

function migrate({ paths, from, to, setting, source, target, evidenceRoot, line, removeSource, dryRun }: Migration): void {
  const backlog = everyLedger(source?.backlog);
  const active = everyLedger(source?.active);
  const archive = everyLedger(source?.archive);
  const ledgers = { backlog, active, archive };
  const evidenceCount = archive.reduce((count, { repo, name }) => count + (source?.archive.evidenceFiles(repo, name).length ?? 0), 0);
  const meters = readMeterLogs(source, STORAGE_NAME[from]);

  if (target !== undefined) {
    const conflict = (place: string, collection: LedgerCollection) => (ledger: StoredLedger) =>
      redacted(`  ${place} ${shortName(ledger)}  ${paths.tilde(collection.location(ledger.repo, ledger.name))}`);
    // A slug is one task per repo, live in the backlog or active, so a slug of one is taken by the other too.
    const conflicts = [
      ...slugPlaces.flatMap((place) =>
        slugPlaces.flatMap((taken) => ledgers[place].filter(({ repo, name }) => target[taken].has(repo, name)).map(conflict(place, target[taken]))),
      ),
      ...archive.filter(({ repo, name }) => target.archive.nameTaken(repo, name)).map(conflict('archive', target.archive)),
    ];
    if (conflicts.length > 0) {
      const summary = `ledger store migrate stopped, and nothing changed: the ${STORAGE_NAME[to]} already has ${plural(conflicts.length, 'name')} to copy. A ledger with identical text counts too.`;
      needsOperator([summary, ...conflicts].join('\n'));
    }
    const shared = sharedWorktrees([...active, ...everyLedger(target.active)]);
    if (shared.length > 0) {
      needsOperator([`ledger store migrate stopped, and nothing changed: in the ${STORAGE_NAME[to]}, more than one active task would name a worktree. Retire or fix all but one of each.`, ...shared].join('\n'));
    }
    const kept = target.aliases.read();
    const otherKeys = [...(source?.aliases.read() ?? [])].flatMap(([old, key]) => {
      const theirs = kept.get(old);
      return theirs === undefined || theirs === key ? [] : [`${old} is an alias of ${theirs}, not of ${key}`];
    });
    if (otherKeys.length > 0) needsOperator(`ledger store migrate stopped, and nothing changed: in the ${STORAGE_NAME[to]}, ${joined(otherKeys)}. An alias is never changed.`);
    const refused = target.aliases.problem();
    if (refused !== undefined) needsOperator(`ledger store migrate stopped, and nothing changed: the ${STORAGE_NAME[to]} takes no alias. ${refused} Fix or remove that alias first.`);
  }

  const act = (done: string, planned: string): string => (dryRun ? `would ${planned}` : done);
  const writing = !dryRun && source !== undefined && target !== undefined;
  line(`Migrate from ${STORAGE_NAME[from]} to ${STORAGE_NAME[to]}${dryRun ? ' · dry run, nothing changed' : ''}`);

  const hosts = source === undefined ? [] : hostsToCopy(source, target);
  // A copy changes the fleet settings every machine reads (D75), which only root mode may. Without it they are not
  // read, only looked for, so settings that cannot be read stop no copy of the ledgers.
  const root = rootState(paths.home, runClock().now()).on;
  const fleet = root && source !== undefined ? fleetToCopy(source, target) : undefined;
  const fleetLeftOut = !root && holdsFleet(source) && !holdsFleet(target);
  if (dryRun) screen(hosts, fleet, STORAGE_NAME[to]);
  let copiedMeters: CopiedMeters = { meters, late: 0 };
  if (writing) {
    const stopped = (reason: string, undone: string): string =>
      `ledger store migrate stopped: ${reason} ${undone} The setting stays "${setting}", and nothing was removed from the ${STORAGE_NAME[from]}.`;
    const kept = target.aliases.read();
    const aliases = [...source.aliases.read()].filter(([old]) => !kept.has(old));
    const registered = target.labels.read();
    const labels = [...source.labels.read()].filter(([label]) => !registered.has(label));
    copiedMeters = copyChecked(source, target, { ...ledgers, aliases, labels, hosts, fleet, meters, evidenceRoot, targetName: STORAGE_NAME[to] }, stopped);
  }
  line(`${act('copied', 'copy')} ${plural(backlog.length, 'backlog ledger')}`);
  line(`${act('copied', 'copy')} ${plural(active.length, 'active ledger')}`);
  line(`${act('copied', 'copy')} ${plural(archive.length, 'archive copy', 'archive copies')} with ${plural(evidenceCount, 'evidence file')}`);
  line(`${act('copied', 'copy')} ${plural(hosts.length, 'host record')}`);
  line(`${act('copied', 'copy')} ${plural(meters.length, 'meter log')} with ${plural(meters.reduce((count, { events }) => count + events.length, 0), 'event')}`);
  if (copiedMeters.late > 0) line(`copied ${plural(copiedMeters.late, 'meter event')} appended to the ${STORAGE_NAME[from]} while it copied`);
  if (fleet !== undefined) line(`${act('copied', 'copy')} the fleet settings`);
  else if (fleetLeftOut) {
    line(
      `${act('kept', 'keep')} the fleet settings out of the copy, as copying them needs root mode. To copy them, ask the operator to run \`ledger root on\` in a terminal, then run ledger store migrate --fleet-only --from ${from} --to ${to}${removeSource ? ' --remove-source' : ''}.`,
    );
  }
  line(`${act('checked', 'check')} that every copy reads back the same, evidence bytes included`);

  const settings = shownSettingsFile(paths.home);
  if (setting === to) line(`setting "storage" is already "${to}" in ${settings}`);
  else {
    if (!dryRun) switchStorage(paths.home, from, to, setting);
    line(`${act('switched', 'switch')} "storage" from "${setting}" to "${to}" in ${settings}`);
  }

  let removed = 'nothing';
  if (!removeSource) line(`kept the ${STORAGE_NAME[from]} as it was; --remove-source removes what was copied`);
  else {
    const wouldRemove = { backlog: backlog.length, active: active.length, archive: archive.length, hosts: hosts.length, fleet: fleet !== undefined, meters: meters.length };
    removed = removedText(writing ? remove(source, target, { ...ledgers, hosts, fleet, meters: copiedMeters.meters, evidenceRoot, targetName: STORAGE_NAME[to] }, line) : wouldRemove);
    line(`${act('removed', 'remove')} ${removed} from the ${STORAGE_NAME[from]}`);
  }

  const copied = joined([
    plural(backlog.length, 'backlog ledger'),
    plural(active.length, 'active ledger'),
    plural(archive.length, 'archive copy', 'archive copies'),
    plural(evidenceCount, 'evidence file'),
    plural(hosts.length, 'host record'),
    ...(fleet === undefined ? [] : ['the fleet settings']),
    plural(copiedMeters.meters.length, 'meter log'),
  ]);
  line(`${dryRun ? 'Would copy' : 'Copied'} ${copied}; ${dryRun ? 'would remove' : 'removed'} ${removed}.`);
}

/**
 * Copies the fleet settings as migrate does, and nothing else, to finish a migrate that ran without root mode: the
 * ledgers it copied raise no conflict, and the storage setting stays as it is.
 */
function migrateFleet({ from, to, source, target, evidenceRoot, line, removeSource, dryRun }: Migration): void {
  const [fromName, toName] = [STORAGE_NAME[from], STORAGE_NAME[to]];
  line(`Migrate the fleet settings from ${fromName} to ${toName}${dryRun ? ' · dry run, nothing changed' : ''}`);
  if (source?.fleet.read() === undefined) return line(`nothing to copy: the ${fromName} holds no fleet settings`);
  const fleet = fleetToCopy(source, target);
  if (fleet === undefined) return line(`nothing to copy: the ${toName} has fleet settings of its own, which stay`);
  const alone: Planned = { backlog: [], active: [], archive: [], aliases: [], labels: [], hosts: [], fleet, meters: [], evidenceRoot, targetName: toName };
  const writing = !dryRun && target !== undefined;
  const stopped = (reason: string, undone: string): string => `ledger store migrate stopped: ${reason} ${undone} Nothing was removed from the ${fromName}.`;
  if (writing) copyChecked(source, target, alone, stopped, { withMeters: false });
  else screen([], fleet, toName);
  line(writing ? 'copied the fleet settings and checked that they read back the same' : 'would copy the fleet settings and check that they read back the same');
  if (!removeSource) line(`kept the ${fromName} as it was; --remove-source removes what was copied`);
  else if (!writing) line(`would remove the fleet settings from the ${fromName}`);
  else if (remove(source, target, alone, line).fleet) line(`removed the fleet settings from the ${fromName}`);
}

/** Switches the setting to `to` once the copy is in it; a failure says so, as the copy is complete and the source intact. */
function switchStorage(home: string, from: Storage, to: Storage, setting: Storage): void {
  try {
    writeStorage(home, to);
  } catch (error) {
    const settings = shownSettingsFile(home);
    needsOperator(
      `ledger store migrate stopped: the copy in the ${STORAGE_NAME[to]} is complete and checked, but switching the setting failed: ${messageOf(error)}. "storage" in ${settings} still names "${setting}", and nothing was removed from the ${STORAGE_NAME[from]}. To finish, set "storage" to "${to}" in ${settings} by hand.`,
    );
  }
}

const slugPlaces = ['backlog', 'active'] as const;
const places = [...slugPlaces, 'archive'] as const;
type Copied = Record<WrittenLedger['place'], StoredLedger[]>;

/** The meter log of one task of the source, as read from it. */
type MeterCopy = { repo: string; slug: string; events: MeterEvent[] };

/** What a copy appended to the meter log of one task of the target, and what that log held before, which undo leaves it. */
type MeterWrite = { repo: string; slug: string; before: MeterEvent[]; appended: MeterEvent[] };

/**
 * What a copy wrote to the target, so a copy that stops can take it back: aliases, by old key and key, host records, the
 * fleet settings and meter events too.
 */
type Written = Copied & { aliases: [string, string][]; hosts: HostRecord[]; fleet?: FleetSettings; meters: Map<string, MeterWrite> };

/**
 * `labels` are the label colours the target lacks; one it has keeps its own colour. `hosts` are the host records it lacks,
 * and `fleet` the fleet settings, likewise. `meters` are the meter logs of the source.
 */
type Planned = Omit<Written, 'meters'> & { labels: [string, LabelColour][]; meters: MeterCopy[]; evidenceRoot: string; targetName: string };

/** The meter logs a copy took, the source's as read again once the rest was copied, and how many events it took only then. */
type CopiedMeters = { meters: MeterCopy[]; late: number };

const meterLogs = (source: LedgerStore | undefined): MeterCopy[] => source?.meter.logs().map(({ repo, slug }) => ({ repo, slug, events: source.meter.read(repo, slug) })) ?? [];

/**
 * The meter log of each task of `source`. A log that cannot be read stops the migrate before it copies anything, as its
 * events are not known, and so does one too large to read: Node throws a RangeError, ERR_FS_FILE_TOO_LARGE among them.
 */
function readMeterLogs(source: LedgerStore | undefined, sourceName: string): MeterCopy[] {
  if (source === undefined) return [];
  const read = ({ repo, slug }: { repo: string; slug: string }): MeterCopy => {
    try {
      return { repo, slug, events: source.meter.read(repo, slug) };
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      return fail(`The meter log of ${slug} in ${repo} is too large to read: ${error.message}.`);
    }
  };
  try {
    return source.meter.logs().map(read);
  } catch (error) {
    if (!(error instanceof Failure)) throw error;
    return needsOperator(`ledger store migrate stopped, and nothing changed: not every meter log of the ${sourceName} can be read. ${error.message}`);
  }
}

/** The host records of `source` that `target` lacks; one it has keeps its own, and so does the source. */
function hostsToCopy(source: LedgerStore, target: LedgerStore | undefined): HostRecord[] {
  const there = new Set(target?.hosts.list().map(({ host }) => host));
  return source.hosts.list().filter(({ host }) => !there.has(host));
}

/** The fleet settings of `source` when `target` has none; settings it has stay, and so do those of the source. */
const fleetToCopy = (source: LedgerStore, target: LedgerStore | undefined): FleetSettings | undefined => (target?.fleet.read() === undefined ? source.fleet.read() : undefined);

/** Whether `store` holds fleet settings, also when a read refuses them, as for a file that holds no fleet settings. */
function holdsFleet(store: LedgerStore | undefined): boolean {
  try {
    return store?.fleet.read() !== undefined;
  } catch (error) {
    if (error instanceof Failure) return true;
    throw error;
  }
}

/** Refuses, as the copy would, a host record or fleet settings no store may hold, so a dry run passes only where the real run would. */
function screen(hosts: HostRecord[], fleet: FleetSettings | undefined, targetName: string): void {
  try {
    for (const record of hosts) hostRecordToWrite(record);
    if (fleet !== undefined) fleetSettingsToWrite(fleet.dispatch, new Date(fleet.writtenAt));
  } catch (error) {
    fail(redacted(`ledger store migrate stopped: copying to the ${targetName} would fail: ${messageOf(error)}. Nothing changed.`));
  }
}

const evidenceFolder = (evidenceRoot: string, index: number): string => path.join(evidenceRoot, String(index));

/**
 * Copies `planned` into `target`, reads it all back, and commits it where the target commits. When any of that throws
 * or reads back different, it removes each ledger, alias, host record, fleet settings and meter event it wrote, and fails.
 * Without `withMeters` it reads no meter log of the source again, so it copies none.
 */
function copyChecked(source: LedgerStore, target: LedgerStore, planned: Planned, stopped: (reason: string, undone: string) => string, { withMeters = true } = {}): CopiedMeters {
  const written: Written = { backlog: [], active: [], archive: [], aliases: [], hosts: [], meters: new Map() };
  let copied: CopiedMeters;
  let differs: string[];
  try {
    copy(source, target, planned, written);
    // A log only grows, so an event a command appended to the source since the first read is copied too.
    const meters = withMeters ? meterLogs(source) : [];
    copied = { meters, late: appendMeters(target, meters, written) };
    differs = check(source, target, { ...planned, meters });
    // Before the setting switches or --remove-source removes anything, so a commit git storage refuses changes neither.
    // It must hold the text read from the source, not only some text: another command may change a copy after the check.
    const expected = (place: WrittenLedger['place']) => ({ repo, name, text }: StoredLedger): WrittenLedger => ({ place, repo, name, text });
    if (differs.length === 0) target.commit?.(places.flatMap((place) => planned[place].map(expected(place))));
  } catch (error) {
    const message = redacted(stopped(`copying to the ${planned.targetName} failed: ${messageOf(error)}.`, undo(target, written, planned.targetName)));
    return fail(message, error instanceof Failure && error.exitCode === NEEDS_OPERATOR ? NEEDS_OPERATOR : 1);
  }
  if (differs.length > 0) {
    const reason = `${plural(differs.length, 'copy', 'copies')} in the ${planned.targetName} read back different.`;
    fail(redacted([stopped(reason, undo(target, written, planned.targetName)), ...differs.map((what) => `  ${what}`)].join('\n')));
  }
  return copied;
}

/** Appends each log of `meters` to the target, noting in `written` what it appended and what the log held before; gives how many events it appended. */
function appendMeters(target: LedgerStore, meters: MeterCopy[], written: Written): number {
  let appended = 0;
  for (const { repo, slug, events } of meters) {
    const key = JSON.stringify([repo, slug]);
    const write = written.meters.get(key) ?? { repo, slug, before: target.meter.read(repo, slug), appended: [] };
    written.meters.set(key, write);
    const added = target.meter.append(repo, slug, events);
    write.appended.push(...added);
    appended += added.length;
  }
  return appended;
}

/**
 * A ledger is noted in `written` once its write succeeded, so a name another command took since the check is never
 * removed. An archive write that fails is noted only when this process made the copy, as it may have written half.
 */
function copy(source: LedgerStore, target: LedgerStore, planned: Planned, written: Written): void {
  // Before the ledgers, so a copy is never in the target without the alias that finds it under an old key.
  for (const [old, key] of planned.aliases) {
    target.aliases.add(old, key);
    written.aliases.push([old, key]);
  }
  for (const place of slugPlaces) {
    for (const ledger of planned[place]) {
      const { repo, name, text, mtimeMs } = ledger;
      if (!target[place].create(repo, name, text)) fail(`another command wrote ${place} ${shortName(ledger)} after the check for names already taken`);
      written[place].push(ledger);
      target[place].setModified?.(repo, name, mtimeMs);
    }
  }
  planned.archive.forEach((ledger, index) => {
    const { repo, name, text, mtimeMs } = ledger;
    const folder = evidenceFolder(planned.evidenceRoot, index);
    source.archive.copyEvidence(repo, name, folder);
    const wasFree = !target.archive.nameTaken(repo, name);
    try {
      target.archive.write(repo, name, text, exists(folder) ? folder : undefined);
    } catch (error) {
      if (!(error instanceof NameTaken) && wasFree && wasCreatedHere(target.archive.location(repo, name))) written.archive.push(ledger);
      throw error;
    }
    written.archive.push(ledger);
    target.archive.setModified?.(repo, name, mtimeMs);
  });
  for (const record of planned.hosts) {
    target.hosts.write(record);
    written.hosts.push(record);
  }
  if (planned.fleet !== undefined) {
    target.fleet.write(planned.fleet.dispatch, new Date(planned.fleet.writtenAt));
    written.fleet = planned.fleet;
  }
  appendMeters(target, planned.meters, written);
  // Last, so a copy that fails leaves no label colour behind: undo takes back none.
  target.labels.copy(planned.labels);
}

type Removal = 'removed' | 'changed' | 'hidden';

/** What `remove` did: 'changed' when it removed nothing as the ledger changed, 'hidden' when it refused one whose record hides Markdown. */
function removal(remove: () => boolean): Removal {
  try {
    return remove() ? 'removed' : 'changed';
  } catch (error) {
    if (error instanceof HiddenMarkdown) return 'hidden';
    throw error;
  }
}

const KEPT_BECAUSE: Record<Exclude<Removal, 'removed'>, string> = { changed: 'it changed after the copy', hidden: 'its record hides Markdown from before records' };

/**
 * Removes from `target` each ledger, alias, host record and fleet settings in `written`. A backlog or active ledger another command changed since the
 * copy stays, and so does a copy whose record hides Markdown. Says what it did, as a sentence.
 */
function undo(target: LedgerStore, written: Written, targetName: string): string {
  try {
    const outcomes = [
      ...slugPlaces.flatMap((place) =>
        written[place].filter(({ repo, name }) => target[place].has(repo, name)).map((ledger) => [`${place} ${shortName(ledger)}`, removal(() => target[place].remove(ledger.repo, ledger.name, ledger.text))] as const),
      ),
      ...written.archive.filter(({ repo, name }) => target.archive.has(repo, name)).map((ledger) => [`archive ${shortName(ledger)}`, removal(() => target.archive.remove(ledger.repo, ledger.name))] as const),
      ...(written.fleet === undefined ? [] : [['the fleet settings', removal(() => target.fleet.remove(written.fleet))] as const]),
    ];
    const kept = (outcome: Removal): string[] => outcomes.flatMap(([what, done]) => (done === outcome ? [what] : []));
    const [changed, hidden] = [kept('changed'), kept('hidden')];
    for (const [old, key] of written.aliases) target.aliases.remove(old, key);
    for (const { host } of written.hosts) target.hosts.remove(host);
    for (const { repo, slug, before, appended } of written.meters.values()) {
      if (appended.length === 0) continue;
      target.meter.remove(repo, slug, appended);
      // An answer the copy appended takes out with it the question it answers, which the log may have held before.
      target.meter.append(repo, slug, before);
    }
    const except = [
      ...(changed.length > 0 ? [`${joined(changed)}, which another command changed after the copy`] : []),
      ...hidden.map((what) => `${what}, whose record hides Markdown from before records`),
    ];
    if (except.length > 0) return `The copies it made in the ${targetName} were removed again, except ${except.join(', and ')}.`;
    return `Every copy it made in the ${targetName} was removed again.`;
  } catch (error) {
    return `Removing the copies it made failed too, so some stay in the ${targetName}: ${messageOf(error)}.`;
  }
}

/** What reads back from `target` unlike the source: a ledger's text, an evidence tree or file, or a label colour. */
function check(source: LedgerStore, target: LedgerStore, planned: Planned): string[] {
  const differs: string[] = [];
  const { archive, evidenceRoot } = planned;
  for (const place of slugPlaces) {
    for (const ledger of planned[place]) if (target[place].read(ledger.repo, ledger.name)?.text !== ledger.text) differs.push(`${place} ${shortName(ledger)}`);
  }
  const registered = target.labels.read();
  for (const [label, { colour, firstUsed }] of planned.labels) {
    const copied = registered.get(label);
    if (copied?.colour !== colour || copied.firstUsed !== firstUsed) differs.push(`label ${label}`);
  }
  for (const record of planned.hosts) {
    const copied = target.hosts.read(record.host);
    if (copied === undefined || hostRecordJson(copied) !== hostRecordJson(record)) differs.push(`host ${record.host}`);
  }
  for (const { repo, slug, events } of planned.meters) {
    if (unseenMeterEvents(target.meter.read(repo, slug), events).length > 0) differs.push(`meter log of ${slug} in ${repo}`);
  }
  if (planned.fleet !== undefined) {
    const copied = target.fleet.read();
    if (copied === undefined || fleetSettingsJson(copied) !== fleetSettingsJson(planned.fleet)) differs.push('fleet settings');
  }
  archive.forEach((ledger, index) => {
    const { repo, name } = ledger;
    const folder = evidenceFolder(evidenceRoot, index);
    const expected = holdsAnything(folder) ? 'same' : 'none';
    const files = source.archive.evidenceFiles(repo, name);
    const sameFiles =
      files.join('\n') === target.archive.evidenceFiles(repo, name).join('\n') &&
      files.every((file) => {
        const [copied, original] = [target.archive.readEvidence(repo, name, file), source.archive.readEvidence(repo, name, file)];
        return copied !== undefined && original !== undefined && copied.equals(original);
      });
    if (target.archive.read(repo, name)?.text !== ledger.text) differs.push(`archive ${shortName(ledger)}`);
    else {
      const states = [source, target].map((store) => store.archive.evidenceState(repo, name, folder));
      if (states.some((state) => state !== expected) || !sameFiles) differs.push(`evidence of ${shortName(ledger)}`);
    }
  });
  return differs;
}

type Removed = { backlog: number; active: number; archive: number; hosts: number; fleet: boolean; meters: number };

/**
 * Removes from `source` the ledgers, archive copies, host records, fleet settings and meter events that were copied and checked. A ledger or archive
 * copy that changed since the copy stays, evidence included, and so does a meter log that holds an event appended since, or
 * one the target, read again, lacks: another writer may have changed the target after the check.
 */
function remove(source: LedgerStore, target: LedgerStore, planned: Pick<Planned, WrittenLedger['place'] | 'hosts' | 'fleet' | 'meters' | 'evidenceRoot' | 'targetName'>, line: (text: string) => void): Removed {
  const { archive, evidenceRoot } = planned;
  const removed = { backlog: 0, active: 0, archive: 0, hosts: 0, fleet: false, meters: 0 };
  for (const place of slugPlaces) {
    for (const ledger of planned[place]) {
      // Another session may have written to it since the copy; that text is in no copy, so it stays.
      if (!source[place].has(ledger.repo, ledger.name)) {
        line(`${place} ${shortName(ledger)} is already gone from the source`);
        continue;
      }
      const done = removal(() => source[place].remove(ledger.repo, ledger.name, ledger.text));
      if (done === 'removed') removed[place]++;
      else line(`kept ${place} ${shortName(ledger)} in the source: ${KEPT_BECAUSE[done]}`);
    }
  }
  archive.forEach((copy, index) => {
    if (!source.archive.nameTaken(copy.repo, copy.name)) return line(`archive ${shortName(copy)} is already gone from the source`);
    // Checked against what was copied, as another command may have changed the copy or its evidence since.
    const done = removal(() => source.archive.remove(copy.repo, copy.name, { text: copy.text, evidence: evidenceFolder(evidenceRoot, index) }));
    if (done === 'removed') removed.archive++;
    else line(`kept archive ${shortName(copy)} in the source: ${KEPT_BECAUSE[done]}`);
  });
  for (const { host } of planned.hosts) {
    source.hosts.remove(host);
    removed.hosts++;
  }
  if (planned.fleet !== undefined) {
    removed.fleet = source.fleet.remove(planned.fleet);
    if (!removed.fleet) line(`kept the fleet settings in the source: ${KEPT_BECAUSE.changed}`);
  }
  for (const { repo, slug, events } of planned.meters) {
    if (targetHolds(target, repo, slug, events) &&source.meter.remove(repo, slug, events)) removed.meters++;
    else line(`kept the meter log of ${slug} in ${repo} in the source: it holds what the ${planned.targetName} does not`);
  }
  return removed;
}

/** A target log that cannot be read counts as not holding the events, so the source keeps its copy. */
function targetHolds(target: LedgerStore, repo: string, slug: string, events: MeterEvent[]): boolean {
  try {
    return unseenMeterEvents(target.meter.read(repo, slug), events).length === 0;
  } catch {
    return false;
  }
}

const removedText =({ backlog, active, archive, hosts, fleet, meters }: Removed): string =>
  joined([
    plural(backlog, 'backlog ledger'),
    plural(active, 'active ledger'),
    plural(archive, 'archive copy', 'archive copies'),
    plural(hosts, 'host record'),
    ...(fleet ? ['the fleet settings'] : []),
    plural(meters, 'meter log'),
  ]);
