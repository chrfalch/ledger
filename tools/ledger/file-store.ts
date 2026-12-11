import { closeSync, constants, cpSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, utimesSync, writeFileSync, type Dirent, type Stats } from 'node:fs';
import path from 'node:path';
import { fail, Failure } from './failure.js';
import { createFile, folderEntries, holdsAnything, isEntryName, isFolder, isReadableFile, isTaken, moveAside, putBack, readText, readTimedText, sameTree, treeEntries, writeAtomic, type TimedText } from './files.js';
import { fleetSettingsIn, fleetSettingsToWrite, stillHolds, type FleetSettings } from './fleet.js';
import { checkedHost, hostRecordToWrite, parseHostRecord, type HostRecord } from './hosts.js';
import { isLabel, labelColourJson, newLabelColours, parseLabelColour, type LabelColour } from './labels.js';
import { withLock } from './lock.js';
import { checkedMeterEvents, heldBy, lineEvent, meterLine, meterLogEvents, unseenMeterEvents } from './meter-log.js';
import type { LedgerPaths } from './paths.js';
import { isHostLabel, ownHosts, validHost } from './settings.js';
import { parseRecord, readStoredRecord, recordJson, recordToWrite, renderRecord, type StoredRecord } from './record.js';
import { byCodeUnit, checkedAliases, findWorktree, isAsChecked, NameTaken, needsAlias, noteCreated, readable, refuseHiddenMarkdown, resolvedWorktree, type Archive, type Backlog, type Fleet, type Hosts, type Labels, type LedgerCollection, type LedgerStore, type MeterLog, type StoredLedger } from './store.js';
import { pauseForTest } from './wait.js';

/**
 * The folder of a repo key: URI-encoded, so a key is one folder. A key without a slash is an old folder-name key, which
 * no D10 key is, and keeps its folder's name as it was, so the conversion finds every such folder; one that would not
 * stay one folder, such as .. or a name with a \, fails.
 */
export function folderOf(repo: string): string {
  if (repo.includes('/')) return encodeURIComponent(repo);
  if (!isEntryName(repo) || repo.includes('\0')) fail(`"${repo}" is no repo key, so it names no folder of the store.`);
  return repo;
}

/** The entries of the alias map, none without one; undefined for a map that cannot be read. */
function aliasEntries(aliases: string): [string, unknown][] | undefined {
  let text: string;
  try {
    text = readText(aliases);
  } catch (error) {
    return code(error) === 'ENOENT' || code(error) === 'ENOTDIR' ? [] : undefined;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? Object.entries(parsed) : undefined;
  } catch {
    return undefined;
  }
}

export const readFileAliases = (file: string): Map<string, string> => checkedAliases(aliasEntries(file) ?? []).aliases;

/** A folder that is exactly the encoding of a key with a slash names that key; any other is an old folder-name key. */
export function repoOf(folder: string): string {
  try {
    const key = decodeURIComponent(folder);
    return key.includes('/') && encodeURIComponent(key) === folder ? key : folder;
  } catch {
    return folder;
  }
}

/** `name`, which a ledger or its evidence takes in a repo folder, unless it would name another entry or the folder itself. */
const entryName = (name: string): string =>
  isEntryName(name) ? name : fail(`"${name}" cannot name a ledger or its evidence. A name is not empty, not . or .., and holds no / or \\.`);

const code = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;

/** Runs `move` into the repo folder `folder`. A move that throws or moves nothing takes away the folder when it made it. */
function into(folder: string, move: () => boolean): boolean {
  const made = mkdirSync(folder, { recursive: true }) !== undefined;
  let moved = false;
  try {
    moved = move();
  } finally {
    if (made && !moved) {
      try {
        rmdirSync(folder);
      } catch {
        // Not empty: an archive copy moved and its evidence did not, which the next move of that copy finishes.
      }
    }
  }
  return moved;
}

/**
 * After a move, removes the repo folder it left when that is empty, so repos() no longer lists the repo, as with a
 * database. Not inside the move, whose lock file sits in that folder.
 */
function leaving(folder: string, moved: boolean): boolean {
  try {
    if (moved) rmdirSync(folder);
  } catch {
    // The ledger moved all the same: a folder that stays, as one that is not empty or sits in a read-only folder, holds none.
  }
  return moved;
}

const RECORD = '.json';
const MARKDOWN = '.md';

/** The name a ledger file `file` holds, when it is one: <name>.json for a task record, <name>.md from before records. */
function ledgerName(file: string, legacyMarkdown: boolean): string | undefined {
  const extension = file.endsWith(RECORD) ? RECORD : legacyMarkdown && file.endsWith(MARKDOWN) ? MARKDOWN : undefined;
  const name = extension && file.slice(0, -extension.length);
  return name && isEntryName(name) ? name : undefined;
}

const storedIn = (file: string, text: string): StoredRecord => (file.endsWith(RECORD) ? readStoredRecord(text, file) : { record: parseRecord(text) });

/** The text a ledger file gives the store: a record rendered to Markdown, as every store reads it. */
const renderedFile = (file: string, text: string): string => renderRecord(storedIn(file, text).record);

/** The created time the record at `file` keeps, for a write over it to keep too; undefined when it keeps none or cannot be read. */
export function keptCreated(file: string): string | undefined {
  try {
    return readStoredRecord(readText(file), file).created;
  } catch {
    // A record that cannot be read, such as one a git conflict left, is replaced all the same, as before.
    return undefined;
  }
}

/**
 * The Markdown at `file`, with what a record made in its place keeps of it: its birth time as `created`, as macOS cannot
 * set the birth time of the new file, and its mode, which the umask would set otherwise. Undefined when it is no
 * readable file.
 */
