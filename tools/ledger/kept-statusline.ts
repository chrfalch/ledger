import { lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { clonePaths } from './clone.js';
import { isTaken } from './files.js';
import { gitTimedOut, run } from './git.js';
import type { SessionLedgers } from './hooks.js';
import type { LedgerPaths } from './paths.js';
import { runEnv } from './run-io.js';
import { ownHostsFile, settingsFile, type Storage } from './settings.js';
import { sqliteFile } from './sqlite-store.js';

// @ref LLP 0000#hooks — the answer of `ledger statusline` that hooks/statusline.sh shows again without starting Node.

/** The first line of a kept answer, which hooks/statusline.sh checks. Change both when what a kept answer means changes. */
const FORMAT = 'ledger statusline 1';

/** How long an answer is kept at most, for what no file of `inputsOf` shows, such as an included git config or a new version of ledger. */
export const KEPT_SECONDS = 300;

/** A kept answer this old, in ms, is of a folder no session shows any more, so writing another one removes it. */
const FORGOTTEN_MS = 24 * 60 * 60 * 1000;

/** A file system may stamp a change with a clock that runs in steps, so up to one step before the change was made. */
const CLOCK_STEP_MS = 20;

const inside = (folder: string, name: string): string => path.join(folder, '.claude', name);

/** The records and the files beside them that the lookup of an active task reads in `storage`. */
function storeInputs(paths: LedgerPaths, storage: Storage): { files: string[]; trees: string[] } {
  switch (storage) {
    case 'file':
      return { files: [inside(paths.home, 'ledger-aliases.json')], trees: [inside(paths.home, 'ledger-active')] };
    case 'git': {
      const { clone, aliases } = clonePaths(paths);
      return { files: [aliases, path.join(clone, '.git', 'config')], trees: [path.join(clone, 'active')] };
    }
    case 'sqlite': {
      const file = sqliteFile(paths.home);
      return { files: [file, `${file}-journal`, `${file}-wal`], trees: [] };
    }
  }
}

const isLink = (file: string): boolean => lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;

/** Whether `folder` holds a symbolic link, whose target `find` would not look at. */
const holdsLink = (folder: string): boolean =>
  statSync(folder, { throwIfNoEntry: false }) !== undefined && readdirSync(folder, { recursive: true, withFileTypes: true }).some((entry) => entry.isSymbolicLink());

/** The git folder of the linked worktree `folder` and the one it shares with its main checkout; undefined for any other folder. */
function gitFolders(folder: string): { own: string; common: string } | undefined {
  const { ok, stdout } = run(folder, ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir']);
  const [own, common, ...rest] = stdout.trimEnd().split('\n');
  return ok && common !== undefined && own !== common && rest.length === 0 ? { own, common } : undefined;
}

/**
 * The files and folders whose change can change the answer for a linked worktree: the settings, the records, and what git
 * reads to name the repo and to list its worktrees. Undefined when they cannot all be told.
 */
function inputsOf(paths: LedgerPaths, { own, common }: { own: string; common: string }, storage: Storage): string[] | undefined {
  const { files, trees } = storeInputs(paths, storage);
  if (trees.some(holdsLink)) return undefined;
  const configHome = runEnv().XDG_CONFIG_HOME || path.join(paths.home, '.config');
  return [
    settingsFile(paths.home),
    ownHostsFile(paths.home),
    ...files,
    ...trees,
    path.join(common, 'config'),
    path.join(common, 'config.worktree'),
    path.join(common, 'worktrees'),
    path.join(own, 'gitdir'),
    path.join(own, 'commondir'),
    path.join(paths.home, '.gitconfig'),
    path.join(configHome, 'git', 'config'),
  ].flatMap((file) => (isLink(file) ? [file, realpathSync(file)] : [file]));
}

/** Whether the files alone give the answer: this machine's own task, waiting on no other, whose claims end with time; or no task at all. */
const isSettled = ({ tasks, own }: SessionLedgers): boolean =>
  tasks.length === 0 || (own && tasks.length === 1 && (tasks[0].ledger.location.thread === undefined || tasks[0].ledger.children.length === 0));

/** Removes the answers kept beside `file` for folders no session shows any more. */
function forgetOld(file: string): void {
  const folder = path.dirname(file);
  for (const name of readdirSync(folder)) {
    const each = path.join(folder, name);
    if ((lstatSync(each, { throwIfNoEntry: false })?.mtimeMs ?? Infinity) < Date.now() - FORGOTTEN_MS) rmSync(each, { force: true });
  }
}

/** Keeps the answer `text`, made from `found`. */
export type KeepStatusLine = (found: SessionLedgers, text: string) => void;

/**
 * What keeps the answer for `folder` where hooks/statusline.sh asks for it: in the file LEDGER_STATUSLINE_KEPT names,
 * under the key LEDGER_STATUSLINE_KEY. Call it before anything the answer is made from is read, at `started` in ms: which
 * inputs are there is noted now, so one that goes away while the answer is made counts as changed.
 *
 * The lines are the format, the seconds from and until which it holds, the key, the text, then each input: `+` and one
 * that is there, `-` and one that is not. The file's modification time is just before `started`, so any change since is
 * newer. An answer that cannot be kept costs only time.
 */
export function statusLineKeeper(paths: LedgerPaths, folder: string, storage: Storage, started: number): KeepStatusLine {
  const { LEDGER_STATUSLINE_KEPT: file, LEDGER_STATUSLINE_KEY: key } = runEnv();
  if (!file || !key) return () => {};
  const git = gitFolders(folder);
  let inputs: string[] | undefined;
  try {
    inputs = git && inputsOf(paths, git, storage)?.map((input) => `${isTaken(input) ? '+' : '-'}${input}`);
  } catch {}
  if (git === undefined || inputs === undefined) return () => {};
  const noted = inputs;
  return (found, text) => {
    // An answer that git was too slow for says nothing of the task.
    if (!isSettled(found) || gitTimedOut(folder) || gitTimedOut(path.dirname(git.common))) return;
    const from = Math.floor(started / 1000);
    const lines = [FORMAT, from, from + KEPT_SECONDS, key, text, ...noted].map(String);
    if (lines.some((line) => line.includes('\n'))) return;
    const temporary = `${file}.${process.pid}`;
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(temporary, `${lines.join('\n')}\n`, { mode: 0o600, flag: 'wx' });
      utimesSync(temporary, new Date(), (started - CLOCK_STEP_MS) / 1000);
      renameSync(temporary, file);
      forgetOld(file);
    } catch {
      try {
        rmSync(temporary, { force: true });
      } catch {}
    }
  };
}
