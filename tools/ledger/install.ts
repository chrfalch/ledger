// @ref LLP 0001#7-the-lifecycle — D18: the start installs the repo's packages, so the first test run in a new worktree does not fail.
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { readFileSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fail, Failure } from './failure.js';
import { exists } from './files.js';
import { mainCheckout } from './git.js';
import { runEnv } from './run-io.js';

/** The exit code of `ledger go` when the install fails, after the exit codes of promote and Held. */
export const INSTALL_FAILED = 5;

/** Each package manager, by the lockfiles that name it, in the order the first match wins. */
const INSTALLERS: { lockfiles: string[]; command: [string, ...string[]] }[] = [
  { lockfiles: ['bun.lock', 'bun.lockb'], command: ['bun', 'install', '--frozen-lockfile'] },
  { lockfiles: ['pnpm-lock.yaml'], command: ['pnpm', 'install', '--frozen-lockfile'] },
  { lockfiles: ['yarn.lock'], command: ['yarn', 'install', '--frozen-lockfile'] },
  { lockfiles: ['package-lock.json', 'npm-shrinkwrap.json'], command: ['npm', 'ci'] },
];

const NODE_MODULES = 'node_modules';
const PODS = path.join('ios', 'Pods');
const PODFILE_LOCK = path.join('ios', 'Podfile.lock');

/** In a worktree's .claude folder while `ledger worktrees shed` has deleted its packages; an install that succeeds removes it. */
export const PACKAGES_SHED_MARKER = 'packages-shed';

export const packagesShedMarker = (worktree: string): string => path.join(worktree, '.claude', PACKAGES_SHED_MARKER);

export type ClonedFolder = 'node_modules' | 'ios/Pods';

/** What installPackages did: the package folders it cloned from the main checkout, and the install command it ran, if it ran one. */
export type PackagesRestored = { cloned: ClonedFolder[]; installed?: string };

const TAIL_LINES = 10;

/** Well under the plugin's 10-minute limit on all of `ledger go`, so a hung install still ends as exit 5. */
const INSTALL_TIMEOUT_MS = 8 * 60 * 1000;

let cloneAnywhere = false;

/**
 * For tests only: whether to clone off macOS too, with the cp on PATH, where a stub cp stands in for clonefile. A module
 * the tests preload calls it. Gives the setting it replaces.
 */
export function cloneAnywhereForTests(allowed = true): boolean {
  const replaced = cloneAnywhere;
  cloneAnywhere = allowed;
  return replaced;
}

// cp -c clones with APFS clonefile, which shares the blocks until a file changes. GNU cp reads -c as --preserve=context and copies in full.
const canClone = (): boolean => cloneAnywhere || process.platform === 'darwin';

// The system cp by full path, as a GNU cp first on PATH, such as Homebrew's coreutils, rejects -c.
const clonerCp = (): string => (cloneAnywhere ? 'cp' : '/bin/cp');

function whyFailed(program: string, { error, status, signal }: SpawnSyncReturns<string>): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ENOENT') return `${program} is not installed or not on PATH`;
  if (code === 'ETIMEDOUT') return `it ran longer than ${INSTALL_TIMEOUT_MS / 60000} minutes`;
  if (error !== undefined) return error.message;
  return status === null ? `it was stopped by ${signal}` : `it exited ${status}`;
}

type Installer = { lockfile: string; command: [string, ...string[]] };

/** The install the first lockfile at the root of `worktree` picks; undefined when none is there. */
function installerByLockfile(worktree: string): Installer | undefined {
  for (const { lockfiles, command } of INSTALLERS) {
    const lockfile = lockfiles.find((name) => exists(path.join(worktree, name)));
    if (lockfile !== undefined) return { lockfile, command };
  }
  return undefined;
}

/** The install that `worktree` needs: none once it has node_modules, or when no lockfile is at its root. */
const installerOf = (worktree: string): Installer | undefined => (exists(path.join(worktree, NODE_MODULES)) ? undefined : installerByLockfile(worktree));

/** Whether a lockfile at the root of `worktree` picks an install, which can bring node_modules back after a shed. */
export const hasLockfile = (worktree: string): boolean => installerByLockfile(worktree) !== undefined;

function sameBytes(a: string, b: string): boolean {
  try {
    return readFileSync(a).equals(readFileSync(b));
  } catch {
    return false;
  }
}

/**
 * A clone copies the root node_modules only. A workspace also keeps one in each of its packages, which a shed deleted
 * too, so it installs. A package.json that cannot be read counts as a workspace, as the install is the safe way.
 */
export function isWorkspace(worktree: string): boolean {
  if (exists(path.join(worktree, 'pnpm-workspace.yaml'))) return true;
  const manifest = path.join(worktree, 'package.json');
  if (!exists(manifest)) return false;
  try {
    const fields: unknown = JSON.parse(readFileSync(manifest, 'utf8'));
    return typeof fields !== 'object' || fields === null || 'workspaces' in fields;
  } catch {
    return true;
  }
}

/** cp writes a clone under this suffix, which is renamed into place once whole, so a clone cut short never passes for a package folder. */
const CLONE_SUFFIX = '.cc-clone';

/** Why `folder` could not be removed; undefined once it is gone. */
function unremoved(folder: string): string | undefined {
  try {
    rmSync(folder, { recursive: true, force: true });
    return undefined;
  } catch (error) {
    return (error as Error).message;
  }
}

/**
 * Clones `folder` of the main checkout `main` into `worktree`, which lacks it, when `lockfile` has the same bytes in both,
 * so the packages are the ones that lockfile pins. Gives true for a clone, false when none was possible, and why it
 * failed when it did, with cp's first line of error.
 */
