import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { hasEventTimes } from './event-time.js';
import { raised } from './graph-attention.js';
import { detailReader, hasTable, type Update } from './progress.js';

/** Newest first, older than `before`. */
export type Span = { before?: number; limit: number };
/** Where a task is opened from, when an event does not name a space. */
export type Home = { space: string; title: string };
export type TaskEvent = { at: number; space: string; task: string } & (
  | { type: 'report'; report: Update; current: boolean; automatic: boolean; imported: boolean }
  | { type: 'checked'; sequence: number; text: string }
  | { type: 'step'; revision: number; decision: string; actor: string; text: string; current: boolean }
  | { type: 'signal'; id: number; kind: string; text: string; source?: string });

/**
 * The newest rows of a query with an `at` column: one more than the limit, and
 * always all rows of the same millisecond. A page can then end between two
 * times, and the next one starts there without losing or repeating a row.
 */
export function newest(db: DatabaseSync, query: string, scope: string, { before = Number.MAX_SAFE_INTEGER, limit }: Span,
  more: Record<string, SQLInputValue> = {}, order = '') {
  return db.prepare(`WITH found AS MATERIALIZED (SELECT * FROM (${query}) WHERE at < $before AND task IN (SELECT value FROM json_each($scope)))
    SELECT * FROM found WHERE at >= COALESCE((SELECT at FROM found ORDER BY at DESC LIMIT 1 OFFSET $limit), 0) ORDER BY at DESC${order}`)
    .all({ $before: before, $scope: scope, $limit: limit, ...more });
}

/**
 * The same rows as `newest`, for a journal that keeps all its history. `times`
 * selects only the `id` and `at` of each entry, which is cheap. `read` gets a
 * condition for that id and does the rest for the newest entries alone. Those
 * hold every row after the oldest time among them. If that is not a full page,
 * more entries are read, and in the end all of them.
 */
export function newestOf(db: DatabaseSync, times: string, id: string, read: (only: string) => string, scope: string, span: Span,
  more: Record<string, SQLInputValue> = {}, order = '') {
  const few = 4 * (span.limit + 1), many = 10 * few;
  const latest = db.prepare(`SELECT id, at FROM (${times}) WHERE at < $before ORDER BY at DESC LIMIT $many`)
    .all({ $before: span.before ?? Number.MAX_SAFE_INTEGER, $many: many, ...more });
  for (const count of [few, many]) {
    // Entries at the oldest time can be missing here, so only later ones count.
    const oldest = latest.length < count ? undefined : Number(latest[count - 1].at);
    const ids = latest.filter((row, i) => i < count && (oldest === undefined || Number(row.at) > oldest)).map(row => row.id);
    const rows = newest(db, read(`AND ${id} IN (SELECT value FROM json_each($ids))`), scope, span, { ...more, $ids: JSON.stringify(ids) }, order);
    if (oldest === undefined || rows.length > span.limit) return rows;
  }
  return newest(db, read(''), scope, span, more, order);
}

/** Every task in these spaces. A shared task belongs where it was reported on last. */
export function homes(db: DatabaseSync, spaces: string[]) {
  const reported = hasTable(db, 'progress') ? db.prepare('SELECT max(at) AS at FROM progress WHERE spaceId=? AND itemId=?') : undefined;
  const last = (space: string, task: string) => Number(reported?.get(space, task)?.at ?? -Infinity);
  const found = new Map<string, Home>();
  for (const row of db.prepare(`SELECT l.spaceId AS space, l.itemId AS task, i.title FROM placements l
    JOIN items i ON i.id=l.itemId AND i.kind='task'
    WHERE l.removed=0 AND l.spaceId IN (SELECT value FROM json_each(?)) ORDER BY l.rowid`).all(JSON.stringify(spaces))) {
    const space = String(row.space), task = String(row.task);
    const home = found.get(task);
    // Only a shared task has reports to compare. The first placement wins a tie.
    if (!home || last(space, task) > last(home.space, task)) found.set(task, { space, title: String(row.title) });
  }
  return found;
}

