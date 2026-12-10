// @ref LLP 0000#activity-log — one line per change to a task's stored state, for the console of ledger serve.
import { appendFileSync, closeSync, constants, fstatSync, mkdirSync, openSync, readSync, renameSync, statSync } from 'node:fs';
import path from 'node:path';
import { repoOf } from './file-store.js';
import { parseLedger } from './format.js';
import { parseArchiveName } from './paths.js';
import { isHostLabel } from './settings.js';
import type { LedgerStore } from './store.js';

export type ActivitySource = 'command' | 'sync';

/**
 * One line of the log. `command` holds only the words that name the command, never an argument or option value, so no
 * goal, note or secret reaches it. `result` is the word `resultOf` gives for `exit`. `host` is the host label of the
 * machine that made the change, where it is known: this one for a command, and for a sync the one its commit names.
 */
export type ActivityEntry = { v: 1; at: string; repo: string; slug: string; source: ActivitySource; command: string; exit: number; result: string; host?: string };

export type TaskChange = { repo: string; slug: string; source: ActivitySource; host?: string };

// Outside ~/.claude/ledger-data and every folder ledger serve watches, so an append is never synced and never reloads the store.
export const activityLogFile = (home: string): string => path.join(home, '.claude', 'ledger-activity.jsonl');

const rotatedFile = (home: string): string => `${activityLogFile(home)}.1`;

/** Past this size the log becomes ledger-activity.jsonl.1 before the next append, so the two stay near 1 MB. */
const ROTATE_BYTES = 512 * 1024;

export const activityOff = (env: NodeJS.ProcessEnv): boolean => env.LEDGER_ACTIVITY === 'off';

/** By exit code, as the table of LLP 0000 (Exit codes) gives their meanings. */
const RESULTS = ['ok', 'failed', 'not found or refused', 'held or in another repo', 'no main line', 'install failed', 'needs operator'];

/** The word for the exit code `exit`; never the error, whose text can hold an argument value, such as a path. */
export const resultOf = (exit: number): string => RESULTS[exit] ?? `exit ${exit}`;

/** What one command line changed: each task whose stored state it changed, once a source, in the order first changed. */
export class RunActivity {
  readonly #changes = new Map<string, TaskChange>();
  #command = '';

  /** The words that name the command, without its arguments and options. */
  named(command: string): void {
    this.#command = command;
  }

