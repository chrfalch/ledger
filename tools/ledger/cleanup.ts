import { spawn } from 'node:child_process';
import { lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { claimClock, liveClaimSessions, type ClaimClock } from './claims.js';
import { folderEntries, isFolder, moveAside, writeAtomic } from './files.js';
import { mainCheckout } from './git.js';
import { withLockIfFree } from './lock.js';
import { ledgerBin, samePath, SESSION_ID } from './paths.js';
import { runClock, runEnv } from './run-io.js';
import { inRepo, mainNamedByParent, storedTasks } from './tasks.js';
import { plural } from './views.js';
import { autoPrune, deletionProblem, pruneOrphansInBackground, TRASH_PREFIX } from './worktrees.js';
import type { Context } from './write.js';

/** A session folder whose newest file is this old belongs to a session nobody resumes. */
const SCRATCH_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * What a clean-up freed: the build folders of the finished task of the worktree it was given, the orphan build folders
 * of each repo, by its folder name, and the old session folders.
 */
export type Freed = { build?: { task: string; gb: number }; orphans: { repo: string; gb: number }[]; scratch?: { sessions: number; gb: number } };

/** `finished` tells whether the task of the worktree auto-clean was given is finished; it is left out when that is unknown. */
export type AutoCleaned = Freed & { finished?: boolean; message?: string };

let scratchMeasured: ((folder: string) => void) | undefined;

/** For tests only: runs `callback` after each old session folder is measured and before it is checked again and deleted. */
export function onScratchMeasuredForTests(callback: ((folder: string) => void) | undefined): void {
  scratchMeasured = callback;
}

/**
 * The main checkouts on this machine of the repos the store knows: the main each task names, or its parent names it by,
 * when it is a main checkout here and its repo is still the task's. Another machine's path, or a clone gone since, is
 * left out.
 */
export function knownCheckouts(context: Context): string[] {
  const tasks = storedTasks(context.store);
  const mains: string[] = [];
  const isMainCheckout = new Map<string, boolean>();
  for (const task of tasks) {
    const main = task.main ?? mainNamedByParent(tasks, task);
    if (main === undefined || mains.some((known) => samePath(known, main))) continue;
    if (!isMainCheckout.has(main)) isMainCheckout.set(main, isFolder(main) && samePath(mainCheckout(main) ?? '', main));
    if (isMainCheckout.get(main) && inRepo(task, main)) mains.push(main);
  }
  return mains;
}

/** prune-orphans in every repo knownCheckouts finds, each delete in the background; one that fails is skipped. */
export function cleanOrphans(context: Context): Freed['orphans'] {
  return knownCheckouts(context)
    .flatMap((main) => {
      try {
        const gb = pruneOrphansInBackground(context.paths, main);
        return gb === undefined ? [] : [{ repo: path.basename(main), gb }];
      } catch {
        return [];
      }
    })
    .sort((a, b) => a.repo.localeCompare(b.repo));
}

/**
 * The folder where Claude Code keeps its session folders, as <root>/<project>/<session id>: LEDGER_SCRATCH_ROOT, else
 * claude-<uid> in the real path of /tmp, which on macOS is a link the system makes. Undefined when there is none, when it
 * or a folder above it is a symbolic link, or when it belongs to another user, as then its folders may not be Claude
 * Code's. The path is resolved first, as with a trailing slash lstat would follow a link.
 */
function scratchRoot(): string | undefined {
  const uid = process.getuid?.();
  if (uid === undefined) return undefined;
  try {
    const given = runEnv().LEDGER_SCRATCH_ROOT;
    const root = given ? path.resolve(given) : path.join(realpathSync('/tmp'), `claude-${uid}`);
    const stat = lstatSync(root);
    return stat.isDirectory() && stat.uid === uid && realpathSync(root) === root ? root : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Each folder in the scratch root named as a session, with its id in lower case, as Claude Code may spell it either way.
 * A file or a symbolic link of such a name is no session folder.
 */
function* sessionFolders(root: string): Generator<{ folder: string; id: string }> {
  for (const project of folderEntries(root)) {
    if (project.name.startsWith(TRASH_PREFIX)) continue;
    for (const entry of folderEntries(path.join(root, project.name))) {
      if (entry.isDirectory() && SESSION_ID.test(entry.name)) yield { folder: path.join(root, project.name, entry.name), id: entry.name.toLowerCase() };
    }
  }
}

/**
 * The bytes in `folder` and below it, read without following a link, or undefined as soon as any of it changed after
 * `since`, belongs to another user, or cannot be read: a folder in use, or one this cannot judge, is kept.
 */
function oldBytes(folder: string, since: number): number | undefined {
  const uid = process.getuid?.();
  let bytes = 0;
  const pending = [folder];
  for (let entry = pending.pop(); entry !== undefined; entry = pending.pop()) {
    try {
      const stat = lstatSync(entry);
      if (stat.mtimeMs > since || stat.uid !== uid) return undefined;
      bytes += stat.blocks * 512;
      // Not push(...names): a folder of some 150,000 names overflows the stack, and would then be kept for ever.
      if (stat.isDirectory()) for (const name of readdirSync(entry)) pending.push(path.join(entry, name));
    } catch {
      return undefined;
    }
  }
  return bytes;
}

const isSessionFolder = (inside: string[]): boolean => inside.length === 2;

/** Whether `folder` is a folder of the user's own, and no link to one. */
function isOwnFolder(folder: string): boolean {
  try {
    const stat = lstatSync(folder);
    return stat.isDirectory() && stat.uid === process.getuid?.();
  } catch {
    return false;
  }
}

/**
 * Deletes the session folder `folder` of the scratch root `root`. It is moved into a new trash folder in the root first,
 * so no session writes to it by its name any more. Whether all of it is gone; what could not be deleted stays in the
 * trash folder.
 */
function deleteSession(folder: string, root: string): boolean {
  try {
    const trash = mkdtempSync(path.join(root, TRASH_PREFIX));
    try {
      renameSync(folder, path.join(trash, path.basename(folder)));
    } catch {
      rmdirSync(trash);
      return false;
    }
    rmSync(trash, { recursive: true });
    return true;
  } catch {
    return false;
  }
}

type ScratchFreed = { sessions: number; bytes: number };

/** The target of the lock that lets one clean-up of the scratch run at a time. */
const scratchCleaning = (home: string): string => path.join(home, '.claude', 'ledger-scratch-clean');

/** What the clean-ups of the scratch freed since the last auto-clean, which names it. */
const scratchFreedFile = (home: string): string => path.join(home, '.claude', 'ledger-scratch-freed.json');

function readScratchFreed(file: string): ScratchFreed | undefined {
  try {
    const { sessions, bytes } = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    return typeof sessions === 'number' && typeof bytes === 'number' && Number.isSafeInteger(sessions) && sessions > 0 && Number.isFinite(bytes) && bytes >= 0 ? { sessions, bytes } : undefined;
  } catch {
    return undefined;
  }
}

/** Takes the file scratchFreedFile names by moving it aside, so that of two that take it at once only one counts it. */
function takeScratchFreed(home: string): ScratchFreed | undefined {
  try {
    const aside = moveAside(scratchFreedFile(home));
    if (aside === undefined) return undefined;
    try {
      return readScratchFreed(aside);
    } finally {
      rmSync(aside, { force: true });
    }
  } catch {
    return undefined;
  }
}

/** Adds `freed` to what scratchFreedFile holds in one write, which replaces the earlier sum only once it is whole. */
function addScratchFreed(home: string, freed: ScratchFreed): void {
  const file = scratchFreedFile(home);
  const earlier = readScratchFreed(file);
  writeAtomic(file, JSON.stringify(earlier === undefined ? freed : { sessions: earlier.sessions + freed.sessions, bytes: earlier.bytes + freed.bytes }));
}

/** The sessions with a live claim, in lower case; undefined when an active record cannot be read. */
function claimedSessions(context: Context, clock: ClaimClock): Set<string> | undefined {
  const sessions = liveClaimSessions(context.store, clock);
  return sessions && new Set([...sessions].map((id) => id.toLowerCase()));
}

function deleteOldSessions(context: Context, root: string, session: string | undefined): ScratchFreed {
  const freed: ScratchFreed = { sessions: 0, bytes: 0 };
  const clock = claimClock(context.paths.home);
  const kept = claimedSessions(context, clock);
  if (kept === undefined) return freed;
  if (session !== undefined) kept.add(session.toLowerCase());
  const since = runClock().now().getTime() - SCRATCH_AGE_MS;
  const deletableBytes = (folder: string): number | undefined =>
    deletionProblem(folder, root, isSessionFolder) === undefined && isOwnFolder(folder) && isOwnFolder(path.dirname(folder)) ? oldBytes(folder, since) : undefined;
  const projects = new Set<string>();
  for (const { folder, id } of sessionFolders(root)) {
    if (kept.has(id) || deletableBytes(folder) === undefined) continue;
    scratchMeasured?.(folder);
    const claimed = claimedSessions(context, clock);
    if (claimed === undefined) break;
    const bytes = claimed.has(id) ? undefined : deletableBytes(folder);
    if (bytes === undefined || !deleteSession(folder, root)) continue;
    projects.add(path.dirname(folder));
    freed.sessions += 1;
    freed.bytes += bytes;
  }
  for (const project of projects) {
    if (!isOwnFolder(project)) continue;
    try {
      rmdirSync(project);
    } catch {
      // Not empty: it holds a session that is kept, or a file of Claude Code's own.
    }
  }
  return freed;
}

/**
 * `ledger worktrees clean-scratch`: deletes each session folder in the scratch root whose newest file is SCRATCH_AGE_MS
 * old, but those of `session` and of a session with a live claim, then each project folder of the user's own that this
 * left empty, and keeps what it freed for the next auto-clean to name. Just before each delete it checks again that the
 * folder is unclaimed and inside the root, and walks it again: every entry in it must still be old and the user's own,
 * as another session may have used it meanwhile. A folder that is a symbolic link, resolves outside the root, or cannot
 * be moved to the trash is never deleted, and a folder whose delete fails is not counted as freed. While an active
 * record cannot be read, it deletes nothing. While one runs, another does nothing; one whose process is gone is taken
 * over.
 */
export function cleanScratch(context: Context, session: string | undefined): void {
  const root = scratchRoot();
  if (root === undefined) return;
  withLockIfFree(
    scratchCleaning(context.paths.home),
    () => {
      const freed = deleteOldSessions(context, root, session);
      if (freed.sessions > 0) addScratchFreed(context.paths.home, freed);
    },
    { keepWhileRunning: true },
  );
}

/**
 * Starts cleanScratch in a process of its own that outlives this command, as the walk of a large scratch root may take
 * minutes. LEDGER_TEST_NO_BACKGROUND_CLEAN lets a test run it when it chooses.
 */
function startScratchClean({ paths }: Context, session: string | undefined): void {
  if (runEnv().LEDGER_TEST_NO_BACKGROUND_CLEAN || scratchRoot() === undefined) return;
  const args = [ledgerBin, 'worktrees', 'clean-scratch', ...(session === undefined ? [] : ['--session', session])];
  spawn(process.execPath, args, { cwd: paths.home, detached: true, stdio: 'ignore', env: { ...runEnv(), HOME: paths.home } })
    .on('error', () => {})
    .unref();
}

/** autoPrune of `worktree`: the build folders it freed, whether its task is finished, and what went wrong; undefined when it failed. */
function pruneFinished(context: Context, worktree: string): { build?: Freed['build']; finished: boolean; problem?: string } | undefined {
  try {
    const { finished, outcome, folders = [], problem } = autoPrune(context, worktree);
    const gb = folders.reduce((sum, { sizeGb: size }) => sum + (size ?? 0), 0);
    return { finished, ...(outcome === 'pruned' && folders.length > 0 ? { build: { task: path.basename(worktree), gb } } : {}), ...(problem === undefined ? {} : { problem }) };
  } catch {
    return undefined;
  }
}

const gbText = (gb: number): string => `${gb.toFixed(1)} GB`;

/** The one line on what a clean-up freed; undefined when that would show as 0.0 GB. */
export function freedLine({ build, orphans, scratch }: Freed): string | undefined {
  const orphanGb = orphans.reduce((sum, { gb }) => sum + gb, 0);
  const total = gbText((build?.gb ?? 0) + orphanGb + (scratch?.gb ?? 0));
  if (total === gbText(0)) return undefined;
  const parts = [
    ...(build === undefined ? [] : [`build folders of the finished task ${gbText(build.gb)} (${build.task})`]),
    ...(orphans.length === 0 ? [] : [`orphan build folders ${gbText(orphanGb)} (${orphans.map(({ repo }) => repo).join(', ')})`]),
    ...(scratch === undefined ? [] : [`old session scratch ${gbText(scratch.gb)} (${plural(scratch.sessions, 'session')})`]),
  ];
  return `Freed ${total}: ${parts.join(', ')}.`;
}

/**
 * `ledger worktrees auto-clean`, run at each clear point: the build folders of the finished task of `worktree`, as
 * auto-prune does, and the orphan build folders of every repo, told in one line with the old session folders that the
 * clean-ups of the scratch since the last run deleted; and it starts the next of those.
 */
export function autoClean(context: Context, session: string | undefined, worktree?: string): AutoCleaned {
  const pruned = worktree === undefined ? undefined : pruneFinished(context, worktree);
  const scratch = takeScratchFreed(context.paths.home);
  startScratchClean(context, session);
  const freed: Freed = {
    ...(pruned?.build === undefined ? {} : { build: pruned.build }),
    orphans: cleanOrphans(context),
    ...(scratch === undefined ? {} : { scratch: { sessions: scratch.sessions, gb: scratch.bytes / 1e9 } }),
  };
  const message = [freedLine(freed), pruned?.problem].filter((line) => line !== undefined).join('\n');
  return { ...freed, ...(pruned === undefined ? {} : { finished: pruned.finished }), ...(message === '' ? {} : { message }) };
}
