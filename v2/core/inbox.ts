import type { DatabaseSync } from 'node:sqlite';
import * as graph from './graph-attention.js';
import { asksOperator } from './parent-progress.js';
import { hasTable, recent, type Update } from './progress.js';

export { asksOperator };

// What an operator marks as done: one exact report, one ready signal or one reason.
export type InboxKey = { space: string; task: string } & ({ kind: 'report' | 'ready'; key: number } | { kind: 'reason'; key: string });
// Something Ledger observed that needs the operator, without a report that asks.
// It begins at `at` and is listed while its source still returns it. "key" names
// this one occurrence, so Done never covers a later one. The source records the
// answer itself when Done is not enough.
// @ref LLP 0014#operator-inbox
export type Reason = Task & { key: string; why: string; at: number; by?: string; pull?: { label: string; url: string } };
type Task = { space: string; task: string; title: string };
export type InboxReport = Task & { report: Update };
export type InboxReady = Task & { id: number; at: number; text: string };

// Current state, never an unread mark. Read the latest reports only, so the
// cost does not grow with the cards in a space.
// @ref LLP 0014#operator-inbox
export function inboxState(db: DatabaseSync, spaces: string[]) {
  const scope = JSON.stringify(spaces);
  const reports: InboxReport[] = [];
  if (hasTable(db, 'progress')) {
    const shown = (row: string) => hasTable(db, 'progress_corrections') ? `AND NOT EXISTS (SELECT 1 FROM progress_corrections c
      WHERE c.spaceId=${row}.spaceId AND c.itemId=${row}.itemId AND c.hidden=${row}.revision)` : '';
    // CROSS JOIN fixes the order: from each task to its last report. SQLite would
    // start from the reports and test every one ever made.
    const rows = db.prepare(`SELECT l.spaceId AS space, l.itemId AS task, i.title FROM placements l
      CROSS JOIN items i ON i.id=l.itemId AND i.kind='task'
      CROSS JOIN progress p ON p.spaceId=l.spaceId AND p.itemId=l.itemId AND p.revision=(SELECT n.revision FROM progress n
        WHERE n.spaceId=l.spaceId AND n.itemId=l.itemId ${shown('n')} ORDER BY n.revision DESC LIMIT 1)
      WHERE l.removed=0 AND l.spaceId IN (SELECT value FROM json_each(?)) AND p.stage IN ('Working','Review','Waiting','Blocked')
      ORDER BY l.spaceId, l.itemId`).all(scope) as unknown as Task[];
    for (const space of new Set(rows.map(r => r.space))) {
      const local = rows.filter(r => r.space === space);
      const latest = recent(db, space, new Set(local.map(r => r.task)), 1);
      for (const row of local) {
        const report = latest.get(row.task)![0];
        if (asksOperator(report) || report.stage === 'Blocked') reports.push({ ...row, report });
      }
    }
  }
  const dismissed = new Set(hasTable(db, 'inbox_done')
    ? db.prepare("SELECT key FROM inbox_done WHERE kind='ready'").all().map(r => Number(r.key)) : []);
  const item = db.prepare(`SELECT i.title FROM placements p JOIN items i ON i.id=p.itemId AND i.kind='task'
    WHERE p.spaceId=? AND p.itemId=? AND p.removed=0`);
  // A subtask that moved on is newer work, even if its parent has no report.
  const newer = hasTable(db, 'progress') ? db.prepare(`WITH RECURSIVE tree(id) AS (
      SELECT ? UNION SELECT childId FROM inline_rows JOIN tree ON parentId=tree.id WHERE childId IS NOT NULL)
    SELECT 1 FROM progress JOIN tree ON itemId=id WHERE spaceId=? AND (id=? OR at>?) LIMIT 1`) : undefined;
  const own = graph.signals(db).filter(s => s.own);
  const ready: InboxReady[] = [];
  for (const { id, space, task, kind, at, text } of own) {
    if (kind !== 'ready' || !spaces.includes(space) || dismissed.has(id) || newer?.get(task, space, task, at)) continue;
    const found = item.get(space, task);
    if (found) ready.push({ id, space, task, at, text, title: String(found.title) });
  }
  // The unread signals that a row for the same task already explains.
  return { reports, ready, signals: own.filter(s => !s.seen).map(({ id, space, task }) => ({ id, space, task })) };
}

export function reasonDone(db: DatabaseSync, { space, task, key }: Pick<Reason, 'space' | 'task' | 'key'>) {
  return hasTable(db, 'inbox_reasons_done') &&
    !!db.prepare('SELECT 1 FROM inbox_reasons_done WHERE space=? AND task=? AND key=?').get(space, task, key);
}

export function markDone(db: DatabaseSync, { space, task, kind, key }: InboxKey) {
  const placed = db.prepare('SELECT 1 FROM placements WHERE spaceId=? AND itemId=? AND removed=0').get(space, task);
  if (!placed) throw Error('Inbox entry changed');
  if (kind === 'reason') {
    db.exec(`CREATE TABLE IF NOT EXISTS inbox_reasons_done (
      space TEXT NOT NULL, task TEXT NOT NULL, key TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (space,task,key)) STRICT`);
    db.prepare('INSERT OR IGNORE INTO inbox_reasons_done VALUES (?,?,?,?)').run(space, task, key, Date.now());
    return [];
  }
  const { reports, ready, signals } = inboxState(db, [space]);
  const current = kind === 'report'
    ? reports.some(r => r.task === task && r.report.revision === key && asksOperator(r.report))
    : ready.some(r => r.task === task && r.id === key) ||
      (hasTable(db, 'inbox_done') && !!db.prepare("SELECT 1 FROM inbox_done WHERE space=? AND task=? AND kind='ready' AND key=?").get(space, task, key));
  if (!current) throw Error('Inbox entry changed');
  db.exec(`CREATE TABLE IF NOT EXISTS inbox_done (
    space TEXT NOT NULL, task TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('report','ready')),
    key INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (space,task,kind,key)
  ) STRICT`);
  db.prepare('INSERT OR IGNORE INTO inbox_done VALUES (?,?,?,?,?)').run(space, task, kind, key, Date.now());
  // The unread mark of the same signal has nothing left to say.
  const own = signals.filter(s => s.space === space && s.task === task && (kind === 'report' || s.id === key)).map(s => s.id);
  return graph.acknowledgeAttention(db, task, own, space);
}

export function undoDone(db: DatabaseSync, { space, task, kind, key }: InboxKey, attention: number[]) {
  if (kind === 'reason') {
    if (hasTable(db, 'inbox_reasons_done')) db.prepare('DELETE FROM inbox_reasons_done WHERE space=? AND task=? AND key=?').run(space, task, key);
  } else if (hasTable(db, 'inbox_done'))
    db.prepare('DELETE FROM inbox_done WHERE space=? AND task=? AND kind=? AND key=?').run(space, task, kind, key);
  graph.restoreAttention(db, space, attention);
}