  note(change: TaskChange): void {
    const key = JSON.stringify([change.repo, change.slug, change.source]);
    if (!this.#changes.has(key)) this.#changes.set(key, change);
  }

  /** Appends an entry for each change, all with the time `at` and the exit code `exit` the command line ended with. */
  log(home: string, at: Date, exit: number): void {
    const result = resultOf(exit);
    const command = this.#command;
    appendActivity(
      home,
      [...this.#changes.values()].map(({ repo, slug, source, host }) => ({ v: 1, at: at.toISOString(), repo, slug, source, command, exit, result, ...(host === undefined ? {} : { host }) })),
    );
  }
}

/**
 * `file` opened with `flags` when it is a regular file or a link to one; else undefined. Without O_NONBLOCK, opening a
 * named pipe would wait for its other end, and the type is read from the open file, so nothing can swap it in between.
 */
function openRegular(file: string, flags: number): number | undefined {
  let fd: number;
  try {
    fd = openSync(file, flags | constants.O_NONBLOCK);
  } catch {
    return undefined;
  }
  try {
    if (fstatSync(fd).isFile()) return fd;
  } catch {}
  closeSync(fd);
  return undefined;
}

/** Appends `entries` in one write; a log that cannot be written is skipped, as logging must never fail a command. */
function appendActivity(home: string, entries: readonly ActivityEntry[]): void {
  if (entries.length === 0) return;
  try {
    const file = activityLogFile(home);
    mkdirSync(path.dirname(file), { recursive: true });
    const seen = statSync(file, { bigint: true, throwIfNoEntry: false });
    if (seen?.isFile() && seen.size > ROTATE_BYTES) rotateActivityLog(home, seen);
    const fd = openRegular(file, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT);
    if (fd === undefined) return;
    try {
      appendFileSync(fd, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(''));
    } finally {
      closeSync(fd);
    }
  } catch {}
}

type FileIdentity = { dev: bigint; ino: bigint };

const identityOf = ({ dev, ino }: FileIdentity): string => `${dev}:${ino}`;

/**
 * Renames the log, the file `seen`, to ledger-activity.jsonl.1. Two processes can both see it full, and the second must
 * not move the first one's fresh log over it in .1: so the log is taken under a name of this process's own first, and
 * given back unless it is still `seen`.
 */
export function rotateActivityLog(home: string, seen: FileIdentity): void {
  const file = activityLogFile(home);
  // One process rotates one file at a time, so its id makes the name its own.
  const taken = `${file}.rotating-${process.pid}`;
  try {
    renameSync(file, taken);
  } catch (error) {
    // Another process rotated it, and has not started the next log yet.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  renameSync(taken, identityOf(statSync(taken, { bigint: true })) === identityOf(seen) ? rotatedFile(home) : file);
}

/**
 * `store` with each write that changes a ledger told to `changed`, by the repo and slug of its task. Only writes that
 * change what a task holds count: the conversion of Markdown to a record and a time set by a copy do not, nor do
 * label colours, host records, fleet settings and meter logs, which belong to no task's record.
 */
export function noticingChanges(store: LedgerStore, changed: (repo: string, slug: string) => void): LedgerStore {
  const ifChanged = (done: boolean, ...tasks: [string, string][]): boolean => {
    if (done) for (const [repo, slug] of tasks) changed(repo, slug);
    return done;
  };
  const ledgers = <C extends LedgerStore['backlog']>(collection: C): C =>
    overriding<C, LedgerStore['backlog']>(collection, {
      write: (repo, slug, text) => {
        collection.write(repo, slug, text);
        changed(repo, slug);
      },
      create: (repo, slug, text) => ifChanged(collection.create(repo, slug, text), [repo, slug]),
      update: (repo, slug, change) => ifChanged(collection.update(repo, slug, change), [repo, slug]),
      remove: (repo, slug, expected) => ifChanged(collection.remove(repo, slug, expected), [repo, slug]),
      move: (repo, slug, to) => ifChanged(collection.move(repo, slug, to), [repo, slug], [to, slug]),
    });
  const { archive } = store;
  // Guarded, as logging must never fail a command whose write is made.
  const slugOfCopy = (name: string, text: () => string | undefined): string => {
    let ledgerSlug: string | undefined;
    try {
      const read = text();
      ledgerSlug = read === undefined ? undefined : parseLedger(read).slug;
    } catch {}
    return archivedSlug(name, ledgerSlug);
  };
  // Read before a removal or move, as the copy is gone from where it was after one.
  const storedSlug = (repo: string, name: string): string => slugOfCopy(name, () => archive.read(repo, name)?.text);
  return overriding(store, {
    backlog: ledgers(store.backlog),
    active: ledgers(store.active),
    archive: overriding(archive, {
      write: (repo, name, text, evidenceFrom) => {
        archive.write(repo, name, text, evidenceFrom);
        changed(repo, slugOfCopy(name, () => text));
      },
      remove: (repo, name, expected) => {
        const slug = storedSlug(repo, name);
        return ifChanged(archive.remove(repo, name, expected), [repo, slug]);
      },
      move: (repo, name, to) => {
        const slug = storedSlug(repo, name);
        return ifChanged(archive.move(repo, name, to), [repo, slug], [to, slug]);
      },
    }),
  });
}

/**
 * `target` with the properties of `own` in place of its own. Every other property is read from `target` whatever its
 * shape, inherited or a getter, and a method of it is bound to it, so a class's private fields still work.
 */
function overriding<T extends U, U extends object = T>(target: T, own: Partial<U>): T {
  return new Proxy(target, {
    get(_, key) {
      if (Object.hasOwn(own, key)) return own[key as keyof U];
      const value: unknown = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/**
 * The slug of the archive copy `name`: `ledgerSlug`, the one its ledger names, as `ledger list` gives it; else, for a
 * ledger that names none or as a record reads it, '', the one in its name. Only the ledger tells, as a second copy of
 * kid made on one day is <date>-kid-2, and so is a copy of kid-2.
 */
export const archivedSlug = (name: string, ledgerSlug: string | undefined): string =>
  ledgerSlug !== undefined && ledgerSlug !== '' ? ledgerSlug : (parseArchiveName(name)?.slug ?? name);

const COLLECTIONS = new Set(['backlog', 'active', 'archive']);

/**
 * The task whose ledger is at `file`, a path in the git storage clone; undefined for any other file, such as a meter
 * log. `ledgerSlugOf` gives the slug the ledger of an archive copy names, as `archivedSlug` takes it.
 */
export function taskOfClonePath(file: string, ledgerSlugOf: (copy: string) => string | undefined = () => undefined): { repo: string; slug: string } | undefined {
  const parts = file.split('/');
  if (parts.length !== 3 || !COLLECTIONS.has(parts[0])) return undefined;
  const [collection, folder, base] = parts;
  const name = /^(.+)\.(?:json|md)$/.exec(base)?.[1];
  if (name === undefined) return undefined;
  if (collection !== 'archive') return { repo: repoOf(folder), slug: name };
  return parseArchiveName(name) === undefined ? undefined : { repo: repoOf(folder), slug: archivedSlug(name, ledgerSlugOf(file)) };
}

const isSource = (value: unknown): value is ActivitySource => value === 'command' || value === 'sync';

/** Command names, as commander gives them, one space apart: what `named` gets, never an argument or option value. */
const COMMAND_WORDS = /^[a-z][a-z0-9-]*(?: [a-z][a-z0-9-]*)*$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * `line` as an entry, of its entry fields alone, as entries reach other devices; undefined for a line that is no entry of
 * this version, or whose command is not command words. Its result is made again from its exit code, and a host that is
 * no host label is left out, so no text a hand-made line holds there leaves this machine.
 */
function parsedEntry(line: string): ActivityEntry | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null) return undefined;
  const entry = value as Record<string, unknown>;
  const { at, repo, slug, source, command, exit, host } = entry;
  if (entry.v !== 1 || typeof at !== 'string' || !ISO_TIME.test(at) || typeof repo !== 'string' || typeof slug !== 'string' || !SLUG.test(slug) || typeof command !== 'string' || !COMMAND_WORDS.test(command)) return undefined;
  if (!isSource(source) || typeof exit !== 'number' || !Number.isInteger(exit)) return undefined;
  return { v: 1, at, repo, slug, source, command, exit, result: resultOf(exit), ...(typeof host === 'string' && isHostLabel(host) ? { host } : {}) };
}

const entriesIn = (text: string): ActivityEntry[] => text.split('\n').flatMap((line) => parsedEntry(line) ?? []);

/** How far a reader has read: in the file `identity` names, by device and inode, to the byte `offset`. */
export type ActivityPosition = { identity: string; offset: number };

type FileRead = ActivityPosition & { entries: ActivityEntry[] };

/**
 * The whole lines of `file` from the byte `startOf` gives for the file found there, and the offset after them; undefined
 * where `startOf` gives undefined, and for a file that is missing, cannot be read or is no regular file.
 */
function readFrom(file: string, startOf: (identity: string, size: number) => number | undefined): FileRead | undefined {
  const fd = openRegular(file, constants.O_RDONLY);
  if (fd === undefined) return undefined;
  try {
    const stats = fstatSync(fd, { bigint: true });
    const identity = identityOf(stats);
    const size = Number(stats.size);
    const start = startOf(identity, size);
    if (start === undefined) return undefined;
    const bytes = Buffer.alloc(size - start);
    const read = readSync(fd, bytes, 0, bytes.length, start);
    // A line still being written is left for the next read.
    const whole = bytes.subarray(0, bytes.subarray(0, read).lastIndexOf(0x0a) + 1);
    return { identity, offset: start + whole.length, entries: entriesIn(whole.toString('utf8')) };
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

/** `offset` where it is a byte of a file of `size` bytes; else 0, as a file shorter than the offset was rewritten in place. */
const startIn = (offset: number, size: number): number => (Number.isSafeInteger(offset) && offset >= 0 && offset <= size ? offset : 0);

/**
 * The entries after `after`, and the position to read from next; with no position, every entry of
 * ledger-activity.jsonl.1 and the log. A log that is not the file `after` names was rotated: the rest of that file is
 * read from .1, and the new log from its start. If the log was rotated twice since `after`, the rest of the file it
 * names and all of the log in between are lost. A new file that reuses the inode of the one `after` names is taken for
 * that one, and read on from its offset.
 */
export function readActivityAfter(home: string, after?: ActivityPosition): { entries: ActivityEntry[]; position: ActivityPosition | undefined } {
  const log = readFrom(activityLogFile(home), (identity, size) => (identity === after?.identity ? startIn(after.offset, size) : 0));
  const positionOf = (read: FileRead): ActivityPosition => ({ identity: read.identity, offset: read.offset });
  if (log !== undefined && log.identity === after?.identity) return { entries: log.entries, position: positionOf(log) };
  // Opened after the log, so a rotation in between leaves .1 the log just read, which is then not read twice.
  const rotated = readFrom(rotatedFile(home), (identity, size) => {
    if (identity === log?.identity) return undefined;
    if (after === undefined) return 0;
    return identity === after.identity ? startIn(after.offset, size) : undefined;
  });
  const last = log ?? rotated;
  return { entries: [...(rotated?.entries ?? []), ...(log?.entries ?? [])], position: last === undefined ? after : positionOf(last) };
}

/** The last `count` entries of ledger-activity.jsonl.1 and the log together, oldest first. */
export function readRecentActivity(home: string, count: number): ActivityEntry[] {
  return count <= 0 ? [] : readActivityAfter(home).entries.slice(-count);
}
