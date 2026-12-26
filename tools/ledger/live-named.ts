import { parseLedger, type TaskRef } from './format.js';
import { repoKey } from './repo-key.js';
import { keyAndAliases, type LedgerStore } from './store.js';
import { asActiveTask, backlogTasks, findTasks, type Task } from './tasks.js';

/**
 * The live tasks `ref` names in its own repo, in the order findTasks gives them: the active ones, else the backlog ones,
 * as an active task hides a backlog ledger of its slug. They are found by the slug in the text, which may not be the
 * record's name. Only the records of that repo are read, and git is asked only about a task found.
 */
function liveInRepo(store: LedgerStore, { slug, main }: Required<TaskRef>): Task[] {
  const key = repoKey(main);
  const aliases = store.aliases.read();
  const isOfRepo = (repo: string): boolean => keyAndAliases(aliases, aliases.get(repo) ?? repo).includes(key);
  const { active, backlog } = store;
  const started = active
    .repos()
    .filter(isOfRepo)
    .flatMap((repo) => active.list(repo))
    .filter(({ name, text }) => (parseLedger(text).slug ?? name) === slug)
    .map((entry) => asActiveTask(store, entry));
  if (started.length > 0) return started;
  // What backlogTasks reads is named one by one, as a store may inherit it, which a spread does not copy.
  const ofRepo = { ...backlog, repos: () => backlog.repos().filter(isOfRepo), list: (repo: string) => backlog.list(repo) };
  return backlogTasks({ ...store, aliases: store.aliases, backlog: ofRepo }).filter((task) => task.slug === slug);
}

/**
 * Tasks in which findNamed, findNamedOfOneRepo and theTask find for `ref` what they find among all tasks: a live task of
 * its repo is found first, so the archive and the other repos are read only when that repo has none.
 */
export function tasksNaming(store: LedgerStore, ref: Required<TaskRef>): Task[] {
  const live = liveInRepo(store, ref);
  return live.length > 0 ? live : findTasks(store);
}