function markdownToReplace(file: string): (TimedText & { created: string; mode: number }) | undefined {
  const found = readTimedText(file);
  return found && { ...found, created: new Date(found.birthtimeMs).toISOString(), mode: lstatSync(file).mode };
}

/**
 * Runs `work` holding the lock of a ledger's record, then that of its Markdown. A writer from before records locks the
 * Markdown alone, so whatever converts or replaces the Markdown holds both, and never removes an edit it did not read.
 */
const withLedgerLocks = <T>({ record, markdown }: { record: string; markdown: string }, work: () => T): T => withLock(record, () => withLock(markdown, work));

/**
 * Runs `work` holding the lock of each of `files`, in the order of their paths, which every caller keeps: a ledger's
 * record comes before its Markdown, as in withLedgerLocks. Two moves, or a move and a write, wait for each other, and
 * never in a cycle; a lock that stays taken past the wait of withLock fails the command, which lets go of the others.
 */
const withLocks = <T>(files: string[], work: () => T): T => [...new Set(files)].sort(byCodeUnit).reduceRight<() => T>((inner, file) => () => withLock(file, inner), work)();

/**
 * The entries of a folder of `holding`, none when there is none; it fails for one that cannot be read, whose entries
 * would pass for none. Other repos can still be listed when repair needs a strict read of this one.
 */
function readableEntries(folder: string, holding: 'ledgers' | 'evidence folders' = 'ledgers'): Dirent[] {
  try {
    return readdirSync(folder, { withFileTypes: true });
  } catch (error) {
    if (code(error) === 'ENOENT' || code(error) === 'ENOTDIR') return [];
    return fail(`${folder} cannot be read, so the ${holding} in it are not known: ${(error as Error).message}`);
  }
}

/**
 * A collection of ledger files, and the two files a ledger may be: its record, and its Markdown from before records,
 * which the record hides while both are there.
 */
type FileCollection = LedgerCollection & { files: (repo: string, name: string) => { record: string; markdown: string }; hidesMarkdown: (repo: string, name: string) => boolean };

/**
 * Ledgers as files <root>/<repo folder>/<name>.json, each a task record. A <name>.md from before records is read as well,
 * while there is no <name>.json, and a write replaces it. A ledger is a readable regular file, never a symbolic link; a
 * repo is a folder, through a symbolic link or not. A file such as `...md`, whose name would be `..`, is no ledger.
 */
function collection(root: string, legacyMarkdown = true): FileCollection {
  const repoLocation = (repo?: string): string => (repo === undefined ? root : path.join(root, folderOf(repo)));
  const files = (repo: string, name: string) => {
    const base = path.join(repoLocation(repo), entryName(name));
    return { record: `${base}${RECORD}`, markdown: `${base}${MARKDOWN}` };
  };
  /** The file there is: the record, else the Markdown, else where the record would be. */
  const location = (repo: string, name: string): string => {
    const { record, markdown } = files(repo, name);
    return !legacyMarkdown || isTaken(record) || !isTaken(markdown) ? record : markdown;
  };
  const read = (repo: string, name: string): StoredLedger | undefined => {
    const file = location(repo, name);
    const found = readTimedText(file);
    if (found === undefined) return undefined;
    const { record, created } = storedIn(file, found.text);
    const birthtimeMs = created === undefined ? found.birthtimeMs : Date.parse(created);
    return { repo, name, location: file, mtimeMs: found.mtimeMs, birthtimeMs, text: renderRecord(record), ...(file.endsWith(RECORD) ? { record } : {}) };
  };
  const hidesMarkdown = (repo: string, name: string): boolean => {
    const { record, markdown } = files(repo, name);
    return legacyMarkdown && isTaken(record) && isTaken(markdown);
  };
  // As before records, by <name>.md: fix-login comes before fix. A folder is no ledger, such as the evidence of an
  // archive copy whose name ends in .md.
  const names = (repo: string, entries = folderEntries): string[] => {
    const files = entries(repoLocation(repo)).filter((entry) => !entry.isDirectory());
    return [...new Set(files.flatMap(({ name }) => ledgerName(name, legacyMarkdown) ?? []))].sort((a, b) => byCodeUnit(`${a}${MARKDOWN}`, `${b}${MARKDOWN}`));
  };
  return {
    location,
    repoLocation,
    files,
    hidesMarkdown,
    repos: () =>
      folderEntries(root)
        .map(({ name }) => name)
        .filter((name) => isFolder(path.join(root, name)))
        .map(repoOf)
        .sort(byCodeUnit),
    checkRepos: () => void readableEntries(root),
    list: (repo) => names(repo).flatMap((name) => readable(() => read(repo, name)) ?? []),
    unreadable: (repo) => names(repo, readableEntries).filter((name) => readable(() => read(repo, name)) === undefined),
    read,
    has: (repo, name) => isReadableFile(location(repo, name)),
    setModified: (repo, name, mtimeMs) => {
      const time = new Date(mtimeMs);
      withLock(files(repo, name).record, () => utimesSync(location(repo, name), time, time));
    },
    ...(legacyMarkdown && {
      markdownNames: (repo) => names(repo).filter((name) => location(repo, name) === files(repo, name).markdown && isReadableFile(files(repo, name).markdown)),
      hiddenMarkdown: (repo) => names(repo).filter((name) => hidesMarkdown(repo, name)),
      markdownText: (repo, name) => {
        const { record, markdown } = files(repo, name);
        return isTaken(record) ? undefined : readTimedText(markdown)?.text;
      },
      toRecord: (repo, name) => {
        const { record, markdown } = files(repo, name);
        return withLedgerLocks({ record, markdown }, () => {
          const found = isTaken(record) ? undefined : markdownToReplace(markdown);
          if (found === undefined) return false;
          if (!createFile(record, recordJson(recordToWrite(found.text, markdown), found.created), found.mode)) return false;
          // In seconds, not a Date, which would cut the time to whole milliseconds.
          utimesSync(record, found.mtimeMs / 1000, found.mtimeMs / 1000);
          rmSync(markdown);
          return true;
        });
      },
    }),
  };
}

