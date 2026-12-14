import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fail, needsOperator } from './failure.js';
import { exists } from './files.js';
import { run } from './git.js';
import { isFolderName } from './migrate-repo-ids.js';
import { isRepoKey, repoLabel } from './repo-key.js';
import { runEnv } from './run-io.js';
import { readReposFolder } from './settings.js';
import type { LedgerStore } from './store.js';
import { findTasks, isCheckoutOf, type StoredRepo } from './tasks.js';
import { noteThisHost } from './this-host.js';

/** A checkout `ledger go` found or made for a repo this machine knew none of; `cloned` is the address it cloned from. */
export type RepoCheckout = { main: string; key: string; cloned?: string };

/** The machines other than this one whose host record names a checkout of the repo whose keys are `keys`, as a sentence. */
function holders(store: LedgerStore, keys: readonly string[]): string {
  const hosts = store.hosts
    .list()
    .filter(({ host, repos }) => host !== store.host && keys.some((key) => Object.hasOwn(repos, key)))
    .map(({ host }) => host);
  if (hosts.length === 0) return 'No known machine has a checkout of it.';
  return `${hosts.join(', ')} ${hosts.length === 1 ? 'has' : 'have'} a checkout of it.`;
}

/** The address to clone the repo of `key` from: the folder a key that is a path names, else https on the host the key names. */
export const cloneUrl = (key: string): string => (path.isAbsolute(key) ? key : `https://${key}.git`);

/** Whether `target` is a folder below `folder`, not `folder` itself. */
function isBelow(folder: string, target: string): boolean {
  const relative = path.relative(folder, target);
  return relative !== '' && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`);
}

/** The folder in `reposFolder` that a clone of the repo of `key` goes to: the folder of its label; undefined for a key whose label names no folder below it. */
export function cloneFolder(reposFolder: string, key: string): string | undefined {
  const main = path.join(reposFolder, repoLabel(key));
  return isRepoKey(key) && isBelow(reposFolder, main) ? main : undefined;
}

/**
 * This machine's checkout of `repo`, for `ledger go <slug>` on a machine that knows none: the folder of the repo's label
 * in the repos folder, cloned from the remote its key names unless a checkout of the repo is there already, then named in
 * this machine's host record when that names no checkout of the repo yet: a clone never replaces one (LLP 0004 "Project
 * and checkout"). Exit 3 for a repo with no remote, which cannot be cloned, for a folder there that holds
 * something else, and for a key whose label names no folder below the repos folder; exit 6 when git cannot clone, which
 * leaves no folder it made. Undefined for a key from before D10, a folder name, which names no remote.
 */
export function checkoutForGo(store: LedgerStore, home: string, slug: string, { keys, noRemote }: StoredRepo): RepoCheckout | undefined {
  const [key] = keys;
  if (isFolderName(key)) return undefined;
  const label = repoLabel(key);
  const byPath = `Run: ledger go ${slug} --repo <path of its checkout>`;
  if (noRemote) fail(`${slug} is a task of the repo ${label}, which has no remote, so this machine cannot clone it. ${holders(store, keys)} Copy a checkout of it to this machine. ${byPath}`, 3);
  const reposFolder = readReposFolder(home);
  const main = cloneFolder(reposFolder, key) ?? fail(`${slug} is a task of the repo ${key}, which names no folder in ${reposFolder}, so this machine cannot clone it there. ${byPath}`, 3);
  let cloned: string | undefined;
  if (exists(main)) {
    if (!isCheckoutOf(main, keys)) fail(`${slug} is a task of the repo ${label}, and this machine has no known checkout of it. ${main} is no checkout of it, so it cannot be cloned there. Move that folder away, or clone the repo elsewhere. ${byPath}`, 3);
  } else {
    cloned = cloneUrl(key);
    const madeFolder = mkdirSync(path.dirname(main), { recursive: true });
    // No prompt: a person may not be at the terminal, and a clone that waits for a password would hang the command.
    const { ok, stderr } = run(path.dirname(main), ['clone', '--quiet', cloned, main], { ...runEnv(), GIT_TERMINAL_PROMPT: '0' });
    if (!ok) {
      if (madeFolder !== undefined) rmSync(madeFolder, { recursive: true, force: true });
      needsOperator(`Could not clone ${cloned} to ${main} for ${slug}: ${stderr.split('\n').slice(-3).join(' ')} Clone it by hand. ${byPath}`);
    }
  }
  noteThisHost(store, home, findTasks(store), [key, main]);
  return { main, key, ...(cloned === undefined ? {} : { cloned }) };
}
