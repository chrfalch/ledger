import { issueLinks } from '../follow/issues.js';
import { routePulls } from '../follow/routing.js';
import { lstatSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { PlanningStore } from '../core/planning.js';
import { access } from '../follow/work.js';
import { pullDetail, pullReference, workDetail, type Projected, type PullReference } from '../follow/detail.js';
import { applyHandled } from '../follow/recent.js';
import { FollowStore } from '../follow/store.js';
import { quietEvents } from '../follow/quiet.js';

export type Receipt = { task: string; work: number; pr: number; attention?: number[] };

export function attentionDetail(row: ReturnType<PlanningStore['attention']>[number]) {
  const label = { ready: 'Ready', blocked: 'Blocked', decision: 'Decision' }[row.kind];
  return { kind: row.kind, label, text: row.text, observedAt: row.at };
}
export type { Detail } from '../follow/detail.js';
export type Sources = { store: PlanningStore; inboxFile?: string; workFile?: string; handledFile?: string };
const id = (key: unknown): key is string => typeof key === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(key);
function placed(store: PlanningStore, space: string, task: string) {
  const p = store.getPlacement(space, task);
  return p && !('removed' in p) && store.get(task)?.kind === 'task';
}

export function pulls(file: string | undefined, write: boolean, fn: (db: DatabaseSync) => void) {
  const stat = file && lstatSync(file, { throwIfNoEntry: false });
  if (!file || !stat) return;
  if (!stat.isFile()) throw Error('Invalid observation store');
  const db = new DatabaseSync(file, { readOnly: !write });
  try {
    db.exec('PRAGMA busy_timeout=500');
    db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
    fn(db);
    db.exec('COMMIT');
  } finally { db.close(); }
}

// Both sources use the same append-only cursor and per-task read receipts.
// An issue cannot acquire PR delivery links, even if the numbers match.
export function routeChanges(db: DatabaseSync, links: Parameters<typeof routePulls>[1]) {
  const routes = routePulls(db, links);
  const active = new Map(issueLinks(db).filter(l => !l.removed)
    .map(l => [l.repoId + '#' + l.number + ':' + l.taskId, l.afterCursor]));
  db.function('issue_tasks', (body, cursor) => {
    const r = JSON.parse(String(body));
    return JSON.stringify([...new Set<string>(r.tasks)].filter(task =>
      Number(cursor) > (active.get(r.repoId + '#' + r.number + ':' + task) ?? Infinity)));
  });
  return routes;
}

export const githubRows = `SELECT c.cursor, c.kind, c.body, t.value AS task FROM github_changes c,
  json_each(CASE WHEN c.kind='issue' THEN issue_tasks(c.body,c.cursor)
    ELSE ledger_tasks(c.body,c.cursor) END) t WHERE c.kind IN ('observe','gap','reconnect','issue')`;

// Keep independent receipts for tasks sharing a PR. Honour legacy operator receipts.
export const unseen = githubRows + `
  AND NOT EXISTS (SELECT 1 FROM github_reads r WHERE r.cursor=c.cursor
    AND r.reader IN ('operator','task:' || t.value))`;

export function changes({ store, inboxFile, workFile, handledFile }: Sources, target?: string, space?: string) {
  const tasks = new Map<string, Receipt>();
  const rows: Projected[] = [];
  const references: PullReference[] = [];
  const placements = store.listSpaces().filter(s => !space || s.id === space);
  function add(task: string, source: 'pr' | 'work', cursor: number) {
    const record = tasks.get(task) ?? { task, work: 0, pr: 0 };
    record[source] = cursor;
    tasks.set(task, record);
  }
  if (target && (!space || !placed(store, space, target))) return null;
  if (workFile) access(workFile, 'read', db => {
    for (const n of db.prepare('SELECT id,space,task,cursor,kind,message,answer IS NULL AS unanswered FROM notices WHERE seen=0 ORDER BY cursor').iterate()) {
      const task = String(n.task);
      if ((target && target !== task) || !placed(store, String(n.space), task)) continue;
      add(task, 'work', Number(n.cursor));
      if (target) rows.push(workDetail(n));
    }
  });
  pulls(inboxFile, false, db => {
    const links = placements.flatMap(s => store.readPrRequirements(s.id, target).links);
    const routes = routeChanges(db, links);
    const quiet = quietEvents(db, store, links);
    for (const n of db.prepare(unseen + ' ORDER BY c.cursor').iterate()) {
      const task = String(n.task);
      if (target && target !== task) continue;
      if (quiet(n)) continue;
      add(task, 'pr', Number(n.cursor));
      if (target) rows.push(pullDetail(n, links));
    }
    if (!target && !space) {
      for (const r of new FollowStore(db, false).list()) {
        if (routes.tasks(r).some(task => placements.some(s => placed(store, s.id, task)))) references.push(pullReference(r));
      }
    }
  });
  if (target && handledFile) applyHandled(handledFile, target, rows);
  // Progress is local to a space even when the same task has multiple placements.
  const details = rows.map(r => r.detail);
  const attention = store.attention(space);
  const spaces = placements.map(s => {
    const local = new Map([...tasks].filter(([task]) => placed(store, s.id, task)));
    for (const row of attention) {
      if (row.space !== s.id || (target && target !== row.task) || !placed(store, s.id, row.task)) continue;
      const item = local.get(row.task) ?? { task: row.task, work: 0, pr: 0 };
      local.set(row.task, { ...item, attention: [...(item.attention ?? []), row.id] });
      if (target) details.push(attentionDetail(row));
    }
    return { space: s.id, items: [...local.values()] };
  }).filter(s => s.items.length);
  return { spaces, details, ...(references.length && { references }) };
}

export function clearChanges({ store, inboxFile, workFile }: Sources, input: unknown) {
  const { space, items } = input as { space: string; items: Receipt[] };
  if (!id(space) || !Array.isArray(items) || Object.keys(input as object).length !== 2 ||
      !items.every(r => r && id(r.task) && Object.keys(r).every(k => ['task', 'work', 'pr', 'attention'].includes(k)) &&
        (r.attention === undefined || (Array.isArray(r.attention) && r.attention.every(n => Number.isSafeInteger(n) && n > 0))) &&
        [r.work, r.pr].every(c => Number.isSafeInteger(c) && c >= 0) && placed(store, space, r.task))) {
    throw Error('Invalid receipt');
  }
  // Never persist a future high-water mark. Only acknowledge existing rows
  // at or below the displayed snapshot. Replaying either half is harmless.
  const limits = new Map(items.map(r => [r.task, r]));
  if (items.some(r => r.work)) {
    if (!workFile || !access(workFile, 'write', db => {
      const mark = db.prepare('UPDATE notices SET seen=1 WHERE cursor=?');
      for (const n of db.prepare('SELECT cursor,space,task FROM notices WHERE seen=0').all()) {
        const r = limits.get(String(n.task));
        if (r && Number(n.cursor) <= r.work && placed(store, String(n.space), r.task)) mark.run(n.cursor);
      }
      return true;
    })) throw Error('Missing task updates');
  }
  if (items.some(r => r.pr)) {
    if (!inboxFile || !lstatSync(inboxFile).isFile()) throw Error('Missing PR updates');
    pulls(inboxFile, true, db => {
      const { links } = store.readPrRequirements(space);
      routeChanges(db, links);
      const quiet = quietEvents(db, store, links);
      const mark = db.prepare('INSERT OR IGNORE INTO github_reads(reader,cursor) VALUES (?,?)');
      for (const n of db.prepare(unseen + ' ORDER BY c.cursor').all()) {
        const r = limits.get(String(n.task));
        if (r && Number(n.cursor) <= r.pr && !quiet(n)) mark.run('task:' + r.task, n.cursor);
      }
    });
  }
  for (const r of items) if (r.attention?.length) store.acknowledgeAttention(r.task, r.attention, space);
  return { seen: true };
}

// A bounded, read-only view of this space. Never return raw journal payloads,
// standalone watches, unrelated task IDs or the contents of private answers.
export type LogLine = {
  key: string; source: 'Plan' | 'Space' | 'Agent' | 'Work' | 'PR';
  at?: number; sequence?: number; text: string; tasks: { id: string; title: string }[];
  pull?: import('../follow/detail.js').Detail;
};

export function diagnostics({ store, inboxFile, workFile }: Sources, space: string) {
  const snapshot = store.activitySnapshot(space);
  if (!snapshot) return;
  const { cards, edits, spaceEvents } = snapshot;
  const titles = new Map(cards.map(({ item }) => [item.id, item.title]));
  const tasks = (...ids: string[]) => ids.filter(id => titles.has(id)).map(id => ({ id, title: titles.get(id)! }));
  const scope = JSON.stringify(cards.filter(e => e.item.kind === 'task').map(e => e.item.id));
  const lines: LogLine[] = [];
  for (const event of edits) {
    const related = 'parentId' in event ? [event.parentId] : 'childId' in event ? [event.childId] :
      'dependsOn' in event ? [event.dependsOn] : [];
    const action = event.action.replaceAll('-', ' ');
    const detail = 'completed' in event ? ' · ' + event.title + (event.completed ? ' (done)' : ' (open)') :
      'title' in event ? ' · ' + event.title : '';
    lines.push({ key: 'edit-' + event.sequence, source: 'Plan', sequence: event.sequence,
      text: action + ' · r' + event.revision + detail, tasks: tasks(event.itemId, ...related) });
  }
  for (const row of spaceEvents) {
    lines.push({ key: 'space-' + row.sequence, source: 'Space', sequence: Number(row.sequence),
      text: String(row.action).replaceAll('-', ' ') + ' · r' + row.revision, tasks: tasks(String(row.item ?? '')) });
  }
  lines.sort((a,b) => a.sequence! - b.sequence!);
  const unavailable: string[] = [];
  try {
    if (workFile) access(workFile, 'read', db => {
      const rows = db.prepare(`SELECT cursor,task,kind,message,answer IS NOT NULL AS answered FROM notices
        WHERE space=? AND task IN (SELECT value FROM json_each(?)) ORDER BY cursor DESC LIMIT 60`).all(space, scope);
      for (const row of rows.reverse()) lines.push({ key: 'notice-' + row.cursor + '-' + row.answered,
        source: 'Work', sequence: Number(row.cursor), tasks: tasks(String(row.task)),
        text: row.kind + (row.answered ? ' (answered)' : '') + ' · ' + row.message });
    });
  } catch { unavailable.push('Work'); }
  const timed: LogLine[] = [];
  for (const { item, updates } of cards) for (const u of updates ?? []) {
    timed.push({ key: 'report-' + item.id + '-' + u.revision, source: 'Agent', at: u.at,
      text: u.agent + ' · ' + u.stage + ' · ' + u.note, tasks: tasks(item.id) });
  }
  try {
    pulls(inboxFile, false, db => {
      const { links } = store.readPrRequirements(space);
      const routes = routePulls(db, links);
      const recorded = new Set<string>();
      const rows = db.prepare(`SELECT cursor,kind,body FROM github_changes
        WHERE kind IN ('observe','gap','reconnect') AND EXISTS
        (SELECT 1 FROM json_each(ledger_tasks(body,cursor)) WHERE value IN (SELECT value FROM json_each(?)))
        ORDER BY cursor DESC LIMIT 60`).all(scope);
      for (const row of rows.reverse()) {
        const pull = pullDetail(row, links).detail;
        recorded.add(pull.label + '@' + pull.observedAt);
        timed.push({ key: 'pr-' + row.cursor, source: 'PR', at: pull.observedAt, pull,
          text: pull.text, tasks: tasks(...routes.tasks(JSON.parse(String(row.body)), Number(row.cursor))) });
      }
      // Unchanged polls advance the latest observation without emitting a notification.
      for (const record of new FollowStore(db, false).list()) {
        const refs = tasks(...routes.tasks(record));
        if (!refs.length) continue;
        const pull = pullDetail({ body: JSON.stringify(record), kind: record.gapAt === null ? 'observe' : 'gap', cursor: 0 }).detail;
        const key = pull.label + '@' + pull.observedAt;
        if (recorded.has(key)) continue;
        timed.push({ key: 'latest-' + key, source: 'PR', at: pull.observedAt, pull, tasks: refs,
          text: record.gapAt !== null ? 'Observation gap' : !record.observation ? 'Awaiting first check' :
            'Last checked · ' + pull.head + ' · Checks ' + pull.checks });
      }
    });
  } catch { unavailable.push('PR'); }
  return { lines: lines.concat(timed.sort((a,b) => (a.at ?? 0) - (b.at ?? 0)).slice(-120)), unavailable };
}