/**
 * Where a file store keeps its parts. The evidence of the archive copy `name` of `repo` is the folder
 * <evidence>/<repo folder>/<name>/.
 */
export type FileRoots = { backlog: string; active: string; archive: string; evidence: string; registry: string; aliases: string; labels: string; hosts: string; fleet: string; meter: string };

/** The host records as a folder that holds `<host>.json` for each host, so that two machines that sync it never write one file. */
export function hostFolder(folder: string): Hosts {
  const checkedFolder = (): string =>
    lstatSync(folder, { throwIfNoEntry: false })?.isSymbolicLink() ? fail(`${folder} is a symbolic link, so ledger reads and writes no host record through it. Replace it with a folder.`) : folder;
  const fileOf = (host: string): string => path.join(checkedFolder(), `${checkedHost(host)}.json`);
  /** The record of `host` in `file`; none for a file that is no plain file, as a symbolic link could point anywhere. */
  const recordIn = (file: string, host: string): HostRecord | undefined => {
    let text: string;
    try {
      if (!lstatSync(file).isFile()) return undefined;
      text = readText(file);
    } catch {
      return undefined;
    }
    const record = parseHostRecord(text);
    return record?.host === host ? record : undefined;
  };
  return {
    list: () =>
      folderEntries(checkedFolder())
        .flatMap((entry) => {
          const host = entry.name.replace(/\.json$/, '');
          const record = host !== entry.name && isHostLabel(host) ? recordIn(path.join(folder, entry.name), host) : undefined;
          return record === undefined ? [] : [record];
        })
        .sort((a, b) => byCodeUnit(a.host, b.host)),
    read: (host) => recordIn(fileOf(host), host),
    write: (record) => {
      const text = hostRecordToWrite(record);
      const file = fileOf(record.host);
      mkdirSync(folder, { recursive: true });
      writeAtomic(file, text);
    },
    remove: (host) => rmSync(fileOf(host), { force: true }),
  };
}

/**
 * The fleet settings as one file, never read through a symbolic link, which could point anywhere. Every write holds the
 * lock of the file, a plain write too, so none comes between the read and the write of an update.
 */
export function fleetFile(file: string): Fleet {
  const text = (): string | undefined => {
    const entry = lstatSync(file, { throwIfNoEntry: false });
    if (entry === undefined) return undefined;
    if (!entry.isFile()) fail(`${file} is no plain file, so ledger reads no fleet settings from it. Replace it with a file.`);
    return readText(file);
  };
  const read = (): FleetSettings | undefined => fleetSettingsIn(text(), file);
  const write = (dispatch: unknown, now: Date): void => {
    const settings = fleetSettingsToWrite(dispatch, now);
    mkdirSync(path.dirname(file), { recursive: true });
    writeAtomic(file, settings);
  };
  return {
    location: () => file,
    read,
    write: (dispatch, now) => withLock(file, () => write(dispatch, now)),
    update: (change, now) =>
      withLock(file, () => {
        const dispatch = change(read());
        write(dispatch, now);
        return dispatch;
      }),
    remove: (expected) =>
      withLock(file, () => {
        if (!stillHolds(text, expected)) return false;
        rmSync(file, { force: true });
        return true;
      }),
  };
}

/**
 * The label registry as a folder that holds `<label>.json` for each label. One file a label, so two machines that sync the
 * folder, as git storage does, only ever both write the file of a label both first used at once.
 */
export function labelFolder(folder: string): Labels {
  const entryOf = (file: string): LabelColour | undefined => {
    try {
      return parseLabelColour(readText(file));
    } catch {
      return undefined;
    }
  };
  const read = (): Map<string, LabelColour> =>
    new Map(
      folderEntries(folder).flatMap((entry): [string, LabelColour][] => {
        const label = entry.name.replace(/\.json$/, '');
        const colour = entry.isFile() && label !== entry.name && isLabel(label) ? entryOf(path.join(folder, entry.name)) : undefined;
        return colour === undefined ? [] : [[label, colour]];
      }),
    );
  const write = (added: readonly (readonly [string, LabelColour])[]): void => {
    if (added.length > 0) mkdirSync(folder, { recursive: true });
    for (const [label, colour] of added) writeAtomic(path.join(folder, `${label}.json`), labelColourJson(colour));
  };
  return {
    read,
    register: (labels, firstUsed) => withLock(folder, () => write(newLabelColours(read(), labels, firstUsed))),
    copy: (entries) =>
      withLock(folder, () => {
        const kept = read();
        write([...entries].filter(([label]) => !kept.has(label)));
      }),
  };
}

const METER_LOG = '.jsonl';
const NOT_THROUGH = 'so ledger reads and writes no meter log through it';

/** The meter log of the task `slug` of `repo` in the folder of meter logs `root`: by repo key and slug alone, wherever its record is. */
export const meterLogFile = (root: string, repo: string, slug: string): string => path.join(root, folderOf(repo), `${entryName(slug)}${METER_LOG}`);

const unreadableFolder = (folder: string, error: unknown): never => fail(`${folder} cannot be read, so the meter logs in it are not known: ${(error as Error).message}`);
const unreadableLog = (file: string, error: unknown): never => fail(`${file} cannot be read, so its meter events are not known: ${(error as Error).message}`);
const noPlainLog = (file: string): never => fail(`${file} is no plain file, ${NOT_THROUGH}.`);

/**
 * Whether `folder`, the folder of meter logs or a repo folder in it, is there. A Failure for a symbolic link or anything
 * else but a folder, as a log read or written through it could be anywhere.
 */
