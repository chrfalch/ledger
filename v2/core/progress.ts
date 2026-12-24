import type { DatabaseSync } from 'node:sqlite';

const stages = ['Working', 'Review', 'Waiting', 'Blocked', 'Deferred', 'Verified', 'Archived', 'Abandoned'] as const;
// A finished or parked task asks nothing of the operator.
const asking: readonly string[] = ['Working', 'Review', 'Waiting', 'Blocked'];
const reviewers = ['orchestrator', 'independent', 'operator'] as const;
type Review = { reviewer: typeof reviewers[number]; check: string; evidence: string };
export type Report = {
  itemId: string; spaceId: string; revision: number; agent: string;
  stage: typeof stages[number]; note: string; review?: Review; needs?: string; hideRevisions?: number[];
};
export type Update = Pick<Report, 'revision' | 'agent' | 'stage' | 'note' | 'needs'> & {
  at: number; review?: Review & { since: number };
  // When the same request was first made, and when the operator marked it done.
  needsSince?: number; operatorDone?: number;
};

function line(value: unknown) {
  return typeof value === 'string' && value.trim() && value.length <= 240 &&
    !/[\u0000-\u001f\u007f-\u009f\u2028\u2029\ud800-\udfff]/u.test(value);
}

export function hasTable(db: DatabaseSync, name: string) {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
}
const hasCorrections = (db: DatabaseSync) => hasTable(db, 'progress_corrections');

function reviewReader(db: DatabaseSync) {
  if (hasTable(db, 'progress_reviews'))
    return db.prepare('SELECT reviewer, "check", evidence, since FROM progress_reviews WHERE spaceId=? AND itemId=? AND revision=?');
}

// Manual observations by the local coordinator. Never grant execution rights,
// satisfy prerequisites or touch the task's planning revision.
export function report(db: DatabaseSync, input: Report) {
  const { itemId, spaceId, revision, agent, stage, note } = input;
  if (!Number.isSafeInteger(revision) || revision < 0) throw Error('revision must be a non-negative integer');
  if (!stages.includes(stage)) throw Error('stage must be one of ' + stages.join(', '));
  if (typeof agent !== 'string' || !/^[a-zA-Z0-9 ._-]{1,24}$/.test(agent) || !agent.trim())
    throw Error('agent must be nonblank and contain 1–24 ASCII letters, digits, spaces, dots, underscores or hyphens');
  if (!line(note)) throw Error('note must be one nonblank line of at most 240 characters');
  const { review, needs, hideRevisions = [] } = input;
  if (needs !== undefined && !asking.includes(stage)) throw Error('needs must be omitted for ' + stage);
  if (needs !== undefined && !line(needs)) throw Error('needs must be one nonblank line of at most 240 characters');
  if (!Array.isArray(hideRevisions) || new Set(hideRevisions).size !== hideRevisions.length ||
      hideRevisions.some(n => !Number.isSafeInteger(n) || n < 1 || n > revision))
    throw Error('hideRevisions must list distinct positive report revisions up to the supplied revision');
  const hidden = [...hideRevisions].sort((a, b) => a - b);
  const required = 'Review requires reviewer, check and evidence';
  if (stage === 'Review') {
    if (!review || Object.keys(review).length !== 3) throw Error(required + ' in the review object, with no other fields');
    if (!reviewers.includes(review.reviewer)) throw Error(required + '. review.reviewer must be one of ' + reviewers.join(', '));
    for (const field of ['check', 'evidence'] as const)
      if (!line(review[field])) throw Error(required + '. review.' + field + ' must be one nonblank line of at most 240 characters');
  } else if (review !== undefined) throw Error(required + '. Omit review for ' + stage);
  const task = db.prepare(`SELECT 1 FROM placements p JOIN items i ON i.id=p.itemId
    WHERE p.spaceId=? AND p.itemId=? AND p.removed=0 AND i.kind='task'`).get(spaceId, itemId);
  if (!task) throw Error('Expected a placed task');
  db.exec(`CREATE TABLE IF NOT EXISTS progress (
    spaceId TEXT, itemId TEXT, revision INTEGER, agent TEXT NOT NULL, stage TEXT NOT NULL,
    note TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(spaceId,itemId,revision)
  ) STRICT`);
  if (hidden.length) db.exec(`CREATE TABLE IF NOT EXISTS progress_corrections (
    spaceId TEXT, itemId TEXT, hidden INTEGER, correction INTEGER NOT NULL,
    PRIMARY KEY(spaceId,itemId,hidden)
  ) STRICT`);
  const last = db.prepare('SELECT * FROM progress WHERE spaceId=? AND itemId=? ORDER BY revision DESC LIMIT 1')
    .get(spaceId, itemId);
  const prior = last?.stage === 'Review' ? reviewReader(db)?.get(spaceId, itemId, last.revision) : undefined;
  const asked = last && hasTable(db, 'progress_needs') ? db.prepare(`SELECT needs, since FROM progress_needs
    WHERE spaceId=? AND itemId=? AND revision=?`).get(spaceId, itemId, last.revision) : undefined;
  if (last && last.revision === revision + 1 && last.agent === agent && last.stage === stage && last.note === note && asked?.needs === needs &&
      prior?.reviewer === review?.reviewer && prior?.check === review?.check && prior?.evidence === review?.evidence) {
    const previous = hasCorrections(db) ? db.prepare(`SELECT hidden FROM progress_corrections
      WHERE spaceId=? AND itemId=? AND correction=? ORDER BY hidden`).all(spaceId, itemId, last.revision) : [];
    if (previous.length === hidden.length && previous.every((row, i) => row.hidden === hidden[i])) return last.revision;
  }
  if ((last?.revision ?? 0) !== revision) throw Error('Stale progress revision');
  if (hidden.length) {
    const correct = db.prepare(`INSERT OR IGNORE INTO progress_corrections
      SELECT spaceId, itemId, revision, ? FROM progress WHERE spaceId=? AND itemId=? AND revision=?`);
    for (const target of hidden) {
      if (!correct.run(revision + 1, spaceId, itemId, target).changes)
        throw Error('hideRevisions includes a missing or already hidden revision ' + target);
    }
  }
  const at = Date.now();
  if (review) {
    // Keep the positional progress format readable by earlier installations.
    db.exec(`CREATE TABLE IF NOT EXISTS progress_reviews (
      spaceId TEXT, itemId TEXT, revision INTEGER, reviewer TEXT NOT NULL, "check" TEXT NOT NULL,
      evidence TEXT NOT NULL, since INTEGER NOT NULL, PRIMARY KEY(spaceId,itemId,revision)
    ) STRICT`);
    const since = hidden.includes(revision) ? at : prior?.since ?? (last?.stage === 'Review' ? db.prepare(`SELECT at FROM progress
      WHERE spaceId=? AND itemId=? AND revision > COALESCE((SELECT MAX(revision) FROM progress
        WHERE spaceId=? AND itemId=? AND stage!='Review'), 0) ORDER BY revision LIMIT 1`)
      .get(spaceId, itemId, spaceId, itemId)?.at : at);
    db.prepare('INSERT INTO progress_reviews VALUES (?,?,?,?,?,?,?)')
      .run(spaceId, itemId, revision + 1, review.reviewer, review.check, review.evidence, since ?? at);
  }
  if (needs !== undefined) {
    db.exec(`CREATE TABLE IF NOT EXISTS progress_needs (
      spaceId TEXT, itemId TEXT, revision INTEGER, needs TEXT NOT NULL, since INTEGER NOT NULL,
      PRIMARY KEY(spaceId,itemId,revision)
    ) STRICT`);
    db.prepare('INSERT INTO progress_needs VALUES (?,?,?,?,?)').run(spaceId, itemId, revision + 1, needs,
      asked?.needs === needs && !hidden.includes(revision) ? asked.since : at);
  }
  db.prepare('INSERT INTO progress VALUES (?,?,?,?,?,?,?)')
    .run(spaceId, itemId, revision + 1, agent, stage, note, at);
  return revision + 1;
}

