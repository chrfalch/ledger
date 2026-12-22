import type { DatabaseSync } from 'node:sqlite';
import type { Followed, Key } from './store.js';

type Request = Key & { requestedAt: number };
const cooldown = 60_000;

function provision(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS github_refreshes (
    repoId TEXT NOT NULL, number INTEGER NOT NULL, requestedAt INTEGER NOT NULL, pending INTEGER NOT NULL,
    PRIMARY KEY(repoId, number)
  ) STRICT`);
}

// Keep one row per identity, even after consumption. Shared links and retries
// cannot bypass the cooldown or move a waiting request to the end of the queue.
export function queueRefresh(db: DatabaseSync, ref: Key, now = Date.now()) {
  provision(db);
  return db.prepare(`INSERT INTO github_refreshes VALUES (?,?,?,1)
    ON CONFLICT(repoId, number) DO UPDATE SET requestedAt=excluded.requestedAt, pending=1
    WHERE pending=0 AND requestedAt<=?`).run(ref.repoId, ref.number, now, now - cooldown).changes === 1;
}

// Explains why nothing was queued. A just-read PR and a recent request share the
// same cooldown. retryAt is when a new request can be accepted.
export function requestRefresh(db: DatabaseSync, record: Followed, now = Date.now()):
  { status: 'queued' | 'already-queued' } | { status: 'cooling-down'; retryAt: number } {
  const readAt = record.observation?.at;
  if (record.gapAt === null && readAt !== undefined && now - readAt < cooldown)
    return { status: 'cooling-down', retryAt: readAt + cooldown };
  if (queueRefresh(db, record, now)) return { status: 'queued' };
  const row = db.prepare('SELECT requestedAt,pending FROM github_refreshes WHERE repoId=? AND number=?')
    .get(record.repoId, record.number)!;
  return row.pending ? { status: 'already-queued' } : { status: 'cooling-down', retryAt: Number(row.requestedAt) + cooldown };
}

export function pendingRefreshes(db: DatabaseSync): Request[] {
  provision(db);
  return db.prepare(`SELECT repoId,number,requestedAt FROM github_refreshes WHERE pending=1
    ORDER BY requestedAt,repoId,number`).all().map(row => ({ ...row } as Request));
}

// A late acknowledgement must never clear a newer request.
export function finishRefresh(db: DatabaseSync, ref: Key, requestedAt: number): void {
  provision(db);
  db.prepare('UPDATE github_refreshes SET pending=0 WHERE repoId=? AND number=? AND requestedAt=?')
    .run(ref.repoId, ref.number, requestedAt);
}
