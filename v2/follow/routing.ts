import type { DatabaseSync } from 'node:sqlite';
import type { PrLink } from '../core/pr-requirements.js';
import type { Followed, Key } from './store.js';

// Join the append-only observer journal to current planning links without
// copying events or mutating the observer on a planning retry or dry run.
export function routePulls(db: DatabaseSync, links: PrLink[]) {
  const key = (p: Key) => p.repoId + '#' + p.number;
  const index = new Map<string, Map<string, PrLink>>();
  for (const link of links) {
    if (link.removed) continue;
    const id = key(link.pr);
    const tasks = index.get(id) ?? new Map<string, PrLink>();
    tasks.set(link.taskId, link);
    index.set(id, tasks);
  }
  function matching(record: Key, cursor: number) {
    return [...(index.get(key(record))?.values() ?? [])].filter(l => cursor > (l.afterCursor ?? 0));
  }
  function tasks(record: Followed, cursor = Infinity) {
    return [...new Set([...record.tasks, ...matching(record, cursor).map(l => l.taskId)])];
  }
  db.function('ledger_tasks', (body, cursor) => JSON.stringify(tasks(JSON.parse(String(body)), Number(cursor))));
  return { tasks, matching };
}
