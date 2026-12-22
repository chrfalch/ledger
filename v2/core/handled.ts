import type { DatabaseSync } from 'node:sqlite';

// Times only. The caller compares them with the append-only GitHub journal, so
// later news stays unread and nothing here writes a read receipt.
export type Decision = { space: string; repoId: string; number: number; head: string; at: number };
export type Handled = { reports: Map<string, number>; decisions: Decision[] };

export function readHandled(db: DatabaseSync): Handled {
  const exists = (name: string) =>
    !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
  const archived = (column: string) =>
    exists('removed_spaces') ? `AND ${column} NOT IN (SELECT id FROM removed_spaces)` : '';
  const reports = new Map<string, number>();
  if (exists('progress')) {
    const visible = exists('progress_corrections')
      ? `AND NOT EXISTS (SELECT 1 FROM progress_corrections c WHERE c.spaceId=r.spaceId
          AND c.itemId=r.itemId AND c.hidden=r.revision)` : '';
    for (const row of db.prepare(`SELECT r.itemId, MAX(r.at) AS at FROM progress r
      JOIN placements p ON p.spaceId=r.spaceId AND p.itemId=r.itemId AND p.removed=0
      WHERE r.stage IN ('Verified','Abandoned') ${archived('r.spaceId')} ${visible} GROUP BY r.itemId`).all())
      reports.set(String(row.itemId), Number(row.at));
  }
  // An imported decision carries the import time, not the time of the decision.
  const decisions = exists('round_events') ? db.prepare(`SELECT json_extract(s.scope,'$[1]') AS space,
      s.repoId, e.number, e.head, MAX(e.at) AS at
    FROM round_events e JOIN round_sessions s ON s.roundId=e.roundId
    WHERE e.kind IN ('workflow','skip','done') AND e.subjectKind='pr' AND e.head IS NOT NULL
      AND e.outcome IS NOT 'legacy' GROUP BY 1,2,3,4`).all() as Decision[] : [];
  return { reports, decisions };
}

// Logins are matched in memory while reading GitHub and never reach the journal.
export function ownLogins(db: DatabaseSync): Set<string> {
  const own = new Set<string>();
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE name IN ('events','removed_spaces')")
    .all().map(row => row.name);
  if (!tables.includes('events')) return own;
  const removed = tables.includes('removed_spaces') ? 'AND e.space NOT IN (SELECT id FROM removed_spaces)' : '';
  for (const { list } of db.prepare(`SELECT json_extract(e.result,'$.logins.own') AS list FROM events e
    WHERE e.item IS NULL AND e.space IS NOT NULL ${removed} AND e.revision=
      (SELECT MAX(revision) FROM events WHERE space=e.space AND item IS NULL)`).all())
    for (const login of list ? JSON.parse(String(list)) as string[] : []) own.add(login);
  return own;
}
