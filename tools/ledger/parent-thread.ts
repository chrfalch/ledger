import type { ChildOf } from './dispatch.js';
import { parseLedger, type Ledger } from './format.js';
import { samePath } from './paths.js';
import { repoKey } from './repo-key.js';
import { keyAndAliases, type LedgerStore } from './store.js';
import type { RepoOf, Task } from './tasks.js';

/** A T3 thread, with the T3 environment of the machine it runs on when known. */
export type T3Thread = { thread: string; environment?: string };

const THREAD_AT = /^([^\s@]+)@([^\s@]+)$/;

/** `<thread>@<environment>`, as `ledger go --from` takes it and a `- started by:` bullet keeps it; undefined for any other text. */
export function parseThreadAt(text: string): Required<T3Thread> | undefined {
  const [, thread, environment] = THREAD_AT.exec(text) ?? [];
  return thread === undefined || environment === undefined ? undefined : { thread, environment };
}

/**
 * The live ledgers of the parent of `task`, active, also as the read-only copy of another machine's task, then backlog,
 * as `ledger show` finds them: in the repo of the parent's line, else in any repo. A copy counts only when it is this
 * task's parent: the line names no main, or the copy's own main is that one, or its ## Children lists `task`; so a task
 * of the same slug in another repo never stands in for it (D65). The session hook runs this on every question, so it reads
 * no git per task and no archive; `repoOf` tells the repo of the parent's main, and a caller that must run no git at all
 * passes one that reads the store alone.
 */
function parentLedgers(store: LedgerStore, task: Task, repoOf: RepoOf): Ledger[] {
  const parent = task.ledger.location.parent;
  if (parent === undefined) return [];
  const listsTask = (ledger: Ledger): boolean =>
    ledger.children.some(({ slug, main }) => slug === task.slug && (main === undefined || task.main === undefined || samePath(main, task.main)));
  const isParent = (ledger: Ledger): boolean =>
    parent.main === undefined || (ledger.location.main !== undefined && samePath(ledger.location.main, parent.main)) || listsTask(ledger);
  const live = (repos: readonly string[]): Ledger[] =>
    [store.active, store.backlog].flatMap((place) =>
      repos.flatMap((each) =>
        place
          .list(each)
          .filter((stored) => stored.name === parent.slug || stored.text.includes(parent.slug))
          .flatMap((stored) => {
            const ledger = parseLedger(stored.text);
            return (ledger.slug ?? stored.name) === parent.slug && isParent(ledger) ? [ledger] : [];
          }),
      ),
    );
  const aliases = store.aliases.read();
  const repo = parent.main === undefined ? task.repo : repoOf(parent.main);
  const inRepo = repo === undefined ? [] : live(keyAndAliases(aliases, aliases.get(repo) ?? repo));
  if (inRepo.length > 0 || parent.main === undefined) return inRepo;
  return live([...new Set([...store.active.repos(), ...store.backlog.repos()])]);
}

/**
 * `task` as the child of a parent that runs on a known host: the one whose record names the T3 environment of the
 * parent's thread, as a `thread@environment` address names its host (LLP 0004 "Parent signal"). Undefined for a task
 * with no parent, or one whose parent runs in no thread a host record names.
 */
export function childOf(store: LedgerStore, task: Task, repoOf: RepoOf = repoKey): ChildOf | undefined {
  const parent = task.ledger.location.parent;
  const environment = parent === undefined ? undefined : parentThread(store, task, repoOf)?.environment;
  const host = environment === undefined ? undefined : store.hosts.list().find((record) => record.environment === environment)?.host;
  return parent === undefined || host === undefined ? undefined : { slug: task.slug, parent: parent.slug, host };
}

/** The `- thread:` and `- environment:` Location bullets of the parent of `task`, from the first of its live ledgers that names a thread. */
export function parentThread(store: LedgerStore, task: Task, repoOf: RepoOf = repoKey): T3Thread | undefined {
  for (const { location } of parentLedgers(store, task, repoOf)) {
    const { thread, environment } = location;
    if (thread !== undefined) return environment === undefined ? { thread } : { thread, environment };
  }
  return undefined;
}