/** What the planning store knows happened to these tasks. Plan edits stay in the log. */
export function taskEvents(db: DatabaseSync, spaces: string[], tasks: ReadonlyMap<string, Home>, span: Span): TaskEvent[] {
  const events: TaskEvent[] = [];
  const scope = JSON.stringify([...tasks.keys()]);
  const $spaces = JSON.stringify(spaces);
  const placed = `space IN (SELECT value FROM json_each($spaces)) AND EXISTS
    (SELECT 1 FROM placements l WHERE l.spaceId=space AND l.itemId=task AND l.removed=0)`;
  if (hasTable(db, 'progress')) {
    const shown = (row: string) => hasTable(db, 'progress_corrections') ? `AND NOT EXISTS (SELECT 1 FROM progress_corrections c
      WHERE c.spaceId=${row}.spaceId AND c.itemId=${row}.itemId AND c.hidden=${row}.revision)` : '';
    const marked = (table: string, match: string) => hasTable(db, table) ? `EXISTS (SELECT 1 FROM ${table} m WHERE ${match})` : '0';
    const readers = new Map<string, ReturnType<typeof detailReader>>();
    const times = 'SELECT rowid AS id, at FROM progress WHERE spaceId IN (SELECT value FROM json_each($spaces))';
    const read = (only: string) => `SELECT spaceId AS space, itemId AS task, revision, agent, stage, note, at,
        NOT EXISTS (SELECT 1 FROM progress n WHERE n.spaceId=p.spaceId AND n.itemId=p.itemId AND n.revision>p.revision ${shown('n')}) AS current,
        ${marked('automatic_reports', 'm.spaceId=p.spaceId AND m.itemId=p.itemId AND m.revision=p.revision')} AS automatic,
        ${marked('imported_history', 'm.space=p.spaceId AND m.item=p.itemId AND p.revision=1')} AS imported
      FROM progress p WHERE ${placed} ${shown('p')} ${only}`;
    for (const { space, task, current, automatic, imported, ...row } of
        newestOf(db, times, 'p.rowid', read, scope, span, { $spaces }, ', space, task, revision')) {
      const report = row as unknown as Update;
      if (!readers.has(String(space))) readers.set(String(space), detailReader(db, String(space)));
      readers.get(String(space))!(String(task), [report]);
      events.push({ type: 'report', at: report.at, space: String(space), task: String(task), report,
        current: !!current, automatic: !!automatic, imported: !!imported });
    }
  }
  // Only a change from open to done. Other edits of a finished subtask are not news.
  if (hasEventTimes(db, 'events')) for (const row of newest(db, `SELECT sequence, at, item AS task, json_extract(result, '$.title') AS text
      FROM events e WHERE at IS NOT NULL AND rowId IS NOT NULL AND revision>1 AND json_extract(result, '$.completed')=1
        AND json_extract(request, '$.action')='edit-row' AND (SELECT json_extract(o.result, '$.completed') FROM events o
          WHERE o.rowId=e.rowId AND o.revision=e.revision-1)=0`, scope, span))
    events.push({ type: 'checked', at: Number(row.at), space: tasks.get(String(row.task))!.space, task: String(row.task),
      sequence: Number(row.sequence), text: String(row.text) });
  // What was asked and decided about a workflow step.
  if (hasTable(db, 'workflow_decisions')) for (const row of newest(db, `SELECT task, revision, decision, actor, reason AS text, at,
      NOT EXISTS (SELECT 1 FROM workflow_decisions n WHERE n.task=d.task AND n.revision>d.revision) AS current FROM workflow_decisions d`, scope, span))
    events.push({ type: 'step', at: Number(row.at), space: tasks.get(String(row.task))!.space, task: String(row.task), revision: Number(row.revision),
      decision: String(row.decision), actor: String(row.actor), text: String(row.text), current: !!row.current });
  const signals = raised(db);
  if (signals) for (const row of newest(db, `SELECT * FROM (${signals}) WHERE ${placed}`, scope, span, { $spaces }))
    events.push({ type: 'signal', at: Number(row.at), space: String(row.space), task: String(row.task), id: Number(row.id),
      kind: String(row.kind), text: String(row.text), ...(row.source !== null && { source: String(row.source) }) });
  return events;
}
