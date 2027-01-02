import type { DatabaseSync } from 'node:sqlite';

// Times only. The caller compares them with the append-only GitHub journal, so
// later news stays unread and nothing here writes a read receipt.
export type Decision = { space: string; repoId: string; number: number; head: string; at: number };
// `ended`: cards made by hand that Ledger ended with what they track.
export type Handled = { reports: Map<string, number>; ended: Map<string, number>; decisions: Decision[] };

export function readHandled(db: DatabaseSync): Handled {
  const exists = (name: string) =>
    !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
  const archived = (column: string) =>
    exists('removed_spaces') ? `AND ${column} NOT IN (SELECT id FROM removed_spaces)` : '';
  const reports = new Map<string, number>(), ended = new Map<string, number>();
  if (exists('progress')) {
    const visible = exists('progress_corrections')
      ? `AND NOT EXISTS (SELECT 1 FROM progress_corrections c WHERE c.spaceId=r.spaceId
          AND c.itemId=r.itemId AND c.hidden=r.revision)` : '';
    // A card that ended by itself has news that nobody saw. For a card that a
    // round made, the round shows it.
    const byGithub = exists('github_reports') ? `(r.itemId NOT LIKE 'round-%' AND EXISTS (SELECT 1 FROM github_reports g
      WHERE g.spaceId=r.spaceId AND g.itemId=r.itemId AND g.revision=r.revision))` : '0';
    for (const row of db.prepare(`SELECT r.itemId, MAX(r.at) AS at, ${byGithub} AS byGithub FROM progress r
      JOIN placements p ON p.spaceId=r.spaceId AND p.itemId=r.itemId AND p.removed=0
      WHERE r.stage IN ('Verified','Abandoned') ${archived('r.spaceId')} ${visible} GROUP BY r.itemId, byGithub`).all())
      (row.byGithub ? ended : reports).set(String(row.itemId), Number(row.at));
  }
  // An imported decision carries the import time, not the time of the decision.
  const decisions = exists('round_events') ? db.prepare(`SELECT json_extract(s.scope,'$[1]') AS space,
      s.repoId, e.number, e.head, MAX(e.at) AS at
    FROM round_events e JOIN round_sessions s ON s.roundId=e.roundId
    WHERE e.kind IN ('setup','workflow','skip','done') AND e.subjectKind='pr' AND e.head IS NOT NULL
      AND e.outcome IS NOT 'legacy' GROUP BY 1,2,3,4`).all() as Decision[] : [];
  return { reports, ended, decisions };
}
