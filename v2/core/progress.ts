import type { DatabaseSync } from 'node:sqlite';

const stages = ['Working', 'Review', 'Blocked', 'Deferred', 'Verified'] as const;
const reviewers = ['orchestrator', 'independent', 'operator'] as const;
type Review = { reviewer: typeof reviewers[number]; check: string; evidence: string };
export type Report = {
  itemId: string; spaceId: string; revision: number; agent: string;
  stage: typeof stages[number]; note: string; review?: Review;
};
export type Update = Pick<Report, 'revision' | 'agent' | 'stage' | 'note'> & { at: number; review?: Review & { since: number } };

function line(value: unknown) {
  return typeof value === 'string' && value.trim() && value.length <= 240 &&
    !/[\u0000-\u001f\u007f-\u009f\u2028\u2029\ud800-\udfff]/u.test(value);
}

function reviewReader(db: DatabaseSync) {
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='progress_reviews'").get())
    return db.prepare('SELECT reviewer, "check", evidence, since FROM progress_reviews WHERE spaceId=? AND itemId=? AND revision=?');
}

// Manual observations by the local coordinator. Never grant execution rights,
// satisfy prerequisites or touch the task's planning revision.
export function report(db: DatabaseSync, input: Report) {
  const { itemId, spaceId, revision, agent, stage, note } = input;
  if (!Number.isSafeInteger(revision) || revision < 0 || !stages.includes(stage) ||
      typeof agent !== 'string' || !/^[a-zA-Z0-9 ._-]{1,24}$/.test(agent) || !agent.trim() ||
      typeof note !== 'string' || !note.trim() || note.length > 240 ||
      /[\u0000-\u001f\ud800-\udfff]/u.test(note)) throw Error('Invalid progress report');
  const { review } = input;
  if (stage === 'Review' ? !review || Object.keys(review).length !== 3 ||
      !reviewers.includes(review.reviewer) || !line(review.check) || !line(review.evidence)
    : review !== undefined) throw Error('Review alone requires reviewer, check and evidence');
  const task = db.prepare(`SELECT 1 FROM placements p JOIN items i ON i.id=p.itemId
    WHERE p.spaceId=? AND p.itemId=? AND p.removed=0 AND i.kind='task'`).get(spaceId, itemId);
  if (!task) throw Error('Expected a placed task');
  db.exec(`CREATE TABLE IF NOT EXISTS progress (
    spaceId TEXT, itemId TEXT, revision INTEGER, agent TEXT NOT NULL, stage TEXT NOT NULL,
    note TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(spaceId,itemId,revision)
  ) STRICT`);
  const last = db.prepare('SELECT * FROM progress WHERE spaceId=? AND itemId=? ORDER BY revision DESC LIMIT 1')
    .get(spaceId, itemId);
  const prior = last?.stage === 'Review' ? reviewReader(db)?.get(spaceId, itemId, last.revision) : undefined;
  if (last && last.revision === revision + 1 && last.agent === agent && last.stage === stage && last.note === note &&
      prior?.reviewer === review?.reviewer && prior?.check === review?.check && prior?.evidence === review?.evidence)
    return last.revision;
  if ((last?.revision ?? 0) !== revision) throw Error('Stale progress revision');
  const at = Date.now();
  if (review) {
    // Keep the positional progress format readable by earlier installations.
    db.exec(`CREATE TABLE IF NOT EXISTS progress_reviews (
      spaceId TEXT, itemId TEXT, revision INTEGER, reviewer TEXT NOT NULL, "check" TEXT NOT NULL,
      evidence TEXT NOT NULL, since INTEGER NOT NULL, PRIMARY KEY(spaceId,itemId,revision)
    ) STRICT`);
    const since = prior?.since ?? (last?.stage === 'Review' ? db.prepare(`SELECT at FROM progress
      WHERE spaceId=? AND itemId=? AND revision > COALESCE((SELECT MAX(revision) FROM progress
        WHERE spaceId=? AND itemId=? AND stage!='Review'), 0) ORDER BY revision LIMIT 1`)
      .get(spaceId, itemId, spaceId, itemId)?.at : at);
    db.prepare('INSERT INTO progress_reviews VALUES (?,?,?,?,?,?,?)')
      .run(spaceId, itemId, revision + 1, review.reviewer, review.check, review.evidence, since ?? at);
  }
  db.prepare('INSERT INTO progress VALUES (?,?,?,?,?,?,?)')
    .run(spaceId, itemId, revision + 1, agent, stage, note, at);
  return revision + 1;
}

export function recent(db: DatabaseSync, spaceId: string, ids: Set<string>) {
  const updates = new Map<string, Update[]>();
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='progress'").get()) return updates;
  const reviews = reviewReader(db);
  const query = db.prepare(`SELECT revision, agent, stage, note, at FROM progress
    WHERE spaceId=? AND itemId=? ORDER BY revision DESC LIMIT 5`);
  for (const id of ids) {
    const rows = query.all(spaceId, id) as unknown as Update[];
    for (const row of rows) {
      if (reviews && row.stage === 'Review') {
        const detail = reviews.get(spaceId, id, row.revision);
        if (detail) row.review = detail as NonNullable<Update['review']>;
      }
    }
    if (rows.length) updates.set(id, rows);
  }
  return updates;
}