function cloneFromMain(main: string, worktree: string, folder: string, lockfile: string): boolean | { failed: string } {
  const [source, target] = [path.join(main, folder), path.join(worktree, folder)];
  if (!exists(source) || !sameBytes(path.join(main, lockfile), path.join(worktree, lockfile))) return false;
  const temporary = `${target}${CLONE_SUFFIX}`;
  const stale = unremoved(temporary);
  if (stale !== undefined) return { failed: `could not remove ${temporary}, which an earlier clone left (${stale})` };
  const result = spawnSync(clonerCp(), ['-cR', source, temporary], { encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'], timeout: INSTALL_TIMEOUT_MS, env: runEnv() });
  if (result.status === 0) {
    try {
      renameSync(temporary, target);
      return true;
    } catch (error) {
      unremoved(temporary);
      return { failed: `could not rename ${temporary} into place (${(error as Error).message})` };
    }
  }
  // One left behind is removed by the next clone.
  unremoved(temporary);
  const firstLine = (result.stderr ?? '').split('\n').find((line) => line.trim() !== '');
  return { failed: firstLine?.trim() ?? whyFailed('cp', result) };
}

/**
 * Runs the install command in `worktree` and returns it as shown. The output is kept for the failure message only, which ends with
 * `retry`: the worktree stays, so the same start installs again.
 */
function install(worktree: string, [program, ...args]: [string, ...string[]], retry: string): string {
  const shown = [program, ...args].join(' ');
  // An install can print more than the default 1 MB buffer, which would stop it partway.
  const result = spawnSync(program, args, {
    cwd: worktree,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 256 * 1024 * 1024,
    timeout: INSTALL_TIMEOUT_MS,
    env: runEnv(),
  });
  if (result.status === 0) return shown;
  // A partial node_modules would make the next start skip the install. There was none before this install ran.
  const modules = path.join(worktree, NODE_MODULES);
  let leftover: string | undefined;
  try {
    rmSync(modules, { recursive: true, force: true });
  } catch (error) {
    leftover = `Could not remove the partial ${modules} (${(error as Error).message}); remove it before the retry.`;
  }
  const tail = `${result.stdout ?? ''}${result.stderr ?? ''}`.trimEnd().split('\n').slice(-TAIL_LINES).join('\n');
  return fail(
    [
      `Could not install the packages of ${worktree}: \`${shown}\` failed, as ${whyFailed(program, result)}.`,
      ...(tail === '' ? [] : [`Its last lines:\n${tail}`]),
      ...(leftover === undefined ? [] : [leftover]),
      `The worktree and its ledger are kept. Fix the cause, then run ${retry} again to install.`,
    ].join('\n'),
    INSTALL_FAILED,
  );
}

/**
 * Restores the package folders `worktree` lacks. node_modules is cloned from the main checkout when its lockfile is the
 * same there, else installed by that lockfile's package manager; ios/Pods is cloned the same way by ios/Podfile.lock, or
 * left for the next Pods install. A workspace always installs node_modules. A failed install exits INSTALL_FAILED; `retry`
 * is the command its message says to run again. `warnings` say why a clone failed before an install ran instead.
 */
export function installPackages(worktree: string, retry: string): PackagesRestored & { warnings: string[] } {
  const installer = installerOf(worktree);
  const wantsPods = !exists(path.join(worktree, PODS)) && exists(path.join(worktree, PODFILE_LOCK));
  const main = canClone() && (installer !== undefined || wantsPods) ? mainCheckout(worktree) : undefined;
  const clone = (folder: string, lockfile: string): ReturnType<typeof cloneFromMain> => main !== undefined && cloneFromMain(main, worktree, folder, lockfile);
  const restored: PackagesRestored & { warnings: string[] } = { cloned: [], warnings: [] };
  if (installer !== undefined) {
    const cloned = isWorkspace(worktree) ? false : clone(NODE_MODULES, installer.lockfile);
    if (cloned === true) restored.cloned.push('node_modules');
    else {
      restored.installed = install(worktree, installer.command, retry);
      if (cloned !== false) restored.warnings.push(`Could not clone node_modules from ${main}, so ${restored.installed} installed it: ${cloned.failed}`);
    }
  }
  rmSync(packagesShedMarker(worktree), { force: true });
  if (wantsPods && clone(PODS, PODFILE_LOCK) === true) restored.cloned.push('ios/Pods');
  return restored;
}

/** The folders installPackages cloned, as one phrase; undefined when it cloned none. */
export const clonedText = ({ cloned }: PackagesRestored): string | undefined =>
  cloned.length === 0 ? undefined : `cloned ${cloned.join(' and ')} from the main checkout`;

/** What installPackages did for a worktree whose packages a shed deleted, as one sentence; undefined when it did nothing. */
export function restoredSentence(restored: PackagesRestored): string | undefined {
  const done = [restored.installed && `installed the packages again with ${restored.installed}`, clonedText(restored)].filter((part) => part !== undefined);
  const text = done.join('; ');
  return text === '' ? undefined : `${text[0].toUpperCase()}${text.slice(1)}.`;
}

export type Reinstalled = { restored?: PackagesRestored; warnings: string[] };

/**
 * Restores the packages of `worktree` when a shed deleted them, as the task goes back to work on it. A failed install is
 * a warning, as the caller's change stands, and leaves the mark, so `ledger go <slug>` installs again.
 */
export function reinstallShed(worktree: string, slug: string): Reinstalled {
  if (!exists(packagesShedMarker(worktree))) return { warnings: [] };
  try {
    const { warnings, ...restored } = installPackages(worktree, `ledger go ${slug}`);
    return { restored, warnings };
  } catch (error) {
    if (!(error instanceof Failure)) throw error;
    return { warnings: [error.message] };
  }
}
