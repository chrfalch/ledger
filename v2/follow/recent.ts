import { createHash } from 'node:crypto';
import { closeSync, lstatSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { PlanningStore } from '../core/planning.js';
import { parseReference } from './reference.js';
import type { Followed } from './store.js';
import { access } from './work.js';

export type Sources = { store: PlanningStore; inboxFile: string; workFile: string; handledFile: string };
export type EventRef = { source: 'pr' | 'work'; cursor: number };
export type RecentEvent = EventRef & {
  seen: boolean; handled: boolean; label: string; text: string; url?: string; noticeId?: string; answered?: boolean;
};
type Candidate = { event: RecentEvent; digest: string; unanswered: boolean };

function placed(store: PlanningStore, space: string, task: string) {
  const p = store.getPlacement(space, task);
  return p && !('removed' in p) && store.get(task)?.kind === 'task';
}

function database(path: string, write: boolean, fn: (db: DatabaseSync) => void) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat && !write) return;
  if (stat && !stat.isFile()) throw Error('Expected regular file');
  if (!stat) closeSync(openSync(path, 'wx', 0o600));
  const db = new DatabaseSync(path, { readOnly: !write });
  try {
    db.exec('PRAGMA busy_timeout=500');
    db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
    fn(db);
    db.exec('COMMIT');
  } finally { db.close(); }
}

function fingerprint(...fields: unknown[]) {
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

// Cursors belong to independent journals. Work notices have no timestamps,
// so report newest first within each source without inferring a global order.
function candidates(s: Sources, space: string, task: string, limit: number, exact?: EventRef[]) {
  if (!placed(s.store, space, task)) throw Error('Unknown task in space');
  const rows: Candidate[] = [];
  const ids = (source: EventRef['source']) => exact?.filter(e => e.source === source).map(e => e.cursor);
  const work = ids('work');
  if (!work || work.length) access(s.workFile, 'read', db => {
    const sql = `SELECT cursor,id,space,kind,message,seen,answer IS NULL AS unanswered
      FROM notices WHERE task=? ${work ? 'AND cursor IN (SELECT value FROM json_each(?))' : ''}
      ORDER BY cursor DESC`;
    for (const n of db.prepare(sql).iterate(task, ...(work ? [JSON.stringify(work)] : []))) {
      if (!placed(s.store, String(n.space), task)) continue;
      rows.push({
        event: { source: 'work', cursor: Number(n.cursor), seen: !!n.seen, handled: false,
          label: String(n.kind), text: String(n.message),
          ...(n.kind === 'question' && { noticeId: String(n.id), answered: !n.unanswered }) },
        digest: fingerprint(n.id, n.space, n.kind, n.message),
        unanswered: n.kind === 'question' && !!n.unanswered,
      });
      if (rows.length >= limit) break;
    }
  });
  const pr = ids('pr');
  if (!pr || pr.length) database(s.inboxFile, false, db => {
    const sql = `SELECT c.cursor,c.kind,c.body, EXISTS(SELECT 1 FROM github_reads r
        WHERE r.cursor=c.cursor AND r.reader IN ('operator',?)) AS seen
      FROM github_changes c WHERE c.kind IN ('observe','gap','reconnect')
        AND EXISTS(SELECT 1 FROM json_each(c.body,'$.tasks') WHERE value=?)
        ${pr ? 'AND c.cursor IN (SELECT value FROM json_each(?))' : ''}
      ORDER BY c.cursor DESC LIMIT ?`;
    for (const n of db.prepare(sql).iterate('task:' + task, task, ...(pr ? [JSON.stringify(pr)] : []), limit)) {
      const r: Followed = JSON.parse(String(n.body));
      const label = r.repo + '#' + r.number;
      const o = r.observation;
      const change = n.kind === 'gap' ? 'Observation gap' : n.kind === 'reconnect' ? 'Reconnected' :
        r.changes?.length ? 'Changed ' + r.changes.join(', ') : 'Following';
      const text = [change, o?.state, o?.head.slice(0, 8), o && 'Checks ' + o.checks].filter(Boolean).join(' · ');
      rows.push({
        event: { source: 'pr', cursor: Number(n.cursor), seen: !!n.seen, handled: false,
          label, text, url: parseReference(label).url },
        digest: fingerprint(n.kind, n.body), unanswered: false,
      });
    }
  });
  return rows;
}

export function recent(s: Sources, space: string, task: string, limit = 20): RecentEvent[] {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw Error('Invalid history limit');
  const rows = candidates(s, space, task, limit);
  database(s.handledFile, false, db => {
    const check = db.prepare('SELECT 1 FROM handled WHERE task=? AND source=? AND cursor=? AND digest=?');
    for (const { event, digest } of rows) {
      event.handled = !!check.get(task, event.source, event.cursor, digest);
    }
  });
  return rows.map(row => row.event);
}

export function handle(s: Sources, space: string, task: string, events: EventRef[]) {
  if (!Array.isArray(events) || !events.length || events.length > 200 || !events.every(e =>
    e && Object.keys(e).length === 2 && (e.source === 'pr' || e.source === 'work') &&
    Number.isSafeInteger(e.cursor) && e.cursor > 0)) throw Error('Invalid event references');
  const rows = candidates(s, space, task, 200, events);
  if (rows.length !== new Set(events.map(e => e.source + ':' + e.cursor)).size) throw Error('Unknown task event');
  if (rows.some(row => row.unanswered)) throw Error('Question still unanswered');
  database(s.handledFile, true, db => {
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name!='handled'").get())
      throw Error('Use a dedicated handled database');
    db.exec(`CREATE TABLE IF NOT EXISTS handled(
      task TEXT NOT NULL, source TEXT NOT NULL, cursor INTEGER NOT NULL, digest TEXT NOT NULL,
      PRIMARY KEY(task,source,cursor,digest)) STRICT`);
    const mark = db.prepare('INSERT INTO handled VALUES(?,?,?,?) ON CONFLICT DO NOTHING');
    for (const { event, digest } of rows) mark.run(task, event.source, event.cursor, digest);
  });
  return { handled: rows.length };
}
