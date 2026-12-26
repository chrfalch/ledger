import { lstatSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { PrLink } from '../core/pr-requirements.js';
import { FollowStore } from '../follow/store.js';

// A single operator shares receipts across devices. Browser requests never
// contact GitHub or provision a database.
const reader = 'operator';

export function access<T>(file: string | undefined, write: boolean, work: (store: FollowStore, db: DatabaseSync) => T) {
  const stat = file && lstatSync(file, { throwIfNoEntry: false });
  if (!file || !stat) return null;
  if (!stat.isFile()) throw Error('Invalid PR database');
  const db = new DatabaseSync(file, { readOnly: !write });
  try {
    db.exec('PRAGMA busy_timeout=500');
    db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
    const store = new FollowStore(db, false);
    const result = work(store, db);
    db.exec('COMMIT');
    return result;
  } finally { db.close(); }
}

export function readInbox(file: string | undefined, after: number) {
  return access(file, false, store => {
    const { cursor, items } = store.inbox(reader, after, 25);
    return { ...store.unread(reader), cursor, items: items.map(item => {
      const { observation, changes } = store.item(reader, item.cursor).record;
      return {
        changes, cursor: item.cursor, url: item.url, kind: item.kind, at: item.at,
        state: observation?.state ?? null, head: observation?.head ?? null,
        checks: observation?.checks ?? null, tasks: item.tasks,
      };
    }) };
  }) ?? { unread: 0, cursor: after, items: [] };
}

export function markRead(file: string | undefined, cursor: number) {
  return access(file, true, store => {
    try { return store.markRead(reader, cursor); }
    catch (error) {
      if (error instanceof Error && error.message === 'Unknown inbox item') return null;
      throw error;
    }
  });
}

/** How often the board was read without PR evidence. A body read like that is not kept. */
export const missed = { reads: 0 };

// Observer outages must not prevent viewing the board or imply a merge.
export function observedPrs(file: string | undefined, links: PrLink[]) {
  const keys = new Map(links.filter(l => !l.removed).map(({ pr }) => [pr.repoId + '#' + pr.number, pr]));
  if (!keys.size) return [];
  try {
    return access(file, false, store => [...keys.values()].flatMap(key => {
      const record = store.get(key);
      return record?.active ? [record] : [];
    })) ?? [];
  } catch { missed.reads++; return []; }
}
