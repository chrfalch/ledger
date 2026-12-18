import { lstatSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { PlanningStore } from '../core/planning.js';
import { access } from '../follow/work.js';
import { pullDetail, pullReference, workDetail, type Projected, type PullReference } from '../follow/detail.js';
import { applyHandled } from '../follow/recent.js';
import { FollowStore } from '../follow/store.js';

export type Receipt = { task: string; work: number; pr: number };
export type { Detail } from '../follow/detail.js';
type Sources = { store: PlanningStore; inboxFile?: string; workFile?: string; handledFile?: string };
const id = (key: unknown): key is string => typeof key === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(key);
function placed(store: PlanningStore, space: string, task: string) {
  const p = store.getPlacement(space, task);
  return p && !('removed' in p) && store.get(task)?.kind === 'task';
}

function pulls(file: string | undefined, write: boolean, fn: (db: DatabaseSync) => void) {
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

// Keep independent receipts for tasks sharing a PR. Honour legacy operator receipts.
const unseen = `SELECT c.cursor, c.kind, c.body, t.value AS task FROM github_changes c,
  json_each(c.body,'$.tasks') t WHERE c.kind IN ('observe','gap','reconnect')
  AND NOT EXISTS (SELECT 1 FROM github_reads r WHERE r.cursor=c.cursor
    AND r.reader IN ('operator','task:' || t.value)) ORDER BY c.cursor`;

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
    for (const n of db.prepare(unseen).iterate()) {
      const task = String(n.task);
      if (target && target !== task) continue;
      add(task, 'pr', Number(n.cursor));
      if (target) rows.push(pullDetail(n));
    }
    if (!target && !space) {
      for (const r of new FollowStore(db, false).list()) {
        if (r.tasks.some(task => placements.some(s => placed(store, s.id, task)))) references.push(pullReference(r));
      }
    }
  });
  if (target && handledFile) applyHandled(handledFile, target, rows);
  const spaces = placements.map(s => ({
    space: s.id, items: [...tasks.values()].filter(t => placed(store, s.id, t.task)),
  })).filter(s => s.items.length);
  return { spaces, details: rows.map(r => r.detail), ...(references.length && { references }) };
}

export function clearChanges({ store, inboxFile, workFile }: Sources, input: unknown) {
  const { space, items } = input as { space: string; items: Receipt[] };
  if (!id(space) || !Array.isArray(items) || Object.keys(input as object).length !== 2 ||
      !items.every(r => r && id(r.task) && Object.keys(r).length === 3 &&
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
      const mark = db.prepare('INSERT OR IGNORE INTO github_reads(reader,cursor) VALUES (?,?)');
      for (const n of db.prepare(unseen).all()) {
        const r = limits.get(String(n.task));
        if (r && Number(n.cursor) <= r.pr) mark.run('task:' + r.task, n.cursor);
      }
    });
  }
  return { seen: true };
}
