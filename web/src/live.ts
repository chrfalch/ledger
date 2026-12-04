import type { BoardTask } from '../../tools/ledger/board.ts';

type TaskStamp = Pick<BoardTask, 'slug' | 'status' | 'updated'>;

/**
 * The repo that holds the task with this slug. A slug can exist in several repos' boards:
 * a live task beats a retired one, then the one updated last wins.
 */
export function findTaskRepo(repos: { name: string; tasks: TaskStamp[] }[], slug: string) {
  const matches = repos.flatMap(({ name, tasks }) => tasks.filter((t) => t.slug === slug).map((task) => ({ name, task })));
  const isLive = (task: TaskStamp) => Number(task.status !== 'retired');
  return matches.sort((a, b) => isLive(b.task) - isLive(a.task) || b.task.updated.localeCompare(a.task.updated))[0]?.name;
}

/** The repos whose board differs between two sets of boards, keyed by repo. */
export function updatedRepos<T>(previous: Record<string, T>, next: Record<string, T>) {
  return Object.keys(next).filter((repo) => JSON.stringify(previous[repo]) !== JSON.stringify(next[repo]));
}

/** A span of time in its largest whole unit, up to hours, then days: "4 s", "2 min", "3 h", "2 d". */
export function elapsed(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds} s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min`;
  if (seconds < 48 * 3600) return `${Math.floor(seconds / 3600)} h`;
  return `${Math.floor(seconds / 86400)} d`;
}