// Few reports have a request, so read those of the space at once.
export function detailReader(db: DatabaseSync, spaceId: string) {
  const reviews = reviewReader(db);
  const extra = new Map<string, Partial<Update>>();
  if (hasTable(db, 'progress_needs'))
    for (const r of db.prepare('SELECT itemId, revision, needs, since FROM progress_needs WHERE spaceId=?').iterate(spaceId))
      extra.set(r.itemId + ':' + r.revision, { needs: String(r.needs), needsSince: Number(r.since) });
  if (hasTable(db, 'inbox_done'))
    for (const r of db.prepare("SELECT task, key, at FROM inbox_done WHERE space=? AND kind='report'").iterate(spaceId)) {
      const key = r.task + ':' + r.key;
      extra.set(key, { ...extra.get(key), operatorDone: Number(r.at) });
    }
  return (id: string, rows: Update[]) => {
    for (const row of rows) {
      const review = row.stage === 'Review' && reviews?.get(spaceId, id, row.revision);
      if (review) row.review = review as NonNullable<Update['review']>;
      Object.assign(row, extra.get(id + ':' + row.revision));
    }
  };
}

// Only explicit audit reads include superseded observations and the correction trail.
export function audit(db: DatabaseSync, spaceId: string, itemId: string) {
  type Record = Update & { hideRevisions?: number[] };
  if (!hasTable(db, 'progress')) return [] as Record[];
  const rows = db.prepare(`SELECT revision, agent, stage, note, at FROM progress
    WHERE spaceId=? AND itemId=? ORDER BY revision DESC`).all(spaceId, itemId) as unknown as Record[];
  detailReader(db, spaceId)(itemId, rows);
  if (hasCorrections(db)) {
    const byRevision = new Map(rows.map(row => [row.revision, row]));
    for (const { correction, hidden } of db.prepare(`SELECT correction, hidden FROM progress_corrections
      WHERE spaceId=? AND itemId=? ORDER BY hidden`).all(spaceId, itemId)) {
      const row = byRevision.get(Number(correction))!;
      (row.hideRevisions ??= []).push(Number(hidden));
    }
  }
  return rows;
}

export function recent(db: DatabaseSync, spaceId: string, ids: Set<string>, limit = 5) {
  const updates = new Map<string, Update[]>();
  if (!hasTable(db, 'progress')) return updates;
  const details = detailReader(db, spaceId);
  const visible = hasCorrections(db)
    ? `AND NOT EXISTS (SELECT 1 FROM progress_corrections c WHERE c.spaceId=progress.spaceId
        AND c.itemId=progress.itemId AND c.hidden=progress.revision)` : '';
  const query = db.prepare(`SELECT revision, agent, stage, note, at FROM progress
    WHERE spaceId=? AND itemId=? ${visible} ORDER BY revision DESC LIMIT ?`);
  for (const id of ids) {
    const rows = query.all(spaceId, id, limit) as unknown as Update[];
    details(id, rows);
    if (rows.length) updates.set(id, rows);
  }
  return updates;
}
