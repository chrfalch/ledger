import { quietEvents } from './quiet.js';
import { routePulls } from './routing.js';
import { closeSync, lstatSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { PlanningStore } from '../core/planning.js';
import { pullDetail, workDetail, type Detail, type EventRef, type Projected } from './detail.js';
import { access, noticeColumns, noticeTimes } from './work.js';

export type Sources = { store: PlanningStore; inboxFile: string; workFile: string; handledFile: string };
export type { EventRef } from './detail.js';
export type RecentEvent = EventRef & Detail & {
  seen: boolean; handled: boolean; noticeId?: string;
};
type Times = Partial<Record<typeof noticeTimes[number], number>>;
type Candidate = Projected & { times?: Times; seen: boolean; noticeId?: string };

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

export function applyHandled(path: string, task: string, rows: Projected[]) {
  for (const row of rows) row.detail.handled = false;
  if (!rows.length) return;
  database(path, false, db => {
    const check = db.prepare('SELECT 1 FROM handled WHERE task=? AND source=? AND cursor=? AND digest=?');
    for (const row of rows) {
      row.detail.handled = !!check.get(task, row.source, row.cursor, row.digest);
    }
  });
}

// Cursors belong to independent journals. Legacy notices may lack timestamps,
// so report newest first within each source without inferring a global order.
type HistorySources = Pick<Sources, 'store'> & Partial<Omit<Sources, 'store'>>;
export type Journal = 'work' | 'pr' | 'questions' | 'conversations';
function candidates(s: HistorySources, space: string, task: string, limit: number, exact?: EventRef[],
  journal?: Journal, before?: number) {
  if (!placed(s.store, space, task)) throw Error('Unknown task in space');
  const rows: Candidate[] = [];
  const ids = (source: EventRef['source']) => exact?.filter(e => e.source === source).map(e => e.cursor);
  const work = ids('work');
  if (s.workFile && journal !== 'pr' && (!work || work.length)) access(s.workFile, 'read', db => {
    const filter = journal === 'questions' ? " AND kind='question' AND answer IS NULL" :
      journal === 'conversations' ? " AND kind IN ('question','instruction')" : '';
    const columns = journal && noticeColumns(db);
    const fields = columns ? noticeTimes.filter(name => columns.has(name)) : [];
    const sql = `SELECT cursor,id,space,kind,message,seen,answer IS NULL AS unanswered${fields.length ? ',' + fields.join(',') : ''}
      FROM notices WHERE task=?${filter} ${before ? 'AND cursor < ?' : ''} ${work ? 'AND cursor IN (SELECT value FROM json_each(?))' : ''}
      ORDER BY cursor DESC`;
    for (const n of db.prepare(sql).iterate(task, ...(before ? [before] : []), ...(work ? [JSON.stringify(work)] : []))) {
      if (!placed(s.store, String(n.space), task)) continue;
      const times: Times = {};
      for (const name of fields) {
        const value = n[name];
        if (typeof value === 'number') times[name] = value;
      }
      rows.push({ ...workDetail(n), ...(journal && { times }), seen: !!n.seen, ...(n.kind === 'question' && { noticeId: String(n.id) }) });
      if (rows.length >= limit) break;
    }
  });
  const pr = ids('pr');
  if (s.inboxFile && (!journal || journal === 'pr') && (!pr || pr.length)) database(s.inboxFile, false, db => {
    const { links } = s.store.readPrRequirements(space, task);
    const { journal } = routePulls(db, links);
    const quiet = quietEvents(db, s.store, links, journal);
    const sql = `SELECT c.cursor,c.kind,c.body, EXISTS(SELECT 1 FROM github_reads r
        WHERE r.cursor=c.cursor AND r.reader IN ('operator',?)) AS seen
      FROM github_changes c WHERE c.kind IN ('observe','gap','reconnect')
        AND EXISTS(SELECT 1 FROM json_each(ledger_tasks(c.cursor)) WHERE value=?)
        ${before ? 'AND c.cursor < ?' : ''} ${pr ? 'AND c.cursor IN (SELECT value FROM json_each(?))' : ''}
      ORDER BY c.cursor DESC LIMIT ?`;
    for (const n of db.prepare(sql).iterate('task:' + task, task, ...(before ? [before] : []), ...(pr ? [JSON.stringify(pr)] : []), limit)) {
      const event = pullDetail(n, links);
      if (quiet({ ...n, task })) event.detail.quiet = true;
      rows.push({ ...event, seen: !!n.seen });
    }
  });
  return rows;
}

// A handled receipt acknowledges the question after an answer was recorded.
// It cannot tell us who answered, when, or whether a worker resumed.
function waitState(detail: Detail): 'awaiting-answer' | 'answered' | 'handled' {
  return !detail.answered ? 'awaiting-answer' : detail.handled ? 'handled' : 'answered';
}

// Trusted local lookup only. Keep answer contents out of historyPage and
// require the original space even when a task has additional placements.
export function replayWait(s: Sources, space: string, task: string, cursor: number) {
  if (!Number.isSafeInteger(cursor) || cursor < 1 || !placed(s.store, space, task))
    throw Error('Invalid wait reference');
  const notice = access(s.workFile, 'read', db => db.prepare(`
    SELECT cursor,id,space,kind,message,seen,answer,answer IS NULL AS unanswered
    FROM notices WHERE space=? AND task=? AND kind='question' AND cursor=?
  `).get(space, task, cursor));
  if (!notice) throw Error('Unknown question in this space and task');
  const row = workDetail(notice);
  applyHandled(s.handledFile, task, [row]);
  return { space, task, cursor, question: row.detail.text, answer: notice.answer,
    seen: !!notice.seen, wait: waitState(row.detail) };
}

export function currentAttention(store: PlanningStore, space: string, task: string) {
  return store.attention(space).filter(row => row.task === task)
    .map(({ kind, text, at }) => ({ kind, text, observedAt: at }));
}

// Page one journal at a time. Filter before limiting so an old open question
// remains discoverable even after many newer notices. Keep private IDs internal.
export function historyPage(s: HistorySources, space: string, task: string, journal: Journal, before?: number) {
  if (!['work', 'pr', 'questions', 'conversations'].includes(journal) ||
      (before !== undefined && (!Number.isSafeInteger(before) || before < 1))) throw Error('Invalid history query');
  const rows = candidates(s, space, task, 21, undefined, journal, before);
  const more = rows.length > 20;
  if (more) rows.pop();
  if (s.handledFile) applyHandled(s.handledFile, task, rows);
  return {
    ...(journal === 'work' && !before && { attention: currentAttention(s.store, space, task) }),
    items: rows.map(({ cursor, detail, seen, times }) => ({ cursor, seen, ...detail, ...times,
      ...(detail.kind === 'question' && { wait: waitState(detail) }) })),
    before: more ? rows.at(-1)!.cursor : null,
  };
}

export function recent(s: Sources, space: string, task: string, limit = 20): RecentEvent[] {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw Error('Invalid history limit');
  const rows = candidates(s, space, task, limit);
  applyHandled(s.handledFile, task, rows);
  return rows.map(({ digest, detail, ...event }) => ({ ...event, ...detail, handled: !!detail.handled }));
}

export function handle(s: Sources, space: string, task: string, events: EventRef[]) {
  if (!Array.isArray(events) || !events.length || events.length > 200 || !events.every(e =>
    e && Object.keys(e).length === 2 && (e.source === 'pr' || e.source === 'work') &&
    Number.isSafeInteger(e.cursor) && e.cursor > 0)) throw Error('Invalid event references');
  const rows = candidates(s, space, task, 200, events);
  if (rows.length !== new Set(events.map(e => e.source + ':' + e.cursor)).size) throw Error('Unknown task event');
  if (rows.some(row => row.detail.answered === false)) throw Error('Question still unanswered');
  database(s.handledFile, true, db => {
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name!='handled'").get())
      throw Error('Use a dedicated handled database');
    db.exec(`CREATE TABLE IF NOT EXISTS handled(
      task TEXT NOT NULL, source TEXT NOT NULL, cursor INTEGER NOT NULL, digest TEXT NOT NULL,
      PRIMARY KEY(task,source,cursor,digest)) STRICT`);
    const mark = db.prepare('INSERT INTO handled VALUES(?,?,?,?) ON CONFLICT DO NOTHING');
    for (const { source, cursor, digest } of rows) mark.run(task, source, cursor, digest);
  });
  return { handled: rows.length };
}
