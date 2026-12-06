import { parseLedger, type Ledger } from './format.js';
import { samePath } from './paths.js';
import { fleetThreadOf, parseRecord } from './record.js';
import { repoKey } from './repo-key.js';
import { keyAndAliases, type LedgerStore, type StoredLedger } from './store.js';
import type { RepoOf, Task } from './tasks.js';

/** A T3 thread, with the T3 environment of the machine it runs on when known. */
export type T3Thread = { thread: string; environment?: string };

/** The T3 thread of a parent task; `fleet` when only its fleet thread note names it, which `/ledger-t3:fleet` runs in. */
export type ParentThread = T3Thread & { fleet?: true };

/**
 * The live ledger of the parent of `task`, active, also as the read-only copy of another machine's task, else backlog,
 * as `ledger show` finds it: in the repo of the parent's line, else, for a main in that line that is another machine's
 * path, the ledger of that slug whose own main it is (D65). The session hook runs this on every question, so it reads no
 * git per task and no archive; `repoOf` tells the repo of the parent's main, and a caller that must run no git at all
 * passes one that reads the store alone.
 */
function parentLedger(store: LedgerStore, task: Task, repoOf: RepoOf): { stored: StoredLedger; ledger: Ledger } | undefined {
  const parent = task.ledger.location.parent;
  if (parent === undefined) return undefined;
  const live = (repos: readonly string[]) =>
    [store.active, store.backlog].flatMap((place) =>
      repos.flatMap((each) =>
        place
          .list(each)
          .filter((stored) => stored.name === parent.slug || stored.text.includes(parent.slug))
          .map((stored) => ({ stored, ledger: parseLedger(stored.text) })),
      ),
    );
  const named = ({ stored, ledger }: { stored: StoredLedger; ledger: Ledger }): boolean => (ledger.slug ?? stored.name) === parent.slug;
  const aliases = store.aliases.read();
  const repo = parent.main === undefined ? task.repo : repoOf(parent.main);
  const inRepo = repo === undefined ? undefined : live(keyAndAliases(aliases, aliases.get(repo) ?? repo)).find(named);
  if (inRepo !== undefined || parent.main === undefined) return inRepo;
  const { main } = parent;
  return live([...new Set([...store.active.repos(), ...store.backlog.repos()])]).find((entry) => named(entry) && entry.ledger.location.main !== undefined && samePath(entry.ledger.location.main, main));
}

/** The parent's `- thread:` and `- environment:` Location bullets, else its fleet thread note, which goes with the fleet. */
export function parentThread(store: LedgerStore, task: Task, repoOf: RepoOf = repoKey): ParentThread | undefined {
  const found = parentLedger(store, task, repoOf);
  if (found === undefined) return undefined;
  const { thread, environment } = found.ledger.location;
  if (thread === undefined) {
    const fleet = fleetThreadOf(parseRecord(found.stored.text));
    return fleet && { ...fleet, fleet: true };
  }
  return environment === undefined ? { thread } : { thread, environment };
}
