import type { DatabaseSync } from 'node:sqlite';
import type { PrLink } from '../core/pr-requirements.js';
import { readJournal, type Fact } from './journal.js';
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
  function linked(pull: string, cursor: number) {
    return [...(index.get(pull)?.values() ?? [])].filter(l => cursor > (l.afterCursor ?? 0));
  }
  function merged(own: string[], pull: string, cursor: number) {
    return index.has(pull) ? [...new Set([...own, ...linked(pull, cursor).map(l => l.taskId)])] : own;
  }
  const matching = (record: Key, cursor: number) => linked(key(record), cursor);
  const tasks = (record: Followed, cursor = Infinity) => [...new Set(merged(record.tasks, key(record), cursor))];
  const journal = readJournal(db);
  const { facts } = journal;
  // The tasks of one journal row, without reading its body again.
  const routed = (fact: Fact) => merged(fact.tasks, fact.subject.pull, fact.cursor);
  db.function('ledger_tasks', cursor => {
    const fact = facts.get(Number(cursor));
    return fact ? JSON.stringify(routed(fact)) : '[]';
  });
  return { tasks, matching, journal, facts, routed };
}
