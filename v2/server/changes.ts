import { parseReference } from '../follow/reference.js';
import { issueLinks } from '../follow/issues.js';
import { routePulls } from '../follow/routing.js';
import type { Fact } from '../follow/journal.js';
import { lstatSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { PlanningStore } from '../core/planning.js';
import type { PrRequirements } from '../core/pr-requirements.js';
import { access, noticeColumns } from '../follow/work.js';
import { pullDetail, pullReference, workDetail, type Projected, type PullReference } from '../follow/detail.js';
import { applyHandled } from '../follow/recent.js';
import { FollowStore } from '../follow/store.js';
import { quietEvents } from '../follow/quiet.js';
import { reviewerNames } from '../canvas/progress.js';
import type { Update } from '../core/progress.js';

export type Receipt = { task: string; work: number; pr: number; attention?: number[] };

export function attentionDetail(row: ReturnType<PlanningStore['attention']>[number]) {
  const label = { ready: 'Ready', blocked: 'Blocked', decision: 'Decision' }[row.kind];
  return { kind: row.kind, label, text: row.text, observedAt: row.at };
}
export type { Detail } from '../follow/detail.js';
export type Sources = { store: PlanningStore; inboxFile?: string; workFile?: string; handledFile?: string;
  /** What dispatchers reported, for machine names. @ref LLP 0026#the-inbox */
  dispatchers?: () => import('./dispatch.js').Dispatcher[];
  /** Who answers on the canvas. */
  operator?: string };
const id = (key: unknown): key is string => typeof key === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(key);
function placed(store: PlanningStore, space: string, task: string) {
  const p = store.getPlacement(space, task);
  return p && !('removed' in p) && store.get(task)?.kind === 'task';
}

// `placed` for one call. The requirements of a space name every task placed there
// that ever had a PR link, so one that another space names is not placed here.
function placedTasks(store: PlanningStore, requirements: ReadonlyMap<string, PrRequirements>) {
  const named = new Map([...requirements].map(([space, r]) => [space, new Set([...r.links, ...r.handoffs].map(l => l.taskId))]));
  const linked = new Set([...named.values()].flatMap(tasks => [...tasks]));
  const read = new Map<string, boolean>();
  return (space: string, task: string) => {
    const tasks = named.get(space);
    if (tasks && linked.has(task)) return tasks.has(task);
    const key = space + ':' + task;
    if (!read.has(key)) read.set(key, !!placed(store, space, task));
    return read.get(key)!;
  };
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
  const routed = (fact: Fact) => fact.kind !== 'issue' ? routes.routed(fact) :
    fact.tasks.filter(task => fact.cursor > (active.get(fact.subject.pull + ':' + task) ?? Infinity));
  db.function('ledger_tasks', cursor => {
    const fact = routes.facts.get(Number(cursor));
    return fact ? JSON.stringify(routed(fact)) : '[]';
  });
  return { ...routes, routed };
}

export const githubRows = `SELECT c.cursor, c.kind, c.body, t.value AS task FROM github_changes c,
  json_each(ledger_tasks(c.cursor)) t WHERE c.kind IN ('observe','gap','reconnect','issue')`;

// Keep independent receipts for tasks sharing a PR. Honour legacy operator receipts.
export const unseen = githubRows + `
  AND NOT EXISTS (SELECT 1 FROM github_reads r WHERE r.cursor=c.cursor AND r.reader='operator')
  AND NOT EXISTS (SELECT 1 FROM github_reads r WHERE r.cursor=c.cursor AND r.reader='task:' || t.value)`;

// The same rows in journal order, without their bodies. A poll visits the whole
// journal, so read the receipts at once instead of asking SQLite about each row.
function* unseenRows(db: DatabaseSync, { facts, routed }: ReturnType<typeof routeChanges>) {
  const seen = new Map(db.prepare(`SELECT reader, json_group_array(cursor) AS cursors FROM github_reads
    WHERE reader='operator' OR reader GLOB 'task:*' GROUP BY reader`).all()
    .map(row => [String(row.reader), new Set<number>(JSON.parse(String(row.cursors)))]));
  const operator = seen.get('operator');
  for (const fact of facts.values()) {
    if (operator?.has(fact.cursor)) continue;
    for (const task of routed(fact)) if (!seen.get('task:' + task)?.has(fact.cursor)) yield { cursor: fact.cursor, kind: fact.kind, task };
  }
}

type Collect = (task: string, detail: Projected['detail'], space?: string, attention?: number) => void;

// `collect` receives every unread update of every task in the same pass.
export function changes({ store, inboxFile, workFile, handledFile }: Sources, target?: string, space?: string, collect?: Collect) {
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
  const requirements = new Map(placements.map(s => [s.id, store.readPrRequirements(s.id, target)]));
  const known = placedTasks(store, requirements);
  if (workFile) access(workFile, 'read', db => {
    for (const n of db.prepare('SELECT id,space,task,cursor,kind,message,answer IS NULL AS unanswered FROM notices WHERE seen=0 ORDER BY cursor').iterate()) {
      const task = String(n.task);
      if ((target && target !== task) || !known(String(n.space), task)) continue;
      add(task, 'work', Number(n.cursor));
      if (target) rows.push(workDetail(n));
      collect?.(task, workDetail(n).detail);
    }
  });
  pulls(inboxFile, false, db => {
    const links = [...requirements.values()].flatMap(r => r.links);
    const routes = routeChanges(db, links);
    const quiet = quietEvents(db, store, links, routes.journal);
    const body = db.prepare('SELECT body FROM github_changes WHERE cursor=?');
    for (const n of unseenRows(db, routes)) {
      const { task, cursor } = n;
      if (target && target !== task) continue;
      if (quiet(n)) continue;
      add(task, 'pr', cursor);
      if (!target && !collect) continue;
      const row = { ...n, ...body.get(cursor) };
      if (target) rows.push(pullDetail(row, links));
      collect?.(task, pullDetail(row).detail);
    }
    if (!target && !space) {
      for (const r of new FollowStore(db, false).list()) {
        if (routes.tasks(r).some(task => placements.some(s => known(s.id, task)))) references.push(pullReference(r));
      }
    }
  });
  if (target && handledFile) applyHandled(handledFile, target, rows);
  // Progress is local to a space even when the same task has multiple placements.
  const details = rows.map(r => r.detail);
  const attention = store.attention(space);
  const spaces = placements.map(s => {
    const local = new Map([...tasks].filter(([task]) => known(s.id, task)));
    for (const row of attention) {
      if (row.space !== s.id || (target && target !== row.task) || !known(s.id, row.task)) continue;
      const item = local.get(row.task) ?? { task: row.task, work: 0, pr: 0 };
      local.set(row.task, { ...item, attention: [...(item.attention ?? []), row.id] });
      if (target) details.push(attentionDetail(row));
      collect?.(row.task, attentionDetail(row), s.id, row.id);
    }
    return { space: s.id, items: [...local.values()] };
  }).filter(s => s.items.length);
  return { spaces, details, ...(references.length && { references }) };
}

// The exact rows that one call marked. The page keeps it for its undo button.
export type SeenUndo = { work: number[]; pr: [task: string, cursor: number][]; attention: [space: string, id: number][] };
const cursors = (v: unknown): v is number[] => Array.isArray(v) && v.every(n => Number.isSafeInteger(n) && n > 0);
const pairs = (v: unknown) => Array.isArray(v) && v.every(p => Array.isArray(p) && p.length === 2 && id(p[0]) && cursors([p[1]]));

export function restoreChanges({ store, inboxFile, workFile }: Sources, input: unknown) {
  const undo = input as SeenUndo;
  if (!undo || Object.keys(undo).length !== 3 || !cursors(undo.work) || !pairs(undo.pr) || !pairs(undo.attention))
    throw Error('Invalid receipt');
  if (undo.work.length && !(workFile && access(workFile, 'write', db => {
    const mark = db.prepare('UPDATE notices SET seen=0 WHERE cursor=?');
    for (const cursor of undo.work) mark.run(cursor);
    return true;
  }))) throw Error('Missing task updates');
  if (undo.pr.length) {
    if (!inboxFile || !lstatSync(inboxFile, { throwIfNoEntry: false })) throw Error('Missing PR updates');
    pulls(inboxFile, true, db => {
      const mark = db.prepare('DELETE FROM github_reads WHERE reader=? AND cursor=?');
      for (const [task, cursor] of undo.pr) mark.run('task:' + task, cursor);
    });
  }
  for (const [space, key] of undo.attention) store.restoreAttention(space, [key]);
  return { restored: true };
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
  const undo: SeenUndo = { work: [], pr: [], attention: [] };
  if (items.some(r => r.work)) {
    if (!workFile || !access(workFile, 'write', db => {
      const mark = db.prepare('UPDATE notices SET seen=1 WHERE cursor=?');
      for (const n of db.prepare('SELECT cursor,space,task FROM notices WHERE seen=0').all()) {
        const r = limits.get(String(n.task));
        if (r && Number(n.cursor) <= r.work && placed(store, String(n.space), r.task)) {
          mark.run(n.cursor);
          undo.work.push(Number(n.cursor));
        }
      }
      return true;
    })) throw Error('Missing task updates');
  }
  if (items.some(r => r.pr)) {
    if (!inboxFile || !lstatSync(inboxFile).isFile()) throw Error('Missing PR updates');
    pulls(inboxFile, true, db => {
      const { links } = store.readPrRequirements(space);
      const routes = routeChanges(db, links);
      const quiet = quietEvents(db, store, links, routes.journal);
      const mark = db.prepare('INSERT OR IGNORE INTO github_reads(reader,cursor) VALUES (?,?)');
      for (const n of unseenRows(db, routes)) {
        const r = limits.get(n.task);
        if (r && n.cursor <= r.pr && !quiet(n) && mark.run('task:' + r.task, n.cursor).changes)
          undo.pr.push([r.task, n.cursor]);
      }
    });
  }
  for (const r of items) if (r.attention?.length)
    for (const key of store.acknowledgeAttention(r.task, r.attention, space)) undo.attention.push([space, key]);
  return { seen: true, undo };
}

// A bounded, read-only view of this space. Never return raw journal payloads,
// standalone watches, unrelated task IDs or the contents of private answers.
export type LogLine = {
  key: string; source: 'Plan' | 'Space' | 'Agent' | 'Work' | 'PR' | 'Issue' | 'Release' | 'Start';
  // What a plan edit changed. Other sources name their own subject.
  subject?: 'task' | 'idea' | 'row' | 'dependency' | 'step' | 'pr';
  // Absent when the journal recorded no time. Never estimate one.
  at?: number; sequence?: number; text: string; space: string;
  tasks: { id: string; title: string; space: string }[];
  pull?: import('../follow/detail.js').Detail;
};

// Only what this exact report said. Never add a later review or PR status.
function reviewText({ stage, note, review }: Update) {
  if (stage !== 'Review') return '';
  return ' · ' + (!review ? 'Reviewer unknown' : [reviewerNames[review.reviewer] + ' review', review.check, review.evidence]
    .filter(detail => detail !== note).join(' · '));
}

// The logs of all spaces as one, with one line for an event that several show.
export function allDiagnostics(sources: Sources) {
  const lines = new Map<string, LogLine>();
  const unavailable = new Set<string>();
  for (const { id } of sources.store.listSpaces()) {
    const log = diagnostics(sources, id)!;
    log.unavailable.forEach(source => unavailable.add(source));
    for (const line of log.lines) {
      // Each space counts the reports of a shared task on its own.
      if (line.source === 'Agent') line.key += '@' + id;
      const known = lines.get(line.key);
      if (!known) lines.set(line.key, line);
      else known.tasks.push(...line.tasks.filter(task => !known.tasks.some(other => other.id === task.id)));
    }
  }
  return { lines: [...lines.values()].sort(byTime).slice(-400), unavailable: [...unavailable] };
}

const byTime = (a: { at?: number }, b: { at?: number }) => (a.at ?? 0) - (b.at ?? 0);

export function diagnostics({ store, inboxFile, workFile }: Sources, space: string) {
  const snapshot = store.activitySnapshot(space);
  if (!snapshot) return;
  const { cards, edits, times, spaceEvents, prEvents } = snapshot;
  const kinds = new Map(cards.map(({ item }) => [item.id, item.kind]));
  const titles = new Map(cards.map(({ item }) => [item.id, item.title]));
  const tasks = (...ids: string[]) => ids.filter(id => titles.has(id)).map(id => ({ id, title: titles.get(id)!, space }));
  const scope = JSON.stringify(cards.filter(e => e.item.kind === 'task').map(e => e.item.id));
  const lines: LogLine[] = [];
  for (const event of edits) {
    const related = 'parentId' in event ? [event.parentId] : 'childId' in event ? [event.childId] :
      'dependsOn' in event ? [event.dependsOn] : [];
    const action = event.action.replaceAll('-', ' ');
    const detail = 'completed' in event ? ' · ' + event.title + (event.completed ? ' (done)' : ' (open)') :
      'title' in event ? ' · ' + event.title : '';
    const subject = 'dependsOn' in event ? 'dependency' : event.action === 'set-step' ? 'step' :
      event.action.endsWith('-row') ? 'row' : 'kind' in event ? event.kind : kinds.get(event.itemId);
    lines.push({ space, key: 'edit-' + event.sequence, source: 'Plan', sequence: event.sequence, subject,
      at: times.get(event.sequence) ?? undefined,
      text: action + ' · r' + event.revision + (event.saves ? ' · ' + event.saves + ' saves' : '') + detail, tasks: tasks(event.itemId, ...related) });
  }
  for (const row of spaceEvents) {
    lines.push({ space, key: 'space-' + row.sequence, source: 'Space', sequence: Number(row.sequence),
      at: row.at === null ? undefined : Number(row.at),
      text: String(row.action).replaceAll('-', ' ') + ' · r' + row.revision, tasks: tasks(String(row.item ?? '')) });
  }
  lines.sort((a,b) => a.sequence! - b.sequence!);
  for (const row of prEvents.reverse()) {
    const label = row.repo + '#' + row.number;
    const text = String(row.action).replaceAll('-', ' ').replace('pr', 'PR') + ' · r' + row.revision;
    lines.push({ space, key: 'link-' + row.sequence, source: 'Plan', sequence: Number(row.sequence), at: Number(row.at),
      subject: 'pr', text, tasks: tasks(String(row.taskId)),
      ...(row.number !== null && { pull: { label, text, url: parseReference(label).url } }) });
  }
  const unavailable: string[] = [];
  try {
    if (workFile) access(workFile, 'read', db => {
      const columns = noticeColumns(db);
      const sent = columns.has('sentAt') ? 'sentAt' : 'NULL';
      const answered = columns.has('answeredAt') ? 'answeredAt' : 'NULL';
      const rows = db.prepare(`SELECT cursor,task,kind,message,answer IS NOT NULL AS answered,
        CASE WHEN answer IS NULL THEN ${sent} ELSE ${answered} END AS at FROM notices
        WHERE space=? AND task IN (SELECT value FROM json_each(?)) ORDER BY cursor DESC LIMIT 60`).all(space, scope);
      for (const row of rows.reverse()) lines.push({ space, key: 'notice-' + row.cursor + '-' + row.answered,
        source: 'Work', sequence: Number(row.cursor), at: row.at === null ? undefined : Number(row.at), tasks: tasks(String(row.task)),
        text: row.kind + (row.answered ? ' (answered)' : '') + ' · ' + row.message });
    });
  } catch { unavailable.push('Work'); }
  const timed: LogLine[] = [];
  for (const { item, updates } of cards) for (const u of updates ?? []) {
    timed.push({ space, key: 'report-' + item.id + '-' + u.revision, source: 'Agent', at: u.at,
      text: u.agent + ' · ' + u.stage + ' · ' + u.note + reviewText(u), tasks: tasks(item.id) });
  }
  for (const { item, npmLinks } of cards) for (const release of npmLinks ?? []) {
    const text = release.name + '@' + release.version + ' · ' + release.status;
    timed.push({ space, key: 'release-' + item.id + '-' + text + '@' + release.checkedAt, source: 'Release',
      at: release.checkedAt ?? undefined, text, tasks: tasks(item.id) });
  }
  try {
    pulls(inboxFile, false, db => {
      const { links } = store.readPrRequirements(space);
      const routes = routeChanges(db, links);
      const recorded = new Set<string>();
      // The newest 60 rows of these tasks. Only they need their bodies.
      const rows: { fact: Fact; refs: LogLine['tasks'] }[] = [];
      for (const fact of [...routes.facts.values()].reverse()) {
        const refs = tasks(...routes.routed(fact).filter(id => kinds.get(id) === 'task'));
        if (refs.length && rows.push({ fact, refs }) === 60) break;
      }
      const body = db.prepare('SELECT body FROM github_changes WHERE cursor=?');
      for (const { fact, refs } of rows.reverse()) {
        const row = { cursor: fact.cursor, kind: fact.kind, ...body.get(fact.cursor) };
        const pull = pullDetail(row, links).detail;
        recorded.add(pull.label + '@' + pull.observedAt);
        timed.push({ space, key: 'pr-' + row.cursor, source: pull.issue ? 'Issue' : 'PR', at: pull.observedAt, pull,
          text: pull.text, tasks: refs });
      }
      // Unchanged polls advance the latest observation without emitting a notification.
      for (const record of new FollowStore(db, false).list()) {
        const refs = tasks(...routes.tasks(record));
        if (!refs.length) continue;
        const pull = pullDetail({ body: JSON.stringify(record), kind: record.gapAt === null ? 'observe' : 'gap', cursor: 0 }).detail;
        const key = pull.label + '@' + pull.observedAt;
        if (recorded.has(key)) continue;
        timed.push({ space, key: 'latest-' + key, source: 'PR', at: pull.observedAt, pull, tasks: refs,
          text: record.gapAt !== null ? 'Observation gap' : !record.observation ? 'Awaiting first check' :
            'Last checked · ' + pull.head + ' · Checks ' + pull.checks });
      }
    });
  } catch { unavailable.push('PR'); }
  // The same attempt events as Activity, with their exact times. @ref LLP 0026#activity
  try {
    for (const action of store.startActions({ space })) for (const a of action.attempts) for (const e of a.events)
      timed.push({ space, key: `start-${action.id}-${a.number}-${e.sequence ?? e.kind + '-' + e.at}`, source: 'Start', at: e.at,
        text: `attempt ${a.number} · ${e.kind}${e.recordedAt === undefined ? ' (not recorded yet)' : e.recordedAt !== e.at ? ' · recorded later' : ''} · ${a.installation}`,
        tasks: tasks(action.task) });
  } catch { unavailable.push('Start'); }
  // Bound observations before merging, so a burst of plan edits cannot push
  // them out. The sort is stable: undated lines keep their journal order first.
  return { lines: lines.concat(timed.sort(byTime).slice(-120)).sort(byTime), unavailable };
}