function hasMeterFolder(folder: string): boolean {
  let found: Stats | undefined;
  try {
    found = lstatSync(folder, { throwIfNoEntry: false });
  } catch (error) {
    return unreadableFolder(folder, error);
  }
  if (found?.isSymbolicLink()) fail(`${folder} is a symbolic link, ${NOT_THROUGH}. Replace it with a folder.`);
  if (found !== undefined && !found.isDirectory()) fail(`${folder} is no folder, ${NOT_THROUGH}.`);
  return found !== undefined;
}

/** The entries of the folder of meter logs or a repo folder in it; a Failure when it cannot be read, which is not empty. */
function meterEntries(folder: string): Dirent[] {
  try {
    return readdirSync(folder, { withFileTypes: true });
  } catch (error) {
    return unreadableFolder(folder, error);
  }
}

/** The text of the meter log `file` in the folder of meter logs `root`, empty when there is none. */
function logText(root: string, file: string): string {
  if (!hasMeterFolder(root) || !hasMeterFolder(path.dirname(file))) return '';
  let descriptor: number;
  try {
    // A link put in place of the log is never followed, and a FIFO there does not block the open.
    descriptor = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (code(error) === 'ENOENT') return '';
    return code(error) === 'ELOOP' ? noPlainLog(file) : unreadableLog(file, error);
  }
  try {
    if (!fstatSync(descriptor).isFile()) noPlainLog(file);
    return readFileSync(descriptor, 'utf8');
  } catch (error) {
    if (error instanceof Failure) throw error;
    return unreadableLog(file, error);
  } finally {
    closeSync(descriptor);
  }
}

