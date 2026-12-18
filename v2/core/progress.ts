import type { DatabaseSync } from 'node:sqlite';

const stages = ['Working', 'Review', 'Blocked', 'Deferred', 'Verified'] as const;
export type Report = {
  itemId: string; spaceId: string; revision: number; agent: string;
  stage: typeof stages[number]; note: string;
};
export type Update = Pick<Report, 'revision' | 'agent' | 'stage' | 'note'> & { at: number };

// Manual observations by the local coordinator. Never grant execution rights,
// satisfy prerequisites or touch the task's planning revision.
export function report(db: DatabaseSync, input: Report) {
  const { itemId, spaceId, revision, agent, stage, note } = input;
  if (!Number.isSafeInteger(revision) || revision < 0 || !stages.includes(stage) ||
      typeof agent !== 'string' || !/^[a-zA-Z0-9 ._-]{1,24}$/.test(agent) || !agent.trim() ||
      typeof note !== 'string' || !note.trim() || note.length > 240 ||
      /[\u0000-\u001f\ud800-\udfff]/u.test(note)) throw Error('Invalid progress report');
  const task = db.prepare(`SELECT 1 FROM placements p JOIN items i ON i.id=p.itemId
    WHERE p.spaceId=? AND p.itemId=? AND p.removed=0 AND i.kind='task'`).get(spaceId, itemId);
  if (!task) throw Error('Expected a placed task');
  db.exec(`CREATE TABLE IF NOT EXISTS progress (
    spaceId TEXT, itemId TEXT, revision INTEGER, agent TEXT NOT NULL, stage TEXT NOT NULL,
    note TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(spaceId,itemId,revision)
  ) STRICT`);
  const last = db.prepare('SELECT * FROM progress WHERE spaceId=? AND itemId=? ORDER BY revision DESC LIMIT 1')
    .get(spaceId, itemId);
  if (last && last.revision === revision + 1 && last.agent === agent && last.stage === stage && last.note === note)
    return last.revision;
  if ((last?.revision ?? 0) !== revision) throw Error('Stale progress revision');
  db.prepare('INSERT INTO progress VALUES (?,?,?,?,?,?,?)')
    .run(spaceId, itemId, revision + 1, agent, stage, note, Date.now());
  return revision + 1;
}

export function recent(db: DatabaseSync, spaceId: string, ids: Set<string>) {
  const updates = new Map<string, Update[]>();
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='progress'").get()) return updates;
  const query = db.prepare(`SELECT revision, agent, stage, note, at FROM progress
    WHERE spaceId=? AND itemId=? ORDER BY revision DESC LIMIT 5`);
  for (const id of ids) {
    const rows = query.all(spaceId, id);
    if (rows.length) updates.set(id, rows as Update[]);
  }
  return updates;
}
