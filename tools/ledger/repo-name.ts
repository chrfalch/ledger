// @ref LLP 0004#repo-by-name — a repo the operator names for a new task, and a repo key after the @ of a tree command's task.
import path from 'node:path';
import type { LiveData } from './dispatch.js';
import { fail } from './failure.js';
import { isFolder } from './files.js';
import { isRepoKey, repoLabel } from './repo-key.js';
import { byCodeUnit, type LedgerStore } from './store.js';

/** The repo keys the store files ledgers under, its old keys included, and the keys aliases point to. */
const storedRepos = (store: LedgerStore): string[] => [...store.backlog.repos(), ...store.active.repos(), ...store.archive.repos(), ...store.aliases.read().values()];

/** Every repo the store knows, by its ledgers, aliases or a host record, each by its current key, sorted. */
export function knownRepos(store: LedgerStore): string[] {
  const aliases = store.aliases.read();
  const hosted = store.hosts.list().flatMap(({ repos }) => Object.keys(repos));
  return [...new Set([...storedRepos(store), ...hosted].map((key) => aliases.get(key) ?? key))].sort(byCodeUnit);
}

/** Whether `repo`, as --repo or after the @ of a task name, is written as a path: absolute, `.`, `..` or `~`, or starting with ./, ../ or ~/. */
export const isRepoPath = (repo: string): boolean => path.isAbsolute(repo) || /^(?:\.\.?|~)(?:\/|$)/.test(repo);

/** `repo` with a leading `~` or `~/` read as the HOME `home`, as a shell would, for a path given in quotes. */
export const underHome = (repo: string, home: string): string => (repo === '~' || repo.startsWith('~/') ? path.join(home, repo.slice(1)) : repo);

const lastSegment = (key: string): string => key.slice(key.lastIndexOf('/') + 1);

/**
 * Whether `name` is shaped like an address, such as git.example/tools or host:2222/tools: it holds a :, or a / after a
 * first part with a ., as a host has and an owner on GitHub cannot. A name with neither, such as next.js, is plain.
 */
const isAddressShaped = (name: string): boolean => name.includes(':') || (name.includes('/') && name.slice(0, name.indexOf('/')).includes('.'));

/** Whether a text is `name` as a whole, ignoring case. */
function isNamed(name: string): (text: string) => boolean {
  const wanted = name.toLowerCase();
  return (text) => text.toLowerCase() === wanted;
}

/** The known keys that `key` is as a whole, ignoring case, sorted; keys that differ only in case are as many repos. */
export const keysNamed = (store: LedgerStore, key: string): string[] => knownRepos(store).filter(isNamed(key));

/**
 * The T3 project titles of a fresh live file, each with the current key of its project's repo, for a new task's name
 * alone (LLP 0004 "Repo by name"). `lacksMachine` is true when some host record has a T3 environment that the file
 * does not list, or lists as not reachable; a project on that machine may have the same title.
 */
export type T3Titles = { titles: { title: string; key: string }[]; lacksMachine: boolean };

/** The T3Titles of `live`; none without a fresh live file. */
export function t3Titles(store: LedgerStore, live: LiveData | undefined): T3Titles {
  if (live === undefined) return { titles: [], lacksMachine: false };
  const aliases = store.aliases.read();
  const titles = Object.values(live.environments).flatMap(({ projects }) =>
    projects.flatMap(({ title, repoKey }) => (title === undefined || repoKey === null ? [] : [{ title, key: aliases.get(repoKey) ?? repoKey }])));
  const reached = (environment: string): boolean => Object.hasOwn(live.environments, environment) && live.environments[environment].reachable;
  const lacksMachine = store.hosts.list().some(({ environment }) => environment !== undefined && !reached(environment));
  return { titles, lacksMachine };
}

/**
 * The current keys of the repos `name` names, ignoring case and only as a whole, sorted; empty when it names none. The
 * known keys it is win alone, each of them, as keys that differ only in case are as many repos. Else the keys of the
 * aliases it is, and, unless it is shaped like an address, which names that address and no other repo, each key whose
 * last path segment or label, such as chrfalch/ledger, it is; with `t3`, also the key of each T3 project title it is,
 * when the key is known, as a typed key must be.
 */
export function reposNamed(store: LedgerStore, name: string, t3?: T3Titles): string[] {
  const named = isNamed(name);
  const known = knownRepos(store);
  const exact = known.filter(named);
  if (exact.length > 0) return exact;
  const byAlias = [...store.aliases.read()].flatMap(([old, key]) => (named(old) ? [key] : []));
  const byName = isAddressShaped(name) ? [] : known.filter((key) => named(lastSegment(key)) || named(repoLabel(key)));
  const byTitle = (t3?.titles ?? []).flatMap(({ title, key }) => (named(title) && known.includes(key) ? [key] : []));
  return [...new Set([...byAlias, ...byName, ...byTitle])].sort(byCodeUnit);
}

/**
 * The one key of `keys`, what reposNamed finds for `name` with `t3`, when the operator must confirm it: a T3 project
 * title alone names it, and a machine T3 did not reach may hold another project of that title. Else undefined.
 */
export const titleToConfirm = (store: LedgerStore, name: string, t3: T3Titles, keys: readonly string[]): string | undefined =>
  t3.lacksMachine && keys.length === 1 && reposNamed(store, name).length === 0 ? keys[0] : undefined;

/** Why `typed` names the repo `key` only to confirm, as titleToConfirm finds it. */
export const titleOnlyText = (typed: string, key: string): string =>
  `${typed} matches only the T3 project title of ${key}, and a machine T3 did not reach may hold another project with that title.`;

/** Whether a folder is at `file` as far as this process can tell: one under a folder it may not enter counts as none. */
export function isFolderHere(file: string): boolean {
  try {
    return isFolder(file);
  } catch {
    return false;
  }
}

/** `keys` for a message, each path key that no folder here holds marked as another machine's. */
export const repoList = (keys: readonly string[]): string => keys.map((key) => (path.isAbsolute(key) && !isFolderHere(key) ? `${key} (not on this machine)` : key)).join(', ');

/**
 * The key of the one repo `name` names (reposNamed), T3 titles of `t3` in; undefined for none. Exit 1 when it names
 * several, listed whole, with `typed` as the operator wrote it, or a key the operator must confirm (titleToConfirm).
 */
export function oneRepoNamed(store: LedgerStore, name: string, typed: string, t3?: T3Titles): string | undefined {
  const keys = isRepoKey(name) ? reposNamed(store, name, t3) : [];
  if (keys.length > 1) fail(`${typed} names ${keys.length} repos: ${repoList(keys)}. Pass the key of the one you mean.`);
  const toConfirm = t3 === undefined ? undefined : titleToConfirm(store, name, t3, keys);
  if (toConfirm !== undefined) fail(`${titleOnlyText(typed, toConfirm)} Pass the key ${toConfirm} to confirm it.`);
  return keys[0];
}

/** Every repo the store knows, for the refusal of a name that names none. */
export function knownReposText(store: LedgerStore): string {
  const keys = knownRepos(store);
  return keys.length === 0 ? 'The ledger knows no repo yet, so pass the path of a checkout.' : `The repos the ledger knows: ${repoList(keys)}.`;
}