/** Appends `text` to the meter log `file`, which it makes when it is not there, never through a symbolic link. */
function appendToLog(file: string, text: string): void {
  let descriptor: number;
  try {
    descriptor = openSync(file, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    return code(error) === 'ELOOP' ? noPlainLog(file) : fail(`${file} cannot be written, so no meter event was added: ${(error as Error).message}`);
  }
  try {
    writeFileSync(descriptor, text);
  } finally {
    closeSync(descriptor);
  }
}

/** Meter logs as a folder that holds <repo folder>/<slug>.jsonl, one JSON Lines file a task, to which each append adds lines. */
export function meterFolder(root: string): MeterLog {
  const linesOf = (file: string): string[] => logText(root, file).split('\n');
  return {
    read: (repo, slug) => meterLogEvents(linesOf(meterLogFile(root, repo, slug))),
    append: (repo, slug, events) => {
      const checked = checkedMeterEvents(events);
      if (checked.length === 0) return [];
      const file = meterLogFile(root, repo, slug);
      for (const folder of [root, path.dirname(file)]) if (!hasMeterFolder(folder)) mkdirSync(folder, { recursive: true });
      return withLock(file, () => {
        const text = logText(root, file);
        const added = unseenMeterEvents(meterLogEvents(text.split('\n')), checked);
        if (added.length === 0) return [];
        pauseForTest();
        // After a line a write cut short, which reads leave out, so the first line added is not joined to it.
        appendToLog(file, (text === '' || text.endsWith('\n') ? '' : '\n') + added.map(meterLine).join(''));
        return added;
      });
    },
    remove: (repo, slug, events) => {
      const held = heldBy(checkedMeterEvents(events));
      const file = meterLogFile(root, repo, slug);
      const folder = path.dirname(file);
      if (!hasMeterFolder(root) || !hasMeterFolder(folder)) return true;
      const gone = withLock(file, () => {
        const lines = linesOf(file).filter((line) => line !== '');
        const kept = lines.filter((line) => {
          const event = lineEvent(line);
          return event === undefined || !held(event);
        });
        if (kept.length === 0) rmSync(file, { force: true });
        else if (kept.length < lines.length) writeAtomic(file, kept.map((line) => `${line}\n`).join(''));
        return kept.length === 0;
      });
      return leaving(folder, gone);
    },
    logs: () =>
      (hasMeterFolder(root) ? meterEntries(root) : [])
        .filter((entry) => !entry.isFile() && hasMeterFolder(path.join(root, entry.name)))
        .flatMap(({ name: folder }) =>
          meterEntries(path.join(root, folder)).flatMap((entry) => {
            const slug = entry.name.slice(0, -METER_LOG.length);
            if (!entry.name.endsWith(METER_LOG) || !isEntryName(slug)) return [];
            if (!entry.isFile()) noPlainLog(path.join(root, folder, entry.name));
            return [{ repo: repoOf(folder), slug }];
          }),
        )
        .sort((a, b) => byCodeUnit(a.repo, b.repo) || byCodeUnit(a.slug, b.slug)),
  };
}

/**
 * A move between repo folders, on one disk, links a ledger file at the target and then removes it from the source, and
 * renames an evidence folder. `link`, `rename` and `device` are for tests, to act out a folder on another disk.
 */
export type FileStoreOptions = { link?: (existing: string, to: string) => void; rename?: (from: string, to: string) => void; device?: (file: string) => number };

/**
 * The ledger store as files under ~/.claude, in the layout the ledger plugin and the old scripts read: evidence sits next
 * to its archive copy.
 */
export function fileStore(paths: LedgerPaths, options: FileStoreOptions = {}): LedgerStore {
  return { ...fileStoreAt(fileStoreRoots(paths), options), host: validHost(paths.home), ownHosts: ownHosts(paths.home) };
}

/** Where the file store under ~/.claude keeps its ledgers, old task list, aliases, label colours, host records, fleet settings and meter logs. */
export function fileStoreRoots({ home }: LedgerPaths): FileRoots {
  const claude = path.join(home, '.claude');
  const archive = path.join(claude, 'ledger-archive');
  return {
    backlog: path.join(claude, 'ledger-backlog'),
    active: path.join(claude, 'ledger-active'),
    archive,
    evidence: archive,
    registry: path.join(claude, 'ledgers.json'),
    aliases: path.join(claude, 'ledger-aliases.json'),
    labels: path.join(claude, 'ledger-labels'),
    // Not ledger-hosts: ~/.claude/ledger-hosts.json is the list of this machine's own host labels, which is never synced.
    hosts: path.join(claude, 'ledger-host-records'),
    fleet: path.join(claude, 'ledger-fleet-settings.json'),
    meter: path.join(claude, 'ledger-meter'),
  };
}

/**
 * The ledger store as files under `roots`. A backlog write over a ledger that is a symbolic link replaces the link with
 * a file; the file it pointed to keeps its old text.
 */
export function fileStoreAt(roots: FileRoots, { link = linkSync, rename = renameSync, device = (file) => statSync(file).dev }: FileStoreOptions = {}): LedgerStore {
  const archive = collection(roots.archive);
  const evidenceRoot = collection(roots.evidence);
  const orphanNames = (repo: string, entries: Dirent[]): string[] =>
    entries.filter((entry) => entry.isDirectory() && isEntryName(entry.name) && !isTaken(archive.location(repo, entry.name))).map(({ name }) => name);
  /** The disk of `folder`, else of the nearest folder above it that exists, where a move makes the missing ones. */
  const diskOf = (folder: string): number => (isTaken(folder) || path.dirname(folder) === folder ? device(folder) : diskOf(path.dirname(folder)));
  const acrossDisks = (files: string[], folder: string): boolean => files.some((file) => isTaken(file) && device(file) !== diskOf(folder));
  const filesOf = (ledgers: FileCollection, repo: string, name: string, legacyMarkdown = true): string[] => {
    const { record, markdown } = ledgers.files(repo, name);
    return legacyMarkdown ? [record, markdown] : [record];
  };
  /** Fails when a file of the ledger is a symbolic link, whose link at another repo could lead elsewhere from there. */
  const refuseSymbolic = (ledgers: FileCollection, repo: string, name: string, legacyMarkdown = true): void => {
    const symbolic = filesOf(ledgers, repo, name, legacyMarkdown).find((file) => lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink());
    if (symbolic !== undefined) fail(`${symbolic} is a symbolic link, so ${name} cannot be moved. Replace it with the file it leads to, then move it again.`);
  };
  /**
   * Whether a move of the ledger to `to` stopped between linking its files there and removing them from `repo`: each
   * file at `to` is a link of the one under `repo`, or each file left under `repo` is, as when it stopped between its
   * removals. Anything else at `to` is another ledger.
   */
  const movedHalfway = (ledgers: FileCollection, repo: string, name: string, to: string, legacyMarkdown = true): boolean => {
    const [from, target] = [filesOf(ledgers, repo, name, legacyMarkdown), filesOf(ledgers, to, name, legacyMarkdown)];
    const linked = (index: number): boolean => linkOf(from[index], target[index]) !== undefined;
    const [there, left] = [target, from].map((files) => files.flatMap((file, index) => (isTaken(file) ? [index] : [])));
    return there.length > 0 && left.length > 0 && (there.every(linked) || left.every(linked));
  };
  const { registry, aliases } = roots;
  const damaged = `${aliases} is not a JSON object of repo aliases`;
  const evidenceOf = (repo: string, name: string): string => path.join(evidenceRoot.repoLocation(repo), entryName(name));
  /** The evidence folder to copy or remove; a symbolic link at it, its repo folder or the evidence root fails, as each leads outside it. */
  const evidenceToChange = (repo: string, name: string): string => {
    const folder = evidenceOf(repo, name);
    for (const part of [roots.evidence, path.dirname(folder), folder]) {
      if (lstatSync(part, { throwIfNoEntry: false })?.isSymbolicLink()) fail(`${part} is a symbolic link, so no evidence is copied or removed through it. Replace it with a folder.`);
    }
    return folder;
  };
  /**
   * What `archive.move` would move: the copy with any evidence, or only the evidence of a copy a move that stopped left
   * in `to`; nothing when anything else is in the way. Anything takes a name, also a link or a case variant of it.
   */
  const archiveMove = (repo: string, name: string, to: string): 'copy' | 'evidence' | undefined => {
    if (isTaken(evidenceOf(to, name))) return undefined;
    if (!isTaken(archive.location(to, name)) || movedHalfway(archive, repo, name, to)) return 'copy';
    return !isTaken(archive.location(repo, name)) && isTaken(evidenceOf(repo, name)) ? 'evidence' : undefined;
  };
  const archiveCanMove = (repo: string, name: string, to: string): boolean => {
    if (oneFolder(archive, repo, to) || oneFolder(evidenceRoot, repo, to)) return false;
    const move = archiveMove(repo, name, to);
    if (move === 'copy' && archive.has(repo, name)) refuseSymbolic(archive, repo, name);
    return move === 'evidence' || (move === 'copy' && archive.has(repo, name));
  };
  const evidenceFiles = (repo: string, name: string): string[] => {
    const folder = evidenceOf(repo, name);
    // Not through a symbolic link, as with a ledger, so reading evidence never leaves the archive.
    if (!lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()) return [];
    return treeEntries(folder)
      .filter((entry) => entry.isFile())
      .map((entry) => path.relative(folder, path.join(entry.parentPath, entry.name)))
      .sort(byCodeUnit);
  };
  const evidenceState: Archive['evidenceState'] = (repo, name, from) => {
    const archived = evidenceOf(repo, name);
    try {
      const folder = from !== undefined && holdsAnything(from) ? from : undefined;
      if (!holdsAnything(archived)) return folder === undefined ? 'none' : 'differs';
      return folder !== undefined && sameTree(archived, folder) ? 'same' : 'differs';
    } catch {
      // A folder that cannot be read may hold anything.
      return 'differs';
    }
  };
  /** The inode `to` shares with `file`, when it is a link of it as a move makes; undefined otherwise. */
  const linkOf = (file: string, to: string): number | undefined => {
    const [a, b] = [file, to].map((each) => lstatSync(each, { throwIfNoEntry: false }));
    return a !== undefined && b !== undefined && a.dev === b.dev && a.ino === b.ino ? b.ino : undefined;
  };
  /** Whether the folders `a` and `b` are one, by device and inode, so also through a link or in another case on a disk that ignores case. */
  const isSameFolder = (a: string, b: string): boolean => {
    const [x, y] = [a, b].map((folder) => statSync(folder, { throwIfNoEntry: false }));
    return x !== undefined && y !== undefined && x.dev === y.dev && x.ino === y.ino;
  };
  /**
   * Whether `repo` and `to` are one repo folder of `collection`. A move between them must not start: each file at `to`
   * is the one under `repo`, which passes for a link of it, so the move would remove the ledger; and their locks are one
   * file under two paths, which the move would wait for on itself.
   */
  const oneFolder = (collection: FileCollection, repo: string, to: string): boolean => isSameFolder(collection.repoLocation(repo), collection.repoLocation(to));
  /** Links `file` at `to` and gives the inode linked; undefined when anything is at `to`, as a link never replaces. */
  const linkFree = (file: string, to: string): number | undefined => {
    const ino = lstatSync(file).ino;
    try {
      link(file, to);
    } catch (error) {
      if (code(error) === 'EEXIST') return undefined;
      throw error;
    }
    return ino;
  };
  // A writer can replace the path between lstat and rename. Only the private name is safe to unlink.
  const setAsideLink = (file: string, ino: number): string | undefined => {
    if (lstatSync(file, { throwIfNoEntry: false })?.ino !== ino) return undefined;
    const aside = moveAside(file);
    if (aside !== undefined && lstatSync(aside).ino !== ino) {
      putBack(aside, file);
      return undefined;
    }
    return aside;
  };
  const withMoveLocks = <T>(collection: FileCollection, repo: string, name: string, to: string, legacyMarkdown: boolean, work: () => T): T =>
    withLocks([...filesOf(collection, repo, name, legacyMarkdown), ...filesOf(collection, to, name, legacyMarkdown)], work);
  /**
   * Moves the record and any Markdown it hides; false, with its links taken back, when a name at `to` is taken. A link,
   * not a rename, as it never replaces a ledger made by a program that takes no lock. Call it under withMoveLocks.
   */
  const moveFiles = (collection: FileCollection, repo: string, name: string, to: string, legacyMarkdown = true): boolean => {
    const [from, target] = [collection.files(repo, name), collection.files(to, name)];
    const kinds = legacyMarkdown ? (['record', 'markdown'] as const) : (['record'] as const);
    const moving = kinds.filter((kind) => isTaken(from[kind]));
    refuseSymbolic(collection, repo, name, legacyMarkdown);
    const finishing = moving.every((kind) => linkOf(from[kind], target[kind]) !== undefined);
    const linked: { source: string; target: string; ino: number }[] = [];
    const takeBack = (): void => {
      // The target is stale while the source still holds its own file or a record, as when a writer put a record in
      // place of the moved Markdown. Leftover Markdown alone does not outrank a moved record: that record may be the
      // only one.
      const sourceLeft = (source: string): boolean => [source, from.record].some((file) => lstatSync(file, { throwIfNoEntry: false })?.isFile());
      for (const { source, target, ino } of linked) {
        if (lstatSync(target, { throwIfNoEntry: false })?.ino !== ino || !sourceLeft(source)) continue;
        const aside = setAsideLink(target, ino);
        if (aside === undefined) continue;
        if (sourceLeft(source)) rmSync(aside);
        else putBack(aside, target);
      }
    };
    try {
      for (const kind of moving) {
        const ino = linkOf(from[kind], target[kind]) ?? linkFree(from[kind], target[kind]);
        if (ino === undefined) {
          takeBack();
          return false;
        }
        linked.push({ source: from[kind], target: target[kind], ino });
      }
    } catch (error) {
      takeBack();
      throw error;
    }
    // A record made at `to` meanwhile would hide the moved Markdown, as Markdown made there would be hidden by the record.
    // Not so when every file here is linked there already: a move that stopped between its removals left only the
    // Markdown here, which the record at `to` hid before.
    const held: { source: string; aside: string }[] = [];
    let moved = false;
    try {
      if (!finishing && kinds.some((kind) => !moving.includes(kind) && isTaken(target[kind]))) return false;
      for (const { source, ino } of linked) {
        const aside = setAsideLink(source, ino);
        if (aside === undefined) return false;
        held.push({ source, aside });
      }
      // Rollback by another mover can set a target aside before we set its source aside.
      moved = linked.every(({ target, ino }) => lstatSync(target, { throwIfNoEntry: false })?.ino === ino);
      return moved;
    } finally {
      // Keep the record recoverable until the hidden Markdown has passed the same check.
      for (const { source, aside } of held) {
        if (moved) rmSync(aside);
        else putBack(aside, source);
      }
      if (!moved) takeBack();
    }
  };
  /** Fails when `root` is a symbolic link, as a new ledger made through it could land anywhere. */
  const checkRoot = (root: string): void => {
    if (lstatSync(root, { throwIfNoEntry: false })?.isSymbolicLink()) fail(`${root} is a symbolic link, so no ledger is created through it. Replace it with a folder.`);
  };
  function writable(root: string, legacyMarkdown: boolean): Backlog {
    const ledgers = collection(root, legacyMarkdown);
    const lock = <T>(repo: string, slug: string, work: () => T): T => {
      const files = ledgers.files(repo, slug);
      return legacyMarkdown ? withLedgerLocks(files, work) : withLock(files.record, work);
    };
    const missing = (repo: string, slug: string): never => fail(`${ledgers.location(repo, slug)} does not exist.`);
    const isFree = (repo: string, slug: string, to: string): boolean => !isTaken(ledgers.location(to, slug)) || movedHalfway(ledgers, repo, slug, to, legacyMarkdown);
    /**
     * Runs `work` with the current text under the ledger locks. Throws when the ledger does not exist.
     */
    const withExisting = <T>(repo: string, slug: string, work: (text: string) => T): T => {
      if (!ledgers.has(repo, slug)) missing(repo, slug);
      return lock(repo, slug, () => work((ledgers.read(repo, slug) ?? missing(repo, slug)).text));
    };
    /**
     * Writes the record of `text` in place of the ledger's record, keeping its created time, or in place of its Markdown
     * when that is what was read, keeping the Markdown's birth time and mode. Markdown a record hides stays, for
     * `ledger store migrate --records` to name. Call it under the ledger locks.
     */
    const putRecord = (repo: string, slug: string, text: string): void => {
      const { record, markdown } = ledgers.files(repo, slug);
      const replacesMarkdown = legacyMarkdown && !isTaken(record);
      const replaced = replacesMarkdown ? markdownToReplace(markdown) : undefined;
      const created = replacesMarkdown ? replaced?.created : keptCreated(record);
      writeAtomic(record, recordJson(recordToWrite(text, ledgers.location(repo, slug)), created), replaced?.mode);
      if (replacesMarkdown) rmSync(markdown, { force: true });
    };
    return {
      ...ledgers,
      write: (repo, slug, text) => lock(repo, slug, () => putRecord(repo, slug, text)),
      create: (repo, slug, text) => {
        checkRoot(root);
        const { record, markdown } = ledgers.files(repo, slug);
        return lock(repo, slug, () => (!legacyMarkdown || !isTaken(markdown)) && createFile(record, recordJson(recordToWrite(text, record))));
      },
      update: (repo, slug, change) =>
        withExisting(repo, slug, (current) => {
          pauseForTest();
          const text = change(current);
          if (text !== undefined) putRecord(repo, slug, text);
          return text !== undefined;
        }),
      // Under the lock, so an update that read the ledger before cannot write it back after.
      remove: (repo, slug, expected) =>
        withExisting(repo, slug, (current) => {
          if (ledgers.hidesMarkdown(repo, slug)) refuseHiddenMarkdown(ledgers.location(repo, slug));
          if (current !== expected) return false;
          rmSync(ledgers.location(repo, slug));
          return true;
        }),
      move: (repo, slug, to) => {
        if (!ledgers.has(repo, slug)) missing(repo, slug);
        if (oneFolder(ledgers, repo, to)) return false;
        // The folder first, as the locks of the ledger under `to` are files in it.
        const moved = into(ledgers.repoLocation(to), () =>
          withMoveLocks(ledgers, repo, slug, to, legacyMarkdown, () => {
            if (!ledgers.has(repo, slug)) missing(repo, slug);
            return isFree(repo, slug, to) && moveFiles(ledgers, repo, slug, to, legacyMarkdown);
          }),
        );
        return leaving(ledgers.repoLocation(repo), moved);
      },
      canMove: (repo, slug, to) => {
        if (!ledgers.has(repo, slug) || oneFolder(ledgers, repo, to)) return false;
        refuseSymbolic(ledgers, repo, slug, legacyMarkdown);
        return isFree(repo, slug, to);
      },
      movedHalfway: (repo, slug, to) => movedHalfway(ledgers, repo, slug, to, legacyMarkdown),
      acrossDisks: (repo, slug, to) => acrossDisks(filesOf(ledgers, repo, slug, legacyMarkdown), ledgers.repoLocation(to)),
    };
  }
  const active = writable(roots.active, false);
  function* worktrees() {
    for (const repo of active.repos()) {
      for (const { name } of folderEntries(active.repoLocation(repo))) {
        const slug = ledgerName(name, false);
        if (!slug) continue;
        const file = active.location(repo, slug);
        const found = readTimedText(file);
        const record = found && readable(() => readStoredRecord(found.text, file).record);
        if (record?.worktree !== undefined && record.lost === undefined) yield { repo, slug, worktree: record.worktree };
      }
    }
  }
  return {
    backlog: writable(roots.backlog, true),
    active: { ...active, byWorktree: (folder) => findWorktree(folder, resolvedWorktree(folder), worktrees()) },
    archive: {
      ...archive,
      write: (repo, name, text, evidenceFrom) => {
        const { record: file, markdown } = archive.files(repo, name);
        const evidence = evidenceOf(repo, name);
        const refuse = (taken: string): never => {
          throw new NameTaken(`${taken} already exists. An archive copy is never replaced.`);
        };
        checkRoot(roots.archive);
        withLedgerLocks({ record: file, markdown }, () => {
          if (evidenceFrom !== undefined && isTaken(evidence)) refuse(evidence);
          if (isTaken(markdown)) refuse(markdown);
          if (evidenceFrom !== undefined) evidenceToChange(repo, name);
          if (!createFile(file, recordJson(recordToWrite(text, file)))) refuse(file);
          noteCreated(file);
          if (evidenceFrom === undefined) return;
          // Verbatim, so a relative link keeps its text; one that stays inside the folder then points into the copy.
          cpSync(evidenceFrom, evidence, { recursive: true, verbatimSymlinks: true });
          if (!sameTree(evidenceFrom, evidence)) fail(`The evidence copy ${evidence}/ differs from ${evidenceFrom}/.`);
        });
      },
      evidenceState,
      nameTaken: (repo, name) => isTaken(archive.location(repo, name)) || isTaken(evidenceOf(repo, name)),
      evidenceLocation: evidenceOf,
      evidenceFiles,
      // Only a listed file, so a path such as ../<name>.md cannot read past the evidence folder.
      readEvidence: (repo, name, file) => (evidenceFiles(repo, name).includes(file) ? readFileSync(path.join(evidenceOf(repo, name), file)) : undefined),
      copyEvidence: (repo, name, to) => {
        const folder = evidenceToChange(repo, name);
        if (lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()) cpSync(folder, to, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false });
      },
      remove: (repo, name, expected) => {
        return withLock(archive.files(repo, name).record, () => {
          const file = archive.location(repo, name);
          const evidence = evidenceToChange(repo, name);
          if (!isTaken(file)) fail(`${file} does not exist.`);
          if (archive.hidesMarkdown(repo, name)) refuseHiddenMarkdown(file);
          if (expected !== undefined && !isAsChecked({ read: archive.read, evidenceState }, repo, name, expected)) return false;
          // Checked again once moved aside: an edit made after the check above is put back, one made later is a new file.
          const aside = moveAside(file) ?? fail(`${file} does not exist.`);
          const unchanged = (): boolean => {
            try {
              return renderedFile(file, readText(aside)) === expected?.text;
            } catch {
              return false;
            }
          };
          if (expected !== undefined && !unchanged()) {
            putBack(aside, file);
            return false;
          }
          try {
            rmSync(evidence, { recursive: true, force: true });
          } catch (error) {
            putBack(aside, file);
            throw error;
          }
          rmSync(aside);
          return true;
        });
      },
      move: (repo, name, to) => {
        const [file, evidence] = [archive.location(repo, name), evidenceOf(repo, name)];
        const missing = (): never => fail(`${file} does not exist.`);
        if (!isTaken(file) && !isTaken(evidence)) missing();
        if (oneFolder(archive, repo, to) || oneFolder(evidenceRoot, repo, to)) return false;
        const moved = into(archive.repoLocation(to), () =>
          withMoveLocks(archive, repo, name, to, true, () => {
            const move = archiveMove(repo, name, to);
            if (move !== 'evidence' && !archive.has(repo, name)) missing();
            if (move === undefined || (move === 'copy' && !moveFiles(archive, repo, name, to))) return false;
            // The evidence root may be another folder than the archive's, as in git storage.
            return !isTaken(evidence) || into(evidenceRoot.repoLocation(to), () => (rename(evidence, evidenceOf(to, name)), true));
          }),
        );
        leaving(evidenceRoot.repoLocation(repo), moved);
        return leaving(archive.repoLocation(repo), moved);
      },
      canMove: archiveCanMove,
      movedHalfway: (repo, name, to) => movedHalfway(archive, repo, name, to),
      acrossDisks: (repo, name, to) => acrossDisks(filesOf(archive, repo, name), archive.repoLocation(to)) || acrossDisks([evidenceOf(repo, name)], evidenceRoot.repoLocation(to)),
      orphanEvidence: () => evidenceRoot.repos().flatMap((repo) => orphanNames(repo, folderEntries(evidenceRoot.repoLocation(repo))).map((name) => ({ repo, name }))),
      orphanEvidenceIn: (repo) => {
        // A searchable root can still be unlistable, which repair must report.
        readableEntries(roots.evidence, 'evidence folders');
        return orphanNames(repo, readableEntries(evidenceRoot.repoLocation(repo), 'evidence folders'));
      },
    },
    sharesFolder: (a, b) => [roots.backlog, roots.active, roots.archive, roots.evidence].some((root) => isSameFolder(path.join(root, folderOf(a)), path.join(root, folderOf(b)))),
    oldTaskList: () => {
      try {
        return readText(registry);
      } catch {
        return undefined;
      }
    },
    aliases: {
      read: () => readFileAliases(aliases),
      problem: () => {
        const entries = aliasEntries(aliases);
        return entries === undefined ? `${damaged}, so no alias applies. Fix or remove it.` : checkedAliases(entries).problem;
      },
      add: (old, key) =>
        withLock(aliases, () => {
          const current = aliasEntries(aliases) ?? fail(`${damaged}, so ${old} was not made an alias of ${key}. Fix or remove it.`);
          if (needsAlias(current, old, key, aliases)) writeAtomic(aliases, `${JSON.stringify(Object.fromEntries([...current, [old, key]]), null, 2)}\n`);
        }),
      remove: (old, key) =>
        withLock(aliases, () => {
          const current = aliasEntries(aliases) ?? fail(`${damaged}, so the alias ${old} of ${key} was not removed. Fix or remove it.`);
          const kept = current.filter(([name, target]) => name !== old || target !== key);
          if (kept.length < current.length) writeAtomic(aliases, `${JSON.stringify(Object.fromEntries(kept), null, 2)}\n`);
        }),
      replace: (removed, added) =>
        withLock(aliases, () => {
          const current = aliasEntries(aliases) ?? fail(`${damaged}, so no alias was changed. Fix or remove it.`);
          const kept = current.filter(([name, target]) => !removed.some(([old, key]) => name === old && target === key));
          const next = added.reduce<[string, unknown][]>((entries, [old, key]) => (needsAlias(entries, old, key, aliases) ? [...entries, [old, key]] : entries), kept);
          if (kept.length < current.length || next.length > kept.length) writeAtomic(aliases, `${JSON.stringify(Object.fromEntries(next), null, 2)}\n`);
        }),
    },
    labels: labelFolder(roots.labels),
    hosts: hostFolder(roots.hosts),
    fleet: fleetFile(roots.fleet),
    meter: meterFolder(roots.meter),
  };
}
